package mediameta

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	SpriteTileWidth  = 160
	SpriteTileHeight = 90
	spriteCacheMagic = "TCD_SPRITE1\n"
)

var (
	ffmpegMu             sync.Mutex
	ffmpegConfiguredPath string
	ffmpegCachedAutoBin  string
	ffmpegCheckedAt      time.Time
	ffmpegOverride       *string // used in unit tests to simulate missing ffmpeg
)

func cleanFFmpegCandidate(raw string) string {
	return strings.Trim(strings.TrimSpace(raw), `"'`)
}

// ResolveCustomFFmpegPath validates a user-specified ffmpeg binary path (or directory containing ffmpeg).
func ResolveCustomFFmpegPath(raw string) (string, error) {
	p := cleanFFmpegCandidate(raw)
	if p == "" {
		return "", nil
	}
	if st, err := os.Stat(p); err == nil {
		if !st.IsDir() {
			if abs, aerr := filepath.Abs(p); aerr == nil {
				return abs, nil
			}
			return filepath.Clean(p), nil
		}
		var names []string
		if runtime.GOOS == "windows" {
			names = []string{"ffmpeg.exe", "ffmpeg"}
		} else {
			names = []string{"ffmpeg"}
		}
		for _, n := range names {
			cand := filepath.Join(p, n)
			if cst, cerr := os.Stat(cand); cerr == nil && !cst.IsDir() {
				if abs, aerr := filepath.Abs(cand); aerr == nil {
					return abs, nil
				}
				return filepath.Clean(cand), nil
			}
		}
		return "", errors.New("指定目录中未找到 ffmpeg 可执行文件")
	}
	if lp, err := exec.LookPath(p); err == nil && lp != "" {
		if abs, aerr := filepath.Abs(lp); aerr == nil {
			return abs, nil
		}
		return lp, nil
	}
	return "", errors.New("指定的 FFmpeg 路径不存在或不是可执行文件")
}

// SetConfiguredFFmpegPath sets or clears the user-configured ffmpeg binary path from config.toml.
func SetConfiguredFFmpegPath(raw string) {
	cleaned := cleanFFmpegCandidate(raw)
	ffmpegMu.Lock()
	ffmpegConfiguredPath = cleaned
	ffmpegMu.Unlock()
}

func detectAutoFFmpegLocked(force bool) string {
	if ffmpegOverride != nil {
		return *ffmpegOverride
	}
	if !force && ffmpegCachedAutoBin != "" {
		if st, err := os.Stat(ffmpegCachedAutoBin); err == nil && !st.IsDir() {
			return ffmpegCachedAutoBin
		}
		ffmpegCachedAutoBin = ""
	}
	if !force && !ffmpegCheckedAt.IsZero() && time.Since(ffmpegCheckedAt) < 30*time.Second {
		return ""
	}
	ffmpegCheckedAt = time.Now()
	ffmpegCachedAutoBin = ""

	if p, err := exec.LookPath("ffmpeg"); err == nil && p != "" {
		ffmpegCachedAutoBin = p
		return p
	}

	var candidates []string
	if exe, err := os.Executable(); err == nil && exe != "" {
		exeDir := filepath.Dir(exe)
		if runtime.GOOS == "windows" {
			candidates = append(candidates, filepath.Join(exeDir, "ffmpeg.exe"))
		} else {
			candidates = append(candidates, filepath.Join(exeDir, "ffmpeg"))
		}
	}
	if runtime.GOOS == "windows" {
		if scoopDir := strings.TrimSpace(os.Getenv("SCOOP")); scoopDir != "" {
			candidates = append(candidates, filepath.Join(scoopDir, "shims", "ffmpeg.exe"))
		}
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			candidates = append(candidates, filepath.Join(home, "scoop", "shims", "ffmpeg.exe"))
		}
		if localApp := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localApp != "" {
			candidates = append(candidates, filepath.Join(localApp, "Microsoft", "WinGet", "Links", "ffmpeg.exe"))
		}
		if progData := strings.TrimSpace(os.Getenv("ProgramData")); progData != "" {
			candidates = append(candidates, filepath.Join(progData, "chocolatey", "bin", "ffmpeg.exe"))
		}
	}
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			ffmpegCachedAutoBin = c
			return c
		}
	}
	return ""
}

