package webui

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/innboom/telegram-cloud-drive/client/internal/config"
	"github.com/innboom/telegram-cloud-drive/client/internal/store"
	"github.com/innboom/telegram-cloud-drive/client/internal/sysopen"
)

const (
	streamTokenTTL        = 6 * time.Hour
	maxStreamTokens       = 256
	defaultOpenCacheLimit = 512 * miBBytes
)

type streamToken struct {
	entryID   string
	expiresAt time.Time
	allowLAN  bool
}

// SystemOpener abstracts OS-level app/player launching for testability.
type SystemOpener interface {
	ParseCustomPlayer(raw string) (exe string, extraArgs []string, err error)
	ResolveDefaultMediaPlayer(ext string) (exe string, ok bool)
	LaunchPlayer(exe string, extraArgs []string, streamURL string) error
	OpenFileWithDefaultApp(filePath string) error
}

type osSystemOpener struct{}

func (osSystemOpener) ParseCustomPlayer(raw string) (string, []string, error) {
	return sysopen.ParseCustomPlayer(raw)
}

func (osSystemOpener) ResolveDefaultMediaPlayer(ext string) (string, bool) {
	return sysopen.ResolveDefaultMediaPlayer(ext)
}

func (osSystemOpener) LaunchPlayer(exe string, extraArgs []string, streamURL string) error {
	return sysopen.LaunchPlayer(exe, extraArgs, streamURL)
}

func (osSystemOpener) OpenFileWithDefaultApp(filePath string) error {
	return sysopen.OpenFileWithDefaultApp(filePath)
}

func (s *Server) opener() SystemOpener {
	if s.sysOpener != nil {
		return s.sysOpener
	}
	return osSystemOpener{}
}

func extractStreamEntryID(urlPath string) string {
	if !strings.HasPrefix(urlPath, "/stream/") {
		return ""
	}
	id := strings.TrimPrefix(urlPath, "/stream/")
	if idx := strings.Index(id, "/"); idx >= 0 {
		id = id[:idx]
	}
	return id
}

func (s *Server) issueStreamToken(entryID string) (string, error) {
	return s.issueStreamTokenWithScope(entryID, false)
}

func (s *Server) issueStreamTokenWithScope(entryID string, allowLAN bool) (string, error) {
	var raw [24]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	tok := hex.EncodeToString(raw[:])
	now := time.Now()

	s.stMu.Lock()
	defer s.stMu.Unlock()
	if s.streamTokens == nil {
		s.streamTokens = make(map[string]streamToken)
	}
	for k, v := range s.streamTokens {
		if now.After(v.expiresAt) {
			delete(s.streamTokens, k)
		}
	}
	if len(s.streamTokens) >= maxStreamTokens {
		// Evict the oldest expiring token to stay bounded.
		var oldestKey string
		var oldestExp time.Time
		for k, v := range s.streamTokens {
			if oldestKey == "" || v.expiresAt.Before(oldestExp) {
				oldestKey = k
				oldestExp = v.expiresAt
			}
		}
		if oldestKey != "" {
			delete(s.streamTokens, oldestKey)
		}
	}
	s.streamTokens[tok] = streamToken{
		entryID:   entryID,
		expiresAt: now.Add(streamTokenTTL),
		allowLAN:  allowLAN,
	}
	return tok, nil
}

func (s *Server) validateStreamToken(r *http.Request, entryID string) bool {
	return s.validateStreamTokenForMode(ModeInternal, r, entryID)
}

func (s *Server) validateStreamTokenForMode(mode HandlerMode, r *http.Request, entryID string) bool {
	if entryID == "" {
		return false
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	got := strings.TrimSpace(r.URL.Query().Get("st"))
	if got == "" {
		return false
	}
	now := time.Now()
	s.stMu.Lock()
	entry, ok := s.streamTokens[got]
	if ok && now.After(entry.expiresAt) {
		delete(s.streamTokens, got)
		ok = false
	}
	s.stMu.Unlock()
	if !ok {
		return false
	}
	if (mode == ModeInternal || !entry.allowLAN) && r.RemoteAddr != "" && !isLoopbackRemote(r.RemoteAddr) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(entry.entryID), []byte(entryID)) == 1
}

