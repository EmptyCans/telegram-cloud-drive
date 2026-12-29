package cache

import (
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestDiskCacheLRUEvictionAndClear(t *testing.T) {
	dir := t.TempDir()
	dc := NewDiskCache(dir, 2500)

	dc.Put("a", bytes.Repeat([]byte("A"), 1000))
	time.Sleep(40 * time.Millisecond)
	dc.Put("b", bytes.Repeat([]byte("B"), 1000))
	time.Sleep(40 * time.Millisecond)

	// Touch "a" so "b" becomes the oldest.
	if got, ok := dc.Get("a"); !ok || len(got) != 1000 {
		t.Fatalf("expected hit for a")
	}
	time.Sleep(40 * time.Millisecond)

	dc.Put("c", bytes.Repeat([]byte("C"), 1000))
	dc.Evict()

	if _, ok := dc.Get("b"); ok {
		t.Fatalf("expected oldest entry b to be evicted")
	}
	if _, ok := dc.Get("a"); !ok {
		t.Fatalf("expected recently accessed entry a to survive")
	}
	if _, ok := dc.Get("c"); !ok {
		t.Fatalf("expected newest entry c to survive")
	}

	if err := dc.Clear(); err != nil {
		t.Fatalf("Clear failed: %v", err)
	}
	cnt, total := dc.Stats()
	if cnt != 0 || total != 0 {
		t.Fatalf("expected empty cache after Clear, got count=%d bytes=%d", cnt, total)
	}
}

func TestGenerateThumbJPEG(t *testing.T) {
	img := image.NewNRGBA(image.Rect(0, 0, 1200, 800))
	for y := 0; y < 800; y++ {
		for x := 0; x < 1200; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: 36, G: 76, B: 200, A: 200})
		}
	}
	var raw bytes.Buffer
	if err := png.Encode(&raw, img); err != nil {
		t.Fatal(err)
	}

	thumb, ok := GenerateThumbJPEG(raw.Bytes(), 360)
	if !ok || len(thumb) == 0 {
		t.Fatalf("expected GenerateThumbJPEG to succeed")
	}
	decoded, err := jpeg.DecodeConfig(bytes.NewReader(thumb))
	if err != nil {
		t.Fatalf("decode generated JPEG failed: %v", err)
	}
	if decoded.Width != 360 || decoded.Height != 240 {
		t.Fatalf("expected 360x240 thumbnail, got %dx%d", decoded.Width, decoded.Height)
	}
}

func TestDiskCacheOpenAndConcurrentPutSameKey(t *testing.T) {
	dir := t.TempDir()
	dc := NewDiskCache(dir, 1024*1024)

	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		val := bytes.Repeat([]byte{byte('A' + i)}, 4096)
		go func(b []byte) {
			defer wg.Done()
			dc.Put("same-key", b)
		}(val)
	}
	wg.Wait()

	f, size, ok := dc.Open("same-key")
	if !ok || f == nil {
		t.Fatalf("expected Open to succeed after concurrent Puts")
	}
	defer f.Close()
	if size != 4096 {
		t.Fatalf("expected size=4096, got %d", size)
	}
	got, err := io.ReadAll(f)
	if err != nil || len(got) != 4096 {
		t.Fatalf("read open cached file: len=%d err=%v", len(got), err)
	}
	for i := 1; i < len(got); i++ {
		if got[i] != got[0] {
			t.Fatalf("corrupted concurrent Put content at byte %d: %d != %d", i, got[i], got[0])
		}
	}
}