// DetectAutoFFmpeg returns the system auto-detected ffmpeg path (ignoring any custom override).
func DetectAutoFFmpeg() string {
	ffmpegMu.Lock()
	defer ffmpegMu.Unlock()
	return detectAutoFFmpegLocked(false)
}

// ForceDetectAutoFFmpeg bypasses the 30-second negative cache TTL and immediately re-probes the system.
func ForceDetectAutoFFmpeg() string {
	ffmpegMu.Lock()
	defer ffmpegMu.Unlock()
	return detectAutoFFmpegLocked(true)
}

// FFmpegStatus reports the effective binary path, auto-detected default path, configured override, and active source ("custom" | "auto" | "invalid" | "").
func FFmpegStatus() (effective, detected, configured, source string) {
	ffmpegMu.Lock()
	defer ffmpegMu.Unlock()
	if ffmpegOverride != nil {
		ov := *ffmpegOverride
		if ov != "" {
			return ov, ov, "", "auto"
		}
		return "", "", "", ""
	}
	detected = detectAutoFFmpegLocked(false)
	configured = ffmpegConfiguredPath
	if configured != "" {
		if resolved, err := ResolveCustomFFmpegPath(configured); err == nil && resolved != "" {
			return resolved, detected, configured, "custom"
		}
		return "", detected, configured, "invalid"
	}
	if detected != "" {
		return detected, detected, "", "auto"
	}
	return "", "", "", ""
}

