package syncer

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/innboom/telegram-cloud-drive/client/internal/cloud"
	"github.com/innboom/telegram-cloud-drive/client/internal/store"
)

func TestTriggerDebouncedCoalescesBursts(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"entries":     []any{},
			"head_seq":    1,
			"next_seq":    1,
			"next_id":     "",
			"has_more":    false,
			"server_time": time.Now().UTC().Format(time.RFC3339Nano),
		})
	}))
	defer srv.Close()

	st, err := store.Open(filepath.Join(t.TempDir(), "mirror.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	sy := New(cloud.New(srv.URL, "token-12345678"), st, 100)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	for i := 0; i < 5; i++ {
		sy.TriggerDebounced(ctx, 80*time.Millisecond, "burst")
		time.Sleep(15 * time.Millisecond)
	}
	time.Sleep(220 * time.Millisecond)

	if got := calls.Load(); got != 1 {
		t.Fatalf("expected 5 burst triggers to coalesce into 1 sync call, got %d", got)
	}
}

func TestFullResyncSerializesWithInFlightSyncOnce(t *testing.T) {
	page1Entered := make(chan struct{})
	releasePage1 := make(chan struct{})
	var enteredOnce atomic.Bool

	entries := []store.Entry{
		{ID: "00000000-0000-0000-0000-000000000001", Kind: "file", Name: "first.txt", Tags: []string{}, StorageMode: "direct", SyncSeq: 2, CreatedAt: "2026-12-28T00:00:00Z"},
		{ID: "00000000-0000-0000-0000-000000000002", Kind: "file", Name: "second.txt", Tags: []string{}, StorageMode: "direct", SyncSeq: 3, CreatedAt: "2026-12-28T00:00:01Z"},
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sinceSeq := r.URL.Query().Get("since_seq")
		if sinceSeq == "2" && enteredOnce.CompareAndSwap(false, true) {
			close(page1Entered)
			<-releasePage1
		}
		var out []store.Entry
		for _, e := range entries {
			if (sinceSeq == "0" && e.SyncSeq > 0) || (sinceSeq == "2" && e.SyncSeq > 2) {
				out = append(out, e)
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"entries":     out,
			"head_seq":    3,
			"next_seq":    3,
			"next_id":     "",
			"has_more":    false,
			"server_time": time.Now().UTC().Format(time.RFC3339Nano),
		})
	}))
	defer srv.Close()

	st, err := store.Open(filepath.Join(t.TempDir(), "mirror.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// Seed local mirror up to seq=2 ("first.txt")
	if err := st.ApplySyncBatch(context.Background(), entries[:1], 2, "", 2, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}

	sy := New(cloud.New(srv.URL, "token-12345678"), st, 100)

	// Start incremental SyncOnce (since_seq=2), pausing mid-flight before ApplySyncBatch(seq=3).
	incDone := make(chan error, 1)
	go func() {
		_, err := sy.SyncOnce(context.Background())
		incDone <- err
	}()
	<-page1Entered

	// Trigger FullResync concurrently; it MUST wait for in-flight SyncOnce rather than wiping entries early!
	resyncDone := make(chan error, 1)
	go func() {
		_, err := sy.FullResync(context.Background())
		resyncDone <- err
	}()

	time.Sleep(30 * time.Millisecond)
	close(releasePage1)

	if err := <-incDone; err != nil {
		t.Fatalf("incremental SyncOnce failed: %v", err)
	}
	if err := <-resyncDone; err != nil {
		t.Fatalf("FullResync failed: %v", err)
	}

	// Both first.txt and second.txt must be present in mirror.db after FullResync completes.
	qres, err := st.QueryEntries(context.Background(), store.QueryOptions{Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if len(qres.Entries) != 2 {
		t.Fatalf("expected 2 entries after concurrent SyncOnce + FullResync, got %d (%+v)", len(qres.Entries), qres.Entries)
	}
}
