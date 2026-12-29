package diag

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"math"
	"runtime"
	"runtime/metrics"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

const (
	SeriesCap      = 240  // 240 * 500ms = 120 seconds of high-resolution curves
	EventsCap      = 1000 // in-memory structured event waterfall ring
	ChunkStripBins = 96   // visual buckets per active stream
	MaxSessions    = 16
	SampleInterval = 500 * time.Millisecond
)

// Chunk strip bucket states (ordered by priority for display).
const (
	BucketEmpty    uint8 = 0
	BucketDiskL2   uint8 = 1
	BucketMemL1    uint8 = 2
	BucketInFlight uint8 = 3
)

type PhaseSpan struct {
	Name  string  `json:"name"`
	DurMs float64 `json:"dur_ms"`
	Meta  string  `json:"meta,omitempty"`
}

type originCtxKey struct{}
type chunkTraceCtxKey struct{}

// WithOrigin tags a context with the logical initiator of a stream/chunk request
// ("play", "prefetch", "download", "sprite", "backfill", "webdav").
func WithOrigin(ctx context.Context, origin string) context.Context {
	if ctx == nil || origin == "" {
		return ctx
	}
	return context.WithValue(ctx, originCtxKey{}, origin)
}

// OriginFromContext extracts the logical initiator tag from ctx, or "" if unset.
func OriginFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	v, _ := ctx.Value(originCtxKey{}).(string)
	return v
}

// ChunkCallTrace captures per-chunk pool slot wait, dial handshake, and pure wire RPC timings.
type ChunkCallTrace struct {
	SlotWaitMs float64
	DialMs     float64
	RPCMs      float64
	Route      string
}

func WithChunkTrace(ctx context.Context) (context.Context, *ChunkCallTrace) {
	tr := &ChunkCallTrace{}
	return context.WithValue(ctx, chunkTraceCtxKey{}, tr), tr
}

func ChunkTraceFromContext(ctx context.Context) *ChunkCallTrace {
	if ctx == nil {
		return nil
	}
	tr, _ := ctx.Value(chunkTraceCtxKey{}).(*ChunkCallTrace)
	return tr
}

type DCPoolSnapshot struct {
	DCID            int    `json:"dc_id"`
	Mode            string `json:"mode"` // "regular" | "media_only"
	MaxSlots        int    `json:"max_slots"`
	AllocatedSlots  int    `json:"allocated_slots"`
	FreeSlots       int    `json:"free_slots"`
	InUseSlots      int    `json:"in_use_slots"`
	PrimaryFastHits uint64 `json:"primary_fast_hits"`
	SlotDials       uint64 `json:"slot_dials"`
	DialFallbacks   uint64 `json:"dial_fallbacks"`
	SlotEvictions   uint64 `json:"slot_evictions"`
}

type Event struct {
	Seq     uint64      `json:"seq"`
	Ts      int64       `json:"ts"`
	Kind    string      `json:"kind"`   // "upload" | "stream" | "chunk" | "player" | "ffmpeg" | "flood_wait" | "rpc_retry" | "dc_conn" | "sync" | "api"
	Level   string      `json:"level"`  // "info" | "warn" | "error"
	Origin  string      `json:"origin,omitempty"` // "play" | "prefetch" | "download" | "sprite" | "backfill" | "webdav" | "player"
	EntryID string      `json:"entry_id,omitempty"`
	Name    string      `json:"name,omitempty"`
	Method  string      `json:"method,omitempty"`
	Status  int         `json:"status,omitempty"`
	Size    int64       `json:"size,omitempty"`
	Offset  int64       `json:"offset,omitempty"`
	DurMs   float64     `json:"dur_ms,omitempty"`
	TTFBMs  float64     `json:"ttfb_ms,omitempty"`
	DCID    int         `json:"dc_id,omitempty"`
	Source  string      `json:"source,omitempty"` // "local" | "l1" | "l2" | "mtproto" | "cloud"
	Detail  string      `json:"detail,omitempty"`
	Phases  []PhaseSpan `json:"phases,omitempty"`
}

type TimePoint struct {
	Ts            int64   `json:"ts"`
	UpBps         int64   `json:"up_bps"`
	DownBps       int64   `json:"down_bps"`
	RTTP50Ms      float64 `json:"rtt_p50_ms"`
	RTTP95Ms      float64 `json:"rtt_p95_ms"`
	Goroutines    int     `json:"goroutines"`
	HeapMiB       float64 `json:"heap_mib"`
	SysMiB        float64 `json:"sys_mib,omitempty"`
	L1MiB         float64 `json:"l1_mib,omitempty"`
	InflightDL    int32   `json:"inflight_dl"`
	InflightUL       int32   `json:"inflight_ul"`
	ActiveStreams    int32   `json:"active_streams"`
	L1Hits           uint64  `json:"l1_hits"`
	L2Hits           uint64  `json:"l2_hits"`
	RemoteFetches    uint64  `json:"remote_fetches"`
	SeekCancels      uint64  `json:"seek_cancels"`
	FloodWaits       uint64  `json:"flood_waits"`
}

