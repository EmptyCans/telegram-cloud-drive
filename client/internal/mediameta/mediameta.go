package mediameta

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"io"
	"math"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	MaxCoverThumbDim    = 320
	maxSourceImageDim   = 16384
	maxSourceImagePixel = 50_000_000 // 50 MP bomb guard
	maxEmbeddedArtBytes = 16 * 1024 * 1024
	maxMetaTextRunes    = 160
)

// Info holds strictly whitelisted, privacy-safe media metadata stored under
// entries.storage_meta.media (never GPS coordinates, device serials, or comments).
type Info struct {
	Duration  float64 `json:"duration,omitempty"`
	Width     int     `json:"width,omitempty"`
	Height    int     `json:"height,omitempty"`
	Codec     string  `json:"codec,omitempty"`
	Title     string  `json:"title,omitempty"`
	Artist    string  `json:"artist,omitempty"`
	Album     string  `json:"album,omitempty"`
	Year      int     `json:"year,omitempty"`
	ThumbHash string  `json:"thumb_hash,omitempty"`
	HasThumb  bool    `json:"has_thumb,omitempty"`

	CoverJPEG []byte `json:"-"`
}

func (m *Info) IsEmpty() bool {
	if m == nil {
		return true
	}
	return m.Duration <= 0 &&
		m.Width <= 0 &&
		m.Height <= 0 &&
		m.Codec == "" &&
		m.Title == "" &&
		m.Artist == "" &&
		m.Album == "" &&
		m.Year <= 0 &&
		m.ThumbHash == "" &&
		!m.HasThumb &&
		len(m.CoverJPEG) == 0
}

func (m *Info) Sanitize() {
	if m == nil {
		return
	}
	if math.IsNaN(m.Duration) || math.IsInf(m.Duration, 0) || m.Duration < 0 || m.Duration > 86400*30 {
		m.Duration = 0
	} else {
		m.Duration = math.Round(m.Duration*100) / 100
	}
	if m.Width < 0 || m.Width > 65535 {
		m.Width = 0
	}
	if m.Height < 0 || m.Height > 65535 {
		m.Height = 0
	}
	if m.Width == 0 || m.Height == 0 {
		m.Width = 0
		m.Height = 0
	}
	m.Codec = cleanText(m.Codec, 32)
	m.Title = cleanText(m.Title, maxMetaTextRunes)
	m.Artist = cleanText(m.Artist, maxMetaTextRunes)
	m.Album = cleanText(m.Album, maxMetaTextRunes)
	if m.Year < 1000 || m.Year > 2999 {
		m.Year = 0
	}
	if len(m.ThumbHash) > 64 {
		m.ThumbHash = ""
	} else if m.ThumbHash != "" {
		if raw, err := base64.StdEncoding.DecodeString(m.ThumbHash); err != nil || len(raw) < 5 || len(raw) > 36 {
			m.ThumbHash = ""
		}
	}
}

// MergeClientFallback fills any missing fields in server-inspected metadata using
// client-extracted metadata (such as WebView2 <video> poster frame & codec info).
func (m *Info) MergeClientFallback(client *Info, clientThumbJPEG []byte) {
	if m == nil {
		return
	}
	if client != nil {
		client.Sanitize()
		if m.Duration <= 0 && client.Duration > 0 {
			m.Duration = client.Duration
		}
		if m.Width <= 0 && client.Width > 0 && client.Height > 0 {
			m.Width = client.Width
			m.Height = client.Height
		}
		if m.Codec == "" && client.Codec != "" {
			m.Codec = client.Codec
		}
		if m.Title == "" && client.Title != "" {
			m.Title = client.Title
		}
		if m.Artist == "" && client.Artist != "" {
			m.Artist = client.Artist
		}
		if m.Album == "" && client.Album != "" {
			m.Album = client.Album
		}
		if m.Year <= 0 && client.Year > 0 {
			m.Year = client.Year
		}
		if m.ThumbHash == "" && client.ThumbHash != "" {
			m.ThumbHash = client.ThumbHash
		}
	}
	if len(m.CoverJPEG) == 0 && len(clientThumbJPEG) > 0 {
		if jpg, hash, ok := NormalizeCover(clientThumbJPEG, MaxCoverThumbDim); ok {
			m.CoverJPEG = jpg
			m.ThumbHash = hash
			m.HasThumb = true
		}
	}
	if len(m.CoverJPEG) > 0 {
		m.HasThumb = true
	}
	m.Sanitize()
}

