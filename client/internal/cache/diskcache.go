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

// DiskCache is a thread-safe bounded disk LRU cache keyed by safe identifiers.
type DiskCache struct {
	dir string

	mu       sync.Mutex
	maxBytes int64
	evictMu  sync.Mutex
}

func NewDiskCache(dir string, maxBytes int64) *DiskCache {
	return &DiskCache{
		dir:      dir,
		maxBytes: maxBytes,
	}
}

func (c *DiskCache) SetMaxBytes(maxBytes int64) {
	c.mu.Lock()
	c.maxBytes = maxBytes
	c.mu.Unlock()
	if maxBytes > 0 {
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

func (c *DiskCache) pathFor(key string) string {
	return filepath.Join(c.dir, sanitizeKey(key)+".bin")
}

func (c *DiskCache) Get(key string) ([]byte, bool) {
	c.mu.Lock()
	enabled := c.maxBytes > 0
	c.mu.Unlock()
	if !enabled {
		return nil, false
	}
	p := c.pathFor(key)
	data, err := os.ReadFile(p)
	if err != nil || len(data) == 0 {
		return nil, false
	}
	now := time.Now()
	_ = os.Chtimes(p, now, now)
	return data, true
}

func (c *DiskCache) Put(key string, data []byte) {
	if len(data) == 0 {
		return
	}
	c.mu.Lock()
	maxB := c.maxBytes
	c.mu.Unlock()
	if maxB <= 0 || int64(len(data)) > maxB {
		return
	}
	if err := os.MkdirAll(c.dir, 0o755); err != nil {
		return
	}
	target := c.pathFor(key)
	tmp := target + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		_ = os.Remove(tmp)
		return
	}
	if err := os.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		return
	}
	go c.Evict()
}

func (c *DiskCache) Evict() {
	c.evictMu.Lock()
	defer c.evictMu.Unlock()

	c.mu.Lock()
	maxB := c.maxBytes
	c.mu.Unlock()
	if maxB <= 0 {
		return
	}
	entries, err := os.ReadDir(c.dir)
	if err != nil {
		return
	}
	type item struct {
		path  string
		size  int64
		mtime time.Time
	}
	var items []item
	var total int64
	for _, e := range entries {
		if e.IsDir() || strings.HasSuffix(e.Name(), ".tmp") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		items = append(items, item{
			path:  filepath.Join(c.dir, e.Name()),
			size:  info.Size(),
			mtime: info.ModTime(),
		})
		total += info.Size()
	}
	if total <= maxB {
		return
	}
	sort.Slice(items, func(i, j int) bool {
		return items[i].mtime.Before(items[j].mtime)
	})
	for _, it := range items {
		if total <= maxB {
			break
		}
		if err := os.Remove(it.path); err == nil {
			total -= it.size
		}
	}
}

func (c *DiskCache) Stats() (count int, totalBytes int64) {
	entries, err := os.ReadDir(c.dir)
	if err != nil {
		return 0, 0
	}
	for _, e := range entries {
		if e.IsDir() || strings.HasSuffix(e.Name(), ".tmp") {
			continue
		}
		if info, err := e.Info(); err == nil {
			count++
			totalBytes += info.Size()
		}
	}
	return count, totalBytes
}

func (c *DiskCache) Clear() error {
	entries, err := os.ReadDir(c.dir)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, e := range entries {
		_ = os.Remove(filepath.Join(c.dir, e.Name()))
	}
	return nil
}

// GenerateThumbJPEG decodes PNG/JPEG/GIF images using Go stdlib and downscales
// them to fit within maxDim x maxDim as a compact JPEG thumbnail (~10-30 KiB).
func GenerateThumbJPEG(raw []byte, maxDim int) ([]byte, bool) {
	if len(raw) == 0 {
		return nil, false
	}
	if maxDim <= 0 {
		maxDim = 360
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
			var sr, sg, sbAcc, sa uint64
			var samples uint64
			for sy := sy0; sy < sy1; sy += stepY {
				for sx := sx0; sx < sx1; sx += stepX {
					r, g, b, a := src.At(sx, sy).RGBA()
					// Alpha-composite onto white (0xffff)
					invA := uint64(0xffff - a)
					sr += uint64(r) + invA
					sg += uint64(g) + invA
					sbAcc += uint64(b) + invA
					sa += 0xffff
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
