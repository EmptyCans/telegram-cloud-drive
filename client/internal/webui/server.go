package webui

import (
	"bytes"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/innboom/telegram-cloud-drive/client/internal/cloud"
	"github.com/innboom/telegram-cloud-drive/client/internal/config"
	"github.com/innboom/telegram-cloud-drive/client/internal/dav"
	"github.com/innboom/telegram-cloud-drive/client/internal/store"
	"github.com/innboom/telegram-cloud-drive/client/internal/syncer"
	"github.com/innboom/telegram-cloud-drive/client/internal/tg"
)

//go:embed static/*
var fallbackStaticAssets embed.FS

const (
	miBBytes          = 1024 * 1024
	maxLocalUploadMiB = 2000
)

type TransferState struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Size     int64  `json:"size"`
	Uploaded int64  `json:"uploaded"`
	Status   string `json:"status"` // uploading | registering | done | error
	Error    string `json:"error,omitempty"`
}

type Options struct {
	WebDir string
}

type Server struct {
	cfg      *config.Config
	store    *store.Store
	cloud    *cloud.Client
	syncer   *syncer.Syncer
	media    dav.MediaBackend
	webFS    fs.FS
	webLabel string

	txMu      sync.RWMutex
	transfers map[string]*TransferState
}

func NewServer(cfg *config.Config, st *store.Store, cl *cloud.Client, sy *syncer.Syncer, media dav.MediaBackend, opts ...Options) *Server {
	var opt Options
	if len(opts) > 0 {
		opt = opts[0]
	}
	webFS, label := resolveWebAssets(cfg, opt.WebDir)
	return &Server{
		cfg:       cfg,
		store:     st,
		cloud:     cl,
		syncer:    sy,
		media:     media,
		webFS:     webFS,
		webLabel:  label,
		transfers: make(map[string]*TransferState),
	}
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
		candidates = append(candidates, filepath.Join(cwd, "public"), filepath.Join(cwd, "..", "public"))
	}
	if cfg != nil && cfg.ConfigPath != "" {
		cfgDir := filepath.Dir(cfg.ConfigPath)
		candidates = append(candidates, filepath.Join(cfgDir, "public"), filepath.Join(cfgDir, "..", "public"))
	}
	if exe, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exe)
		candidates = append(candidates,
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
	mux := http.NewServeMux()

	tempDir := filepath.Join(s.cfg.DataDir, "tmp")
	davHandler := dav.NewHandler(dav.Config{
		Prefix:        "/dav",
		TempDir:       tempDir,
		StorageChatID: s.cfg.Telegram.StorageChatID,
		Username:      s.cfg.Server.WebDAVUsername,
		Password:      s.cfg.Server.WebDAVPassword,
		Store:         s.store,
		Cloud:         s.cloud,
		Syncer:        s.syncer,
		Media:         s.media,
	})
	mux.Handle("/dav", davHandler)
	mux.Handle("/dav/", davHandler)

	mux.HandleFunc("/stream/", s.handleStream)

	// Cloud-compatible API routes (local SQLite fast reads + MTProto large transfers + cloud proxy)
	mux.HandleFunc("/api/health", s.handleHealth)
	mux.HandleFunc("/api/session", s.handleSession)
	mux.HandleFunc("/api/config", s.handleConfig)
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
			http.Redirect(w, r, s.cfg.Cloud.BaseURL+r.URL.RequestURI(), http.StatusTemporaryRedirect)
			return
		}
		w.Header().Set("Cache-Control", "no-cache")
		fileServer.ServeHTTP(w, r)
	})

	return mux
}

func (s *Server) serveHTMLFile(w http.ResponseWriter, r *http.Request, name string) bool {
	data, err := fs.ReadFile(s.webFS, name)
	if err != nil {
		return false
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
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

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "local": true})
}

func (s *Server) handleSession(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "local": true})
}

