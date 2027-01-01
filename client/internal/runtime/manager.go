package runtime

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/innboom/telegram-cloud-drive/client/internal/cloud"
	"github.com/innboom/telegram-cloud-drive/client/internal/config"
	"github.com/innboom/telegram-cloud-drive/client/internal/dav"
	"github.com/innboom/telegram-cloud-drive/client/internal/store"
	"github.com/innboom/telegram-cloud-drive/client/internal/syncer"
	"github.com/innboom/telegram-cloud-drive/client/internal/tg"
	"github.com/innboom/telegram-cloud-drive/client/internal/webui"
)

type Options struct {
	ConfigPath     string
	WebDir         string
	DesktopApp     bool
	CloudOnly      bool
	ListenOverride string
	PickFile       func(ctx context.Context, title string) (string, error)
	OnStateChange  func(StateSnapshot)
}

type StateSnapshot struct {
	Config        *config.Config
	RuntimeStatus webui.RuntimeStatus
	InternalURL   string
	ConfigExists  bool
}

type mtprotoEngine interface {
	dav.MediaBackend
	Start(ctx context.Context) error
	Close() error
	BindChannel(ctx context.Context, chatID int64) (int64, string, error)
	SetOnStorageEvent(fn func(reason string))
	SetOnExit(fn func(err error))
}

type Manager struct {
	opts               Options
	internalToken      string
	mtprotoBaseBackoff time.Duration
	newEngineFn        func(cfg *config.Config, st *store.Store) (mtprotoEngine, error)

	opMu    sync.Mutex
	baseCtx context.Context
	cancel  context.CancelFunc
	bgWg    sync.WaitGroup

	mu                 sync.RWMutex
	closed             bool
	cfg                *config.Config
	configExists       bool
	store              *store.Store
	cloud              *cloud.Client
	syncer             *syncer.Syncer
	syncCancel         context.CancelFunc
	engine             mtprotoEngine
	media              dav.MediaBackend
	tgGen              uint64
	tgRetryAttempt     int
	tgReconnectTimer   *time.Timer
	lastEffectiveProxy string
	mtprotoState       string
	mtprotoError       string
	webServer          *webui.Server
	intServer          *http.Server
	intAddr            string
	extServer          *http.Server
	extConfigListen    string
	extAddr            string
	extListening       bool
	extError           string
}

func NewManager(opts Options) (*Manager, error) {
	cfg, exists, err := config.LoadOrDefault(opts.ConfigPath)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(opts.ListenOverride) != "" {
		cfg.Server.Listen = strings.TrimSpace(opts.ListenOverride)
	}
	if err := cfg.EnsureDataDir(); err != nil {
		return nil, fmt.Errorf("create data dir: %w", err)
	}

	var tokenBytes [24]byte
	if _, err := rand.Read(tokenBytes[:]); err != nil {
		return nil, fmt.Errorf("generate internal token: %w", err)
	}

	return &Manager{
		opts:          opts,
		internalToken: hex.EncodeToString(tokenBytes[:]),
		cfg:           cfg,
		configExists:  exists,
		mtprotoState:  "unconfigured",
	}, nil
}

func (m *Manager) Start(ctx context.Context) error {
	m.opMu.Lock()
	defer m.opMu.Unlock()

	if m.store != nil {
		return nil
	}

	m.baseCtx, m.cancel = context.WithCancel(ctx)
	st, err := store.Open(m.cfg.DBPath())
	if err != nil {
		return err
	}
	m.store = st

	m.webServer = webui.NewServer(m.cfg, m.store, nil, nil, nil, webui.Options{
		WebDir:         m.opts.WebDir,
		DesktopApp:     m.opts.DesktopApp,
		InternalToken:  m.internalToken,
		InternalOrigin: m.InternalOrigin,
		PickFile:       m.opts.PickFile,
		Controller:     m,
	})

	// 1. Initialize cloud client & background syncer when configured.
	m.rebuildCloudAndSync(m.cfg, false)

	// 2. Push snapshot to webServer before starting listeners.
	m.pushRuntimeToWebServer()

	// 3. Start private desktop loopback server (if desktop app mode).
	if m.opts.DesktopApp {
		if err := m.startInternalServer(); err != nil {
			m.closeResourcesLocked()
			return err
		}
	}

	// 4. Start external listener if Web UI or WebDAV is enabled.
	strictBind := !m.opts.DesktopApp
	if err := m.reconcileExternalServer(strictBind); err != nil {
		m.closeResourcesLocked()
		return err
	}

	// 5. Start Telegram MTProto engine (blocking on CLI serve, non-blocking on Desktop app).
	doneCh := m.restartMTProto(false)
	if !m.opts.DesktopApp && doneCh != nil {
		select {
		case err := <-doneCh:
			if err != nil {
				m.closeResourcesLocked()
				return fmt.Errorf("MTProto 启动失败: %w", err)
			}
		case <-ctx.Done():
			m.closeResourcesLocked()
			return ctx.Err()
		}
	}

	m.emitStateChange()
	m.startProxyWatcher()
	return nil
}