func cleanText(s string, maxRunes int) string {
	if s == "" {
		return ""
	}
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, "")
	}
	var b strings.Builder
	b.Grow(len(s))
	count := 0
	for _, r := range s {
		if r == 0 || r == '\uFEFF' || (unicode.IsControl(r) && r != ' ') {
			continue
		}
		if unicode.IsSpace(r) {
			r = ' '
		}
		b.WriteRune(r)
		count++
		if count >= maxRunes {
			break
		}
	}
	return strings.TrimSpace(b.String())
}

// Inspect extracts container & audio/video tag metadata plus embedded cover art
// from a seekable stream, and always rewinds rs to offset 0 before returning.
func Inspect(rs io.ReadSeeker, size int64, fileName string) *Info {
	if rs == nil || size <= 12 {
		return nil
	}
	defer func() {
		_, _ = rs.Seek(0, io.SeekStart)
	}()
	if _, err := rs.Seek(0, io.SeekStart); err != nil {
		return nil
	}

	var magic [16]byte
	n, _ := io.ReadFull(rs, magic[:])
	if n < 12 {
		return nil
	}
	_, _ = rs.Seek(0, io.SeekStart)

	ext := strings.ToLower(filepath.Ext(fileName))
	var (
		info     Info
		rawCover []byte
		matched  bool
	)

	switch {
	case bytes.Equal(magic[:4], []byte("fLaC")):
		matched = parseFLAC(rs, size, &info, &rawCover)
	case bytes.Equal(magic[:4], []byte("RIFF")) && bytes.Equal(magic[8:12], []byte("WAVE")):
		matched = parseWAV(rs, size, &info, &rawCover)
	case bytes.Equal(magic[:4], []byte("OggS")):
		matched = parseOgg(rs, size, &info, &rawCover)
	case bytes.Equal(magic[:4], []byte{0x1A, 0x45, 0xDF, 0xA3}):
		matched = parseEBML(rs, size, &info, &rawCover)
	case isISOBMFFMagic(magic[:12]) || ext == ".mp4" || ext == ".m4a" || ext == ".mov" || ext == ".m4v":
		matched = parseMP4(rs, size, &info, &rawCover)
	case bytes.Equal(magic[:3], []byte("ID3")) || isMPEGSync(magic[:2]) || ext == ".mp3":
		matched = parseMP3(rs, size, &info, &rawCover)
	}

	if !matched {
		return nil
	}

	if len(rawCover) > 0 && len(rawCover) <= maxEmbeddedArtBytes {
		if jpg, hash, ok := NormalizeCover(rawCover, MaxCoverThumbDim); ok {
			info.CoverJPEG = jpg
			info.ThumbHash = hash
			info.HasThumb = true
		}
	}

	info.Sanitize()
	if info.IsEmpty() {
		return nil
	}
	return &info
}

func isISOBMFFMagic(b []byte) bool {
	if len(b) < 8 {
		return false
	}
	switch string(b[4:8]) {
	case "ftyp", "moov", "mdat", "free", "skip", "wide", "styp":
		return true
	}
	return false
}

func isMPEGSync(b []byte) bool {
	return len(b) >= 2 && b[0] == 0xFF && (b[1]&0xE0) == 0xE0 && (b[1]&0x18) != 0x08 && (b[1]&0x06) != 0x00
}

