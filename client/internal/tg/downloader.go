package tg

import (
	"container/list"
	"context"
	"errors"
	"fmt"
	"io"
	"sort"
	"sync"
	"time"

	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"

	"github.com/innboom/telegram-cloud-drive/client/internal/diag"
)

const (
	downloadChunkSize = 512 * 1024 // 512 KiB, valid aligned limit for upload.getFile
	docCacheTTL       = 30 * time.Minute
	maxDocCacheSize   = 2048
)

var ErrNoThumbnail = errors.New("no telegram thumbnail available")

type chunkFetcher func(ctx context.Context, offset int64, limit int) ([]byte, error)

type chunkCacheKey struct {
	chatID    int64
	messageID int
	offset    int64
}

type chunkCacheEntry struct {
	key  chunkCacheKey
	data []byte
}

// PersistentChunkStore persists aligned media chunks on local disk (e.g. *cache.DiskCache)
// so watched or seeked segments survive preview dialog close and client restarts.
type PersistentChunkStore interface {
	Get(key string) ([]byte, bool)
	Put(key string, data []byte)
	DeletePrefix(prefix string) int
}

func chunkDiskKey(chatID int64, messageID int, offset int64) string {
	return fmt.Sprintf("chunk_%d_%d_%d", chatID, messageID, offset)
}

func chunkDiskPrefix(chatID int64, messageID int) string {
	return fmt.Sprintf("chunk_%d_%d_", chatID, messageID)
}

// ChunkCache is a bounded, thread-safe O(1) in-memory LRU cache (with optional
// L2 disk persistence) shared across independent HTTP Range StreamReaders on the same Engine.
type ChunkCache struct {
	mu       sync.Mutex
	maxItems int
	curBytes int64
	ll       *list.List
	items    map[chunkCacheKey]*list.Element

	diskMu sync.RWMutex
	disk   PersistentChunkStore
}

func NewChunkCache(maxItems int) *ChunkCache {
	if maxItems < 4 {
		maxItems = 64
	}
	return &ChunkCache{
		maxItems: maxItems,
		ll:       list.New(),
		items:    make(map[chunkCacheKey]*list.Element, maxItems),
	}
}

func (c *ChunkCache) SetDiskStore(store PersistentChunkStore) {
	if c == nil {
		return
	}
	c.diskMu.Lock()
	c.disk = store
	c.diskMu.Unlock()
}

func (c *ChunkCache) getDiskStore() PersistentChunkStore {
	if c == nil {
		return nil
	}
	c.diskMu.RLock()
	d := c.disk
	c.diskMu.RUnlock()
	return d
}

func (c *ChunkCache) MemoryStats() (items int, bytes int64) {
	if c == nil {
		return 0, 0
	}
	c.mu.Lock()
	items = c.ll.Len()
	bytes = c.curBytes
	c.mu.Unlock()
	return items, bytes
}

func (c *ChunkCache) ClearMemory() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.ll.Init()
	c.items = make(map[chunkCacheKey]*list.Element, c.maxItems)
	c.curBytes = 0
	c.mu.Unlock()
}

func (c *ChunkCache) PurgeMessages(chatID int64, messageIDs []int) {
	if c == nil || len(messageIDs) == 0 {
		return
	}
	idSet := make(map[int]struct{}, len(messageIDs))
	for _, mid := range messageIDs {
		if mid > 0 {
			idSet[mid] = struct{}{}
		}
	}
	if len(idSet) == 0 {
		return
	}
	c.mu.Lock()
	for k, el := range c.items {
		if k.chatID == chatID {
			if _, match := idSet[k.messageID]; match {
				if entry, ok := el.Value.(*chunkCacheEntry); ok {
					c.curBytes -= int64(len(entry.data))
				}
				c.ll.Remove(el)
				delete(c.items, k)
			}
		}
	}
	if c.curBytes < 0 {
		c.curBytes = 0
	}
	c.mu.Unlock()

	if disk := c.getDiskStore(); disk != nil {
		for mid := range idSet {
			disk.DeletePrefix(chunkDiskPrefix(chatID, mid))
		}
	}
}