func isAutoProxyConfig(raw string) bool {
	v := strings.ToLower(strings.TrimSpace(raw))
	return v == "" || v == "auto"
}

func (m *Manager) startProxyWatcher() {
	m.mu.RLock()
	bctx := m.baseCtx
	m.mu.RUnlock()
	if bctx == nil {
		return
	}
	m.bgWg.Add(1)
	go func() {
		defer m.bgWg.Done()
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-bctx.Done():
				return
			case <-ticker.C:
				m.mu.RLock()
				if m.closed || m.cfg == nil || !isAutoProxyConfig(m.cfg.Proxy.URL) {
					m.mu.RUnlock()
					continue
				}
				rawProxy := m.cfg.Proxy.URL
				prevEff := m.lastEffectiveProxy
				cloudUsesProxy := m.cfg.Proxy.CloudProxyEnabled() && m.cfg.CloudConfigured()
				tgConfigured := m.cfg.TelegramConfigured() && !m.opts.CloudOnly
				cfgCopy := m.cfg.Clone()
				m.mu.RUnlock()

				curEff, src := tg.ResolveProxyURL(rawProxy)
				if curEff == prevEff {
					continue
				}
				m.opMu.Lock()
				m.mu.Lock()
				if m.closed || m.cfg == nil || !isAutoProxyConfig(m.cfg.Proxy.URL) || m.lastEffectiveProxy != prevEff {
					m.mu.Unlock()
					m.opMu.Unlock()
					continue
				}
				m.lastEffectiveProxy = curEff
				m.mu.Unlock()

				log.Printf("[runtime] 检测到系统代理变更: %q -> %q (%s)，正在热切换连接...", prevEff, curEff, src)
				if cloudUsesProxy {
					m.rebuildCloudAndSync(cfgCopy, false)
				}
				if tgConfigured {
					_ = m.restartMTProto(false)
				} else {
					m.pushRuntimeToWebServer()
				}
				m.opMu.Unlock()
				m.emitStateChange()
			}
		}
	}()
}

func (m *Manager) Close() error {
	m.opMu.Lock()
	defer m.opMu.Unlock()
	m.closeResourcesLocked()
	return nil
}

func (m *Manager) closeResourcesLocked() {
	m.mu.Lock()
	m.closed = true
	m.tgGen++
	if m.tgReconnectTimer != nil {
		m.tgReconnectTimer.Stop()
		m.tgReconnectTimer = nil
	}
	syncCancel := m.syncCancel
	m.syncCancel = nil
	oldCloud := m.cloud
	m.cloud = nil
	eng := m.engine
	m.engine = nil
	m.media = nil
	intSrv := m.intServer
	m.intServer = nil
	ws := m.webServer
	extSrv := m.extServer
	m.extServer = nil
	m.extConfigListen = ""
	m.extListening = false
	st := m.store
	m.store = nil
	baseCancel := m.cancel
	m.cancel = nil
	m.mu.Unlock()

	if syncCancel != nil {
		syncCancel()
	}
	if baseCancel != nil {
		baseCancel()
	}
	if ws != nil {
		ws.CloseDesktopEvents()
	}
	if extSrv != nil {
		shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_ = extSrv.Shutdown(shutCtx)
		cancel()
	}
	if intSrv != nil {
		shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_ = intSrv.Shutdown(shutCtx)
		cancel()
	}
	if eng != nil {
		_ = eng.Close()
	}
	if oldCloud != nil {
		oldCloud.Close()
	}
	m.bgWg.Wait()
	if st != nil {
		_ = st.Close()
	}
}

