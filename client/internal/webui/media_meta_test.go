package webui

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/innboom/telegram-cloud-drive/client/internal/cloud"
	"github.com/innboom/telegram-cloud-drive/client/internal/config"
	"github.com/innboom/telegram-cloud-drive/client/internal/mediameta"
	"github.com/innboom/telegram-cloud-drive/client/internal/store"
	"github.com/innboom/telegram-cloud-drive/client/internal/syncer"
	"github.com/innboom/telegram-cloud-drive/client/internal/tg"
)

type richMockMedia struct {
	*mockMedia
	thumbs map[int][]byte
}

func newRichMockMedia() *richMockMedia {
	return &richMockMedia{
		mockMedia: newMockMedia(),
		thumbs:    make(map[int][]byte),
	}
}

func (m *richMockMedia) UploadStreamWithOptions(ctx context.Context, chatID int64, name, mimeType string, r io.Reader, size int64, opts tg.UploadOptions, cb func(int64, int64)) (*tg.UploadResult, error) {
	res, err := m.mockMedia.UploadStream(ctx, chatID, name, mimeType, r, size, cb)
	if err != nil {
		return nil, err
	}
	if len(opts.ThumbJPEG) > 0 {
		m.mu.Lock()
		m.thumbs[res.MessageID] = append([]byte(nil), opts.ThumbJPEG...)
		m.mu.Unlock()
	}
	return res, nil
}

func (m *richMockMedia) FetchThumbnail(_ context.Context, _ int64, messageID int) ([]byte, string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if tb, ok := m.thumbs[messageID]; ok && len(tb) > 0 {
		return tb, "image/jpeg", nil
	}
	return nil, "", tg.ErrNoThumbnail
}

func buildTestFLACWithArt(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 24, 24))
	for y := 0; y < 24; y++ {
		for x := 0; x < 24; x++ {
			img.SetRGBA(x, y, color.RGBA{R: 40, G: uint8(80 + x*4), B: 210, A: 255})
		}
	}
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	pngBytes := pngBuf.Bytes()

	var out bytes.Buffer
	out.WriteString("fLaC")

	// Block 0: STREAMINFO (48000 Hz, 2ch, 16-bit, 48000*180 = 8,640,000 samples => 180s)
	var si [34]byte
	var sr uint32 = 48000
	var totalSamples uint64 = 8_640_000
	si[10] = byte(sr >> 12)
	si[11] = byte(sr >> 4)
	si[12] = byte((sr&0x0F)<<4) | (1 << 1)
	si[13] = (15 << 4) | byte((totalSamples>>32)&0x0F)
	binary.BigEndian.PutUint32(si[14:18], uint32(totalSamples))
	out.Write([]byte{0x00, 0x00, 0x00, 34})
	out.Write(si[:])

	// Block 4: VORBIS_COMMENT
	tags := []string{"TITLE=晴天", "ARTIST=周杰伦", "ALBUM=叶惠美", "DATE=2003"}
	var vc bytes.Buffer
	_ = binary.Write(&vc, binary.LittleEndian, uint32(3))
	vc.WriteString("ref")
	_ = binary.Write(&vc, binary.LittleEndian, uint32(len(tags)))
	for _, tgStr := range tags {
		_ = binary.Write(&vc, binary.LittleEndian, uint32(len(tgStr)))
		vc.WriteString(tgStr)
	}
	vcBytes := vc.Bytes()
	out.Write([]byte{0x04, byte(len(vcBytes) >> 16), byte(len(vcBytes) >> 8), byte(len(vcBytes))})
	out.Write(vcBytes)

	// Block 6 (last): PICTURE
	var pic bytes.Buffer
	_ = binary.Write(&pic, binary.BigEndian, uint32(3))
	_ = binary.Write(&pic, binary.BigEndian, uint32(len("image/png")))
	pic.WriteString("image/png")
	_ = binary.Write(&pic, binary.BigEndian, uint32(0))
	_ = binary.Write(&pic, binary.BigEndian, uint32(24))
	_ = binary.Write(&pic, binary.BigEndian, uint32(24))
	_ = binary.Write(&pic, binary.BigEndian, uint32(32))
	_ = binary.Write(&pic, binary.BigEndian, uint32(0))
	_ = binary.Write(&pic, binary.BigEndian, uint32(len(pngBytes)))
	pic.Write(pngBytes)
	picBytes := pic.Bytes()
	out.Write([]byte{0x80 | 0x06, byte(len(picBytes) >> 16), byte(len(picBytes) >> 8), byte(len(picBytes))})
	out.Write(picBytes)
	out.Write(bytes.Repeat([]byte{0xAA}, 256))
	return out.Bytes()
}

