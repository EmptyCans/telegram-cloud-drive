package webui

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/innboom/telegram-cloud-drive/client/internal/cloud"
	"github.com/innboom/telegram-cloud-drive/client/internal/config"
	"github.com/innboom/telegram-cloud-drive/client/internal/diag"
	"github.com/innboom/telegram-cloud-drive/client/internal/store"
	"github.com/innboom/telegram-cloud-drive/client/internal/syncer"
	"github.com/innboom/telegram-cloud-drive/client/internal/tg"
)

func TestLocalDiagnosticsToggleStreamAndSanitizedExport(t *testing.T) {
	cloudSrv, _ := newMockCloudServer(t)
	defer cloudSrv.Close()

	dir := t.TempDir()
	t.Cleanup(func() {
		diag.Shutdown()
	})
	cfgPath := filepath.Join(dir, "config.toml")
	cfg := &config.Config{
		ConfigPath: cfgPath,
		DataDir:    dir,
		Cloud:      config.CloudConfig{BaseURL: cloudSrv.URL, AdminToken: "test-token-12345"},
		Telegram:   config.TelegramConfig{StorageChatID: -1001234567890, UploadThreads: 4, DownloadPrefetchMiB: 4},
		Proxy:      config.ProxyConfig{URL: "socks5://proxyuser:supersecret@127.0.0.1:1080"},
		Server:     config.ServerConfig{Listen: "127.0.0.1:8788"},
		Sync:       config.SyncConfig{IntervalSeconds: 30, PageSize: 100},
	}
	cfg.Normalize()
	if err := cfg.Save(); err != nil {
		t.Fatalf("save initial config: %v", err)
	}

	st, err := store.Open(filepath.Join(dir, "mirror.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	cc := cloud.New(cfg.Cloud.BaseURL, cfg.Cloud.AdminToken)
	sy := syncer.New(cc, st, 100)
	media := newMockMedia()

	srv := NewServer(cfg, st, cc, sy, media)
	handler := srv.Handler()

	// 1. Non-loopback LAN access to /api/local/diag/* must be rejected with 403 Forbidden
	lanReq := httptest.NewRequest(http.MethodGet, "http://192.168.1.20:8788/api/local/diag/snapshot", nil)
	lanReq.RemoteAddr = "192.168.1.88:54321"
	lanRec := httptest.NewRecorder()
	handler.ServeHTTP(lanRec, lanReq)
	if lanRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for LAN diag access, got %d", lanRec.Code)
	}

	// 2. Toggle diagnostics ON via /api/local/diag/toggle -> persists to config.toml and enables collector
	toggleReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8788/api/local/diag/toggle", strings.NewReader(`{"enabled":true}`))
	toggleReq.RemoteAddr = "127.0.0.1:50001"
	toggleRec := httptest.NewRecorder()
	handler.ServeHTTP(toggleRec, toggleReq)
	if toggleRec.Code != http.StatusOK {
		t.Fatalf("toggle ON failed (%d): %s", toggleRec.Code, toggleRec.Body.String())
	}
	if !diag.Enabled() {
		t.Fatalf("expected diag.Enabled() to be true after toggle")
	}
	reloadedCfg, err := config.Load(cfgPath)
	if err != nil {
		t.Fatalf("reload config: %v", err)
	}
	if !reloadedCfg.Desktop.DiagnosticsEnabled {
		t.Fatalf("expected desktop.diagnostics_enabled = true persisted in config.toml")
	}

	// 3. Perform an MTProto upload & stream open to generate real phase events, Server-Timing, and StreamSession
	upBody := bytes.Repeat([]byte("diagnostics-video-payload-"), 256)
	upReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8788/api/upload?name=Secret_Demo_Clip.mp4&mode=mtproto", bytes.NewReader(upBody))
	upReq.RemoteAddr = "127.0.0.1:50002"
	upReq.Header.Set("Content-Type", "video/mp4")
	upRec := httptest.NewRecorder()
	handler.ServeHTTP(upRec, upReq)
	if upRec.Code != http.StatusCreated {
		t.Fatalf("upload failed (%d): %s", upRec.Code, upRec.Body.String())
	}
	if stHdr := upRec.Header().Get("Server-Timing"); !strings.Contains(stHdr, "mtproto_upload;dur=") || !strings.Contains(stHdr, `desc="mem_buf"`) {
		t.Fatalf("expected upload Server-Timing header with mem_buf spool tag, got %q", stHdr)
	}
	if leakedUpMem := diag.Global().UploadMemBytes.Load(); leakedUpMem != 0 {
		t.Fatalf("expected UploadMemBytes released to 0 after upload completes, got %d", leakedUpMem)
	}
	var created struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(upRec.Body.Bytes(), &created)

	// 3a-thumb. Verify thumbnail endpoint emits branch Server-Timing (tg_thumb -> disk_hit) and increments thumb_cache_hits
	thumbReq1 := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8788/api/entries/"+created.ID+"/preview?thumb=1", nil)
	thumbReq1.RemoteAddr = "127.0.0.1:50002"
	thumbRec1 := httptest.NewRecorder()
	handler.ServeHTTP(thumbRec1, thumbReq1)
	if thumbRec1.Code != http.StatusOK || !strings.Contains(thumbRec1.Header().Get("Server-Timing"), "tg_thumb;dur=") {
		t.Fatalf("expected tg_thumb Server-Timing on first thumb fetch, code=%d st=%q", thumbRec1.Code, thumbRec1.Header().Get("Server-Timing"))
	}
	thumbReq2 := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8788/api/entries/"+created.ID+"/preview?thumb=1", nil)
	thumbReq2.RemoteAddr = "127.0.0.1:50002"
	thumbRec2 := httptest.NewRecorder()
	handler.ServeHTTP(thumbRec2, thumbReq2)
	if thumbRec2.Code != http.StatusOK || !strings.Contains(thumbRec2.Header().Get("Server-Timing"), `desc="disk_hit"`) {
		t.Fatalf("expected disk_hit Server-Timing on cached thumb fetch, code=%d st=%q", thumbRec2.Code, thumbRec2.Header().Get("Server-Timing"))
	}

	streamReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8788/stream/"+created.ID+"/Secret_Demo_Clip.mp4", nil)
	streamReq.RemoteAddr = "127.0.0.1:50003"
	streamReq.Header.Set("Range", "bytes=0-511")
	streamRec := httptest.NewRecorder()
	handler.ServeHTTP(streamRec, streamReq)
	if streamRec.Code != http.StatusPartialContent {
		t.Fatalf("expected 206 partial content, got %d", streamRec.Code)
	}
	if stHdr := streamRec.Header().Get("Server-Timing"); !strings.Contains(stHdr, "mtproto_open;dur=") {
		t.Fatalf("expected stream Server-Timing header, got %q", stHdr)
	}

	// 3b. Verify stream event recorded true 206 status, exact 512 bytes delivered, and "play" origin;
	// also test /api/local/diag/client-events LAN rejection (403) + loopback player & image open ingestion.
	lanBeacon := httptest.NewRequest(http.MethodPost, "http://192.168.1.20:8788/api/local/diag/client-events", strings.NewReader(`{"events":[]}`))
	lanBeacon.RemoteAddr = "192.168.1.88:54322"
	lanBeaconRec := httptest.NewRecorder()
	handler.ServeHTTP(lanBeaconRec, lanBeacon)
	if lanBeaconRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for LAN client-events access, got %d", lanBeaconRec.Code)
	}

	beaconReq := httptest.NewRequest(
		http.MethodPost,
		"http://127.0.0.1:8788/api/local/diag/client-events",
		strings.NewReader(`{"events":[`+
			`{"kind":"player","level":"warn","action":"rebuffer","entry_id":"`+created.ID+`","name":"Secret_Demo_Clip.mp4","dur_ms":1420.5,"dc_id":4,"detail":"at 00:18 · #1 (recovered)","phases":[{"name":"stall","dur_ms":1420.5,"meta":"recovered"}]},`+
			`{"kind":"image","level":"info","action":"image_open","entry_id":"img-1","name":"Secret_Demo_Clip_Cover.png","size":3145728,"dur_ms":86.4,"ttfb_ms":42.0,"detail":"4000×3000 · bitmap 45.8 MiB","phases":[{"name":"blob_fetch","dur_ms":42.0},{"name":"img_decode","dur_ms":44.4,"meta":"4000x3000"}]}`+
			`]}`),
	)
	beaconReq.RemoteAddr = "127.0.0.1:50006"
	beaconRec := httptest.NewRecorder()
	handler.ServeHTTP(beaconRec, beaconReq)
	if beaconRec.Code != http.StatusOK {
		t.Fatalf("client-events ingestion failed (%d): %s", beaconRec.Code, beaconRec.Body.String())
	}

	snapCheck := diag.Global().GetSnapshot()
	if snapCheck.Counters.ThumbCacheHits < 1 {
		t.Fatalf("expected ThumbCacheHits >= 1, got %d", snapCheck.Counters.ThumbCacheHits)
	}
	var sawUploadHeapDetail, sawTrue206Stream, sawPlayerRebuffer, sawImageOpen bool
	for _, ev := range snapCheck.Events {
		if ev.Kind == "upload" && strings.Contains(ev.Detail, "spool=") && strings.Contains(ev.Detail, "heap ") {
			sawUploadHeapDetail = true
		}
		if ev.Kind == "stream" && ev.EntryID == created.ID {
			if ev.Status != http.StatusPartialContent || ev.Size != 512 || ev.Origin != "play" {
				t.Fatalf("unexpected stream diag event: status=%d size=%d origin=%q", ev.Status, ev.Size, ev.Origin)
			}
			sawTrue206Stream = true
		}
		if ev.Kind == "player" && ev.Method == "rebuffer" && ev.Origin == "player" && ev.Source == "browser" {
			sawPlayerRebuffer = true
		}
		if ev.Kind == "image" && ev.Method == "image_open" && ev.Origin == "image" && strings.Contains(ev.Detail, "bitmap 45.8 MiB") {
			sawImageOpen = true
		}
	}
	if !sawUploadHeapDetail || !sawTrue206Stream || !sawPlayerRebuffer || !sawImageOpen {
		t.Fatalf("missing expected diag events: uploadHeap=%v stream206=%v playerRebuffer=%v imageOpen=%v",
			sawUploadHeapDetail, sawTrue206Stream, sawPlayerRebuffer, sawImageOpen)
	}

	// 4. Verify SSE /api/local/diag/stream emits init + tick frames
	sseSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.RemoteAddr = "127.0.0.1:50004"
		handler.ServeHTTP(w, r)
	}))
	defer sseSrv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	sseHttpReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, sseSrv.URL+"/api/local/diag/stream", nil)
	sseResp, err := http.DefaultClient.Do(sseHttpReq)
	if err != nil {
		t.Fatalf("open SSE stream: %v", err)
	}
	defer sseResp.Body.Close()
	scanner := bufio.NewScanner(sseResp.Body)
	var sawInit, sawTick bool
	for scanner.Scan() {
		line := scanner.Text()
		if line == "event: init" {
			sawInit = true
		} else if line == "event: tick" {
			sawTick = true
			break
		}
	}
	if !sawInit || !sawTick {
		t.Fatalf("expected SSE init and tick events, got sawInit=%v sawTick=%v", sawInit, sawTick)
	}

	// 5. Export anonymized diagnostic bundle -> proxy credentials redacted & filenames anonymized
	expReq := httptest.NewRequest(
		http.MethodPost,
		"http://127.0.0.1:8788/api/local/diag/export?anonymize=1",
		strings.NewReader(`{"viewport":"1280x800"}`),
	)
	expReq.RemoteAddr = "127.0.0.1:50005"
	expRec := httptest.NewRecorder()
	handler.ServeHTTP(expRec, expReq)
	if expRec.Code != http.StatusOK {
		t.Fatalf("export failed (%d): %s", expRec.Code, expRec.Body.String())
	}
	rawExport := expRec.Body.String()
	if strings.Contains(rawExport, "supersecret") || strings.Contains(rawExport, "proxyuser") {
		t.Fatalf("proxy credentials leaked in export bundle: %s", rawExport)
	}
	if strings.Contains(rawExport, "Secret_Demo_Clip") {
		t.Fatalf("unredacted filename leaked in anonymized export bundle: %s", rawExport)
	}
	if !strings.Contains(rawExport, `"viewport": "1280x800"`) {
		t.Fatalf("expected merged browser_context in export bundle")
	}
}

