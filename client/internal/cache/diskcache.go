package cache

import (
	"bytes"
	"image"
	"image/color"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	diskChtimesThrottle  = 5 * time.Minute
	maxThumbSourceDim    = 16384
	maxThumbSourcePixels = 50_000_000 // 50 MP bomb guard (~200 MB raw RGBA cap)
)

type diskEntry struct {
	fileName  string
	size      int64
	atime     time.Time
	diskMtime time.Time
}

// DiskCache is a thread-safe bounded disk LRU cache keyed by safe identifiers,
// backed by an in-memory metadata index to avoid per-Put directory walks and per-Get Chtimes syscalls.
type DiskCache struct {
	dir string

	mu         sync.Mutex
	maxBytes   int64
	loaded     bool
	entries    map[string]*diskEntry
	totalBytes int64

	evictMu sync.Mutex
}

func NewDiskCache(dir string, maxBytes int64) *DiskCache {
	return &DiskCache{
		dir:      dir,
		maxBytes: maxBytes,
		entries:  make(map[string]*diskEntry),
	}
}

func (c *DiskCache) Dir() string {
	return c.dir
}

func (c *DiskCache) SetMaxBytes(maxBytes int64) {
	c.mu.Lock()
	c.maxBytes = maxBytes
	needEvict := maxBytes > 0 && (!c.loaded || c.totalBytes > maxBytes)
	c.mu.Unlock()
	if needEvict {
		go c.Evict()
	}
}

func (c *DiskCache) MaxBytes() int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.maxBytes
}

func sanitizeKey(key string) string {
	var b strings.Builder
	b.Grow(len(key))
	for i := 0; i < len(key); i++ {
		ch := key[i]
		if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '-' || ch == '_' || ch == '.' {
			b.WriteByte(ch)
		} else {
			b.WriteByte('_')
		}
	}
	return b.String()
}

func (c *DiskCache) fileNameFor(key string) string {
	return sanitizeKey(key) + ".bin"
}

func (c *DiskCache) pathFor(key string) string {
	return filepath.Join(c.dir, c.fileNameFor(key))
}

func (c *DiskCache) ensureLoadedLocked() {
	if c.loaded {
		return
	}
	c.loaded = true
	if c.entries == nil {
		c.entries = make(map[string]*diskEntry)
	}
	c.totalBytes = 0
	dirEntries, err := os.ReadDir(c.dir)
	if err != nil {
		return
	}
	for _, de := range dirEntries {
		if de.IsDir() {
			continue
		}
		name := de.Name()
		if strings.HasSuffix(name, ".tmp") {
			if info, err := de.Info(); err == nil && time.Since(info.ModTime()) > time.Minute {
				_ = os.Remove(filepath.Join(c.dir, name))
			}
			continue
		}
		info, err := de.Info()
		if err != nil || info.Size() <= 0 {
			continue
		}
		mt := info.ModTime()
		c.entries[name] = &diskEntry{
			fileName:  name,
			size:      info.Size(),
			atime:     mt,
			diskMtime: mt,
		}
		c.totalBytes += info.Size()
	}
}

func (c *DiskCache) touchEntryLocked(fileName string, size int64, now time.Time) (shouldPersistMtime bool) {
	c.ensureLoadedLocked()
	ent, ok := c.entries[fileName]
	if !ok {
		c.entries[fileName] = &diskEntry{
			fileName:  fileName,
			size:      size,
			atime:     now,
			diskMtime: now,
		}
		c.totalBytes += size
		return true
	}
	if ent.size != size {
		c.totalBytes += size - ent.size
		ent.size = size
	}
	ent.atime = now
	if now.Sub(ent.diskMtime) >= diskChtimesThrottle {
		ent.diskMtime = now
		return true
	}
	return false
}

