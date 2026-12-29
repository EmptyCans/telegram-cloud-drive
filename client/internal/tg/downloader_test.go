package tg

import (
	"bytes"
	"context"
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gotd/td/tgerr"

	"github.com/innboom/telegram-cloud-drive/client/internal/cache"
)

func TestStreamReaderReadSeekAndCache(t *testing.T) {
	payload := make([]byte, 2000)
	for i := range payload {
		payload[i] = byte((i*31 + 7) % 251)
	}
	var calls atomic.Int32
	fetch := func(_ context.Context, offset int64, limit int) ([]byte, error) {
		calls.Add(1)
		if offset >= int64(len(payload)) {
			return nil, nil
		}
		end := offset + int64(limit)
		if end > int64(len(payload)) {
			end = int64(len(payload))
		}
		out := make([]byte, end-offset)
		copy(out, payload[offset:end])
		return out, nil
	}

	sr := NewStreamReader(context.Background(), int64(len(payload)), 512, 4, fetch)
	defer sr.Close()

	// 1. Seek near the end (like MP4 moov atom probe)
	pos, err := sr.Seek(-100, io.SeekEnd)
	if err != nil || pos != 1900 {
		t.Fatalf("seek end got pos=%d err=%v", pos, err)
	}
	tail := make([]byte, 100)
	if _, err := io.ReadFull(sr, tail); err != nil {
		t.Fatalf("read tail: %v", err)
	}
	if !bytes.Equal(tail, payload[1900:]) {
		t.Fatal("tail mismatch")
	}

	// 2. Seek back to 0 and read the whole payload in irregular small chunks
	if _, err := sr.Seek(0, io.SeekStart); err != nil {
		t.Fatalf("seek start: %v", err)
	}
	var got bytes.Buffer
	buf := make([]byte, 137)
	for {
		n, err := sr.Read(buf)
		if n > 0 {
			got.Write(buf[:n])
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("read full: %v", err)
		}
	}
	if !bytes.Equal(got.Bytes(), payload) {
		t.Fatalf("full payload mismatch: got %d bytes", got.Len())
	}

	// 3. Re-read from start should hit in-memory LRU cache (4 chunks fit in cache of 4)
	before := calls.Load()
	if _, err := sr.Seek(250, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	mid := make([]byte, 400)
	if _, err := io.ReadFull(sr, mid); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(mid, payload[250:650]) {
		t.Fatal("mid mismatch")
	}
	if calls.Load() != before {
		t.Fatalf("expected cache hit (calls=%d), got calls=%d", before, calls.Load())
	}
}

func TestStreamReaderConcurrentPipelinedPrefetch(t *testing.T) {
	// 8 chunks of 512 bytes = 4096 bytes, maxCached=8 -> prefetchAhead=4
	payload := make([]byte, 4096)
	for i := range payload {
		payload[i] = byte(i % 251)
	}
	var inFlight atomic.Int32
	var maxInFlight atomic.Int32

	fetch := func(_ context.Context, offset int64, limit int) ([]byte, error) {
		cur := inFlight.Add(1)
		for {
			prev := maxInFlight.Load()
			if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
				break
			}
		}
		defer inFlight.Add(-1)
		// Small work window so multiple prefetched chunks overlap in flight
		for i := 0; i < 50000; i++ {
		}
		end := offset + int64(limit)
		if end > int64(len(payload)) {
			end = int64(len(payload))
		}
		out := make([]byte, end-offset)
		copy(out, payload[offset:end])
		return out, nil
	}

	sr := NewStreamReader(context.Background(), int64(len(payload)), 512, 8, fetch)
	defer sr.Close()

	got, err := io.ReadAll(sr)
	if err != nil {
		t.Fatalf("ReadAll failed: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("payload mismatch")
	}
	if maxInFlight.Load() > 5 {
		t.Fatalf("expected bounded prefetch concurrency, got maxInFlight=%d", maxInFlight.Load())
	}
}

func TestStreamReaderShortReadReturnsUnexpectedEOFAndCloseRace(t *testing.T) {
	// 1. Short read before reaching declared file size must return io.ErrUnexpectedEOF instead of silent io.EOF.
	shortSR := NewStreamReader(context.Background(), 2000, 512, 4, func(_ context.Context, _ int64, _ int) ([]byte, error) {
		return make([]byte, 200), nil
	})
	defer shortSR.Close()

	_, err := io.ReadAll(shortSR)
	if !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("expected io.ErrUnexpectedEOF on truncated chunk, got %v", err)
	}

	// 2. Concurrent Close() while Read() and Seek() are active must be race-free.
	raceSR := NewStreamReader(context.Background(), 8192, 512, 4, func(ctx context.Context, _ int64, limit int) ([]byte, error) {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		default:
			return make([]byte, limit), nil
		}
	})
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		buf := make([]byte, 128)
		for i := 0; i < 50; i++ {
			_, _ = raceSR.Seek(int64((i*64)%4096), io.SeekStart)
			_, _ = raceSR.Read(buf)
		}
	}()
	go func() {
		defer wg.Done()
		_ = raceSR.Close()
	}()
	wg.Wait()
}