// SameExecutablePath compares two filesystem paths with OS-appropriate case sensitivity.
func SameExecutablePath(a, b string) bool {
	ca := filepath.Clean(cleanFFmpegCandidate(a))
	cb := filepath.Clean(cleanFFmpegCandidate(b))
	if ca == "" || cb == "" {
		return ca == cb
	}
	if absA, err := filepath.Abs(ca); err == nil {
		ca = absA
	}
	if absB, err := filepath.Abs(cb); err == nil {
		cb = absB
	}
	if runtime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

// DetectFFmpeg returns the active ffmpeg executable path (configured custom path first, otherwise auto-detected).
func DetectFFmpeg() string {
	eff, _, _, _ := FFmpegStatus()
	return eff
}

// IsVideoFileName reports whether fileName has a video container extension suitable for frame extraction.
func IsVideoFileName(fileName string) bool {
	switch strings.ToLower(filepath.Ext(fileName)) {
	case ".mp4", ".m4v", ".mov", ".mkv", ".webm", ".avi", ".ts", ".mts", ".m2ts", ".flv", ".wmv":
		return true
	}
	return false
}

// ProbeMediaDurationFFmpeg extracts duration & dimensions via ffmpeg stderr or ffprobe if pure-Go container parsing
// encountered an exotic container (such as AVI, MPEG-TS, FLV, or HEVC raw annex-B).
func ProbeVideoBasicFFmpeg(ctx context.Context, inputSource string) (durationSec float64, width, height int) {
	ff := DetectFFmpeg()
	if ff == "" || strings.TrimSpace(inputSource) == "" {
		return 0, 0, 0
	}
	ffprobe := strings.TrimSuffix(ff, filepath.Ext(ff)) + "probe" + filepath.Ext(ff)
	// Handle "ffmpeg" -> "ffprobe" properly:
	base := filepath.Base(ff)
	ext := filepath.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	if strings.EqualFold(stem, "ffmpeg") {
		ffprobe = filepath.Join(filepath.Dir(ff), "ffprobe"+ext)
	}
	if _, err := os.Stat(ffprobe); err != nil {
		if lp, lerr := exec.LookPath("ffprobe"); lerr == nil {
			ffprobe = lp
		} else {
			return 0, 0, 0
		}
	}

	pctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	cmd := exec.CommandContext(pctx, ffprobe,
		"-v", "error",
		"-select_streams", "v:0",
		"-show_entries", "stream=width,height:format=duration",
		"-of", "json",
		inputSource,
	)
	configureSubprocess(cmd)
	out, err := cmd.Output()
	if err != nil || len(out) == 0 {
		return 0, 0, 0
	}
	var parsed struct {
		Streams []struct {
			Width  int `json:"width"`
			Height int `json:"height"`
		} `json:"streams"`
		Format struct {
			Duration string `json:"duration"`
		} `json:"format"`
	}
	if json.Unmarshal(out, &parsed) != nil {
		return 0, 0, 0
	}
	if len(parsed.Streams) > 0 {
		width = parsed.Streams[0].Width
		height = parsed.Streams[0].Height
	}
	if d, err := strconv.ParseFloat(strings.TrimSpace(parsed.Format.Duration), 64); err == nil && d > 0 && !math.IsNaN(d) && !math.IsInf(d, 0) {
		durationSec = math.Round(d*100) / 100
	}
	return durationSec, width, height
}

func runFFmpegSingleJPEG(ctx context.Context, ffmpegBin, inputSource string, seekSec float64, scaleFilter string, timeout time.Duration) ([]byte, error) {
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	args := []string{
		"-nostdin",
		"-hide_banner",
		"-loglevel", "error",
	}
	if seekSec > 0.01 {
		args = append(args, "-ss", fmt.Sprintf("%.3f", seekSec))
	}
	args = append(args,
		"-i", inputSource,
		"-frames:v", "1",
		"-vf", scaleFilter,
		"-q:v", "4",
		"-f", "image2pipe",
		"-vcodec", "mjpeg",
		"pipe:1",
	)
	cmd := exec.CommandContext(cctx, ffmpegBin, args...)
	configureSubprocess(cmd)
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	if err := cmd.Run(); err != nil {
		if stdout.Len() > 64 {
			return stdout.Bytes(), nil
		}
		return nil, err
	}
	if stdout.Len() == 0 {
		return nil, errors.New("empty ffmpeg frame output")
	}
	return stdout.Bytes(), nil
}

func frameLuminanceStats(img image.Image) (mean, stddev float64) {
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return 0, 0
	}
	stepX := max(1, w/32)
	stepY := max(1, h/32)
	var sum, sumSq float64
	var n float64
	for y := b.Min.Y; y < b.Max.Y; y += stepY {
		for x := b.Min.X; x < b.Max.X; x += stepX {
			r, g, bl, _ := img.At(x, y).RGBA()
			lum := 0.299*float64(r>>8) + 0.587*float64(g>>8) + 0.114*float64(bl>>8)
			sum += lum
			sumSq += lum * lum
			n++
		}
	}
	if n == 0 {
		return 0, 0
	}
	mean = sum / n
	variance := max(0.0, sumSq/n-mean*mean)
	return mean, math.Sqrt(variance)
}

// ExtractVideoCoverFFmpeg extracts a non-black representative keyframe JPEG (<=320px) + ThumbHash
// using fast input seeking (-ss before -i). Degrades cleanly to (_, _, false) when ffmpeg is absent.
func ExtractVideoCoverFFmpeg(ctx context.Context, inputSource string, durationSec float64) ([]byte, string, bool) {
	ff := DetectFFmpeg()
	if ff == "" || strings.TrimSpace(inputSource) == "" {
		return nil, "", false
	}

	seek1 := 0.5
	if durationSec > 0.4 {
		seek1 = min(5.0, max(0.15, durationSec*0.10))
	}
	const coverFilter = "scale='min(320,iw)':-2"
	raw, err := runFFmpegSingleJPEG(ctx, ff, inputSource, seek1, coverFilter, 10*time.Second)
	if (err != nil || len(raw) == 0) && seek1 > 0 {
		raw, err = runFFmpegSingleJPEG(ctx, ff, inputSource, 0, coverFilter, 8*time.Second)
	}
	if err != nil || len(raw) == 0 {
		return nil, "", false
	}

	if img, _, derr := image.Decode(bytes.NewReader(raw)); derr == nil {
		mean, std := frameLuminanceStats(img)
		isSolid := (mean < 14 && std < 8) || (mean > 243 && std < 6)
		if isSolid && durationSec > 3.0 && ctx.Err() == nil {
			seek2 := min(16.0, durationSec*0.28)
			if math.Abs(seek2-seek1) > 0.4 {
				if raw2, err2 := runFFmpegSingleJPEG(ctx, ff, inputSource, seek2, coverFilter, 8*time.Second); err2 == nil && len(raw2) > 0 {
					if img2, _, derr2 := image.Decode(bytes.NewReader(raw2)); derr2 == nil {
						_, std2 := frameLuminanceStats(img2)
						if std2 > std {
							raw = raw2
						}
					}
				}
			}
		}
	}

	return NormalizeCover(raw, MaxCoverThumbDim)
}