func (s *Server) handleLocalStreamURL(mode HandlerMode) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		var req struct {
			ID string `json:"id"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
			writeErr(w, http.StatusBadRequest, "请求参数无效")
			return
		}
		entryID := strings.TrimSpace(req.ID)
		if entryID == "" {
			writeErr(w, http.StatusBadRequest, "缺少文件 ID")
			return
		}
		entry, err := s.store.GetByID(r.Context(), entryID)
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, "文件不存在于本地镜像中")
			return
		}
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		if entry.Kind != "file" {
			writeErr(w, http.StatusBadRequest, "不支持为目录生成流媒体地址")
			return
		}
		snap := s.snapshot()
		if !snap.cfg.Server.WebDAVEnabled() && !snap.cfg.Server.WebUIEnabled() {
			writeErr(w, http.StatusForbidden, "本地流媒体服务已关闭，请先在「客户端设置」中开启本地 WebDAV")
			return
		}
		origin := externalStreamOrigin(mode, r, snap.cfg)
		baseURL := fmt.Sprintf("%s/stream/%s/%s", origin, url.PathEscape(entry.ID), url.PathEscape(entry.Name))
		if snap.cfg.Server.WebUIPassword != "" || !isListenLoopback(snap.cfg.Server.Listen) {
			tok, terr := s.issueStreamTokenWithScope(entry.ID, true)
			if terr != nil {
				writeErr(w, http.StatusInternalServerError, "签发流媒体令牌失败")
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"url":        baseURL + "?st=" + url.QueryEscape(tok),
				"expires_in": int(streamTokenTTL.Seconds()),
			})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"url": baseURL})
	}
}

func isMediaStreamable(entry *store.Entry) bool {
	if entry == nil {
		return false
	}
	ct := strings.ToLower(entry.MimeType())
	if strings.HasPrefix(ct, "video/") || strings.HasPrefix(ct, "audio/") {
		return true
	}
	ext := strings.ToLower(filepath.Ext(entry.Name))
	if ext != "" {
		if byExt := strings.ToLower(mime.TypeByExtension(ext)); strings.HasPrefix(byExt, "video/") || strings.HasPrefix(byExt, "audio/") {
			return true
		}
	}
	switch ext {
	case ".mp4", ".m4v", ".mkv", ".webm", ".mov", ".avi", ".flv", ".ts", ".m2ts", ".wmv", ".rmvb", ".mpg", ".mpeg",
		".mp3", ".flac", ".wav", ".ogg", ".opus", ".m4a", ".aac", ".wma", ".ape", ".alac":
		return true
	}
	return false
}

func openCacheRoot(cfg *config.Config) string {
	if cfg == nil || strings.TrimSpace(cfg.DataDir) == "" {
		return ""
	}
	return filepath.Join(cfg.DataDir, "cache", "open")
}

func openCacheStats(cfg *config.Config) (int, int64) {
	root := openCacheRoot(cfg)
	if root == "" {
		return 0, 0
	}
	var count int
	var total int64
	_ = filepath.WalkDir(root, func(_ string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if strings.HasSuffix(d.Name(), ".part") {
			return nil
		}
		if info, ierr := d.Info(); ierr == nil {
			count++
			total += info.Size()
		}
		return nil
	})
	return count, total
}

var openCachePruneMu sync.Mutex

type openFlightCall struct {
	done   chan struct{}
	path   string
	cached bool
	err    error
}

func clearOpenCache(cfg *config.Config) {
	openCachePruneMu.Lock()
	defer openCachePruneMu.Unlock()
	root := openCacheRoot(cfg)
	if root == "" {
		return
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, e := range entries {
		_ = os.RemoveAll(filepath.Join(root, e.Name()))
	}
}

func pruneOpenCache(root, keepDir string, maxBytes int64) {
	if root == "" || maxBytes <= 0 {
		return
	}
	openCachePruneMu.Lock()
	defer openCachePruneMu.Unlock()
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	type item struct {
		path  string
		size  int64
		mtime time.Time
	}
	var items []item
	var total int64
	for _, e := range entries {
		full := filepath.Join(root, e.Name())
		var dirSize int64
		var newest time.Time
		_ = filepath.WalkDir(full, func(_ string, d os.DirEntry, werr error) error {
			if werr != nil || d.IsDir() {
				return nil
			}
			if info, ierr := d.Info(); ierr == nil {
				dirSize += info.Size()
				if info.ModTime().After(newest) {
					newest = info.ModTime()
				}
			}
			return nil
		})
		total += dirSize
		if filepath.Clean(full) == filepath.Clean(keepDir) {
			continue
		}
		items = append(items, item{path: full, size: dirSize, mtime: newest})
	}
	if total <= maxBytes {
		return
	}
	sort.Slice(items, func(i, j int) bool {
		return items[i].mtime.Before(items[j].mtime)
	})
	for _, it := range items {
		if total <= maxBytes {
			break
		}
		if err := os.RemoveAll(it.path); err == nil {
			total -= it.size
		}
	}
}

func (s *Server) handleOpenEntry(mode HandlerMode) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if mode != ModeInternal || !s.desktopApp {
			writeErr(w, http.StatusForbidden, "仅允许在桌面客户端窗口内调用系统应用打开")
			return
		}
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		var req struct {
			ID string `json:"id"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
			writeErr(w, http.StatusBadRequest, "请求参数无效")
			return
		}
		entryID := strings.TrimSpace(req.ID)
		if entryID == "" {
			writeErr(w, http.StatusBadRequest, "缺少文件 ID")
			return
		}

		entry, err := s.store.GetByID(r.Context(), entryID)
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, "文件不存在于本地镜像中")
			return
		}
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		if entry.Kind != "file" {
			writeErr(w, http.StatusBadRequest, "不支持用系统应用打开目录")
			return
		}
		if ext, blocked := sysopen.BlockedExecutableExtension(entry.Name); blocked {
			writeErr(w, http.StatusForbidden, fmt.Sprintf("出于安全考虑，禁止直接运行可执行或脚本文件（%s），请下载到本地并确认安全后再手动打开", ext))
			return
		}

		snap := s.snapshot()
		op := s.opener()

		// 1. Audio/Video fast path: stream directly to configured or default desktop player
		// via a single-entry scoped loopback stream token (no full download required).
		if isMediaStreamable(entry) && entry.FileSize() > 0 {
			customRaw := strings.TrimSpace(snap.cfg.Desktop.ExternalPlayer)
			var playerExe string
			var playerArgs []string
			if customRaw != "" {
				exe, extra, perr := op.ParseCustomPlayer(customRaw)
				if perr != nil {
					writeErr(w, http.StatusBadRequest, perr.Error())
					return
				}
				playerExe = exe
				playerArgs = extra
			} else if exe, ok := op.ResolveDefaultMediaPlayer(filepath.Ext(entry.Name)); ok {
				playerExe = exe
			}

			if playerExe != "" {
				// Validate stream backend readiness before launching external player so users
				// never get a broken player window when MTProto is disconnected or msgID is missing.
				_, msgID := resolveEntryChatMsg(snap.cfg, entry)
				canCloudFallback := entry.StorageMode == "direct" && snap.cloud != nil && entry.FileSize() <= 20*miBBytes
				if snap.media == nil && !canCloudFallback {
					snap = s.waitForMTProtoReady(r.Context(), snap)
				}
				if snap.media == nil && !canCloudFallback {
					writeErr(w, http.StatusServiceUnavailable, "未启用或正在重连 Telegram MTProto 引擎，请稍后重试")
					return
				}
				if !canCloudFallback && msgID <= 0 {
					writeErr(w, http.StatusUnprocessableEntity, "文件缺少 Telegram 消息标识，无法流式播放")
					return
				}

				origin := ""
				if s.internalOriginFn != nil {
					origin = strings.TrimRight(strings.TrimSpace(s.internalOriginFn()), "/")
				}
				if origin == "" && r.Host != "" {
					origin = "http://" + r.Host
				}
				if origin != "" {
					tok, terr := s.issueStreamToken(entry.ID)
					if terr != nil {
						writeErr(w, http.StatusInternalServerError, "签发流媒体令牌失败")
						return
					}
					streamURL := fmt.Sprintf("%s/stream/%s/%s?st=%s", origin, url.PathEscape(entry.ID), url.PathEscape(entry.Name), url.QueryEscape(tok))
					if lerr := op.LaunchPlayer(playerExe, playerArgs, streamURL); lerr != nil {
						writeErr(w, http.StatusInternalServerError, lerr.Error())
						return
					}
					writeJSON(w, http.StatusOK, map[string]any{
						"ok":     true,
						"mode":   "stream",
						"app":    filepath.Base(playerExe),
						"cached": false,
					})
					return
				}
			}
		}

		// 2. Non-media files (and UWP / unassociated media fallback):
		// reuse open-cache or mediaCache when present, otherwise download to <data_dir>/cache/open/
		// and launch the OS default handler.
		localPath, cached, err := s.materializeEntryForOpen(r.Context(), snap, entry)
		if err != nil {
			if errors.Is(err, context.Canceled) {
				writeErr(w, 499, "已取消打开")
				return
			}
			writeErr(w, http.StatusBadGateway, err.Error())
			return
		}
		if err := op.OpenFileWithDefaultApp(localPath); err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":     true,
			"mode":   "file",
			"app":    "",
			"cached": cached,
		})
	}
}

