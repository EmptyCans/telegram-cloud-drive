package tg

import (
	"context"
	"errors"
	"fmt"
	"io"
	"sync"
	"time"

	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"
)

const (
	downloadChunkSize = 512 * 1024 // 512 KiB, valid aligned limit for upload.getFile
	docCacheTTL       = 30 * time.Minute
)

var ErrNoThumbnail = errors.New("no telegram thumbnail available")

type chunkFetcher func(ctx context.Context, offset int64, limit int) ([]byte, error)

// StreamReader implements io.ReadSeekCloser over aligned chunk fetches with an in-memory LRU cache.
type StreamReader struct {
	ctx           context.Context
	cancel        context.CancelFunc
	size          int64
	chunkSize     int64
	maxCached     int
	prefetchAhead int
	fetch         chunkFetcher

	offset int64
	closed bool

	mu       sync.Mutex
	cache    map[int64][]byte
	lruOrder []int64
	prefetch map[int64]chan prefetchResult
}

type prefetchResult struct {
	data []byte
	err  error
}

func NewStreamReader(ctx context.Context, size int64, chunkSize int64, maxCachedChunks int, fetch chunkFetcher) *StreamReader {
	if chunkSize <= 0 {
		chunkSize = downloadChunkSize
	}
	if maxCachedChunks < 2 {
		maxCachedChunks = 8
	}
	ahead := maxCachedChunks / 2
	if ahead < 1 {
		ahead = 1
	}
	if ahead > 4 {
		ahead = 4
	}
	rctx, cancel := context.WithCancel(ctx)
	return &StreamReader{
		ctx:           rctx,
		cancel:        cancel,
		size:          size,
		chunkSize:     chunkSize,
		maxCached:     maxCachedChunks,
		prefetchAhead: ahead,
		fetch:         fetch,
		cache:         make(map[int64][]byte, maxCachedChunks),
		prefetch:      make(map[int64]chan prefetchResult),
	}
}

func (r *StreamReader) Size() int64 {
	return r.size
}

func (r *StreamReader) Close() error {
	r.mu.Lock()
	r.closed = true
	r.cache = nil
	r.lruOrder = nil
	r.mu.Unlock()
	r.cancel()
	return nil
}

func (r *StreamReader) isClosed() bool {
	r.mu.Lock()
	closed := r.closed
	r.mu.Unlock()
	return closed
}

func (r *StreamReader) expectedChunkLen(idx int64) int {
	chunkOffset := idx * r.chunkSize
	if chunkOffset >= r.size {
		return 0
	}
	rem := r.size - chunkOffset
	if rem > r.chunkSize {
		return int(r.chunkSize)
	}
	return int(rem)
}

func (r *StreamReader) Seek(offset int64, whence int) (int64, error) {
	if r.isClosed() {
		return 0, errors.New("stream closed")
	}
	var next int64
	switch whence {
	case io.SeekStart:
		next = offset
	case io.SeekCurrent:
		next = r.offset + offset
	case io.SeekEnd:
		next = r.size + offset
	default:
		return 0, fmt.Errorf("invalid whence: %d", whence)
	}
	if next < 0 {
		return 0, errors.New("negative seek position")
	}
	r.offset = next
	return r.offset, nil
}

func (r *StreamReader) Read(p []byte) (int, error) {
	if r.isClosed() {
		return 0, io.ErrClosedPipe
	}
	if len(p) == 0 {
		return 0, nil
	}
	if r.offset >= r.size {
		return 0, io.EOF
	}

	chunkIdx := r.offset / r.chunkSize
	chunkOffset := chunkIdx * r.chunkSize
	inChunkOffset := int(r.offset - chunkOffset)

	data, err := r.getChunk(chunkIdx)
	if err != nil {
		return 0, err
	}
	if inChunkOffset >= len(data) {
		if r.offset < r.size {
			return 0, io.ErrUnexpectedEOF
		}
		return 0, io.EOF
	}

	n := copy(p, data[inChunkOffset:])
	r.offset += int64(n)

	// Trigger pipelined multi-chunk background prefetch to hide proxy RTT latency.
	for step := int64(1); step <= int64(r.prefetchAhead); step++ {
		nextIdx := chunkIdx + step
		if nextIdx*r.chunkSize >= r.size {
			break
		}
		r.maybePrefetch(nextIdx)
	}

	return n, nil
}