// SpriteSheet holds metadata and composite JPEG bytes for a video timeline scrub preview grid.
type SpriteSheet struct {
	Cols            int     `json:"cols"`
	Rows            int     `json:"rows"`
	Count           int     `json:"count"`
	FrameW          int     `json:"frame_w"`
	FrameH          int     `json:"frame_h"`
	Duration        float64 `json:"duration,omitempty"`
	ExtractedFrames int     `json:"-"`
	JPEG            []byte  `json:"-"`
}

func EncodeSpriteCacheEntry(s *SpriteSheet) ([]byte, error) {
	if s == nil || len(s.JPEG) == 0 || s.Cols <= 0 || s.Rows <= 0 || s.Count <= 0 {
		return nil, errors.New("invalid sprite sheet")
	}
	hdr, err := json.Marshal(s)
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	buf.Grow(len(spriteCacheMagic) + len(hdr) + 1 + len(s.JPEG))
	buf.WriteString(spriteCacheMagic)
	buf.Write(hdr)
	buf.WriteByte('\n')
	buf.Write(s.JPEG)
	return buf.Bytes(), nil
}

func DecodeSpriteCacheEntry(raw []byte) (*SpriteSheet, string, bool) {
	if len(raw) <= len(spriteCacheMagic)+16 || !bytes.HasPrefix(raw, []byte(spriteCacheMagic)) {
		return nil, "", false
	}
	rest := raw[len(spriteCacheMagic):]
	nl := bytes.IndexByte(rest, '\n')
	if nl <= 2 || nl+1 >= len(rest) {
		return nil, "", false
	}
	hdrBytes := rest[:nl]
	jpgBytes := rest[nl+1:]
	if len(jpgBytes) < 32 || jpgBytes[0] != 0xFF || jpgBytes[1] != 0xD8 {
		return nil, "", false
	}
	var sheet SpriteSheet
	if json.Unmarshal(hdrBytes, &sheet) != nil || sheet.Cols <= 0 || sheet.Rows <= 0 || sheet.Count <= 0 {
		return nil, "", false
	}
	sheet.JPEG = jpgBytes
	return &sheet, string(hdrBytes), true
}

