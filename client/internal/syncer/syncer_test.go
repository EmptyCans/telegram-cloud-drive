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
