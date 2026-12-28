package webui

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/innboom/telegram-cloud-drive/client/internal/cloud"
	"github.com/innboom/telegram-cloud-drive/client/internal/config"
	"github.com/innboom/telegram-cloud-drive/client/internal/store"
	"github.com/innboom/telegram-cloud-drive/client/internal/sysopen"
	"github.com/innboom/telegram-cloud-drive/client/internal/tg"
)

type fakeOpener struct {
	defaultPlayer    string
	defaultPlayerOK  bool
	launchedExe      string
	launchedArgs     []string
	launchedURL      string
	openedFilePath   string
	customParseErr   error
	launchCalls      int
	openFileCalls    int
}

func (f *fakeOpener) ParseCustomPlayer(raw string) (string, []string, error) {
	if f.customParseErr != nil {
		return "", nil, f.customParseErr
	}
	parts := strings.Fields(raw)
	if len(parts) == 0 {
		return "", nil, nil
	}
	return parts[0], parts[1:], nil
}

func (f *fakeOpener) ResolveDefaultMediaPlayer(_ string) (string, bool) {
	return f.defaultPlayer, f.defaultPlayerOK
}

func (f *fakeOpener) LaunchPlayer(exe string, extraArgs []string, streamURL string) error {
	f.launchCalls++
	f.launchedExe = exe
	f.launchedArgs = append([]string(nil), extraArgs...)
	f.launchedURL = streamURL
	return nil
}

func (f *fakeOpener) OpenFileWithDefaultApp(filePath string) error {
	f.openFileCalls++
	f.openedFilePath = filePath
	return nil
}