func TestStreamReaderSeekCancelsStalePrefetchAndSharesChunkCache(t *testing.T) {
	const totalSize = 8192
	const chunkSize = 512
	payload := make([]byte, totalSize)
	for i := range payload {
		payload[i] = byte((i*17 + 3) % 253)
	}

	prefetchStarted := make(chan int64, 16)
	prefetchCanceled := make(chan int64, 16)
	blockChunk1 := make(chan struct{})
	var headFetches atomic.Int32
	var tailFetches atomic.Int32

	fetch := func(ctx context.Context, offset int64, limit int) ([]byte, error) {
		if offset == 0 {
			headFetches.Add(1)
		} else if offset == totalSize-chunkSize {
			tailFetches.Add(1)
		}
		if offset == chunkSize { // chunk 1 (prefetched after reading chunk 0)
			prefetchStarted <- offset
			select {
			case <-ctx.Done():
				prefetchCanceled <- offset
				return nil, ctx.Err()
			case <-blockChunk1:
			}
		}
		end := offset + int64(limit)
		if end > totalSize {
			end = totalSize
		}
		out := make([]byte, end-offset)
		copy(out, payload[offset:end])
		return out, nil
	}

	shared := NewChunkCache(16)
	sr1 := NewStreamReaderWithSharedCache(context.Background(), totalSize, chunkSize, 4, fetch, shared, -100999, 42)
	defer sr1.Close()

	// Read first 64 bytes from chunk 0 -> triggers background prefetch of chunk 1 (512..1024)
	head := make([]byte, 64)
	if _, err := io.ReadFull(sr1, head); err != nil {
		t.Fatalf("read head: %v", err)
	}
	<-prefetchStarted

	// Far seek to tail (chunk 15) must immediately cancel stale chunk 1 prefetch
	if _, err := sr1.Seek(totalSize-64, io.SeekStart); err != nil {
		t.Fatalf("far seek: %v", err)
	}
	canceledOff := <-prefetchCanceled
	if canceledOff != chunkSize {
		t.Fatalf("expected chunk offset %d to be canceled, got %d", chunkSize, canceledOff)
	}
	close(blockChunk1)

	tail := make([]byte, 64)
	if _, err := io.ReadFull(sr1, tail); err != nil {
		t.Fatalf("read tail: %v", err)
	}
	if !bytes.Equal(tail, payload[totalSize-64:]) {
		t.Fatalf("tail mismatch")
	}
	_ = sr1.Close()

	// A brand-new StreamReader (simulating a second HTTP Range request) must hit shared ChunkCache for chunk 0 & chunk 15 with 0 new fetches
	headBefore := headFetches.Load()
	tailBefore := tailFetches.Load()
	sr2 := NewStreamReaderWithSharedCache(context.Background(), totalSize, chunkSize, 4, fetch, shared, -100999, 42)
	defer sr2.Close()

	head2 := make([]byte, 64)
	if _, err := io.ReadFull(sr2, head2); err != nil {
		t.Fatalf("sr2 read head: %v", err)
	}
	if !bytes.Equal(head2, payload[:64]) {
		t.Fatalf("sr2 head mismatch")
	}
	if headFetches.Load() != headBefore {
		t.Fatalf("expected 0 fetches for shared-cached head chunk, got %d -> %d", headBefore, headFetches.Load())
	}

	// Verify chunk 15 at EOF incurs strictly 0 fetches for the tail chunk
	if _, err := sr2.Seek(totalSize-64, io.SeekStart); err != nil {
		t.Fatalf("sr2 seek tail: %v", err)
	}
	tail2 := make([]byte, 64)
	if _, err := io.ReadFull(sr2, tail2); err != nil {
		t.Fatalf("sr2 read tail: %v", err)
	}
	if !bytes.Equal(tail2, payload[totalSize-64:]) {
		t.Fatalf("sr2 tail mismatch")
	}
	if tailFetches.Load() != tailBefore {
		t.Fatalf("expected 0 fetches for shared-cached tail chunk, got %d -> %d", tailBefore, tailFetches.Load())
	}
}

