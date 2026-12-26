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

type chunkFetcher func(ctx context.Context, offset int64, limit int) ([]byte, error)

// StreamReader implements io.ReadSeekCloser over aligned chunk fetches with an in-memory LRU cache.
type StreamReader struct {
	ctx       context.Context
	cancel    context.CancelFunc
	size      int64
	chunkSize int64
	maxCached int
	fetch     chunkFetcher

	offset int64
	closed bool

	mu        sync.Mutex
	cache     map[int64][]byte
	lruOrder  []int64
	prefetch  map[int64]chan prefetchResult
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
	rctx, cancel := context.WithCancel(ctx)
	return &StreamReader{
		ctx:       rctx,
		cancel:    cancel,
		size:      size,
		chunkSize: chunkSize,
		maxCached: maxCachedChunks,
		fetch:     fetch,
		cache:     make(map[int64][]byte, maxCachedChunks),
		prefetch:  make(map[int64]chan prefetchResult),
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

func (r *StreamReader) Seek(offset int64, whence int) (int64, error) {
	if r.closed {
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
	if r.closed {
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
		return 0, io.EOF
	}

	n := copy(p, data[inChunkOffset:])
	r.offset += int64(n)

	// Trigger background 1-chunk prefetch for smooth sequential reads & media playback.
	nextIdx := chunkIdx + 1
	if nextIdx*r.chunkSize < r.size {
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
	r.startFetchLocked(idx)
}

func (r *StreamReader) startFetchLocked(idx int64) chan prefetchResult {
	ch := make(chan prefetchResult, 1)
	r.prefetch[idx] = ch
	offset := idx * r.chunkSize
	limit := int(r.chunkSize)

	go func() {
		data, err := r.fetch(r.ctx, offset, limit)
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

func (e *Engine) resolveDocument(ctx context.Context, chatID int64, messageID int, forceRefresh bool) (cachedDoc, error) {
	cacheKey := fmt.Sprintf("%d:%d", chatID, messageID)
	if !forceRefresh {
		e.docMu.RLock()
		if cached, ok := e.docCache[cacheKey]; ok && time.Now().Before(cached.expiresAt) {
			e.docMu.RUnlock()
			return cached, nil
		}
		e.docMu.RUnlock()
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

	var msgs []tg.MessageClass
	switch m := res.(type) {
	case *tg.MessagesChannelMessages:
		msgs = m.Messages
	case *tg.MessagesMessages:
		msgs = m.Messages
	case *tg.MessagesMessagesSlice:
		msgs = m.Messages
	}

	for _, raw := range msgs {
		msg, ok := raw.(*tg.Message)
		if !ok || msg.ID != messageID {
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
		resolved := cachedDoc{
			location: &tg.InputDocumentFileLocation{
				ID:            doc.ID,
				AccessHash:    doc.AccessHash,
				FileReference: doc.FileReference,
			},
			dcID:      doc.DCID,
			size:      doc.Size,
			expiresAt: time.Now().Add(docCacheTTL),
		}
		e.docMu.Lock()
		if len(e.docCache) >= 1024 {
			clear(e.docCache)
		}
		e.docCache[cacheKey] = resolved
		e.docMu.Unlock()
		return resolved, nil
	}

	return cachedDoc{}, fmt.Errorf("Telegram 频道 %d 中未找到消息 %d 对应的文档（可能已被删除）", chatID, messageID)
}