type blockingDisconnectMedia struct {
	*mockMedia
	streamStarted chan struct{}
	streamCtxDone chan error
}

func (b *blockingDisconnectMedia) OpenStream(ctx context.Context, _ int64, _ int, _ int64) (*tg.StreamReader, int64, error) {
	select {
	case b.streamStarted <- struct{}{}:
	default:
	}
	<-ctx.Done()
	select {
	case b.streamCtxDone <- ctx.Err():
	default:
	}
	return nil, 0, ctx.Err()
}

func TestWithEphemeralLoopbackStreamCancelsImmediatelyOnClientDisconnect(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "mirror.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	msgID := "42"
	size := int64(50 * 1024 * 1024)
	mimeType := "video/mp4"
	entry := store.Entry{
		ID:                "vid-disconnect-test",
		Kind:              "file",
		Name:              "big.mp4",
		Size:              &size,
		Mime:              &mimeType,
		StorageMode:       "telegram",
		TelegramMessageID: &msgID,
		SyncSeq:           1,
	}
	if err := st.ApplySyncBatch(context.Background(), []store.Entry{entry}, 1, entry.ID, 1, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("seed entry: %v", err)
	}

	cfg := &config.Config{
		DataDir:  dir,
		Telegram: config.TelegramConfig{StorageChatID: -1001234567890},
		Server:   config.ServerConfig{Listen: "127.0.0.1:0"},
	}
	cfg.Normalize()

	bm := &blockingDisconnectMedia{
		mockMedia:     newMockMedia(),
		streamStarted: make(chan struct{}, 1),
		streamCtxDone: make(chan error, 1),
	}
	srv := NewServer(cfg, st, nil, nil, bm)

	// Outer workCtx is 90s (like async sprite generation), while HTTP client aborts after 40ms.
	workCtx, workCancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer workCancel()

	srv.withEphemeralLoopbackStream(workCtx, &entry, func(streamURL string) {
		reqCtx, reqCancel := context.WithCancel(context.Background())
		go func() {
			<-bm.streamStarted
			time.Sleep(40 * time.Millisecond)
			reqCancel()
		}()
		req, _ := http.NewRequestWithContext(reqCtx, http.MethodGet, streamURL, nil)
		resp, _ := http.DefaultClient.Do(req)
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}

		select {
		case cerr := <-bm.streamCtxDone:
			if cerr == nil {
				t.Fatalf("expected non-nil cancellation error when loopback client disconnected")
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("loopback stream context leaked after client disconnect instead of cancelling immediately")
		}
	})
}