func newDesktopTestServer(t *testing.T, opener *fakeOpener) (*Server, *store.Store, *mockMedia, *httptest.Server, *httptest.Server) {
	t.Helper()
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.toml")
	cfg, err := config.Default(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	cfg.DataDir = filepath.Join(dir, "data")
	cfg.Telegram.APIID = 12345
	cfg.Telegram.APIHash = "test-api-hash-0123456789abcdef"
	cfg.Telegram.BotToken = "123456:test-bot-token"
	cfg.Telegram.StorageChatID = -1001234567890
	if err := cfg.EnsureDataDir(); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(cfg.DBPath())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	media := newMockMedia()
	var intURL string
	srv := NewServer(cfg, st, nil, nil, media, Options{
		DesktopApp:     true,
		InternalToken:  "desktop-secret-token",
		InternalOrigin: func() string { return intURL },
		PickFile: func(_ context.Context, _ string) (string, error) {
			return `C:\Tools\mpv\mpv.exe`, nil
		},
		Opener: opener,
	})
	intTS := httptest.NewServer(srv.HandlerWithMode(ModeInternal))
	intURL = intTS.URL
	extTS := httptest.NewServer(srv.HandlerWithMode(ModeExternal))
	t.Cleanup(func() {
		intTS.Close()
		extTS.Close()
	})
	return srv, st, media, intTS, extTS
}

func seedEntry(t *testing.T, st *store.Store, id, name, mime string, size int64, msgID string, seq int64) {
	t.Helper()
	chatStr := "-1001234567890"
	entry := store.Entry{
		ID:                id,
		Kind:              "file",
		Name:              name,
		Mime:              &mime,
		Size:              &size,
		TelegramChatID:    &chatStr,
		TelegramMessageID: &msgID,
		StorageMode:       "mtproto",
		SyncSeq:           seq,
		CreatedAt:         "2026-12-27T00:00:00Z",
	}
	if err := st.ApplySyncBatch(context.Background(), []store.Entry{entry}, seq, id, seq, "2026-12-27T00:00:00Z"); err != nil {
		t.Fatal(err)
	}
}

func TestDesktopAppConfigFlagAndExternalIsolation(t *testing.T) {
	opener := &fakeOpener{}
	_, _, _, intTS, extTS := newDesktopTestServer(t, opener)

	// Internal desktop channel reports desktopApp=true.
	req, _ := http.NewRequest(http.MethodGet, intTS.URL+"/api/config", nil)
	req.Header.Set("X-Desktop-Token", "desktop-secret-token")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var intCfg map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&intCfg); err != nil {
		t.Fatal(err)
	}
	if intCfg["desktopApp"] != true {
		t.Fatalf("internal /api/config desktopApp = %v, want true", intCfg["desktopApp"])
	}

	// External browser channel reports desktopApp=false and blocks /api/local/open-entry & pick-file.
	extResp, err := http.Get(extTS.URL + "/api/config")
	if err != nil {
		t.Fatal(err)
	}
	defer extResp.Body.Close()
	var extCfg map[string]any
	if err := json.NewDecoder(extResp.Body).Decode(&extCfg); err != nil {
		t.Fatal(err)
	}
	if extCfg["desktopApp"] != false {
		t.Fatalf("external /api/config desktopApp = %v, want false", extCfg["desktopApp"])
	}

	openExt, err := http.Post(extTS.URL+"/api/local/open-entry", "application/json", strings.NewReader(`{"id":"v1"}`))
	if err != nil {
		t.Fatal(err)
	}
	openExt.Body.Close()
	if openExt.StatusCode != http.StatusForbidden {
		t.Fatalf("external open-entry status = %d, want 403", openExt.StatusCode)
	}

	pickExt, err := http.Post(extTS.URL+"/api/local/pick-file", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	pickExt.Body.Close()
	if pickExt.StatusCode != http.StatusForbidden {
		t.Fatalf("external pick-file status = %d, want 403", pickExt.StatusCode)
	}
}

func TestOpenEntryVideoStreamsWithScopedTokenAndIsolation(t *testing.T) {
	opener := &fakeOpener{
		defaultPlayer:   `C:\Program Files\DAUM\PotPlayer\PotPlayerMini64.exe`,
		defaultPlayerOK: true,
	}
	_, st, media, intTS, _ := newDesktopTestServer(t, opener)

	videoBytes := bytes.Repeat([]byte("0123456789abcdef"), 128)
	media.files[2001] = videoBytes
	media.files[2002] = []byte("secret-other-file")
	seedEntry(t, st, "vid-1", "demo movie.mkv", "video/x-matroska", int64(len(videoBytes)), "2001", 10)
	seedEntry(t, st, "vid-2", "other.mkv", "video/x-matroska", 17, "2002", 11)

	req, _ := http.NewRequest(http.MethodPost, intTS.URL+"/api/local/open-entry", strings.NewReader(`{"id":"vid-1"}`))
	req.Header.Set("X-Desktop-Token", "desktop-secret-token")
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("open-entry status = %d, want 200", resp.StatusCode)
	}
	var payload map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if payload["mode"] != "stream" || payload["app"] != "PotPlayerMini64.exe" {
		t.Fatalf("unexpected open-entry payload: %+v", payload)
	}
	if opener.launchCalls != 1 || opener.openFileCalls != 0 {
		t.Fatalf("expected 1 player launch and 0 file opens, got %d / %d", opener.launchCalls, opener.openFileCalls)
	}

	parsed, err := url.Parse(opener.launchedURL)
	if err != nil {
		t.Fatalf("invalid launched URL %q: %v", opener.launchedURL, err)
	}
	tok := parsed.Query().Get("st")
	if tok == "" {
		t.Fatalf("expected scoped stream token in URL %q", opener.launchedURL)
	}

	// Scoped token allows Range playback of vid-1 WITHOUT desktop cookie/header.
	rangeReq, _ := http.NewRequest(http.MethodGet, opener.launchedURL, nil)
	rangeReq.Header.Set("Range", "bytes=16-31")
	rangeResp, err := http.DefaultClient.Do(rangeReq)
	if err != nil {
		t.Fatal(err)
	}
	rangeResp.Body.Close()
	if rangeResp.StatusCode != http.StatusPartialContent {
		t.Fatalf("scoped stream Range status = %d, want 206", rangeResp.StatusCode)
	}

	// Same token MUST NOT access another entry's stream.
	otherURL := intTS.URL + "/stream/vid-2/other.mkv?st=" + url.QueryEscape(tok)
	otherResp, err := http.Get(otherURL)
	if err != nil {
		t.Fatal(err)
	}
	otherResp.Body.Close()
	if otherResp.StatusCode != http.StatusForbidden {
		t.Fatalf("other entry with vid-1 token status = %d, want 403", otherResp.StatusCode)
	}

	// Same token MUST NOT access any /api/* route.
	apiResp, err := http.Get(intTS.URL + "/api/local/config?st=" + url.QueryEscape(tok))
	if err != nil {
		t.Fatal(err)
	}
	apiResp.Body.Close()
	if apiResp.StatusCode != http.StatusForbidden {
		t.Fatalf("api route with stream token status = %d, want 403", apiResp.StatusCode)
	}
}