// GenerateSpriteSheetFFmpeg builds a compact 160x90 tiled keyframe JPEG sprite sheet using fast
// input-seek (-ss) sampling so even multi-gigabyte videos never decode sequentially from 0:00.
// Local files sample up to 40 frames (8x5) in parallel; HTTP streams sample up to 8 frames (4x2) sequentially.
func GenerateSpriteSheetFFmpeg(ctx context.Context, inputSource string, durationSec float64) (*SpriteSheet, error) {
	ff := DetectFFmpeg()
	if ff == "" {
		return nil, errors.New("ffmpeg not installed")
	}
	if strings.TrimSpace(inputSource) == "" {
		return nil, errors.New("empty input source")
	}
	if durationSec <= 0 {
		d, _, _ := ProbeVideoBasicFFmpeg(ctx, inputSource)
		durationSec = d
	}
	if durationSec < 1.5 {
		return nil, errors.New("video too short for timeline sprite sheet")
	}

	isHTTP := strings.HasPrefix(strings.ToLower(inputSource), "http://") ||
		strings.HasPrefix(strings.ToLower(inputSource), "https://")

	maxFrames := 40
	cols := 8
	workers := min(4, max(1, runtime.NumCPU()))
	perFrameTimeout := 8 * time.Second
	if isHTTP {
		maxFrames = 8
		cols = 4
		workers = 1 // strictly sequential over MTProto stream to avoid connection bursts
		perFrameTimeout = 8 * time.Second
	}

	// Choose frame count proportional to duration (at least 1 frame every ~2.5s for short clips, capped at maxFrames).
	count := int(math.Ceil(durationSec / 2.5))
	if count < 4 {
		count = 4
	}
	if count > maxFrames {
		count = maxFrames
	}
	if count < cols {
		cols = count
	}
	rows := (count + cols - 1) / cols

	const tileFilter = "scale=160:90:force_original_aspect_ratio=decrease,pad=160:90:(ow-iw)/2:(oh-ih)/2:black"

	frames := make([]image.Image, count)
	type job struct {
		idx int
		ts  float64
	}
	jobs := make(chan job, count)
	for i := 0; i < count; i++ {
		// Sample centers of each equal interval [(i+0.5)/count * duration], clamped safely inside [0, duration-0.15].
		ts := ((float64(i) + 0.5) / float64(count)) * durationSec
		if ts > durationSec-0.15 {
			ts = max(0, durationSec-0.15)
		}
		jobs <- job{idx: i, ts: ts}
	}
	close(jobs)

	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			consecutiveFails := 0
			for j := range jobs {
				if ctx.Err() != nil {
					return
				}
				raw, err := runFFmpegSingleJPEG(ctx, ff, inputSource, j.ts, tileFilter, perFrameTimeout)
				if err != nil || len(raw) == 0 {
					consecutiveFails++
					if isHTTP && consecutiveFails >= 2 {
						return
					}
					continue
				}
				consecutiveFails = 0
				if img, err := jpeg.Decode(bytes.NewReader(raw)); err == nil {
					frames[j.idx] = img
				}
			}
		}()
	}
	wg.Wait()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}

	valid := 0
	var lastValid image.Image
	for i := range frames {
		if frames[i] != nil {
			valid++
			lastValid = frames[i]
		} else if lastValid != nil {
			frames[i] = lastValid
		}
	}
	if valid == 0 {
		return nil, errors.New("no decodable video frames extracted")
	}
	// Backfill any leading nil slots with the first valid frame
	var firstValid image.Image
	for _, f := range frames {
		if f != nil {
			firstValid = f
			break
		}
	}
	for i := range frames {
		if frames[i] == nil {
			frames[i] = firstValid
		}
	}

	sheetImg := image.NewRGBA(image.Rect(0, 0, cols*SpriteTileWidth, rows*SpriteTileHeight))
	draw.Draw(sheetImg, sheetImg.Bounds(), &image.Uniform{C: color.RGBA{9, 9, 11, 255}}, image.Point{}, draw.Src)

	for i := 0; i < count; i++ {
		col := i % cols
		row := i / cols
		dstRect := image.Rect(
			col*SpriteTileWidth,
			row*SpriteTileHeight,
			(col+1)*SpriteTileWidth,
			(row+1)*SpriteTileHeight,
		)
		draw.Draw(sheetImg, dstRect, frames[i], frames[i].Bounds().Min, draw.Src)
	}

	var out bytes.Buffer
	if err := jpeg.Encode(&out, sheetImg, &jpeg.Options{Quality: 78}); err != nil {
		return nil, err
	}

	return &SpriteSheet{
		Cols:            cols,
		Rows:            rows,
		Count:           count,
		FrameW:          SpriteTileWidth,
		FrameH:          SpriteTileHeight,
		Duration:        math.Round(durationSec*100) / 100,
		ExtractedFrames: valid,
		JPEG:            out.Bytes(),
	}, nil
}