type StreamSession struct {
	Key                string                  `json:"key"`
	EntryID            string                  `json:"entry_id,omitempty"`
	Name               string                  `json:"name,omitempty"`
	Size               int64                   `json:"size"`
	ChunkSize          int64                   `json:"chunk_size"`
	DCID               int                     `json:"dc_id,omitempty"`
	CursorOffset       int64                   `json:"cursor_offset"`
	ActiveReaders      int                     `json:"active_readers"`
	L1Hits             uint64                  `json:"l1_hits"`
	L2Hits             uint64                  `json:"l2_hits"`
	RemoteFetches      uint64                  `json:"remote_fetches"`
	CanceledPrefetches uint64                  `json:"canceled_prefetches"`
	LastChunkRTTMs     float64                 `json:"last_chunk_rtt_ms"`
	AvgChunkRTTMs      float64                 `json:"avg_chunk_rtt_ms"`
	Buckets            [ChunkStripBins]uint8   `json:"buckets"`
	UpdatedAt          int64                   `json:"updated_at"`

	rttSamples uint64
}

type CountersSnapshot struct {
	TotalUpBytes       uint64 `json:"total_up_bytes"`
	TotalDownBytes     uint64 `json:"total_down_bytes"`
	LocalHits          uint64 `json:"local_hits"`
	L1Hits             uint64 `json:"l1_hits"`
	L2Hits             uint64 `json:"l2_hits"`
	ThumbCacheHits     uint64 `json:"thumb_cache_hits,omitempty"`
	RemoteFetches      uint64 `json:"remote_fetches"`
	CanceledPrefetches uint64 `json:"canceled_prefetches"`
	FloodWaits         uint64 `json:"flood_waits"`
	FloodWaitSeconds   uint64 `json:"flood_wait_seconds"`
	RPCRetries         uint64 `json:"rpc_retries"`
	DCDisconnects      uint64 `json:"dc_disconnects"`
	DroppedDiskEvents  uint64 `json:"dropped_disk_events"`
}

type GaugesSnapshot struct {
	Goroutines    int     `json:"goroutines"`
	HeapAllocMiB  float64 `json:"heap_alloc_mib"`
	HeapSysMiB    float64 `json:"heap_sys_mib"`
	L1CacheItems  int     `json:"l1_cache_items,omitempty"`
	L1CacheMiB    float64 `json:"l1_cache_mib,omitempty"`
	InlineBufMiB  float64 `json:"inline_buf_mib,omitempty"`
	UploadMemMiB  float64 `json:"upload_mem_mib,omitempty"`
	InflightDL    int32   `json:"inflight_dl"`
	InflightBgDL  int32   `json:"inflight_bg_dl,omitempty"`
	InflightUL    int32   `json:"inflight_ul"`
	ActiveStreams int32   `json:"active_streams"`
	ActiveUploads int32   `json:"active_uploads"`
	ActiveThumbs  int32   `json:"active_thumbs"`
	ActiveSprites int32   `json:"active_sprites"`
	BackfillQueue int32   `json:"backfill_queue"`
}

type Snapshot struct {
	Enabled       bool             `json:"enabled"`
	Now           int64            `json:"now"`
	DiskFiles     int              `json:"disk_files"`
	DiskBytes     int64            `json:"disk_bytes"`
	Gauges        GaugesSnapshot   `json:"gauges"`
	Counters      CountersSnapshot `json:"counters"`
	LatestPoint   *TimePoint       `json:"latest_point,omitempty"`
	Series        []TimePoint      `json:"series"`
	Streams       []StreamSession  `json:"streams"`
	DCPools       []DCPoolSnapshot `json:"dc_pools,omitempty"`
	Events        []Event          `json:"events"`
	HeadEventSeq  uint64           `json:"head_event_seq"`
}

type Collector struct {
	enabled atomic.Bool

	// Hot-path lock-free counters
	totalUpBytes       atomic.Uint64
	totalDownBytes     atomic.Uint64
	winUpBytes         atomic.Uint64
	winDownBytes       atomic.Uint64
	localHits          atomic.Uint64
	l1Hits             atomic.Uint64
	l2Hits             atomic.Uint64
	thumbCacheHits     atomic.Uint64
	remoteFetches      atomic.Uint64
	winL1Hits          atomic.Uint64
	winL2Hits          atomic.Uint64
	winRemoteFetches   atomic.Uint64
	canceledPrefetches atomic.Uint64
	winSeekCancels     atomic.Uint64
	floodWaits         atomic.Uint64
	floodWaitSeconds   atomic.Uint64
	winFloodWaits      atomic.Uint64
	rpcRetries         atomic.Uint64
	dcDisconnects      atomic.Uint64
	eventSeq           atomic.Uint64

	// Concurrency & in-memory buffer gauges
	InflightDL     atomic.Int32
	InflightBgDL   atomic.Int32
	InflightUL     atomic.Int32
	ActiveStreams  atomic.Int32
	ActiveUploads  atomic.Int32
	ActiveThumbs   atomic.Int32
	ActiveSprites  atomic.Int32
	BackfillQueue  atomic.Int32
	InlineBufBytes atomic.Int64
	UploadMemBytes atomic.Int64

	mu           sync.Mutex
	dir          string
	writer       *rollingDiskWriter
	samplerStop  chan struct{}
	samplerWg    sync.WaitGroup
	lastSampleAt time.Time
	winRTTMs     []float64
	series       []TimePoint
	events       []Event
	sessions     map[string]*StreamSession
	msgToEntry   map[string]entryBinding
	dcPoolsFn    func() []DCPoolSnapshot
	l1StatsFn    func() (int, int64)

	subMu sync.Mutex
	subs  map[chan TickFrame]struct{}
}