func (c *DiskCache) removeEntryLocked(fileName string) {
	if !c.loaded {
		return
	}
	if ent, ok := c.entries[fileName]; ok {
		c.totalBytes -= ent.size
		if c.totalBytes < 0 {
			c.totalBytes = 0
		}
		delete(c.entries, fileName)
	}
}

func (c *DiskCache) Get(key string) ([]byte, bool) {
	c.mu.Lock()
	enabled := c.maxBytes > 0
	c.mu.Unlock()
	if !enabled {
		return nil, false
	}
	fileName := c.fileNameFor(key)
	p := filepath.Join(c.dir, fileName)
	data, err := os.ReadFile(p)
	if err != nil || len(data) == 0 {
		c.mu.Lock()
		c.removeEntryLocked(fileName)
		c.mu.Unlock()
		return nil, false
	}
	now := time.Now()
	c.mu.Lock()
	persist := c.touchEntryLocked(fileName, int64(len(data)), now)
	c.mu.Unlock()
	if persist {
		_ = os.Chtimes(p, now, now)
	}
	return data, true
}

// Open returns an open read-only *os.File so HTTP handlers can stream cached media
// with zero-copy Range support via http.ServeContent instead of allocating full byte slices.
func (c *DiskCache) Open(key string) (*os.File, int64, bool) {
	c.mu.Lock()
	enabled := c.maxBytes > 0
	c.mu.Unlock()
	if !enabled {
		return nil, 0, false
	}
	fileName := c.fileNameFor(key)
	p := filepath.Join(c.dir, fileName)
	f, err := os.Open(p)
	if err != nil {
		c.mu.Lock()
		c.removeEntryLocked(fileName)
		c.mu.Unlock()
		return nil, 0, false
	}
	info, err := f.Stat()
	if err != nil || info.Size() <= 0 {
		_ = f.Close()
		c.mu.Lock()
		c.removeEntryLocked(fileName)
		c.mu.Unlock()
		return nil, 0, false
	}
	now := time.Now()
	c.mu.Lock()
	persist := c.touchEntryLocked(fileName, info.Size(), now)
	c.mu.Unlock()
	if persist {
		_ = os.Chtimes(p, now, now)
	}
	return f, info.Size(), true
}

func (c *DiskCache) Put(key string, data []byte) {
	if len(data) == 0 {
		return
	}
	c.mu.Lock()
	maxB := c.maxBytes
	if maxB > 0 && int64(len(data)) <= maxB {
		c.ensureLoadedLocked()
	}
	c.mu.Unlock()
	if maxB <= 0 || int64(len(data)) > maxB {
		return
	}
	if err := os.MkdirAll(c.dir, 0o755); err != nil {
		return
	}
	fileName := c.fileNameFor(key)
	target := filepath.Join(c.dir, fileName)

	tmpFile, err := os.CreateTemp(c.dir, ".put-*.tmp")
	if err != nil {
		return
	}
	tmpPath := tmpFile.Name()
	if _, err := tmpFile.Write(data); err != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
		return
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return
	}
	if err := os.Rename(tmpPath, target); err != nil {
		_ = os.Remove(tmpPath)
		return
	}

	now := time.Now()
	c.mu.Lock()
	c.ensureLoadedLocked()
	if prev, ok := c.entries[fileName]; ok {
		c.totalBytes -= prev.size
	}
	c.entries[fileName] = &diskEntry{
		fileName:  fileName,
		size:      int64(len(data)),
		atime:     now,
		diskMtime: now,
	}
	c.totalBytes += int64(len(data))
	overLimit := c.totalBytes > c.maxBytes
	c.mu.Unlock()

	if overLimit {
		go c.Evict()
	}
}