func TestEvictDocCacheLockedKeepsFresherEntries(t *testing.T) {
	cache := make(map[string]cachedDoc, 12)
	base := time.Now()
	for i := 0; i < 10; i++ {
		cache[string(rune('a'+i))] = cachedDoc{
			size:      int64(i),
			expiresAt: base.Add(time.Duration(i+1) * time.Minute),
		}
	}
	evictDocCacheLocked(cache, base, 2, 10)
	if len(cache) > 8 {
		t.Fatalf("expected cache trimmed to fit incoming entries, got len=%d", len(cache))
	}
	if _, ok := cache["j"]; !ok {
		t.Fatalf("expected newest entry j to survive partial eviction")
	}
	if _, ok := cache["a"]; ok {
		t.Fatalf("expected oldest-expiring entry a to be evicted first")
	}
}

func TestWithRPCRetryTransientAndBoundedFloodWait(t *testing.T) {
	// 1. Transient io.ErrUnexpectedEOF retries and succeeds.
	var attempts atomic.Int32
	err := withRPCRetry(context.Background(), func() error {
		if attempts.Add(1) < 3 {
			return io.ErrUnexpectedEOF
		}
		return nil
	})
	if err != nil {
		t.Fatalf("expected transient retry to recover, got %v", err)
	}
	if attempts.Load() != 3 {
		t.Fatalf("expected 3 attempts, got %d", attempts.Load())
	}

	// 2. Non-transient application error fails immediately without wasting retries.
	var appAttempts atomic.Int32
	appErr := errors.New("CHAT_WRITE_FORBIDDEN")
	err = withRPCRetry(context.Background(), func() error {
		appAttempts.Add(1)
		return appErr
	})
	if !errors.Is(err, appErr) || appAttempts.Load() != 1 {
		t.Fatalf("expected non-transient error to fail in 1 attempt, got attempts=%d err=%v", appAttempts.Load(), err)
	}

	// 3. Huge FLOOD_WAIT (>60s) fails fast instead of hanging the caller.
	start := time.Now()
	hugeFlood := tgerr.New(420, "FLOOD_WAIT_3600")
	err = withRPCRetry(context.Background(), func() error {
		return hugeFlood
	})
	if err == nil || time.Since(start) > 2*time.Second {
		t.Fatalf("expected huge FLOOD_WAIT to fail fast, took=%s err=%v", time.Since(start), err)
	}
}

func TestStreamReaderPersistentDiskChunkCacheSurvivesRestartAndPurgesOnDelete(t *testing.T) {
	const totalSize = 4096
	const chunkSize = 512
	payload := make([]byte, totalSize)
	for i := range payload {
		payload[i] = byte((i*29 + 11) % 251)
	}

	var networkFetches atomic.Int32
	fetch := func(_ context.Context, offset int64, limit int) ([]byte, error) {
		networkFetches.Add(1)
		end := offset + int64(limit)
		if end > totalSize {
			end = totalSize
		}
		out := make([]byte, end-offset)
		copy(out, payload[offset:end])
		return out, nil
	}

	diskDir := t.TempDir()
	diskStore := cache.NewDiskCache(diskDir, 1024*1024)

	// Session 1: watch tail chunk (offset 3584..4096, no forward prefetch) and close dialog
	shared1 := NewChunkCache(8)
	shared1.SetDiskStore(diskStore)
	sr1 := NewStreamReaderWithSharedCache(context.Background(), totalSize, chunkSize, 2, fetch, shared1, -100777, 88)
	if _, err := sr1.Seek(totalSize-chunkSize, io.SeekStart); err != nil {
		t.Fatalf("seek tail: %v", err)
	}
	got1 := make([]byte, chunkSize)
	if _, err := io.ReadFull(sr1, got1); err != nil {
		t.Fatalf("read tail: %v", err)
	}
	if !bytes.Equal(got1, payload[totalSize-chunkSize:]) {
		t.Fatalf("tail payload mismatch")
	}
	_ = sr1.Close()

	if cnt, _ := diskStore.Stats(); cnt < 1 {
		t.Fatalf("expected watched chunk to be persisted to DiskCache")
	}

	// Session 2: brand-new ChunkCache & DiskCache over the same directory (simulating client restart)
	fetchesBeforeRestart := networkFetches.Load()
	restartedDisk := cache.NewDiskCache(diskDir, 1024*1024)
	shared2 := NewChunkCache(8)
	shared2.SetDiskStore(restartedDisk)

	sr2 := NewStreamReaderWithSharedCache(context.Background(), totalSize, chunkSize, 2, fetch, shared2, -100777, 88)
	defer sr2.Close()
	if _, err := sr2.Seek(totalSize-chunkSize, io.SeekStart); err != nil {
		t.Fatalf("sr2 seek tail: %v", err)
	}
	got2 := make([]byte, chunkSize)
	if _, err := io.ReadFull(sr2, got2); err != nil {
		t.Fatalf("sr2 read tail from persistent cache: %v", err)
	}
	if !bytes.Equal(got2, payload[totalSize-chunkSize:]) {
		t.Fatalf("restarted tail payload mismatch")
	}
	if networkFetches.Load() != fetchesBeforeRestart {
		t.Fatalf("expected 0 network fetches after restart on cached chunk, got %d -> %d", fetchesBeforeRestart, networkFetches.Load())
	}

	// Deleting/overwriting message 88 must purge both memory and disk chunks
	shared2.PurgeMessages(-100777, []int{88})
	if cnt, bytesLeft := restartedDisk.Stats(); cnt != 0 || bytesLeft != 0 {
		t.Fatalf("expected disk chunks purged after PurgeMessages, got count=%d bytes=%d", cnt, bytesLeft)
	}
}