func (m *Manager) Config() *config.Config {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.cfg.Clone()
}

func (m *Manager) Store() *store.Store {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.store
}

func (m *Manager) WebServer() *webui.Server {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.webServer
}

// DesktopEntryURL returns the authenticated bootstrap URL for WebView2.
func (m *Manager) DesktopEntryURL() string {
	return m.DesktopEntryURLWithNext("")
}

// DesktopEntryURLWithNext returns the authenticated bootstrap URL for WebView2,
// optionally redirecting to a relative path/hash such as "/#open/<entry_id>".
func (m *Manager) DesktopEntryURLWithNext(next string) string {
	m.mu.RLock()
	addr := m.intAddr
	m.mu.RUnlock()
	if addr == "" {
		return ""
	}
	base := fmt.Sprintf("http://%s/_desktop_auth?t=%s", addr, m.internalToken)
	if strings.HasPrefix(next, "/") && !strings.HasPrefix(next, "//") {
		return base + "&next=" + url.QueryEscape(next)
	}
	return base
}

func (m *Manager) InternalOrigin() string {
	m.mu.RLock()
	addr := m.intAddr
	m.mu.RUnlock()
	if addr == "" {
		return ""
	}
	return "http://" + addr
}

func (m *Manager) InternalToken() string {
	return m.internalToken
}

func (m *Manager) ExternalAddress() string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.extAddr
}

func (m *Manager) WebAssetsLabel() string {
	if m.webServer == nil {
		return ""
	}
	return m.webServer.WebAssetsLabel()
}

func (m *Manager) RuntimeStatus() webui.RuntimeStatus {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return webui.RuntimeStatus{
		MTProtoState:      m.mtprotoState,
		MTProtoError:      m.mtprotoError,
		ExternalListening: m.extListening,
		ExternalAddr:      m.extAddr,
		ExternalError:     m.extError,
	}
}

func (m *Manager) Snapshot() StateSnapshot {
	m.mu.RLock()
	snap := StateSnapshot{
		Config: m.cfg.Clone(),
		RuntimeStatus: webui.RuntimeStatus{
			MTProtoState:      m.mtprotoState,
			MTProtoError:      m.mtprotoError,
			ExternalListening: m.extListening,
			ExternalAddr:      m.extAddr,
			ExternalError:     m.extError,
		},
		ConfigExists: m.configExists,
	}
	if m.intAddr != "" {
		snap.InternalURL = "http://" + m.intAddr
	}
	m.mu.RUnlock()
	return snap
}

func (m *Manager) emitStateChange() {
	if m.opts.OnStateChange == nil {
		return
	}
	snap := m.Snapshot()
	m.opts.OnStateChange(snap)
}

func (m *Manager) pushRuntimeToWebServer() {
	m.mu.RLock()
	ws := m.webServer
	cfg := m.cfg.Clone()
	cl := m.cloud
	sy := m.syncer
	media := m.media
	m.mu.RUnlock()
	if ws != nil {
		ws.UpdateRuntime(cfg, cl, sy, media)
	}
}

// desktopInternalPreferredPorts pins WebView2 to a stable loopback origin across
// desktop restarts so browser localStorage (audio playlist, media resume progress,
// language, layout preferences) survives app restarts instead of being reset by
// an ephemeral port. Falls back cleanly if a port is occupied.
var desktopInternalPreferredPorts = []int{38788, 38789, 38790, 38791}

func listenDesktopInternal() (net.Listener, error) {
	for _, port := range desktopInternalPreferredPorts {
		if ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port)); err == nil {
			return ln, nil
		}
	}
	return net.Listen("tcp", "127.0.0.1:0")
}