func TestOpenEntryCustomPlayerAndError(t *testing.T) {
	opener := &fakeOpener{}
	srv, st, media, intTS, _ := newDesktopTestServer(t, opener)

	media.files[3001] = []byte("fake-mp4-data")
	seedEntry(t, st, "vid-custom", "clip.mp4", "video/mp4", 13, "3001", 20)

	// Save custom external player via PUT /api/local/config.
	putReq, _ := http.NewRequest(http.MethodPut, intTS.URL+"/api/local/config",
		strings.NewReader(`{"desktop":{"external_player":"C:/Tools/mpv.exe --ontop"}}`))
	putReq.Header.Set("X-Desktop-Token", "desktop-secret-token")
	putReq.Header.Set("Content-Type", "application/json")
	putResp, err := http.DefaultClient.Do(putReq)
	if err != nil {
		t.Fatal(err)
	}
	putResp.Body.Close()
	if putResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT /api/local/config status = %d", putResp.StatusCode)
	}
	if srv.snapshot().cfg.Desktop.ExternalPlayer != "C:/Tools/mpv.exe --ontop" {
		t.Fatalf("external_player not saved: %q", srv.snapshot().cfg.Desktop.ExternalPlayer)
	}

	openReq, _ := http.NewRequest(http.MethodPost, intTS.URL+"/api/local/open-entry", strings.NewReader(`{"id":"vid-custom"}`))
	openReq.Header.Set("X-Desktop-Token", "desktop-secret-token")
	openResp, err := http.DefaultClient.Do(openReq)
	if err != nil {
		t.Fatal(err)
	}
	openResp.Body.Close()
	if openResp.StatusCode != http.StatusOK {
		t.Fatalf("open-entry with custom player status = %d", openResp.StatusCode)
	}
	if opener.launchedExe != "C:/Tools/mpv.exe" || len(opener.launchedArgs) != 1 || opener.launchedArgs[0] != "--ontop" {
		t.Fatalf("unexpected launch: exe=%q args=%v", opener.launchedExe, opener.launchedArgs)
	}

	// Invalid custom player returns clear 400 error.
	opener.customParseErr = errors.New("找不到指定的外部播放器可执行文件")
	badReq, _ := http.NewRequest(http.MethodPost, intTS.URL+"/api/local/open-entry", strings.NewReader(`{"id":"vid-custom"}`))
	badReq.Header.Set("X-Desktop-Token", "desktop-secret-token")
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatal(err)
	}
	badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid custom player status = %d, want 400", badResp.StatusCode)
	}
}

