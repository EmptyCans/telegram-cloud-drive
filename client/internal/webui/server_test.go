package webui

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/innboom/telegram-cloud-drive/client/internal/cloud"
	"github.com/innboom/telegram-cloud-drive/client/internal/config"
	"github.com/innboom/telegram-cloud-drive/client/internal/store"
	"github.com/innboom/telegram-cloud-drive/client/internal/syncer"
	"github.com/innboom/telegram-cloud-drive/client/internal/tg"
)

type mockMedia struct {
	mu      sync.Mutex
	nextMsg int
	files   map[int][]byte
	deleted []int
}

func newMockMedia() *mockMedia {
	return &mockMedia{nextMsg: 1000, files: make(map[int][]byte)}
}

func (m *mockMedia) UploadStream(_ context.Context, chatID int64, _, mimeType string, r io.Reader, _ int64, cb func(int64, int64)) (*tg.UploadResult, error) {
	data, err := io.ReadAll(r)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(data)
	m.mu.Lock()
	m.nextMsg++
	msgID := m.nextMsg
	m.files[msgID] = data
	m.mu.Unlock()
	if cb != nil {
		cb(int64(len(data)), int64(len(data)))
	}
	return &tg.UploadResult{
		ChatID:    chatID,
		MessageID: msgID,
		Size:      int64(len(data)),
		Mime:      mimeType,
		SHA256:    hex.EncodeToString(sum[:]),
	}, nil
}

func (m *mockMedia) OpenStream(ctx context.Context, _ int64, messageID int, _ int64) (*tg.StreamReader, int64, error) {
	m.mu.Lock()
	data, ok := m.files[messageID]
	m.mu.Unlock()
	if !ok {
		return nil, 0, fmt.Errorf("missing msg %d", messageID)
	}
	fetcher := func(_ context.Context, offset int64, limit int) ([]byte, error) {
		if offset >= int64(len(data)) {
			return nil, nil
		}
		end := offset + int64(limit)
		if end > int64(len(data)) {
			end = int64(len(data))
		}
		cp := make([]byte, end-offset)
		copy(cp, data[offset:end])
		return cp, nil
	}
	return tg.NewStreamReader(ctx, int64(len(data)), 256, 4, fetcher), int64(len(data)), nil
}

func (m *mockMedia) DeleteMessages(_ context.Context, _ int64, ids []int) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, id := range ids {
		delete(m.files, id)
		m.deleted = append(m.deleted, id)
	}
	return nil
}

func (m *mockMedia) FetchThumbnail(_ context.Context, _ int64, messageID int) ([]byte, string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.files[messageID]; !ok {
		return nil, "", tg.ErrNoThumbnail
	}
	// Minimal JPEG header bytes for thumbnail test
	return []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00}, "image/jpeg", nil
}

type mockCloud struct {
	mu      sync.Mutex
	seq     int64
	nextID  int
	entries map[string]store.Entry
}