func (c *ChunkCache) GetMemory(chatID int64, messageID int, offset int64) ([]byte, bool) {
	if c == nil {
		return nil, false
	}
	key := chunkCacheKey{chatID: chatID, messageID: messageID, offset: offset}
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.items[key]; ok {
		c.ll.MoveToFront(el)
		return el.Value.(*chunkCacheEntry).data, true
	}
	return nil, false
}

func (c *ChunkCache) GetDisk(chatID int64, messageID int, offset int64) ([]byte, bool) {
	disk := c.getDiskStore()
	if disk == nil || messageID <= 0 {
		return nil, false
	}
	return disk.Get(chunkDiskKey(chatID, messageID, offset))
}

func (c *ChunkCache) Get(chatID int64, messageID int, offset int64) ([]byte, bool) {
	if data, ok := c.GetMemory(chatID, messageID, offset); ok {
		return data, true
	}
	if data, ok := c.GetDisk(chatID, messageID, offset); ok && len(data) > 0 {
		c.PutMemory(chatID, messageID, offset, data)
		return data, true
	}
	return nil, false
}

func (c *ChunkCache) PutMemory(chatID int64, messageID int, offset int64, data []byte) {
	if c == nil || len(data) == 0 {
		return
	}
	key := chunkCacheKey{chatID: chatID, messageID: messageID, offset: offset}
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.items[key]; ok {
		c.ll.MoveToFront(el)
		entry := el.Value.(*chunkCacheEntry)
		c.curBytes += int64(len(data)) - int64(len(entry.data))
		entry.data = data
		return
	}
	el := c.ll.PushFront(&chunkCacheEntry{key: key, data: data})
	c.items[key] = el
	c.curBytes += int64(len(data))
	for c.ll.Len() > c.maxItems {
		back := c.ll.Back()
		if back == nil {
			break
		}
		evicted := back.Value.(*chunkCacheEntry)
		c.curBytes -= int64(len(evicted.data))
		c.ll.Remove(back)
		delete(c.items, evicted.key)
	}
	if c.curBytes < 0 {
		c.curBytes = 0
	}
}

func (c *ChunkCache) PutDisk(chatID int64, messageID int, offset int64, data []byte) {
	disk := c.getDiskStore()
	if disk == nil || messageID <= 0 || len(data) == 0 {
		return
	}
	disk.Put(chunkDiskKey(chatID, messageID, offset), data)
}

func (c *ChunkCache) Put(chatID int64, messageID int, offset int64, data []byte) {
	c.PutMemory(chatID, messageID, offset, data)
	c.PutDisk(chatID, messageID, offset, data)
}

type inflightChunk struct {
	ch      chan prefetchResult
	cancel  context.CancelFunc
	waiters int
}

// StreamReader implements io.ReadSeekCloser over aligned chunk fetches with an
// in-memory LRU cache, cancelable speculative prefetching, and optional Engine-wide chunk sharing.
type StreamReader struct {
	ctx           context.Context
	cancel        context.CancelFunc
	size          int64
	chunkSize     int64
	maxCached     int
	prefetchAhead int
	fetch         chunkFetcher

	shared       *ChunkCache
	sharedChatID int64
	sharedMsgID  int
	dcID         int
	sessionKey   string
	origin       string

	mu       sync.Mutex
	offset   int64
	closed   bool
	cache    map[int64][]byte
	lruOrder []int64
	prefetch map[int64]*inflightChunk
}

type prefetchResult struct {
	data []byte
	err  error
}

func NewStreamReader(ctx context.Context, size int64, chunkSize int64, maxCachedChunks int, fetch chunkFetcher) *StreamReader {
	return NewStreamReaderWithSharedCache(ctx, size, chunkSize, maxCachedChunks, fetch, nil, 0, 0)
}