func (s *Server) handleConfig(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		siteCfg, err := s.cloud.GetConfig(r.Context(), false)
		if err != nil || siteCfg == nil {
			siteCfg = &cloud.SiteConfig{Title: "云盘", Description: "", MaxUploadMiB: 20}
		}
		state, _ := s.store.GetSyncState(r.Context())
		stats, _ := s.store.Stats(r.Context())
		channelBound := false
		if s.cfg.Telegram.StorageChatID < 0 {
			if hash, ok, err := s.store.GetPeerAccessHash(r.Context(), s.cfg.Telegram.StorageChatID); err == nil && ok && hash != 0 {
				channelBound = true
			}
		}
		effectiveProxy, proxySource := tg.ResolveProxyURL(s.cfg.Proxy.URL)
		writeJSON(w, http.StatusOK, map[string]any{
			"title":             siteCfg.Title,
			"description":       siteCfg.Description,
			"maxUploadMiB":      siteCfg.MaxUploadMiB,
			"localClient":       true,
			"maxLocalUploadMiB": maxLocalUploadMiB,
			"cloudOrigin":       s.cfg.Cloud.BaseURL,
			"localWebdavUrl":    "http://" + s.cfg.Server.Listen + "/dav/",
			"mtprotoReady":      s.media != nil,
			"channelBound":      channelBound,
			"proxyEnabled":      effectiveProxy != "",
			"proxySource":       proxySource,
			"sync":              state,
			"stats":             stats,
		})

	case http.MethodPut:
		raw, err := io.ReadAll(io.LimitReader(r.Body, 16384))
		if err != nil {
			writeErr(w, http.StatusBadRequest, "读取请求体失败")
			return
		}
		rec := newBodyRecorder()
		status, err := s.cloud.ProxyRequest(rec, r, bytes.NewReader(raw), int64(len(raw)))
		if err != nil {
			writeErr(w, http.StatusBadGateway, "保存设置到云端失败: "+err.Error())
			return
		}
		if status >= 200 && status < 300 {
			s.cloud.InvalidateConfigCache()
			var saved cloud.SiteConfig
			if json.Unmarshal(rec.body.Bytes(), &saved) == nil {
				state, _ := s.store.GetSyncState(r.Context())
				stats, _ := s.store.Stats(r.Context())
				channelBound := false
				if s.cfg.Telegram.StorageChatID < 0 {
					if hash, ok, err := s.store.GetPeerAccessHash(r.Context(), s.cfg.Telegram.StorageChatID); err == nil && ok && hash != 0 {
						channelBound = true
					}
				}
				writeJSON(w, http.StatusOK, map[string]any{
					"title":             saved.Title,
					"description":       saved.Description,
					"maxUploadMiB":      saved.MaxUploadMiB,
					"localClient":       true,
					"maxLocalUploadMiB": maxLocalUploadMiB,
					"cloudOrigin":       s.cfg.Cloud.BaseURL,
					"localWebdavUrl":    "http://" + s.cfg.Server.Listen + "/dav/",
					"mtprotoReady":      s.media != nil,
					"channelBound":      channelBound,
					"sync":              state,
					"stats":             stats,
				})
				return
			}
		}
		rec.writeTo(w)

	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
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
	channelBound := false
	if s.cfg.Telegram.StorageChatID < 0 {
		if hash, ok, err := s.store.GetPeerAccessHash(r.Context(), s.cfg.Telegram.StorageChatID); err == nil && ok && hash != 0 {
			channelBound = true
		}
	}
	effectiveProxy, proxySource := tg.ResolveProxyURL(s.cfg.Proxy.URL)
	writeJSON(w, http.StatusOK, map[string]any{
		"cloud_url":     s.cfg.Cloud.BaseURL,
		"listen":        s.cfg.Server.Listen,
		"webdav_url":    "http://" + s.cfg.Server.Listen + "/dav/",
		"mtproto_ready": s.media != nil,
		"channel_bound": channelBound,
		"sync":          state,
		"stats":         stats,
		"proxy_enabled": effectiveProxy != "",
		"proxy_url":     effectiveProxy,
		"proxy_source":  proxySource,
		"web_assets":    s.webLabel,
	})
}

