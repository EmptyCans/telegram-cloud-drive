package dav

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/innboom/telegram-cloud-drive/client/internal/cloud"
	"github.com/innboom/telegram-cloud-drive/client/internal/store"
	"github.com/innboom/telegram-cloud-drive/client/internal/syncer"
	"github.com/innboom/telegram-cloud-drive/client/internal/tg"
)

type testDavMedia struct {
	mu          sync.Mutex
	nextMsg     int
	files       map[int][]byte
	deleted     []int
	failReadAt  int
	uploadCount int
}

func newTestDavMedia() *testDavMedia {
	return &testDavMedia{nextMsg: 100, files: make(map[int][]byte), failReadAt: -1}
}

func (m *testDavMedia) UploadStream(_ context.Context, chatID int64, _, mimeType string, r io.Reader, _ int64, cb func(int64, int64)) (*tg.UploadResult, error) {
	data, err := io.ReadAll(r)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(data)
	m.mu.Lock()
	m.nextMsg++
	m.uploadCount++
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

func (m *testDavMedia) OpenStream(ctx context.Context, _ int64, messageID int, _ int64) (*tg.StreamReader, int64, error) {
	m.mu.Lock()
	data, ok := m.files[messageID]
	failAt := m.failReadAt
	m.mu.Unlock()
	if !ok {
		return nil, 0, fmt.Errorf("missing msg %d", messageID)
	}
	fetcher := func(_ context.Context, offset int64, limit int) ([]byte, error) {
		if failAt >= 0 && offset >= int64(failAt) {
			return nil, errors.New("simulated mid-stream MTProto failure")
		}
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
	return tg.NewStreamReader(ctx, int64(len(data)), 512, 2, fetcher), int64(len(data)), nil
}

func (m *testDavMedia) DeleteMessages(_ context.Context, _ int64, ids []int) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, id := range ids {
		delete(m.files, id)
		m.deleted = append(m.deleted, id)
	}
	return nil
}

type testDavCloud struct {
	mu      sync.Mutex
	seq     int64
	nextID  int
	entries map[string]store.Entry
}

func setupTestDavEnv(t *testing.T) (http.Handler, *store.Store, *syncer.Syncer, *testDavMedia, *testDavCloud, string, func()) {
	t.Helper()
	tc := &testDavCloud{seq: 1, entries: make(map[string]store.Entry)}
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tc.mu.Lock()
		defer tc.mu.Unlock()
		switch {
		case r.URL.Path == "/api/sync" && r.Method == http.MethodGet:
			sinceSeq, _ := strconv.ParseInt(r.URL.Query().Get("since_seq"), 10, 64)
			var out []store.Entry
			for _, e := range tc.entries {
				if e.SyncSeq > sinceSeq {
					out = append(out, e)
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"entries":     out,
				"head_seq":    tc.seq,
				"next_seq":    tc.seq,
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
			tc.seq++
			tc.nextID++
			id := fmt.Sprintf("00000000-0000-0000-0000-%012d", tc.nextID)
			e := store.Entry{
				ID: id, ParentID: body.Parent, Kind: "folder", Name: body.Name,
				Tags: []string{}, StorageMode: "direct", SyncSeq: tc.seq,
				CreatedAt: time.Now().UTC().Format(time.RFC3339Nano),
			}
			tc.entries[id] = e
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{"id": id, "parent_id": body.Parent, "name": body.Name})
		case r.URL.Path == "/api/entries/register" && r.Method == http.MethodPost:
			var body cloud.RegisterRequest
			_ = json.NewDecoder(r.Body).Decode(&body)
			var replaced []cloud.ReplacedRef
			if body.Overwrite {
				now := time.Now().UTC().Format(time.RFC3339Nano)
				for id, existing := range tc.entries {
					if existing.DeletedAt == nil && existing.Kind == "file" && existing.Name == body.Name && ptrEqual(existing.ParentID, body.Parent) {
						tc.seq++
						existing.DeletedAt = &now
						existing.SyncSeq = tc.seq
						tc.entries[id] = existing
						replaced = append(replaced, cloud.ReplacedRef{
							ID:                existing.ID,
							TelegramChatID:    existing.TelegramChatID,
							TelegramMessageID: existing.TelegramMessageID,
						})
					}
				}
			}
			tc.seq++
			tc.nextID++
			id := fmt.Sprintf("00000000-0000-0000-0000-%012d", tc.nextID)
			size := body.Size
			mimeType := body.Mime
			cid := body.TelegramChatID
			mid := body.TelegramMessageID
			e := store.Entry{
				ID: id, ParentID: body.Parent, Kind: "file", Name: body.Name, Mime: &mimeType, Size: &size,
				TelegramChatID: &cid, TelegramMessageID: &mid, Tags: []string{},
				StorageMode: body.StorageMode, StorageMeta: body.StorageMeta, SyncSeq: tc.seq,
				CreatedAt: time.Now().UTC().Format(time.RFC3339Nano),
			}
			tc.entries[id] = e
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(cloud.RegisterResponse{Entry: e, Replaced: replaced})
		case r.Method == http.MethodDelete:
			targetID := r.URL.Path[len("/api/entries/"):]
			toDelete := map[string]bool{targetID: true}
			changed := true
			for changed {
				changed = false
				for id, e := range tc.entries {
					if !toDelete[id] && e.DeletedAt == nil && e.ParentID != nil && toDelete[*e.ParentID] {
						toDelete[id] = true
						changed = true
					}
				}
			}
			now := time.Now().UTC().Format(time.RFC3339Nano)
			removed := 0
			for id := range toDelete {
				if e, ok := tc.entries[id]; ok && e.DeletedAt == nil {
					tc.seq++
					e.DeletedAt = &now
					e.SyncSeq = tc.seq
					tc.entries[id] = e
					removed++
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]int{"removed": removed})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))

	dir := t.TempDir()
	tempDir := filepath.Join(dir, "tmp")
	st, err := store.Open(filepath.Join(dir, "mirror.db"))
	if err != nil {
		cloudSrv.Close()
		t.Fatal(err)
	}
	cl := cloud.New(cloudSrv.URL, "test-token")
	sy := syncer.New(cl, st, 100)
	media := newTestDavMedia()
	handler := NewHandler(Config{
		Prefix:        "/dav",
		TempDir:       tempDir,
		StorageChatID: -1001234567890,
		Store:         st,
		Cloud:         cl,
		Syncer:        sy,
		Media:         media,
	})
	cleanup := func() {
		_ = st.Close()
		cloudSrv.Close()
	}
	return handler, st, sy, media, tc, tempDir, cleanup
}

type brokenReader struct {
	data []byte
	pos  int
	err  error
}

func (b *brokenReader) Read(p []byte) (int, error) {
	if b.pos >= len(b.data) {
		return 0, b.err
	}
	n := copy(p, b.data[b.pos:])
	b.pos += n
	if b.pos >= len(b.data) {
		return n, b.err
	}
	return n, nil
}

func TestPutDisconnectNeverOverwritesOriginal(t *testing.T) {
	handler, _, _, media, _, tempDir, cleanup := setupTestDavEnv(t)
	defer cleanup()

	orig := bytes.Repeat([]byte("ORIGINAL-DATA-1234"), 200)
	req := httptest.NewRequest(http.MethodPut, "/dav/report.bin", bytes.NewReader(orig))
	req.ContentLength = int64(len(orig))
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusCreated && w.Code != http.StatusNoContent {
		t.Fatalf("initial PUT failed: code=%d body=%s", w.Code, w.Body.String())
	}

	// 1. Content-Length declares 8000 bytes, body aborts with ErrUnexpectedEOF after 512 bytes.
	truncReq := httptest.NewRequest(http.MethodPut, "/dav/report.bin", io.NopCloser(&brokenReader{
		data: []byte("PARTIAL-CORRUPT-DATA"),
		err:  io.ErrUnexpectedEOF,
	}))
	truncReq.ContentLength = 8000
	truncW := httptest.NewRecorder()
	handler.ServeHTTP(truncW, truncReq)
	if truncW.Code >= 200 && truncW.Code < 300 {
		t.Fatalf("expected truncated PUT to fail, got %d", truncW.Code)
	}

	// 2. Chunked PUT (ContentLength = -1) aborts mid-stream without reaching io.EOF.
	chunkReq := httptest.NewRequest(http.MethodPut, "/dav/report.bin", io.NopCloser(&brokenReader{
		data: []byte("CHUNKED-PARTIAL"),
		err:  errors.New("connection reset by peer"),
	}))
	chunkReq.ContentLength = -1
	chunkW := httptest.NewRecorder()
	handler.ServeHTTP(chunkW, chunkReq)
	if chunkW.Code >= 200 && chunkW.Code < 300 {
		t.Fatalf("expected aborted chunked PUT to fail, got %d", chunkW.Code)
	}

	// Verify no second upload occurred and original file + Telegram message remain completely intact.
	media.mu.Lock()
	uploads := media.uploadCount
	deleted := len(media.deleted)
	media.mu.Unlock()
	if uploads != 1 || deleted != 0 {
		t.Fatalf("expected 1 upload and 0 deletes, got uploads=%d deleted=%d", uploads, deleted)
	}

	getReq := httptest.NewRequest(http.MethodGet, "/dav/report.bin", nil)
	getW := httptest.NewRecorder()
	handler.ServeHTTP(getW, getReq)
	if getW.Code != http.StatusOK || !bytes.Equal(getW.Body.Bytes(), orig) {
		t.Fatalf("original file was corrupted after aborted PUT: status=%d len=%d", getW.Code, getW.Body.Len())
	}

	// Temp directory must not leak .tmp files.
	if entries, err := os.ReadDir(tempDir); err == nil && len(entries) != 0 {
		t.Fatalf("expected empty temp dir, got %d files", len(entries))
	}

	// 3. Aborted WebDAV COPY mid-stream must also never overwrite destination.
	dstOrig := []byte("DEST-STABLE-CONTENT")
	dstReq := httptest.NewRequest(http.MethodPut, "/dav/target.bin", bytes.NewReader(dstOrig))
	dstW := httptest.NewRecorder()
	handler.ServeHTTP(dstW, dstReq)
	if dstW.Code != http.StatusCreated && dstW.Code != http.StatusNoContent {
		t.Fatalf("PUT target.bin failed: %d", dstW.Code)
	}

	media.mu.Lock()
	media.failReadAt = 512
	media.mu.Unlock()

	copyReq := httptest.NewRequest("COPY", "/dav/report.bin", nil)
	copyReq.Header.Set("Destination", "/dav/target.bin")
	copyW := httptest.NewRecorder()
	handler.ServeHTTP(copyW, copyReq)
	if copyW.Code >= 200 && copyW.Code < 300 {
		t.Fatalf("expected broken COPY to fail, got %d", copyW.Code)
	}

	media.mu.Lock()
	media.failReadAt = -1
	media.mu.Unlock()

	getDstReq := httptest.NewRequest(http.MethodGet, "/dav/target.bin", nil)
	getDstW := httptest.NewRecorder()
	handler.ServeHTTP(getDstW, getDstReq)
	if getDstW.Code != http.StatusOK || !bytes.Equal(getDstW.Body.Bytes(), dstOrig) {
		t.Fatalf("destination file corrupted after aborted COPY: status=%d body=%q", getDstW.Code, getDstW.Body.String())
	}
}

func TestFolderDeleteReclaimsMessagesAndPreservesSharedRefs(t *testing.T) {
	handler, _, sy, media, tc, _, cleanup := setupTestDavEnv(t)
	defer cleanup()

	// Create /Archive/Season1 and upload two files.
	for _, dir := range []string{"/dav/Archive", "/dav/Archive/Season1", "/dav/Backup"} {
		req := httptest.NewRequest("MKCOL", dir, nil)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != http.StatusCreated {
			t.Fatalf("MKCOL %s failed: %d", dir, w.Code)
		}
	}

	for _, p := range []string{"/dav/Archive/Season1/ep1.mkv", "/dav/Archive/shared.mkv"} {
		req := httptest.NewRequest(http.MethodPut, p, bytes.NewReader([]byte("video-"+p)))
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != http.StatusCreated && w.Code != http.StatusNoContent {
			t.Fatalf("PUT %s failed: %d", p, w.Code)
		}
	}

	// Simulate a cloud-side WebDAV COPY inside /Backup/shared-copy.mkv referencing the same Telegram message as /Archive/shared.mkv (msg 102).
	tc.mu.Lock()
	var backupID string
	var sharedEntry store.Entry
	for _, e := range tc.entries {
		if e.Kind == "folder" && e.Name == "Backup" {
			backupID = e.ID
		}
		if e.Kind == "file" && e.Name == "shared.mkv" {
			sharedEntry = e
		}
	}
	tc.seq++
	tc.nextID++
	copyID := fmt.Sprintf("00000000-0000-0000-0000-%012d", tc.nextID)
	clone := sharedEntry
	clone.ID = copyID
	clone.ParentID = &backupID
	clone.Name = "shared-copy.mkv"
	clone.SyncSeq = tc.seq
	tc.entries[copyID] = clone
	tc.mu.Unlock()
	if _, err := sy.SyncOnce(context.Background()); err != nil {
		t.Fatal(err)
	}

	// Delete the entire /Archive directory tree via WebDAV DELETE.
	delReq := httptest.NewRequest(http.MethodDelete, "/dav/Archive", nil)
	delW := httptest.NewRecorder()
	handler.ServeHTTP(delW, delReq)
	if delW.Code != http.StatusNoContent && delW.Code != http.StatusOK {
		t.Fatalf("DELETE /dav/Archive failed: %d", delW.Code)
	}

	// ep1.mkv (msg 101) must be deleted from Telegram, whereas shared.mkv (msg 102) must remain intact for /Backup/shared-copy.mkv!
	media.mu.Lock()
	_, ep1Exists := media.files[101]
	_, sharedExists := media.files[102]
	media.mu.Unlock()
	if ep1Exists {
		t.Fatalf("expected nested folder file msg 101 to be reclaimed from Telegram")
	}
	if !sharedExists {
		t.Fatalf("expected shared ref msg 102 to be preserved for active copy outside deleted folder")
	}
}