func (r *StreamReader) getChunk(idx int64) ([]byte, error) {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return nil, io.ErrClosedPipe
	}
	if data, ok := r.cache[idx]; ok {
		r.touchLocked(idx)
		r.mu.Unlock()
		return data, nil
	}
	ch, inFlight := r.prefetch[idx]
	if !inFlight {
		ch = r.startFetchLocked(idx)
	}
	r.mu.Unlock()

	select {
	case res := <-ch:
		return res.data, res.err
	case <-r.ctx.Done():
		return nil, r.ctx.Err()
	}
}

func (r *StreamReader) maybePrefetch(idx int64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return
	}
	if _, ok := r.cache[idx]; ok {
		return
	}
	if _, ok := r.prefetch[idx]; ok {
		return
	}
	if len(r.prefetch) >= r.prefetchAhead {
		return
	}
	r.startFetchLocked(idx)
}

func (r *StreamReader) startFetchLocked(idx int64) chan prefetchResult {
	ch := make(chan prefetchResult, 1)
	r.prefetch[idx] = ch
	offset := idx * r.chunkSize
	limit := int(r.chunkSize)

	expected := r.expectedChunkLen(idx)
	go func() {
		data, err := r.fetch(r.ctx, offset, limit)
		if err == nil {
			if len(data) < expected {
				err = io.ErrUnexpectedEOF
			} else if len(data) > expected {
				data = data[:expected]
			}
		}
		r.mu.Lock()
		delete(r.prefetch, idx)
		if err == nil && !r.closed && r.cache != nil {
			r.cache[idx] = data
			r.touchLocked(idx)
			for len(r.lruOrder) > r.maxCached {
				evict := r.lruOrder[0]
				r.lruOrder = r.lruOrder[1:]
				delete(r.cache, evict)
			}
		}
		r.mu.Unlock()
		ch <- prefetchResult{data: data, err: err}
		close(ch)
	}()

	return ch
}

func (r *StreamReader) touchLocked(idx int64) {
	for i, existing := range r.lruOrder {
		if existing == idx {
			r.lruOrder = append(r.lruOrder[:i], r.lruOrder[i+1:]...)
			break
		}
	}
	r.lruOrder = append(r.lruOrder, idx)
}

