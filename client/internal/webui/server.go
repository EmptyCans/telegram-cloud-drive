package webui

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"golang.org/x/net/webdav"

	"github.com/innboom/telegram-cloud-drive/client/internal/cache"
	"github.com/innboom/telegram-cloud-drive/client/internal/cloud"
	"github.com/innboom/telegram-cloud-drive/client/internal/config"
	"github.com/innboom/telegram-cloud-drive/client/internal/dav"
	"github.com/innboom/telegram-cloud-drive/client/internal/diag"
	"github.com/innboom/telegram-cloud-drive/client/internal/mediameta"
	"github.com/innboom/telegram-cloud-drive/client/internal/store"
	"github.com/innboom/telegram-cloud-drive/client/internal/syncer"
	"github.com/innboom/telegram-cloud-drive/client/internal/sysopen"
	"github.com/innboom/telegram-cloud-drive/client/internal/tg"
)

//go:embed static/*
var fallbackStaticAssets embed.FS

const (
	miBBytes                   = 1024 * 1024
	maxLocalUploadMiB          = 2000
	uploadMemoryThreshold      = 4 * miBBytes
	desktopTokenCookie         = "tcd_desktop"
	localSessionCookie         = "tcd_local_session"
	localSessionDefaultTTL     = 24 * time.Hour
	localSessionRememberTTL    = 30 * 24 * time.Hour
	localLoginWindow           = time.Minute
	localLoginMaxFailuresPerIP = 10
)

type HandlerMode int

const (
	// ModeExternal serves the user-configured external address (cfg.Server.Listen)
	// and enforces enable_web_ui and enable_webdav toggles.
	ModeExternal HandlerMode = iota
	// ModeInternal serves the private loopback desktop WebView channel (127.0.0.1:0)
	// protected by an ephemeral desktop token and always keeps UI & config APIs available.
	ModeInternal
)

type BindChannelResult struct {
	ChatID     int64  `json:"chat_id"`
	Title      string `json:"title"`
	AccessHash int64  `json:"access_hash"`
}

type TestCloudResult struct {
	OK           bool   `json:"ok"`
	Title        string `json:"title"`
	Description  string `json:"description"`
	MaxUploadMiB int    `json:"maxUploadMiB"`
}

type RuntimeStatus struct {
	MTProtoState      string `json:"mtproto_state"` // disabled | unconfigured | connecting | ready | error
	MTProtoError      string `json:"mtproto_error,omitempty"`
	ExternalListening bool   `json:"external_listening"`
	ExternalAddr      string `json:"external_addr,omitempty"`
	ExternalError     string `json:"external_error,omitempty"`
}

type Controller interface {
	UpdateConfig(ctx context.Context, next *config.Config) (RuntimeStatus, error)
	TestCloud(ctx context.Context, baseURL, adminToken string) (*TestCloudResult, error)
	BindChannel(ctx context.Context, chatID int64) (*BindChannelResult, error)
	RuntimeStatus() RuntimeStatus
}

type TransferState struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Size     int64  `json:"size"`
	Uploaded int64  `json:"uploaded"`
	Status   string `json:"status"` // uploading | registering | done | error
	Error    string `json:"error,omitempty"`
}

type Options struct {
	WebDir         string
	DesktopApp     bool
	InternalToken  string
	InternalOrigin func() string
	PickFile       func(ctx context.Context, title string) (string, error)
	Opener         SystemOpener
	Controller     Controller
}

type runtimeSnapshot struct {
	cfg        *config.Config
	cloud      *cloud.Client
	syncer     *syncer.Syncer
	media      dav.MediaBackend
	davHandler http.Handler
	thumbCache *cache.DiskCache
	mediaCache *cache.DiskCache
}

type Server struct {
	store            *store.Store
	webFS            fs.FS
	webLabel         string
	desktopApp       bool
	internalToken    string
	internalOriginFn func() string
	pickFileFn       func(ctx context.Context, title string) (string, error)
	sysOpener        SystemOpener
	ctrl             Controller

	siteCfgRefreshing atomic.Bool

	rtMu sync.RWMutex
	rt   runtimeSnapshot

	txMu      sync.RWMutex
	transfers map[string]*TransferState

	stMu         sync.Mutex
	streamTokens map[string]streamToken

	loginMu       sync.Mutex
	loginFailures map[string][]time.Time

	thumbMu      sync.Mutex
	thumbFlights map[string]*thumbFlightCall
	thumbSem     chan struct{}

	davLockSys  webdav.LockSystem
	tempTracker *cache.TempTracker

	openFlightMu sync.Mutex
	openFlights  map[string]*openFlightCall

	activeStreams   atomic.Int32
	backfillMu      sync.Mutex
	backfillQueue   []string
	backfillSeen    map[string]struct{}
	backfillRunning bool

	spriteMu      sync.Mutex
	spriteFlights map[string]context.CancelFunc
	spriteFailed  map[string]time.Time
	spriteSem     chan struct{}

	cmdMu          sync.Mutex
	cmdSubs        map[chan sysopen.DesktopCommand]struct{}
	pendingCmds    []sysopen.DesktopCommand
	desktopFocusFn func()
	cmdClosed      bool
}

func NewServer(cfg *config.Config, st *store.Store, cl *cloud.Client, sy *syncer.Syncer, media dav.MediaBackend, opts ...Options) *Server {
	var opt Options
	if len(opts) > 0 {
		opt = opts[0]
	}
	webFS, label := resolveWebAssets(cfg, opt.WebDir)
	s := &Server{
		store:            st,
		webFS:            webFS,
		webLabel:         label,
		desktopApp:       opt.DesktopApp,
		internalToken:    opt.InternalToken,
		internalOriginFn: opt.InternalOrigin,
		pickFileFn:       opt.PickFile,
		sysOpener:        opt.Opener,
		ctrl:             opt.Controller,
		transfers:        make(map[string]*TransferState),
		streamTokens:     make(map[string]streamToken),
		thumbFlights:     make(map[string]*thumbFlightCall),
		thumbSem:         make(chan struct{}, 4),
		davLockSys:       webdav.NewMemLS(),
		tempTracker:      cache.NewTempTracker(),
		openFlights:      make(map[string]*openFlightCall),
		spriteFlights:    make(map[string]context.CancelFunc),
		spriteFailed:     make(map[string]time.Time),
		spriteSem:        make(chan struct{}, 1),
	}
	if cfg != nil && cfg.DataDir != "" {
		s.tempTracker.CleanOrphans(filepath.Join(cfg.DataDir, "tmp"))
	}
	s.UpdateRuntime(cfg, cl, sy, media)
	return s
}

type thumbFlightResult struct {
	data   []byte
	ct     string
	ok     bool
	branch string
	phases []diag.PhaseSpan
}

type thumbFlightCall struct {
	done chan struct{}
	res  thumbFlightResult
}

func (s *Server) UpdateRuntime(cfg *config.Config, cl *cloud.Client, sy *syncer.Syncer, media dav.MediaBackend) {
	cfgCopy := cfg.Clone()
	if cfgCopy != nil {
		mediameta.SetConfiguredFFmpegPath(cfgCopy.Desktop.FFmpegPath)
		if cfgCopy.DataDir != "" {
			diag.Configure(filepath.Join(cfgCopy.DataDir, "diag"), cfgCopy.Desktop.DiagnosticsEnabled)
		} else {
			diag.Configure("", cfgCopy.Desktop.DiagnosticsEnabled)
		}
	} else {
		diag.Configure("", false)
	}
	s.rtMu.Lock()
	var thumbC, mediaC *cache.DiskCache
	if cfgCopy != nil && cfgCopy.DataDir != "" {
		thumbDir := filepath.Join(cfgCopy.DataDir, "cache", "thumbs")
		mediaDir := filepath.Join(cfgCopy.DataDir, "cache", "media")
		const thumbMax = 64 * miBBytes
		mediaMax := int64(cfgCopy.Server.MediaCacheMaxMiB) * miBBytes
		if s.rt.thumbCache != nil && s.rt.thumbCache.Dir() == thumbDir {
			thumbC = s.rt.thumbCache
			thumbC.SetMaxBytes(thumbMax)
		} else {
			thumbC = cache.NewDiskCache(thumbDir, thumbMax)
		}
		if s.rt.mediaCache != nil && s.rt.mediaCache.Dir() == mediaDir {
			mediaC = s.rt.mediaCache
			mediaC.SetMaxBytes(mediaMax)
		} else {
			mediaC = cache.NewDiskCache(mediaDir, mediaMax)
		}
	}
	var davH http.Handler
	if cfgCopy != nil && stNotNil(s.store) && cl != nil && sy != nil {
		tempDir := filepath.Join(cfgCopy.DataDir, "tmp")
		davH = dav.NewHandler(dav.Config{
			Prefix:        "/dav",
			TempDir:       tempDir,
			StorageChatID: cfgCopy.Telegram.StorageChatID,
			Username:      cfgCopy.Server.WebDAVUsername,
			Password:      cfgCopy.Server.WebDAVPassword,
			Store:         s.store,
			Cloud:         cl,
			Syncer:        sy,
			Media:         media,
			LockSystem:    s.davLockSys,
			TempTracker:   s.tempTracker,
			ThumbCache:    thumbC,
			MediaCache:    mediaC,
		})
	}
	if binder, ok := media.(PersistentChunkCacheBinder); ok {
		binder.SetPersistentChunkStore(mediaC)
	}
	s.rt = runtimeSnapshot{
		cfg:        cfgCopy,
		cloud:      cl,
		syncer:     sy,
		media:      media,
		davHandler: davH,
		thumbCache: thumbC,
		mediaCache: mediaC,
	}
	s.rtMu.Unlock()
}

func stNotNil(st *store.Store) bool {
	return st != nil
}

func (s *Server) snapshot() runtimeSnapshot {
	s.rtMu.RLock()
	snap := s.rt
	s.rtMu.RUnlock()
	return snap
}

func (s *Server) WebAssetsLabel() string {
	return s.webLabel
}

func resolveWebAssets(cfg *config.Config, explicitDir string) (fs.FS, string) {
	candidates := []string{}
	if strings.TrimSpace(explicitDir) != "" {
		candidates = append(candidates, explicitDir)
	}
	if cwd, err := os.Getwd(); err == nil {
		candidates = append(candidates,
			filepath.Join(cwd, "web", "public"),
			filepath.Join(cwd, "..", "web", "public"),
			filepath.Join(cwd, "public"),
			filepath.Join(cwd, "..", "public"),
		)
	}
	if cfg != nil && cfg.ConfigPath != "" {
		cfgDir := filepath.Dir(cfg.ConfigPath)
		candidates = append(candidates,
			filepath.Join(cfgDir, "web", "public"),
			filepath.Join(cfgDir, "..", "web", "public"),
			filepath.Join(cfgDir, "public"),
			filepath.Join(cfgDir, "..", "public"),
		)
	}
	if exe, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exe)
		candidates = append(candidates,
			filepath.Join(exeDir, "web", "public"),
			filepath.Join(exeDir, "..", "web", "public"),
			filepath.Join(exeDir, "..", "..", "web", "public"),
			filepath.Join(exeDir, "public"),
			filepath.Join(exeDir, "..", "public"),
			filepath.Join(exeDir, "..", "..", "public"),
		)
	}

	for _, dir := range candidates {
		abs, err := filepath.Abs(dir)
		if err != nil {
			continue
		}
		if info, err := os.Stat(filepath.Join(abs, "admin.html")); err == nil && !info.IsDir() {
			return os.DirFS(abs), abs
		}
	}
	if emb := embeddedPublicFS(); emb != nil {
		if _, err := fs.Stat(emb, "admin.html"); err == nil {
			return emb, "embedded:public"
		}
	}
	sub, err := fs.Sub(fallbackStaticAssets, "static")
	if err != nil {
		panic(err)
	}
	return sub, "embedded:fallback"
}

func (s *Server) Handler() http.Handler {
	return s.HandlerWithMode(ModeExternal)
}

func (s *Server) HandlerWithMode(mode HandlerMode) http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("/dav", s.handleDAV)
	mux.HandleFunc("/dav/", s.handleDAV)
	mux.HandleFunc("/stream/", s.handleStream)

	// Cloud-compatible API routes (local SQLite fast reads + MTProto large transfers + cloud proxy)
	mux.HandleFunc("/api/health", s.handleHealth)
	mux.HandleFunc("/api/session", s.handleSession(mode))
	mux.HandleFunc("/api/config", s.handleConfig(mode))
	mux.HandleFunc("/api/entries", s.handleEntries)
	mux.HandleFunc("/api/entries/", s.handleEntryByID)
	mux.HandleFunc("/api/folders", s.handleFolders)
	mux.HandleFunc("/api/upload", s.handleUpload)
	mux.HandleFunc("/api/links", s.handleCloudProxy)
	mux.HandleFunc("/api/tokens", s.handleCloudProxy)
	mux.HandleFunc("/api/tokens/", s.handleCloudProxy)

	// Local-client specific routes (keep short aliases for CLI/tests)
	mux.HandleFunc("/api/status", s.handleStatus)
	mux.HandleFunc("/api/local/status", s.handleStatus)
	mux.HandleFunc("/api/sync", s.handleSync)
	mux.HandleFunc("/api/local/sync", s.handleSync)
	mux.HandleFunc("/api/transfers", s.handleTransfers)
	mux.HandleFunc("/api/local/transfers", s.handleTransfers)
	mux.HandleFunc("/api/local/stream-url", s.handleLocalStreamURL(mode))
	mux.HandleFunc("/api/local/config", s.handleLocalConfig(mode))
	mux.HandleFunc("/api/local/test-cloud", s.handleTestCloud(mode))
	mux.HandleFunc("/api/local/bind-channel", s.handleBindChannel(mode))
	mux.HandleFunc("/api/local/clear-cache", s.handleClearCache(mode))
	mux.HandleFunc("/api/local/open-entry", s.handleOpenEntry(mode))
	mux.HandleFunc("/api/local/pick-file", s.handlePickFile(mode))
	mux.HandleFunc("/api/local/detect-ffmpeg", s.handleDetectFFmpeg(mode))
	mux.HandleFunc("/api/local/events", s.handleDesktopEvents(mode))
	mux.HandleFunc("/api/local/sprites/", s.handleLocalSprites)
	mux.HandleFunc("/api/local/lyrics/", s.handleLocalLyrics)
	mux.HandleFunc("/api/local/diag/snapshot", s.handleDiagSnapshot(mode))
	mux.HandleFunc("/api/local/diag/stream", s.handleDiagStream(mode))
	mux.HandleFunc("/api/local/diag/toggle", s.handleDiagToggle(mode))
	mux.HandleFunc("/api/local/diag/clear", s.handleDiagClear(mode))
	mux.HandleFunc("/api/local/diag/export", s.handleDiagExport(mode))
	mux.HandleFunc("/api/local/diag/client-events", s.handleDiagClientEvents(mode))

	// Unified public/ frontend pages & static assets
	fileServer := http.FileServer(http.FS(s.webFS))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		switch p {
		case "/", "/admin", "/admin/":
			if s.serveHTMLFile(w, r, "admin.html") {
				return
			}
			s.serveHTMLFile(w, r, "index.html")
			return
		case "/html-preview", "/html-preview/":
			if s.serveHTMLFile(w, r, "html-preview.html") {
				return
			}
		case "/inbox", "/inbox/":
			if s.serveHTMLFile(w, r, "inbox.html") {
				return
			}
		}
		if strings.HasPrefix(p, "/s/") || strings.HasPrefix(p, "/i/") {
			snap := s.snapshot()
			if snap.cfg != nil && snap.cfg.Cloud.BaseURL != "" {
				http.Redirect(w, r, snap.cfg.Cloud.BaseURL+r.URL.RequestURI(), http.StatusTemporaryRedirect)
				return
			}
			writeErr(w, http.StatusServiceUnavailable, "尚未配置云端地址")
			return
		}
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		fileServer.ServeHTTP(w, r)
	})

	if mode == ModeInternal {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/_desktop_auth" {
				s.handleDesktopAuth(w, r)
				return
			}
			if r.URL.Path == "/_desktop_command" {
				s.handleDesktopCommand(w, r)
				return
			}
			if strings.HasPrefix(r.URL.Path, "/stream/") {
				if s.validateStreamToken(r, extractStreamEntryID(r.URL.Path)) {
					mux.ServeHTTP(w, r)
					return
				}
			}
			if s.internalToken != "" && !s.validDesktopAuth(r) {
				writeErr(w, http.StatusForbidden, "仅允许桌面客户端内部访问")
				return
			}
			mux.ServeHTTP(w, r)
		})
	}

	// ModeExternal: dynamically enforce enable_web_ui and enable_webdav on every request.
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if p == "/api/health" {
			mux.ServeHTTP(w, r)
			return
		}
		snap := s.snapshot()
		webUIOn := snap.cfg == nil || snap.cfg.Server.WebUIEnabled()
		webDAVOn := snap.cfg == nil || snap.cfg.Server.WebDAVEnabled()

		if p == "/dav" || strings.HasPrefix(p, "/dav/") {
			if !webDAVOn {
				writeErr(w, http.StatusForbidden, "本地 WebDAV 服务已关闭，请在桌面客户端设置中启用")
				return
			}
			mux.ServeHTTP(w, r)
			return
		}
		if strings.HasPrefix(p, "/stream/") {
			if !webDAVOn && !webUIOn {
				writeErr(w, http.StatusForbidden, "本地流媒体服务已关闭，请在桌面客户端设置中启用")
				return
			}
			authed, lanBlocked := s.checkExternalWebAuth(r, snap)
			if !authed && !s.validateStreamTokenForMode(ModeExternal, r, extractStreamEntryID(p)) && !(webDAVOn && validExternalWebDAVBasicAuth(r, snap)) {
				if lanBlocked {
					writeJSON(w, http.StatusForbidden, map[string]string{
						"error": "局域网访问受限：请先在本机客户端设置「外部 Web UI 访问口令」",
						"code":  "LAN_PASSWORD_REQUIRED",
					})
				} else {
					writeJSON(w, http.StatusUnauthorized, map[string]string{
						"error": "未授权访问本地流媒体，请先登录外部 Web UI 或使用有效流媒体地址",
						"code":  "LOCAL_AUTH_REQUIRED",
					})
				}
				return
			}
			mux.ServeHTTP(w, r)
			return
		}
		if !webUIOn {
			if strings.HasPrefix(p, "/api/") {
				writeErr(w, http.StatusForbidden, "外部浏览器 Web UI 已关闭，请在桌面客户端中打开或重新启用")
				return
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="color-scheme" content="light"><title>Web UI 已关闭</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#fafafa;color:#09090b;font:14px/1.6 "Segoe UI",system-ui,sans-serif}.card{max-width:420px;padding:24px 28px;background:#fff;border:1px solid #e4e4e7;border-radius:12px}h1{margin:0 0 8px;font-size:17px}p{margin:0;color:#52525b}</style></head><body><div class="card"><h1>外部浏览器 Web UI 已关闭</h1><p>当前客户端已禁用外部浏览器访问。请直接通过桌面客户端窗口使用，或在桌面端「设置 → 本地客户端」或系统托盘中重新开启。</p></div></body></html>`)
			return
		}
		if !isSameOriginExternalRequest(r) {
			writeErr(w, http.StatusForbidden, "已拒绝跨站请求（Origin / Sec-Fetch-Site 校验不通过）")
			return
		}
		if strings.HasPrefix(p, "/s/") || strings.HasPrefix(p, "/i/") ||
			(strings.HasPrefix(p, "/api/") && p != "/api/health" && p != "/api/session" && !(p == "/api/config" && r.Method == http.MethodGet)) {
			authed, lanBlocked := s.checkExternalWebAuth(r, snap)
			if !authed {
				if lanBlocked {
					writeJSON(w, http.StatusForbidden, map[string]string{
						"error": "局域网访问受限：请先在本机客户端设置「外部 Web UI 访问口令」",
						"code":  "LAN_PASSWORD_REQUIRED",
					})
				} else {
					writeJSON(w, http.StatusUnauthorized, map[string]string{
						"error": "未登录或会话已过期，请输入外部 Web UI 访问口令",
						"code":  "LOCAL_AUTH_REQUIRED",
					})
				}
				return
			}
		}
		mux.ServeHTTP(w, r)
	})
}

