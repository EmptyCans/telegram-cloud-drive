package webui

import (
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
var staticAssets embed.FS

type TransferState struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Size     int64  `json:"size"`
	Uploaded int64  `json:"uploaded"`
	Status   string `json:"status"` // uploading | registering | done | error
	Error    string `json:"error,omitempty"`
}

type Server struct {
	cfg    *config.Config
	store  *store.Store
	cloud  *cloud.Client
	syncer *syncer.Syncer
	media  dav.MediaBackend

	txMu      sync.RWMutex
	transfers map[string]*TransferState
}

func NewServer(cfg *config.Config, st *store.Store, cl *cloud.Client, sy *syncer.Syncer, media dav.MediaBackend) *Server {
	return &Server{
		cfg:       cfg,
		store:     st,
		cloud:     cl,
		syncer:    sy,
		media:     media,
		transfers: make(map[string]*TransferState),
	}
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
	mux.HandleFunc("/api/status", s.handleStatus)
	mux.HandleFunc("/api/sync", s.handleSync)
	mux.HandleFunc("/api/entries", s.handleEntries)
	mux.HandleFunc("/api/entries/", s.handleEntryByID)
	mux.HandleFunc("/api/folders", s.handleFolders)
	mux.HandleFunc("/api/upload", s.handleUpload)
	mux.HandleFunc("/api/transfers", s.handleTransfers)

	sub, err := fs.Sub(staticAssets, "static")
	if err != nil {
		panic(err)
	}
	mux.Handle("/", http.FileServer(http.FS(sub)))
	return mux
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
		"cloud_url":      s.cfg.Cloud.BaseURL,
		"listen":         s.cfg.Server.Listen,
		"webdav_url":     "http://" + s.cfg.Server.Listen + "/dav/",
		"mtproto_ready":  s.media != nil,
		"channel_bound":  channelBound,
		"sync":           state,
		"stats":          stats,
		"proxy_enabled":  effectiveProxy != "",
		"proxy_url":      effectiveProxy,
		"proxy_source":   proxySource,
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
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if q != "" {
		items, err := s.store.Search(r.Context(), q, 200)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"entries": nonNilSlice(items)})
		return
	}
	rawParent := strings.TrimSpace(r.URL.Query().Get("parent"))
	var parentID *string
	var breadcrumbs []map[string]string
	if rawParent != "" {
		parentID = &rawParent
		cur := rawParent
		for depth := 0; depth < 64 && cur != ""; depth++ {
			e, err := s.store.GetByID(r.Context(), cur)
			if err != nil {
				break
			}
			breadcrumbs = append(breadcrumbs, map[string]string{"id": e.ID, "name": e.Name})
			if e.ParentID == nil {
				break
			}
			cur = *e.ParentID
		}
		for i, j := 0, len(breadcrumbs)-1; i < j; i, j = i+1, j-1 {
			breadcrumbs[i], breadcrumbs[j] = breadcrumbs[j], breadcrumbs[i]
		}
	}
	items, err := s.store.ListChildren(r.Context(), parentID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if breadcrumbs == nil {
		breadcrumbs = []map[string]string{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"entries":     nonNilSlice(items),
		"breadcrumbs": breadcrumbs,
	})
}

func (s *Server) handleFolders(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var body struct {
		Parent *string `json:"parent"`
		Name   string  `json:"name"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "无效的 JSON 参数")
		return
	}
	created, err := s.cloud.CreateFolder(r.Context(), body.Parent, body.Name)
	if err != nil {
		writeCloudError(w, err)
		return
	}
	_, _ = s.syncer.SyncOnce(r.Context())
	writeJSON(w, http.StatusCreated, created)
}

func (s *Server) handleEntryByID(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/api/entries/")
	if id == "" || strings.Contains(id, "/") {
		writeErr(w, http.StatusNotFound, "invalid entry id")
		return
	}
	switch r.Method {
	case http.MethodDelete:
		entry, _ := s.store.GetByID(r.Context(), id)
		res, err := s.cloud.DeleteEntry(r.Context(), id)
		if err != nil {
			writeCloudError(w, err)
			return
		}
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
		writeJSON(w, http.StatusOK, res)

	case http.MethodPatch:
		var body struct {
			Name   *string `json:"name"`
			Parent *string `json:"parent"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&body); err != nil {
			writeErr(w, http.StatusBadRequest, "无效的 JSON 参数")
			return
		}
		if body.Name != nil {
			if err := s.cloud.RenameEntry(r.Context(), id, *body.Name); err != nil {
				writeCloudError(w, err)
				return
			}
		} else if body.Parent != nil {
			parent := body.Parent
			if *parent == "" {
				parent = nil
			}
			if err := s.cloud.MoveEntry(r.Context(), id, parent); err != nil {
				writeCloudError(w, err)
				return
			}
		} else {
			writeErr(w, http.StatusBadRequest, "缺少 name 或 parent 字段")
			return
		}
		_, _ = s.syncer.SyncOnce(r.Context())
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})

	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	if s.media == nil {
		writeErr(w, http.StatusServiceUnavailable, "未启用 Telegram MTProto 引擎，请检查 config.toml 中的 [telegram] 配置")
		return
	}

	rawParent := strings.TrimSpace(r.URL.Query().Get("parent"))
	var parentID *string
	if rawParent != "" {
		parentID = &rawParent
	}
	name := strings.TrimSpace(r.URL.Query().Get("name"))
	overwrite := r.URL.Query().Get("overwrite") == "1"
	autoRename := r.URL.Query().Get("auto_rename") != "0"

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
	if strings.HasPrefix(strings.ToLower(r.Header.Get("Content-Type")), "multipart/form-data") {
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
	metaBytes, _ := json.Marshal(map[string]any{"sha256": upRes.SHA256})
	req := cloud.RegisterRequest{
		Parent:      parentID,
		Name:        name,
		Mime:        upRes.Mime,
		Size:        upRes.Size,
		StorageMode: "mtproto",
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
	disposition := "inline"
	if r.URL.Query().Get("download") == "1" {
		disposition = "attachment"
	}
	encodedName := url.PathEscape(entry.Name)
	w.Header().Set("Content-Type", ctype)
	w.Header().Set("Content-Disposition", fmt.Sprintf("%s; filename*=UTF-8''%s", disposition, encodedName))
	w.Header().Set("ETag", fmt.Sprintf(`"%s-%d"`, entry.ID, entry.SyncSeq))
	w.Header().Set("Cache-Control", "private, no-cache")

	http.ServeContent(w, r, entry.Name, entry.CreatedTime(), reader)
}

type nopReadSeekCloser struct {
	io.ReadSeeker
}

func (nopReadSeekCloser) Close() error { return nil }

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

func nonNilSlice(items []store.Entry) []store.Entry {
	if items == nil {
		return []store.Entry{}
	}
	return items
}