func newMockCloudServer(t *testing.T) (*httptest.Server, *mockCloud) {
	t.Helper()
	mc := &mockCloud{seq: 1, entries: make(map[string]store.Entry)}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mc.mu.Lock()
		defer mc.mu.Unlock()
		switch {
		case r.URL.Path == "/api/config" && r.Method == http.MethodGet:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"title":        "云盘",
				"description":  "Test Drive",
				"maxUploadMiB": 20,
			})
		case r.URL.Path == "/api/sync" && r.Method == http.MethodGet:
			sinceSeq, _ := strconv.ParseInt(r.URL.Query().Get("since_seq"), 10, 64)
			var out []store.Entry
			for _, e := range mc.entries {
				if e.SyncSeq > sinceSeq {
					out = append(out, e)
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"entries":     out,
				"head_seq":    mc.seq,
				"next_seq":    mc.seq,
				"next_id":     "",
				"has_more":    false,
				"server_time": time.Now().UTC().Format(time.RFC3339Nano),
			})
		case r.URL.Path == "/api/folders" && r.Method == http.MethodPost:
			var body struct {
				Parent *string `json:"parent"`
				Name   string  `json:"name"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mc.seq++
			mc.nextID++
			id := fmt.Sprintf("00000000-0000-0000-0000-%012d", mc.nextID)
			e := store.Entry{
				ID: id, ParentID: body.Parent, Kind: "folder", Name: body.Name,
				Tags: []string{}, StorageMode: "direct", SyncSeq: mc.seq,
				CreatedAt: time.Now().UTC().Format(time.RFC3339Nano),
			}
			mc.entries[id] = e
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{"id": id, "parent_id": body.Parent, "name": body.Name})
		case r.URL.Path == "/api/entries/register" && r.Method == http.MethodPost:
			var body cloud.RegisterRequest
			_ = json.NewDecoder(r.Body).Decode(&body)
			var replaced []cloud.ReplacedRef
			if body.Overwrite {
				now := time.Now().UTC().Format(time.RFC3339Nano)
				for id, existing := range mc.entries {
					sameParent := (existing.ParentID == nil && body.Parent == nil) ||
						(existing.ParentID != nil && body.Parent != nil && *existing.ParentID == *body.Parent)
					if existing.DeletedAt == nil && existing.Kind == "file" && existing.Name == body.Name && sameParent {
						mc.seq++
						existing.DeletedAt = &now
						existing.SyncSeq = mc.seq
						mc.entries[id] = existing
						replaced = append(replaced, cloud.ReplacedRef{
							ID:                existing.ID,
							TelegramChatID:    existing.TelegramChatID,
							TelegramMessageID: existing.TelegramMessageID,
						})
					}
				}
			}
			mc.seq++
			mc.nextID++
			id := fmt.Sprintf("00000000-0000-0000-0000-%012d", mc.nextID)
			size := body.Size
			mime := body.Mime
			cid := body.TelegramChatID
			mid := body.TelegramMessageID
			e := store.Entry{
				ID: id, ParentID: body.Parent, Kind: "file", Name: body.Name, Mime: &mime, Size: &size,
				TelegramChatID: &cid, TelegramMessageID: &mid, Tags: []string{},
				StorageMode: body.StorageMode, StorageMeta: body.StorageMeta, SyncSeq: mc.seq,
				CreatedAt: time.Now().UTC().Format(time.RFC3339Nano),
			}
			mc.entries[id] = e
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(cloud.RegisterResponse{Entry: e, Replaced: replaced})
		case r.Method == http.MethodPatch:
			id := r.URL.Path[len("/api/entries/"):]
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			e := mc.entries[id]
			mc.seq++
			if name, ok := body["name"].(string); ok {
				e.Name = name
			}
			if parentVal, ok := body["parent"]; ok {
				if parentVal == nil {
					e.ParentID = nil
				} else if s, ok := parentVal.(string); ok {
					e.ParentID = &s
				}
			}
			e.SyncSeq = mc.seq
			mc.entries[id] = e
			_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
		case r.Method == http.MethodDelete:
			targetID := r.URL.Path[len("/api/entries/"):]
			toDelete := map[string]bool{targetID: true}
			changed := true
			for changed {
				changed = false
				for id, existing := range mc.entries {
					if !toDelete[id] && existing.DeletedAt == nil && existing.ParentID != nil && toDelete[*existing.ParentID] {
						toDelete[id] = true
						changed = true
					}
				}
			}
			now := time.Now().UTC().Format(time.RFC3339Nano)
			removed := 0
			for id := range toDelete {
				if e, ok := mc.entries[id]; ok && e.DeletedAt == nil {
					mc.seq++
					e.DeletedAt = &now
					e.SyncSeq = mc.seq
					mc.entries[id] = e
					removed++
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]int{"removed": removed})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	return srv, mc
}

func TestLocalWebDAVAndStreamRange(t *testing.T) {
	cloudSrv, _ := newMockCloudServer(t)
	defer cloudSrv.Close()

	dir := t.TempDir()
	cfg := &config.Config{
		DataDir:  dir,
		Cloud:    config.CloudConfig{BaseURL: cloudSrv.URL, AdminToken: "test-token-12345"},
		Telegram: config.TelegramConfig{StorageChatID: -1001234567890},
		Server:   config.ServerConfig{Listen: "127.0.0.1:8788"},
		Sync:     config.SyncConfig{PageSize: 100},
	}
	st, err := store.Open(filepath.Join(dir, "mirror.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	cl := cloud.New(cfg.Cloud.BaseURL, cfg.Cloud.AdminToken)
	sy := syncer.New(cl, st, 100)
	media := newMockMedia()
	srv := NewServer(cfg, st, cl, sy, media)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Unified public/ admin.html loads at / and /api/config exposes localClient: true
	resp, err := http.Get(ts.URL + "/")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("GET /: status=%v err=%v", resp, err)
	}
	rootHTML, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if !bytes.Contains(rootHTML, []byte("admin-page")) && !bytes.Contains(rootHTML, []byte("Telegram Cloud Drive")) {
		t.Fatalf("unexpected root HTML")
	}

	cfgResp, err := http.Get(ts.URL + "/api/config")
	if err != nil || cfgResp.StatusCode != 200 {
		t.Fatalf("GET /api/config failed: %v", err)
	}
	var cfgPayload map[string]any
	_ = json.NewDecoder(cfgResp.Body).Decode(&cfgPayload)
	cfgResp.Body.Close()
	if cfgPayload["localClient"] != true || cfgPayload["maxLocalUploadMiB"] != float64(2000) {
		t.Fatalf("unexpected /api/config payload: %+v", cfgPayload)
	}

	// 2. WebDAV MKCOL /dav/Movies
	req, _ := http.NewRequest("MKCOL", ts.URL+"/dav/Movies", nil)
	resp, err = http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != 201 {
		t.Fatalf("MKCOL /dav/Movies failed: status=%d err=%v", resp.StatusCode, err)
	}
	resp.Body.Close()

	// 3. WebDAV PUT /dav/Movies/sample.bin (4096 bytes)
	payload := make([]byte, 4096)
	for i := range payload {
		payload[i] = byte((i*17 + 3) % 251)
	}
	req, _ = http.NewRequest(http.MethodPut, ts.URL+"/dav/Movies/sample.bin", bytes.NewReader(payload))
	resp, err = http.DefaultClient.Do(req)
	if err != nil || (resp.StatusCode != 201 && resp.StatusCode != 204) {
		t.Fatalf("PUT failed: status=%d err=%v", resp.StatusCode, err)
	}
	resp.Body.Close()

	// 4. WebDAV GET with Range: bytes=500-999 -> 206 Partial Content
	req, _ = http.NewRequest(http.MethodGet, ts.URL+"/dav/Movies/sample.bin", nil)
	req.Header.Set("Range", "bytes=500-999")
	resp, err = http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusPartialContent {
		t.Fatalf("WebDAV Range GET failed: status=%d err=%v", resp.StatusCode, err)
	}
	chunk, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if !bytes.Equal(chunk, payload[500:1000]) {
		t.Fatalf("WebDAV Range payload mismatch: got %d bytes", len(chunk))
	}

	// 5. /stream/<id> and /api/entries/<id>/download with Range: bytes=3000-3500 -> 206 Partial Content
	resolved, err := st.ResolvePath(context.Background(), "/Movies/sample.bin")
	if err != nil || !resolved.Exists {
		t.Fatalf("ResolvePath failed: %v", err)
	}
	req, _ = http.NewRequest(http.MethodGet, ts.URL+"/stream/"+resolved.Entry.ID, nil)
	req.Header.Set("Range", "bytes=3000-3500")
	resp, err = http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusPartialContent {
		t.Fatalf("/stream Range GET failed: status=%d err=%v", resp.StatusCode, err)
	}
	chunk2, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if !bytes.Equal(chunk2, payload[3000:3501]) {
		t.Fatalf("/stream Range payload mismatch")
	}

	headReq, _ := http.NewRequest(http.MethodHead, ts.URL+"/api/entries/"+resolved.Entry.ID+"/download", nil)
	headResp, err := http.DefaultClient.Do(headReq)
	if err != nil || headResp.StatusCode != 200 || headResp.Header.Get("X-Local-Stream") == "" {
		t.Fatalf("HEAD /api/entries/<id>/download failed: status=%v x-local-stream=%q err=%v",
			headResp.StatusCode, headResp.Header.Get("X-Local-Stream"), err)
	}
	headResp.Body.Close()

	// 5b. /api/folders and /api/entries query compatibility
	foldersResp, err := http.Get(ts.URL + "/api/folders")
	if err != nil || foldersResp.StatusCode != 200 {
		t.Fatalf("GET /api/folders failed: %v", err)
	}
	var foldersOut struct {
		Folders []map[string]any `json:"folders"`
	}
	_ = json.NewDecoder(foldersResp.Body).Decode(&foldersOut)
	foldersResp.Body.Close()
	if len(foldersOut.Folders) != 1 || foldersOut.Folders[0]["name"] != "Movies" {
		t.Fatalf("unexpected /api/folders: %+v", foldersOut.Folders)
	}

	entriesResp, err := http.Get(ts.URL + "/api/entries?q=sample&recursive=1&sort=size-desc")
	if err != nil || entriesResp.StatusCode != 200 {
		t.Fatalf("GET /api/entries failed: %v", err)
	}
	var entriesOut struct {
		Entries []store.Entry `json:"entries"`
		HasMore bool          `json:"hasMore"`
	}
	_ = json.NewDecoder(entriesResp.Body).Decode(&entriesOut)
	entriesResp.Body.Close()
	if len(entriesOut.Entries) != 1 || entriesOut.Entries[0].Name != "sample.bin" {
		t.Fatalf("unexpected /api/entries recursive search: %+v", entriesOut.Entries)
	}

	// 6. WebDAV MOVE (rename) & DELETE
	req, _ = http.NewRequest("MOVE", ts.URL+"/dav/Movies/sample.bin", nil)
	req.Header.Set("Destination", ts.URL+"/dav/Movies/renamed.bin")
	resp, err = http.DefaultClient.Do(req)
	if err != nil || (resp.StatusCode != 201 && resp.StatusCode != 204) {
		t.Fatalf("MOVE failed: status=%d err=%v", resp.StatusCode, err)
	}
	resp.Body.Close()

	req, _ = http.NewRequest(http.MethodDelete, ts.URL+"/dav/Movies/renamed.bin", nil)
	resp, err = http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != 204 {
		t.Fatalf("DELETE failed: status=%d err=%v", resp.StatusCode, err)
	}
	resp.Body.Close()

	media.mu.Lock()
	deletedCount := len(media.deleted)
	media.mu.Unlock()
	if deletedCount != 1 {
		t.Fatalf("expected 1 deleted Telegram message, got %d", deletedCount)
	}
}

func TestLocalConfigAPIAndModeGating(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.toml")
	cfg, _, err := config.LoadOrDefault(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	cfg.Cloud.BaseURL = "https://drive.example.com"
	cfg.Cloud.AdminToken = "super-secret-token"
	cfg.Telegram.APIID = 12345
	cfg.Telegram.APIHash = "hash-secret-value"
	cfg.Telegram.BotToken = "12345:bot-secret-token"
	cfg.Telegram.StorageChatID = -1001234567890
	cfg.Normalize()

	st, err := store.Open(filepath.Join(dir, "mirror.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	srv := NewServer(cfg, st, nil, nil, nil, Options{
		DesktopApp:    true,
		InternalToken: "desktop-secret-123",
	})

	intHandler := srv.HandlerWithMode(ModeInternal)
	extHandler := srv.HandlerWithMode(ModeExternal)

	// 1. Non-loopback remote on ModeExternal cannot read /api/local/config.
	req := httptest.NewRequest(http.MethodGet, "/api/local/config", nil)
	req.RemoteAddr = "192.168.1.50:54321"
	rec := httptest.NewRecorder()
	extHandler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-loopback /api/local/config, got %d", rec.Code)
	}

	// 2. GET /api/local/config masks secrets and never returns raw secrets.
	req = httptest.NewRequest(http.MethodGet, "/api/local/config", nil)
	req.Header.Set("X-Desktop-Token", "desktop-secret-123")
	rec = httptest.NewRecorder()
	intHandler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on internal GET /api/local/config, got %d", rec.Code)
	}
	body := rec.Body.String()
	if bytes.Contains([]byte(body), []byte("super-secret-token")) || bytes.Contains([]byte(body), []byte("bot-secret-token")) {
		t.Fatalf("GET /api/local/config leaked plaintext secret: %s", body)
	}

	// 3. PUT /api/local/config with empty secret fields preserves existing secrets and toggles enable_web_ui=false.
	patch := `{
		"cloud": {"base_url": "https://drive.example.com", "admin_token": ""},
		"proxy": {"mode": "direct"},
		"server": {"enable_web_ui": false, "enable_webdav": false}
	}`
	req = httptest.NewRequest(http.MethodPut, "/api/local/config", bytes.NewBufferString(patch))
	req.Header.Set("X-Desktop-Token", "desktop-secret-123")
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	intHandler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT /api/local/config failed: status=%d body=%s", rec.Code, rec.Body.String())
	}

	reloaded, err := config.Load(cfgPath)
	if err != nil {
		t.Fatalf("Load saved config failed: %v", err)
	}
	if reloaded.Cloud.AdminToken != "super-secret-token" || reloaded.Telegram.BotToken != "12345:bot-secret-token" {
		t.Fatalf("expected existing secrets preserved, got cloud=%q bot=%q", reloaded.Cloud.AdminToken, reloaded.Telegram.BotToken)
	}
	if reloaded.Proxy.URL != "direct" || reloaded.Server.WebUIEnabled() || reloaded.Server.WebDAVEnabled() {
		t.Fatalf("unexpected saved flags: proxy=%q webUI=%v webDAV=%v", reloaded.Proxy.URL, reloaded.Server.WebUIEnabled(), reloaded.Server.WebDAVEnabled())
	}

	// 4. External handler now blocks /, /api/config, /dav/, and /stream/, while internal handler still serves /.
	for _, path := range []string{"/", "/api/config", "/dav/", "/stream/abc"} {
		r := httptest.NewRequest(http.MethodGet, path, nil)
		r.RemoteAddr = "127.0.0.1:50000"
		w := httptest.NewRecorder()
		extHandler.ServeHTTP(w, r)
		if w.Code != http.StatusForbidden {
			t.Fatalf("expected external %s -> 403 when disabled, got %d", path, w.Code)
		}
	}

	r := httptest.NewRequest(http.MethodGet, "/", nil)
	r.Header.Set("X-Desktop-Token", "desktop-secret-123")
	w := httptest.NewRecorder()
	intHandler.ServeHTTP(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("expected internal / -> 200 even when external UI disabled, got %d", w.Code)
	}

	// 5. Internal preview with thumb=1 uses cookie auth, fetches Telegram thumbnail, and caches to disk.
	size := int64(2048)
	mimeType := "image/png"
	chatStr := "-1001234567890"
	msgStr := "1001"
	media := newMockMedia()
	media.files[1001] = make([]byte, 2048)
	if err := st.ApplySyncBatch(context.Background(), []store.Entry{{
		ID:                "11111111-1111-1111-1111-111111111111",
		Kind:              "file",
		Name:              "photo.png",
		Mime:              &mimeType,
		Size:              &size,
		TelegramChatID:    &chatStr,
		TelegramMessageID: &msgStr,
		StorageMode:       "direct",
		Tags:              []string{},
		SyncSeq:           5,
		CreatedAt:         time.Now().UTC().Format(time.RFC3339Nano),
	}}, 5, "", 5, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}
	srv.UpdateRuntime(reloaded, nil, nil, media)

	// Without cookie -> 403
	unauthThumb := httptest.NewRequest(http.MethodGet, "/api/entries/11111111-1111-1111-1111-111111111111/preview?thumb=1", nil)
	unauthW := httptest.NewRecorder()
	intHandler.ServeHTTP(unauthW, unauthThumb)
	if unauthW.Code != http.StatusForbidden {
		t.Fatalf("expected 403 without desktop cookie, got %d", unauthW.Code)
	}

	// With desktop cookie -> 200 image/jpeg + disk cache written
	authThumb := httptest.NewRequest(http.MethodGet, "/api/entries/11111111-1111-1111-1111-111111111111/preview?thumb=1", nil)
	authThumb.AddCookie(&http.Cookie{Name: desktopTokenCookie, Value: "desktop-secret-123"})
	authW := httptest.NewRecorder()
	intHandler.ServeHTTP(authW, authThumb)
	if authW.Code != http.StatusOK || authW.Header().Get("Content-Type") != "image/jpeg" {
		t.Fatalf("expected 200 image/jpeg thumbnail, got status=%d ct=%q", authW.Code, authW.Header().Get("Content-Type"))
	}
	// Delete backend message to prove second request is served from local disk cache!
	_ = media.DeleteMessages(context.Background(), -1001234567890, []int{1001})
	cachedW := httptest.NewRecorder()
	intHandler.ServeHTTP(cachedW, authThumb)
	if cachedW.Code != http.StatusOK || cachedW.Body.Len() == 0 {
		t.Fatalf("expected cached 200 thumbnail from disk, got status=%d len=%d", cachedW.Code, cachedW.Body.Len())
	}

	// 6. Early ETag 304 short-circuit on both thumb and full preview without hitting backend.
	etagReq := httptest.NewRequest(http.MethodGet, "/api/entries/11111111-1111-1111-1111-111111111111/preview?thumb=1", nil)
	etagReq.AddCookie(&http.Cookie{Name: desktopTokenCookie, Value: "desktop-secret-123"})
	etagReq.Header.Set("If-None-Match", cachedW.Header().Get("ETag"))
	etagW := httptest.NewRecorder()
	intHandler.ServeHTTP(etagW, etagReq)
	if etagW.Code != http.StatusNotModified {
		t.Fatalf("expected 304 Not Modified on matching thumb ETag, got %d", etagW.Code)
	}

	mediaEtagReq := httptest.NewRequest(http.MethodGet, "/api/entries/11111111-1111-1111-1111-111111111111/preview", nil)
	mediaEtagReq.AddCookie(&http.Cookie{Name: desktopTokenCookie, Value: "desktop-secret-123"})
	mediaEtagReq.Header.Set("If-None-Match", `"11111111-1111-1111-1111-111111111111-5"`)
	mediaEtagW := httptest.NewRecorder()
	intHandler.ServeHTTP(mediaEtagW, mediaEtagReq)
	if mediaEtagW.Code != http.StatusNotModified {
		t.Fatalf("expected 304 Not Modified on matching full preview ETag before MTProto, got %d", mediaEtagW.Code)
	}

	// 7. POST /api/local/clear-cache clears disk cache.
	clearReq := httptest.NewRequest(http.MethodPost, "/api/local/clear-cache", nil)
	clearReq.Header.Set("X-Desktop-Token", "desktop-secret-123")
	clearW := httptest.NewRecorder()
	intHandler.ServeHTTP(clearW, clearReq)
	if clearW.Code != http.StatusOK {
		t.Fatalf("expected 200 on POST /api/local/clear-cache, got %d", clearW.Code)
	}

	// 8. Optional prefer_cloud_preview routes <=20 MiB direct previews through cloud Worker & caches to disk.
	cloudPayload := []byte("fake-cloud-edge-image-bytes")
	cloudPreviewSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/entries/11111111-1111-1111-1111-111111111111/preview" {
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(cloudPayload)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer cloudPreviewSrv.Close()

	reloaded.Server.PreferCloudPreview = true
	reloaded.Server.MediaCacheMaxMiB = 50
	srv.UpdateRuntime(reloaded, cloud.New(cloudPreviewSrv.URL, "token-12345"), nil, media)

	cloudReq := httptest.NewRequest(http.MethodGet, "/api/entries/11111111-1111-1111-1111-111111111111/preview", nil)
	cloudReq.AddCookie(&http.Cookie{Name: desktopTokenCookie, Value: "desktop-secret-123"})
	cloudW := httptest.NewRecorder()
	intHandler.ServeHTTP(cloudW, cloudReq)
	if cloudW.Code != http.StatusOK || !bytes.Equal(cloudW.Body.Bytes(), cloudPayload) {
		t.Fatalf("expected cloud preview fast-path payload, got status=%d body=%q", cloudW.Code, cloudW.Body.String())
	}

	// Shut down cloud mock -> second request must still hit local disk LRU cache!
	cloudPreviewSrv.Close()
	cachedFullW := httptest.NewRecorder()
	intHandler.ServeHTTP(cachedFullW, cloudReq)
	if cachedFullW.Code != http.StatusOK || !bytes.Equal(cachedFullW.Body.Bytes(), cloudPayload) {
		t.Fatalf("expected disk LRU cache hit after cloud closed, got status=%d", cachedFullW.Code)
	}
}

func TestWebUIOverwriteAndFolderDeleteReclaimTelegramMessages(t *testing.T) {
	cloudSrv, mc := newMockCloudServer(t)
	defer cloudSrv.Close()

	dir := t.TempDir()
	cfg := &config.Config{
		DataDir:  dir,
		Cloud:    config.CloudConfig{BaseURL: cloudSrv.URL, AdminToken: "test-token-12345"},
		Telegram: config.TelegramConfig{StorageChatID: -1001234567890},
		Server:   config.ServerConfig{Listen: "127.0.0.1:8788"},
		Sync:     config.SyncConfig{PageSize: 100},
	}
	st, err := store.Open(filepath.Join(dir, "mirror.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	cl := cloud.New(cfg.Cloud.BaseURL, cfg.Cloud.AdminToken)
	sy := syncer.New(cl, st, 100)
	media := newMockMedia()
	srv := NewServer(cfg, st, cl, sy, media)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Upload initial file via /api/upload?mode=mtproto -> msg 1001, then overwrite=1 -> msg 1002; msg 1001 must be deleted.
	up1, err := http.Post(ts.URL+"/api/upload?name=video.mp4&mode=mtproto", "application/octet-stream", bytes.NewReader([]byte("v1-payload")))
	if err != nil || up1.StatusCode != http.StatusCreated {
		t.Fatalf("initial /api/upload failed: status=%v err=%v", up1, err)
	}
	up1.Body.Close()

	up2, err := http.Post(ts.URL+"/api/upload?name=video.mp4&mode=mtproto&overwrite=1", "application/octet-stream", bytes.NewReader([]byte("v2-payload")))
	if err != nil || up2.StatusCode != http.StatusCreated {
		t.Fatalf("overwrite /api/upload failed: status=%v err=%v", up2, err)
	}
	up2.Body.Close()

	media.mu.Lock()
	_, msg1001Alive := media.files[1001]
	_, msg1002Alive := media.files[1002]
	media.mu.Unlock()
	if msg1001Alive || !msg1002Alive {
		t.Fatalf("expected msg 1001 reclaimed and msg 1002 retained, got 1001=%v 1002=%v", msg1001Alive, msg1002Alive)
	}

	// 2. Create folder tree and delete the folder via DELETE /api/entries/<folderID>; nested messages must be reclaimed while shared copies survive.
	mkResp, err := http.Post(ts.URL+"/api/folders", "application/json", bytes.NewReader([]byte(`{"name":"Docs"}`)))
	if err != nil || mkResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/folders failed: %v", err)
	}
	var folder struct {
		ID string `json:"id"`
	}
	_ = json.NewDecoder(mkResp.Body).Decode(&folder)
	mkResp.Body.Close()

	for _, name := range []string{"nested-only.pdf", "shared-doc.pdf"} {
		resp, err := http.Post(ts.URL+"/api/upload?parent="+folder.ID+"&name="+name+"&mode=mtproto", "application/octet-stream", bytes.NewReader([]byte("doc-"+name)))
		if err != nil || resp.StatusCode != http.StatusCreated {
			t.Fatalf("upload %s failed: %v", name, err)
		}
		resp.Body.Close()
	}

	// Add an active copy at root sharing msg 1004 ("shared-doc.pdf").
	mc.mu.Lock()
	for _, e := range mc.entries {
		if e.Name == "shared-doc.pdf" && e.DeletedAt == nil {
			mc.seq++
			mc.nextID++
			clone := e
			clone.ID = fmt.Sprintf("00000000-0000-0000-0000-%012d", mc.nextID)
			clone.ParentID = nil
			clone.Name = "shared-root-copy.pdf"
			clone.SyncSeq = mc.seq
			mc.entries[clone.ID] = clone
			break
		}
	}
	mc.mu.Unlock()
	if _, err := sy.SyncOnce(context.Background()); err != nil {
		t.Fatal(err)
	}

	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/entries/"+folder.ID, nil)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil || delResp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE folder failed: status=%v err=%v", delResp, err)
	}
	delResp.Body.Close()

	media.mu.Lock()
	_, msg1003Alive := media.files[1003]
	_, msg1004Alive := media.files[1004]
	media.mu.Unlock()
	if msg1003Alive {
		t.Fatalf("expected nested folder file msg 1003 to be deleted from Telegram")
	}
	if !msg1004Alive {
		t.Fatalf("expected shared ref msg 1004 to be preserved for active root copy")
	}
}

func TestStreamRouteCloudFallbackRewritesPathAndSupportsInternalDownload(t *testing.T) {
	const entryID = "22222222-2222-2222-2222-222222222222"
	cloudBytes := []byte("CLOUD-DIRECT-BINARY-PAYLOAD")
	var lastCloudPath string
	var lastRangeHeader string

	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastCloudPath = r.URL.RequestURI()
		lastRangeHeader = r.Header.Get("Range")
		switch r.URL.Path {
		case "/api/entries/" + entryID + "/preview":
			w.Header().Set("Content-Type", "application/pdf")
			if lastRangeHeader == "bytes=0-4" {
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(cloudBytes[:5])
				return
			}
			_, _ = w.Write(cloudBytes)
		case "/api/entries/" + entryID + "/download":
			w.Header().Set("Content-Type", "application/pdf")
			w.Header().Set("Content-Disposition", `attachment; filename="guide.pdf"`)
			_, _ = w.Write(cloudBytes)
		default:
			// Cloud Worker returns 404 on /stream/...
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer cloudSrv.Close()

	dir := t.TempDir()
	cfg := &config.Config{
		DataDir: dir,
		Cloud:   config.CloudConfig{BaseURL: cloudSrv.URL, AdminToken: "token-12345678"},
		Server: config.ServerConfig{
			Listen:       "127.0.0.1:8788",
			EnableWebUI:  config.BoolPtr(false),
			EnableWebDAV: config.BoolPtr(false),
		},
	}
	cfg.Normalize()

	st, err := store.Open(filepath.Join(dir, "mirror.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	size := int64(len(cloudBytes))
	mimeType := "application/pdf"
	if err := st.ApplySyncBatch(context.Background(), []store.Entry{
		{
			ID:          entryID,
			Kind:        "file",
			Name:        "guide.pdf",
			Mime:        &mimeType,
			Size:        &size,
			Tags:        []string{},
			StorageMode: "direct",
			SyncSeq:     2,
			CreatedAt:   "2026-12-28T00:00:00Z",
		},
	}, 2, "", 2, "2026-12-28T00:00:00Z"); err != nil {
		t.Fatal(err)
	}

	// media is nil (MTProto unconfigured / offline), and external ports are both OFF.
	srv := NewServer(cfg, st, cloud.New(cloudSrv.URL, "token-12345678"), nil, nil, Options{
		DesktopApp:    true,
		InternalToken: "desktop-secret-token",
	})
	intHandler := srv.HandlerWithMode(ModeInternal)
	extHandler := srv.HandlerWithMode(ModeExternal)

	// External /stream/ returns 403 when external WebUI and WebDAV are both off.
	extReq := httptest.NewRequest(http.MethodGet, "/stream/"+entryID+"/guide.pdf?download=1", nil)
	extW := httptest.NewRecorder()
	extHandler.ServeHTTP(extW, extReq)
	if extW.Code != http.StatusForbidden {
		t.Fatalf("expected external /stream/ 403 when external services disabled, got %d", extW.Code)
	}

	// Desktop internal /stream/<id>/<name>?download=1 succeeds and rewrites cloud fallback to /api/entries/<id>/download!
	dlReq := httptest.NewRequest(http.MethodGet, "/stream/"+entryID+"/guide.pdf?download=1", nil)
	dlReq.AddCookie(&http.Cookie{Name: desktopTokenCookie, Value: "desktop-secret-token"})
	dlW := httptest.NewRecorder()
	intHandler.ServeHTTP(dlW, dlReq)
	if dlW.Code != http.StatusOK || !bytes.Equal(dlW.Body.Bytes(), cloudBytes) {
		t.Fatalf("expected internal /stream/ download fallback 200, got status=%d body=%q", dlW.Code, dlW.Body.String())
	}
	if lastCloudPath != "/api/entries/"+entryID+"/download" {
		t.Fatalf("expected rewritten cloud path /api/entries/%s/download, got %q", entryID, lastCloudPath)
	}

	// Inline /stream/<id>/<name> with Range header rewrites to /api/entries/<id>/preview and forwards Range!
	rangeReq := httptest.NewRequest(http.MethodGet, "/stream/"+entryID+"/guide.pdf", nil)
	rangeReq.Header.Set("Range", "bytes=0-4")
	rangeReq.AddCookie(&http.Cookie{Name: desktopTokenCookie, Value: "desktop-secret-token"})
	rangeW := httptest.NewRecorder()
	intHandler.ServeHTTP(rangeW, rangeReq)
	if rangeW.Code != http.StatusPartialContent || !bytes.Equal(rangeW.Body.Bytes(), cloudBytes[:5]) {
		t.Fatalf("expected 206 partial content on inline /stream/ fallback, got status=%d body=%q", rangeW.Code, rangeW.Body.String())
	}
	if lastCloudPath != "/api/entries/"+entryID+"/preview" {
		t.Fatalf("expected rewritten cloud path /api/entries/%s/preview, got %q", entryID, lastCloudPath)
	}
}

func TestModeExternalSameOriginCSRFAndSecurityHeaders(t *testing.T) {
	cloudSrv, _ := newMockCloudServer(t)
	defer cloudSrv.Close()

	dir := t.TempDir()
	cfg := &config.Config{
		DataDir: dir,
		Cloud:   config.CloudConfig{BaseURL: cloudSrv.URL, AdminToken: "token-12345678"},
		Server:  config.ServerConfig{Listen: "127.0.0.1:8788"},
	}
	cfg.Normalize()
	st, err := store.Open(filepath.Join(dir, "mirror.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	cl := cloud.New(cfg.Cloud.BaseURL, cfg.Cloud.AdminToken)
	sy := syncer.New(cl, st, 100)
	srv := NewServer(cfg, st, cl, sy, nil)
	extHandler := srv.HandlerWithMode(ModeExternal)

	// 1. HTML entry points on ModeExternal emit clickjacking & MIME-sniffing protection headers.
	getRoot := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8788/", nil)
	rootW := httptest.NewRecorder()
	extHandler.ServeHTTP(rootW, getRoot)
	if rootW.Code != http.StatusOK {
		t.Fatalf("GET / status=%d", rootW.Code)
	}
	if rootW.Header().Get("X-Frame-Options") != "SAMEORIGIN" || rootW.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing security headers on local HTML response: %+v", rootW.Header())
	}

	// 2. Cross-site / cross-port / null-Origin state-changing POSTs are blocked with 403.
	blockedCases := []struct {
		name         string
		origin       string
		secFetchSite string
	}{
		{name: "external site Origin", origin: "https://evil.example", secFetchSite: "cross-site"},
		{name: "sandboxed iframe null Origin", origin: "null", secFetchSite: "cross-site"},
		{name: "cross-port localhost Origin", origin: "http://127.0.0.1:3000", secFetchSite: "same-site"},
		{name: "Sec-Fetch-Site cross-site without Origin", origin: "", secFetchSite: "cross-site"},
	}
	for _, tc := range blockedCases {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8788/api/sync?full=1", nil)
		req.RemoteAddr = "127.0.0.1:51234"
		if tc.origin != "" {
			req.Header.Set("Origin", tc.origin)
		}
		if tc.secFetchSite != "" {
			req.Header.Set("Sec-Fetch-Site", tc.secFetchSite)
		}
		w := httptest.NewRecorder()
		extHandler.ServeHTTP(w, req)
		if w.Code != http.StatusForbidden {
			t.Fatalf("case %q: expected 403 CSRF rejection, got %d (%s)", tc.name, w.Code, w.Body.String())
		}
	}

	// 3. Same-origin browser POST and non-browser CLI POST succeed with 200.
	sameOriginReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8788/api/sync", nil)
	sameOriginReq.RemoteAddr = "127.0.0.1:51234"
	sameOriginReq.Header.Set("Origin", "http://127.0.0.1:8788")
	sameOriginReq.Header.Set("Sec-Fetch-Site", "same-origin")
	sameW := httptest.NewRecorder()
	extHandler.ServeHTTP(sameW, sameOriginReq)
	if sameW.Code != http.StatusOK {
		t.Fatalf("expected same-origin POST /api/sync 200, got %d (%s)", sameW.Code, sameW.Body.String())
	}

	cliReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8788/api/sync", nil)
	cliReq.RemoteAddr = "127.0.0.1:51234"
	cliW := httptest.NewRecorder()
	extHandler.ServeHTTP(cliW, cliReq)
	if cliW.Code != http.StatusOK {
		t.Fatalf("expected local CLI POST /api/sync 200, got %d (%s)", cliW.Code, cliW.Body.String())
	}
}

func TestModeExternalLANPasswordSessionAndStreamTokens(t *testing.T) {
	cloudSrv, _ := newMockCloudServer(t)
	defer cloudSrv.Close()

	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.toml")
	cfg := &config.Config{
		DataDir:    dir,
		ConfigPath: cfgPath,
		Cloud:      config.CloudConfig{BaseURL: cloudSrv.URL, AdminToken: "token-12345678"},
		Telegram: config.TelegramConfig{
			APIID:         12345,
			APIHash:       "api-hash-test",
			BotToken:      "123456:bot-token-test",
			StorageChatID: -1001234567890,
		},
		Server: config.ServerConfig{Listen: "0.0.0.0:8788"},
	}
	cfg.Normalize()

	st, err := store.Open(filepath.Join(dir, "mirror.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	const entryID = "22222222-2222-2222-2222-222222222222"
	media := newMockMedia()
	videoBytes := []byte("0123456789ABCDEF-LAN-VIDEO")
	media.files[2001] = videoBytes
	size := int64(len(videoBytes))
	mimeType := "video/mp4"
	chatStr := "-1001234567890"
	msgStr := "2001"
	if err := st.ApplySyncBatch(context.Background(), []store.Entry{{
		ID:                entryID,
		Kind:              "file",
		Name:              "movie.mp4",
		Mime:              &mimeType,
		Size:              &size,
		TelegramChatID:    &chatStr,
		TelegramMessageID: &msgStr,
		Tags:              []string{},
		StorageMode:       "mtproto",
		SyncSeq:           1,
		CreatedAt:         "2026-12-29T00:00:00Z",
	}}, 1, "", 1, "2026-12-29T00:00:00Z"); err != nil {
		t.Fatal(err)
	}

	cl := cloud.New(cfg.Cloud.BaseURL, cfg.Cloud.AdminToken)
	sy := syncer.New(cl, st, 100)
	srv := NewServer(cfg, st, cl, sy, media, Options{
		DesktopApp:    true,
		InternalToken: "desktop-internal-secret",
	})
	extHandler := srv.HandlerWithMode(ModeExternal)
	intHandler := srv.HandlerWithMode(ModeInternal)

	// 1. Without web_ui_password: loopback remains passwordless, while non-loopback LAN is fail-closed.
	loopEntries := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8788/api/entries", nil)
	loopEntries.RemoteAddr = "127.0.0.1:50001"
	loopW := httptest.NewRecorder()
	extHandler.ServeHTTP(loopW, loopEntries)
	if loopW.Code != http.StatusOK {
		t.Fatalf("expected loopback passwordless GET /api/entries -> 200, got %d", loopW.Code)
	}

	lanCfgReq := httptest.NewRequest(http.MethodGet, "http://192.168.1.10:8788/api/config", nil)
	lanCfgReq.RemoteAddr = "192.168.1.60:51000"
	lanCfgW := httptest.NewRecorder()
	extHandler.ServeHTTP(lanCfgW, lanCfgReq)
	if lanCfgW.Code != http.StatusOK {
		t.Fatalf("expected LAN bootstrap GET /api/config -> 200, got %d", lanCfgW.Code)
	}
	var lanBootstrap map[string]any
	_ = json.Unmarshal(lanCfgW.Body.Bytes(), &lanBootstrap)
	if lanBootstrap["lanPasswordMissing"] != true || lanBootstrap["cloudOrigin"] != nil {
		t.Fatalf("expected minimal bootstrap config with lanPasswordMissing=true and no cloudOrigin leak, got %+v", lanBootstrap)
	}

	for _, blockedPath := range []string{"/api/entries", "/api/folders", "/stream/" + entryID + "/movie.mp4"} {
		req := httptest.NewRequest(http.MethodGet, "http://192.168.1.10:8788"+blockedPath, nil)
		req.RemoteAddr = "192.168.1.60:51000"
		w := httptest.NewRecorder()
		extHandler.ServeHTTP(w, req)
		if w.Code != http.StatusForbidden {
			t.Fatalf("expected non-loopback LAN %s -> 403 when web_ui_password unset, got %d (%s)", blockedPath, w.Code, w.Body.String())
		}
	}

	// 2. Configure web_ui_password via internal loopback config API (<8 chars rejected, >=8 chars accepted & masked).
	shortPatch := `{"server":{"web_ui_password":"short"}}`
	shortReq := httptest.NewRequest(http.MethodPut, "/api/local/config", strings.NewReader(shortPatch))
	shortReq.Header.Set("X-Desktop-Token", "desktop-internal-secret")
	shortW := httptest.NewRecorder()
	intHandler.ServeHTTP(shortW, shortReq)
	if shortW.Code != http.StatusBadRequest || !strings.Contains(shortW.Body.String(), "web_ui_password") {
		t.Fatalf("expected <8 char web_ui_password -> 400 web_ui_password error, got %d %s", shortW.Code, shortW.Body.String())
	}

	setPassPatch := `{"server":{"listen":"0.0.0.0:8788","web_ui_password":"lan-movie-pass-2026"}}`
	setPassReq := httptest.NewRequest(http.MethodPut, "/api/local/config", strings.NewReader(setPassPatch))
	setPassReq.Header.Set("X-Desktop-Token", "desktop-internal-secret")
	setPassW := httptest.NewRecorder()
	intHandler.ServeHTTP(setPassW, setPassReq)
	if setPassW.Code != http.StatusOK {
		t.Fatalf("PUT /api/local/config failed: %d %s", setPassW.Code, setPassW.Body.String())
	}
	if strings.Contains(setPassW.Body.String(), "lan-movie-pass-2026") || !strings.Contains(setPassW.Body.String(), `"has_web_ui_password":true`) {
		t.Fatalf("expected has_web_ui_password=true without plaintext password leak, got %s", setPassW.Body.String())
	}

	// 3. Unauthenticated requests on ModeExternal now return 401 LOCAL_AUTH_REQUIRED; wrong password fails 401.
	unauthEntries := httptest.NewRequest(http.MethodGet, "http://192.168.1.10:8788/api/entries", nil)
	unauthEntries.RemoteAddr = "192.168.1.60:51000"
	unauthW := httptest.NewRecorder()
	extHandler.ServeHTTP(unauthW, unauthEntries)
	if unauthW.Code != http.StatusUnauthorized {
		t.Fatalf("expected unauthenticated LAN GET /api/entries -> 401, got %d", unauthW.Code)
	}

	badLogin := httptest.NewRequest(http.MethodPost, "http://192.168.1.10:8788/api/session", strings.NewReader(`{"token":"wrong-password-123"}`))
	badLogin.RemoteAddr = "192.168.1.60:51000"
	badLogin.Header.Set("Origin", "http://192.168.1.10:8788")
	badLogin.Header.Set("Content-Type", "application/json")
	badLoginW := httptest.NewRecorder()
	extHandler.ServeHTTP(badLoginW, badLogin)
	if badLoginW.Code != http.StatusUnauthorized || len(badLoginW.Result().Cookies()) != 0 {
		t.Fatalf("expected bad login -> 401 with no cookies, got %d", badLoginW.Code)
	}

	// 4. Valid login from LAN client issues HttpOnly SameSite=Lax tcd_local_session cookie (Secure=false on HTTP).
	goodLogin := httptest.NewRequest(http.MethodPost, "http://192.168.1.10:8788/api/session", strings.NewReader(`{"token":"lan-movie-pass-2026","remember":true}`))
	goodLogin.RemoteAddr = "192.168.1.60:51000"
	goodLogin.Header.Set("Origin", "http://192.168.1.10:8788")
	goodLogin.Header.Set("Content-Type", "application/json")
	goodLoginW := httptest.NewRecorder()
	extHandler.ServeHTTP(goodLoginW, goodLogin)
	if goodLoginW.Code != http.StatusOK {
		t.Fatalf("expected good login -> 200, got %d (%s)", goodLoginW.Code, goodLoginW.Body.String())
	}
	var sessionCk *http.Cookie
	for _, ck := range goodLoginW.Result().Cookies() {
		if ck.Name == localSessionCookie {
			sessionCk = ck
		}
	}
	if sessionCk == nil || !sessionCk.HttpOnly || sessionCk.Secure || sessionCk.MaxAge != 30*24*3600 {
		t.Fatalf("unexpected tcd_local_session cookie attributes: %+v", sessionCk)
	}

	// 5. Authenticated LAN client can browse entries, stream Range video via Cookie, and mint single-file ?st= URLs for external players.
	authedCfgReq := httptest.NewRequest(http.MethodGet, "http://192.168.1.10:8788/api/config", nil)
	authedCfgReq.RemoteAddr = "192.168.1.60:51000"
	authedCfgReq.AddCookie(sessionCk)
	authedCfgW := httptest.NewRecorder()
	extHandler.ServeHTTP(authedCfgW, authedCfgReq)
	var authedCfg map[string]any
	_ = json.Unmarshal(authedCfgW.Body.Bytes(), &authedCfg)
	if authedCfg["localStreamOrigin"] != "http://192.168.1.10:8788" || authedCfg["canManageLocalConfig"] != false {
		t.Fatalf("expected LAN-aware localStreamOrigin & canManageLocalConfig=false, got %+v", authedCfg)
	}

	rangeStream := httptest.NewRequest(http.MethodGet, "http://192.168.1.10:8788/stream/"+entryID+"/movie.mp4", nil)
	rangeStream.RemoteAddr = "192.168.1.60:51000"
	rangeStream.Header.Set("Range", "bytes=0-9")
	rangeStream.AddCookie(sessionCk)
	rangeStreamW := httptest.NewRecorder()
	extHandler.ServeHTTP(rangeStreamW, rangeStream)
	if rangeStreamW.Code != http.StatusPartialContent || string(rangeStreamW.Body.Bytes()) != "0123456789" {
		t.Fatalf("expected LAN Cookie Range stream 206 '0123456789', got %d %q", rangeStreamW.Code, rangeStreamW.Body.String())
	}

	// Mint single-file ?st= URL for external LAN player (e.g. VLC without cookies).
	mintReq := httptest.NewRequest(http.MethodPost, "http://192.168.1.10:8788/api/local/stream-url", strings.NewReader(`{"id":"`+entryID+`"}`))
	mintReq.RemoteAddr = "192.168.1.60:51000"
	mintReq.Header.Set("Origin", "http://192.168.1.10:8788")
	mintReq.AddCookie(sessionCk)
	mintW := httptest.NewRecorder()
	extHandler.ServeHTTP(mintW, mintReq)
	if mintW.Code != http.StatusOK {
		t.Fatalf("POST /api/local/stream-url failed: %d %s", mintW.Code, mintW.Body.String())
	}
	var minted struct {
		URL string `json:"url"`
	}
	_ = json.Unmarshal(mintW.Body.Bytes(), &minted)
	if !strings.HasPrefix(minted.URL, "http://192.168.1.10:8788/stream/"+entryID+"/") || !strings.Contains(minted.URL, "?st=") {
		t.Fatalf("unexpected minted stream URL: %q", minted.URL)
	}

	vlcReq := httptest.NewRequest(http.MethodGet, minted.URL, nil)
	vlcReq.RemoteAddr = "192.168.1.60:52000"
	vlcReq.Header.Set("Range", "bytes=10-15")
	vlcW := httptest.NewRecorder()
	extHandler.ServeHTTP(vlcW, vlcReq)
	if vlcW.Code != http.StatusPartialContent || string(vlcW.Body.Bytes()) != "ABCDEF" {
		t.Fatalf("expected external player ?st= Range stream 206 'ABCDEF', got %d %q", vlcW.Code, vlcW.Body.String())
	}

	// Token is strictly scoped to entryID: reusing ?st= on another entry ID fails with 401.
	stQuery := minted.URL[strings.Index(minted.URL, "?st="):]
	otherEntryReq := httptest.NewRequest(http.MethodGet, "http://192.168.1.10:8788/stream/99999999-9999-9999-9999-999999999999/other.mp4"+stQuery, nil)
	otherEntryReq.RemoteAddr = "192.168.1.60:52000"
	otherW := httptest.NewRecorder()
	extHandler.ServeHTTP(otherW, otherEntryReq)
	if otherW.Code != http.StatusUnauthorized {
		t.Fatalf("expected cross-entry ?st= reuse -> 401, got %d", otherW.Code)
	}

	// 6. Even authenticated LAN clients CANNOT read or mutate /api/local/config, /api/local/test-cloud, or /api/local/clear-cache.
	for _, adminOnly := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/local/config"},
		{http.MethodPut, "/api/local/config"},
		{http.MethodPost, "/api/local/test-cloud"},
		{http.MethodPost, "/api/local/clear-cache"},
	} {
		req := httptest.NewRequest(adminOnly.method, "http://192.168.1.10:8788"+adminOnly.path, strings.NewReader(`{}`))
		req.RemoteAddr = "192.168.1.60:51000"
		req.Header.Set("Origin", "http://192.168.1.10:8788")
		req.AddCookie(sessionCk)
		w := httptest.NewRecorder()
		extHandler.ServeHTTP(w, req)
		if w.Code != http.StatusForbidden {
			t.Fatalf("expected non-loopback %s %s -> 403 even with valid session cookie, got %d", adminOnly.method, adminOnly.path, w.Code)
		}
	}

	// 7. Rotating web_ui_password immediately invalidates all previously issued tcd_local_session cookies.
	rotatePatch := `{"server":{"web_ui_password":"rotated-lan-pass-9999"}}`
	rotateReq := httptest.NewRequest(http.MethodPut, "/api/local/config", strings.NewReader(rotatePatch))
	rotateReq.Header.Set("X-Desktop-Token", "desktop-internal-secret")
	rotateW := httptest.NewRecorder()
	intHandler.ServeHTTP(rotateW, rotateReq)
	if rotateW.Code != http.StatusOK {
		t.Fatalf("password rotation PUT failed: %d", rotateW.Code)
	}

	staleReq := httptest.NewRequest(http.MethodGet, "http://192.168.1.10:8788/api/entries", nil)
	staleReq.RemoteAddr = "192.168.1.60:51000"
	staleReq.AddCookie(sessionCk)
	staleW := httptest.NewRecorder()
	extHandler.ServeHTTP(staleW, staleReq)
	if staleW.Code != http.StatusUnauthorized {
		t.Fatalf("expected rotated password to immediately invalidate old cookie (401), got %d", staleW.Code)
	}
}

type countingThumbMedia struct {
	*mockMedia
	thumbCalls atomic.Int32
	gate       chan struct{}
}

func (c *countingThumbMedia) FetchThumbnail(_ context.Context, _ int64, _ int) ([]byte, string, error) {
	c.thumbCalls.Add(1)
	<-c.gate
	return []byte{0xff, 0xd8, 0xff, 0xd9}, "image/jpeg", nil
}

func TestP1CacheReuseLockPersistenceSingleflightAndOrphanTempCleanup(t *testing.T) {
	dataDir := t.TempDir()
	tmpDir := filepath.Join(dataDir, "tmp")
	if err := os.MkdirAll(tmpDir, 0o755); err != nil {
		t.Fatal(err)
	}
	startupOrphan := filepath.Join(tmpDir, "webui-up-crashed.tmp")
	if err := os.WriteFile(startupOrphan, []byte("leftover"), 0o600); err != nil {
		t.Fatal(err)
	}

	st, err := store.Open(filepath.Join(dataDir, "mirror.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	fileID := "00000000-0000-0000-0000-000000000777"
	sz := int64(12)
	msgStr := "1001"
	mimeStr := "image/jpeg"
	if err := st.ApplySyncBatch(context.Background(), []store.Entry{
		{
			ID:                fileID,
			Kind:              "file",
			Name:              "locked.jpg",
			Mime:              &mimeStr,
			Size:              &sz,
			TelegramMessageID: &msgStr,
			StorageMode:       "mtproto",
			SyncSeq:           1,
			CreatedAt:         "2026-12-29T00:00:00Z",
		},
	}, 1, "", 1, "2026-12-29T00:00:00Z"); err != nil {
		t.Fatal(err)
	}

	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"entries":[],"head_seq":1,"next_seq":1,"next_id":"","has_more":false}`))
	}))
	defer cloudSrv.Close()

	cfg, err := config.Default(filepath.Join(dataDir, "config.toml"))
	if err != nil {
		t.Fatal(err)
	}
	cfg.DataDir = dataDir
	trueVal := true
	cfg.Server.EnableWebUI = &trueVal
	cfg.Server.EnableWebDAV = &trueVal
	cfg.Server.MediaCacheMaxMiB = 128
	cfg.Telegram.StorageChatID = -1001234567890

	baseMedia := newMockMedia()
	baseMedia.files[1001] = []byte("0123456789ab")
	media := &countingThumbMedia{mockMedia: baseMedia, gate: make(chan struct{})}
	cl := cloud.New(cloudSrv.URL, "secret-token")
	sy := syncer.New(cl, st, 100)

	srv := NewServer(cfg, st, cl, sy, media, Options{
		DesktopApp:    true,
		InternalToken: "tok-p1",
	})

	// 1. Startup must have cleaned crashed orphan .tmp file automatically.
	if _, err := os.Stat(startupOrphan); !os.IsNotExist(err) {
		t.Fatalf("expected startup orphan temp file to be removed, stat err=%v", err)
	}

	// 2. Acquire a WebDAV LOCK on /dav/locked.jpg, then trigger UpdateRuntime:
	// DiskCache pointers and active WebDAV locks must both survive!
	snapBefore := srv.snapshot()
	extH := srv.HandlerWithMode(ModeExternal)

	lockBody := `<?xml version="1.0" encoding="utf-8" ?><D:lockinfo xmlns:D='DAV:'><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>`
	lockReq := httptest.NewRequest("LOCK", "/dav/locked.jpg", strings.NewReader(lockBody))
	lockW := httptest.NewRecorder()
	extH.ServeHTTP(lockW, lockReq)
	if lockW.Code != http.StatusOK {
		t.Fatalf("WebDAV LOCK failed: %d %s", lockW.Code, lockW.Body.String())
	}
	lockToken := lockW.Header().Get("Lock-Token")
	if lockToken == "" {
		t.Fatalf("expected Lock-Token response header")
	}

	cfgUpdated := cfg.Clone()
	cfgUpdated.Server.MediaCacheMaxMiB = 256
	srv.UpdateRuntime(cfgUpdated, cl, sy, media)
	snapAfter := srv.snapshot()

	if snapBefore.thumbCache != snapAfter.thumbCache || snapBefore.mediaCache != snapAfter.mediaCache {
		t.Fatalf("expected DiskCache instances to be reused across UpdateRuntime")
	}
	if snapAfter.mediaCache.MaxBytes() != 256*miBBytes {
		t.Fatalf("expected updated mediaCache maxBytes=256 MiB, got %d", snapAfter.mediaCache.MaxBytes())
	}

	// Second conflicting LOCK after UpdateRuntime must still see the lock (423 Locked).
	conflictLock := httptest.NewRequest("LOCK", "/dav/locked.jpg", strings.NewReader(lockBody))
	conflictW := httptest.NewRecorder()
	extH.ServeHTTP(conflictW, conflictLock)
	if conflictW.Code != http.StatusLocked {
		t.Fatalf("expected WebDAV lock to survive UpdateRuntime (423 Locked), got %d", conflictW.Code)
	}

	unlockReq := httptest.NewRequest("UNLOCK", "/dav/locked.jpg", nil)
	unlockReq.Header.Set("Lock-Token", lockToken)
	unlockW := httptest.NewRecorder()
	extH.ServeHTTP(unlockW, unlockReq)
	if unlockW.Code != http.StatusNoContent {
		t.Fatalf("expected UNLOCK with preserved token -> 204, got %d", unlockW.Code)
	}

	// 3. Concurrent uncached ?thumb=1 requests must coalesce via singleflight into 1 FetchThumbnail call.
	intH := srv.HandlerWithMode(ModeInternal)
	var wg sync.WaitGroup
	codes := make([]int, 6)
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			req := httptest.NewRequest(http.MethodGet, "/api/entries/"+fileID+"/preview?thumb=1", nil)
			req.Header.Set("X-Desktop-Token", "tok-p1")
			w := httptest.NewRecorder()
			intH.ServeHTTP(w, req)
			codes[idx] = w.Code
		}(i)
	}
	time.Sleep(25 * time.Millisecond)
	close(media.gate)
	wg.Wait()
	for i, code := range codes {
		if code != http.StatusOK {
			t.Fatalf("concurrent thumb request %d status=%d, want 200", i, code)
		}
	}
	if calls := media.thumbCalls.Load(); calls != 1 {
		t.Fatalf("expected singleflight to coalesce 6 concurrent thumb requests into 1 RPC, got %d", calls)
	}

	// 4. POST /api/local/clear-cache must also sweep non-active orphan .tmp files.
	laterOrphan := filepath.Join(tmpDir, "dav-put-abandoned.tmp")
	if err := os.WriteFile(laterOrphan, []byte("abandoned"), 0o600); err != nil {
		t.Fatal(err)
	}
	clearReq := httptest.NewRequest(http.MethodPost, "/api/local/clear-cache", nil)
	clearReq.Header.Set("X-Desktop-Token", "tok-p1")
	clearW := httptest.NewRecorder()
	intH.ServeHTTP(clearW, clearReq)
	if clearW.Code != http.StatusOK {
		t.Fatalf("clear-cache failed: %d", clearW.Code)
	}
	if _, err := os.Stat(laterOrphan); !os.IsNotExist(err) {
		t.Fatalf("expected clear-cache to sweep orphan .tmp file, stat err=%v", err)
	}
}