func isSameOriginExternalRequest(r *http.Request) bool {
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return true
	}
	if sfs := strings.TrimSpace(strings.ToLower(r.Header.Get("Sec-Fetch-Site"))); sfs != "" && sfs != "same-origin" && sfs != "none" {
		return false
	}
	if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" {
		if strings.EqualFold(origin, "null") {
			return false
		}
		u, err := url.Parse(origin)
		if err != nil || u.Host == "" || !strings.EqualFold(u.Host, r.Host) {
			return false
		}
		return true
	}
	if ref := strings.TrimSpace(r.Header.Get("Referer")); ref != "" {
		u, err := url.Parse(ref)
		if err != nil || u.Host == "" || !strings.EqualFold(u.Host, r.Host) {
			return false
		}
	}
	return true
}

func (s *Server) handleDesktopAuth(w http.ResponseWriter, r *http.Request) {
	if s.internalToken == "" {
		http.Redirect(w, r, "/", http.StatusFound)
		return
	}
	got := r.URL.Query().Get("t")
	if subtle.ConstantTimeCompare([]byte(got), []byte(s.internalToken)) != 1 {
		writeErr(w, http.StatusForbidden, "invalid desktop auth token")
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name:     desktopTokenCookie,
		Value:    s.internalToken,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})
	next := "/"
	if candidate := r.URL.Query().Get("next"); strings.HasPrefix(candidate, "/") && !strings.HasPrefix(candidate, "//") && !strings.ContainsAny(candidate, "\r\n") {
		next = candidate
	}
	w.Header().Set("Location", next)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusFound)
}

func (s *Server) validDesktopAuth(r *http.Request) bool {
	if hdr := r.Header.Get("X-Desktop-Token"); hdr != "" {
		if subtle.ConstantTimeCompare([]byte(hdr), []byte(s.internalToken)) == 1 {
			return true
		}
	}
	if ck, err := r.Cookie(desktopTokenCookie); err == nil {
		if subtle.ConstantTimeCompare([]byte(ck.Value), []byte(s.internalToken)) == 1 {
			return true
		}
	}
	return false
}

func (s *Server) handleDAV(w http.ResponseWriter, r *http.Request) {
	snap := s.snapshot()
	if snap.davHandler == nil {
		writeErr(w, http.StatusServiceUnavailable, "尚未完成云端配置，WebDAV 暂不可用")
		return
	}
	snap.davHandler.ServeHTTP(w, r)
}

func (s *Server) serveHTMLFile(w http.ResponseWriter, r *http.Request, name string) bool {
	data, err := fs.ReadFile(s.webFS, name)
	if err != nil {
		return false
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Frame-Options", "SAMEORIGIN")
	w.Header().Set("Content-Security-Policy", "frame-ancestors 'self'")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "same-origin")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func isLoopbackRemote(remoteAddr string) bool {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		host = remoteAddr
	}
	host = strings.Trim(host, "[]")
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func remoteHostKey(remoteAddr string) string {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		host = remoteAddr
	}
	return strings.Trim(strings.TrimSpace(host), "[]")
}

func isListenLoopback(listen string) bool {
	host, _, err := net.SplitHostPort(strings.TrimSpace(listen))
	if err != nil {
		return false
	}
	host = strings.Trim(strings.TrimSpace(host), "[]")
	if host == "" {
		return false
	}
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func externalStreamOrigin(mode HandlerMode, r *http.Request, cfg *config.Config) string {
	if mode == ModeExternal && r != nil && strings.TrimSpace(r.Host) != "" {
		scheme := "http"
		if r.TLS != nil {
			scheme = "https"
		}
		return scheme + "://" + strings.TrimSpace(r.Host)
	}
	listen := "127.0.0.1:8788"
	if cfg != nil && strings.TrimSpace(cfg.Server.Listen) != "" {
		listen = cfg.Server.Listen
	}
	return "http://" + displayListenAddress(listen)
}

func signLocalSessionToken(password string, expUnix int64) (string, error) {
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return "", err
	}
	expStr := strconv.FormatInt(expUnix, 10)
	nonceHex := hex.EncodeToString(nonce[:])
	mac := hmac.New(sha256.New, []byte(password))
	mac.Write([]byte("tcd-local-session-v1."))
	mac.Write([]byte(expStr))
	mac.Write([]byte("."))
	mac.Write([]byte(nonceHex))
	sigHex := hex.EncodeToString(mac.Sum(nil))
	return "v1." + expStr + "." + nonceHex + "." + sigHex, nil
}

func validLocalSessionCookie(r *http.Request, password string) bool {
	if password == "" || r == nil {
		return false
	}
	ck, err := r.Cookie(localSessionCookie)
	if err != nil || ck == nil || ck.Value == "" {
		return false
	}
	parts := strings.Split(ck.Value, ".")
	if len(parts) != 4 || parts[0] != "v1" {
		return false
	}
	expUnix, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil {
		return false
	}
	nowUnix := time.Now().Unix()
	if nowUnix >= expUnix || expUnix > nowUnix+int64((localSessionRememberTTL+24*time.Hour).Seconds()) {
		return false
	}
	nonceBytes, err := hex.DecodeString(parts[2])
	if err != nil || len(nonceBytes) < 8 || len(nonceBytes) > 32 {
		return false
	}
	gotSig, err := hex.DecodeString(parts[3])
	if err != nil || len(gotSig) != sha256.Size {
		return false
	}
	mac := hmac.New(sha256.New, []byte(password))
	mac.Write([]byte("tcd-local-session-v1."))
	mac.Write([]byte(parts[1]))
	mac.Write([]byte("."))
	mac.Write([]byte(parts[2]))
	return hmac.Equal(gotSig, mac.Sum(nil))
}

func constantTimePasswordMatch(got, expected string) bool {
	if expected == "" {
		return false
	}
	gotHash := sha256.Sum256([]byte(got))
	wantHash := sha256.Sum256([]byte(expected))
	return subtle.ConstantTimeCompare(gotHash[:], wantHash[:]) == 1
}

func validExternalWebDAVBasicAuth(r *http.Request, snap runtimeSnapshot) bool {
	if snap.cfg == nil || snap.cfg.Server.WebDAVPassword == "" {
		return false
	}
	user, pass, ok := r.BasicAuth()
	if !ok {
		return false
	}
	wantUser := snap.cfg.Server.WebDAVUsername
	if wantUser != "" && !constantTimePasswordMatch(user, wantUser) {
		return false
	}
	return constantTimePasswordMatch(pass, snap.cfg.Server.WebDAVPassword)
}

func (s *Server) checkExternalWebAuth(r *http.Request, snap runtimeSnapshot) (authed bool, lanBlockedNoPass bool) {
	pass := ""
	if snap.cfg != nil {
		pass = snap.cfg.Server.WebUIPassword
	}
	if pass != "" {
		return validLocalSessionCookie(r, pass), false
	}
	if isLoopbackRemote(r.RemoteAddr) {
		return true, false
	}
	return false, true
}

func (s *Server) allowLocalLoginAttempt(remoteAddr string) bool {
	ipKey := remoteHostKey(remoteAddr)
	if ipKey == "" {
		ipKey = "unknown"
	}
	now := time.Now()
	cutoff := now.Add(-localLoginWindow)

	s.loginMu.Lock()
	defer s.loginMu.Unlock()
	if s.loginFailures == nil {
		s.loginFailures = make(map[string][]time.Time)
	}
	recent := s.loginFailures[ipKey][:0]
	for _, ts := range s.loginFailures[ipKey] {
		if ts.After(cutoff) {
			recent = append(recent, ts)
		}
	}
	if len(recent) == 0 {
		delete(s.loginFailures, ipKey)
	} else {
		s.loginFailures[ipKey] = recent
	}
	return len(recent) < localLoginMaxFailuresPerIP
}

func (s *Server) recordLocalLoginResult(remoteAddr string, success bool) {
	ipKey := remoteHostKey(remoteAddr)
	if ipKey == "" {
		ipKey = "unknown"
	}
	now := time.Now()
	cutoff := now.Add(-localLoginWindow)

	s.loginMu.Lock()
	defer s.loginMu.Unlock()
	if s.loginFailures == nil {
		s.loginFailures = make(map[string][]time.Time)
	}
	if success {
		delete(s.loginFailures, ipKey)
		return
	}
	if len(s.loginFailures) > 256 {
		for k, list := range s.loginFailures {
			kept := list[:0]
			for _, ts := range list {
				if ts.After(cutoff) {
					kept = append(kept, ts)
				}
			}
			if len(kept) == 0 {
				delete(s.loginFailures, k)
			} else {
				s.loginFailures[k] = kept
			}
		}
	}
	s.loginFailures[ipKey] = append(s.loginFailures[ipKey], now)
}

func displayListenAddress(listen string) string {
	host, port, err := net.SplitHostPort(listen)
	if err != nil {
		return listen
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		return net.JoinHostPort("127.0.0.1", port)
	}
	return listen
}

func maskSecret(v string) string {
	v = strings.TrimSpace(v)
	if v == "" {
		return ""
	}
	runes := []rune(v)
	if len(runes) <= 6 {
		return "••••••"
	}
	return string(runes[:3]) + "••••" + string(runes[len(runes)-3:])
}

func proxyModeFromURL(raw string) (mode string, customURL string) {
	trimmed := strings.TrimSpace(raw)
	switch strings.ToLower(trimmed) {
	case "", "auto":
		return "auto", ""
	case "direct", "none", "off":
		return "direct", ""
	default:
		return "manual", trimmed
	}
}

func (s *Server) runtimeStatus(snap runtimeSnapshot) RuntimeStatus {
	if s.ctrl != nil {
		return s.ctrl.RuntimeStatus()
	}
	st := RuntimeStatus{
		ExternalListening: snap.cfg != nil && (snap.cfg.Server.WebUIEnabled() || snap.cfg.Server.WebDAVEnabled()),
		ExternalAddr:      "",
	}
	if snap.cfg != nil {
		st.ExternalAddr = snap.cfg.Server.Listen
		if snap.media != nil {
			st.MTProtoState = "ready"
		} else if !snap.cfg.TelegramConfigured() {
			st.MTProtoState = "unconfigured"
		} else {
			st.MTProtoState = "disabled"
		}
	}
	return st
}

func (s *Server) isChannelBound(ctx context.Context, cfg *config.Config) bool {
	if cfg == nil || cfg.Telegram.StorageChatID >= 0 || s.store == nil {
		return false
	}
	if hash, ok, err := s.store.GetPeerAccessHash(ctx, cfg.Telegram.StorageChatID); err == nil && ok && hash != 0 {
		return true
	}
	return false
}

func (s *Server) configPayload(ctx context.Context, mode HandlerMode, r *http.Request, snap runtimeSnapshot, siteCfg *cloud.SiteConfig) map[string]any {
	if siteCfg == nil {
		siteCfg = &cloud.SiteConfig{Title: "云盘", Description: "", MaxUploadMiB: 20}
	}
	state, _ := s.store.GetSyncState(ctx)
	stats, _ := s.store.Stats(ctx)
	channelBound := s.isChannelBound(ctx, snap.cfg)
	effectiveProxy, proxySource := tg.ResolveProxyURL(snap.cfg.Proxy.URL)
	rtStatus := s.runtimeStatus(snap)
	streamOrigin := externalStreamOrigin(mode, r, snap.cfg)
	localPassEnabled := mode == ModeExternal && snap.cfg.Server.WebUIPassword != ""
	streamTokenReq := snap.cfg.Server.WebUIPassword != "" || !isListenLoopback(snap.cfg.Server.Listen)
	canManageCfg := true
	if r != nil {
		canManageCfg = s.allowLocalAdmin(mode, r)
	}
	return map[string]any{
		"title":             siteCfg.Title,
		"description":       siteCfg.Description,
		"maxUploadMiB":      siteCfg.MaxUploadMiB,
		"mediaEdgeCache":    siteCfg.MediaEdgeCache,
		"cookieAuth":        true,
		"localClient":       true,
		"desktopApp":        s.desktopApp && mode == ModeInternal,
		"configured": map[string]bool{
			"cloud":    snap.cfg.CloudConfigured(),
			"telegram": snap.cfg.TelegramConfigured(),
		},
		"maxLocalUploadMiB":    maxLocalUploadMiB,
		"cloudOrigin":          snap.cfg.Cloud.BaseURL,
		"enableWebUI":          snap.cfg.Server.WebUIEnabled(),
		"enableWebDAV":         snap.cfg.Server.WebDAVEnabled(),
		"localPasswordEnabled": localPassEnabled,
		"lanPasswordMissing":   false,
		"canManageLocalConfig": canManageCfg,
		"streamTokenRequired":  streamTokenReq,
		"preferCloudPreview":   snap.cfg.Server.PreferCloudPreview,
		"mediaCacheMaxMiB":     snap.cfg.Server.MediaCacheMaxMiB,
		"closeToTray":          snap.cfg.Desktop.CloseToTrayEnabled(),
		"externalListen":       snap.cfg.Server.Listen,
		"externalListening":    rtStatus.ExternalListening,
		"externalError":        rtStatus.ExternalError,
		"localWebdavUrl":       streamOrigin + "/dav/",
		"localStreamOrigin":    streamOrigin,
		"mtprotoReady":         snap.media != nil,
		"mtprotoState":         rtStatus.MTProtoState,
		"mtprotoError":         rtStatus.MTProtoError,
		"channelBound":         channelBound,
		"ffmpegAvailable":      mediameta.DetectFFmpeg() != "",
		"diagnosticsEnabled":   snap.cfg != nil && snap.cfg.Desktop.DiagnosticsEnabled,
		"proxyEnabled":         effectiveProxy != "",
		"proxySource":          proxySource,
		"sync":                 state,
		"stats":                stats,
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "local": true})
}