func NewStreamReaderWithSharedCache(
	ctx context.Context,
	size int64,
	chunkSize int64,
	maxCachedChunks int,
	fetch chunkFetcher,
	shared *ChunkCache,
	chatID int64,
	messageID int,
) *StreamReader {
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
	var sessKey string
	if messageID > 0 {
		sessKey = fmt.Sprintf("%d:%d", chatID, messageID)
	}
	origin := diag.OriginFromContext(ctx)
	rctx, cancel := context.WithCancel(ctx)
	return &StreamReader{
		ctx:           rctx,
		cancel:        cancel,
		size:          size,
		chunkSize:     chunkSize,
		maxCached:     maxCachedChunks,
		prefetchAhead: ahead,
		fetch:         fetch,
		shared:        shared,
		sharedChatID:  chatID,
		sharedMsgID:   messageID,
		sessionKey:    sessKey,
		origin:        origin,
		cache:         make(map[int64][]byte, maxCachedChunks),
		prefetch:      make(map[int64]*inflightChunk),
	}
}

func (r *StreamReader) Size() int64 {
	return r.size
}

// SetPrefetchAhead overrides the speculative prefetch window (e.g. 0 for single-frame
// background probes so FFmpeg/metadata seeks do not trigger multi-chunk bursts).
func (r *StreamReader) SetPrefetchAhead(ahead int) {
	if ahead < 0 {
		ahead = 0
	}
	r.mu.Lock()
	r.prefetchAhead = ahead
	r.mu.Unlock()
}

func (r *StreamReader) Close() error {
	r.mu.Lock()
	wasClosed := r.closed
	r.closed = true
	r.cache = nil
	r.lruOrder = nil
	for idx, inf := range r.prefetch {
		delete(r.prefetch, idx)
		if inf.cancel != nil {
			inf.cancel()
		}
	}
	r.mu.Unlock()
	r.cancel()
	if !wasClosed && r.sessionKey != "" {
		diag.CloseStreamSession(r.sessionKey)
	}
	return nil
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
	r.mu.Lock()
	defer r.mu.Unlock()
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

	// Cancel speculative out-of-window prefetches so far seeks immediately free prefetch slots & RPC connections.
	targetIdx := next / r.chunkSize
	maxKeepIdx := targetIdx + int64(r.prefetchAhead)
	canceled := 0
	for idx, inf := range r.prefetch {
		if inf.waiters == 0 && (idx < targetIdx || idx > maxKeepIdx) {
			delete(r.prefetch, idx)
			canceled++
			if inf.cancel != nil {
				inf.cancel()
			}
		}
	}
	if diag.Enabled() && r.sessionKey != "" {
		if canceled > 0 {
			diag.RecordPrefetchCanceled(r.sessionKey, canceled)
		}
		diag.UpdateStreamCursor(r.sessionKey, next)
	}
	return next, nil
}

func (r *StreamReader) Read(p []byte) (int, error) {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return 0, io.ErrClosedPipe
	}
	curOffset := r.offset
	r.mu.Unlock()

	if len(p) == 0 {
		return 0, nil
	}
	if curOffset >= r.size {
		return 0, io.EOF
	}

	chunkIdx := curOffset / r.chunkSize
	chunkOffset := chunkIdx * r.chunkSize
	inChunkOffset := int(curOffset - chunkOffset)

	data, err := r.getChunk(chunkIdx)
	if err != nil {
		return 0, err
	}
	if inChunkOffset >= len(data) {
		if curOffset < r.size {
			return 0, io.ErrUnexpectedEOF
		}
		return 0, io.EOF
	}

	n := copy(p, data[inChunkOffset:])

	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return 0, io.ErrClosedPipe
	}
	if r.offset == curOffset {
		r.offset += int64(n)
	}
	r.mu.Unlock()
	if diag.Enabled() && r.sessionKey != "" {
		diag.UpdateStreamCursor(r.sessionKey, curOffset+int64(n))
	}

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
	offset := idx * r.chunkSize
	expected := r.expectedChunkLen(idx)
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return nil, io.ErrClosedPipe
	}
	if data, ok := r.cache[idx]; ok {
		r.touchLocked(idx)
		r.mu.Unlock()
		diag.RecordChunkCacheHit(r.sessionKey, "local", offset, r.size, len(data))
		return data, nil
	}
	if r.shared != nil && r.sharedMsgID > 0 {
		if data, ok := r.shared.GetMemory(r.sharedChatID, r.sharedMsgID, offset); ok && len(data) == expected {
			r.storeLocalLocked(idx, data)
			r.mu.Unlock()
			diag.RecordChunkCacheHit(r.sessionKey, "l1", offset, r.size, len(data))
			return data, nil
		}
	}
	inf, inFlight := r.prefetch[idx]
	if inFlight {
		inf.waiters++
	} else {
		inf = r.startFetchLocked(idx, 1)
	}
	r.mu.Unlock()

	select {
	case res := <-inf.ch:
		return res.data, res.err
	case <-r.ctx.Done():
		return nil, r.ctx.Err()
	}
}