func TestOpenEntryDownloadsReusesCacheAndClears(t *testing.T) {
	// Default media player unavailable (e.g. UWP) -> falls back to download & ShellExecute.
	opener := &fakeOpener{defaultPlayerOK: false}
	_, st, media, intTS, _ := newDesktopTestServer(t, opener)

	docBytes := []byte("%PDF-1.7 sample document content")
	media.files[4001] = docBytes
	seedEntry(t, st, "doc-1", "季度报告 2026.pdf", "application/pdf", int64(len(docBytes)), "4001", 30)

	callOpen := func() map[string]any {
		req, _ := http.NewRequest(http.MethodPost, intTS.URL+"/api/local/open-entry", strings.NewReader(`{"id":"doc-1"}`))
		req.Header.Set("X-Desktop-Token", "desktop-secret-token")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("open-entry doc status = %d", resp.StatusCode)
		}
		var m map[string]any
		if err := json.NewDecoder(resp.Body).Decode(&m); err != nil {
			t.Fatal(err)
		}
		return m
	}

	// First open downloads from mock MTProto and writes clean filename.
	first := callOpen()
	if first["mode"] != "file" || first["cached"] != false {
		t.Fatalf("first open = %+v, want mode=file cached=false", first)
	}
	if !strings.HasSuffix(opener.openedFilePath, "季度报告 2026.pdf") {
		t.Fatalf("expected original filename preserved, got %q", opener.openedFilePath)
	}
	diskData, err := os.ReadFile(opener.openedFilePath)
	if err != nil || !bytes.Equal(diskData, docBytes) {
		t.Fatalf("downloaded file mismatch: err=%v data=%q", err, string(diskData))
	}

	// Remove from mock MTProto to prove second open uses local open cache with 0 network.
	delete(media.files, 4001)
	second := callOpen()
	if second["mode"] != "file" || second["cached"] != true {
		t.Fatalf("second open = %+v, want mode=file cached=true", second)
	}

	// POST /api/local/clear-cache removes materialized open cache files too.
	clearReq, _ := http.NewRequest(http.MethodPost, intTS.URL+"/api/local/clear-cache", nil)
	clearReq.Header.Set("X-Desktop-Token", "desktop-secret-token")
	clearResp, err := http.DefaultClient.Do(clearReq)
	if err != nil {
		t.Fatal(err)
	}
	clearResp.Body.Close()
	if clearResp.StatusCode != http.StatusOK {
		t.Fatalf("clear-cache status = %d", clearResp.StatusCode)
	}
	if _, err := os.Stat(opener.openedFilePath); !os.IsNotExist(err) {
		t.Fatalf("expected open cache file removed after clear-cache, stat err=%v", err)
	}

	// Pick-file works on internal desktop channel.
	pickReq, _ := http.NewRequest(http.MethodPost, intTS.URL+"/api/local/pick-file", strings.NewReader(`{"title":"Pick"}`))
	pickReq.Header.Set("X-Desktop-Token", "desktop-secret-token")
	pickResp, err := http.DefaultClient.Do(pickReq)
	if err != nil {
		t.Fatal(err)
	}
	defer pickResp.Body.Close()
	if pickResp.StatusCode != http.StatusOK {
		t.Fatalf("pick-file status = %d, want 200", pickResp.StatusCode)
	}
	var pickOut map[string]string
	if err := json.NewDecoder(pickResp.Body).Decode(&pickOut); err != nil {
		t.Fatal(err)
	}
	if pickOut["path"] != `C:\Tools\mpv\mpv.exe` {
		t.Fatalf("pick-file path = %q", pickOut["path"])
	}
}

type steppedUploadMedia struct {
	*mockMedia
	midReached chan struct{}
	release    chan struct{}
}

