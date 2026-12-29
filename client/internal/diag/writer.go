package diag

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	maxDiagFileBytes = 10 * 1024 * 1024 // 10 MiB per rolling NDJSON segment
	maxDiagFiles     = 5                // 50 MiB total disk cap under data/diag/
	diskQueueCap     = 1024
	diskBufBytes     = 64 * 1024
)

type rollingDiskWriter struct {
	dir     string
	ch      chan []byte
	stopCh  chan struct{}
	wg      sync.WaitGroup
	dropped atomic.Uint64

	mu      sync.Mutex
	curFile *os.File
	curBuf  *bufio.Writer
	curSize int64
}

func newRollingDiskWriter(dir string) *rollingDiskWriter {
	if strings.TrimSpace(dir) == "" {
		return nil
	}
	w := &rollingDiskWriter{
		dir:    dir,
		ch:     make(chan []byte, diskQueueCap),
		stopCh: make(chan struct{}),
	}
	w.wg.Add(1)
	go w.loop()
	return w
}

// Enqueue submits an NDJSON line without ever blocking the caller.
func (w *rollingDiskWriter) Enqueue(record any) {
	if w == nil {
		return
	}
	raw, err := json.Marshal(record)
	if err != nil || len(raw) == 0 {
		return
	}
	select {
	case w.ch <- raw:
	default:
		w.dropped.Add(1)
	}
}

func (w *rollingDiskWriter) Dropped() uint64 {
	if w == nil {
		return 0
	}
	return w.dropped.Load()
}

func (w *rollingDiskWriter) Close() {
	if w == nil {
		return
	}
	close(w.stopCh)
	w.wg.Wait()
}

func (w *rollingDiskWriter) loop() {
	defer w.wg.Done()
	flushTicker := time.NewTicker(1 * time.Second)
	defer flushTicker.Stop()

	defer func() {
		// Drain remaining buffered lines on clean shutdown.
		for {
			select {
			case line := <-w.ch:
				w.writeLine(line)
			default:
				w.closeCurrentFile()
				return
			}
		}
	}()

	for {
		select {
		case <-w.stopCh:
			return
		case line := <-w.ch:
			w.writeLine(line)
		case <-flushTicker.C:
			w.flushCurrent()
		}
	}
}

func (w *rollingDiskWriter) openNextFileLocked() error {
	w.closeCurrentFileLocked()
	if err := os.MkdirAll(w.dir, 0o755); err != nil {
		return err
	}
	pruneDiagFiles(w.dir, maxDiagFiles-1)
	name := fmt.Sprintf("diag-%s-%04d.ndjson", time.Now().UTC().Format("20060102-150405"), time.Now().Nanosecond()/1e5)
	fullPath := filepath.Join(w.dir, name)
	f, err := os.OpenFile(fullPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	st, _ := f.Stat()
	var sz int64
	if st != nil {
		sz = st.Size()
	}
	w.curFile = f
	w.curBuf = bufio.NewWriterSize(f, diskBufBytes)
	w.curSize = sz
	return nil
}

func (w *rollingDiskWriter) writeLine(line []byte) {
	w.mu.Lock()
	defer w.mu.Unlock()

	if w.curFile == nil || w.curSize+int64(len(line))+1 > maxDiagFileBytes {
		if err := w.openNextFileLocked(); err != nil {
			return
		}
	}
	n, err := w.curBuf.Write(line)
	w.curSize += int64(n)
	if err == nil {
		if err := w.curBuf.WriteByte('\n'); err == nil {
			w.curSize++
		}
	}
}

func (w *rollingDiskWriter) flushCurrent() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.curBuf != nil {
		_ = w.curBuf.Flush()
	}
}

func (w *rollingDiskWriter) closeCurrentFile() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.closeCurrentFileLocked()
}

func (w *rollingDiskWriter) closeCurrentFileLocked() {
	if w.curBuf != nil {
		_ = w.curBuf.Flush()
		w.curBuf = nil
	}
	if w.curFile != nil {
		_ = w.curFile.Close()
		w.curFile = nil
	}
	w.curSize = 0
}

func listDiagFilesSorted(dir string) []string {
	if strings.TrimSpace(dir) == "" {
		return nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var paths []string
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if strings.HasPrefix(name, "diag-") && strings.HasSuffix(name, ".ndjson") {
			paths = append(paths, filepath.Join(dir, name))
		}
	}
	sort.Strings(paths)
	return paths
}

func pruneDiagFiles(dir string, keepMax int) {
	if keepMax < 0 {
		keepMax = 0
	}
	files := listDiagFilesSorted(dir)
	for len(files) > keepMax {
		_ = os.Remove(files[0])
		files = files[1:]
	}
}

// DiskStats returns the number and total byte size of persisted NDJSON diagnostic files in dir.
func DiskStats(dir string) (filesCount int, totalBytes int64) {
	for _, p := range listDiagFilesSorted(dir) {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			filesCount++
			totalBytes += st.Size()
		}
	}
	return filesCount, totalBytes
}

// ClearDiskLogs deletes all persisted NDJSON files in dir.
func ClearDiskLogs(dir string) {
	for _, p := range listDiagFilesSorted(dir) {
		_ = os.Remove(p)
	}
}

// ReadTailDiskEvents reads up to maxEvents newest persisted Event records across rolling NDJSON files.
func ReadTailDiskEvents(dir string, maxEvents int) []Event {
	if maxEvents <= 0 {
		return nil
	}
	files := listDiagFilesSorted(dir)
	if len(files) == 0 {
		return nil
	}
	var collected []Event
	// Read from newest file backward so we stop as soon as we have maxEvents.
	for i := len(files) - 1; i >= 0 && len(collected) < maxEvents; i-- {
		raw, err := os.ReadFile(files[i])
		if err != nil || len(raw) == 0 {
			continue
		}
		lines := bytes.Split(bytes.TrimSpace(raw), []byte{'\n'})
		for j := len(lines) - 1; j >= 0 && len(collected) < maxEvents; j-- {
			line := bytes.TrimSpace(lines[j])
			if len(line) == 0 {
				continue
			}
			var ev Event
			if json.Unmarshal(line, &ev) == nil && ev.Kind != "" {
				collected = append(collected, ev)
			}
		}
	}
	// Reverse back into chronological order.
	for l, r := 0, len(collected)-1; l < r; l, r = l+1, r-1 {
		collected[l], collected[r] = collected[r], collected[l]
	}
	return collected
}