func (c *DiskCache) Evict() {
	c.evictMu.Lock()
	defer c.evictMu.Unlock()

	type candidate struct {
		fileName string
		size     int64
		atime    time.Time
	}

	c.mu.Lock()
	maxB := c.maxBytes
	if maxB <= 0 {
		c.mu.Unlock()
		return
	}
	c.ensureLoadedLocked()
	if c.totalBytes <= maxB {
		c.mu.Unlock()
		return
	}
	excess := c.totalBytes - maxB
	items := make([]candidate, 0, len(c.entries))
	for _, ent := range c.entries {
		items = append(items, candidate{
			fileName: ent.fileName,
			size:     ent.size,
			atime:    ent.atime,
		})
	}
	c.mu.Unlock()

	sort.Slice(items, func(i, j int) bool {
		return items[i].atime.Before(items[j].atime)
	})

	var freed int64
	var removed []string
	for _, it := range items {
		if freed >= excess {
			break
		}
		p := filepath.Join(c.dir, it.fileName)
		if err := os.Remove(p); err == nil || os.IsNotExist(err) {
			freed += it.size
			removed = append(removed, it.fileName)
		}
	}

	if len(removed) > 0 {
		c.mu.Lock()
		for _, fn := range removed {
			c.removeEntryLocked(fn)
		}
		c.mu.Unlock()
	}
}

func (c *DiskCache) Stats() (count int, totalBytes int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ensureLoadedLocked()
	return len(c.entries), c.totalBytes
}

func (c *DiskCache) Clear() error {
	c.evictMu.Lock()
	defer c.evictMu.Unlock()

	entries, err := os.ReadDir(c.dir)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	for _, e := range entries {
		_ = os.Remove(filepath.Join(c.dir, e.Name()))
	}

	c.mu.Lock()
	c.entries = make(map[string]*diskEntry)
	c.totalBytes = 0
	c.loaded = true
	c.mu.Unlock()
	return nil
}

func (c *DiskCache) DeletePrefix(prefix string) int {
	if prefix == "" {
		return 0
	}
	safePrefix := sanitizeKey(prefix)
	c.evictMu.Lock()
	defer c.evictMu.Unlock()

	c.mu.Lock()
	c.ensureLoadedLocked()
	var targets []string
	for name, ent := range c.entries {
		if strings.HasPrefix(name, safePrefix) {
			targets = append(targets, name)
			c.totalBytes -= ent.size
			delete(c.entries, name)
		}
	}
	if c.totalBytes < 0 {
		c.totalBytes = 0
	}
	c.mu.Unlock()

	for _, name := range targets {
		_ = os.Remove(filepath.Join(c.dir, name))
	}
	return len(targets)
}

// TempTracker tracks currently active upload/WebDAV temporary file paths so
// startup and cache-clear sweeps can safely reclaim orphaned .tmp files without
// disturbing in-flight transfers.
type TempTracker struct {
	mu     sync.Mutex
	active map[string]struct{}
}

func NewTempTracker() *TempTracker {
	return &TempTracker{
		active: make(map[string]struct{}),
	}
}

func (t *TempTracker) Register(path string) {
	if t == nil || strings.TrimSpace(path) == "" {
		return
	}
	clean := filepath.Clean(path)
	t.mu.Lock()
	t.active[clean] = struct{}{}
	t.mu.Unlock()
}

func (t *TempTracker) Unregister(path string) {
	if t == nil || strings.TrimSpace(path) == "" {
		return
	}
	clean := filepath.Clean(path)
	t.mu.Lock()
	delete(t.active, clean)
	t.mu.Unlock()
}

func (t *TempTracker) isActive(path string) bool {
	if t == nil {
		return false
	}
	clean := filepath.Clean(path)
	t.mu.Lock()
	_, ok := t.active[clean]
	t.mu.Unlock()
	return ok
}

// CleanOrphans deletes all non-active temporary files inside tempDir.
func (t *TempTracker) CleanOrphans(tempDir string) int {
	if strings.TrimSpace(tempDir) == "" {
		return 0
	}
	entries, err := os.ReadDir(tempDir)
	if err != nil {
		return 0
	}
	removed := 0
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		full := filepath.Join(tempDir, e.Name())
		if t.isActive(full) {
			continue
		}
		if err := os.Remove(full); err == nil {
			removed++
		}
	}
	return removed
}