func (m *steppedUploadMedia) UploadStream(ctx context.Context, chatID int64, name, mimeType string, r io.Reader, size int64, cb func(int64, int64)) (*tg.UploadResult, error) {
	if cb != nil {
		cb(size/2, size)
	}
	close(m.midReached)
	select {
	case <-m.release:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	return m.mockMedia.UploadStream(ctx, chatID, name, mimeType, r, size, cb)
}

func TestUploadRealProgressByTxID(t *testing.T) {
	dir := t.TempDir()
	cfg, err := config.Default(filepath.Join(dir, "config.toml"))
	if err != nil {
		t.Fatal(err)
	}
	cfg.DataDir = filepath.Join(dir, "data")
	cfg.Telegram.APIID = 12345
	cfg.Telegram.APIHash = "test-api-hash-0123456789abcdef"
	cfg.Telegram.BotToken = "123456:test-bot-token"
	cfg.Telegram.StorageChatID = -1001234567890
	if err := cfg.EnsureDataDir(); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(cfg.DBPath())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	var seenCloudTxID string
	cloudMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/config":
			_ = json.NewEncoder(w).Encode(map[string]any{"title": "Test", "maxUploadMiB": 20})
		case "/api/upload":
			seenCloudTxID = r.URL.Query().Get("tx_id")
			_, _ = io.Copy(io.Discard, r.Body)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "small-1"})
		case "/api/entries/register":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "big-1", "name": "movie.mkv"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(cloudMock.Close)

	media := &steppedUploadMedia{
		mockMedia:  newMockMedia(),
		midReached: make(chan struct{}),
		release:    make(chan struct{}),
	}
	srv := NewServer(cfg, st, cloud.New(cloudMock.URL, "admin-secret-123"), nil, media, Options{
		DesktopApp:    true,
		InternalToken: "tok-1",
	})
	ts := httptest.NewServer(srv.HandlerWithMode(ModeInternal))
	t.Cleanup(ts.Close)

	// 1. MTProto upload reports genuine intermediate 50% progress via GET /api/local/transfers?id=<tx_id>.
	payload := bytes.Repeat([]byte("a"), 2048)
	doneCh := make(chan int, 1)
	go func() {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/upload?name=movie.mkv&mode=mtproto&tx_id=tx-mt-1", bytes.NewReader(payload))
		req.Header.Set("X-Desktop-Token", "tok-1")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			doneCh <- 0
			return
		}
		resp.Body.Close()
		doneCh <- resp.StatusCode
	}()

	<-media.midReached
	pollReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/local/transfers?id=tx-mt-1", nil)
	pollReq.Header.Set("X-Desktop-Token", "tok-1")
	pollResp, err := http.DefaultClient.Do(pollReq)
	if err != nil {
		t.Fatal(err)
	}
	var mid struct {
		Transfer *TransferState `json:"transfer"`
	}
	if err := json.NewDecoder(pollResp.Body).Decode(&mid); err != nil {
		t.Fatal(err)
	}
	pollResp.Body.Close()
	if mid.Transfer == nil || mid.Transfer.Status != "uploading" || mid.Transfer.Uploaded != 1024 || mid.Transfer.Size != 2048 {
		t.Fatalf("unexpected mid-upload state: %+v", mid.Transfer)
	}

	close(media.release)
	if code := <-doneCh; code != http.StatusCreated {
		t.Fatalf("mtproto upload status = %d, want 201", code)
	}

	// 2. Small cloud-proxied upload strips tx_id from upstream query & records done state.
	smallReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/upload?name=note.txt&tx_id=tx-small-1", strings.NewReader("hello cloud"))
	smallReq.Header.Set("X-Desktop-Token", "tok-1")
	smallResp, err := http.DefaultClient.Do(smallReq)
	if err != nil {
		t.Fatal(err)
	}
	smallResp.Body.Close()
	if smallResp.StatusCode != http.StatusCreated {
		t.Fatalf("small upload status = %d, want 201", smallResp.StatusCode)
	}
	if seenCloudTxID != "" {
		t.Fatalf("tx_id leaked to cloud Worker: %q", seenCloudTxID)
	}
	smallPollReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/local/transfers?id=tx-small-1", nil)
	smallPollReq.Header.Set("X-Desktop-Token", "tok-1")
	smallPollResp, err := http.DefaultClient.Do(smallPollReq)
	if err != nil {
		t.Fatal(err)
	}
	var fin struct {
		Transfer *TransferState `json:"transfer"`
	}
	if err := json.NewDecoder(smallPollResp.Body).Decode(&fin); err != nil {
		t.Fatal(err)
	}
	smallPollResp.Body.Close()
	if fin.Transfer == nil || fin.Transfer.Status != "done" || fin.Transfer.Uploaded != 11 || fin.Transfer.Size != 11 {
		t.Fatalf("unexpected small upload transfer state: %+v", fin.Transfer)
	}
}