func TestHandleEntriesCompactLimitAndHeadSeq(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "index.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	mimeType := "audio/flac"
	size := int64(4096)
	now := time.Now().UTC().Format(time.RFC3339Nano)
	entries := make([]store.Entry, 0, 75)
	for i := 1; i <= 75; i++ {
		entries = append(entries, store.Entry{
			ID:          fmt.Sprintf("00000000-0000-4000-8000-%012d", i),
			Kind:        "file",
			Name:        fmt.Sprintf("track-%02d.flac", i),
			Mime:        &mimeType,
			Size:        &size,
			StorageMode: "direct",
			Tags:        []string{},
			SyncSeq:     int64(i),
			CreatedAt:   now,
		})
	}
	if err := st.ApplySyncBatch(context.Background(), entries, 75, "", 75, now); err != nil {
		t.Fatal(err)
	}

	cfg := &config.Config{DataDir: dir}
	srv := NewServer(cfg, st, nil, nil, nil, Options{
		DesktopApp:    true,
		InternalToken: "tok-compact",
	})
	intH := srv.HandlerWithMode(ModeInternal)

	req := httptest.NewRequest(http.MethodGet, "/api/entries?type=audio&sort=name-asc&compact=1&limit=120", nil)
	req.Header.Set("X-Desktop-Token", "tok-compact")
	rec := httptest.NewRecorder()
	intH.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/entries?compact=1&limit=120 status=%d body=%s", rec.Code, rec.Body.String())
	}

	var payload struct {
		Entries []store.Entry `json:"entries"`
		HasMore bool          `json:"hasMore"`
		HeadSeq int64         `json:"headSeq"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode response failed: %v", err)
	}
	if len(payload.Entries) != 75 || payload.HasMore {
		t.Fatalf("expected all 75 tracks with hasMore=false, got len=%d hasMore=%v", len(payload.Entries), payload.HasMore)
	}
	if payload.HeadSeq != 75 {
		t.Fatalf("expected headSeq=75, got %d", payload.HeadSeq)
	}
}