func (r *StreamReader) maybePrefetch(idx int64) {
	offset := idx * r.chunkSize
	expected := r.expectedChunkLen(idx)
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
	if r.shared != nil && r.sharedMsgID > 0 {
		if data, ok := r.shared.GetMemory(r.sharedChatID, r.sharedMsgID, offset); ok && len(data) == expected {
			r.storeLocalLocked(idx, data)
			diag.RecordChunkCacheHit(r.sessionKey, "l1", offset, r.size, len(data))
			return
		}
	}
	if len(r.prefetch) >= r.prefetchAhead {
		return
	}
	r.startFetchLocked(idx, 0)
}

func (r *StreamReader) storeLocalLocked(idx int64, data []byte) {
	if r.closed || r.cache == nil {
		return
	}
	r.cache[idx] = data
	r.touchLocked(idx)
	for len(r.lruOrder) > r.maxCached {
		evict := r.lruOrder[0]
		r.lruOrder = r.lruOrder[1:]
		delete(r.cache, evict)
	}
}

func (r *StreamReader) startFetchLocked(idx int64, initialWaiters int) *inflightChunk {
	fctx, cancel := context.WithCancel(r.ctx)
	inf := &inflightChunk{
		ch:      make(chan prefetchResult, 1),
		cancel:  cancel,
		waiters: initialWaiters,
	}
	r.prefetch[idx] = inf
	offset := idx * r.chunkSize
	limit := int(r.chunkSize)

	expected := r.expectedChunkLen(idx)
	sessKey := r.sessionKey
	totalSize := r.size
	dcID := r.dcID
	chunkOrigin := r.origin
	if chunkOrigin == "" {
		chunkOrigin = "play"
	}
	if initialWaiters == 0 && chunkOrigin != "sprite" && chunkOrigin != "backfill" {
		chunkOrigin = "prefetch"
	}
	isBgProbe := chunkOrigin == "sprite" || chunkOrigin == "backfill"
	go func() {
		defer cancel()
		var (
			data     []byte
			err      error
			fromDisk bool
		)
		if err = fctx.Err(); err == nil && r.shared != nil && r.sharedMsgID > 0 && expected > 0 {
			if cached, ok := r.shared.GetDisk(r.sharedChatID, r.sharedMsgID, offset); ok && len(cached) == expected {
				data = cached
				fromDisk = true
				diag.RecordChunkCacheHit(sessKey, "l2", offset, totalSize, len(cached))
			}
		}
		if err == nil && !fromDisk {
			if err = fctx.Err(); err == nil {
				diagOn := diag.Enabled()
				var t0 time.Time
				var trace *diag.ChunkCallTrace
				callCtx := fctx
				if diagOn {
					t0 = time.Now()
					callCtx, trace = diag.WithChunkTrace(fctx)
					diag.Global().InflightDL.Add(1)
					if isBgProbe {
						diag.Global().InflightBgDL.Add(1)
					}
					diag.SetStreamChunkState(sessKey, offset, totalSize, diag.BucketInFlight)
				}
				data, err = r.fetch(callCtx, offset, limit)
				if diagOn {
					diag.Global().InflightDL.Add(-1)
					if isBgProbe {
						diag.Global().InflightBgDL.Add(-1)
					}
					if !errors.Is(err, context.Canceled) {
						diag.RecordRemoteChunkFetch(sessKey, chunkOrigin, dcID, offset, totalSize, len(data), time.Since(t0), trace, err)
					}
				}
			}
			if err == nil {
				if len(data) < expected {
					err = io.ErrUnexpectedEOF
				} else if len(data) > expected {
					data = data[:expected]
				}
			}
		}
		if err == nil && r.shared != nil && r.sharedMsgID > 0 {
			r.shared.PutMemory(r.sharedChatID, r.sharedMsgID, offset, data)
			if !fromDisk {
				r.shared.PutDisk(r.sharedChatID, r.sharedMsgID, offset, data)
			}
		}
		r.mu.Lock()
		if r.prefetch[idx] == inf {
			delete(r.prefetch, idx)
		}
		if err == nil {
			r.storeLocalLocked(idx, data)
		}
		r.mu.Unlock()
		inf.ch <- prefetchResult{data: data, err: err}
		close(inf.ch)
	}()

	return inf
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

			resp, actualDC, err := e.invokeUploadGetFile(fctx, d.dcID, &tg.UploadGetFileRequest{
				Precise:  true,
				Location: d.location,
				Offset:   offset,
				Limit:    limit,
			})
			if actualDC > 0 && actualDC != d.dcID {
				locMu.Lock()
				curDoc.dcID = actualDC
				locMu.Unlock()
			}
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

	sr := NewStreamReaderWithSharedCache(ctx, size, downloadChunkSize, maxCached, fetcher, e.chunkCache, chatID, messageID)
	sr.dcID = doc.dcID
	if sr.sessionKey != "" {
		diag.OpenStreamSession(sr.sessionKey, size, downloadChunkSize, doc.dcID)
	}
	return sr, size, nil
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
		now := time.Now()
		e.docMu.Lock()
		evictDocCacheLocked(e.docCache, now, len(parsed), maxDocCacheSize)
		for mid, cd := range parsed {
			e.docCache[fmt.Sprintf("%d:%d", chatID, mid)] = cd
		}
		e.docMu.Unlock()
	}
	return parsed
}