func TestStreamReaderSetPrefetchAheadZeroDisablesSpeculativeFetches(t *testing.T) {
	const chunkSize = 512
	const totalSize = chunkSize * 16
	payload := make([]byte, totalSize)
	var fetches atomic.Int32

	fetch := func(_ context.Context, offset int64, limit int) ([]byte, error) {
		fetches.Add(1)
		end := min(int64(len(payload)), offset+int64(limit))
		return payload[offset:end], nil
	}

	sr := NewStreamReader(context.Background(), totalSize, chunkSize, 8, fetch)
	defer sr.Close()
	sr.SetPrefetchAhead(0)

	// Perform 3 point-seeks (simulating background FFmpeg keyframe/moov probes).
	for _, off := range []int64{0, chunkSize * 6, chunkSize * 12} {
		if _, err := sr.Seek(off, io.SeekStart); err != nil {
			t.Fatalf("seek %d: %v", off, err)
		}
		buf := make([]byte, 32)
		if _, err := io.ReadFull(sr, buf); err != nil {
			t.Fatalf("read %d: %v", off, err)
		}
	}
	time.Sleep(50 * time.Millisecond)

	if got := fetches.Load(); got != 3 {
		t.Fatalf("expected exactly 3 chunk fetches with SetPrefetchAhead(0), got %d", got)
	}
}

func TestChunkCacheMemoryStatsTracksEvictionAndPurge(t *testing.T) {
	cc := NewChunkCache(4)
	cc.PutMemory(-1001, 10, 0, make([]byte, 1024))
	cc.PutMemory(-1001, 10, 1024, make([]byte, 2048))
	cc.PutMemory(-1001, 11, 0, make([]byte, 512))
	if items, bytes := cc.MemoryStats(); items != 3 || bytes != 3584 {
		t.Fatalf("unexpected MemoryStats after puts: items=%d bytes=%d", items, bytes)
	}

	// Overwrite existing key with different size
	cc.PutMemory(-1001, 10, 0, make([]byte, 512))
	if items, bytes := cc.MemoryStats(); items != 3 || bytes != 3072 {
		t.Fatalf("unexpected MemoryStats after overwrite: items=%d bytes=%d", items, bytes)
	}

	// Insert 2 more items to trigger LRU eviction (cap = 4)
	cc.PutMemory(-1001, 12, 0, make([]byte, 1000))
	cc.PutMemory(-1001, 13, 0, make([]byte, 1000))
	if items, bytes := cc.MemoryStats(); items != 4 || bytes <= 0 {
		t.Fatalf("unexpected MemoryStats after LRU eviction: items=%d bytes=%d", items, bytes)
	}

	cc.PurgeMessages(-1001, []int{10, 12})
	itemsAfterPurge, bytesAfterPurge := cc.MemoryStats()
	if itemsAfterPurge >= 4 || bytesAfterPurge < 0 {
		t.Fatalf("unexpected MemoryStats after PurgeMessages: items=%d bytes=%d", itemsAfterPurge, bytesAfterPurge)
	}

	cc.ClearMemory()
	if items, bytes := cc.MemoryStats(); items != 0 || bytes != 0 {
		t.Fatalf("expected 0 items and 0 bytes after ClearMemory, got items=%d bytes=%d", items, bytes)
	}
}