type entryBinding struct {
	EntryID string
	Name    string
}

type TickFrame struct {
	Now          int64            `json:"now"`
	DiskFiles    int              `json:"disk_files"`
	DiskBytes    int64            `json:"disk_bytes"`
	Gauges       GaugesSnapshot   `json:"gauges"`
	Counters     CountersSnapshot `json:"counters"`
	Point        TimePoint        `json:"point"`
	Streams      []StreamSession  `json:"streams"`
	DCPools      []DCPoolSnapshot `json:"dc_pools,omitempty"`
	NewEvents    []Event          `json:"new_events,omitempty"`
	HeadEventSeq uint64           `json:"head_event_seq"`
}

var globalCollector = newCollector()

func newCollector() *Collector {
	return &Collector{
		sessions:   make(map[string]*StreamSession),
		msgToEntry: make(map[string]entryBinding),
		subs:       make(map[chan TickFrame]struct{}),
	}
}

func Global() *Collector { return globalCollector }

func (c *Collector) SetDCPoolsProvider(fn func() []DCPoolSnapshot) {
	c.mu.Lock()
	c.dcPoolsFn = fn
	c.mu.Unlock()
}

func (c *Collector) SetL1CacheStatsProvider(fn func() (int, int64)) {
	c.mu.Lock()
	c.l1StatsFn = fn
	c.mu.Unlock()
}

func (c *Collector) currentL1Stats() (int, int64) {
	c.mu.Lock()
	fn := c.l1StatsFn
	c.mu.Unlock()
	if fn == nil {
		return 0, 0
	}
	return fn()
}

func (c *Collector) currentDCPools() []DCPoolSnapshot {
	c.mu.Lock()
	fn := c.dcPoolsFn
	c.mu.Unlock()
	if fn == nil {
		return nil
	}
	return fn()
}

// Enabled is a sub-nanosecond atomic check gating all hot-path instrumentation.
func Enabled() bool { return globalCollector.enabled.Load() }

func Configure(dir string, enable bool) {
	globalCollector.Configure(dir, enable)
}

func Shutdown() {
	globalCollector.Configure("", false)
}

func (c *Collector) Configure(dir string, enable bool) {
	c.mu.Lock()
	if dir != "" {
		c.dir = dir
	}
	wasEnabled := c.enabled.Load()
	if enable == wasEnabled {
		if enable && c.writer == nil && c.dir != "" {
			c.writer = newRollingDiskWriter(c.dir)
		}
		c.mu.Unlock()
		return
	}

	if !enable {
		c.enabled.Store(false)
		stopCh := c.samplerStop
		c.samplerStop = nil
		writer := c.writer
		c.writer = nil
		c.mu.Unlock()

		if stopCh != nil {
			close(stopCh)
			c.samplerWg.Wait()
		}
		if writer != nil {
			writer.Close()
		}
		c.closeAllSubscribers()
		return
	}

	// Transition false -> true
	if c.series == nil {
		c.series = make([]TimePoint, 0, SeriesCap)
	}
	if c.events == nil {
		c.events = make([]Event, 0, EventsCap)
	}
	if c.dir != "" && c.writer == nil {
		c.writer = newRollingDiskWriter(c.dir)
	}
	c.lastSampleAt = time.Now()
	stopCh := make(chan struct{})
	c.samplerStop = stopCh
	c.enabled.Store(true)
	c.samplerWg.Add(1)
	c.mu.Unlock()

	go c.runSamplerLoop(stopCh)
}

func (c *Collector) Subscribe() (chan TickFrame, func()) {
	ch := make(chan TickFrame, 8)
	c.subMu.Lock()
	c.subs[ch] = struct{}{}
	c.subMu.Unlock()
	unsub := func() {
		c.subMu.Lock()
		if _, ok := c.subs[ch]; ok {
			delete(c.subs, ch)
			close(ch)
		}
		c.subMu.Unlock()
	}
	return ch, unsub
}

func (c *Collector) closeAllSubscribers() {
	c.subMu.Lock()
	for ch := range c.subs {
		delete(c.subs, ch)
		close(ch)
	}
	c.subMu.Unlock()
}