func (s *Server) handleSession(mode HandlerMode) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if mode == ModeInternal {
			switch r.Method {
			case http.MethodGet:
				writeJSON(w, http.StatusOK, map[string]any{"ok": true, "local": true, "auth_mode": "desktop"})
			case http.MethodDelete:
				writeJSON(w, http.StatusOK, map[string]any{"ok": true})
			default:
				writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			}
			return
		}

		snap := s.snapshot()
		switch r.Method {
		case http.MethodGet:
			authed, lanBlocked := s.checkExternalWebAuth(r, snap)
			if lanBlocked {
				writeJSON(w, http.StatusUnauthorized, map[string]any{
					"error": "检测到局域网访问，请先在本机客户端「设置 → 本地服务与桌面」中设置外部 Web UI 访问口令",
					"code":  "LAN_PASSWORD_REQUIRED",
				})
				return
			}
			if !authed {
				writeJSON(w, http.StatusUnauthorized, map[string]any{
					"error": "请输入外部 Web UI 访问口令",
					"code":  "LOCAL_AUTH_REQUIRED",
				})
				return
			}
			authMode := "loopback"
			if snap.cfg != nil && snap.cfg.Server.WebUIPassword != "" {
				authMode = "cookie"
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "local": true, "auth_mode": authMode})

		case http.MethodPost:
			pass := ""
			if snap.cfg != nil {
				pass = snap.cfg.Server.WebUIPassword
			}
			if pass == "" {
				if !isLoopbackRemote(r.RemoteAddr) {
					writeJSON(w, http.StatusForbidden, map[string]any{
						"error": "局域网访问受限：请先在运行客户端的本机设置外部 Web UI 访问口令",
						"code":  "LAN_PASSWORD_REQUIRED",
					})
					return
				}
				writeJSON(w, http.StatusOK, map[string]any{"ok": true, "local": true, "auth_mode": "loopback"})
				return
			}
			if !s.allowLocalLoginAttempt(r.RemoteAddr) {
				writeErr(w, http.StatusTooManyRequests, "登录尝试过于频繁，请稍后再试")
				return
			}
			var req struct {
				Token    string `json:"token"`
				Remember bool   `json:"remember"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
				writeErr(w, http.StatusBadRequest, "登录请求格式无效")
				return
			}
			if !constantTimePasswordMatch(strings.TrimSpace(req.Token), pass) && !constantTimePasswordMatch(req.Token, pass) {
				s.recordLocalLoginResult(r.RemoteAddr, false)
				writeErr(w, http.StatusUnauthorized, "外部 Web UI 访问口令错误")
				return
			}
			s.recordLocalLoginResult(r.RemoteAddr, true)
			ttl := localSessionDefaultTTL
			maxAge := 0
			if req.Remember {
				ttl = localSessionRememberTTL
				maxAge = int(localSessionRememberTTL.Seconds())
			}
			signed, err := signLocalSessionToken(pass, time.Now().Add(ttl).Unix())
			if err != nil {
				writeErr(w, http.StatusInternalServerError, "签发本地会话失败")
				return
			}
			http.SetCookie(w, &http.Cookie{
				Name:     localSessionCookie,
				Value:    signed,
				Path:     "/",
				MaxAge:   maxAge,
				HttpOnly: true,
				Secure:   r.TLS != nil,
				SameSite: http.SameSiteLaxMode,
			})
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":        true,
				"local":     true,
				"auth_mode": "cookie",
				"remember":  req.Remember,
			})

		case http.MethodDelete:
			http.SetCookie(w, &http.Cookie{
				Name:     localSessionCookie,
				Value:    "",
				Path:     "/",
				MaxAge:   -1,
				HttpOnly: true,
				Secure:   r.TLS != nil,
				SameSite: http.SameSiteLaxMode,
			})
			writeJSON(w, http.StatusOK, map[string]any{"ok": true})

		default:
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		}
	}
}

func (s *Server) getSiteConfigFast(ctx context.Context, snap runtimeSnapshot) *cloud.SiteConfig {
	fallback := &cloud.SiteConfig{Title: "云盘", Description: "", MaxUploadMiB: 20}
	if snap.cloud == nil {
		return fallback
	}
	if cached, fresh := snap.cloud.CachedConfig(); cached != nil {
		if !fresh {
			s.refreshSiteConfigAsync(snap.cloud)
		}
		return cached
	}
	if s.store != nil {
		if raw, _, ok, err := s.store.GetKV(ctx, "site_config"); err == nil && ok && raw != "" {
			var persisted cloud.SiteConfig
			if json.Unmarshal([]byte(raw), &persisted) == nil && persisted.Title != "" {
				if persisted.MaxUploadMiB <= 0 {
					persisted.MaxUploadMiB = 20
				}
				s.refreshSiteConfigAsync(snap.cloud)
				return &persisted
			}
		}
	}
	// First launch ever without cached site config: short bounded fetch so UI never hangs long.
	shortCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if c, err := snap.cloud.GetConfig(shortCtx, false); err == nil && c != nil {
		s.saveSiteConfigCache(c)
		return c
	}
	return fallback
}

func (s *Server) saveSiteConfigCache(cfg *cloud.SiteConfig) {
	if cfg == nil || s.store == nil {
		return
	}
	if raw, err := json.Marshal(cfg); err == nil {
		_ = s.store.SetKV(context.Background(), "site_config", string(raw))
	}
}

func (s *Server) refreshSiteConfigAsync(cl *cloud.Client) {
	if cl == nil || !s.siteCfgRefreshing.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer s.siteCfgRefreshing.Store(false)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if c, err := cl.GetConfig(ctx, true); err == nil && c != nil {
			s.saveSiteConfigCache(c)
		}
	}()
}

func (s *Server) handleConfig(mode HandlerMode) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		snap := s.snapshot()
		switch r.Method {
		case http.MethodGet:
			siteCfg := s.getSiteConfigFast(r.Context(), snap)
			if mode == ModeExternal {
				if authed, lanBlocked := s.checkExternalWebAuth(r, snap); !authed {
					writeJSON(w, http.StatusOK, map[string]any{
						"title":                siteCfg.Title,
						"description":          siteCfg.Description,
						"maxUploadMiB":         siteCfg.MaxUploadMiB,
						"cookieAuth":           true,
						"localClient":          true,
						"desktopApp":           false,
						"localPasswordEnabled": snap.cfg != nil && snap.cfg.Server.WebUIPassword != "",
						"lanPasswordMissing":   lanBlocked,
						"canManageLocalConfig": false,
					})
					return
				}
			}
			writeJSON(w, http.StatusOK, s.configPayload(r.Context(), mode, r, snap, siteCfg))

		case http.MethodPut:
			if snap.cloud == nil {
				writeErr(w, http.StatusServiceUnavailable, "请先在本地客户端设置中配置云端地址与管理员密钥")
				return
			}
			raw, err := io.ReadAll(io.LimitReader(r.Body, 16384))
			if err != nil {
				writeErr(w, http.StatusBadRequest, "读取请求体失败")
				return
			}
			rec := newBodyRecorder()
			status, err := snap.cloud.ProxyRequest(rec, r, bytes.NewReader(raw), int64(len(raw)))
			if err != nil {
				writeErr(w, http.StatusBadGateway, "保存设置到云端失败: "+err.Error())
				return
			}
			if status >= 200 && status < 300 {
				snap.cloud.InvalidateConfigCache()
				var saved cloud.SiteConfig
				if json.Unmarshal(rec.body.Bytes(), &saved) == nil {
					s.saveSiteConfigCache(&saved)
					writeJSON(w, http.StatusOK, s.configPayload(r.Context(), mode, r, snap, &saved))
					return
				}
			}
			rec.writeTo(w)

		default:
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		}
	}
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	snap := s.snapshot()
	state, err := s.store.GetSyncState(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	stats, err := s.store.Stats(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	channelBound := s.isChannelBound(r.Context(), snap.cfg)
	effectiveProxy, proxySource := tg.ResolveProxyURL(snap.cfg.Proxy.URL)
	rtStatus := s.runtimeStatus(snap)
	dispListen := displayListenAddress(snap.cfg.Server.Listen)
	writeJSON(w, http.StatusOK, map[string]any{
		"cloud_url":          snap.cfg.Cloud.BaseURL,
		"listen":             snap.cfg.Server.Listen,
		"enable_web_ui":      snap.cfg.Server.WebUIEnabled(),
		"enable_webdav":      snap.cfg.Server.WebDAVEnabled(),
		"external_listening": rtStatus.ExternalListening,
		"external_error":     rtStatus.ExternalError,
		"webdav_url":         "http://" + dispListen + "/dav/",
		"mtproto_ready":      snap.media != nil,
		"mtproto_state":      rtStatus.MTProtoState,
		"mtproto_error":      rtStatus.MTProtoError,
		"channel_bound":      channelBound,
		"ffmpeg_available":   mediameta.DetectFFmpeg() != "",
		"desktop_app":        s.desktopApp,
		"configured": map[string]bool{
			"cloud":    snap.cfg.CloudConfigured(),
			"telegram": snap.cfg.TelegramConfigured(),
		},
		"sync":          state,
		"stats":         stats,
		"proxy_enabled": effectiveProxy != "",
		"proxy_url":     effectiveProxy,
		"proxy_source":  proxySource,
		"web_assets":    s.webLabel,
	})
}

func (s *Server) allowLocalAdmin(mode HandlerMode, r *http.Request) bool {
	if mode == ModeInternal {
		return true
	}
	return isLoopbackRemote(r.RemoteAddr)
}

func (s *Server) buildLocalConfigView(ctx context.Context, snap runtimeSnapshot) map[string]any {
	cfg := snap.cfg
	proxyMode, proxyCustom := proxyModeFromURL(cfg.Proxy.URL)
	effectiveProxy, proxySource := tg.ResolveProxyURL(cfg.Proxy.URL)
	rtStatus := s.runtimeStatus(snap)
	chatIDStr := ""
	if cfg.Telegram.StorageChatID != 0 {
		chatIDStr = strconv.FormatInt(cfg.Telegram.StorageChatID, 10)
	}
	dispListen := displayListenAddress(cfg.Server.Listen)
	var thumbCount, mediaCount, openCount int
	var thumbBytes, mediaBytes, openBytes int64
	if snap.thumbCache != nil {
		thumbCount, thumbBytes = snap.thumbCache.Stats()
	}
	if snap.mediaCache != nil {
		mediaCount, mediaBytes = snap.mediaCache.Stats()
	}
	openCount, openBytes = openCacheStats(cfg)
	effFF, detFF, _, srcFF := mediameta.FFmpegStatus()
	return map[string]any{
		"config_path": cfg.ConfigPath,
		"data_dir":    cfg.DataDir,
		"desktop_app": s.desktopApp,
		"configured": map[string]bool{
			"cloud":    cfg.CloudConfigured(),
			"telegram": cfg.TelegramConfigured(),
		},
		"status": map[string]any{
			"mtproto_ready":      snap.media != nil,
			"mtproto_state":      rtStatus.MTProtoState,
			"mtproto_error":      rtStatus.MTProtoError,
			"channel_bound":      s.isChannelBound(ctx, cfg),
			"ffmpeg_available":   effFF != "",
			"ffmpeg_effective":   effFF,
			"ffmpeg_detected":    detFF,
			"ffmpeg_source":      srcFF,
			"diagnostics_on":     diag.Enabled(),
			"effective_proxy":    effectiveProxy,
			"proxy_source":       proxySource,
			"external_listening": rtStatus.ExternalListening,
			"external_addr":      rtStatus.ExternalAddr,
			"external_error":     rtStatus.ExternalError,
			"local_webdav_url":   "http://" + dispListen + "/dav/",
			"cache_files":        thumbCount + mediaCount + openCount,
			"cache_bytes":        thumbBytes + mediaBytes + openBytes,
		},
		"cloud": map[string]any{
			"base_url":           cfg.Cloud.BaseURL,
			"has_admin_token":    cfg.Cloud.AdminToken != "",
			"admin_token_masked": maskSecret(cfg.Cloud.AdminToken),
		},
		"telegram": map[string]any{
			"api_id":                cfg.Telegram.APIID,
			"has_api_hash":          cfg.Telegram.APIHash != "",
			"api_hash_masked":       maskSecret(cfg.Telegram.APIHash),
			"has_bot_token":         cfg.Telegram.BotToken != "",
			"bot_token_masked":      maskSecret(cfg.Telegram.BotToken),
			"storage_chat_id":       chatIDStr,
			"upload_threads":        cfg.Telegram.UploadThreads,
			"download_prefetch_mib": cfg.Telegram.DownloadPrefetchMiB,
		},
		"proxy": map[string]any{
			"mode":        proxyMode,
			"url":         proxyCustom,
			"proxy_cloud": cfg.Proxy.CloudProxyEnabled(),
		},
		"sync": map[string]any{
			"interval_seconds": cfg.Sync.IntervalSeconds,
			"page_size":        cfg.Sync.PageSize,
		},
		"server": map[string]any{
			"listen":               cfg.Server.Listen,
			"enable_web_ui":        cfg.Server.WebUIEnabled(),
			"enable_webdav":        cfg.Server.WebDAVEnabled(),
			"has_web_ui_password":  cfg.Server.WebUIPassword != "",
			"webdav_username":      cfg.Server.WebDAVUsername,
			"has_webdav_password":  cfg.Server.WebDAVPassword != "",
			"prefer_cloud_preview": cfg.Server.PreferCloudPreview,
			"media_cache_max_mib":  cfg.Server.MediaCacheMaxMiB,
		},
		"desktop": map[string]any{
			"close_to_tray":       cfg.Desktop.CloseToTrayEnabled(),
			"start_minimized":     cfg.Desktop.StartMinimized,
			"external_player":     cfg.Desktop.ExternalPlayer,
			"ffmpeg_path":         cfg.Desktop.FFmpegPath,
			"diagnostics_enabled": cfg.Desktop.DiagnosticsEnabled,
		},
	}
}

type localConfigPatch struct {
	Cloud *struct {
		BaseURL    *string `json:"base_url"`
		AdminToken *string `json:"admin_token"`
	} `json:"cloud"`
	Telegram *struct {
		APIID               *int            `json:"api_id"`
		APIHash             *string         `json:"api_hash"`
		BotToken            *string         `json:"bot_token"`
		StorageChatID       json.RawMessage `json:"storage_chat_id"`
		UploadThreads       *int            `json:"upload_threads"`
		DownloadPrefetchMiB *int            `json:"download_prefetch_mib"`
	} `json:"telegram"`
	Proxy *struct {
		Mode       *string `json:"mode"`
		URL        *string `json:"url"`
		ProxyCloud *bool   `json:"proxy_cloud"`
	} `json:"proxy"`
	Sync *struct {
		IntervalSeconds *int `json:"interval_seconds"`
		PageSize        *int `json:"page_size"`
	} `json:"sync"`
	Server *struct {
		Listen              *string `json:"listen"`
		EnableWebUI         *bool   `json:"enable_web_ui"`
		EnableWebDAV        *bool   `json:"enable_webdav"`
		WebUIPassword       *string `json:"web_ui_password"`
		ClearWebUIPassword  bool    `json:"clear_web_ui_password"`
		WebDAVUsername      *string `json:"webdav_username"`
		WebDAVPassword      *string `json:"webdav_password"`
		ClearWebDAVPassword bool    `json:"clear_webdav_password"`
		PreferCloudPreview  *bool   `json:"prefer_cloud_preview"`
		MediaCacheMaxMiB    *int    `json:"media_cache_max_mib"`
	} `json:"server"`
	Desktop *struct {
		CloseToTray        *bool   `json:"close_to_tray"`
		StartMinimized     *bool   `json:"start_minimized"`
		ExternalPlayer     *string `json:"external_player"`
		FFmpegPath         *string `json:"ffmpeg_path"`
		DiagnosticsEnabled *bool   `json:"diagnostics_enabled"`
	} `json:"desktop"`
}

func parseFlexibleInt64(raw json.RawMessage) (int64, bool, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return 0, false, nil
	}
	if strings.HasPrefix(trimmed, `"`) {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return 0, false, err
		}
		s = strings.TrimSpace(s)
		if s == "" {
			return 0, true, nil
		}
		v, err := strconv.ParseInt(s, 10, 64)
		return v, true, err
	}
	var v int64
	if err := json.Unmarshal(raw, &v); err != nil {
		return 0, false, err
	}
	return v, true, nil
}

func (s *Server) handleLocalConfig(mode HandlerMode) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.allowLocalAdmin(mode, r) {
			writeErr(w, http.StatusForbidden, "仅允许本机回环地址访问本地配置接口")
			return
		}
		snap := s.snapshot()
		switch r.Method {
		case http.MethodGet:
			writeJSON(w, http.StatusOK, s.buildLocalConfigView(r.Context(), snap))

		case http.MethodPut:
			var patch localConfigPatch
			if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&patch); err != nil {
				writeErr(w, http.StatusBadRequest, "配置请求格式无效: "+err.Error())
				return
			}
			next := snap.cfg.Clone()
			if patch.Cloud != nil {
				if patch.Cloud.BaseURL != nil {
					next.Cloud.BaseURL = strings.TrimRight(strings.TrimSpace(*patch.Cloud.BaseURL), "/")
				}
				if patch.Cloud.AdminToken != nil && strings.TrimSpace(*patch.Cloud.AdminToken) != "" {
					next.Cloud.AdminToken = strings.TrimSpace(*patch.Cloud.AdminToken)
				}
			}
			if patch.Telegram != nil {
				if patch.Telegram.APIID != nil {
					next.Telegram.APIID = *patch.Telegram.APIID
				}
				if patch.Telegram.APIHash != nil && strings.TrimSpace(*patch.Telegram.APIHash) != "" {
					next.Telegram.APIHash = strings.TrimSpace(*patch.Telegram.APIHash)
				}
				if patch.Telegram.BotToken != nil && strings.TrimSpace(*patch.Telegram.BotToken) != "" {
					next.Telegram.BotToken = strings.TrimSpace(*patch.Telegram.BotToken)
				}
				if len(patch.Telegram.StorageChatID) > 0 {
					v, provided, err := parseFlexibleInt64(patch.Telegram.StorageChatID)
					if err != nil {
						writeErr(w, http.StatusBadRequest, "storage_chat_id 必须为数字频道 ID（例如 -1001234567890）")
						return
					}
					if provided {
						next.Telegram.StorageChatID = v
					}
				}
				if patch.Telegram.UploadThreads != nil {
					next.Telegram.UploadThreads = *patch.Telegram.UploadThreads
				}
				if patch.Telegram.DownloadPrefetchMiB != nil {
					next.Telegram.DownloadPrefetchMiB = *patch.Telegram.DownloadPrefetchMiB
				}
			}
			if patch.Proxy != nil {
				modeVal := ""
				if patch.Proxy.Mode != nil {
					modeVal = strings.ToLower(strings.TrimSpace(*patch.Proxy.Mode))
				}
				switch modeVal {
				case "auto":
					next.Proxy.URL = ""
				case "direct":
					next.Proxy.URL = "direct"
				case "manual":
					u := ""
					if patch.Proxy.URL != nil {
						u = strings.TrimSpace(*patch.Proxy.URL)
					}
					if u == "" {
						writeErr(w, http.StatusBadRequest, "手动代理模式请填写代理地址（如 http://127.0.0.1:7897 或 socks5://127.0.0.1:1080）")
						return
					}
					next.Proxy.URL = u
				default:
					if patch.Proxy.URL != nil {
						next.Proxy.URL = strings.TrimSpace(*patch.Proxy.URL)
					}
				}
				if patch.Proxy.ProxyCloud != nil {
					next.Proxy.ProxyCloud = config.BoolPtr(*patch.Proxy.ProxyCloud)
				}
			}
			if patch.Sync != nil {
				if patch.Sync.IntervalSeconds != nil {
					next.Sync.IntervalSeconds = *patch.Sync.IntervalSeconds
				}
				if patch.Sync.PageSize != nil {
					next.Sync.PageSize = *patch.Sync.PageSize
				}
			}
			if patch.Server != nil {
				if patch.Server.Listen != nil {
					next.Server.Listen = strings.TrimSpace(*patch.Server.Listen)
				}
				if patch.Server.EnableWebUI != nil {
					next.Server.EnableWebUI = config.BoolPtr(*patch.Server.EnableWebUI)
				}
				if patch.Server.EnableWebDAV != nil {
					next.Server.EnableWebDAV = config.BoolPtr(*patch.Server.EnableWebDAV)
				}
				if patch.Server.ClearWebUIPassword {
					next.Server.WebUIPassword = ""
				} else if patch.Server.WebUIPassword != nil && *patch.Server.WebUIPassword != "" {
					next.Server.WebUIPassword = *patch.Server.WebUIPassword
				}
				if patch.Server.WebDAVUsername != nil {
					next.Server.WebDAVUsername = strings.TrimSpace(*patch.Server.WebDAVUsername)
				}
				if patch.Server.ClearWebDAVPassword {
					next.Server.WebDAVPassword = ""
				} else if patch.Server.WebDAVPassword != nil && *patch.Server.WebDAVPassword != "" {
					next.Server.WebDAVPassword = *patch.Server.WebDAVPassword
				}
				if patch.Server.PreferCloudPreview != nil {
					next.Server.PreferCloudPreview = *patch.Server.PreferCloudPreview
				}
				if patch.Server.MediaCacheMaxMiB != nil {
					next.Server.MediaCacheMaxMiB = *patch.Server.MediaCacheMaxMiB
				}
			}
			if patch.Desktop != nil {
				if patch.Desktop.CloseToTray != nil {
					next.Desktop.CloseToTray = config.BoolPtr(*patch.Desktop.CloseToTray)
				}
				if patch.Desktop.StartMinimized != nil {
					next.Desktop.StartMinimized = *patch.Desktop.StartMinimized
				}
				if patch.Desktop.ExternalPlayer != nil {
					next.Desktop.ExternalPlayer = strings.TrimSpace(*patch.Desktop.ExternalPlayer)
				}
				if patch.Desktop.DiagnosticsEnabled != nil {
					next.Desktop.DiagnosticsEnabled = *patch.Desktop.DiagnosticsEnabled
				}
				if patch.Desktop.FFmpegPath != nil {
					rawFF := strings.Trim(strings.TrimSpace(*patch.Desktop.FFmpegPath), `"'`)
					if rawFF == "" {
						next.Desktop.FFmpegPath = ""
					} else {
						resolvedFF, ferr := mediameta.ResolveCustomFFmpegPath(rawFF)
						if ferr != nil {
							writeErr(w, http.StatusBadRequest, ferr.Error())
							return
						}
						autoFF := mediameta.DetectAutoFFmpeg()
						if autoFF != "" && mediameta.SameExecutablePath(resolvedFF, autoFF) {
							next.Desktop.FFmpegPath = ""
						} else {
							next.Desktop.FFmpegPath = resolvedFF
						}
					}
				}
			}

			next.Normalize()
			if err := validateEditableConfig(next); err != nil {
				writeErr(w, http.StatusBadRequest, err.Error())
				return
			}

			if s.ctrl != nil {
				if _, err := s.ctrl.UpdateConfig(r.Context(), next); err != nil {
					writeErr(w, http.StatusBadRequest, err.Error())
					return
				}
			} else {
				if next.ConfigPath != "" {
					if err := next.Save(); err != nil {
						writeErr(w, http.StatusInternalServerError, "写入配置文件失败: "+err.Error())
						return
					}
				}
				s.UpdateRuntime(next, snap.cloud, snap.syncer, snap.media)
			}

			updatedSnap := s.snapshot()
			writeJSON(w, http.StatusOK, s.buildLocalConfigView(r.Context(), updatedSnap))

		default:
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		}
	}
}

func validateEditableConfig(cfg *config.Config) error {
	if err := cfg.ValidateServer(); err != nil {
		return err
	}
	if cfg.CloudPartiallyFilled() {
		if err := cfg.ValidateCloud(); err != nil {
			return err
		}
	}
	if cfg.TelegramPartiallyFilled() {
		if err := cfg.ValidateTelegram(); err != nil {
			return err
		}
	}
	effectiveProxy, _ := tg.ResolveProxyURL(cfg.Proxy.URL)
	if effectiveProxy != "" {
		if _, err := tg.BuildDialer(effectiveProxy); err != nil {
			return fmt.Errorf("代理地址无效: %w", err)
		}
	}
	return nil
}

