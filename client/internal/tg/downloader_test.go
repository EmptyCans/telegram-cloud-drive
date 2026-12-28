package tg

import (
	"bytes"
	"context"
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"testing"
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