func (c *Collector) broadcast(frame TickFrame) {
	c.subMu.Lock()
	for ch := range c.subs {
		select {
		case ch <- frame:
		default:
			// Drop stale frame for slow SSE consumer rather than blocking sampler.
			select {
			case <-ch:
			default:
			}
			select {
			case ch <- frame:
			default:
			}
		}
	}
	c.subMu.Unlock()
}

func readGoMemoryWithoutSTW() (heapAllocMiB, heapSysMiB float64) {
	samples := []metrics.Sample{
		{Name: "/memory/classes/heap/objects:bytes"},
		{Name: "/memory/classes/total:bytes"},
	}
	metrics.Read(samples)
	if samples[0].Value.Kind() == metrics.KindUint64 {
		heapAllocMiB = math.Round((float64(samples[0].Value.Uint64())/(1024*1024))*10) / 10
	}
	if samples[1].Value.Kind() == metrics.KindUint64 {
		heapSysMiB = math.Round((float64(samples[1].Value.Uint64())/(1024*1024))*10) / 10
	}
	return heapAllocMiB, heapSysMiB
}

func CurrentHeapAllocMiB() float64 {
	allocMiB, _ := readGoMemoryWithoutSTW()
	return allocMiB
}

func bytesToRoundMiB(b int64) float64 {
	if b <= 0 {
		return 0
	}
	return math.Round((float64(b)/(1024*1024))*100) / 100
}

func (c *Collector) currentGauges() GaugesSnapshot {
	allocMiB, sysMiB := readGoMemoryWithoutSTW()
	l1Items, l1Bytes := c.currentL1Stats()
	return GaugesSnapshot{
		Goroutines:    runtime.NumGoroutine(),
		HeapAllocMiB:  allocMiB,
		HeapSysMiB:    sysMiB,
		L1CacheItems:  l1Items,
		L1CacheMiB:    bytesToRoundMiB(l1Bytes),
		InlineBufMiB:  bytesToRoundMiB(c.InlineBufBytes.Load()),
		UploadMemMiB:  bytesToRoundMiB(c.UploadMemBytes.Load()),
		InflightDL:    c.InflightDL.Load(),
		InflightBgDL:  c.InflightBgDL.Load(),
		InflightUL:    c.InflightUL.Load(),
		ActiveStreams: c.ActiveStreams.Load(),
		ActiveUploads: c.ActiveUploads.Load(),
		ActiveThumbs:  c.ActiveThumbs.Load(),
		ActiveSprites: c.ActiveSprites.Load(),
		BackfillQueue: c.BackfillQueue.Load(),
	}
}

func (c *Collector) currentCountersLocked() CountersSnapshot {
	var dropped uint64
	if c.writer != nil {
		dropped = c.writer.Dropped()
	}
	return CountersSnapshot{
		TotalUpBytes:       c.totalUpBytes.Load(),
		TotalDownBytes:     c.totalDownBytes.Load(),
		LocalHits:          c.localHits.Load(),
		L1Hits:             c.l1Hits.Load(),
		L2Hits:             c.l2Hits.Load(),
		ThumbCacheHits:     c.thumbCacheHits.Load(),
		RemoteFetches:      c.remoteFetches.Load(),
		CanceledPrefetches: c.canceledPrefetches.Load(),
		FloodWaits:         c.floodWaits.Load(),
		FloodWaitSeconds:   c.floodWaitSeconds.Load(),
		RPCRetries:         c.rpcRetries.Load(),
		DCDisconnects:      c.dcDisconnects.Load(),
		DroppedDiskEvents:  dropped,
	}
}

func (c *Collector) runSamplerLoop(stopCh chan struct{}) {
	defer c.samplerWg.Done()
	ticker := time.NewTicker(SampleInterval)
	defer ticker.Stop()

	var lastBroadcastSeq uint64
	for {
		select {
		case <-stopCh:
			return
		case now := <-ticker.C:
			frame := c.sampleTick(now, &lastBroadcastSeq)
			c.broadcast(frame)
		}
	}
}

func percentileSorted(sorted []float64, p float64) float64 {
	if len(sorted) == 0 {
		return 0
	}
	idx := int(math.Ceil(p*float64(len(sorted)))) - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(sorted) {
		idx = len(sorted) - 1
	}
	return math.Round(sorted[idx]*10) / 10
}

