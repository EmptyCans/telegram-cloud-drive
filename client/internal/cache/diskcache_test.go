package cache

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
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