func (m *Manager) startInternalServer() error {
	ln, err := listenDesktopInternal()
	if err != nil {
		return fmt.Errorf("bind internal desktop server: %w", err)
	}
	srv := &http.Server{
		Handler:           m.webServer.HandlerWithMode(webui.ModeInternal),
		ReadHeaderTimeout: 30 * time.Second,
	}
	m.mu.Lock()
	m.intServer = srv
	m.intAddr = ln.Addr().String()
	m.mu.Unlock()

	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("[runtime] 内部桌面服务异常退出: %v", err)
		}
	}()
	log.Printf("[runtime] 桌面内部通道已就绪: http://%s (assets=%s)", ln.Addr().String(), m.webServer.WebAssetsLabel())
	return nil
}

func (m *Manager) reconcileExternalServer(strict bool) error {
	m.mu.Lock()
	cfg := m.cfg.Clone()
	wantExternal := cfg.Server.WebUIEnabled() || cfg.Server.WebDAVEnabled()
	// If already cleanly listening on the same configured address and we still want
	// external access, keep the live socket open! ModeExternal checks enable_web_ui
	// and enable_webdav dynamically on every request, avoiding transient Windows
	// WSAEADDRINUSE errors and keeping active WebDAV/media streams uninterrupted.
	if wantExternal && m.extServer != nil && m.extListening && m.extConfigListen == cfg.Server.Listen {
		m.extError = ""
		addr := m.extAddr
		m.mu.Unlock()
		log.Printf("[runtime] 外部服务热更新完成 http://%s (WebUI=%v, WebDAV=%v)",
			addr, cfg.Server.WebUIEnabled(), cfg.Server.WebDAVEnabled())
		return nil
	}

	oldSrv := m.extServer
	m.extServer = nil
	m.extConfigListen = ""
	m.extListening = false
	m.extAddr = ""
	m.extError = ""
	m.mu.Unlock()

	if oldSrv != nil {
		shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = oldSrv.Shutdown(shutCtx)
		cancel()
		_ = oldSrv.Close()
	}

	if !wantExternal {
		log.Printf("[runtime] 外部 Web UI 与 WebDAV 均已关闭，未监听外部端口")
		return nil
	}

	var (
		ln  net.Listener
		err error
	)
	attempts := 1
	if oldSrv != nil {
		attempts = 6
	}
	for i := 0; i < attempts; i++ {
		ln, err = net.Listen("tcp", cfg.Server.Listen)
		if err == nil {
			break
		}
		if i+1 < attempts {
			time.Sleep(60 * time.Millisecond)
		}
	}
	if err != nil {
		m.mu.Lock()
		m.extListening = false
		m.extAddr = cfg.Server.Listen
		m.extError = err.Error()
		m.mu.Unlock()
		if strict {
			return fmt.Errorf("监听地址 %s 失败（端口可能被其他程序占用，如已运行的 tcd-client.exe）: %w", cfg.Server.Listen, err)
		}
		log.Printf("[runtime] 外部端口 %s 监听失败: %v", cfg.Server.Listen, err)
		return nil
	}

	srv := &http.Server{
		Handler:           m.webServer.HandlerWithMode(webui.ModeExternal),
		ReadHeaderTimeout: 30 * time.Second,
	}
	m.mu.Lock()
	m.extServer = srv
	m.extConfigListen = cfg.Server.Listen
	m.extListening = true
	m.extAddr = ln.Addr().String()
	m.extError = ""
	m.mu.Unlock()

	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("[runtime] 外部监听服务异常退出: %v", err)
		}
	}()
	log.Printf("[runtime] 外部服务已监听 http://%s (WebUI=%v, WebDAV=%v)",
		ln.Addr().String(), cfg.Server.WebUIEnabled(), cfg.Server.WebDAVEnabled())
	return nil
}

func resolveCloudProxy(cfg *config.Config) string {
	if cfg == nil {
		return ""
	}
	return resolveCloudProxyForURL(cfg, cfg.Cloud.BaseURL)
}

func resolveCloudProxyForURL(cfg *config.Config, targetURL string) string {
	if cfg == nil || !cfg.Proxy.CloudProxyEnabled() {
		return ""
	}
	eff, _ := tg.ResolveProxyURLForTarget(cfg.Proxy.URL, targetURL)
	return eff
}