func evictDocCacheLocked(cache map[string]cachedDoc, now time.Time, incoming int, maxCap int) {
	if maxCap <= 0 || len(cache)+incoming <= maxCap {
		return
	}
	for k, v := range cache {
		if !now.Before(v.expiresAt) {
			delete(cache, k)
		}
	}
	if len(cache)+incoming <= maxCap {
		return
	}
	target := (maxCap * 3 / 4) - incoming
	if target < 0 {
		target = 0
	}
	toRemove := len(cache) - target
	if toRemove <= 0 {
		return
	}
	type keyExp struct {
		key string
		exp time.Time
	}
	items := make([]keyExp, 0, len(cache))
	for k, v := range cache {
		items = append(items, keyExp{key: k, exp: v.expiresAt})
	}
	sort.Slice(items, func(i, j int) bool {
		return items[i].exp.Before(items[j].exp)
	})
	if toRemove > len(items) {
		toRemove = len(items)
	}
	for i := 0; i < toRemove; i++ {
		delete(cache, items[i].key)
	}
}

func (e *Engine) resolveDocument(ctx context.Context, chatID int64, messageID int, forceRefresh bool) (cachedDoc, error) {
	cacheKey := fmt.Sprintf("%d:%d", chatID, messageID)
	var ownFlight chan struct{}
	for {
		e.docMu.Lock()
		if !forceRefresh {
			if cached, ok := e.docCache[cacheKey]; ok && time.Now().Before(cached.expiresAt) {
				e.docMu.Unlock()
				return cached, nil
			}
		}
		flight := e.docFlight[cacheKey]
		if flight == nil {
			ownFlight = make(chan struct{})
			e.docFlight[cacheKey] = ownFlight
			e.docMu.Unlock()
			break
		}
		e.docMu.Unlock()

		select {
		case <-flight:
			// An active singleflight or batch prefetch just finished; allow reading its fresh cache result.
			forceRefresh = false
		case <-ctx.Done():
			return cachedDoc{}, ctx.Err()
		}
	}
	defer func() {
		e.docMu.Lock()
		if e.docFlight[cacheKey] == ownFlight {
			delete(e.docFlight, cacheKey)
		}
		e.docMu.Unlock()
		close(ownFlight)
	}()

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
			resp, actualDC, gerr := e.invokeUploadGetFile(ctx, curDoc.dcID, &tg.UploadGetFileRequest{
				Precise:  true,
				Location: loc,
				Offset:   offset,
				Limit:    downloadChunkSize,
			})
			if actualDC > 0 {
				curDoc.dcID = actualDC
			}
			fetchErr = gerr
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