func (s *Server) materializeEntryForOpen(ctx context.Context, snap runtimeSnapshot, entry *store.Entry) (string, bool, error) {
	flightKey := fmt.Sprintf("%s_%d", entry.ID, entry.SyncSeq)
	s.openFlightMu.Lock()
	if s.openFlights == nil {
		s.openFlights = make(map[string]*openFlightCall)
	}
	if existing, ok := s.openFlights[flightKey]; ok {
		s.openFlightMu.Unlock()
		select {
		case <-existing.done:
			return existing.path, true, existing.err
		case <-ctx.Done():
			return "", false, ctx.Err()
		}
	}
	call := &openFlightCall{done: make(chan struct{})}
	s.openFlights[flightKey] = call
	s.openFlightMu.Unlock()

	defer func() {
		s.openFlightMu.Lock()
		delete(s.openFlights, flightKey)
		s.openFlightMu.Unlock()
		close(call.done)
	}()

	call.path, call.cached, call.err = s.materializeEntryForOpenOnce(ctx, snap, entry)
	return call.path, call.cached, call.err
}

func (s *Server) materializeEntryForOpenOnce(ctx context.Context, snap runtimeSnapshot, entry *store.Entry) (string, bool, error) {
	root := openCacheRoot(snap.cfg)
	if root == "" {
		root = filepath.Join(os.TempDir(), "tcd-open-cache")
	}
	entryDir := filepath.Join(root, fmt.Sprintf("%s_%d", entry.ID, entry.SyncSeq))
	safeName := sysopen.SanitizeFilename(entry.Name)
	targetPath := filepath.Join(entryDir, safeName)

	// Fast path 1: already materialized in open cache with matching size.
	if info, err := os.Stat(targetPath); err == nil && !info.IsDir() {
		if entry.FileSize() <= 0 || info.Size() == entry.FileSize() {
			now := time.Now()
			_ = os.Chtimes(targetPath, now, now)
			return targetPath, true, nil
		}
	}

	if err := os.MkdirAll(entryDir, 0o755); err != nil {
		return "", false, fmt.Errorf("创建本地打开缓存目录失败: %w", err)
	}

	// Fast path 2: reuse full bytes from local disk mediaCache (0 network).
	cacheKey := fmt.Sprintf("%s-%d", entry.ID, entry.SyncSeq)
	if snap.mediaCache != nil {
		if data, ok := snap.mediaCache.Get(cacheKey); ok {
			if err := writeFileAtomically(entryDir, targetPath, data); err == nil {
				go pruneOpenCache(root, entryDir, openCacheBudget(snap.cfg))
				return targetPath, true, nil
			}
		}
	}

	// Empty file.
	if entry.FileSize() == 0 {
		if err := writeFileAtomically(entryDir, targetPath, nil); err != nil {
			return "", false, fmt.Errorf("写入空文件失败: %w", err)
		}
		go pruneOpenCache(root, entryDir, openCacheBudget(snap.cfg))
		return targetPath, false, nil
	}

	// Optional cloud fast path for <=20 MiB direct files when prefer_cloud_preview is enabled.
	if snap.cfg.Server.PreferCloudPreview && entry.StorageMode == "direct" && snap.cloud != nil && entry.FileSize() <= 20*miBBytes {
		if data, _, cerr := snap.cloud.FetchEntryMedia(ctx, entry.ID, false, 20*miBBytes); cerr == nil && len(data) > 0 {
			if err := writeFileAtomically(entryDir, targetPath, data); err == nil {
				if snap.mediaCache != nil {
					snap.mediaCache.Put(cacheKey, data)
				}
				go pruneOpenCache(root, entryDir, openCacheBudget(snap.cfg))
				return targetPath, false, nil
			}
		}
	}

	// Stream from MTProto (or fallback to cloud for legacy direct entries).
	if snap.media == nil {
		snap = s.waitForMTProtoReady(ctx, snap)
	}
	chatID, msgID := resolveEntryChatMsg(snap.cfg, entry)
	if snap.media != nil && msgID > 0 {
		stream, _, err := snap.media.OpenStream(ctx, chatID, msgID, entry.FileSize())
		if err != nil {
			log.Printf("[open] MTProto open %s failed: %v", entry.ID, err)
			// Fallback to cloud if direct <=20 MiB.
			if entry.StorageMode == "direct" && snap.cloud != nil && entry.FileSize() <= 20*miBBytes {
				if data, _, cerr := snap.cloud.FetchEntryMedia(ctx, entry.ID, false, 20*miBBytes); cerr == nil && len(data) > 0 {
					if werr := writeFileAtomically(entryDir, targetPath, data); werr == nil {
						go pruneOpenCache(root, entryDir, openCacheBudget(snap.cfg))
						return targetPath, false, nil
					}
				}
			}
			return "", false, fmt.Errorf("从 Telegram 下载文件失败: %w", err)
		}
		defer stream.Close()

		if err := streamToFileAtomically(ctx, entryDir, targetPath, stream); err != nil {
			return "", false, err
		}
		go pruneOpenCache(root, entryDir, openCacheBudget(snap.cfg))
		return targetPath, false, nil
	}

	if entry.StorageMode == "direct" && snap.cloud != nil && entry.FileSize() <= 20*miBBytes {
		data, _, cerr := snap.cloud.FetchEntryMedia(ctx, entry.ID, false, 20*miBBytes)
		if cerr != nil {
			return "", false, fmt.Errorf("从云端下载文件失败: %w", cerr)
		}
		if err := writeFileAtomically(entryDir, targetPath, data); err != nil {
			return "", false, fmt.Errorf("写入本地缓存文件失败: %w", err)
		}
		go pruneOpenCache(root, entryDir, openCacheBudget(snap.cfg))
		return targetPath, false, nil
	}

	if snap.media == nil {
		return "", false, errors.New("未启用 Telegram MTProto 引擎，无法下载该文件")
	}
	return "", false, errors.New("文件缺少 Telegram 消息标识，无法下载")
}

