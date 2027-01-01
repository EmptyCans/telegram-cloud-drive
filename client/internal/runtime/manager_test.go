package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/innboom/telegram-cloud-drive/client/internal/config"
	"github.com/innboom/telegram-cloud-drive/client/internal/store"
	"github.com/innboom/telegram-cloud-drive/client/internal/tg"
)

func newFakeCloudWorker(t *testing.T, expectedToken string) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/config" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"title":        "Mock Cloud",
				"description":  "Testing",
				"maxUploadMiB": 20,
			})
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+expectedToken {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "unauthorized"})
			return
		}
		switch r.URL.Path {
		case "/api/session":
			_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
		case "/api/sync":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"entries":     []any{},
				"head_seq":    1,
				"next_seq":    1,
				"next_id":     "",
				"has_more":    false,
				"server_time": time.Now().UTC().Format(time.RFC3339Nano),
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
}

func TestDesktopManagerHotToggleWebUIAndConfigPersistence(t *testing.T) {
	cloudSrv := newFakeCloudWorker(t, "secret-admin-token")
	defer cloudSrv.Close()

	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.toml")

	// Start with NO config.toml (first-run onboarding scenario) in DesktopApp + CloudOnly mode.
	mgr, err := NewManager(Options{
		ConfigPath:     cfgPath,
		DesktopApp:     true,
		CloudOnly:      true,
		ListenOverride: "127.0.0.1:0",
	})
	if err != nil {
		t.Fatalf("NewManager failed: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer mgr.Close()

	// 1. Internal desktop channel requires auth token/cookie.
	unauthResp, err := http.Get(mgr.InternalOrigin() + "/api/local/config")
	if err != nil {
		t.Fatalf("GET internal unauth failed: %v", err)
	}
	unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unauthenticated internal access, got %d", unauthResp.StatusCode)
	}

	// Authenticate desktop cookie jar via DesktopEntryURL.
	jar, _ := cookiejar.New(nil)
	desktopClient := &http.Client{Jar: jar}
	resp, err := desktopClient.Get(mgr.DesktopEntryURL())
	if err != nil {
		t.Fatalf("DesktopEntryURL failed: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 after desktop auth redirect, got %d", resp.StatusCode)
	}

	// 2. First-run /api/config reports configured.cloud = false.
	resp, err = desktopClient.Get(mgr.InternalOrigin() + "/api/config")
	if err != nil {
		t.Fatalf("GET /api/config failed: %v", err)
	}
	var cfgResp map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&cfgResp)
	resp.Body.Close()
	configured := cfgResp["configured"].(map[string]any)
	if configured["cloud"] != false || cfgResp["desktopApp"] != true {
		t.Fatalf("expected unconfigured first-run desktop payload, got %+v", cfgResp)
	}

	// 3. POST /api/local/test-cloud verifies bad & good credentials.
	badBody := `{"base_url":"` + cloudSrv.URL + `","admin_token":"wrong-token-123"}`
	resp, err = desktopClient.Post(mgr.InternalOrigin()+"/api/local/test-cloud", "application/json", bytes.NewBufferString(badBody))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for wrong token, got %d", resp.StatusCode)
	}

	goodBody := `{"base_url":"` + cloudSrv.URL + `","admin_token":"secret-admin-token"}`
	resp, err = desktopClient.Post(mgr.InternalOrigin()+"/api/local/test-cloud", "application/json", bytes.NewBufferString(goodBody))
	if err != nil {
		t.Fatal(err)
	}
	var testOut map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&testOut)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || testOut["title"] != "Mock Cloud" {
		t.Fatalf("expected 200 Mock Cloud, got status=%d body=%+v", resp.StatusCode, testOut)
	}

	// 4. PUT /api/local/config: configure cloud + disable external Web UI while keeping WebDAV ON.
	putPayload := map[string]any{
		"cloud": map[string]any{
			"base_url":    cloudSrv.URL,
			"admin_token": "secret-admin-token",
		},
		"server": map[string]any{
			"listen":        "127.0.0.1:0",
			"enable_web_ui": false,
			"enable_webdav": true,
		},
	}
	rawPut, _ := json.Marshal(putPayload)
	req, _ := http.NewRequest(http.MethodPut, mgr.InternalOrigin()+"/api/local/config", bytes.NewReader(rawPut))
	req.Header.Set("Content-Type", "application/json")
	resp, err = desktopClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT /api/local/config failed with %d", resp.StatusCode)
	}

	// External Web UI "/" must return 403, while WebDAV "/dav/" returns 207 PROPFIND, and Desktop Internal "/" still returns 200!
	extAddr := mgr.ExternalAddress()
	if extAddr == "" {
		t.Fatalf("expected external address active because WebDAV is enabled")
	}
	extRoot, err := http.Get("http://" + extAddr + "/")
	if err != nil {
		t.Fatalf("GET external / failed: %v", err)
	}
	extRoot.Body.Close()
	if extRoot.StatusCode != http.StatusForbidden {
		t.Fatalf("expected external / to return 403 when enable_web_ui=false, got %d", extRoot.StatusCode)
	}

	davReq, _ := http.NewRequest("PROPFIND", "http://"+extAddr+"/dav/", nil)
	davReq.Header.Set("Depth", "1")
	davResp, err := http.DefaultClient.Do(davReq)
	if err != nil {
		t.Fatalf("PROPFIND /dav/ failed: %v", err)
	}
	davResp.Body.Close()
	if davResp.StatusCode != http.StatusMultiStatus {
		t.Fatalf("expected 207 Multi-Status on /dav/ while Web UI is disabled, got %d", davResp.StatusCode)
	}

	intRoot, err := desktopClient.Get(mgr.InternalOrigin() + "/")
	if err != nil {
		t.Fatalf("GET internal / failed: %v", err)
	}
	intRoot.Body.Close()
	if intRoot.StatusCode != http.StatusOK {
		t.Fatalf("expected internal desktop / to stay 200 when enable_web_ui=false, got %d", intRoot.StatusCode)
	}

	// 5. Disable BOTH Web UI and WebDAV -> external listener must shut down completely!
	if err := mgr.SetWebDAVEnabled(ctx, false); err != nil {
		t.Fatalf("SetWebDAVEnabled(false) failed: %v", err)
	}
	if mgr.ExternalAddress() != "" || mgr.RuntimeStatus().ExternalListening {
		t.Fatalf("expected external listener stopped when both WebUI and WebDAV are disabled")
	}

	// 6. Verify config.toml persisted to disk cleanly without losing secret token.
	saved, err := config.Load(cfgPath)
	if err != nil {
		t.Fatalf("config.Load persisted file failed: %v", err)
	}
	if saved.Cloud.AdminToken != "secret-admin-token" || saved.Server.WebUIEnabled() || saved.Server.WebDAVEnabled() {
		t.Fatalf("unexpected persisted config: %+v", saved)
	}
}