func (c *Collector) sampleTick(now time.Time, lastSeq *uint64) TickFrame {
	upDelta := c.winUpBytes.Swap(0)
	downDelta := c.winDownBytes.Swap(0)
	l1Delta := c.winL1Hits.Swap(0)
	l2Delta := c.winL2Hits.Swap(0)
	remDelta := c.winRemoteFetches.Swap(0)
	seekDelta := c.winSeekCancels.Swap(0)
	fwDelta := c.winFloodWaits.Swap(0)

	gauges := c.currentGauges()

	c.mu.Lock()
	dt := now.Sub(c.lastSampleAt).Seconds()
	if dt <= 0.05 {
		dt = SampleInterval.Seconds()
	}
	c.lastSampleAt = now

	var p50, p95 float64
	if len(c.winRTTMs) > 0 {
		cp := append([]float64(nil), c.winRTTMs...)
		c.winRTTMs = c.winRTTMs[:0]
		sort.Float64s(cp)
		p50 = percentileSorted(cp, 0.50)
		p95 = percentileSorted(cp, 0.95)
	}

	pt := TimePoint{
		Ts:            now.UnixMilli(),
		UpBps:         int64(float64(upDelta) / dt),
		DownBps:       int64(float64(downDelta) / dt),
		RTTP50Ms:      p50,
		RTTP95Ms:      p95,
		Goroutines:    gauges.Goroutines,
		HeapMiB:       gauges.HeapAllocMiB,
		SysMiB:        gauges.HeapSysMiB,
		L1MiB:         gauges.L1CacheMiB,
		InflightDL:    gauges.InflightDL,
		InflightUL:    gauges.InflightUL,
		ActiveStreams: gauges.ActiveStreams,
		L1Hits:        l1Delta,
		L2Hits:        l2Delta,
		RemoteFetches: remDelta,
		SeekCancels:   seekDelta,
		FloodWaits:    fwDelta,
	}
	if len(c.series) >= SeriesCap {
		copy(c.series, c.series[1:])
		c.series[len(c.series)-1] = pt
	} else {
		c.series = append(c.series, pt)
	}

	var newEvents []Event
	headSeq := c.eventSeq.Load()
	if lastSeq != nil && headSeq > *lastSeq {
		for i := len(c.events) - 1; i >= 0; i-- {
			if c.events[i].Seq <= *lastSeq {
				break
			}
			newEvents = append(newEvents, c.events[i])
		}
		for l, r := 0, len(newEvents)-1; l < r; l, r = l+1, r-1 {
			newEvents[l], newEvents[r] = newEvents[r], newEvents[l]
		}
		*lastSeq = headSeq
	}

	streams := c.snapshotStreamsLocked()
	counters := c.currentCountersLocked()
	dir := c.dir
	c.mu.Unlock()

	dFiles, dBytes := DiskStats(dir)
	dcPools := c.currentDCPools()
	return TickFrame{
		Now:          now.UnixMilli(),
		DiskFiles:    dFiles,
		DiskBytes:    dBytes,
		Gauges:       gauges,
		Counters:     counters,
		Point:        pt,
		Streams:      streams,
		DCPools:      dcPools,
		NewEvents:    newEvents,
		HeadEventSeq: headSeq,
	}
}

func (c *Collector) snapshotStreamsLocked() []StreamSession {
	if len(c.sessions) == 0 {
		return []StreamSession{}
	}
	cutoff := time.Now().Add(-15 * time.Minute).UnixMilli()
	out := make([]StreamSession, 0, len(c.sessions))
	for k, s := range c.sessions {
		if s.ActiveReaders <= 0 && s.UpdatedAt < cutoff {
			delete(c.sessions, k)
			continue
		}
		out = append(out, *s)
	}
	sort.Slice(out, func(i, j int) bool {
		if (out[i].ActiveReaders > 0) != (out[j].ActiveReaders > 0) {
			return out[i].ActiveReaders > 0
		}
		return out[i].UpdatedAt > out[j].UpdatedAt
	})
	return out
}

// BindMessageEntry associates a Telegram chatID:messageID with an entry ID & filename for StreamReader sessions.
func BindMessageEntry(key, entryID, name string) {
	if !Enabled() || key == "" {
		return
	}
	c := globalCollector
	c.mu.Lock()
	if len(c.msgToEntry) >= 256 {
		c.msgToEntry = make(map[string]entryBinding)
	}
	c.msgToEntry[key] = entryBinding{EntryID: entryID, Name: name}
	if sess, ok := c.sessions[key]; ok {
		if entryID != "" {
			sess.EntryID = entryID
		}
		if name != "" {
			sess.Name = name
		}
	}
	c.mu.Unlock()
}

func OpenStreamSession(key string, size, chunkSize int64, dcID int) {
	if !Enabled() || key == "" {
		return
	}
	c := globalCollector
	c.mu.Lock()
	defer c.mu.Unlock()
	sess, ok := c.sessions[key]
	if !ok {
		if len(c.sessions) >= MaxSessions {
			var oldestKey string
			var oldestTs int64 = math.MaxInt64
			for k, existing := range c.sessions {
				if existing.ActiveReaders <= 0 && existing.UpdatedAt < oldestTs {
					oldestTs = existing.UpdatedAt
					oldestKey = k
				}
			}
			if oldestKey != "" {
				delete(c.sessions, oldestKey)
			}
		}
		sess = &StreamSession{
			Key:       key,
			Size:      size,
			ChunkSize: chunkSize,
			DCID:      dcID,
		}
		if b, found := c.msgToEntry[key]; found {
			sess.EntryID = b.EntryID
			sess.Name = b.Name
		}
		c.sessions[key] = sess
	}
	if size > 0 {
		sess.Size = size
	}
	if chunkSize > 0 {
		sess.ChunkSize = chunkSize
	}
	if dcID > 0 {
		sess.DCID = dcID
	}
	sess.ActiveReaders++
	sess.UpdatedAt = time.Now().UnixMilli()
}