func TestGenerateThumbJPEGRejectsOversizedDimensionsBeforeFullDecode(t *testing.T) {
	// Synthesize a minimal PNG header claiming 20000 x 20000 pixels (400 MP > 50 MP guard)
	// without allocating a 400 MP image in the test itself.
	var buf bytes.Buffer
	buf.WriteString("\x89PNG\r\n\x1a\n")
	var ihdr [13]byte
	binary.BigEndian.PutUint32(ihdr[0:4], 20000)
	binary.BigEndian.PutUint32(ihdr[4:8], 20000)
	ihdr[8] = 8 // bit depth
	ihdr[9] = 6 // RGBA
	var lenBytes [4]byte
	binary.BigEndian.PutUint32(lenBytes[:], uint32(len(ihdr)))
	buf.Write(lenBytes[:])
	buf.WriteString("IHDR")
	buf.Write(ihdr[:])
	crc := crc32.NewIEEE()
	crc.Write([]byte("IHDR"))
	crc.Write(ihdr[:])
	var crcBytes [4]byte
	binary.BigEndian.PutUint32(crcBytes[:], crc.Sum32())
	buf.Write(crcBytes[:])

	if thumb, ok := GenerateThumbJPEG(buf.Bytes(), 360); ok || thumb != nil {
		t.Fatalf("expected oversized 20000x20000 PNG header to be rejected by DecodeConfig guard")
	}
}

func TestTempTrackerCleanOrphansPreservesActiveUploads(t *testing.T) {
	tmpDir := t.TempDir()
	activeFile := filepath.Join(tmpDir, "webui-up-active.tmp")
	orphanFile := filepath.Join(tmpDir, "dav-put-orphan.tmp")
	if err := os.WriteFile(activeFile, []byte("in-progress"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(orphanFile, []byte("crashed-leftover"), 0o600); err != nil {
		t.Fatal(err)
	}

	tracker := NewTempTracker()
	tracker.Register(activeFile)

	removed := tracker.CleanOrphans(tmpDir)
	if removed != 1 {
		t.Fatalf("expected 1 orphan file removed, got %d", removed)
	}
	if _, err := os.Stat(activeFile); err != nil {
		t.Fatalf("expected active temp file to be preserved: %v", err)
	}
	if _, err := os.Stat(orphanFile); !os.IsNotExist(err) {
		t.Fatalf("expected orphan temp file to be deleted, stat err=%v", err)
	}

	tracker.Unregister(activeFile)
	if removedAfter := tracker.CleanOrphans(tmpDir); removedAfter != 1 {
		t.Fatalf("expected unregistered temp file to be cleaned, got %d", removedAfter)
	}
}

func TestDiskCacheDeletePrefixUpdatesAccountingAndPreservesOtherKeys(t *testing.T) {
	dir := t.TempDir()
	dc := NewDiskCache(dir, 1024*1024)

	dc.Put("chunk_-100123_42_0", bytes.Repeat([]byte("A"), 512))
	dc.Put("chunk_-100123_42_512", bytes.Repeat([]byte("B"), 512))
	dc.Put("chunk_-100123_420_0", bytes.Repeat([]byte("C"), 256))
	dc.Put("entry-uuid-7", bytes.Repeat([]byte("D"), 128))

	removed := dc.DeletePrefix("chunk_-100123_42_")
	if removed != 2 {
		t.Fatalf("expected 2 prefix-matched chunks removed, got %d", removed)
	}
	if _, ok := dc.Get("chunk_-100123_42_0"); ok {
		t.Fatalf("expected chunk_-100123_42_0 to be deleted")
	}
	if _, ok := dc.Get("chunk_-100123_42_512"); ok {
		t.Fatalf("expected chunk_-100123_42_512 to be deleted")
	}
	if _, ok := dc.Get("chunk_-100123_420_0"); !ok {
		t.Fatalf("expected sibling message 420 chunk to remain intact")
	}
	if _, ok := dc.Get("entry-uuid-7"); !ok {
		t.Fatalf("expected unrelated media entry to remain intact")
	}
	cnt, total := dc.Stats()
	if cnt != 2 || total != 384 {
		t.Fatalf("expected 2 surviving files totaling 384 bytes, got count=%d bytes=%d", cnt, total)
	}
}