func (e *Engine) OpenStream(ctx context.Context, chatID int64, messageID int, fallbackSize int64) (*StreamReader, int64, error) {
	if fallbackSize == 0 && messageID == 0 {
		return NewStreamReader(ctx, 0, downloadChunkSize, 2, func(_ context.Context, _ int64, _ int) ([]byte, error) {
			return nil, nil
		}), 0, nil
	}
	doc, err := e.resolveDocument(ctx, chatID, messageID, false)
	if err != nil {
		return nil, 0, err
	}
	size := doc.size
	if size <= 0 {
		size = fallbackSize
	}
	maxCached := (e.cfg.Telegram.DownloadPrefetchMiB * 1024 * 1024) / downloadChunkSize
	if maxCached < 4 {
		maxCached = 4
	}

	var locMu sync.RWMutex
	curDoc := doc

	fetcher := func(fctx context.Context, offset int64, limit int) ([]byte, error) {
		for attempt := 0; attempt < 2; attempt++ {
			locMu.RLock()
			d := curDoc
			locMu.RUnlock()

			invoker, err := e.client.FileDC(fctx, d.dcID)
			if err != nil {
				return nil, fmt.Errorf("connect file DC %d: %w", d.dcID, err)
			}
			fileAPI := tg.NewClient(invoker)

			var resp tg.UploadFileClass
			err = withFloodRetry(fctx, func() error {
				var gerr error
				resp, gerr = fileAPI.UploadGetFile(fctx, &tg.UploadGetFileRequest{
					Precise:  true,
					Location: d.location,
					Offset:   offset,
					Limit:    limit,
				})
				return gerr
			})
			if err != nil {
				if attempt == 0 && (tgerr.Is(err, "FILE_REFERENCE_EXPIRED") || tgerr.Is(err, "FILE_REFERENCE_INVALID")) {
					refreshed, rerr := e.resolveDocument(fctx, chatID, messageID, true)
					if rerr != nil {
						return nil, rerr
					}
					locMu.Lock()
					curDoc = refreshed
					locMu.Unlock()
					continue
				}
				return nil, fmt.Errorf("upload.getFile offset=%d: %w", offset, err)
			}
			switch f := resp.(type) {
			case *tg.UploadFile:
				return f.Bytes, nil
			case *tg.UploadFileCDNRedirect:
				return nil, fmt.Errorf("unexpected CDN redirect (DC %d)", f.DCID)
			default:
				return nil, fmt.Errorf("unexpected upload.getFile response %T", resp)
			}
		}
		return nil, errors.New("failed to fetch file chunk after file_reference refresh")
	}

	return NewStreamReader(ctx, size, downloadChunkSize, maxCached, fetcher), size, nil
}

// PrefetchDocuments warms docCache for a batch of message IDs using a single
// channels.getMessages RPC (up to 100 IDs per request) and coordinates with
// concurrent resolveDocument calls via docFlight so no duplicate RPCs fire.
func (e *Engine) PrefetchDocuments(ctx context.Context, chatID int64, messageIDs []int) {
	if len(messageIDs) == 0 || chatID >= 0 {
		return
	}
	now := time.Now()
	seen := make(map[int]struct{}, len(messageIDs))
	var pending []int
	var keys []string
	flight := make(chan struct{})

	e.docMu.Lock()
	for _, mid := range messageIDs {
		if mid <= 0 {
			continue
		}
		if _, dup := seen[mid]; dup {
			continue
		}
		seen[mid] = struct{}{}
		key := fmt.Sprintf("%d:%d", chatID, mid)
		if cached, ok := e.docCache[key]; ok && now.Before(cached.expiresAt) {
			continue
		}
		if _, inFlight := e.docFlight[key]; inFlight {
			continue
		}
		e.docFlight[key] = flight
		pending = append(pending, mid)
		keys = append(keys, key)
	}
	e.docMu.Unlock()

	if len(pending) == 0 {
		return
	}
	defer func() {
		e.docMu.Lock()
		for _, k := range keys {
			if e.docFlight[k] == flight {
				delete(e.docFlight, k)
			}
		}
		e.docMu.Unlock()
		close(flight)
	}()

	ch, err := e.ResolveChannel(ctx, chatID)
	if err != nil {
		return
	}

	for start := 0; start < len(pending); start += 100 {
		end := start + 100
		if end > len(pending) {
			end = len(pending)
		}
		batch := pending[start:end]
		inputIDs := make([]tg.InputMessageClass, len(batch))
		for i, id := range batch {
			inputIDs[i] = &tg.InputMessageID{ID: id}
		}
		var res tg.MessagesMessagesClass
		err := withFloodRetry(ctx, func() error {
			var gerr error
			res, gerr = e.API().ChannelsGetMessages(ctx, &tg.ChannelsGetMessagesRequest{
				Channel: ch,
				ID:      inputIDs,
			})
			return gerr
		})
		if err != nil {
			continue
		}
		e.cacheMessagesDocs(chatID, extractMessages(res))
	}
}