func TestExternalListenerZeroTeardownAndConflictRecovery(t *testing.T) {
	// Occupy a local port first to simulate another process (e.g. tcd-client.exe) holding it.
	blocker, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	occupiedAddr := blocker.Addr().String()

	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.toml")
	mgr, err := NewManager(Options{
		ConfigPath:     cfgPath,
		DesktopApp:     true,
		CloudOnly:      true,
		ListenOverride: occupiedAddr,
	})
	if err != nil {
		blocker.Close()
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Desktop startup must NOT crash when external port is occupied; it records ExternalError.
	if err := mgr.Start(ctx); err != nil {
		blocker.Close()
		t.Fatalf("Desktop Start should degrade gracefully on port conflict, got: %v", err)
	}
	defer mgr.Close()

	st := mgr.RuntimeStatus()
	if st.ExternalListening || st.ExternalError == "" {
		blocker.Close()
		t.Fatalf("expected ExternalListening=false with ExternalError, got %+v", st)
	}

	// Free the occupied port, then save unchanged config -> should retry and recover cleanly!
	_ = blocker.Close()
	if _, err := mgr.UpdateConfig(ctx, mgr.Config()); err != nil {
		t.Fatalf("expected UpdateConfig to recover after port freed, got: %v", err)
	}
	st = mgr.RuntimeStatus()
	if !st.ExternalListening || st.ExternalError != "" || st.ExternalAddr != occupiedAddr {
		t.Fatalf("expected recovered external listener on %s, got %+v", occupiedAddr, st)
	}

	// Toggling enable_web_ui on the SAME port keeps the live socket without rebinding.
	if err := mgr.SetWebUIEnabled(ctx, false); err != nil {
		t.Fatalf("SetWebUIEnabled(false) failed: %v", err)
	}
	if err := mgr.SetWebUIEnabled(ctx, true); err != nil {
		t.Fatalf("SetWebUIEnabled(true) failed: %v", err)
	}
	if !mgr.RuntimeStatus().ExternalListening {
		t.Fatalf("expected external listener still healthy after rapid WebUI toggles")
	}
}

type fakeMTProtoEngine struct {
	startFn func(ctx context.Context) error
	mu      sync.Mutex
	onExit  func(error)
}

func (f *fakeMTProtoEngine) Start(ctx context.Context) error { return f.startFn(ctx) }
func (f *fakeMTProtoEngine) Close() error                    { return nil }
func (f *fakeMTProtoEngine) BindChannel(context.Context, int64) (int64, string, error) {
	return 123, "Test", nil
}
func (f *fakeMTProtoEngine) SetOnStorageEvent(func(string)) {}
func (f *fakeMTProtoEngine) SetOnExit(fn func(error)) {
	f.mu.Lock()
	f.onExit = fn
	f.mu.Unlock()
}
func (f *fakeMTProtoEngine) triggerExit(err error) {
	f.mu.Lock()
	fn := f.onExit
	f.mu.Unlock()
	if fn != nil {
		fn(err)
	}
}
func (f *fakeMTProtoEngine) UploadStream(context.Context, int64, string, string, io.Reader, int64, func(int64, int64)) (*tg.UploadResult, error) {
	return nil, errors.New("not used")
}
func (f *fakeMTProtoEngine) OpenStream(context.Context, int64, int, int64) (*tg.StreamReader, int64, error) {
	return nil, 0, errors.New("not used")
}
func (f *fakeMTProtoEngine) DeleteMessages(context.Context, int64, []int) error { return nil }

func TestMTProtoAutoReconnectAndUnexpectedExitRecovery(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.toml")
	cfg, _, err := config.LoadOrDefault(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	cfg.Telegram.APIID = 123456
	cfg.Telegram.APIHash = "0123456789abcdef0123456789abcdef"
	cfg.Telegram.BotToken = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11"
	cfg.Telegram.StorageChatID = -1001234567890
	cfg.Server.EnableWebUI = config.BoolPtr(false)
	cfg.Server.EnableWebDAV = config.BoolPtr(false)
	cfg.Normalize()
	if err := cfg.Save(); err != nil {
		t.Fatal(err)
	}

	mgr, err := NewManager(Options{
		ConfigPath: cfgPath,
		DesktopApp: true,
		CloudOnly:  false,
	})
	if err != nil {
		t.Fatal(err)
	}
	mgr.mtprotoBaseBackoff = 35 * time.Millisecond

	var attempts atomic.Int32
	var latestEng atomic.Pointer[fakeMTProtoEngine]
	mgr.newEngineFn = func(_ *config.Config, _ *store.Store) (mtprotoEngine, error) {
		eng := &fakeMTProtoEngine{}
		eng.startFn = func(_ context.Context) error {
			n := attempts.Add(1)
			// Fail attempt 1 (simulating proxy not started yet at boot), succeed on attempt 2,
			// then after unexpected exit fail attempt 3 and succeed on attempt 4.
			if n == 1 || n == 3 {
				return errors.New("proxy connection refused")
			}
			latestEng.Store(eng)
			return nil
		}
		return eng, nil
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := mgr.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()

	waitForState := func(want string) {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if mgr.RuntimeStatus().MTProtoState == want {
				return
			}
			time.Sleep(15 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for MTProtoState=%q (got %+v, attempts=%d)", want, mgr.RuntimeStatus(), attempts.Load())
	}

	// 1. Boot failure must automatically backoff-retry and reach "ready" without user intervention.
	waitForState("ready")
	if attempts.Load() < 2 {
		t.Fatalf("expected >=2 attempts after boot retry, got %d", attempts.Load())
	}

	// 2. Simulate unexpected mid-run client.Run exit -> must immediately leave zombie "ready" and auto-recover!
	eng := latestEng.Load()
	if eng == nil {
		t.Fatal("expected active fake engine")
	}
	eng.triggerExit(errors.New("transport connection lost"))
	waitForState("ready")
	if attempts.Load() < 4 {
		t.Fatalf("expected auto-reconnect after unexpected exit (attempts >= 4), got %d", attempts.Load())
	}
}

func TestDesktopInternalOriginStableAcrossRestartsAndFallbackOnConflict(t *testing.T) {
	startDesktop := func(t *testing.T) *Manager {
		t.Helper()
		dir := t.TempDir()
		mgr, err := NewManager(Options{
			ConfigPath:     filepath.Join(dir, "config.toml"),
			DesktopApp:     true,
			CloudOnly:      true,
			ListenOverride: "127.0.0.1:0",
		})
		if err != nil {
			t.Fatalf("NewManager failed: %v", err)
		}
		if err := mgr.Start(context.Background()); err != nil {
			t.Fatalf("Start failed: %v", err)
		}
		return mgr
	}

	// 1. Sequential restarts must bind the exact same loopback origin so WebView2 localStorage persists.
	m1 := startDesktop(t)
	origin1 := m1.InternalOrigin()
	_ = m1.Close()

	m2 := startDesktop(t)
	defer m2.Close()
	origin2 := m2.InternalOrigin()
	if origin1 == "" || origin1 != origin2 {
		t.Fatalf("expected stable desktop internal origin across restarts, got %q then %q", origin1, origin2)
	}

	// 2. A concurrent second instance must gracefully fall back to another loopback port without error.
	m3 := startDesktop(t)
	defer m3.Close()
	origin3 := m3.InternalOrigin()
	if origin3 == "" || origin3 == origin2 {
		t.Fatalf("expected fallback origin when primary port is occupied, got %q (same as %q)", origin3, origin2)
	}
}