func (s *Server) handleTestCloud(mode HandlerMode) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.allowLocalAdmin(mode, r) {
			writeErr(w, http.StatusForbidden, "仅允许本机回环地址访问本地配置接口")
			return
		}
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		var req struct {
			BaseURL    string `json:"base_url"`
			AdminToken string `json:"admin_token"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16384)).Decode(&req); err != nil {
			writeErr(w, http.StatusBadRequest, "请求参数无效")
			return
		}
		snap := s.snapshot()
		baseURL := strings.TrimRight(strings.TrimSpace(req.BaseURL), "/")
		if baseURL == "" && snap.cfg != nil {
			baseURL = snap.cfg.Cloud.BaseURL
		}
		adminToken := strings.TrimSpace(req.AdminToken)
		if adminToken == "" && snap.cfg != nil {
			adminToken = snap.cfg.Cloud.AdminToken
		}
		if baseURL == "" || (!strings.HasPrefix(baseURL, "http://") && !strings.HasPrefix(baseURL, "https://")) {
			writeErr(w, http.StatusBadRequest, "请填写有效的云端 Worker 地址（以 http:// 或 https:// 开头）")
			return
		}
		if len(adminToken) < 8 {
			writeErr(w, http.StatusBadRequest, "请填写管理员密钥（至少 8 个字符）")
			return
		}

		ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
		defer cancel()

		var res *TestCloudResult
		var err error
		if s.ctrl != nil {
			res, err = s.ctrl.TestCloud(ctx, baseURL, adminToken)
		} else {
			res, err = defaultTestCloud(ctx, baseURL, adminToken)
		}
		if err != nil {
			writeCloudError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, res)
	}
}

func defaultTestCloud(ctx context.Context, baseURL, adminToken string) (*TestCloudResult, error) {
	cl := cloud.New(baseURL, adminToken)
	if err := cl.CheckSession(ctx); err != nil {
		return nil, err
	}
	siteCfg, err := cl.GetConfig(ctx, true)
	if err != nil {
		return &TestCloudResult{OK: true, Title: "云盘", MaxUploadMiB: 20}, nil
	}
	return &TestCloudResult{
		OK:           true,
		Title:        siteCfg.Title,
		Description:  siteCfg.Description,
		MaxUploadMiB: siteCfg.MaxUploadMiB,
	}, nil
}

func (s *Server) handleBindChannel(mode HandlerMode) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.allowLocalAdmin(mode, r) {
			writeErr(w, http.StatusForbidden, "仅允许本机回环地址访问本地配置接口")
			return
		}
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		if s.ctrl == nil {
			writeErr(w, http.StatusServiceUnavailable, "当前运行模式不支持在线绑定频道")
			return
		}
		var req struct {
			StorageChatID json.RawMessage `json:"storage_chat_id"`
		}
		_ = json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&req)

		snap := s.snapshot()
		chatID := snap.cfg.Telegram.StorageChatID
		if len(req.StorageChatID) > 0 {
			v, provided, err := parseFlexibleInt64(req.StorageChatID)
			if err != nil {
				writeErr(w, http.StatusBadRequest, "频道 ID 格式无效")
				return
			}
			if provided && v != 0 {
				chatID = v
			}
		}
		if chatID >= 0 {
			writeErr(w, http.StatusBadRequest, "请先填写有效的存储频道 ID（例如 -1001234567890）")
			return
		}

		ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
		defer cancel()
		res, err := s.ctrl.BindChannel(ctx, chatID)
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				writeErr(w, http.StatusGatewayTimeout, "等待频道消息超时（60s），请在存储频道中发送任意消息或上传小文件后重试")
				return
			}
			writeErr(w, http.StatusBadGateway, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":          true,
			"chat_id":     strconv.FormatInt(res.ChatID, 10),
			"title":       res.Title,
			"access_hash": strconv.FormatInt(res.AccessHash, 10),
		})
	}
}

func (s *Server) handleSync(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	snap := s.snapshot()
	if snap.syncer == nil {
		writeErr(w, http.StatusServiceUnavailable, "请先在本地客户端设置中配置云端地址与管理员密钥")
		return
	}
	var (
		res syncer.Result
		err error
	)
	if r.URL.Query().Get("full") == "1" {
		res, err = snap.syncer.FullResync(r.Context())
	} else {
		res, err = snap.syncer.SyncOnce(r.Context())
	}
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"pages":        res.Pages,
		"applied_rows": res.AppliedRows,
		"head_seq":     res.HeadSeq,
		"last_seq":     res.LastSeq,
		"elapsed_ms":   res.Elapsed.Milliseconds(),
	})
}

func (s *Server) handleEntries(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	q := r.URL.Query()
	var parentID *string
	if p := strings.TrimSpace(q.Get("parent")); p != "" {
		parentID = &p
	}
	offset, _ := strconv.Atoi(q.Get("offset"))
	limit := 50
	if rawLimit := strings.TrimSpace(q.Get("limit")); rawLimit != "" {
		if parsed, err := strconv.Atoi(rawLimit); err == nil && parsed > 0 {
			if parsed > 200 {
				parsed = 200
			}
			limit = parsed
		}
	}
	compact := q.Get("compact") == "1"
	focus := strings.TrimSpace(q.Get("focus"))
	recursive := q.Get("recursive") == "1"
	if q.Get("q") != "" && !q.Has("parent") && !q.Has("recursive") {
		recursive = true
	}

	res, err := s.store.QueryEntries(r.Context(), store.QueryOptions{
		ParentID:  parentID,
		Query:     q.Get("q"),
		Tag:       q.Get("tag"),
		Type:      q.Get("type"),
		Recursive: recursive,
		Sort:      q.Get("sort"),
		Offset:    offset,
		Limit:     limit,
		FocusID:   focus,
	})
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, "文件已移动或删除，请重新打开链接管理")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}

	out := map[string]any{
		"entries": res.Entries,
		"hasMore": res.HasMore,
	}
	if st, err := s.store.GetSyncState(r.Context()); err == nil {
		out["headSeq"] = st.LastSeq
	}
	if focus != "" {
		out["offset"] = res.Offset
	}
	if !compact {
		snap := s.snapshot()
		s.prefetchEntryDocsAsync(snap, res.Entries)
		s.enqueueMediaBackfill(snap, res.Entries)
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleDetectFFmpeg(mode HandlerMode) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.allowLocalAdmin(mode, r) {
			writeErr(w, http.StatusForbidden, "仅允许本机回环地址访问本地配置接口")
			return
		}
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		det := mediameta.ForceDetectAutoFFmpeg()
		writeJSON(w, http.StatusOK, map[string]any{
			"detected":  det,
			"available": det != "",
		})
	}
}

func (s *Server) handleClearCache(mode HandlerMode) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.allowLocalAdmin(mode, r) {
			writeErr(w, http.StatusForbidden, "仅允许本机回环地址访问本地配置接口")
			return
		}
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		snap := s.snapshot()
		if snap.thumbCache != nil {
			_ = snap.thumbCache.Clear()
		}
		if snap.mediaCache != nil {
			_ = snap.mediaCache.Clear()
		}
		if binder, ok := snap.media.(PersistentChunkCacheBinder); ok {
			binder.ClearChunkCache()
		}
		if snap.cfg != nil && snap.cfg.DataDir != "" && s.tempTracker != nil {
			s.tempTracker.CleanOrphans(filepath.Join(snap.cfg.DataDir, "tmp"))
		}
		clearOpenCache(snap.cfg)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "cache_files": 0, "cache_bytes": 0})
	}
}

func (s *Server) handleFolders(w http.ResponseWriter, r *http.Request) {
	snap := s.snapshot()
	switch r.Method {
	case http.MethodGet:
		folders, err := s.store.ListFolders(r.Context())
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		out := make([]map[string]any, 0, len(folders))
		for _, f := range folders {
			out = append(out, map[string]any{
				"id":                f.ID,
				"parent_id":         f.ParentID,
				"name":              f.Name,
				"share_code":        f.ShareCode,
				"share_expires_at":  f.ShareExpiresAt,
				"allow_upload":      f.AllowUpload,
				"image_host":        f.ImageHost,
				"referer_allowlist": f.RefererAllowlist,
				"tags":              f.Tags,
			})
		}
		writeJSON(w, http.StatusOK, map[string]any{"folders": out})

	case http.MethodPost:
		if snap.cloud == nil {
			writeErr(w, http.StatusServiceUnavailable, "请先在本地客户端设置中配置云端地址与管理员密钥")
			return
		}
		raw, err := io.ReadAll(io.LimitReader(r.Body, 16384))
		if err != nil {
			writeErr(w, http.StatusBadRequest, "读取请求体失败")
			return
		}
		rec := newBodyRecorder()
		status, err := snap.cloud.ProxyRequest(rec, r, bytes.NewReader(raw), int64(len(raw)))
		if err != nil {
			writeErr(w, http.StatusBadGateway, "创建目录失败: "+err.Error())
			return
		}
		if status >= 200 && status < 300 && snap.syncer != nil {
			_, _ = snap.syncer.SyncOnce(r.Context())
		}
		rec.writeTo(w)

	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleEntryByID(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/entries/")
	if rest == "" {
		writeErr(w, http.StatusNotFound, "invalid entry id")
		return
	}
	parts := strings.Split(rest, "/")
	id := parts[0]
	if len(parts) == 2 && (parts[1] == "download" || parts[1] == "preview") {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		isPreview := parts[1] == "preview" || r.URL.Query().Get("preview") == "1"
		s.serveEntryMedia(w, r, id, isPreview)
		return
	}
	if len(parts) > 1 {
		writeErr(w, http.StatusNotFound, "invalid entry route")
		return
	}

	snap := s.snapshot()
	if r.Method == http.MethodGet {
		entry, err := s.store.GetByID(r.Context(), id)
		if errors.Is(err, store.ErrNotFound) && snap.syncer != nil {
			if _, serr := snap.syncer.SyncOnce(r.Context()); serr == nil {
				entry, err = s.store.GetByID(r.Context(), id)
			}
		}
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, "文件不存在或已被删除")
			return
		}
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"entry": entry})
		return
	}

	if snap.cloud == nil {
		writeErr(w, http.StatusServiceUnavailable, "请先在本地客户端设置中配置云端地址与管理员密钥")
		return
	}

	switch r.Method {
	case http.MethodDelete:
		var batches map[int64][]int
		if snap.media != nil {
			batches, _ = s.store.CollectUnsharedTelegramRefs(r.Context(), id, snap.cfg.Telegram.StorageChatID)
		}
		rec := newBodyRecorder()
		status, err := snap.cloud.ProxyRequest(rec, r, nil, 0)
		if err != nil {
			writeErr(w, http.StatusBadGateway, "删除失败: "+err.Error())
			return
		}
		if status >= 200 && status < 300 {
			s.deleteTelegramBatches(r.Context(), snap.media, batches)
			if snap.syncer != nil {
				_, _ = snap.syncer.SyncOnce(r.Context())
			}
		}
		rec.writeTo(w)

	case http.MethodPatch:
		raw, err := io.ReadAll(io.LimitReader(r.Body, 16384))
		if err != nil {
			writeErr(w, http.StatusBadRequest, "读取请求体失败")
			return
		}
		rec := newBodyRecorder()
		status, err := snap.cloud.ProxyRequest(rec, r, bytes.NewReader(raw), int64(len(raw)))
		if err != nil {
			writeErr(w, http.StatusBadGateway, "更新失败: "+err.Error())
			return
		}
		if status >= 200 && status < 300 && snap.syncer != nil {
			_, _ = snap.syncer.SyncOnce(r.Context())
		}
		rec.writeTo(w)

	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleCloudProxy(w http.ResponseWriter, r *http.Request) {
	snap := s.snapshot()
	if snap.cloud == nil {
		writeErr(w, http.StatusServiceUnavailable, "请先在本地客户端设置中配置云端地址与管理员密钥")
		return
	}
	var body io.Reader
	var cl int64 = -1
	if r.Body != nil && r.Method != http.MethodGet && r.Method != http.MethodHead {
		raw, err := io.ReadAll(io.LimitReader(r.Body, 64*1024))
		if err != nil {
			writeErr(w, http.StatusBadRequest, "读取请求体失败")
			return
		}
		body = bytes.NewReader(raw)
		cl = int64(len(raw))
	}
	if _, err := snap.cloud.ProxyRequest(w, r, body, cl); err != nil {
		writeErr(w, http.StatusBadGateway, "云端接口请求失败: "+err.Error())
	}
}

func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	snap := s.snapshot()
	if snap.cloud == nil {
		writeErr(w, http.StatusServiceUnavailable, "请先在本地客户端设置中配置云端地址与管理员密钥")
		return
	}

	q := r.URL.Query()
	rawParent := strings.TrimSpace(q.Get("parent"))
	var parentID *string
	if rawParent != "" {
		parentID = &rawParent
	}
	name := strings.TrimSpace(q.Get("name"))
	overwrite := q.Get("overwrite") == "1"
	autoRename := q.Get("auto_rename") != "0"
	forceMTProto := q.Get("mode") == "mtproto"
	rawTags := strings.TrimSpace(q.Get("tags"))
	txID := strings.TrimSpace(q.Get("tx_id"))
	if txID == "" || len(txID) > 128 {
		txID = fmt.Sprintf("tx-%d", time.Now().UnixNano())
	}

	maxBytes := int64(maxLocalUploadMiB) * miBBytes
	if r.ContentLength > maxBytes {
		writeErr(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("单文件不能超过 %d MiB", maxLocalUploadMiB))
		return
	}

	var fileReader io.Reader = r.Body
	reqContentType := r.Header.Get("Content-Type")
	if strings.HasPrefix(strings.ToLower(reqContentType), "multipart/form-data") {
		mr, err := r.MultipartReader()
		if err != nil {
			writeErr(w, http.StatusBadRequest, "无法解析表单数据: "+err.Error())
			return
		}
		var found bool
		for {
			part, err := mr.NextPart()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				writeErr(w, http.StatusBadRequest, "读取上传表单失败: "+err.Error())
				return
			}
			if part.FileName() != "" {
				if name == "" {
					name = filepath.Base(part.FileName())
				}
				if pt := part.Header.Get("Content-Type"); pt != "" {
					reqContentType = pt
				}
				fileReader = part
				found = true
				break
			}
		}
		if !found {
			writeErr(w, http.StatusBadRequest, "表单中未包含文件字段")
			return
		}
	}
	if name == "" {
		writeErr(w, http.StatusBadRequest, "请通过 name 参数或文件字段指定文件名")
		return
	}

	expectedSize := r.ContentLength
	if expectedSize < 0 {
		expectedSize = 0
	}
	s.setTransfer(&TransferState{
		ID:     txID,
		Name:   name,
		Size:   expectedSize,
		Status: "receiving",
	})
	markTransferErr := func(msg string) {
		s.updateTransfer(txID, func(t *TransferState) {
			t.Status = "error"
			t.Error = msg
		})
	}

	tempDir := filepath.Join(snap.cfg.DataDir, "tmp")
	tUploadStart := time.Now()
	var heapStartMiB float64
	if diag.Enabled() {
		heapStartMiB = diag.CurrentHeapAllocMiB()
	}
	tRecvStart := tUploadStart
	upBuf, err := readUploadWithMemorySpill(fileReader, tempDir, s.tempTracker, uploadMemoryThreshold, maxBytes)
	if errors.Is(err, errUploadTooLarge) {
		msg := fmt.Sprintf("单文件不能超过 %d MiB", maxLocalUploadMiB)
		markTransferErr(msg)
		writeErr(w, http.StatusRequestEntityTooLarge, msg)
		return
	}
	if err != nil {
		markTransferErr("接收文件数据失败: " + err.Error())
		writeErr(w, http.StatusBadRequest, "接收文件数据失败: "+err.Error())
		return
	}
	defer upBuf.Close()
	recvDurMs := roundDiagMs(time.Since(tRecvStart))
	recvSpoolMode := upBuf.SpoolMode()

	size := upBuf.Size()
	payloadReader, err := upBuf.RewindReader()
	if err != nil {
		markTransferErr(err.Error())
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	tMetaStart := time.Now()
	metaInfo := extractAndMergeUploadMediaMeta(payloadReader, size, name, r.Header)
	var spriteCachePayload []byte
	if size > 0 && mediameta.IsVideoFileName(name) && mediameta.DetectFFmpeg() != "" {
		if localVidPath, lerr := upBuf.EnsureLocalFile(tempDir, s.tempTracker); lerr == nil && localVidPath != "" {
			if metaInfo == nil {
				metaInfo = &mediameta.Info{}
			}
			if metaInfo.Duration <= 0 || metaInfo.Width <= 0 {
				dur, pw, ph := mediameta.ProbeVideoBasicFFmpeg(r.Context(), localVidPath)
				if metaInfo.Duration <= 0 && dur > 0 {
					metaInfo.Duration = dur
				}
				if metaInfo.Width <= 0 && pw > 0 && ph > 0 {
					metaInfo.Width = pw
					metaInfo.Height = ph
				}
			}
			if len(metaInfo.CoverJPEG) == 0 {
				if jpg, th, ok := mediameta.ExtractVideoCoverFFmpeg(r.Context(), localVidPath, metaInfo.Duration); ok {
					metaInfo.CoverJPEG = jpg
					metaInfo.ThumbHash = th
					metaInfo.HasThumb = true
				}
			}
			metaInfo.Sanitize()
			if snap.mediaCache != nil && (metaInfo.Duration <= 0 || metaInfo.Duration >= 1.5) {
				if sheet, serr := mediameta.GenerateSpriteSheetFFmpeg(r.Context(), localVidPath, metaInfo.Duration); serr == nil && sheet != nil {
					if metaInfo.Duration <= 0 && sheet.Duration > 0 {
						metaInfo.Duration = sheet.Duration
						metaInfo.Sanitize()
					}
					spriteCachePayload, _ = mediameta.EncodeSpriteCacheEntry(sheet)
				}
			}
			if metaInfo.IsEmpty() {
				metaInfo = nil
			}
		}
	}
	metaDurMs := roundDiagMs(time.Since(tMetaStart))
	diagPhases := []diag.PhaseSpan{
		{Name: "receive", DurMs: recvDurMs, Meta: recvSpoolMode},
	}
	if metaDurMs >= 0.5 {
		diagPhases = append(diagPhases, diag.PhaseSpan{Name: "mediameta", DurMs: metaDurMs})
	}
	payloadReader, err = upBuf.RewindReader()
	if err != nil {
		markTransferErr(err.Error())
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.updateTransfer(txID, func(t *TransferState) {
		t.Size = size
		t.Uploaded = 0
		t.Status = "uploading"
	})

	cacheUploadedArtifacts := func(entryID string, syncSeq int64) {
		if entryID == "" {
			return
		}
		if snap.thumbCache != nil && metaInfo != nil && len(metaInfo.CoverJPEG) > 0 {
			snap.thumbCache.Put(fmt.Sprintf("%s-%d", entryID, syncSeq), metaInfo.CoverJPEG)
		}
		if snap.mediaCache != nil && len(spriteCachePayload) > 0 {
			snap.mediaCache.Put(fmt.Sprintf("sprite_%s_%d", entryID, syncSeq), spriteCachePayload)
		}
	}

	siteCfg, err := snap.cloud.GetConfig(r.Context(), false)
	cloudLimitMiB := 20
	if err == nil && siteCfg != nil && siteCfg.MaxUploadMiB > 0 {
		cloudLimitMiB = siteCfg.MaxUploadMiB
	}
	inImageHost, _ := s.store.IsInImageHost(r.Context(), parentID)

	if inImageHost {
		if !isHostableMediaFileName(name) {
			msg := "图床目录仅支持上传图片、音视频或配套字幕歌词文件"
			markTransferErr(msg)
			writeErr(w, http.StatusBadRequest, msg)
			return
		}
		if size > int64(cloudLimitMiB)*miBBytes {
			msg := fmt.Sprintf("图床目录单文件不能超过 %d MiB", cloudLimitMiB)
			markTransferErr(msg)
			writeErr(w, http.StatusRequestEntityTooLarge, msg)
			return
		}
		injectMediaHeadersForCloudProxy(r.Header, metaInfo)
		s.proxySmallUploadToCloud(w, r, snap, payloadReader, size, reqContentType, txID, parentID, name, overwrite, tUploadStart, diagPhases, cacheUploadedArtifacts)
		return
	}

	if !forceMTProto && size > 0 && size <= int64(cloudLimitMiB)*miBBytes {
		injectMediaHeadersForCloudProxy(r.Header, metaInfo)
		if s.proxySmallUploadToCloud(w, r, snap, payloadReader, size, reqContentType, txID, parentID, name, overwrite, tUploadStart, diagPhases, cacheUploadedArtifacts) {
			return
		}
		return
	}

	if size > int64(maxLocalUploadMiB)*miBBytes {
		msg := fmt.Sprintf("单文件不能超过 %d MiB", maxLocalUploadMiB)
		markTransferErr(msg)
		writeErr(w, http.StatusRequestEntityTooLarge, msg)
		return
	}
	if snap.media == nil {
		msg := "未启用 Telegram MTProto 引擎，请在「客户端设置 → Telegram 通道」中完善配置"
		markTransferErr(msg)
		writeErr(w, http.StatusServiceUnavailable, msg)
		return
	}

	mimeType := mime.TypeByExtension(filepath.Ext(name))
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}

	onProg := func(uploaded, total int64) {
		s.updateTransfer(txID, func(t *TransferState) {
			if uploaded > t.Uploaded {
				t.Uploaded = uploaded
			}
			if total > 0 {
				t.Size = total
			}
			if t.Size > 0 && t.Uploaded >= t.Size {
				t.Status = "registering"
			}
		})
	}
	tMTStart := time.Now()
	var upRes *tg.UploadResult
	if richUp, ok := snap.media.(tg.RichMediaUploader); ok && metaInfo != nil && len(metaInfo.CoverJPEG) > 0 {
		upRes, err = richUp.UploadStreamWithOptions(r.Context(), snap.cfg.Telegram.StorageChatID, name, mimeType, payloadReader, size, tg.UploadOptions{
			ThumbJPEG: metaInfo.CoverJPEG,
		}, onProg)
	} else {
		upRes, err = snap.media.UploadStream(r.Context(), snap.cfg.Telegram.StorageChatID, name, mimeType, payloadReader, size, onProg)
	}
	mtDurMs := roundDiagMs(time.Since(tMTStart))
	if err != nil {
		markTransferErr(err.Error())
		if diag.Enabled() {
			phases := append(append([]diag.PhaseSpan(nil), diagPhases...), diag.PhaseSpan{Name: "mtproto_upload", DurMs: mtDurMs})
			diag.RecordEvent(diag.Event{
				Kind:   "upload",
				Level:  "error",
				Name:   name,
				Size:   size,
				Status: http.StatusBadGateway,
				DurMs:  roundDiagMs(time.Since(tUploadStart)),
				Source: "mtproto",
				Detail: err.Error(),
				Phases: phases,
			})
		}
		writeErr(w, http.StatusBadGateway, "MTProto 上传失败: "+err.Error())
		return
	}

	s.updateTransfer(txID, func(t *TransferState) {
		t.Uploaded = size
		t.Status = "registering"
	})

	tRegStart := time.Now()
	var tags []string
	for _, t := range strings.Split(rawTags, ",") {
		if trimmed := strings.TrimSpace(t); trimmed != "" {
			tags = append(tags, trimmed)
		}
	}
	metaMap := map[string]any{"sha256": upRes.SHA256}
	if metaInfo != nil && !metaInfo.IsEmpty() {
		metaMap["media"] = metaInfo
	}
	metaBytes, _ := json.Marshal(metaMap)
	req := cloud.RegisterRequest{
		Parent:      parentID,
		Name:        name,
		Mime:        upRes.Mime,
		Size:        upRes.Size,
		StorageMode: "mtproto",
		Tags:        tags,
		StorageMeta: metaBytes,
		Overwrite:   overwrite,
		AutoRename:  autoRename && !overwrite,
	}
	if upRes.Size > 0 {
		req.TelegramChatID = strconv.FormatInt(upRes.ChatID, 10)
		req.TelegramMessageID = strconv.Itoa(upRes.MessageID)
	}
	regResp, err := snap.cloud.RegisterEntry(r.Context(), req)
	if err != nil {
		if upRes.MessageID > 0 {
			_ = snap.media.DeleteMessages(context.Background(), upRes.ChatID, []int{upRes.MessageID})
		}
		s.updateTransfer(txID, func(t *TransferState) {
			t.Status = "error"
			t.Error = err.Error()
		})
		if diag.Enabled() {
			regDurMs := roundDiagMs(time.Since(tRegStart))
			phases := append(append([]diag.PhaseSpan(nil), diagPhases...),
				diag.PhaseSpan{Name: "mtproto_upload", DurMs: mtDurMs},
				diag.PhaseSpan{Name: "cloud_register", DurMs: regDurMs},
			)
			diag.RecordEvent(diag.Event{
				Kind:   "upload",
				Level:  "error",
				Name:   name,
				Size:   size,
				DurMs:  roundDiagMs(time.Since(tUploadStart)),
				Source: "mtproto",
				Detail: err.Error(),
				Phases: phases,
			})
		}
		writeCloudError(w, err)
		return
	}

	if regResp != nil {
		cacheUploadedArtifacts(regResp.ID, regResp.SyncSeq)
	}
	if snap.syncer != nil {
		_, _ = snap.syncer.SyncOnce(r.Context())
	}
	if len(regResp.Replaced) > 0 && snap.media != nil {
		candidates, excludedIDs := cloud.ReplacedTelegramRefs(regResp.Replaced, snap.cfg.Telegram.StorageChatID)
		if batches, ferr := s.store.FilterUnsharedTelegramRefs(r.Context(), candidates, excludedIDs, snap.cfg.Telegram.StorageChatID); ferr == nil {
			s.deleteTelegramBatches(r.Context(), snap.media, batches)
		}
	}
	regDurMs := roundDiagMs(time.Since(tRegStart))
	s.updateTransfer(txID, func(t *TransferState) {
		t.Status = "done"
	})
	if diag.Enabled() {
		phases := append(append([]diag.PhaseSpan(nil), diagPhases...),
			diag.PhaseSpan{Name: "mtproto_upload", DurMs: mtDurMs},
			diag.PhaseSpan{Name: "cloud_register", DurMs: regDurMs},
		)
		if st := formatServerTimingPhases(phases); st != "" {
			w.Header().Set("Server-Timing", st)
		}
		var entryID string
		if regResp != nil {
			entryID = regResp.ID
		}
		heapEndMiB := diag.CurrentHeapAllocMiB()
		diag.RecordEvent(diag.Event{
			Kind:    "upload",
			Level:   "info",
			Origin:  "upload",
			EntryID: entryID,
			Name:    name,
			Size:    size,
			Status:  http.StatusCreated,
			DurMs:   roundDiagMs(time.Since(tUploadStart)),
			Source:  "mtproto",
			Detail:  fmt.Sprintf("spool=%s · heap %.1f->%.1f MiB", upBuf.SpoolMode(), heapStartMiB, heapEndMiB),
			Phases:  phases,
		})
	}
	writeJSON(w, http.StatusCreated, regResp)
}

func (s *Server) deleteTelegramBatches(ctx context.Context, media dav.MediaBackend, batches map[int64][]int) {
	if media == nil || len(batches) == 0 {
		return
	}
	for cid, mids := range batches {
		if cid != 0 && len(mids) > 0 {
			_ = media.DeleteMessages(ctx, cid, mids)
		}
	}
}

type progressReader struct {
	r        io.Reader
	total    int64
	uploaded int64
	onRead   func(uploaded, total int64)
}

func (p *progressReader) Read(b []byte) (int, error) {
	n, err := p.r.Read(b)
	if n > 0 {
		p.uploaded += int64(n)
		if p.onRead != nil {
			p.onRead(p.uploaded, p.total)
		}
	}
	return n, err
}

var errUploadTooLarge = errors.New("upload exceeds maximum allowed size")

type uploadSpillBuffer struct {
	mem        []byte
	trackedMem int64
	tmp        *os.File
	tmpPath    string
	tracker    *cache.TempTracker
	size       int64
}

func (b *uploadSpillBuffer) SpoolMode() string {
	if b != nil && b.tmp != nil {
		return "disk_spool"
	}
	return "mem_buf"
}

func (b *uploadSpillBuffer) releaseTrackedMem() {
	if b != nil && b.trackedMem > 0 {
		diag.Global().UploadMemBytes.Add(-b.trackedMem)
		b.trackedMem = 0
	}
}

func readUploadWithMemorySpill(r io.Reader, tempDir string, tracker *cache.TempTracker, memThreshold int64, maxBytes int64) (*uploadSpillBuffer, error) {
	if memThreshold <= 0 {
		memThreshold = 4 * miBBytes
	}
	if memThreshold > maxBytes {
		memThreshold = maxBytes
	}

	// Read up to memThreshold+1 bytes in memory first so <=4 MiB uploads incur 0 disk writes.
	var memBuf bytes.Buffer
	n, err := io.Copy(&memBuf, io.LimitReader(r, memThreshold+1))
	if err != nil {
		return nil, err
	}
	if n > maxBytes {
		return nil, errUploadTooLarge
	}
	if n <= memThreshold {
		if n > 0 {
			diag.Global().UploadMemBytes.Add(n)
		}
		return &uploadSpillBuffer{
			mem:        memBuf.Bytes(),
			trackedMem: n,
			size:       n,
		}, nil
	}

	// Spill >memThreshold payloads once to <data_dir>/tmp/webui-up-*.tmp.
	if err := os.MkdirAll(tempDir, 0o755); err != nil {
		return nil, err
	}
	tmp, err := os.CreateTemp(tempDir, "webui-up-*.tmp")
	if err != nil {
		return nil, err
	}
	tmpPath := tmp.Name()
	if tracker != nil {
		tracker.Register(tmpPath)
	}
	cleanup := func() {
		_ = tmp.Close()
		if tracker != nil {
			tracker.Unregister(tmpPath)
		}
		_ = os.Remove(tmpPath)
	}

	if _, err := tmp.Write(memBuf.Bytes()); err != nil {
		cleanup()
		return nil, err
	}
	memBuf.Reset()

	remLimit := (maxBytes + 1) - n
	more, err := io.Copy(tmp, io.LimitReader(r, remLimit))
	if err != nil {
		cleanup()
		return nil, err
	}
	total := n + more
	if total > maxBytes {
		cleanup()
		return nil, errUploadTooLarge
	}
	return &uploadSpillBuffer{
		tmp:     tmp,
		tmpPath: tmpPath,
		tracker: tracker,
		size:    total,
	}, nil
}

func (b *uploadSpillBuffer) Size() int64 {
	return b.size
}

func (b *uploadSpillBuffer) RewindReader() (io.ReadSeeker, error) {
	if b.tmp != nil {
		if _, err := b.tmp.Seek(0, io.SeekStart); err != nil {
			return nil, err
		}
		return b.tmp, nil
	}
	return bytes.NewReader(b.mem), nil
}

func (b *uploadSpillBuffer) EnsureLocalFile(tempDir string, tracker *cache.TempTracker) (string, error) {
	if b.tmp != nil && b.tmpPath != "" {
		_ = b.tmp.Sync()
		return b.tmpPath, nil
	}
	if err := os.MkdirAll(tempDir, 0o755); err != nil {
		return "", err
	}
	tmp, err := os.CreateTemp(tempDir, "webui-up-*.tmp")
	if err != nil {
		return "", err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(b.mem); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return "", err
	}
	_ = tmp.Sync()
	if tracker != nil {
		tracker.Register(tmpPath)
	}
	b.tmp = tmp
	b.tmpPath = tmpPath
	b.tracker = tracker
	b.mem = nil
	b.releaseTrackedMem()
	return tmpPath, nil
}

func (b *uploadSpillBuffer) Close() error {
	b.mem = nil
	b.releaseTrackedMem()
	if b.tmp != nil {
		_ = b.tmp.Close()
		b.tmp = nil
	}
	if b.tmpPath != "" {
		if b.tracker != nil {
			b.tracker.Unregister(b.tmpPath)
		}
		_ = os.Remove(b.tmpPath)
		b.tmpPath = ""
	}
	return nil
}

func (s *Server) proxySmallUploadToCloud(w http.ResponseWriter, r *http.Request, snap runtimeSnapshot, payload io.Reader, size int64, contentType string, txID string, parentID *string, name string, overwrite bool, tUploadStart time.Time, basePhases []diag.PhaseSpan, onCreated func(id string, syncSeq int64)) bool {
	var (
		overwriteCandidates []store.TelegramRef
		overwriteIDs        []string
	)
	if overwrite && snap.media != nil && snap.cfg != nil {
		overwriteCandidates, overwriteIDs, _ = s.store.CollectChildFileTelegramRefs(r.Context(), parentID, name, snap.cfg.Telegram.StorageChatID)
	}
	clone := r.Clone(r.Context())
	if clone.URL != nil {
		q := clone.URL.Query()
		if q.Has("tx_id") {
			q.Del("tx_id")
			u := *clone.URL
			u.RawQuery = q.Encode()
			clone.URL = &u
		}
	}
	if contentType != "" && !strings.HasPrefix(strings.ToLower(contentType), "multipart/form-data") {
		clone.Header.Set("Content-Type", contentType)
	} else {
		clone.Header.Set("Content-Type", "application/octet-stream")
	}
	var body io.Reader = payload
	if size > 0 {
		var prevUploaded int64
		body = &progressReader{
			r:     payload,
			total: size,
			onRead: func(uploaded, total int64) {
				if delta := uploaded - prevUploaded; delta > 0 {
					prevUploaded = uploaded
					diag.AddUploadBytes(delta)
				}
				if txID != "" {
					s.updateTransfer(txID, func(t *TransferState) {
						t.Uploaded = uploaded
						t.Size = total
						if total > 0 && uploaded >= total {
							t.Status = "registering"
						}
					})
				}
			},
		}
	}
	tProxyStart := time.Now()
	rec := newBodyRecorder()
	status, err := snap.cloud.ProxyRequest(rec, clone, body, size)
	proxyDurMs := roundDiagMs(time.Since(tProxyStart))
	if err != nil {
		if txID != "" {
			s.updateTransfer(txID, func(t *TransferState) {
				t.Status = "error"
				t.Error = err.Error()
			})
		}
		if diag.Enabled() {
			phases := append(append([]diag.PhaseSpan(nil), basePhases...), diag.PhaseSpan{Name: "cloud_proxy", DurMs: proxyDurMs})
			diag.RecordEvent(diag.Event{
				Kind:   "upload",
				Level:  "error",
				Name:   name,
				Size:   size,
				Status: http.StatusBadGateway,
				DurMs:  roundDiagMs(time.Since(tUploadStart)),
				Source: "cloud",
				Detail: err.Error(),
				Phases: phases,
			})
		}
		writeErr(w, http.StatusBadGateway, "上传到云端失败: "+err.Error())
		return true
	}
	var createdID string
	var syncDurMs float64
	if status >= 200 && status < 300 {
		if txID != "" {
			s.updateTransfer(txID, func(t *TransferState) {
				t.Uploaded = size
				t.Status = "registering"
			})
		}
		tSyncStart := time.Now()
		if snap.syncer != nil {
			_, _ = snap.syncer.SyncOnce(r.Context())
		}
		syncDurMs = roundDiagMs(time.Since(tSyncStart))
		var created struct {
			ID string `json:"id"`
		}
		if json.Unmarshal(rec.body.Bytes(), &created) == nil && created.ID != "" {
			createdID = created.ID
			if onCreated != nil && s.store != nil {
				if synced, gerr := s.store.GetByID(r.Context(), created.ID); gerr == nil && synced != nil {
					onCreated(synced.ID, synced.SyncSeq)
				}
			}
		}
		if len(overwriteCandidates) > 0 && snap.media != nil && snap.cfg != nil {
			if batches, ferr := s.store.FilterUnsharedTelegramRefs(r.Context(), overwriteCandidates, overwriteIDs, snap.cfg.Telegram.StorageChatID); ferr == nil {
				s.deleteTelegramBatches(r.Context(), snap.media, batches)
			}
		}
		if txID != "" {
			s.updateTransfer(txID, func(t *TransferState) {
				t.Uploaded = size
				t.Status = "done"
			})
		}
	} else if txID != "" {
		s.updateTransfer(txID, func(t *TransferState) {
			t.Status = "error"
			t.Error = fmt.Sprintf("HTTP %d", status)
		})
	}
	if diag.Enabled() {
		phases := append(append([]diag.PhaseSpan(nil), basePhases...), diag.PhaseSpan{Name: "cloud_proxy", DurMs: proxyDurMs})
		if syncDurMs >= 0.5 {
			phases = append(phases, diag.PhaseSpan{Name: "local_sync", DurMs: syncDurMs})
		}
		if st := formatServerTimingPhases(phases); st != "" {
			rec.Header().Set("Server-Timing", st)
		}
		lvl := "info"
		det := ""
		if status >= 400 {
			lvl = "error"
			det = fmt.Sprintf("HTTP %d", status)
		}
		diag.RecordEvent(diag.Event{
			Kind:    "upload",
			Level:   lvl,
			EntryID: createdID,
			Name:    name,
			Size:    size,
			Status:  status,
			DurMs:   roundDiagMs(time.Since(tUploadStart)),
			Source:  "cloud",
			Detail:  det,
			Phases:  phases,
		})
	}
	rec.writeTo(w)
	return true
}

func (s *Server) handleTransfers(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	if id := strings.TrimSpace(r.URL.Query().Get("id")); id != "" {
		s.txMu.RLock()
		tx, ok := s.transfers[id]
		var copyTx TransferState
		if ok && tx != nil {
			copyTx = *tx
		}
		s.txMu.RUnlock()
		if !ok {
			writeJSON(w, http.StatusOK, map[string]any{"transfer": nil})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"transfer": copyTx})
		return
	}
	s.txMu.RLock()
	out := make([]TransferState, 0, len(s.transfers))
	for _, t := range s.transfers {
		out = append(out, *t)
	}
	s.txMu.RUnlock()
	writeJSON(w, http.StatusOK, map[string]any{"transfers": out})
}

func (s *Server) handleStream(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	id := strings.TrimPrefix(r.URL.Path, "/stream/")
	if idx := strings.Index(id, "/"); idx >= 0 {
		id = id[:idx]
	}
	if id == "" {
		writeErr(w, http.StatusNotFound, "missing entry id")
		return
	}
	s.serveEntryMedia(w, r, id, r.URL.Query().Get("download") != "1")
}

type ThumbnailFetcher interface {
	FetchThumbnail(ctx context.Context, chatID int64, messageID int) ([]byte, string, error)
}

type DocumentPrefetcher interface {
	PrefetchDocuments(ctx context.Context, chatID int64, messageIDs []int)
}

type PersistentChunkCacheBinder interface {
	SetPersistentChunkStore(store tg.PersistentChunkStore)
	ClearChunkCache()
}

func (s *Server) prefetchEntryDocsAsync(snap runtimeSnapshot, entries []store.Entry) {
	if snap.media == nil || snap.cfg == nil || len(entries) == 0 {
		return
	}
	pf, ok := snap.media.(DocumentPrefetcher)
	if !ok {
		return
	}
	byChat := make(map[int64][]int)
	for i := range entries {
		e := &entries[i]
		if e.Kind != "file" || e.TelegramMessageID == nil || *e.TelegramMessageID == "" {
			continue
		}
		cid, mid := resolveEntryChatMsg(snap.cfg, e)
		if cid < 0 && mid > 0 {
			byChat[cid] = append(byChat[cid], mid)
		}
	}
	if len(byChat) == 0 {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		for cid, mids := range byChat {
			pf.PrefetchDocuments(ctx, cid, mids)
		}
	}()
}

func resolveEntryChatMsg(cfg *config.Config, entry *store.Entry) (int64, int) {
	chatID := int64(0)
	if cfg != nil {
		chatID = cfg.Telegram.StorageChatID
	}
	if entry.TelegramChatID != nil && *entry.TelegramChatID != "" {
		if parsed, err := strconv.ParseInt(*entry.TelegramChatID, 10, 64); err == nil {
			chatID = parsed
		}
	}
	msgID := 0
	if entry.TelegramMessageID != nil && *entry.TelegramMessageID != "" {
		msgID, _ = strconv.Atoi(*entry.TelegramMessageID)
	}
	return chatID, msgID
}

func etagMatches(ifNoneMatch, etag string) bool {
	if ifNoneMatch == "" || etag == "" {
		return false
	}
	if strings.TrimSpace(ifNoneMatch) == "*" {
		return true
	}
	normTarget := strings.TrimPrefix(strings.TrimSpace(etag), "W/")
	for _, part := range strings.Split(ifNoneMatch, ",") {
		cand := strings.TrimPrefix(strings.TrimSpace(part), "W/")
		if cand == normTarget {
			return true
		}
	}
	return false
}

func writeThumbBytes(w http.ResponseWriter, r *http.Request, etag, ct string, data []byte) {
	if ct == "" {
		ct = http.DetectContentType(data)
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "private, max-age=86400")
	w.Header().Set("ETag", etag)
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
}

func (s *Server) doThumbSingleflight(ctx context.Context, key string, fn func(context.Context) thumbFlightResult) (thumbFlightResult, bool, bool) {
	s.thumbMu.Lock()
	if s.thumbFlights == nil {
		s.thumbFlights = make(map[string]*thumbFlightCall)
	}
	if call, ok := s.thumbFlights[key]; ok {
		s.thumbMu.Unlock()
		select {
		case <-call.done:
			return call.res, true, true
		case <-ctx.Done():
			return thumbFlightResult{}, false, true
		}
	}
	call := &thumbFlightCall{done: make(chan struct{})}
	s.thumbFlights[key] = call
	s.thumbMu.Unlock()

	go func() {
		workCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		call.res = fn(workCtx)
		s.thumbMu.Lock()
		delete(s.thumbFlights, key)
		s.thumbMu.Unlock()
		close(call.done)
	}()

	select {
	case <-call.done:
		return call.res, true, false
	case <-ctx.Done():
		return thumbFlightResult{}, false, false
	}
}

func (s *Server) generateThumbBounded(ctx context.Context, raw []byte, maxDim int) ([]byte, float64, float64, bool) {
	var semWaitMs float64
	if s.thumbSem != nil {
		tWait := time.Now()
		select {
		case s.thumbSem <- struct{}{}:
			semWaitMs = roundDiagMs(time.Since(tWait))
			defer func() { <-s.thumbSem }()
		case <-ctx.Done():
			return nil, roundDiagMs(time.Since(tWait)), 0, false
		}
	}
	tScale := time.Now()
	out, ok := cache.GenerateThumbJPEG(raw, maxDim)
	return out, semWaitMs, roundDiagMs(time.Since(tScale)), ok
}

func (s *Server) serveEntryThumb(w http.ResponseWriter, r *http.Request, snap runtimeSnapshot, entry *store.Entry) bool {
	tThumbStart := time.Now()
	etag := fmt.Sprintf(`"thumb-%s-%d"`, entry.ID, entry.SyncSeq)
	if etagMatches(r.Header.Get("If-None-Match"), etag) {
		w.Header().Set("ETag", etag)
		w.Header().Set("Cache-Control", "private, max-age=86400")
		w.WriteHeader(http.StatusNotModified)
		return true
	}

	cacheKey := fmt.Sprintf("%s-%d", entry.ID, entry.SyncSeq)
	if snap.thumbCache != nil {
		if data, ok := snap.thumbCache.Get(cacheKey); ok {
			if diag.Enabled() {
				diag.RecordThumbCacheHit()
				w.Header().Set("Server-Timing", fmt.Sprintf(`thumb_cache;dur=%.1f;desc="disk_hit"`, roundDiagMs(time.Since(tThumbStart))))
			}
			writeThumbBytes(w, r, etag, "", data)
			return true
		}
	}

	res, completed, shared := s.doThumbSingleflight(r.Context(), cacheKey, func(baseSfCtx context.Context) thumbFlightResult {
		sfCtx := diag.WithOrigin(baseSfCtx, "thumb")
		if snap.thumbCache != nil {
			if data, ok := snap.thumbCache.Get(cacheKey); ok {
				return thumbFlightResult{data: data, ok: true, branch: "disk_hit"}
			}
		}

		chatID, msgID := resolveEntryChatMsg(snap.cfg, entry)
		if diag.Enabled() && msgID > 0 {
			diag.BindMessageEntry(fmt.Sprintf("%d:%d", chatID, msgID), entry.ID, entry.Name)
		}

		// 1. Fastest path: Telegram's native small JPEG thumbnail (~10-30 KiB, 1 RPC).
		if snap.media != nil && msgID > 0 {
			if tf, ok := snap.media.(ThumbnailFetcher); ok {
				tNative := time.Now()
				if data, ct, err := tf.FetchThumbnail(sfCtx, chatID, msgID); err == nil && len(data) > 0 {
					nativeMs := roundDiagMs(time.Since(tNative))
					if snap.thumbCache != nil {
						snap.thumbCache.Put(cacheKey, data)
					}
					return thumbFlightResult{
						data:   data,
						ct:     ct,
						ok:     true,
						branch: "tg_native",
						phases: []diag.PhaseSpan{{Name: "tg_thumb", DurMs: nativeMs}},
					}
				}
			}
		}

		// 1.5. Embedded album art for historical audio/music files without Telegram native thumbs:
		// read only the tag header chunks via StreamReader without downloading the full audio file.
		effMime := entry.MimeType()
		if effMime == "application/octet-stream" {
			if byExt := mime.TypeByExtension(filepath.Ext(entry.Name)); byExt != "" {
				effMime = byExt
			}
		}
		if snap.media != nil && msgID > 0 && (strings.HasPrefix(effMime, "audio/") || isInspectableMediaExt(entry.Name)) {
			tTag := time.Now()
			if stream, streamSize, err := snap.media.OpenStream(sfCtx, chatID, msgID, entry.FileSize()); err == nil {
				stream.SetPrefetchAhead(0)
				info := mediameta.Inspect(stream, streamSize, entry.Name)
				_ = stream.Close()
				if info != nil && !info.IsEmpty() {
					s.persistBackfilledMetaAsync(snap, entry, info)
					if len(info.CoverJPEG) > 0 {
						if snap.thumbCache != nil {
							snap.thumbCache.Put(cacheKey, info.CoverJPEG)
						}
						return thumbFlightResult{
							data:   info.CoverJPEG,
							ct:     "image/jpeg",
							ok:     true,
							branch: "audio_tag",
							phases: []diag.PhaseSpan{{Name: "audio_tag", DurMs: roundDiagMs(time.Since(tTag))}},
						}
					}
				}
			}
		}
		// 1.6. Fallback video frame extraction via optional system ffmpeg for historical videos
		// that lack a built-in Telegram PhotoSize thumbnail (e.g. legacy uploads).
		if (strings.HasPrefix(effMime, "video/") || mediameta.IsVideoFileName(entry.Name)) &&
			entry.FileSize() > 0 && mediameta.DetectFFmpeg() != "" {
			knownMeta := parseEntryMediaInfo(entry.StorageMeta)
			var knownDur float64
			if knownMeta != nil {
				knownDur = knownMeta.Duration
			}
			tFF := time.Now()
			var extractedJPG []byte
			var extractedHash string
			s.withEphemeralLoopbackStream(sfCtx, entry, func(streamURL string) {
				if jpg, th, ok := mediameta.ExtractVideoCoverFFmpeg(sfCtx, streamURL, knownDur); ok {
					extractedJPG = jpg
					extractedHash = th
				}
			})
			if len(extractedJPG) > 0 {
				ffMs := roundDiagMs(time.Since(tFF))
				if snap.thumbCache != nil {
					snap.thumbCache.Put(cacheKey, extractedJPG)
				}
				if extractedHash != "" && (knownMeta == nil || knownMeta.ThumbHash == "") {
					s.mergeEntryThumbHashAsync(snap, entry, knownMeta, extractedHash)
				}
				return thumbFlightResult{
					data:   extractedJPG,
					ct:     "image/jpeg",
					ok:     true,
					branch: "ffmpeg_frame",
					phases: []diag.PhaseSpan{{Name: "ffmpeg_cover", DurMs: ffMs}},
				}
			}
		}
		if !strings.HasPrefix(effMime, "image/") {
			return thumbFlightResult{branch: "miss"}
		}

		// 2. Fallback for images without Telegram native thumbnails (e.g. large PNGs):
		// fetch full image once (<=20 MiB), store full image in LRU mediaCache, and
		// downscale locally under concurrency semaphore into thumbCache.
		if entry.FileSize() <= 0 || entry.FileSize() > 20*miBBytes {
			return thumbFlightResult{branch: "skip_gt20m"}
		}

		tFullFetch := time.Now()
		fetchSrc := "media_cache"
		var raw []byte
		var rawCT string
		if snap.mediaCache != nil {
			if cached, ok := snap.mediaCache.Get(cacheKey); ok {
				raw = cached
			}
		}
		if len(raw) == 0 && snap.cfg.Server.PreferCloudPreview && entry.StorageMode == "direct" && snap.cloud != nil {
			if data, ct, err := snap.cloud.FetchEntryMedia(sfCtx, entry.ID, true, 20*miBBytes); err == nil && len(data) > 0 {
				raw = data
				rawCT = ct
				fetchSrc = "cloud_edge"
			}
		}
		if len(raw) == 0 && snap.media != nil && msgID > 0 {
			if stream, _, err := snap.media.OpenStream(sfCtx, chatID, msgID, entry.FileSize()); err == nil {
				data, rerr := io.ReadAll(io.LimitReader(stream, 20*miBBytes+1))
				_ = stream.Close()
				if rerr == nil && len(data) > 0 && int64(len(data)) <= 20*miBBytes {
					raw = data
					fetchSrc = "mtproto_full"
				}
			}
		}
		if len(raw) == 0 && entry.StorageMode == "direct" && snap.cloud != nil {
			if data, ct, err := snap.cloud.FetchEntryMedia(sfCtx, entry.ID, true, 20*miBBytes); err == nil && len(data) > 0 {
				raw = data
				rawCT = ct
				fetchSrc = "cloud_edge"
			}
		}
		fetchMs := roundDiagMs(time.Since(tFullFetch))
		if len(raw) == 0 {
			return thumbFlightResult{
				branch: "fetch_failed",
				phases: []diag.PhaseSpan{{Name: "full_fetch", DurMs: fetchMs, Meta: "empty"}},
			}
		}

		if snap.mediaCache != nil && fetchSrc != "media_cache" {
			snap.mediaCache.Put(cacheKey, raw)
		}
		thumb, semWaitMs, scaleMs, ok := s.generateThumbBounded(sfCtx, raw, 360)
		phases := []diag.PhaseSpan{{Name: "full_fetch", DurMs: fetchMs, Meta: fetchSrc}}
		if semWaitMs >= 0.5 {
			phases = append(phases, diag.PhaseSpan{Name: "sem_wait", DurMs: semWaitMs})
		}
		phases = append(phases, diag.PhaseSpan{Name: "cpu_scale", DurMs: scaleMs})
		if ok && len(thumb) > 0 {
			if snap.thumbCache != nil {
				snap.thumbCache.Put(cacheKey, thumb)
			}
			return thumbFlightResult{
				data:   thumb,
				ct:     "image/jpeg",
				ok:     true,
				branch: "full_downscale",
				phases: phases,
			}
		}
		// Undecodable format (e.g. WebP/AVIF): cache directly if small enough.
		if snap.thumbCache != nil && len(raw) <= 2*miBBytes {
			snap.thumbCache.Put(cacheKey, raw)
		}
		if rawCT == "" {
			rawCT = entry.MimeType()
		}
		return thumbFlightResult{
			data:   raw,
			ct:     rawCT,
			ok:     true,
			branch: "raw_fallback",
			phases: phases,
		}
	})
	totalThumbMs := roundDiagMs(time.Since(tThumbStart))
	if diag.Enabled() {
		phases := res.phases
		if shared {
			phases = []diag.PhaseSpan{{Name: "singleflight_wait", DurMs: totalThumbMs, Meta: res.branch}}
		}
		if len(phases) > 0 {
			w.Header().Set("Server-Timing", formatServerTimingPhases(phases))
		}
		isHeavyBranch := res.branch == "full_downscale" || res.branch == "ffmpeg_frame" || res.branch == "audio_tag" || res.branch == "raw_fallback"
		if !shared && (isHeavyBranch || totalThumbMs >= 350 || (!res.ok && res.branch == "fetch_failed")) {
			lvl := "info"
			if !res.ok || totalThumbMs >= 1000 {
				lvl = "warn"
			}
			detail := fmt.Sprintf("branch=%s", res.branch)
			if res.branch == "full_downscale" || res.branch == "raw_fallback" {
				detail = fmt.Sprintf("branch=%s · src %.1f MiB · heap %.1f MiB", res.branch, float64(entry.FileSize())/float64(miBBytes), diag.CurrentHeapAllocMiB())
			}
			diag.RecordEvent(diag.Event{
				Kind:    "thumb",
				Level:   lvl,
				Origin:  "thumb",
				EntryID: entry.ID,
				Name:    entry.Name,
				Method:  "GET ?thumb=1",
				Status:  map[bool]int{true: http.StatusOK, false: http.StatusNoContent}[res.ok],
				Size:    int64(len(res.data)),
				DurMs:   totalThumbMs,
				Source:  "mtproto",
				Detail:  detail,
				Phases:  phases,
			})
		}
	}
	if !completed || !res.ok {
		return false
	}
	writeThumbBytes(w, r, etag, res.ct, res.data)
	return true
}

func (s *Server) serveEntryMedia(w http.ResponseWriter, r *http.Request, id string, inline bool) {
	s.serveEntryMediaInternal(w, r, id, inline, false)
}

func (s *Server) serveEntryMediaInternal(w http.ResponseWriter, r *http.Request, id string, inline bool, backgroundProbe bool) {
	snap := s.snapshot()
	entry, err := s.store.GetByID(r.Context(), id)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, "文件不存在于本地镜像中")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if entry.Kind != "file" {
		writeErr(w, http.StatusBadRequest, "目标为目录，无法流式读取")
		return
	}

	ctype := entry.MimeType()
	if ctype == "application/octet-stream" {
		if byExt := mime.TypeByExtension(filepath.Ext(entry.Name)); byExt != "" {
			ctype = byExt
		}
	}

	if inline && r.URL.Query().Get("thumb") == "1" {
		if s.serveEntryThumb(w, r, snap, entry) {
			return
		}
		if !strings.HasPrefix(ctype, "image/") {
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusNoContent)
			return
		}
	}

	cacheControl := "private, no-cache"
	if inline && (strings.HasPrefix(ctype, "video/") || strings.HasPrefix(ctype, "audio/")) {
		cacheControl = "private, max-age=1800"
	}

	etag := fmt.Sprintf(`"%s-%d"`, entry.ID, entry.SyncSeq)
	if r.Header.Get("Range") == "" && etagMatches(r.Header.Get("If-None-Match"), etag) {
		w.Header().Set("ETag", etag)
		w.Header().Set("Cache-Control", cacheControl)
		w.Header().Set("Vary", "Cookie, Authorization")
		w.WriteHeader(http.StatusNotModified)
		return
	}

	disposition := "attachment"
	if inline {
		disposition = "inline"
	}
	encodedName := url.PathEscape(entry.Name)
	mediaMetaHdr := encodeEntryMediaMetaHeader(entry.StorageMeta)
	setMediaHeaders := func() {
		w.Header().Set("Content-Type", ctype)
		w.Header().Set("X-File-Mime", ctype)
		w.Header().Set("X-Local-Stream", fmt.Sprintf("/stream/%s/%s", url.PathEscape(entry.ID), encodedName))
		w.Header().Set("Content-Disposition", fmt.Sprintf("%s; filename*=UTF-8''%s", disposition, encodedName))
		w.Header().Set("ETag", etag)
		w.Header().Set("Cache-Control", cacheControl)
		w.Header().Set("Vary", "Cookie, Authorization")
		if mediaMetaHdr != "" {
			w.Header().Set("X-Media-Meta", mediaMetaHdr)
		}
	}

	// Fast path for HEAD metadata probes (html-preview.js & external players):
	// return headers directly from local SQLite without hitting MTProto or Cloud.
	if r.Method == http.MethodHead && r.Header.Get("Range") == "" && entry.Size != nil && *entry.Size >= 0 {
		setMediaHeaders()
		w.Header().Set("Accept-Ranges", "bytes")
		w.Header().Set("Content-Length", strconv.FormatInt(entry.FileSize(), 10))
		w.Header().Set("Last-Modified", entry.CreatedTime().UTC().Format(http.TimeFormat))
		w.WriteHeader(http.StatusOK)
		return
	}

	tStreamStart := time.Now()
	cacheKey := fmt.Sprintf("%s-%d", entry.ID, entry.SyncSeq)
	if snap.mediaCache != nil {
		if f, _, ok := snap.mediaCache.Open(cacheKey); ok {
			defer f.Close()
			setMediaHeaders()
			if diag.Enabled() && !backgroundProbe {
				diskOpenMs := roundDiagMs(time.Since(tStreamStart))
				w.Header().Set("Server-Timing", fmt.Sprintf(`local_disk;dur=%.1f;desc="HIT"`, diskOpenMs))
				recW := &streamDiagResponseWriter{ResponseWriter: w}
				http.ServeContent(recW, r, entry.Name, entry.CreatedTime(), f)
				if recW.bytesWritten > 0 {
					diag.AddDownloadBytes(recW.bytesWritten)
				}
				if r.Method == http.MethodGet && (r.Header.Get("Range") == "" || strings.HasPrefix(r.Header.Get("Range"), "bytes=0-")) {
					totalMs := roundDiagMs(time.Since(tStreamStart))
					origin := "download"
					if inline {
						if strings.HasPrefix(ctype, "image/") {
							origin = "image"
						} else {
							origin = "play"
						}
					}
					status := recW.status
					if status == 0 {
						status = http.StatusOK
					}
					diag.RecordEvent(diag.Event{
						Kind:    "stream",
						Level:   "info",
						Origin:  origin,
						EntryID: entry.ID,
						Name:    entry.Name,
						Method:  r.Method,
						Status:  status,
						Size:    recW.bytesWritten,
						DurMs:   totalMs,
						TTFBMs:  diskOpenMs,
						Source:  "local_disk",
						Detail:  "mediaCache HIT",
						Phases:  []diag.PhaseSpan{{Name: "local_disk", DurMs: totalMs, Meta: "HIT"}},
					})
				}
				return
			}
			http.ServeContent(w, r, entry.Name, entry.CreatedTime(), f)
			return
		}
	}

	// Optional fast path: <=20 MiB direct files prefer Cloudflare edge egress when enabled.
	if r.Method == http.MethodGet && snap.cfg.Server.PreferCloudPreview && entry.StorageMode == "direct" && snap.cloud != nil &&
		entry.FileSize() > 0 && entry.FileSize() <= 20*miBBytes && r.Header.Get("Range") == "" {
		tCloudStart := time.Now()
		if data, _, cerr := snap.cloud.FetchEntryMedia(r.Context(), entry.ID, inline, 20*miBBytes); cerr == nil && len(data) > 0 {
			cloudMs := roundDiagMs(time.Since(tCloudStart))
			if snap.mediaCache != nil {
				snap.mediaCache.Put(cacheKey, data)
			}
			setMediaHeaders()
			if diag.Enabled() && !backgroundProbe {
				diag.AddDownloadBytes(int64(len(data)))
				phases := []diag.PhaseSpan{{Name: "cloud_edge", DurMs: cloudMs, Meta: "DIRECT"}}
				w.Header().Set("Server-Timing", formatServerTimingPhases(phases))
				diag.RecordEvent(diag.Event{
					Kind:    "stream",
					Level:   "info",
					EntryID: entry.ID,
					Name:    entry.Name,
					Method:  r.Method,
					Status:  http.StatusOK,
					Size:    int64(len(data)),
					DurMs:   roundDiagMs(time.Since(tStreamStart)),
					TTFBMs:  cloudMs,
					Source:  "cloud",
					Phases:  phases,
				})
			}
			http.ServeContent(w, r, entry.Name, entry.CreatedTime(), bytes.NewReader(data))
			return
		}
	}

	if snap.media == nil && entry.FileSize() > 0 {
		snap = s.waitForMTProtoReady(r.Context(), snap)
	}

	if snap.media == nil && entry.FileSize() > 0 {
		if entry.StorageMode == "direct" && snap.cloud != nil {
			s.proxyEntryMediaFromCloud(w, r, snap, entry.ID, inline)
			return
		}
		writeErr(w, http.StatusServiceUnavailable, "未启用 Telegram MTProto 引擎")
		return
	}

	chatID, msgID := resolveEntryChatMsg(snap.cfg, entry)
	if !backgroundProbe && msgID > 0 {
		diag.BindMessageEntry(fmt.Sprintf("%d:%d", chatID, msgID), entry.ID, entry.Name)
	}
	streamOrigin := diag.OriginFromContext(r.Context())
	if streamOrigin == "" {
		if backgroundProbe {
			streamOrigin = "sprite"
		} else if inline {
			if strings.HasPrefix(ctype, "image/") {
				streamOrigin = "image"
			} else {
				streamOrigin = "play"
			}
		} else {
			streamOrigin = "download"
		}
	}
	streamCtx := diag.WithOrigin(r.Context(), streamOrigin)

	var reader io.ReadSeekCloser
	var openDurMs float64
	if entry.FileSize() == 0 && msgID == 0 {
		reader = nopReadSeekCloser{strings.NewReader("")}
	} else {
		if msgID <= 0 {
			if entry.StorageMode == "direct" && snap.cloud != nil {
				s.proxyEntryMediaFromCloud(w, r, snap, entry.ID, inline)
				return
			}
			writeErr(w, http.StatusUnprocessableEntity, "文件缺少 telegram_message_id")
			return
		}
		tOpenStart := time.Now()
		stream, _, err := snap.media.OpenStream(streamCtx, chatID, msgID, entry.FileSize())
		openDurMs = roundDiagMs(time.Since(tOpenStart))
		if err != nil {
			log.Printf("[stream] open %s failed: %v", entry.ID, err)
			if diag.Enabled() && !backgroundProbe {
				diag.RecordEvent(diag.Event{
					Kind:    "stream",
					Level:   "error",
					Origin:  streamOrigin,
					EntryID: entry.ID,
					Name:    entry.Name,
					Method:  r.Method,
					Status:  http.StatusBadGateway,
					Size:    0,
					DurMs:   roundDiagMs(time.Since(tStreamStart)),
					Source:  "mtproto",
					Detail:  err.Error(),
					Phases:  []diag.PhaseSpan{{Name: "mtproto_open", DurMs: openDurMs}},
				})
			}
			writeErr(w, http.StatusBadGateway, "读取 Telegram 文件失败: "+err.Error())
			return
		}
		// Background metadata/keyframe probes do random point-seeks; disable speculative
		// multi-chunk prefetching so each seek fetches 1 chunk instead of 5.
		if backgroundProbe {
			stream.SetPrefetchAhead(0)
		}
		// Stream inline small previews (<=20 MiB) immediately for low TTFB while teeing
		// contiguous bytes into local disk LRU when the full payload finishes reading.
		if inline && entry.FileSize() > 0 && entry.FileSize() <= 20*miBBytes &&
			r.Header.Get("Range") == "" && r.Method == http.MethodGet &&
			snap.mediaCache != nil && snap.mediaCache.MaxBytes() > 0 {
			reader = newCachingReadSeekCloser(stream, entry.FileSize(), snap.mediaCache, cacheKey)
		} else {
			reader = stream
		}
	}
	defer reader.Close()

	if !backgroundProbe {
		s.activeStreams.Add(1)
		defer s.activeStreams.Add(-1)
	}

	setMediaHeaders()
	diagActive := diag.Enabled() && !backgroundProbe
	if diagActive {
		openPhases := []diag.PhaseSpan{{Name: "mtproto_open", DurMs: openDurMs}}
		w.Header().Set("Server-Timing", formatServerTimingPhases(openPhases))
	}

	if !diagActive {
		http.ServeContent(w, r, entry.Name, entry.CreatedTime(), reader)
		return
	}

	recW := &streamDiagResponseWriter{ResponseWriter: w}
	trackR := &errTrackReadSeekCloser{ReadSeekCloser: reader}
	http.ServeContent(recW, r, entry.Name, entry.CreatedTime(), trackR)

	status := recW.status
	if status == 0 {
		status = http.StatusOK
	}
	if r.Method == http.MethodHead && status < 400 && openDurMs < 300 {
		return
	}
	totalDurMs := roundDiagMs(time.Since(tStreamStart))
	ttfbMs := openDurMs
	if !recW.firstByteAt.IsZero() {
		ttfbMs = roundDiagMs(recW.firstByteAt.Sub(tStreamStart))
	}
	firstReadMs := max(0, roundDiagMs(time.Duration((ttfbMs-openDurMs)*float64(time.Millisecond))))
	transferMs := max(0, roundDiagMs(time.Duration((totalDurMs-ttfbMs)*float64(time.Millisecond))))

	endReason := "eof"
	if r.Context().Err() != nil {
		endReason = "client_abort"
	} else if trackR.lastErr != nil && !errors.Is(trackR.lastErr, io.EOF) {
		endReason = "read_err"
	}

	lvl := "info"
	if status >= 500 || endReason == "read_err" {
		lvl = "error"
	} else if status >= 400 || ttfbMs >= 1200 {
		lvl = "warn"
	}

	rngHdr := strings.TrimSpace(r.Header.Get("Range"))
	detailParts := make([]string, 0, 3)
	if rngHdr != "" {
		detailParts = append(detailParts, rngHdr)
	}
	detailParts = append(detailParts, endReason)
	if endReason == "read_err" && trackR.lastErr != nil {
		detailParts = append(detailParts, trackR.lastErr.Error())
	}

	phases := []diag.PhaseSpan{
		{Name: "mtproto_open", DurMs: openDurMs},
		{Name: "first_byte", DurMs: firstReadMs},
	}
	if transferMs >= 0.5 || recW.bytesWritten > 0 {
		phases = append(phases, diag.PhaseSpan{Name: "transfer", DurMs: transferMs, Meta: endReason})
	}
	diag.RecordEvent(diag.Event{
		Kind:    "stream",
		Level:   lvl,
		Origin:  streamOrigin,
		EntryID: entry.ID,
		Name:    entry.Name,
		Method:  r.Method,
		Status:  status,
		Size:    recW.bytesWritten,
		DurMs:   totalDurMs,
		TTFBMs:  ttfbMs,
		Source:  "mtproto",
		Detail:  strings.Join(detailParts, " · "),
		Phases:  phases,
	})
}

type streamDiagResponseWriter struct {
	http.ResponseWriter
	status       int
	bytesWritten int64
	firstByteAt  time.Time
}

func (w *streamDiagResponseWriter) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
	}
	if w.firstByteAt.IsZero() && (code == http.StatusNotModified || code >= 400) {
		w.firstByteAt = time.Now()
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *streamDiagResponseWriter) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	if w.firstByteAt.IsZero() && len(p) > 0 {
		w.firstByteAt = time.Now()
	}
	n, err := w.ResponseWriter.Write(p)
	if n > 0 {
		w.bytesWritten += int64(n)
	}
	return n, err
}

func (w *streamDiagResponseWriter) Flush() {
	if fl, ok := w.ResponseWriter.(http.Flusher); ok {
		fl.Flush()
	}
}

type errTrackReadSeekCloser struct {
	io.ReadSeekCloser
	lastErr error
}

func (r *errTrackReadSeekCloser) Read(p []byte) (int, error) {
	n, err := r.ReadSeekCloser.Read(p)
	if err != nil && !errors.Is(err, io.EOF) {
		r.lastErr = err
	}
	return n, err
}

type cachingReadSeekCloser struct {
	inner      io.ReadSeekCloser
	totalSize  int64
	disk       *cache.DiskCache
	cacheKey   string
	pos        int64
	buf        bytes.Buffer
	trackedMem int64
	aborted    bool
}

func (c *cachingReadSeekCloser) syncTrackedMem() {
	cur := int64(c.buf.Cap())
	if c.buf.Len() == 0 && c.aborted {
		cur = 0
	}
	delta := cur - c.trackedMem
	if delta != 0 {
		diag.Global().InlineBufBytes.Add(delta)
		c.trackedMem = cur
	}
}

func newCachingReadSeekCloser(inner io.ReadSeekCloser, totalSize int64, disk *cache.DiskCache, cacheKey string) *cachingReadSeekCloser {
	c := &cachingReadSeekCloser{
		inner:     inner,
		totalSize: totalSize,
		disk:      disk,
		cacheKey:  cacheKey,
	}
	if totalSize > 0 && totalSize <= 20*miBBytes {
		c.buf.Grow(int(totalSize))
		c.syncTrackedMem()
	}
	return c
}

func (c *cachingReadSeekCloser) Read(p []byte) (int, error) {
	n, err := c.inner.Read(p)
	if n > 0 {
		if !c.aborted && c.pos == int64(c.buf.Len()) && int64(c.buf.Len()+n) <= c.totalSize {
			_, _ = c.buf.Write(p[:n])
			c.syncTrackedMem()
		} else {
			c.aborted = true
			c.buf.Reset()
			c.syncTrackedMem()
		}
		c.pos += int64(n)
	}
	return n, err
}

func (c *cachingReadSeekCloser) Seek(offset int64, whence int) (int64, error) {
	next, err := c.inner.Seek(offset, whence)
	if err == nil {
		c.pos = next
	}
	return next, err
}

func (c *cachingReadSeekCloser) Close() error {
	if !c.aborted && c.disk != nil && c.totalSize > 0 && int64(c.buf.Len()) == c.totalSize {
		data := append([]byte(nil), c.buf.Bytes()...)
		c.disk.Put(c.cacheKey, data)
	}
	c.buf.Reset()
	if c.trackedMem != 0 {
		diag.Global().InlineBufBytes.Add(-c.trackedMem)
		c.trackedMem = 0
	}
	return c.inner.Close()
}

func (s *Server) proxyEntryMediaFromCloud(w http.ResponseWriter, r *http.Request, snap runtimeSnapshot, entryID string, inline bool) {
	clone := r.Clone(r.Context())
	u := *clone.URL
	suffix := "/download"
	if inline {
		suffix = "/preview"
	}
	u.Path = "/api/entries/" + url.PathEscape(entryID) + suffix
	u.RawPath = ""
	outQ := url.Values{}
	if inline && r.URL.Query().Get("thumb") == "1" {
		outQ.Set("thumb", "1")
	}
	u.RawQuery = outQ.Encode()
	clone.URL = &u
	clone.RequestURI = ""
	if _, err := snap.cloud.ProxyRequest(w, clone, nil, 0); err != nil {
		writeErr(w, http.StatusBadGateway, "读取云端文件失败: "+err.Error())
	}
}

type nopReadSeekCloser struct {
	io.ReadSeeker
}

func (nopReadSeekCloser) Close() error { return nil }

type bodyRecorder struct {
	header http.Header
	status int
	body   bytes.Buffer
}

func newBodyRecorder() *bodyRecorder {
	return &bodyRecorder{header: make(http.Header), status: http.StatusOK}
}

func (b *bodyRecorder) Header() http.Header         { return b.header }
func (b *bodyRecorder) WriteHeader(code int)        { b.status = code }
func (b *bodyRecorder) Write(p []byte) (int, error) { return b.body.Write(p) }
func (b *bodyRecorder) writeTo(w http.ResponseWriter) {
	for k, vals := range b.header {
		for _, v := range vals {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(b.status)
	_, _ = w.Write(b.body.Bytes())
}

func (s *Server) setTransfer(tx *TransferState) {
	s.txMu.Lock()
	defer s.txMu.Unlock()
	if len(s.transfers) > 50 {
		for k, v := range s.transfers {
			if v.Status == "done" || v.Status == "error" {
				delete(s.transfers, k)
			}
		}
	}
	s.transfers[tx.ID] = tx
}

func (s *Server) updateTransfer(id string, fn func(*TransferState)) {
	s.txMu.Lock()
	defer s.txMu.Unlock()
	if t, ok := s.transfers[id]; ok {
		fn(t)
	}
}

func writeCloudError(w http.ResponseWriter, err error) {
	var apiErr *cloud.APIError
	if errors.As(err, &apiErr) {
		writeErr(w, apiErr.Status, apiErr.Message)
		return
	}
	writeErr(w, http.StatusBadGateway, err.Error())
}

func decodeHeaderBase64(raw string, maxChars int) ([]byte, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > maxChars {
		return nil, false
	}
	norm := strings.NewReplacer("-", "+", "_", "/").Replace(trimmed)
	if rem := len(norm) % 4; rem != 0 {
		norm += strings.Repeat("=", 4-rem)
	}
	out, err := base64.StdEncoding.DecodeString(norm)
	if err != nil || len(out) == 0 {
		return nil, false
	}
	return out, true
}

func extractAndMergeUploadMediaMeta(rs io.ReadSeeker, size int64, fileName string, hdr http.Header) *mediameta.Info {
	var clientMeta *mediameta.Info
	if raw, ok := decodeHeaderBase64(hdr.Get("X-Media-Meta"), 4096); ok {
		var parsed mediameta.Info
		if json.Unmarshal(raw, &parsed) == nil {
			parsed.Sanitize()
			if !parsed.IsEmpty() {
				clientMeta = &parsed
			}
		}
	}
	var clientThumb []byte
	if raw, ok := decodeHeaderBase64(hdr.Get("X-Media-Thumb"), 131072); ok && len(raw) >= 32 && len(raw) <= 98304 {
		if raw[0] == 0xFF && raw[1] == 0xD8 && raw[2] == 0xFF {
			clientThumb = raw
		}
	}

	serverMeta := mediameta.Inspect(rs, size, fileName)
	if serverMeta == nil {
		if clientMeta == nil && len(clientThumb) == 0 {
			return nil
		}
		serverMeta = &mediameta.Info{}
	}
	serverMeta.MergeClientFallback(clientMeta, clientThumb)
	if serverMeta.IsEmpty() {
		return nil
	}
	return serverMeta
}

func injectMediaHeadersForCloudProxy(hdr http.Header, info *mediameta.Info) {
	if hdr == nil || info == nil || info.IsEmpty() {
		return
	}
	if b, err := json.Marshal(info); err == nil && len(b) <= 3072 {
		hdr.Set("X-Media-Meta", base64.StdEncoding.EncodeToString(b))
	}
	if hdr.Get("X-Media-Thumb") == "" && len(info.CoverJPEG) > 0 && len(info.CoverJPEG) <= 98304 {
		hdr.Set("X-Media-Thumb", base64.StdEncoding.EncodeToString(info.CoverJPEG))
	}
}

func encodeEntryMediaMetaHeader(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	var wrapper struct {
		Media *mediameta.Info `json:"media"`
	}
	if json.Unmarshal(raw, &wrapper) != nil || wrapper.Media == nil {
		return ""
	}
	wrapper.Media.Sanitize()
	if wrapper.Media.IsEmpty() {
		return ""
	}
	b, err := json.Marshal(wrapper.Media)
	if err != nil || len(b) == 0 {
		return ""
	}
	return base64.StdEncoding.EncodeToString(b)
}

func isInspectableMediaExt(name string) bool {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".mp3", ".flac", ".wav", ".ogg", ".opus", ".m4a", ".mp4", ".mov", ".m4v", ".mkv", ".webm":
		return true
	}
	return false
}

func entryHasMediaMeta(raw json.RawMessage) bool {
	if len(raw) == 0 || string(raw) == "null" {
		return false
	}
	var wrapper struct {
		Media *mediameta.Info `json:"media"`
	}
	return json.Unmarshal(raw, &wrapper) == nil && wrapper.Media != nil && !wrapper.Media.IsEmpty()
}

func (s *Server) persistBackfilledMetaAsync(snap runtimeSnapshot, entry *store.Entry, info *mediameta.Info) {
	if entry == nil || info == nil || info.IsEmpty() || entryHasMediaMeta(entry.StorageMeta) {
		return
	}
	cp := *info
	cp.CoverJPEG = nil
	cp.Sanitize()
	if cp.IsEmpty() {
		return
	}
	if s.store != nil {
		_ = s.store.MergeEntryMediaMeta(context.Background(), entry.ID, &cp)
	}
	if snap.cloud != nil {
		go func(id string, meta mediameta.Info) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			_ = snap.cloud.UpdateEntryMediaMeta(ctx, id, &meta)
		}(entry.ID, cp)
	}
}

func (s *Server) enqueueMediaBackfill(snap runtimeSnapshot, entries []store.Entry) {
	if snap.media == nil || snap.cfg == nil || s.store == nil || len(entries) == 0 {
		return
	}
	s.cmdMu.Lock()
	closed := s.cmdClosed
	s.cmdMu.Unlock()
	if closed {
		return
	}

	s.backfillMu.Lock()
	if s.backfillSeen == nil {
		s.backfillSeen = make(map[string]struct{})
	}
	added := 0
	for i := range entries {
		e := &entries[i]
		if e.Kind != "file" || e.FileSize() <= 0 || e.TelegramMessageID == nil || *e.TelegramMessageID == "" {
			continue
		}
		if !isInspectableMediaExt(e.Name) || entryHasMediaMeta(e.StorageMeta) {
			continue
		}
		if _, seen := s.backfillSeen[e.ID]; seen {
			continue
		}
		if len(s.backfillQueue) >= 64 {
			break
		}
		s.backfillSeen[e.ID] = struct{}{}
		s.backfillQueue = append(s.backfillQueue, e.ID)
		added++
	}
	shouldStart := added > 0 && !s.backfillRunning
	if shouldStart {
		s.backfillRunning = true
	}
	s.backfillMu.Unlock()

	if shouldStart {
		go s.runMediaBackfillLoop()
	}
}

func (s *Server) runMediaBackfillLoop() {
	defer func() {
		s.backfillMu.Lock()
		s.backfillRunning = false
		s.backfillMu.Unlock()
	}()

	for {
		s.cmdMu.Lock()
		closed := s.cmdClosed
		s.cmdMu.Unlock()
		if closed {
			return
		}

		// Yield politely whenever an active video/audio stream is reading from Telegram.
		if s.activeStreams.Load() > 0 {
			time.Sleep(500 * time.Millisecond)
			continue
		}

		s.backfillMu.Lock()
		if len(s.backfillQueue) == 0 {
			s.backfillMu.Unlock()
			return
		}
		id := s.backfillQueue[0]
		s.backfillQueue = s.backfillQueue[1:]
		s.backfillMu.Unlock()

		snap := s.snapshot()
		if snap.media == nil || snap.cfg == nil || s.store == nil {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		entry, err := s.store.GetByID(ctx, id)
		if err == nil && entry != nil && !entryHasMediaMeta(entry.StorageMeta) {
			chatID, msgID := resolveEntryChatMsg(snap.cfg, entry)
			if chatID < 0 && msgID > 0 {
				bctx := diag.WithOrigin(ctx, "backfill")
				if diag.Enabled() {
					diag.BindMessageEntry(fmt.Sprintf("%d:%d", chatID, msgID), entry.ID, entry.Name)
				}
				tInspect := time.Now()
				if stream, streamSize, oerr := snap.media.OpenStream(bctx, chatID, msgID, entry.FileSize()); oerr == nil {
					stream.SetPrefetchAhead(0)
					info := mediameta.Inspect(stream, streamSize, entry.Name)
					_ = stream.Close()
					if diag.Enabled() {
						inspectMs := roundDiagMs(time.Since(tInspect))
						detail := "no_meta"
						if info != nil && !info.IsEmpty() {
							detail = fmt.Sprintf("codec=%s dur=%.1fs", info.Codec, info.Duration)
						}
						diag.RecordEvent(diag.Event{
							Kind:    "ffmpeg",
							Level:   "info",
							Origin:  "backfill",
							EntryID: entry.ID,
							Name:    entry.Name,
							Method:  "mediameta.Inspect",
							Size:    entry.FileSize(),
							DurMs:   inspectMs,
							Source:  "mtproto",
							Detail:  detail,
							Phases:  []diag.PhaseSpan{{Name: "inspect", DurMs: inspectMs}},
						})
					}
					if info != nil && !info.IsEmpty() {
						if len(info.CoverJPEG) > 0 && snap.thumbCache != nil {
							snap.thumbCache.Put(fmt.Sprintf("%s-%d", entry.ID, entry.SyncSeq), info.CoverJPEG)
						}
						s.persistBackfilledMetaAsync(snap, entry, info)
					}
				}
			}
		}
		cancel()
		time.Sleep(260 * time.Millisecond)
	}
}

func parseEntryMediaInfo(raw json.RawMessage) *mediameta.Info {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var wrapper struct {
		Media *mediameta.Info `json:"media"`
	}
	if json.Unmarshal(raw, &wrapper) != nil || wrapper.Media == nil {
		return nil
	}
	wrapper.Media.Sanitize()
	if wrapper.Media.IsEmpty() {
		return nil
	}
	return wrapper.Media
}

func (s *Server) mergeEntryThumbHashAsync(snap runtimeSnapshot, entry *store.Entry, existing *mediameta.Info, thumbHash string) {
	if entry == nil || thumbHash == "" {
		return
	}
	var next mediameta.Info
	if existing != nil {
		next = *existing
	}
	next.ThumbHash = thumbHash
	next.CoverJPEG = nil
	next.Sanitize()
	if next.IsEmpty() {
		return
	}
	if s.store != nil {
		_ = s.store.MergeEntryMediaMeta(context.Background(), entry.ID, &next)
	}
	if snap.cloud != nil {
		go func(id string, meta mediameta.Info) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			_ = snap.cloud.UpdateEntryMediaMeta(ctx, id, &meta)
		}(entry.ID, next)
	}
}

func (s *Server) withEphemeralLoopbackStream(ctx context.Context, entry *store.Entry, fn func(streamURL string)) {
	if entry == nil || fn == nil {
		return
	}
	var tokBytes [16]byte
	if _, err := rand.Read(tokBytes[:]); err != nil {
		return
	}
	secretPrefix := "/probe/" + hex.EncodeToString(tokBytes[:]) + "/"
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return
	}
	srv := &http.Server{
		ReadHeaderTimeout: 10 * time.Second,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !strings.HasPrefix(r.URL.Path, secretPrefix) {
				http.NotFound(w, r)
				return
			}
			if r.Method != http.MethodGet && r.Method != http.MethodHead {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			// Cancel immediately when EITHER the HTTP client (FFmpeg) disconnects
			// OR the outer probe context expires, preventing orphaned StreamReaders.
			reqCtx, reqCancel := context.WithCancel(r.Context())
			stop := context.AfterFunc(ctx, reqCancel)
			defer func() {
				stop()
				reqCancel()
			}()
			s.serveEntryMediaInternal(w, r.WithContext(diag.WithOrigin(reqCtx, "sprite")), entry.ID, false, true)
		}),
	}
	go func() {
		_ = srv.Serve(ln)
	}()
	defer func() {
		_ = srv.Close()
		_ = ln.Close()
	}()

	streamURL := "http://" + ln.Addr().String() + secretPrefix + url.PathEscape(entry.Name)
	fn(streamURL)
}

func (s *Server) handleLocalLyrics(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	id := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/local/lyrics/"), "/")
	if id == "" {
		writeErr(w, http.StatusNotFound, "missing entry id")
		return
	}

	snap := s.snapshot()
	if s.store == nil {
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, map[string]any{"has_lyrics": false})
		return
	}
	entry, err := s.store.GetByID(r.Context(), id)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, "文件不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if entry.Kind != "file" || entry.FileSize() <= 0 || !mediameta.IsLyricsCandidateFileName(entry.Name, entry.MimeType()) {
		w.Header().Set("Cache-Control", "private, max-age=3600")
		writeJSON(w, http.StatusOK, map[string]any{"has_lyrics": false})
		return
	}

	etag := fmt.Sprintf(`"lyrics-%s-%d"`, entry.ID, entry.SyncSeq)
	if etagMatches(r.Header.Get("If-None-Match"), etag) {
		w.Header().Set("ETag", etag)
		w.Header().Set("Cache-Control", "private, max-age=86400")
		w.WriteHeader(http.StatusNotModified)
		return
	}

	lyricsKey := fmt.Sprintf("lyrics_%s_%d", entry.ID, entry.SyncSeq)
	if snap.mediaCache != nil {
		if cachedJSON, ok := snap.mediaCache.Get(lyricsKey); ok && len(cachedJSON) > 0 {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.Header().Set("Cache-Control", "private, max-age=86400")
			w.Header().Set("ETag", etag)
			w.WriteHeader(http.StatusOK)
			if r.Method != http.MethodHead {
				_, _ = w.Write(cachedJSON)
			}
			return
		}
	}

	tStart := time.Now()
	var reader io.ReadSeekCloser
	sourceTag := "local_disk"

	// 1. Check full-file local disk cache first (zero network)
	if snap.mediaCache != nil {
		fullCacheKey := fmt.Sprintf("%s-%d", entry.ID, entry.SyncSeq)
		if f, _, ok := snap.mediaCache.Open(fullCacheKey); ok {
			reader = f
		}
	}

	// 2. Open MTProto stream with speculative prefetch disabled (touches at most 1 chunk, shared with <audio> L1/L2)
	if reader == nil {
		if snap.media == nil {
			snap = s.waitForMTProtoReady(r.Context(), snap)
		}
		chatID, msgID := resolveEntryChatMsg(snap.cfg, entry)
		if snap.media != nil && msgID > 0 {
			lctx := diag.WithOrigin(r.Context(), "lyrics")
			stream, _, serr := snap.media.OpenStream(lctx, chatID, msgID, entry.FileSize())
			if serr == nil && stream != nil {
				stream.SetPrefetchAhead(0)
				reader = stream
				sourceTag = "mtproto"
			}
		}
	}

	// 3. Fallback to Cloud direct fetch for <= 20 MiB direct files if MTProto is unavailable
	if reader == nil && entry.StorageMode == "direct" && snap.cloud != nil && entry.FileSize() <= 20*miBBytes {
		if data, _, cerr := snap.cloud.FetchEntryMedia(r.Context(), entry.ID, true, 20*miBBytes); cerr == nil && len(data) > 0 {
			reader = nopReadSeekCloser{bytes.NewReader(data)}
			sourceTag = "cloud"
		}
	}

	if reader == nil {
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, map[string]any{"has_lyrics": false})
		return
	}
	defer reader.Close()

	rawLyrics, found := mediameta.ExtractLyrics(reader, entry.FileSize(), entry.Name)
	respObj := map[string]any{"has_lyrics": false}
	if found && len(rawLyrics) > 0 {
		respObj["has_lyrics"] = true
		if utf8.Valid(rawLyrics) {
			respObj["content"] = string(rawLyrics)
		} else {
			respObj["raw_b64"] = base64.StdEncoding.EncodeToString(rawLyrics)
		}
	}

	encoded, _ := json.Marshal(respObj)
	if snap.mediaCache != nil && len(encoded) > 0 {
		snap.mediaCache.Put(lyricsKey, encoded)
	}

	if diag.Enabled() {
		durMs := roundDiagMs(time.Since(tStart))
		detail := "none"
		if found {
			detail = fmt.Sprintf("embedded (%d B)", len(rawLyrics))
		}
		diag.RecordEvent(diag.Event{
			Kind:    "player",
			Level:   "info",
			Origin:  "lyrics",
			EntryID: entry.ID,
			Name:    entry.Name,
			Method:  "lyrics_probe",
			Status:  http.StatusOK,
			Size:    int64(len(rawLyrics)),
			DurMs:   durMs,
			Source:  sourceTag,
			Detail:  detail,
		})
	}

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "private, max-age=86400")
	w.Header().Set("ETag", etag)
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(encoded)
	}
}

func (s *Server) handleLocalSprites(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	id := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/local/sprites/"), "/")
	if id == "" {
		writeErr(w, http.StatusNotFound, "missing entry id")
		return
	}

	snap := s.snapshot()
	if s.store == nil || snap.mediaCache == nil {
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	entry, err := s.store.GetByID(r.Context(), id)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, "文件不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if entry.Kind != "file" || entry.FileSize() <= 0 {
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNoContent)
		return
	}

	etag := fmt.Sprintf(`"sprite-%s-%d"`, entry.ID, entry.SyncSeq)
	if etagMatches(r.Header.Get("If-None-Match"), etag) {
		w.Header().Set("ETag", etag)
		w.Header().Set("Cache-Control", "private, max-age=86400")
		w.WriteHeader(http.StatusNotModified)
		return
	}

	spriteKey := fmt.Sprintf("sprite_%s_%d", entry.ID, entry.SyncSeq)
	if raw, ok := snap.mediaCache.Get(spriteKey); ok {
		if sheet, hdrJSON, decOK := mediameta.DecodeSpriteCacheEntry(raw); decOK && sheet != nil {
			w.Header().Set("Content-Type", "image/jpeg")
			w.Header().Set("Cache-Control", "private, max-age=86400")
			w.Header().Set("ETag", etag)
			w.Header().Set("X-Sprite-Meta", hdrJSON)
			w.Header().Set("Content-Length", strconv.Itoa(len(sheet.JPEG)))
			w.WriteHeader(http.StatusOK)
			if r.Method != http.MethodHead {
				_, _ = w.Write(sheet.JPEG)
			}
			return
		}
	}

	effMime := entry.MimeType()
	if effMime == "application/octet-stream" {
		if byExt := mime.TypeByExtension(filepath.Ext(entry.Name)); byExt != "" {
			effMime = byExt
		}
	}
	if (!strings.HasPrefix(effMime, "video/") && !mediameta.IsVideoFileName(entry.Name)) || mediameta.DetectFFmpeg() == "" {
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNoContent)
		return
	}

	knownMeta := parseEntryMediaInfo(entry.StorageMeta)
	if knownMeta != nil && knownMeta.Duration > 0 && knownMeta.Duration < 1.5 {
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNoContent)
		return
	}

	s.spriteMu.Lock()
	if failedAt, failed := s.spriteFailed[spriteKey]; failed {
		if time.Since(failedAt) < 10*time.Minute {
			s.spriteMu.Unlock()
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		delete(s.spriteFailed, spriteKey)
	}
	s.spriteMu.Unlock()

	if !s.triggerAsyncSpriteGeneration(snap, entry, spriteKey, knownMeta) {
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNoContent)
		return
	}

	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusAccepted, map[string]any{"status": "generating"})
}

func (s *Server) triggerAsyncSpriteGeneration(snap runtimeSnapshot, entry *store.Entry, spriteKey string, knownMeta *mediameta.Info) bool {
	s.cmdMu.Lock()
	closed := s.cmdClosed
	s.cmdMu.Unlock()
	if closed || snap.mediaCache == nil || entry == nil {
		return false
	}

	s.spriteMu.Lock()
	if _, running := s.spriteFlights[spriteKey]; running {
		s.spriteMu.Unlock()
		return true
	}
	if len(s.spriteFlights) >= 8 {
		s.spriteMu.Unlock()
		return false
	}
	workCtx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	s.spriteFlights[spriteKey] = cancel
	s.spriteMu.Unlock()

	entryCopy := *entry
	var knownDur float64
	if knownMeta != nil {
		knownDur = knownMeta.Duration
	}

	go func() {
		defer func() {
			cancel()
			s.spriteMu.Lock()
			delete(s.spriteFlights, spriteKey)
			s.spriteMu.Unlock()
		}()

		select {
		case s.spriteSem <- struct{}{}:
			defer func() { <-s.spriteSem }()
		case <-workCtx.Done():
			return
		}

		s.cmdMu.Lock()
		isClosed := s.cmdClosed
		s.cmdMu.Unlock()
		if isClosed {
			return
		}

		curSnap := s.snapshot()
		if curSnap.mediaCache == nil {
			return
		}
		if _, ok := curSnap.mediaCache.Get(spriteKey); ok {
			return
		}

		// Yield initial startup bandwidth to foreground playback for large uncached videos.
		tYieldStart := time.Now()
		var yieldMs float64
		if entryCopy.FileSize() > 20*miBBytes {
			fullCacheKey := fmt.Sprintf("%s-%d", entryCopy.ID, entryCopy.SyncSeq)
			cached := false
			if f, _, ok := curSnap.mediaCache.Open(fullCacheKey); ok {
				_ = f.Close()
				cached = true
			}
			if !cached {
				waited := false
				for wait := 0; wait < 8 && workCtx.Err() == nil && s.activeStreams.Load() > 0; wait++ {
					waited = true
					select {
					case <-workCtx.Done():
						return
					case <-time.After(400 * time.Millisecond):
					}
				}
				if waited {
					yieldMs = roundDiagMs(time.Since(tYieldStart))
				}
			}
		}

		tBuildStart := time.Now()
		var built *mediameta.SpriteSheet
		var buildErr error
		s.withEphemeralLoopbackStream(workCtx, &entryCopy, func(streamURL string) {
			built, buildErr = mediameta.GenerateSpriteSheetFFmpeg(workCtx, streamURL, knownDur)
		})
		buildMs := roundDiagMs(time.Since(tBuildStart))
		totalSpriteMs := roundDiagMs(time.Since(tYieldStart))
		if buildErr != nil || built == nil {
			if diag.Enabled() {
				errText := "sprite build failed"
				if buildErr != nil {
					errText = buildErr.Error()
				}
				var phases []diag.PhaseSpan
				if yieldMs >= 1 {
					phases = append(phases, diag.PhaseSpan{Name: "yield_play", DurMs: yieldMs})
				}
				phases = append(phases, diag.PhaseSpan{Name: "ffmpeg_sprite", DurMs: buildMs, Meta: "failed"})
				diag.RecordEvent(diag.Event{
					Kind:    "ffmpeg",
					Level:   "warn",
					Origin:  "sprite",
					EntryID: entryCopy.ID,
					Name:    entryCopy.Name,
					Method:  "ffmpeg.sprite",
					Size:    0,
					DurMs:   totalSpriteMs,
					Source:  "mtproto",
					Detail:  errText,
					Phases:  phases,
				})
			}
			if workCtx.Err() == nil {
				s.spriteMu.Lock()
				if len(s.spriteFailed) > 128 {
					s.spriteFailed = make(map[string]time.Time)
				}
				s.spriteFailed[spriteKey] = time.Now()
				s.spriteMu.Unlock()
			}
			return
		}
		if payload, err := mediameta.EncodeSpriteCacheEntry(built); err == nil && len(payload) > 0 {
			curSnap.mediaCache.Put(spriteKey, payload)
			if diag.Enabled() {
				framesMeta := fmt.Sprintf("%d/%d frames", built.ExtractedFrames, built.Count)
				var phases []diag.PhaseSpan
				if yieldMs >= 1 {
					phases = append(phases, diag.PhaseSpan{Name: "yield_play", DurMs: yieldMs})
				}
				phases = append(phases, diag.PhaseSpan{Name: "ffmpeg_sprite", DurMs: buildMs, Meta: framesMeta})
				diag.RecordEvent(diag.Event{
					Kind:    "ffmpeg",
					Level:   "info",
					Origin:  "sprite",
					EntryID: entryCopy.ID,
					Name:    entryCopy.Name,
					Method:  "ffmpeg.sprite",
					Size:    int64(len(built.JPEG)),
					DurMs:   totalSpriteMs,
					Source:  "mtproto",
					Detail:  fmt.Sprintf("%dx%d · %s", built.Cols, built.Rows, framesMeta),
					Phases:  phases,
				})
			}
		}
	}()
	return true
}

func isHostableMediaFileName(name string) bool {
	ext := strings.ToLower(strings.TrimPrefix(filepath.Ext(strings.TrimSpace(name)), "."))
	switch ext {
	case "jpg", "jpeg", "png", "gif", "webp", "avif",
		"mp4", "m4v", "mov", "webm", "ogv",
		"mp3", "wav", "m4a", "aac", "ogg", "opus", "flac", "weba",
		"lrc", "srt", "vtt", "ass", "ssa":
		return true
	default:
		return false
	}
}