// NormalizeCover safely decodes an embedded cover or extracted video frame,
// downscales it to fit within maxDim x maxDim JPEG (for Telegram Document.Thumb),
// and computes its compact 28-byte Base64 ThumbHash.
func NormalizeCover(raw []byte, maxDim int) ([]byte, string, bool) {
	if len(raw) == 0 || len(raw) > maxEmbeddedArtBytes {
		return nil, "", false
	}
	if maxDim <= 0 {
		maxDim = MaxCoverThumbDim
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		return nil, "", false
	}
	if cfg.Width > maxSourceImageDim || cfg.Height > maxSourceImageDim {
		return nil, "", false
	}
	if int64(cfg.Width)*int64(cfg.Height) > maxSourceImagePixel {
		return nil, "", false
	}

	src, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, "", false
	}
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	if sw <= 0 || sh <= 0 {
		return nil, "", false
	}

	dw, dh := sw, sh
	if sw > maxDim || sh > maxDim {
		if sw >= sh {
			dw = maxDim
			dh = max(1, (sh*maxDim+sw/2)/sw)
		} else {
			dh = maxDim
			dw = max(1, (sw*maxDim+sh/2)/sh)
		}
	}

	dst := scaleOpaqueRGBA(src, dw, dh)
	var out bytes.Buffer
	if err := jpeg.Encode(&out, dst, &jpeg.Options{Quality: 84}); err != nil {
		return nil, "", false
	}

	// Build <= 100x100 NRGBA for ThumbHash encoding
	tw, th := dw, dh
	if tw > 100 || th > 100 {
		if tw >= th {
			th = max(1, (th*100+tw/2)/tw)
			tw = 100
		} else {
			tw = max(1, (tw*100+th/2)/th)
			th = 100
		}
	}
	hashImg := scaleNRGBA(dst, tw, th)
	hashBytes := EncodeThumbHash(tw, th, hashImg.Pix)
	hashB64 := base64.StdEncoding.EncodeToString(hashBytes)
	return out.Bytes(), hashB64, true
}

func scaleOpaqueRGBA(src image.Image, dw, dh int) *image.RGBA {
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	dst := image.NewRGBA(image.Rect(0, 0, dw, dh))
	for y := 0; y < dh; y++ {
		sy0 := sb.Min.Y + (y*sh)/dh
		sy1 := sb.Min.Y + ((y+1)*sh)/dh
		if sy1 <= sy0 {
			sy1 = sy0 + 1
		}
		if sy1 > sb.Max.Y {
			sy1 = sb.Max.Y
		}
		stepY := max(1, (sy1-sy0)/4)
		for x := 0; x < dw; x++ {
			sx0 := sb.Min.X + (x*sw)/dw
			sx1 := sb.Min.X + ((x+1)*sw)/dw
			if sx1 <= sx0 {
				sx1 = sx0 + 1
			}
			if sx1 > sb.Max.X {
				sx1 = sb.Max.X
			}
			stepX := max(1, (sx1-sx0)/4)
			var sr, sg, sbAcc, samples uint64
			for sy := sy0; sy < sy1; sy += stepY {
				for sx := sx0; sx < sx1; sx += stepX {
					r, g, b, a := src.At(sx, sy).RGBA()
					invA := uint64(0xffff - a)
					sr += uint64(r) + invA
					sg += uint64(g) + invA
					sbAcc += uint64(b) + invA
					samples++
				}
			}
			if samples == 0 {
				dst.SetRGBA(x, y, color.RGBA{255, 255, 255, 255})
				continue
			}
			dst.SetRGBA(x, y, color.RGBA{
				R: uint8((sr / samples) >> 8),
				G: uint8((sg / samples) >> 8),
				B: uint8((sbAcc / samples) >> 8),
				A: 255,
			})
		}
	}
	return dst
}

func scaleNRGBA(src *image.RGBA, dw, dh int) *image.NRGBA {
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	dst := image.NewNRGBA(image.Rect(0, 0, dw, dh))
	for y := 0; y < dh; y++ {
		sy := sb.Min.Y + (y*sh)/dh
		for x := 0; x < dw; x++ {
			sx := sb.Min.X + (x*sw)/dw
			c := src.RGBAAt(sx, sy)
			dst.SetNRGBA(x, y, color.NRGBA{R: c.R, G: c.G, B: c.B, A: 255})
		}
	}
	return dst
}