func extractMessages(res tg.MessagesMessagesClass) []tg.MessageClass {
	switch m := res.(type) {
	case *tg.MessagesChannelMessages:
		return m.Messages
	case *tg.MessagesMessages:
		return m.Messages
	case *tg.MessagesMessagesSlice:
		return m.Messages
	default:
		return nil
	}
}

func (e *Engine) cacheMessagesDocs(chatID int64, msgs []tg.MessageClass) map[int]cachedDoc {
	parsed := make(map[int]cachedDoc, len(msgs))
	exp := time.Now().Add(docCacheTTL)
	for _, raw := range msgs {
		msg, ok := raw.(*tg.Message)
		if !ok {
			continue
		}
		docMedia, ok := msg.Media.(*tg.MessageMediaDocument)
		if !ok {
			continue
		}
		doc, ok := docMedia.Document.(*tg.Document)
		if !ok {
			continue
		}
		thumbType, inlineThumb := pickBestThumb(doc.Thumbs)
		parsed[msg.ID] = cachedDoc{
			location: &tg.InputDocumentFileLocation{
				ID:            doc.ID,
				AccessHash:    doc.AccessHash,
				FileReference: doc.FileReference,
			},
			dcID:        doc.DCID,
			size:        doc.Size,
			thumbSize:   thumbType,
			inlineThumb: inlineThumb,
			expiresAt:   exp,
		}
	}
	if len(parsed) > 0 {
		e.docMu.Lock()
		if len(e.docCache)+len(parsed) >= 2048 {
			clear(e.docCache)
		}
		for mid, cd := range parsed {
			e.docCache[fmt.Sprintf("%d:%d", chatID, mid)] = cd
		}
		e.docMu.Unlock()
	}
	return parsed
}

func (e *Engine) resolveDocument(ctx context.Context, chatID int64, messageID int, forceRefresh bool) (cachedDoc, error) {
	cacheKey := fmt.Sprintf("%d:%d", chatID, messageID)
	if !forceRefresh {
		for {
			e.docMu.RLock()
			if cached, ok := e.docCache[cacheKey]; ok && time.Now().Before(cached.expiresAt) {
				e.docMu.RUnlock()
				return cached, nil
			}
			flight := e.docFlight[cacheKey]
			e.docMu.RUnlock()
			if flight == nil {
				break
			}
			select {
			case <-flight:
				// Re-check cache once batch/single flight completes.
			case <-ctx.Done():
				return cachedDoc{}, ctx.Err()
			}
		}
	}

	ch, err := e.ResolveChannel(ctx, chatID)
	if err != nil {
		return cachedDoc{}, err
	}

	var res tg.MessagesMessagesClass
	err = withFloodRetry(ctx, func() error {
		var gerr error
		res, gerr = e.API().ChannelsGetMessages(ctx, &tg.ChannelsGetMessagesRequest{
			Channel: ch,
			ID:      []tg.InputMessageClass{&tg.InputMessageID{ID: messageID}},
		})
		return gerr
	})
	if err != nil {
		return cachedDoc{}, fmt.Errorf("channels.getMessages(%d): %w", messageID, err)
	}

	parsed := e.cacheMessagesDocs(chatID, extractMessages(res))
	if resolved, ok := parsed[messageID]; ok {
		return resolved, nil
	}

	return cachedDoc{}, fmt.Errorf("Telegram 频道 %d 中未找到消息 %d 对应的文档（可能已被删除）", chatID, messageID)
}