func TestHeadMediaServedDirectlyFromSQLiteWithoutNetwork(t *testing.T) {
	dir := t.TempDir()
	cfg, err := config.Default(filepath.Join(dir, "config.toml"))
	if err != nil {
		t.Fatal(err)
	}
	cfg.DataDir = filepath.Join(dir, "data")
	cfg.Server.PreferCloudPreview = true
	if err := cfg.EnsureDataDir(); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(cfg.DBPath())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	cloudCalls := 0
	cloudMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		cloudCalls++
		w.WriteHeader(http.StatusInternalServerError)
	}))
	t.Cleanup(cloudMock.Close)

	mimeType := "video/mp4"
	size := int64(15 * 1024 * 1024)
	entry := store.Entry{
		ID:          "head-vid-1",
		Kind:        "file",
		Name:        "sample.mp4",
		Mime:        &mimeType,
		Size:        &size,
		StorageMode: "direct",
		SyncSeq:     42,
		CreatedAt:   "2026-12-27T00:00:00Z",
	}
	if err := st.ApplySyncBatch(context.Background(), []store.Entry{entry}, 42, entry.ID, 42, entry.CreatedAt); err != nil {
		t.Fatal(err)
	}

	// Note media=nil and PreferCloudPreview=true; HEAD must still succeed from SQLite with 0 cloud calls.
	srv := NewServer(cfg, st, cloud.New(cloudMock.URL, "admin-secret-123"), nil, nil, Options{
		DesktopApp:    true,
		InternalToken: "tok-head",
	})
	ts := httptest.NewServer(srv.HandlerWithMode(ModeInternal))
	t.Cleanup(ts.Close)

	req, _ := http.NewRequest(http.MethodHead, ts.URL+"/api/entries/head-vid-1/download", nil)
	req.Header.Set("X-Desktop-Token", "tok-head")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("HEAD status = %d, want 200", resp.StatusCode)
	}
	if resp.Header.Get("Accept-Ranges") != "bytes" {
		t.Fatalf("Accept-Ranges = %q, want bytes", resp.Header.Get("Accept-Ranges"))
	}
	if resp.ContentLength != size {
		t.Fatalf("Content-Length = %d, want %d", resp.ContentLength, size)
	}
	if resp.Header.Get("X-Local-Stream") != "/stream/head-vid-1/sample.mp4" {
		t.Fatalf("X-Local-Stream = %q", resp.Header.Get("X-Local-Stream"))
	}
	if cloudCalls != 0 {
		t.Fatalf("expected 0 cloud calls on HEAD, got %d", cloudCalls)
	}

	// GET /api/entries/<id> returns entry metadata for deep-link opening.
	getReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/entries/head-vid-1", nil)
	getReq.Header.Set("X-Desktop-Token", "tok-head")
	getResp, err := http.DefaultClient.Do(getReq)
	if err != nil {
		t.Fatal(err)
	}
	defer getResp.Body.Close()
	if getResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/entries/head-vid-1 status = %d, want 200", getResp.StatusCode)
	}
	var got struct {
		Entry store.Entry `json:"entry"`
	}
	if err := json.NewDecoder(getResp.Body).Decode(&got); err != nil {
		t.Fatal(err)
	}
	if got.Entry.ID != "head-vid-1" || got.Entry.Name != "sample.mp4" {
		t.Fatalf("unexpected GET /api/entries/<id> payload: %+v", got.Entry)
	}
}

func readSSECommand(t *testing.T, br *bufio.Reader) sysopen.DesktopCommand {
	t.Helper()
	var dataLine string
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatalf("read SSE failed: %v", err)
		}
		line = strings.TrimRight(line, "\r\n")
		if strings.HasPrefix(line, "data:") {
			dataLine = strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		}
		if line == "" && dataLine != "" {
			var cmd sysopen.DesktopCommand
			if err := json.Unmarshal([]byte(dataLine), &cmd); err != nil {
				t.Fatalf("unmarshal SSE command %q: %v", dataLine, err)
			}
			return cmd
		}
	}
}