func CloseStreamSession(key string) {
	if key == "" {
		return
	}
	c := globalCollector
	c.mu.Lock()
	if sess, ok := c.sessions[key]; ok {
		if sess.ActiveReaders > 0 {
			sess.ActiveReaders--
		}
		sess.UpdatedAt = time.Now().UnixMilli()
	}
	c.mu.Unlock()
}

func UpdateStreamCursor(key string, offset int64) {
	if !Enabled() || key == "" {
		return
	}
	c := globalCollector
	c.mu.Lock()
	if sess, ok := c.sessions[key]; ok {
		sess.CursorOffset = offset
		sess.UpdatedAt = time.Now().UnixMilli()
	}
	c.mu.Unlock()
}

func bucketIndex(offset, totalSize int64) int {
	if totalSize <= 0 || offset <= 0 {
		return 0
	}
	if offset >= totalSize {
		return ChunkStripBins - 1
	}
	idx := int((offset * ChunkStripBins) / totalSize)
	if idx < 0 {
		return 0
	}
	if idx >= ChunkStripBins {
		return ChunkStripBins - 1
	}
	return idx
}

func SetStreamChunkState(key string, offset, totalSize int64, state uint8) {
	if !Enabled() || key == "" {
		return
	}
	c := globalCollector
	c.mu.Lock()
	if sess, ok := c.sessions[key]; ok {
		sz := sess.Size
		if totalSize > 0 {
			sz = totalSize
		}
		b := bucketIndex(offset, sz)
		if state == BucketInFlight || state >= sess.Buckets[b] || sess.Buckets[b] == BucketInFlight {
			sess.Buckets[b] = state
		}
		sess.UpdatedAt = time.Now().UnixMilli()
	}
	c.mu.Unlock()
}

func AddUploadBytes(n int64) {
	if !Enabled() || n <= 0 {
		return
	}
	globalCollector.totalUpBytes.Add(uint64(n))
	globalCollector.winUpBytes.Add(uint64(n))
}

func AddDownloadBytes(n int64) {
	if !Enabled() || n <= 0 {
		return
	}
	globalCollector.totalDownBytes.Add(uint64(n))
	globalCollector.winDownBytes.Add(uint64(n))
}

func RecordThumbCacheHit() {
	if !Enabled() {
		return
	}
	globalCollector.thumbCacheHits.Add(1)
}

func RecordChunkCacheHit(sessionKey, tier string, offset, totalSize int64, bytes int) {
	if !Enabled() {
		return
	}
	c := globalCollector
	switch tier {
	case "local":
		c.localHits.Add(1)
	case "l1":
		c.l1Hits.Add(1)
		c.winL1Hits.Add(1)
	case "l2":
		c.l2Hits.Add(1)
		c.winL2Hits.Add(1)
		if bytes > 0 {
			AddDownloadBytes(int64(bytes))
		}
	}
	if sessionKey != "" {
		c.mu.Lock()
		if sess, ok := c.sessions[sessionKey]; ok {
			if tier == "l1" || tier == "local" {
				sess.L1Hits++
				sess.Buckets[bucketIndex(offset, max(sess.Size, totalSize))] = BucketMemL1
			} else if tier == "l2" {
				sess.L2Hits++
				b := bucketIndex(offset, max(sess.Size, totalSize))
				if sess.Buckets[b] < BucketMemL1 {
					sess.Buckets[b] = BucketDiskL2
				}
			}
			sess.UpdatedAt = time.Now().UnixMilli()
		}
		c.mu.Unlock()
	}
}

