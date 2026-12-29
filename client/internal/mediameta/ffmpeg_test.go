package mediameta

import (
	"bytes"
	"context"
	"image/jpeg"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func osCreateDummy(p string) (*os.File, error) {
	return os.Create(p)
}

func TestSpriteCacheEnvelopeRoundTrip(t *testing.T) {
	orig := &SpriteSheet{
		Cols:     8,
		Rows:     5,
		Count:    40,
		FrameW:   160,
		FrameH:   90,
		Duration: 120.5,
		JPEG:     []byte{0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 0xFF, 0xD9},
	}
	encoded, err := EncodeSpriteCacheEntry(orig)
	if err != nil {
		t.Fatalf("EncodeSpriteCacheEntry failed: %v", err)
	}
	got, hdrJSON, ok := DecodeSpriteCacheEntry(encoded)
	if !ok || got == nil {
		t.Fatalf("DecodeSpriteCacheEntry returned false")
	}
	if got.Cols != 8 || got.Rows != 5 || got.Count != 40 || got.FrameW != 160 || got.FrameH != 90 || got.Duration != 120.5 {
		t.Fatalf("unexpected decoded sprite sheet metadata: %+v (json=%s)", got, hdrJSON)
	}
	if !bytes.Equal(got.JPEG, orig.JPEG) {
		t.Fatalf("JPEG payload mismatch")
	}
}

func TestFFmpegGracefulFallbackWhenUnavailable(t *testing.T) {
	empty := ""
	ffmpegMu.Lock()
	prev := ffmpegOverride
	ffmpegOverride = &empty
	ffmpegMu.Unlock()
	t.Cleanup(func() {
		ffmpegMu.Lock()
		ffmpegOverride = prev
		ffmpegMu.Unlock()
	})

	if got := DetectFFmpeg(); got != "" {
		t.Fatalf("expected empty DetectFFmpeg when overridden, got %q", got)
	}
	if jpg, hash, ok := ExtractVideoCoverFFmpeg(context.Background(), "nonexistent.mp4", 10); ok || len(jpg) > 0 || hash != "" {
		t.Fatalf("expected clean fallback when ffmpeg absent")
	}
	if _, err := GenerateSpriteSheetFFmpeg(context.Background(), "nonexistent.mp4", 10); err == nil {
		t.Fatalf("expected error from GenerateSpriteSheetFFmpeg when ffmpeg absent")
	}
}

func TestCustomConfiguredFFmpegPathAndDirectoryResolution(t *testing.T) {
	dir := t.TempDir()
	binName := "ffmpeg"
	if filepath.Separator == '\\' {
		binName = "ffmpeg.exe"
	}
	fakeBin := filepath.Join(dir, binName)
	if err := exec.Command("go", "version").Run(); err == nil {
		// Create a non-empty placeholder file to verify path & directory resolution
	}
	if err := writeDummyFile(fakeBin); err != nil {
		t.Fatalf("write dummy ffmpeg: %v", err)
	}
	t.Cleanup(func() {
		SetConfiguredFFmpegPath("")
	})

	// Directory path automatically resolves to <dir>/ffmpeg(.exe)
	resolved, err := ResolveCustomFFmpegPath(dir)
	if err != nil {
		t.Fatalf("ResolveCustomFFmpegPath(dir) failed: %v", err)
	}
	if !SameExecutablePath(resolved, fakeBin) {
		t.Fatalf("expected %q, got %q", fakeBin, resolved)
	}

	// Non-existent custom path returns validation error
	if _, err := ResolveCustomFFmpegPath(filepath.Join(dir, "missing", binName)); err == nil {
		t.Fatalf("expected error for missing custom ffmpeg path")
	}

	SetConfiguredFFmpegPath(fakeBin)
	eff, _, cfgPath, src := FFmpegStatus()
	if src != "custom" || !SameExecutablePath(eff, fakeBin) || !SameExecutablePath(cfgPath, fakeBin) {
		t.Fatalf("unexpected custom FFmpegStatus: eff=%q cfg=%q src=%q", eff, cfgPath, src)
	}
}

func writeDummyFile(p string) error {
	f, err := osCreateDummy(p)
	if err != nil {
		return err
	}
	_, _ = f.Write([]byte("stub"))
	return f.Close()
}

func TestFFmpegCoverAndSpriteExtraction(t *testing.T) {
	ff := DetectFFmpeg()
	if ff == "" {
		t.Skip("system ffmpeg not installed; skipping live ffmpeg integration test")
	}

	tmpVid := filepath.Join(t.TempDir(), "synthetic.mp4")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// Build a 6-second synthetic video where the first 1.2s is solid black and 1.2s..6s is colorful testsrc,
	// verifying both smart black-frame avoidance and multi-tile sprite sheet generation!
	cmd := exec.CommandContext(ctx, ff,
		"-nostdin", "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "color=c=black:s=640x360:r=15:d=1.2",
		"-f", "lavfi", "-i", "testsrc=s=640x360:r=15:d=4.8",
		"-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0,format=yuv420p[v]",
		"-map", "[v]",
		"-g", "15",
		tmpVid,
	)
	configureSubprocess(cmd)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Skipf("ffmpeg lavfi/encoder unavailable in test environment (%v: %s)", err, string(out))
	}

	coverJPG, thumbHash, ok := ExtractVideoCoverFFmpeg(ctx, tmpVid, 6.0)
	if !ok || len(coverJPG) == 0 || thumbHash == "" {
		t.Fatalf("ExtractVideoCoverFFmpeg failed: ok=%v len=%d hash=%q", ok, len(coverJPG), thumbHash)
	}
	coverImg, err := jpeg.Decode(bytes.NewReader(coverJPG))
	if err != nil {
		t.Fatalf("decode cover JPEG: %v", err)
	}
	_, std := frameLuminanceStats(coverImg)
	if std < 8 {
		t.Fatalf("expected non-black smart retry frame with stddev >= 8, got %.2f", std)
	}

	sheet, err := GenerateSpriteSheetFFmpeg(ctx, tmpVid, 6.0)
	if err != nil {
		t.Fatalf("GenerateSpriteSheetFFmpeg failed: %v", err)
	}
	if sheet.Count < 3 || sheet.FrameW != 160 || sheet.FrameH != 90 || len(sheet.JPEG) == 0 {
		t.Fatalf("unexpected sprite sheet dimensions: %+v", sheet)
	}
	sheetImg, err := jpeg.Decode(bytes.NewReader(sheet.JPEG))
	if err != nil {
		t.Fatalf("decode sprite JPEG: %v", err)
	}
	if sheetImg.Bounds().Dx() != sheet.Cols*160 || sheetImg.Bounds().Dy() != sheet.Rows*90 {
		t.Fatalf("sprite image bounds %v != %dx%d", sheetImg.Bounds(), sheet.Cols*160, sheet.Rows*90)
	}
}
