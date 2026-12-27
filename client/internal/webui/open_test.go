package webui

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/innboom/telegram-cloud-drive/client/internal/config"
	"github.com/innboom/telegram-cloud-drive/client/internal/store"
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