func TestDesktopCommandAndSSEBufferedAndLiveDelivery(t *testing.T) {
	srv, _, _, intTS, extTS := newDesktopTestServer(t, &fakeOpener{})
	t.Cleanup(srv.CloseDesktopEvents)

	var focusCalls atomic.Int32
	srv.SetDesktopFocusHook(func() {
		focusCalls.Add(1)
	})

	// 1. Unauthenticated /_desktop_command is rejected.
	unauthResp, err := http.Post(intTS.URL+"/_desktop_command", "application/json", strings.NewReader(`{"action":"open","id":"e1"}`))
	if err != nil {
		t.Fatal(err)
	}
	unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusForbidden {
		t.Fatalf("unauth /_desktop_command = %d, want 403", unauthResp.StatusCode)
	}

	// 2. External /api/local/events is rejected.
	extResp, err := http.Get(extTS.URL + "/api/local/events")
	if err != nil {
		t.Fatal(err)
	}
	extResp.Body.Close()
	if extResp.StatusCode != http.StatusForbidden {
		t.Fatalf("external /api/local/events = %d, want 403", extResp.StatusCode)
	}

	// 3. Authenticated /_desktop_command before SSE connects is buffered and triggers focus.
	postCmd := func(body string) {
		req, _ := http.NewRequest(http.MethodPost, intTS.URL+"/_desktop_command", strings.NewReader(body))
		req.Header.Set("X-Desktop-Token", "desktop-secret-token")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST /_desktop_command = %d, want 200", resp.StatusCode)
		}
	}
	postCmd(`{"action":"open","id":"entry-buffered","folder":"dir-1","origin":"https://store.y-kh.space"}`)

	// 4. Connect SSE and verify buffered command arrives immediately.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	sseReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, intTS.URL+"/api/local/events", nil)
	sseReq.Header.Set("X-Desktop-Token", "desktop-secret-token")
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatal(err)
	}
	defer sseResp.Body.Close()
	if sseResp.StatusCode != http.StatusOK {
		t.Fatalf("SSE status = %d, want 200", sseResp.StatusCode)
	}

	br := bufio.NewReader(sseResp.Body)
	first := readSSECommand(t, br)
	if first.Action != "open" || first.ID != "entry-buffered" || first.Folder != "dir-1" {
		t.Fatalf("unexpected buffered SSE cmd: %+v", first)
	}

	// 5. Send live command while SSE is connected.
	postCmd(`{"action":"open","id":"entry-live","folder":"dir-2"}`)
	second := readSSECommand(t, br)
	if second.Action != "open" || second.ID != "entry-live" || second.Folder != "dir-2" {
		t.Fatalf("unexpected live SSE cmd: %+v", second)
	}

	// Allow async focus goroutine to finish.
	deadline := time.Now().Add(time.Second)
	for focusCalls.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if focusCalls.Load() < 2 {
		t.Fatalf("focusCalls = %d, want >= 2", focusCalls.Load())
	}

	// 6. Verify /_desktop_auth preserves /?open=... redirect target verbatim.
	noRedirectClient := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	nextTarget := "/?open=entry-cold&folder=dir-9&origin=https%3A%2F%2Fstore.y-kh.space"
	authResp, err := noRedirectClient.Get(intTS.URL + "/_desktop_auth?t=desktop-secret-token&next=" + url.QueryEscape(nextTarget))
	if err != nil {
		t.Fatal(err)
	}
	authResp.Body.Close()
	if authResp.StatusCode != http.StatusFound {
		t.Fatalf("_desktop_auth status = %d, want 302", authResp.StatusCode)
	}
	if loc := authResp.Header.Get("Location"); loc != nextTarget {
		t.Fatalf("_desktop_auth Location = %q, want %q", loc, nextTarget)
	}
}

type stubConnectingController struct {
	mu    sync.RWMutex
	state string
}

func (c *stubConnectingController) UpdateConfig(_ context.Context, _ *config.Config) (RuntimeStatus, error) {
	return c.RuntimeStatus(), nil
}
func (c *stubConnectingController) TestCloud(_ context.Context, _, _ string) (*TestCloudResult, error) {
	return nil, errors.New("not implemented")
}
func (c *stubConnectingController) BindChannel(_ context.Context, _ int64) (*BindChannelResult, error) {
	return nil, errors.New("not implemented")
}
func (c *stubConnectingController) RuntimeStatus() RuntimeStatus {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return RuntimeStatus{MTProtoState: c.state}
}

