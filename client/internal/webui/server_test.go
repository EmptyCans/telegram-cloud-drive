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
	"path/filepath"
	"strconv"
	"sync"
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
			_ = json.NewEncoder(w).Encode(cloud.RegisterResponse{Entry: e})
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
			id := r.URL.Path[len("/api/entries/"):]
			e := mc.entries[id]
			mc.seq++
			now := time.Now().UTC().Format(time.RFC3339Nano)
			e.DeletedAt = &now
			e.SyncSeq = mc.seq
			mc.entries[id] = e
			_ = json.NewEncoder(w).Encode(map[string]int{"removed": 1})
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