func (m *Manager) rebuildCloudAndSync(cfg *config.Config, resetMirror bool) {
	m.mu.Lock()
	oldCancel := m.syncCancel
	oldSyncer := m.syncer
	oldCloud := m.cloud
	m.syncCancel = nil
	baseCtx := m.baseCtx
	closed := m.closed
	m.mu.Unlock()

	if oldCancel != nil {
		oldCancel()
	}
	if oldCloud != nil {
		oldCloud.Close()
	}
	if closed || baseCtx == nil {
		return
	}

	if resetMirror && m.store != nil {
		if oldSyncer != nil {
			_ = oldSyncer.ResetState(context.Background())
		} else {
			_ = m.store.ResetSyncState(context.Background())
		}
		_ = m.store.DeleteKV(context.Background(), "site_config")
	}

	if !cfg.CloudConfigured() {
		m.mu.Lock()
		m.cloud = nil
		m.syncer = nil
		m.mu.Unlock()
		return
	}

	cl := cloud.NewWithProxy(cfg.Cloud.BaseURL, cfg.Cloud.AdminToken, resolveCloudProxy(cfg))
	sy := syncer.New(cl, m.store, cfg.Sync.PageSize)
	syncCtx, syncCancel := context.WithCancel(baseCtx)

	m.mu.Lock()
	m.cloud = cl
	m.syncer = sy
	m.syncCancel = syncCancel
	m.mu.Unlock()

	m.bgWg.Add(1)
	go func() {
		defer m.bgWg.Done()
		res, err := sy.SyncOnce(syncCtx)
		if err != nil {
			if syncCtx.Err() == nil {
				log.Printf("[sync] 初始同步失败（将在后台重试）: %v", err)
			}
		} else {
			log.Printf("[sync] 同步完成: 应用 %d 条变更 (seq=%d, head=%d, 耗时 %s)",
				res.AppliedRows, res.LastSeq, res.HeadSeq, res.Elapsed.Round(time.Millisecond))
		}
		sy.StartBackground(syncCtx, time.Duration(cfg.Sync.IntervalSeconds)*time.Second)
	}()
}

func (m *Manager) createEngine(cfg *config.Config) (mtprotoEngine, error) {
	if m.newEngineFn != nil {
		return m.newEngineFn(cfg, m.store)
	}
	return tg.NewEngine(cfg, m.store)
}

func (m *Manager) scheduleMTProtoReconnectLocked(gen uint64, attempt int) {
	if m.closed || m.opts.CloudOnly || m.tgGen != gen {
		return
	}
	if m.tgReconnectTimer != nil {
		m.tgReconnectTimer.Stop()
		m.tgReconnectTimer = nil
	}
	base := m.mtprotoBaseBackoff
	if base <= 0 {
		base = 3 * time.Second
	}
	maxDelay := 60 * time.Second
	if base < 500*time.Millisecond {
		maxDelay = base * 8
	}
	delay := base
	for i := 1; i < attempt && delay < maxDelay; i++ {
		delay *= 2
		if delay > maxDelay {
			delay = maxDelay
		}
	}
	m.tgReconnectTimer = time.AfterFunc(delay, func() {
		m.mu.RLock()
		stale := m.closed || m.tgGen != gen
		m.mu.RUnlock()
		if stale {
			return
		}
		m.opMu.Lock()
		defer m.opMu.Unlock()
		m.mu.RLock()
		stillValid := !m.closed && m.tgGen == gen && m.engine == nil
		m.mu.RUnlock()
		if !stillValid {
			return
		}
		_ = m.startMTProtoAttempt(false, false)
	})
}

func (m *Manager) restartMTProto(clearSession bool) chan error {
	return m.startMTProtoAttempt(clearSession, true)
}