func TestServeEntryMediaWaitsForMTProtoConnecting(t *testing.T) {
	dir := t.TempDir()
	cfg, err := config.Default(filepath.Join(dir, "config.toml"))
	if err != nil {
		t.Fatal(err)
	}
	cfg.DataDir = filepath.Join(dir, "data")
	cfg.Telegram.StorageChatID = -1001234567890
	if err := cfg.EnsureDataDir(); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(cfg.DBPath())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	payload := []byte("cold-start-mtproto-video-bytes")
	media := newMockMedia()
	media.files[9001] = payload
	seedEntry(t, st, "cold-vid-1", "asmr.mp4", "video/mp4", int64(len(payload)), "9001", 50)

	ctrl := &stubConnectingController{state: "connecting"}
	srv := NewServer(cfg, st, nil, nil, nil, Options{
		DesktopApp:    true,
		InternalToken: "tok-cold",
		Controller:    ctrl,
	})
	ts := httptest.NewServer(srv.HandlerWithMode(ModeInternal))
	t.Cleanup(ts.Close)

	go func() {
		time.Sleep(150 * time.Millisecond)
		srv.UpdateRuntime(cfg, nil, nil, media)
		ctrl.mu.Lock()
		ctrl.state = "ready"
		ctrl.mu.Unlock()
	}()

	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/stream/cold-vid-1/asmr.mp4", nil)
	req.Header.Set("X-Desktop-Token", "tok-cold")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /stream while MTProto connecting status = %d, want 200", resp.StatusCode)
	}
	body, err := io.ReadAll(resp.Body)
	if err != nil || !bytes.Equal(body, payload) {
		t.Fatalf("body = %q (err=%v), want %q", string(body), err, string(payload))
	}
}

func TestOpenEntryBlocksDangerousExecutablesBeforeDownloadAndMarksSafeFiles(t *testing.T) {
	opener := &fakeOpener{}
	_, st, media, intTS, _ := newDesktopTestServer(t, opener)

	media.files[9101] = []byte("MZ-pretend-exe")
	media.files[9102] = []byte("%PDF-1.7 safe document")
	seedEntry(t, st, "exe-1", "setup.exe", "application/octet-stream", 14, "9101", 60)
	seedEntry(t, st, "ps1-1", "run.ps1", "text/plain", 14, "9101", 61)
	seedEntry(t, st, "pdf-1", "manual.pdf", "application/pdf", 22, "9102", 62)

	for _, blockedID := range []string{"exe-1", "ps1-1"} {
		req, _ := http.NewRequest(http.MethodPost, intTS.URL+"/api/local/open-entry", strings.NewReader(`{"id":"`+blockedID+`"}`))
		req.Header.Set("X-Desktop-Token", "desktop-secret-token")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 for dangerous executable %s, got %d", blockedID, resp.StatusCode)
		}
	}
	if opener.openFileCalls != 0 {
		t.Fatalf("expected 0 OS open calls for blocked executables, got %d", opener.openFileCalls)
	}

	// Safe PDF must materialize and invoke OpenFileWithDefaultApp cleanly.
	pdfReq, _ := http.NewRequest(http.MethodPost, intTS.URL+"/api/local/open-entry", strings.NewReader(`{"id":"pdf-1"}`))
	pdfReq.Header.Set("X-Desktop-Token", "desktop-secret-token")
	pdfReq.Header.Set("Content-Type", "application/json")
	pdfResp, err := http.DefaultClient.Do(pdfReq)
	if err != nil {
		t.Fatal(err)
	}
	pdfResp.Body.Close()
	if pdfResp.StatusCode != http.StatusOK || opener.openFileCalls != 1 {
		t.Fatalf("expected 200 and 1 open call for safe PDF, got status=%d calls=%d", pdfResp.StatusCode, opener.openFileCalls)
	}
}