func TestLocalUploadExtractsAudioCoverAndServesSpritesAndThumbSafely(t *testing.T) {
	cloudSrv, mc := newMockCloudServer(t)
	defer cloudSrv.Close()

	tmpDir := t.TempDir()
	st, err := store.Open(filepath.Join(tmpDir, "local.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	cfg := &config.Config{
		DataDir: tmpDir,
		Cloud: config.CloudConfig{
			BaseURL:    cloudSrv.URL,
			AdminToken: "test-admin-secret",
		},
		Telegram: config.TelegramConfig{
			APIID:         12345,
			APIHash:       "0123456789abcdef0123456789abcdef",
			BotToken:      "12345:bot-token",
			StorageChatID: -1001234567890,
		},
		Server: config.ServerConfig{
			Listen:           "127.0.0.1:0",
			MediaCacheMaxMiB: 64,
		},
	}
	cfg.Normalize()

	cl := cloud.New(cfg.Cloud.BaseURL, cfg.Cloud.AdminToken)
	sy := syncer.New(cl, st, 50)
	media := newRichMockMedia()

	srv := NewServer(cfg, st, cl, sy, media)
	defer srv.CloseDesktopEvents()
	handler := srv.HandlerWithMode(ModeInternal)

	// 1. Upload FLAC via mode=mtproto -> pure-Go mediameta extracts title/artist/album/duration + JPEG cover
	flacPayload := buildTestFLACWithArt(t)
	upReq := httptest.NewRequest(http.MethodPost, "/api/upload?name=sunny.flac&mode=mtproto", bytes.NewReader(flacPayload))
	upReq.Header.Set("Content-Type", "audio/flac")
	upRec := httptest.NewRecorder()
	handler.ServeHTTP(upRec, upReq)
	if upRec.Code != http.StatusCreated {
		t.Fatalf("expected 201 Created, got %d: %s", upRec.Code, upRec.Body.String())
	}
	var created struct {
		ID      string `json:"id"`
		SyncSeq int64  `json:"sync_seq"`
	}
	if err := json.Unmarshal(upRec.Body.Bytes(), &created); err != nil || created.ID == "" {
		t.Fatalf("unmarshal upload response: %v", err)
	}

	// Verify RichMediaUploader received a real downscaled JPEG cover
	media.mu.Lock()
	thumbCount := len(media.thumbs)
	media.mu.Unlock()
	if thumbCount != 1 {
		t.Fatalf("expected 1 uploaded Telegram Document.Thumb JPEG, got %d", thumbCount)
	}

	// Verify storage_meta.media synced to Cloud mock & local store
	mc.mu.Lock()
	cloudEntry := mc.entries[created.ID]
	mc.mu.Unlock()
	var metaWrap struct {
		Media mediameta.Info `json:"media"`
	}
	if err := json.Unmarshal(cloudEntry.StorageMeta, &metaWrap); err != nil {
		t.Fatalf("unmarshal storage_meta: %v", err)
	}
	if metaWrap.Media.Title != "晴天" || metaWrap.Media.Artist != "周杰伦" || metaWrap.Media.Album != "叶惠美" || metaWrap.Media.Duration != 180 || !metaWrap.Media.HasThumb || metaWrap.Media.ThumbHash == "" {
		t.Fatalf("unexpected extracted media metadata: %+v", metaWrap.Media)
	}

	// 2. ?thumb=1 returns 200 image/jpeg for the FLAC with cover
	tReq := httptest.NewRequest(http.MethodGet, "/api/entries/"+created.ID+"/preview?thumb=1", nil)
	tRec := httptest.NewRecorder()
	handler.ServeHTTP(tRec, tReq)
	if tRec.Code != http.StatusOK || tRec.Body.Len() == 0 {
		t.Fatalf("expected 200 OK cover JPEG, got %d (len=%d)", tRec.Code, tRec.Body.Len())
	}

	// 3. HEAD on /download emits X-Media-Meta
	hReq := httptest.NewRequest(http.MethodHead, "/api/entries/"+created.ID+"/download", nil)
	hRec := httptest.NewRecorder()
	handler.ServeHTTP(hRec, hReq)
	if hRec.Code != http.StatusOK || hRec.Header().Get("X-Media-Meta") == "" {
		t.Fatalf("expected X-Media-Meta on HEAD response, got status=%d hdr=%q", hRec.Code, hRec.Header().Get("X-Media-Meta"))
	}

	// 4. Upload an opaque thumb-less audio file -> ?thumb=1 returns 204 No Content (never full payload!)
	rawReq := httptest.NewRequest(http.MethodPost, "/api/upload?name=voice.opus&mode=mtproto", bytes.NewReader(bytes.Repeat([]byte{0x11}, 512)))
	rawReq.Header.Set("Content-Type", "audio/ogg")
	rawRec := httptest.NewRecorder()
	handler.ServeHTTP(rawRec, rawReq)
	if rawRec.Code != http.StatusCreated {
		t.Fatalf("upload raw audio failed: %d", rawRec.Code)
	}
	var rawCreated struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rawRec.Body.Bytes(), &rawCreated)

	missReq := httptest.NewRequest(http.MethodGet, "/api/entries/"+rawCreated.ID+"/preview?thumb=1", nil)
	missRec := httptest.NewRecorder()
	handler.ServeHTTP(missRec, missReq)
	if missRec.Code != http.StatusNoContent {
		t.Fatalf("expected 204 No Content for thumb-less audio ?thumb=1, got %d", missRec.Code)
	}

	// 5. Seed a sprite sheet in mediaCache for a video entry and test GET /api/local/sprites/:id + ETag 304
	vidReq := httptest.NewRequest(http.MethodPost, "/api/upload?name=movie.mp4&mode=mtproto", bytes.NewReader(bytes.Repeat([]byte{0x00}, 256)))
	vidRec := httptest.NewRecorder()
	handler.ServeHTTP(vidRec, vidReq)
	var vidCreated struct {
		ID      string `json:"id"`
		SyncSeq int64  `json:"sync_seq"`
	}
	_ = json.Unmarshal(vidRec.Body.Bytes(), &vidCreated)

	sheetPayload, err := mediameta.EncodeSpriteCacheEntry(&mediameta.SpriteSheet{
		Cols:     4,
		Rows:     2,
		Count:    8,
		FrameW:   160,
		FrameH:   90,
		Duration: 240.0,
		JPEG:     []byte{0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 0xFF, 0xD9},
	})
	if err != nil {
		t.Fatalf("encode sprite: %v", err)
	}
	snap := srv.snapshot()
	snap.mediaCache.Put("sprite_"+vidCreated.ID+"_"+jsonNumber(vidCreated.SyncSeq), sheetPayload)

	spReq := httptest.NewRequest(http.MethodGet, "/api/local/sprites/"+vidCreated.ID, nil)
	spRec := httptest.NewRecorder()
	handler.ServeHTTP(spRec, spReq)
	if spRec.Code != http.StatusOK || spRec.Header().Get("Content-Type") != "image/jpeg" || spRec.Header().Get("X-Sprite-Meta") == "" {
		t.Fatalf("expected 200 OK sprite JPEG + X-Sprite-Meta, got status=%d ct=%q meta=%q", spRec.Code, spRec.Header().Get("Content-Type"), spRec.Header().Get("X-Sprite-Meta"))
	}

	etag := spRec.Header().Get("ETag")
	sp304Req := httptest.NewRequest(http.MethodGet, "/api/local/sprites/"+vidCreated.ID, nil)
	sp304Req.Header.Set("If-None-Match", etag)
	sp304Rec := httptest.NewRecorder()
	handler.ServeHTTP(sp304Rec, sp304Req)
	if sp304Rec.Code != http.StatusNotModified {
		t.Fatalf("expected 304 Not Modified for matching sprite ETag, got %d", sp304Rec.Code)
	}

	// Ensure no background goroutine holds files open before TempDir cleanup
	time.Sleep(20 * time.Millisecond)

	// 6. Verify /api/local/config exposes ffmpeg_detected default and validates custom desktop.ffmpeg_path
	cfgGetReq := httptest.NewRequest(http.MethodGet, "/api/local/config", nil)
	cfgGetRec := httptest.NewRecorder()
	handler.ServeHTTP(cfgGetRec, cfgGetReq)
	if cfgGetRec.Code != http.StatusOK {
		t.Fatalf("GET /api/local/config failed: %d", cfgGetRec.Code)
	}

	detReq := httptest.NewRequest(http.MethodPost, "/api/local/detect-ffmpeg", nil)
	detRec := httptest.NewRecorder()
	handler.ServeHTTP(detRec, detReq)
	if detRec.Code != http.StatusOK {
		t.Fatalf("POST /api/local/detect-ffmpeg failed: %d", detRec.Code)
	}

	// Reject nonexistent custom ffmpeg_path with 400 Bad Request
	badPut := httptest.NewRequest(http.MethodPut, "/api/local/config", bytes.NewBufferString(`{"desktop":{"ffmpeg_path":"Z:\\nonexistent\\ffmpeg.exe"}}`))
	badPut.Header.Set("Content-Type", "application/json")
	badRec := httptest.NewRecorder()
	handler.ServeHTTP(badRec, badPut)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 Bad Request for nonexistent ffmpeg_path, got %d: %s", badRec.Code, badRec.Body.String())
	}

	// Accept valid custom ffmpeg executable path (or directory containing ffmpeg.exe) and persist
	customDir := filepath.Join(tmpDir, "custom-ff")
	_ = cfg.EnsureDataDir()
	customBinName := "ffmpeg"
	if filepath.Separator == '\\' {
		customBinName = "ffmpeg.exe"
	}
	customBin := filepath.Join(customDir, customBinName)
	if err := writeTestStub(customBin); err != nil {
		t.Fatalf("create stub ffmpeg: %v", err)
	}
	t.Cleanup(func() {
		mediameta.SetConfiguredFFmpegPath("")
	})
	goodBody, _ := json.Marshal(map[string]any{
		"desktop": map[string]any{
			"ffmpeg_path": customDir, // directory resolves automatically to customBin!
		},
	})
	goodPut := httptest.NewRequest(http.MethodPut, "/api/local/config", bytes.NewReader(goodBody))
	goodPut.Header.Set("Content-Type", "application/json")
	goodRec := httptest.NewRecorder()
	handler.ServeHTTP(goodRec, goodPut)
	if goodRec.Code != http.StatusOK {
		t.Fatalf("expected 200 OK for valid custom ffmpeg directory, got %d: %s", goodRec.Code, goodRec.Body.String())
	}
	var updatedCfg struct {
		Status struct {
			FFmpegSource    string `json:"ffmpeg_source"`
			FFmpegEffective string `json:"ffmpeg_effective"`
		} `json:"status"`
		Desktop struct {
			FFmpegPath string `json:"ffmpeg_path"`
		} `json:"desktop"`
	}
	if err := json.Unmarshal(goodRec.Body.Bytes(), &updatedCfg); err != nil {
		t.Fatalf("unmarshal updated config: %v", err)
	}
	if updatedCfg.Status.FFmpegSource != "custom" || !mediameta.SameExecutablePath(updatedCfg.Desktop.FFmpegPath, customBin) {
		t.Fatalf("expected custom source and resolved binary %q, got %+v", customBin, updatedCfg)
	}
}

func writeTestStub(p string) error {
	if err := osMkdirAll(filepath.Dir(p)); err != nil {
		return err
	}
	return osWriteStub(p, []byte("stub"))
}

func osMkdirAll(p string) error            { return os.MkdirAll(p, 0o755) }
func osWriteStub(p string, b []byte) error { return os.WriteFile(p, b, 0o755) }

func jsonNumber(v int64) string {
	b, _ := json.Marshal(v)
	return string(b)
}