func (m *Manager) startMTProtoAttempt(clearSession bool, resetAttempt bool) chan error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil
	}
	m.tgGen++
	gen := m.tgGen
	if m.tgReconnectTimer != nil {
		m.tgReconnectTimer.Stop()
		m.tgReconnectTimer = nil
	}
	if resetAttempt {
		m.tgRetryAttempt = 0
	}
	attempt := m.tgRetryAttempt
	oldEng := m.engine
	m.engine = nil
	m.media = nil
	cfg := m.cfg.Clone()
	baseCtx := m.baseCtx
	effProxy, _ := tg.ResolveProxyURL(cfg.Proxy.URL)
	m.lastEffectiveProxy = effProxy
	m.mu.Unlock()

	if oldEng != nil {
		_ = oldEng.Close()
	}

	if m.opts.CloudOnly {
		m.mu.Lock()
		if !m.closed && m.tgGen == gen {
			m.mtprotoState = "disabled"
			m.mtprotoError = ""
		}
		m.mu.Unlock()
		m.pushRuntimeToWebServer()
		return nil
	}

	if !cfg.TelegramConfigured() {
		m.mu.Lock()
		if !m.closed && m.tgGen == gen {
			m.mtprotoState = "unconfigured"
			m.mtprotoError = ""
		}
		m.mu.Unlock()
		m.pushRuntimeToWebServer()
		return nil
	}

	if clearSession {
		_ = os.Remove(cfg.SessionPath())
	}

	eng, err := m.createEngine(cfg)
	if err != nil {
		m.mu.Lock()
		if !m.closed && m.tgGen == gen {
			m.mtprotoState = "error"
			m.mtprotoError = err.Error()
		}
		m.mu.Unlock()
		m.pushRuntimeToWebServer()
		ch := make(chan error, 1)
		ch <- err
		return ch
	}

	eng.SetOnStorageEvent(func(reason string) {
		m.mu.RLock()
		sy := m.syncer
		bctx := m.baseCtx
		m.mu.RUnlock()
		if sy != nil && bctx != nil {
			sy.TriggerDebounced(bctx, 1500*time.Millisecond, reason)
		}
	})

	eng.SetOnExit(func(exitErr error) {
		errMsg := "Telegram MTProto 连接已断开"
		if exitErr != nil && !errors.Is(exitErr, context.Canceled) {
			errMsg = exitErr.Error()
		}
		m.mu.Lock()
		stale := m.closed || m.tgGen != gen
		if !stale {
			m.mtprotoState = "error"
			m.mtprotoError = errMsg
			m.engine = nil
			m.media = nil
			m.tgRetryAttempt = 1
			m.scheduleMTProtoReconnectLocked(gen, m.tgRetryAttempt)
			log.Printf("[runtime] Telegram MTProto 运行期意外退出，将在后台自动重连: %v", exitErr)
		}
		m.mu.Unlock()
		if !stale {
			m.pushRuntimeToWebServer()
			m.emitStateChange()
		}
	})

	m.mu.Lock()
	if !m.closed && m.tgGen == gen {
		m.mtprotoState = "connecting"
		m.mtprotoError = ""
	}
	m.mu.Unlock()
	m.pushRuntimeToWebServer()

	doneCh := make(chan error, 1)
	m.bgWg.Add(1)
	go func() {
		defer m.bgWg.Done()
		err := eng.Start(baseCtx)
		m.mu.Lock()
		stale := m.closed || m.tgGen != gen
		if !stale {
			if err != nil {
				m.mtprotoState = "error"
				m.mtprotoError = err.Error()
				m.engine = nil
				m.media = nil
				m.tgRetryAttempt = attempt + 1
				m.scheduleMTProtoReconnectLocked(gen, m.tgRetryAttempt)
				log.Printf("[runtime] Telegram MTProto 连接失败（将在后台自动重试 #%d）: %v", m.tgRetryAttempt, err)
			} else {
				m.mtprotoState = "ready"
				m.mtprotoError = ""
				m.tgRetryAttempt = 0
				m.engine = eng
				m.media = eng
				log.Printf("[runtime] Telegram MTProto 已就绪")
			}
		}
		m.mu.Unlock()

		if stale {
			if err == nil {
				_ = eng.Close()
			}
		} else {
			m.pushRuntimeToWebServer()
			m.emitStateChange()
		}

		doneCh <- err
		close(doneCh)
	}()

	return doneCh
}