func RecordRemoteChunkFetch(sessionKey, origin string, dcID int, offset, totalSize int64, bytes int, dur time.Duration, trace *ChunkCallTrace, err error) {
	if !Enabled() {
		return
	}
	c := globalCollector
	durMs := math.Round(float64(dur.Microseconds())/100.0) / 10.0
	if err == nil {
		c.remoteFetches.Add(1)
		c.winRemoteFetches.Add(1)
		if bytes > 0 {
			AddDownloadBytes(int64(bytes))
		}
	}
	var entryID, entryName string
	c.mu.Lock()
	if err == nil && len(c.winRTTMs) < 512 {
		c.winRTTMs = append(c.winRTTMs, durMs)
	}
	if sess, ok := c.sessions[sessionKey]; ok {
		entryID = sess.EntryID
		entryName = sess.Name
		if dcID > 0 {
			sess.DCID = dcID
		}
		b := bucketIndex(offset, max(sess.Size, totalSize))
		if err == nil {
			sess.RemoteFetches++
			sess.LastChunkRTTMs = durMs
			sess.rttSamples++
			if sess.rttSamples == 1 {
				sess.AvgChunkRTTMs = durMs
			} else {
				sess.AvgChunkRTTMs = math.Round((sess.AvgChunkRTTMs*0.8+durMs*0.2)*10) / 10
			}
			sess.Buckets[b] = BucketMemL1
		} else if sess.Buckets[b] == BucketInFlight {
			sess.Buckets[b] = BucketEmpty
		}
		sess.UpdatedAt = time.Now().UnixMilli()
	}
	c.mu.Unlock()

	// Record structured event for failed or slow (>800ms) chunks so disk/memory waterfall stays high-signal!
	if err != nil || dur >= 800*time.Millisecond {
		lvl := "warn"
		detail := "MTProto 分片拉取较慢"
		if err != nil {
			lvl = "error"
			detail = ScrubSensitiveText(err.Error())
		}
		var phases []PhaseSpan
		if trace != nil {
			if trace.SlotWaitMs >= 0.5 {
				phases = append(phases, PhaseSpan{Name: "slot_wait", DurMs: trace.SlotWaitMs})
			}
			if trace.DialMs >= 0.5 {
				phases = append(phases, PhaseSpan{Name: "dial", DurMs: trace.DialMs})
			}
			if trace.RPCMs > 0 || trace.Route != "" {
				phases = append(phases, PhaseSpan{Name: "rpc", DurMs: trace.RPCMs, Meta: trace.Route})
			}
		}
		RecordEvent(Event{
			Kind:    "chunk",
			Level:   lvl,
			Origin:  origin,
			EntryID: entryID,
			Name:    entryName,
			Method:  "upload.getFile",
			Offset:  offset,
			Size:    int64(bytes),
			DurMs:   durMs,
			DCID:    dcID,
			Source:  "mtproto",
			Detail:  detail,
			Phases:  phases,
		})
	}
}

func RecordUploadSampleRTT(dur time.Duration) {
	if !Enabled() {
		return
	}
	durMs := math.Round(float64(dur.Microseconds())/100.0) / 10.0
	c := globalCollector
	c.mu.Lock()
	if len(c.winRTTMs) < 512 {
		c.winRTTMs = append(c.winRTTMs, durMs)
	}
	c.mu.Unlock()
}

func RecordPrefetchCanceled(sessionKey string, count int) {
	if !Enabled() || count <= 0 {
		return
	}
	c := globalCollector
	c.canceledPrefetches.Add(uint64(count))
	c.winSeekCancels.Add(uint64(count))
	if sessionKey != "" {
		c.mu.Lock()
		if sess, ok := c.sessions[sessionKey]; ok {
			sess.CanceledPrefetches += uint64(count)
			for i := range sess.Buckets {
				if sess.Buckets[i] == BucketInFlight {
					sess.Buckets[i] = BucketEmpty
				}
			}
			sess.UpdatedAt = time.Now().UnixMilli()
		}
		c.mu.Unlock()
	}
}

func RecordFloodWait(seconds int, contextOp string) {
	if !Enabled() {
		return
	}
	c := globalCollector
	c.floodWaits.Add(1)
	c.winFloodWaits.Add(1)
	if seconds > 0 {
		c.floodWaitSeconds.Add(uint64(seconds))
	}
	RecordEvent(Event{
		Kind:   "flood_wait",
		Level:  "warn",
		Method: contextOp,
		DurMs:  float64(seconds * 1000),
		Detail: ScrubSensitiveText("Telegram 触发 FLOOD_WAIT 限流退避"),
	})
}

func RecordRPCRetry(contextOp string, backoff time.Duration, err error) {
	if !Enabled() {
		return
	}
	globalCollector.rpcRetries.Add(1)
	det := ""
	if err != nil {
		det = ScrubSensitiveText(err.Error())
	}
	RecordEvent(Event{
		Kind:   "rpc_retry",
		Level:  "warn",
		Method: contextOp,
		DurMs:  math.Round(float64(backoff.Microseconds())/100.0) / 10.0,
		Detail: det,
	})
}

func RecordDCDisconnect(dcID int, err error) {
	if !Enabled() {
		return
	}
	globalCollector.dcDisconnects.Add(1)
	det := ""
	if err != nil {
		det = ScrubSensitiveText(err.Error())
	}
	RecordEvent(Event{
		Kind:   "dc_conn",
		Level:  "warn",
		DCID:   dcID,
		Detail: det,
	})
}

func RecordEvent(ev Event) {
	if !Enabled() {
		return
	}
	c := globalCollector
	ev.Seq = c.eventSeq.Add(1)
	if ev.Ts == 0 {
		ev.Ts = time.Now().UnixMilli()
	}
	if ev.Level == "" {
		ev.Level = "info"
	}
	ev.Detail = ScrubSensitiveText(ev.Detail)

	c.mu.Lock()
	if len(c.events) >= EventsCap {
		copy(c.events, c.events[1:])
		c.events[len(c.events)-1] = ev
	} else {
		c.events = append(c.events, ev)
	}
	w := c.writer
	c.mu.Unlock()

	if w != nil {
		w.Enqueue(ev)
	}
}