func openCacheBudget(cfg *config.Config) int64 {
	budget := int64(defaultOpenCacheLimit)
	if cfg != nil && cfg.Server.MediaCacheMaxMiB > 0 {
		if m := int64(cfg.Server.MediaCacheMaxMiB) * miBBytes; m > budget {
			budget = m
		}
	}
	return budget
}

func writeFileAtomically(dir, target string, data []byte) error {
	tmp, err := os.CreateTemp(dir, ".open-*.part")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	ok := false
	defer func() {
		if !ok {
			_ = os.Remove(tmpPath)
		}
	}()
	if len(data) > 0 {
		if _, err := tmp.Write(data); err != nil {
			_ = tmp.Close()
			return err
		}
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := replaceFile(tmpPath, target); err != nil {
		return err
	}
	sysopen.MarkFileFromInternet(target)
	ok = true
	return nil
}

func streamToFileAtomically(ctx context.Context, dir, target string, src io.Reader) error {
	tmp, err := os.CreateTemp(dir, ".open-*.part")
	if err != nil {
		return fmt.Errorf("创建本地临时文件失败: %w", err)
	}
	tmpPath := tmp.Name()
	ok := false
	defer func() {
		if !ok {
			_ = os.Remove(tmpPath)
		}
	}()

	buf := make([]byte, 256*1024)
	for {
		if err := ctx.Err(); err != nil {
			_ = tmp.Close()
			return err
		}
		n, rerr := src.Read(buf)
		if n > 0 {
			if _, werr := tmp.Write(buf[:n]); werr != nil {
				_ = tmp.Close()
				return fmt.Errorf("写入本地缓存文件失败: %w", werr)
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			_ = tmp.Close()
			return fmt.Errorf("读取文件内容失败: %w", rerr)
		}
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("保存本地缓存文件失败: %w", err)
	}
	if err := replaceFile(tmpPath, target); err != nil {
		return fmt.Errorf("落盘本地缓存文件失败: %w", err)
	}
	sysopen.MarkFileFromInternet(target)
	ok = true
	return nil
}

func replaceFile(src, dst string) error {
	if err := os.Rename(src, dst); err == nil {
		return nil
	}
	_ = os.Remove(dst)
	return os.Rename(src, dst)
}

func (s *Server) handlePickFile(mode HandlerMode) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if mode != ModeInternal || !s.desktopApp {
			writeErr(w, http.StatusForbidden, "仅允许在桌面客户端窗口内调用文件选择框")
			return
		}
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		if s.pickFileFn == nil {
			writeErr(w, http.StatusServiceUnavailable, "当前运行环境不支持原生文件选择器")
			return
		}
		var req struct {
			Title string `json:"title"`
		}
		_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req)
		title := strings.TrimSpace(req.Title)
		if title == "" {
			title = "选择外部播放器"
		}
		selected, err := s.pickFileFn(r.Context(), title)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"path": strings.TrimSpace(selected)})
	}
}