func (m *Manager) UpdateConfig(ctx context.Context, next *config.Config) (webui.RuntimeStatus, error) {
	m.opMu.Lock()
	defer m.opMu.Unlock()

	old := m.Config()
	updated := next.Clone()
	updated.ConfigPath = old.ConfigPath
	updated.RawDataDir = old.RawDataDir
	updated.Normalize()

	if err := updated.ValidateServer(); err != nil {
		return m.RuntimeStatus(), err
	}
	if updated.CloudPartiallyFilled() {
		if err := updated.ValidateCloud(); err != nil {
			return m.RuntimeStatus(), err
		}
	}
	if updated.TelegramPartiallyFilled() {
		if err := updated.ValidateTelegram(); err != nil {
			return m.RuntimeStatus(), err
		}
	}
	if effProxy, _ := tg.ResolveProxyURL(updated.Proxy.URL); effProxy != "" {
		if _, err := tg.BuildDialer(effProxy); err != nil {
			return m.RuntimeStatus(), fmt.Errorf("代理地址无效: %w", err)
		}
	}

	clearSession := old.Telegram.BotToken != updated.Telegram.BotToken ||
		old.Telegram.APIID != updated.Telegram.APIID ||
		old.Telegram.APIHash != updated.Telegram.APIHash
	externalChanged := old.Server.Listen != updated.Server.Listen ||
		old.Server.WebUIEnabled() != updated.Server.WebUIEnabled() ||
		old.Server.WebDAVEnabled() != updated.Server.WebDAVEnabled()

	m.mu.Lock()
	prevEffProxy := m.lastEffectiveProxy
	prevMTProtoState := m.mtprotoState
	m.cfg = updated.Clone()
	m.configExists = true
	extCurrentlyListening := m.extListening
	m.mu.Unlock()

	wantExternal := updated.Server.WebUIEnabled() || updated.Server.WebDAVEnabled()
	if externalChanged || (wantExternal && !extCurrentlyListening) {
		if err := m.reconcileExternalServer(true); err != nil {
			// Roll back in-memory config and restore previous external listener before touching disk.
			m.mu.Lock()
			m.cfg = old.Clone()
			m.mu.Unlock()
			_ = m.reconcileExternalServer(false)
			m.pushRuntimeToWebServer()
			m.emitStateChange()
			return m.RuntimeStatus(), err
		}
	}

	if err := updated.Save(); err != nil {
		m.mu.Lock()
		m.cfg = old.Clone()
		m.mu.Unlock()
		if externalChanged {
			_ = m.reconcileExternalServer(false)
		}
		m.pushRuntimeToWebServer()
		m.emitStateChange()
		return m.RuntimeStatus(), fmt.Errorf("保存配置文件失败: %w", err)
	}

	newEffProxy, _ := tg.ResolveProxyURL(updated.Proxy.URL)
	baseURLChanged := old.Cloud.BaseURL != "" && old.Cloud.BaseURL != updated.Cloud.BaseURL
	cloudProxyChanged := old.Proxy.URL != updated.Proxy.URL || old.Proxy.CloudProxyEnabled() != updated.Proxy.CloudProxyEnabled()
	cloudChanged := old.Cloud != updated.Cloud || cloudProxyChanged
	syncChanged := cloudChanged || old.Sync != updated.Sync
	if !cloudProxyChanged && updated.Proxy.CloudProxyEnabled() && newEffProxy != prevEffProxy {
		syncChanged = true
	}
	needMTProtoRetry := updated.TelegramConfigured() && !m.opts.CloudOnly &&
		(prevMTProtoState == "error" || prevMTProtoState == "unconfigured")
	tgChanged := old.Telegram != updated.Telegram ||
		old.Proxy.URL != updated.Proxy.URL ||
		newEffProxy != prevEffProxy ||
		needMTProtoRetry

	if syncChanged {
		m.rebuildCloudAndSync(updated, baseURLChanged)
	}

	var tgDone chan error
	if tgChanged {
		tgDone = m.restartMTProto(clearSession)
	}

	m.pushRuntimeToWebServer()

	// Give fast MTProto connects/errors a short window so immediate feedback appears in the UI.
	if tgDone != nil {
		select {
		case <-tgDone:
		case <-time.After(4 * time.Second):
		case <-ctx.Done():
		}
	}

	m.emitStateChange()
	return m.RuntimeStatus(), nil
}