func (s *Server) handleSync(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	if r.URL.Query().Get("full") == "1" {
		if err := s.store.ResetSyncState(r.Context()); err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
	}
	res, err := s.syncer.SyncOnce(r.Context())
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
	focus := strings.TrimSpace(q.Get("focus"))
	recursive := q.Get("recursive") == "1"
	if q.Get("q") != "" && !q.Has("parent") && !q.Has("recursive") {
		// Backward-compatible global search when called as /api/entries?q=...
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
		Limit:     50,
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
	if focus != "" {
		out["offset"] = res.Offset
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleFolders(w http.ResponseWriter, r *http.Request) {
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
				"image_host":        f.ImageHost,
				"referer_allowlist": f.RefererAllowlist,
				"tags":              f.Tags,
			})
		}
		writeJSON(w, http.StatusOK, map[string]any{"folders": out})

	case http.MethodPost:
		raw, err := io.ReadAll(io.LimitReader(r.Body, 16384))
		if err != nil {
			writeErr(w, http.StatusBadRequest, "读取请求体失败")
			return
		}
		rec := newBodyRecorder()
		status, err := s.cloud.ProxyRequest(rec, r, bytes.NewReader(raw), int64(len(raw)))
		if err != nil {
			writeErr(w, http.StatusBadGateway, "创建目录失败: "+err.Error())
			return
		}
		if status >= 200 && status < 300 {
			_, _ = s.syncer.SyncOnce(r.Context())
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

	switch r.Method {
	case http.MethodDelete:
		entry, _ := s.store.GetByID(r.Context(), id)
		rec := newBodyRecorder()
		status, err := s.cloud.ProxyRequest(rec, r, nil, 0)
		if err != nil {
			writeErr(w, http.StatusBadGateway, "删除失败: "+err.Error())
			return
		}
		if status >= 200 && status < 300 {
			if s.media != nil && entry != nil && entry.Kind == "file" && entry.TelegramMessageID != nil {
				cid := s.cfg.Telegram.StorageChatID
				if entry.TelegramChatID != nil && *entry.TelegramChatID != "" {
					if parsed, err := strconv.ParseInt(*entry.TelegramChatID, 10, 64); err == nil {
						cid = parsed
					}
				}
				if mid, err := strconv.Atoi(*entry.TelegramMessageID); err == nil && mid > 0 {
					_ = s.media.DeleteMessages(r.Context(), cid, []int{mid})
				}
			}
			_, _ = s.syncer.SyncOnce(r.Context())
		}
		rec.writeTo(w)

	case http.MethodPatch:
		raw, err := io.ReadAll(io.LimitReader(r.Body, 16384))
		if err != nil {
			writeErr(w, http.StatusBadRequest, "读取请求体失败")
			return
		}
		rec := newBodyRecorder()
		status, err := s.cloud.ProxyRequest(rec, r, bytes.NewReader(raw), int64(len(raw)))
		if err != nil {
			writeErr(w, http.StatusBadGateway, "更新失败: "+err.Error())
			return
		}
		if status >= 200 && status < 300 {
			_, _ = s.syncer.SyncOnce(r.Context())
		}
		rec.writeTo(w)

	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleCloudProxy(w http.ResponseWriter, r *http.Request) {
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
	if _, err := s.cloud.ProxyRequest(w, r, body, cl); err != nil {
		writeErr(w, http.StatusBadGateway, "云端接口请求失败: "+err.Error())
	}
}

func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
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

	tempDir := filepath.Join(s.cfg.DataDir, "tmp")
	if err := os.MkdirAll(tempDir, 0o755); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	tmp, err := os.CreateTemp(tempDir, "webui-up-*.tmp")
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	tmpPath := tmp.Name()
	defer func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}()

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

	size, err := io.Copy(tmp, fileReader)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "接收文件数据失败: "+err.Error())
		return
	}
	if _, err := tmp.Seek(0, io.SeekStart); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}

	siteCfg, err := s.cloud.GetConfig(r.Context(), false)
	cloudLimitMiB := 20
	if err == nil && siteCfg != nil && siteCfg.MaxUploadMiB > 0 {
		cloudLimitMiB = siteCfg.MaxUploadMiB
	}
	inImageHost, _ := s.store.IsInImageHost(r.Context(), parentID)

	if inImageHost {
		if size > int64(cloudLimitMiB)*miBBytes {
			writeErr(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("图床目录单文件不能超过 %d MiB", cloudLimitMiB))
			return
		}
		s.proxySmallUploadToCloud(w, r, tmp, size, reqContentType)
		return
	}

	// Small files (<= cloudLimitMiB) route through cloud Worker by default so public shares remain web-accessible.
	if !forceMTProto && size > 0 && size <= int64(cloudLimitMiB)*miBBytes {
		if s.proxySmallUploadToCloud(w, r, tmp, size, reqContentType) {
			return
		}
		// Fallback to MTProto if cloud upload failed due to non-4xx? No, proxySmallUploadToCloud already wrote response.
		return
	}

	if size > int64(maxLocalUploadMiB)*miBBytes {
		writeErr(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("单文件不能超过 %d MiB", maxLocalUploadMiB))
		return
	}
	if s.media == nil {
		writeErr(w, http.StatusServiceUnavailable, "未启用 Telegram MTProto 引擎，请检查 config.toml 中的 [telegram] 配置")
		return
	}

	txID := fmt.Sprintf("tx-%d", time.Now().UnixNano())
	tx := &TransferState{ID: txID, Name: name, Size: size, Status: "uploading"}
	s.setTransfer(tx)

	mimeType := mime.TypeByExtension(filepath.Ext(name))
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}

	upRes, err := s.media.UploadStream(r.Context(), s.cfg.Telegram.StorageChatID, name, mimeType, tmp, size, func(uploaded, total int64) {
		s.updateTransfer(txID, func(t *TransferState) {
			t.Uploaded = uploaded
			t.Size = total
		})
	})
	if err != nil {
		s.updateTransfer(txID, func(t *TransferState) {
			t.Status = "error"
			t.Error = err.Error()
		})
		writeErr(w, http.StatusBadGateway, "MTProto 上传失败: "+err.Error())
		return
	}

	s.updateTransfer(txID, func(t *TransferState) {
		t.Uploaded = size
		t.Status = "registering"
	})

	var tags []string
	for _, t := range strings.Split(rawTags, ",") {
		if trimmed := strings.TrimSpace(t); trimmed != "" {
			tags = append(tags, trimmed)
		}
	}
	metaBytes, _ := json.Marshal(map[string]any{"sha256": upRes.SHA256})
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
	regResp, err := s.cloud.RegisterEntry(r.Context(), req)
	if err != nil {
		if upRes.MessageID > 0 {
			_ = s.media.DeleteMessages(context.Background(), upRes.ChatID, []int{upRes.MessageID})
		}
		s.updateTransfer(txID, func(t *TransferState) {
			t.Status = "error"
			t.Error = err.Error()
		})
		writeCloudError(w, err)
		return
	}

	_, _ = s.syncer.SyncOnce(r.Context())
	s.updateTransfer(txID, func(t *TransferState) {
		t.Status = "done"
	})
	writeJSON(w, http.StatusCreated, regResp)
}