func pickBestThumb(thumbs []tg.PhotoSizeClass) (thumbType string, inline []byte) {
	bestScore := -1
	for _, raw := range thumbs {
		switch t := raw.(type) {
		case *tg.PhotoCachedSize:
			if len(t.Bytes) > 0 && (t.W >= 160 || t.H >= 160) {
				score := thumbScore(t.Type, t.W, t.H) + 50
				if score > bestScore {
					bestScore = score
					thumbType = t.Type
					inline = append([]byte(nil), t.Bytes...)
				}
			}
		case *tg.PhotoSize:
			if t.Type != "" && (t.W >= 160 || t.H >= 160) {
				score := thumbScore(t.Type, t.W, t.H)
				if score > bestScore {
					bestScore = score
					thumbType = t.Type
					inline = nil
				}
			}
		case *tg.PhotoSizeProgressive:
			if t.Type != "" && (t.W >= 160 || t.H >= 160) {
				score := thumbScore(t.Type, t.W, t.H)
				if score > bestScore {
					bestScore = score
					thumbType = t.Type
					inline = nil
				}
			}
		}
	}
	return thumbType, inline
}

func thumbScore(typ string, w, h int) int {
	maxDim := w
	if h > maxDim {
		maxDim = h
	}
	switch typ {
	case "m":
		return 1000 // ~320px, ideal for grid thumbnails
	case "x":
		return 900 // ~800px
	case "s":
		return 700
	default:
		if maxDim >= 240 && maxDim <= 640 {
			return 950
		}
		if maxDim > 640 {
			return 800
		}
		return maxDim
	}
}

// FetchThumbnail fetches Telegram's native small JPEG thumbnail for a document
// (typically 5-30 KiB in 1 RPC) so grid covers load instantly even for large images.
func (e *Engine) FetchThumbnail(ctx context.Context, chatID int64, messageID int) ([]byte, string, error) {
	if messageID <= 0 {
		return nil, "", ErrNoThumbnail
	}
	doc, err := e.resolveDocument(ctx, chatID, messageID, false)
	if err != nil {
		return nil, "", err
	}
	if len(doc.inlineThumb) > 0 {
		return doc.inlineThumb, "image/jpeg", nil
	}
	if doc.thumbSize == "" {
		return nil, "", ErrNoThumbnail
	}

	curDoc := doc
	for attempt := 0; attempt < 2; attempt++ {
		invoker, err := e.client.FileDC(ctx, curDoc.dcID)
		if err != nil {
			return nil, "", fmt.Errorf("connect file DC %d: %w", curDoc.dcID, err)
		}
		fileAPI := tg.NewClient(invoker)
		loc := &tg.InputDocumentFileLocation{
			ID:            curDoc.location.ID,
			AccessHash:    curDoc.location.AccessHash,
			FileReference: curDoc.location.FileReference,
			ThumbSize:     curDoc.thumbSize,
		}
		var out []byte
		var offset int64
		var fetchErr error
		for offset < 2*1024*1024 {
			var resp tg.UploadFileClass
			fetchErr = withFloodRetry(ctx, func() error {
				var gerr error
				resp, gerr = fileAPI.UploadGetFile(ctx, &tg.UploadGetFileRequest{
					Precise:  true,
					Location: loc,
					Offset:   offset,
					Limit:    downloadChunkSize,
				})
				return gerr
			})
			if fetchErr != nil {
				break
			}
			uf, ok := resp.(*tg.UploadFile)
			if !ok {
				fetchErr = fmt.Errorf("unexpected thumb response %T", resp)
				break
			}
			out = append(out, uf.Bytes...)
			if len(uf.Bytes) < downloadChunkSize {
				break
			}
			offset += int64(len(uf.Bytes))
		}
		if fetchErr != nil {
			if attempt == 0 && (tgerr.Is(fetchErr, "FILE_REFERENCE_EXPIRED") || tgerr.Is(fetchErr, "FILE_REFERENCE_INVALID")) {
				refreshed, rerr := e.resolveDocument(ctx, chatID, messageID, true)
				if rerr != nil {
					return nil, "", rerr
				}
				curDoc = refreshed
				if curDoc.thumbSize == "" {
					return nil, "", ErrNoThumbnail
				}
				continue
			}
			return nil, "", fetchErr
		}
		if len(out) == 0 {
			return nil, "", ErrNoThumbnail
		}
		return out, "image/jpeg", nil
	}
	return nil, "", ErrNoThumbnail
}