func (m *Manager) SetWebUIEnabled(ctx context.Context, enabled bool) error {
	next := m.Config()
	next.Server.EnableWebUI = config.BoolPtr(enabled)
	_, err := m.UpdateConfig(ctx, next)
	return err
}

func (m *Manager) SetWebDAVEnabled(ctx context.Context, enabled bool) error {
	next := m.Config()
	next.Server.EnableWebDAV = config.BoolPtr(enabled)
	_, err := m.UpdateConfig(ctx, next)
	return err
}

func (m *Manager) TriggerSync(ctx context.Context, full bool) (syncer.Result, error) {
	m.mu.RLock()
	sy := m.syncer
	m.mu.RUnlock()
	if sy == nil {
		return syncer.Result{}, errors.New("请先配置云端地址与管理员密钥")
	}
	if full {
		return sy.FullResync(ctx)
	}
	return sy.SyncOnce(ctx)
}

func (m *Manager) TestCloud(ctx context.Context, baseURL, adminToken string) (*webui.TestCloudResult, error) {
	cl := cloud.NewWithProxy(baseURL, adminToken, resolveCloudProxyForURL(m.Config(), baseURL))
	if err := cl.CheckSession(ctx); err != nil {
		return nil, err
	}
	siteCfg, err := cl.GetConfig(ctx, true)
	if err != nil {
		return &webui.TestCloudResult{OK: true, Title: "云盘", MaxUploadMiB: 20}, nil
	}
	return &webui.TestCloudResult{
		OK:           true,
		Title:        siteCfg.Title,
		Description:  siteCfg.Description,
		MaxUploadMiB: siteCfg.MaxUploadMiB,
	}, nil
}

func (m *Manager) BindChannel(ctx context.Context, chatID int64) (*webui.BindChannelResult, error) {
	eng, err := m.ensureMTProtoReady(ctx)
	if err != nil {
		return nil, err
	}
	hash, title, err := eng.BindChannel(ctx, chatID)
	if err != nil {
		return nil, err
	}
	m.emitStateChange()
	return &webui.BindChannelResult{
		ChatID:     chatID,
		Title:      title,
		AccessHash: hash,
	}, nil
}

func (m *Manager) ensureMTProtoReady(ctx context.Context) (mtprotoEngine, error) {
	m.mu.RLock()
	eng := m.engine
	state := m.mtprotoState
	lastErr := m.mtprotoError
	cfg := m.cfg.Clone()
	m.mu.RUnlock()

	if eng != nil {
		return eng, nil
	}
	if !cfg.TelegramConfigured() {
		return nil, errors.New("请先填写并保存完整的 Telegram MTProto 配置（API ID、API Hash、Bot Token、存储频道 ID）")
	}
	if m.opts.CloudOnly {
		return nil, errors.New("当前以仅云端模式运行，未启用 MTProto")
	}

	if state == "connecting" {
		deadline := time.NewTimer(15 * time.Second)
		ticker := time.NewTicker(200 * time.Millisecond)
		defer deadline.Stop()
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-deadline.C:
				return nil, errors.New("等待 Telegram MTProto 连接超时")
			case <-ticker.C:
				m.mu.RLock()
				e := m.engine
				st := m.mtprotoState
				le := m.mtprotoError
				m.mu.RUnlock()
				if e != nil {
					return e, nil
				}
				if st == "error" {
					return nil, fmt.Errorf("Telegram MTProto 连接失败: %s", le)
				}
			}
		}
	}

	// Retry connecting once on demand if previous attempt failed.
	m.opMu.Lock()
	doneCh := m.restartMTProto(false)
	m.opMu.Unlock()
	if doneCh == nil {
		if lastErr != "" {
			return nil, errors.New(lastErr)
		}
		return nil, errors.New("无法启动 Telegram MTProto 引擎")
	}
	select {
	case err := <-doneCh:
		if err != nil {
			return nil, fmt.Errorf("Telegram MTProto 连接失败: %w", err)
		}
		m.mu.RLock()
		e := m.engine
		m.mu.RUnlock()
		if e == nil {
			return nil, errors.New("Telegram MTProto 引擎未就绪")
		}
		return e, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