func (s *Server) proxySmallUploadToCloud(w http.ResponseWriter, r *http.Request, tmp *os.File, size int64, contentType string) bool {
	clone := r.Clone(r.Context())
	if contentType != "" && !strings.HasPrefix(strings.ToLower(contentType), "multipart/form-data") {
		clone.Header.Set("Content-Type", contentType)
	} else {
		clone.Header.Set("Content-Type", "application/octet-stream")
	}
	rec := newBodyRecorder()
	status, err := s.cloud.ProxyRequest(rec, clone, tmp, size)
	if err != nil {
		writeErr(w, http.StatusBadGateway, "上传到云端失败: "+err.Error())
		return true
	}
	if status >= 200 && status < 300 {
		_, _ = s.syncer.SyncOnce(r.Context())
	}
	rec.writeTo(w)
	return true
}

func (s *Server) handleTransfers(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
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

func (s *Server) serveEntryMedia(w http.ResponseWriter, r *http.Request, id string, inline bool) {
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
	if s.media == nil && entry.FileSize() > 0 {
		if entry.StorageMode == "direct" {
			if _, err := s.cloud.ProxyRequest(w, r, nil, 0); err != nil {
				writeErr(w, http.StatusBadGateway, "读取云端文件失败: "+err.Error())
			}
			return
		}
		writeErr(w, http.StatusServiceUnavailable, "未启用 Telegram MTProto 引擎")
		return
	}

	chatID := s.cfg.Telegram.StorageChatID
	if entry.TelegramChatID != nil && *entry.TelegramChatID != "" {
		if parsed, err := strconv.ParseInt(*entry.TelegramChatID, 10, 64); err == nil {
			chatID = parsed
		}
	}
	msgID := 0
	if entry.TelegramMessageID != nil && *entry.TelegramMessageID != "" {
		msgID, _ = strconv.Atoi(*entry.TelegramMessageID)
	}

	var reader io.ReadSeekCloser
	if entry.FileSize() == 0 && msgID == 0 {
		reader = nopReadSeekCloser{strings.NewReader("")}
	} else {
		if msgID <= 0 {
			writeErr(w, http.StatusUnprocessableEntity, "文件缺少 telegram_message_id")
			return
		}
		stream, _, err := s.media.OpenStream(r.Context(), chatID, msgID, entry.FileSize())
		if err != nil {
			log.Printf("[stream] open %s failed: %v", entry.ID, err)
			writeErr(w, http.StatusBadGateway, "读取 Telegram 文件失败: "+err.Error())
			return
		}
		reader = stream
	}
	defer reader.Close()

	ctype := entry.MimeType()
	if ctype == "application/octet-stream" {
		if byExt := mime.TypeByExtension(filepath.Ext(entry.Name)); byExt != "" {
			ctype = byExt
		}
	}
	disposition := "attachment"
	if inline {
		disposition = "inline"
	}
	encodedName := url.PathEscape(entry.Name)
	w.Header().Set("Content-Type", ctype)
	w.Header().Set("X-File-Mime", ctype)
	w.Header().Set("X-Local-Stream", fmt.Sprintf("/stream/%s/%s", url.PathEscape(entry.ID), encodedName))
	w.Header().Set("Content-Disposition", fmt.Sprintf("%s; filename*=UTF-8''%s", disposition, encodedName))
	w.Header().Set("ETag", fmt.Sprintf(`"%s-%d"`, entry.ID, entry.SyncSeq))
	w.Header().Set("Cache-Control", "private, no-cache")

	http.ServeContent(w, r, entry.Name, entry.CreatedTime(), reader)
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