// GenerateThumbJPEG decodes PNG/JPEG/GIF images using Go stdlib (after preflighting
// image dimensions against decompression bombs) and downscales them to maxDim x maxDim.
func GenerateThumbJPEG(raw []byte, maxDim int) ([]byte, bool) {
	if len(raw) == 0 {
		return nil, false
	}
	if maxDim <= 0 {
		maxDim = 360
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		return nil, false
	}
	if cfg.Width > maxThumbSourceDim || cfg.Height > maxThumbSourceDim || int64(cfg.Width)*int64(cfg.Height) > maxThumbSourcePixels {
		return nil, false
	}

	src, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, false
	}
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	if sw <= 0 || sh <= 0 {
		return nil, false
	}
	dw, dh := sw, sh
	if sw > maxDim || sh > maxDim {
		if sw >= sh {
			dw = maxDim
			dh = max(1, (sh*maxDim)/sw)
		} else {
			dh = maxDim
			dw = max(1, (sw*maxDim)/sh)
		}
	}

	samplePixel := buildFastSampler(src)

	// Render onto white background so transparent PNGs look crisp on Mineral Ledger light surfaces.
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
		for x := 0; x < dw; x++ {
			sx0 := sb.Min.X + (x*sw)/dw
			sx1 := sb.Min.X + ((x+1)*sw)/dw
			if sx1 <= sx0 {
				sx1 = sx0 + 1
			}
			if sx1 > sb.Max.X {
				sx1 = sb.Max.X
			}
			// Sample up to 4x4 grid inside the source box for fast anti-aliased box downscaling.
			stepY := max(1, (sy1-sy0)/4)
			stepX := max(1, (sx1-sx0)/4)
			var sr, sg, sbAcc uint64
			var samples uint64
			for sy := sy0; sy < sy1; sy += stepY {
				for sx := sx0; sx < sx1; sx += stepX {
					r, g, b, a := samplePixel(sx, sy)
					// Alpha-composite onto white (0xffff)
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

	var out bytes.Buffer
	if err := jpeg.Encode(&out, dst, &jpeg.Options{Quality: 82}); err != nil {
		return nil, false
	}
	return out.Bytes(), true
}

// buildFastSampler avoids per-pixel color.Color interface heap boxing for common decoded image types.
func buildFastSampler(src image.Image) func(x, y int) (r, g, b, a uint32) {
	switch im := src.(type) {
	case *image.YCbCr:
		return func(x, y int) (uint32, uint32, uint32, uint32) {
			yi := im.YOffset(x, y)
			ci := im.COffset(x, y)
			r8, g8, b8 := color.YCbCrToRGB(im.Y[yi], im.Cb[ci], im.Cr[ci])
			return uint32(r8) * 0x101, uint32(g8) * 0x101, uint32(b8) * 0x101, 0xffff
		}
	case *image.RGBA:
		return func(x, y int) (uint32, uint32, uint32, uint32) {
			i := im.PixOffset(x, y)
			p := im.Pix[i : i+4 : i+4]
			return uint32(p[0]) * 0x101, uint32(p[1]) * 0x101, uint32(p[2]) * 0x101, uint32(p[3]) * 0x101
		}
	case *image.NRGBA:
		return func(x, y int) (uint32, uint32, uint32, uint32) {
			i := im.PixOffset(x, y)
			p := im.Pix[i : i+4 : i+4]
			a := uint32(p[3]) * 0x101
			r := (uint32(p[0]) * a) / 0xff
			g := (uint32(p[1]) * a) / 0xff
			b := (uint32(p[2]) * a) / 0xff
			return r, g, b, a
		}
	default:
		return func(x, y int) (uint32, uint32, uint32, uint32) {
			return src.At(x, y).RGBA()
		}
	}
}