func (c *Collector) GetSnapshot() Snapshot {
	gauges := c.currentGauges()
	c.mu.Lock()
	enabled := c.enabled.Load()
	counters := c.currentCountersLocked()
	series := append([]TimePoint(nil), c.series...)
	events := append([]Event(nil), c.events...)
	streams := c.snapshotStreamsLocked()
	dir := c.dir
	headSeq := c.eventSeq.Load()
	c.mu.Unlock()

	var latest *TimePoint
	if len(series) > 0 {
		cp := series[len(series)-1]
		latest = &cp
	}
	dFiles, dBytes := DiskStats(dir)
	dcPools := c.currentDCPools()
	return Snapshot{
		Enabled:      enabled,
		Now:          time.Now().UnixMilli(),
		DiskFiles:    dFiles,
		DiskBytes:    dBytes,
		Gauges:       gauges,
		Counters:     counters,
		LatestPoint:  latest,
		Series:       series,
		Streams:      streams,
		DCPools:      dcPools,
		Events:       events,
		HeadEventSeq: headSeq,
	}
}

func (c *Collector) ClearAll() {
	c.totalUpBytes.Store(0)
	c.totalDownBytes.Store(0)
	c.winUpBytes.Store(0)
	c.winDownBytes.Store(0)
	c.localHits.Store(0)
	c.l1Hits.Store(0)
	c.l2Hits.Store(0)
	c.thumbCacheHits.Store(0)
	c.remoteFetches.Store(0)
	c.canceledPrefetches.Store(0)
	c.floodWaits.Store(0)
	c.floodWaitSeconds.Store(0)
	c.rpcRetries.Store(0)
	c.dcDisconnects.Store(0)

	c.mu.Lock()
	c.series = c.series[:0]
	c.events = c.events[:0]
	c.winRTTMs = c.winRTTMs[:0]
	for k, s := range c.sessions {
		if s.ActiveReaders <= 0 {
			delete(c.sessions, k)
		}
	}
	dir := c.dir
	w := c.writer
	if w != nil {
		w.closeCurrentFile()
	}
	c.mu.Unlock()

	ClearDiskLogs(dir)
}

type ExportBundle struct {
	Schema              string           `json:"schema"`
	ExportedAt          string           `json:"exported_at"`
	Mode                string           `json:"mode"`
	Anonymized          bool             `json:"anonymized"`
	Environment         map[string]any   `json:"environment"`
	Gauges              GaugesSnapshot   `json:"gauges"`
	Counters            CountersSnapshot `json:"counters"`
	DiskLogFiles        int              `json:"disk_log_files"`
	DiskLogBytes        int64            `json:"disk_log_bytes"`
	TimeSeries          []TimePoint      `json:"time_series"`
	ActiveStreams       []StreamSession  `json:"active_streams"`
	DCPools             []DCPoolSnapshot `json:"dc_pools,omitempty"`
	MemoryEvents        []Event          `json:"memory_events"`
	PersistedDiskEvents []Event          `json:"persisted_disk_events"`
}

func (c *Collector) BuildExportBundle(anonymize bool, envInfo map[string]any) ExportBundle {
	c.mu.Lock()
	if c.writer != nil {
		c.writer.flushCurrent()
	}
	dir := c.dir
	c.mu.Unlock()

	snap := c.GetSnapshot()
	diskEvents := ReadTailDiskEvents(dir, 2000)

	var saltBytes [8]byte
	_, _ = rand.Read(saltBytes[:])
	salt := hex.EncodeToString(saltBytes[:])

	if anonymize {
		for i := range snap.Streams {
			if snap.Streams[i].Name != "" {
				snap.Streams[i].Name = AnonymizeFileName(snap.Streams[i].Name, salt)
			}
		}
		for i := range snap.Events {
			if snap.Events[i].Name != "" {
				snap.Events[i].Name = AnonymizeFileName(snap.Events[i].Name, salt)
			}
		}
		for i := range diskEvents {
			if diskEvents[i].Name != "" {
				diskEvents[i].Name = AnonymizeFileName(diskEvents[i].Name, salt)
			}
		}
	}

	if envInfo == nil {
		envInfo = map[string]any{}
	}
	envInfo["go_version"] = runtime.Version()
	envInfo["goos"] = runtime.GOOS
	envInfo["goarch"] = runtime.GOARCH
	envInfo["num_cpu"] = runtime.NumCPU()

	return ExportBundle{
		Schema:              "tcd-diagnostics-v1",
		ExportedAt:          time.Now().UTC().Format(time.RFC3339Nano),
		Mode:                "local_client",
		Anonymized:          anonymize,
		Environment:         envInfo,
		Gauges:              snap.Gauges,
		Counters:            snap.Counters,
		DiskLogFiles:        snap.DiskFiles,
		DiskLogBytes:        snap.DiskBytes,
		TimeSeries:          snap.Series,
		ActiveStreams:       snap.Streams,
		DCPools:             snap.DCPools,
		MemoryEvents:        snap.Events,
		PersistedDiskEvents: diskEvents,
	}
}
