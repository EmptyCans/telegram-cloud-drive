package dav

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/webdav"

	"github.com/innboom/telegram-cloud-drive/client/internal/cache"
	"github.com/innboom/telegram-cloud-drive/client/internal/cloud"
	"github.com/innboom/telegram-cloud-drive/client/internal/diag"
	"github.com/innboom/telegram-cloud-drive/client/internal/mediameta"
	"github.com/innboom/telegram-cloud-drive/client/internal/store"
	"github.com/innboom/telegram-cloud-drive/client/internal/syncer"
	"github.com/innboom/telegram-cloud-drive/client/internal/tg"
)

type MediaBackend interface {
	UploadStream(ctx context.Context, chatID int64, name, mimeType string, r io.Reader, size int64, onProgress func(uploaded, total int64)) (*tg.UploadResult, error)
	OpenStream(ctx context.Context, chatID int64, messageID int, fallbackSize int64) (*tg.StreamReader, int64, error)
	DeleteMessages(ctx context.Context, chatID int64, messageIDs []int) error
}

type Config struct {
	Prefix        string
	TempDir       string
	StorageChatID int64
	Username      string
	Password      string
	Store         *store.Store
	Cloud         *cloud.Client
	Syncer        *syncer.Syncer
	Media         MediaBackend
	LockSystem    webdav.LockSystem
	TempTracker   *cache.TempTracker
	ThumbCache    *cache.DiskCache
	MediaCache    *cache.DiskCache
}

const maxDavUploadBytes int64 = 2000 * 1024 * 1024

type putTrackerKey struct{}
type copyReadTrackerKey struct{}

type putBodyTracker struct {
	rc       io.ReadCloser
	expected int64

	mu      sync.Mutex
	read    int64
	sawEOF  bool
	readErr error
}

func (t *putBodyTracker) Read(p []byte) (int, error) {
	if t.rc == nil {
		t.mu.Lock()
		t.sawEOF = true
		t.mu.Unlock()
		return 0, io.EOF
	}
	n, err := t.rc.Read(p)
	t.mu.Lock()
	t.read += int64(n)
	if errors.Is(err, io.EOF) {
		t.sawEOF = true
	} else if err != nil && t.readErr == nil {
		t.readErr = err
	}
	t.mu.Unlock()
	return n, err
}

func (t *putBodyTracker) Close() error {
	if t.rc == nil {
		return nil
	}
	return t.rc.Close()
}

func (t *putBodyTracker) VerifyComplete() error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.readErr != nil {
		return t.readErr
	}
	if !t.sawEOF {
		return io.ErrUnexpectedEOF
	}
	if t.expected >= 0 && t.read != t.expected {
		return io.ErrUnexpectedEOF
	}
	return nil
}

type copyReadTracker struct {
	mu  sync.Mutex
	err error
}

func (c *copyReadTracker) recordErr(err error) {
	if err == nil || errors.Is(err, io.EOF) {
		return
	}
	c.mu.Lock()
	if c.err == nil {
		c.err = err
	}
	c.mu.Unlock()
}

func (c *copyReadTracker) Err() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.err
}

func NewHandler(cfg Config) http.Handler {
	if cfg.Prefix == "" {
		cfg.Prefix = "/dav"
	}
	lockSys := cfg.LockSystem
	if lockSys == nil {
		lockSys = webdav.NewMemLS()
	}
	davFS := &driveFS{
		tempDir:       cfg.TempDir,
		tempTracker:   cfg.TempTracker,
		storageChatID: cfg.StorageChatID,
		store:         cfg.Store,
		cloud:         cfg.Cloud,
		syncer:        cfg.Syncer,
		media:         cfg.Media,
		thumbCache:    cfg.ThumbCache,
		mediaCache:    cfg.MediaCache,
	}
	h := &webdav.Handler{
		Prefix:     cfg.Prefix,
		FileSystem: davFS,
		LockSystem: lockSys,
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if cfg.Username != "" || cfg.Password != "" {
			u, p, ok := r.BasicAuth()
			uOK := subtle.ConstantTimeCompare([]byte(u), []byte(cfg.Username)) == 1
			pOK := subtle.ConstantTimeCompare([]byte(p), []byte(cfg.Password)) == 1
			if !ok || !uOK || !pOK {
				w.Header().Set("WWW-Authenticate", `Basic realm="Telegram Cloud Drive Local WebDAV"`)
				http.Error(w, "Unauthorized", http.StatusUnauthorized)
				return
			}
		}
		switch r.Method {
		case http.MethodGet, http.MethodHead:
			// Pre-populate Content-Type from local SQLite metadata when extension is unknown
			// so net/http.ServeContent never performs a 512-byte sniff read (which would trigger
			// a 2.5 MiB MTProto prefetch on HEAD probes).
			relPath := strings.TrimPrefix(r.URL.Path, cfg.Prefix)
			if mime.TypeByExtension(filepath.Ext(relPath)) == "" && cfg.Store != nil {
				if res, err := cfg.Store.ResolvePath(r.Context(), relPath); err == nil && res.Exists && !res.IsRoot && res.Entry.Kind == "file" {
					w.Header().Set("Content-Type", res.Entry.MimeType())
				}
			}
		case http.MethodPut:
			if r.ContentLength > maxDavUploadBytes {
				http.Error(w, fmt.Sprintf("file size exceeds %d MiB limit", maxDavUploadBytes/(1024*1024)), http.StatusRequestEntityTooLarge)
				return
			}
			tracker := &putBodyTracker{
				rc:       r.Body,
				expected: r.ContentLength,
			}
			r = r.WithContext(context.WithValue(r.Context(), putTrackerKey{}, tracker))
			r.Body = tracker
		case "COPY":
			r = r.WithContext(context.WithValue(r.Context(), copyReadTrackerKey{}, &copyReadTracker{}))
		}
		h.ServeHTTP(w, r)
	})
}

type driveFS struct {
	tempDir       string
	tempTracker   *cache.TempTracker
	storageChatID int64
	store         *store.Store
	cloud         *cloud.Client
	syncer        *syncer.Syncer
	media         MediaBackend
	thumbCache    *cache.DiskCache
	mediaCache    *cache.DiskCache
}

func cleanDavPath(name string) string {
	p := path.Clean("/" + strings.ReplaceAll(name, "\\", "/"))
	return p
}

func (d *driveFS) Mkdir(ctx context.Context, name string, _ os.FileMode) error {
	p := cleanDavPath(name)
	if p == "/" {
		return os.ErrExist
	}
	res, err := d.store.ResolvePath(ctx, p)
	if err != nil {
		return err
	}
	if res.Exists {
		if ctx.Value(copyReadTrackerKey{}) != nil && res.Entry.Kind == "file" {
			if err := d.removeEntry(ctx, res.Entry.ID); err != nil {
				return err
			}
		} else {
			return os.ErrExist
		}
	}
	if !res.ParentExists {
		return os.ErrNotExist
	}
	if _, err := d.cloud.CreateFolder(ctx, res.ParentID, res.Name); err != nil {
		return mapCloudErr(err)
	}
	if d.syncer != nil {
		_, _ = d.syncer.SyncOnce(ctx)
	}
	return nil
}

func (d *driveFS) Stat(ctx context.Context, name string) (os.FileInfo, error) {
	p := cleanDavPath(name)
	res, err := d.store.ResolvePath(ctx, p)
	if err != nil {
		return nil, err
	}
	if !res.Exists {
		return nil, os.ErrNotExist
	}
	if res.IsRoot {
		return entryFileInfo{name: "/", isDir: true, modTime: time.Now().UTC()}, nil
	}
	return entryToFileInfo(res.Entry), nil
}

func (d *driveFS) deleteMessageBatches(ctx context.Context, batches map[int64][]int) {
	if d.media == nil || len(batches) == 0 {
		return
	}
	for cid, mids := range batches {
		if cid != 0 && len(mids) > 0 {
			_ = d.media.DeleteMessages(ctx, cid, mids)
		}
	}
}

func (d *driveFS) removeEntry(ctx context.Context, entryID string) error {
	var batches map[int64][]int
	if d.media != nil {
		batches, _ = d.store.CollectUnsharedTelegramRefs(ctx, entryID, d.storageChatID)
	}
	if _, err := d.cloud.DeleteEntry(ctx, entryID); err != nil {
		return mapCloudErr(err)
	}
	d.deleteMessageBatches(ctx, batches)
	if d.syncer != nil {
		_, _ = d.syncer.SyncOnce(ctx)
	}
	return nil
}

func (d *driveFS) RemoveAll(ctx context.Context, name string) error {
	p := cleanDavPath(name)
	if p == "/" {
		return os.ErrPermission
	}
	res, err := d.store.ResolvePath(ctx, p)
	if err != nil {
		return err
	}
	if !res.Exists {
		return os.ErrNotExist
	}
	// During WebDAV COPY onto an existing file, x/net/webdav calls RemoveAll(dst) before reading src.
	// Defer file replacement to davWriteFile.Close() (or Mkdir if src is a folder) so an aborted COPY preserves dst.
	if ctx.Value(copyReadTrackerKey{}) != nil && res.Entry.Kind == "file" {
		return nil
	}
	return d.removeEntry(ctx, res.Entry.ID)
}

func (d *driveFS) Rename(ctx context.Context, oldName, newName string) error {
	oldPath := cleanDavPath(oldName)
	newPath := cleanDavPath(newName)
	if oldPath == "/" || newPath == "/" {
		return os.ErrPermission
	}
	if oldPath == newPath {
		return nil
	}
	src, err := d.store.ResolvePath(ctx, oldPath)
	if err != nil {
		return err
	}
	if !src.Exists {
		return os.ErrNotExist
	}
	dst, err := d.store.ResolvePath(ctx, newPath)
	if err != nil {
		return err
	}
	if !dst.ParentExists {
		return os.ErrNotExist
	}
	if dst.Exists {
		var batches map[int64][]int
		if d.media != nil {
			batches, _ = d.store.CollectUnsharedTelegramRefs(ctx, dst.Entry.ID, d.storageChatID)
		}
		if _, err := d.cloud.DeleteEntry(ctx, dst.Entry.ID); err != nil {
			return mapCloudErr(err)
		}
		d.deleteMessageBatches(ctx, batches)
	}

	sameParent := ptrEqual(src.ParentID, dst.ParentID)
	if !sameParent {
		if err := d.cloud.MoveEntry(ctx, src.Entry.ID, dst.ParentID); err != nil {
			return mapCloudErr(err)
		}
	}
	if src.Entry.Name != dst.Name {
		if err := d.cloud.RenameEntry(ctx, src.Entry.ID, dst.Name); err != nil {
			return mapCloudErr(err)
		}
	}
	if d.syncer != nil {
		_, _ = d.syncer.SyncOnce(ctx)
	}
	return nil
}

func (d *driveFS) OpenFile(ctx context.Context, name string, flag int, _ os.FileMode) (webdav.File, error) {
	p := cleanDavPath(name)
	res, err := d.store.ResolvePath(ctx, p)
	if err != nil {
		return nil, err
	}

	isWrite := flag&(os.O_WRONLY|os.O_RDWR|os.O_CREATE|os.O_TRUNC|os.O_APPEND) != 0
	if isWrite {
		if res.IsRoot || (res.Exists && res.Entry.Kind == "folder") {
			return nil, os.ErrPermission
		}
		if !res.ParentExists {
			return nil, os.ErrNotExist
		}
		if flag&os.O_EXCL != 0 && res.Exists {
			return nil, os.ErrExist
		}
		if inImg, _ := d.store.IsInImageHost(ctx, res.ParentID); inImg {
			return nil, os.ErrPermission
		}
		if d.media == nil {
			return nil, errors.New("未启用 Telegram MTProto 引擎，当前本地 WebDAV 仅支持只读浏览")
		}
		if err := os.MkdirAll(d.tempDir, 0o755); err != nil {
			return nil, err
		}
		tmpFile, err := os.CreateTemp(d.tempDir, "dav-put-*.tmp")
		if err != nil {
			return nil, err
		}
		tmpPath := tmpFile.Name()
		if d.tempTracker != nil {
			d.tempTracker.Register(tmpPath)
		}
		putTracker, _ := ctx.Value(putTrackerKey{}).(*putBodyTracker)
		copyTracker, _ := ctx.Value(copyReadTrackerKey{}).(*copyReadTracker)
		return &davWriteFile{
			fs:          d,
			reqCtx:      ctx,
			putTracker:  putTracker,
			copyTracker: copyTracker,
			parentID:    res.ParentID,
			name:        res.Name,
			tmp:         tmpFile,
			tmpPath:     tmpPath,
		}, nil
	}

	if !res.Exists {
		return nil, os.ErrNotExist
	}
	if res.IsRoot {
		return &davDir{
			fs:   d,
			ctx:  ctx,
			info: entryFileInfo{name: "/", isDir: true, modTime: time.Now().UTC()},
		}, nil
	}
	if res.Entry.Kind == "folder" {
		id := res.Entry.ID
		return &davDir{
			fs:       d,
			ctx:      ctx,
			folderID: &id,
			info:     entryToFileInfo(res.Entry),
		}, nil
	}
	copyTracker, _ := ctx.Value(copyReadTrackerKey{}).(*copyReadTracker)
	return &davReadFile{
		fs:          d,
		ctx:         ctx,
		entry:       res.Entry,
		info:        entryToFileInfo(res.Entry),
		copyTracker: copyTracker,
	}, nil
}

type entryFileInfo struct {
	name    string
	size    int64
	isDir   bool
	modTime time.Time
	mime    string
	etag    string
}

func entryToFileInfo(e *store.Entry) entryFileInfo {
	return entryFileInfo{
		name:    e.Name,
		size:    e.FileSize(),
		isDir:   e.Kind == "folder",
		modTime: e.CreatedTime(),
		mime:    e.MimeType(),
		etag:    fmt.Sprintf(`"%s-%d"`, e.ID, e.SyncSeq),
	}
}

func (fi entryFileInfo) Name() string       { return fi.name }
func (fi entryFileInfo) Size() int64        { return fi.size }
func (fi entryFileInfo) IsDir() bool        { return fi.isDir }
func (fi entryFileInfo) ModTime() time.Time { return fi.modTime }
func (fi entryFileInfo) Sys() any           { return nil }
func (fi entryFileInfo) Mode() os.FileMode {
	if fi.isDir {
		return fs.ModeDir | 0o755
	}
	return 0o644
}
func (fi entryFileInfo) ContentType(_ context.Context) (string, error) {
	if fi.isDir {
		return "", webdav.ErrNotImplemented
	}
	if fi.mime != "" && fi.mime != "application/octet-stream" {
		return fi.mime, nil
	}
	if byExt := mime.TypeByExtension(filepath.Ext(fi.name)); byExt != "" {
		return byExt, nil
	}
	return "application/octet-stream", nil
}
func (fi entryFileInfo) ETag(_ context.Context) (string, error) {
	if fi.etag == "" {
		return "", webdav.ErrNotImplemented
	}
	return fi.etag, nil
}

type davDir struct {
	fs       *driveFS
	ctx      context.Context
	folderID *string
	info     entryFileInfo
	loaded   bool
	entries  []os.FileInfo
	pos      int
}

func (d *davDir) Close() error                       { return nil }
func (d *davDir) Read([]byte) (int, error)           { return 0, os.ErrInvalid }
func (d *davDir) Write([]byte) (int, error)          { return 0, os.ErrPermission }
func (d *davDir) Seek(int64, int) (int64, error)     { return 0, os.ErrInvalid }
func (d *davDir) Stat() (os.FileInfo, error)         { return d.info, nil }
func (d *davDir) Readdir(count int) ([]os.FileInfo, error) {
	if !d.loaded {
		rctx := d.ctx
		if rctx == nil {
			rctx = context.Background()
		}
		children, err := d.fs.store.ListChildren(rctx, d.folderID)
		if err != nil {
			return nil, err
		}
		d.entries = make([]os.FileInfo, 0, len(children))
		for i := range children {
			d.entries = append(d.entries, entryToFileInfo(&children[i]))
		}
		d.loaded = true
	}
	if count <= 0 {
		out := d.entries[d.pos:]
		d.pos = len(d.entries)
		return out, nil
	}
	if d.pos >= len(d.entries) {
		return nil, io.EOF
	}
	end := d.pos + count
	if end > len(d.entries) {
		end = len(d.entries)
	}
	out := d.entries[d.pos:end]
	d.pos = end
	return out, nil
}

type davReadFile struct {
	fs          *driveFS
	ctx         context.Context
	entry       *store.Entry
	info        entryFileInfo
	copyTracker *copyReadTracker
	mu          sync.Mutex
	stream      *tg.StreamReader
	offset      int64
	closed      bool
}

func (f *davReadFile) Stat() (os.FileInfo, error) { return f.info, nil }
func (f *davReadFile) Readdir(int) ([]os.FileInfo, error) {
	return nil, os.ErrInvalid
}
func (f *davReadFile) Write([]byte) (int, error) { return 0, os.ErrPermission }

func (f *davReadFile) ensureStreamLocked() error {
	if f.stream != nil {
		return nil
	}
	sctx := f.ctx
	if sctx == nil {
		sctx = context.Background()
	}
	if f.entry.FileSize() == 0 && (f.entry.TelegramMessageID == nil || *f.entry.TelegramMessageID == "") {
		f.stream = tg.NewStreamReader(sctx, 0, 512*1024, 2, func(_ context.Context, _ int64, _ int) ([]byte, error) {
			return nil, nil
		})
		return nil
	}
	if f.fs.media == nil {
		return errors.New("未启用 Telegram MTProto 引擎，无法读取文件内容")
	}
	chatID := f.fs.storageChatID
	if f.entry.TelegramChatID != nil && *f.entry.TelegramChatID != "" {
		if parsed, err := strconv.ParseInt(*f.entry.TelegramChatID, 10, 64); err == nil {
			chatID = parsed
		}
	}
	msgID := 0
	if f.entry.TelegramMessageID != nil && *f.entry.TelegramMessageID != "" {
		msgID, _ = strconv.Atoi(*f.entry.TelegramMessageID)
	}
	if msgID <= 0 {
		return fmt.Errorf("文件 %q 缺少 telegram_message_id", f.entry.Name)
	}
	if diag.Enabled() {
		diag.BindMessageEntry(fmt.Sprintf("%d:%d", chatID, msgID), f.entry.ID, f.entry.Name)
	}
	sctx = diag.WithOrigin(sctx, "webdav")
	stream, _, err := f.fs.media.OpenStream(sctx, chatID, msgID, f.entry.FileSize())
	if err != nil {
		return err
	}
	if f.offset > 0 {
		if _, err := stream.Seek(f.offset, io.SeekStart); err != nil {
			_ = stream.Close()
			return err
		}
	}
	f.stream = stream
	return nil
}

func (f *davReadFile) Read(p []byte) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.closed {
		if f.copyTracker != nil {
			f.copyTracker.recordErr(io.ErrClosedPipe)
		}
		return 0, io.ErrClosedPipe
	}
	if err := f.ensureStreamLocked(); err != nil {
		if f.copyTracker != nil {
			f.copyTracker.recordErr(err)
		}
		return 0, err
	}
	n, err := f.stream.Read(p)
	f.offset += int64(n)
	if f.copyTracker != nil {
		f.copyTracker.recordErr(err)
	}
	return n, err
}

func (f *davReadFile) Seek(offset int64, whence int) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.closed {
		return 0, errors.New("file closed")
	}
	var next int64
	switch whence {
	case io.SeekStart:
		next = offset
	case io.SeekCurrent:
		next = f.offset + offset
	case io.SeekEnd:
		next = f.info.size + offset
	default:
		return 0, errors.New("invalid whence")
	}
	if next < 0 {
		return 0, errors.New("negative seek")
	}
	f.offset = next
	if f.stream != nil {
		if _, err := f.stream.Seek(next, io.SeekStart); err != nil {
			return 0, err
		}
	}
	return f.offset, nil
}

func (f *davReadFile) Close() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.closed = true
	if f.stream != nil {
		err := f.stream.Close()
		f.stream = nil
		return err
	}
	return nil
}

type davWriteFile struct {
	fs          *driveFS
	reqCtx      context.Context
	putTracker  *putBodyTracker
	copyTracker *copyReadTracker
	parentID    *string
	name        string
	tmp         *os.File
	tmpPath     string
	written     int64
	writeErr    error
	closed      bool
}

func (w *davWriteFile) Read(p []byte) (int, error)           { return w.tmp.Read(p) }
func (w *davWriteFile) Seek(off int64, wh int) (int64, error) { return w.tmp.Seek(off, wh) }
func (w *davWriteFile) Readdir(int) ([]os.FileInfo, error)    { return nil, os.ErrInvalid }
func (w *davWriteFile) Stat() (os.FileInfo, error) {
	return entryFileInfo{name: w.name, size: w.written, modTime: time.Now().UTC()}, nil
}

func (w *davWriteFile) Write(p []byte) (int, error) {
	if w.writeErr != nil {
		return 0, w.writeErr
	}
	if w.reqCtx != nil {
		if err := w.reqCtx.Err(); err != nil {
			w.writeErr = err
			return 0, err
		}
	}
	if w.written+int64(len(p)) > maxDavUploadBytes {
		w.writeErr = fmt.Errorf("file size exceeds %d MiB limit", maxDavUploadBytes/(1024*1024))
		return 0, w.writeErr
	}
	n, err := w.tmp.Write(p)
	w.written += int64(n)
	if err != nil {
		w.writeErr = err
	}
	return n, err
}

func (w *davWriteFile) Close() error {
	if w.closed {
		return nil
	}
	w.closed = true
	defer func() {
		_ = w.tmp.Close()
		if w.fs.tempTracker != nil {
			w.fs.tempTracker.Unregister(w.tmpPath)
		}
		_ = os.Remove(w.tmpPath)
	}()

	if w.writeErr != nil {
		return w.writeErr
	}
	if w.reqCtx != nil {
		if err := w.reqCtx.Err(); err != nil {
			return err
		}
	}
	if w.putTracker != nil {
		if err := w.putTracker.VerifyComplete(); err != nil {
			return fmt.Errorf("incomplete WebDAV PUT body: %w", err)
		}
	}
	if w.copyTracker != nil {
		if err := w.copyTracker.Err(); err != nil {
			return fmt.Errorf("incomplete WebDAV COPY source read: %w", err)
		}
	}

	fi, statErr := w.tmp.Stat()
	if statErr != nil {
		return statErr
	}
	size := fi.Size()
	if size != w.written {
		return io.ErrShortWrite
	}
	if _, err := w.tmp.Seek(0, io.SeekStart); err != nil {
		return err
	}

	baseCtx := context.Background()
	if w.reqCtx != nil {
		baseCtx = w.reqCtx
	}
	ctx, cancel := context.WithTimeout(baseCtx, 30*time.Minute)
	defer cancel()

	mimeType := mime.TypeByExtension(filepath.Ext(w.name))
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}

	metaInfo := mediameta.Inspect(w.tmp, size, w.name)
	var spriteCachePayload []byte
	if size > 0 && mediameta.IsVideoFileName(w.name) && mediameta.DetectFFmpeg() != "" {
		_ = w.tmp.Sync()
		if metaInfo == nil {
			metaInfo = &mediameta.Info{}
		}
		if metaInfo.Duration <= 0 || metaInfo.Width <= 0 {
			dur, pw, ph := mediameta.ProbeVideoBasicFFmpeg(ctx, w.tmpPath)
			if metaInfo.Duration <= 0 && dur > 0 {
				metaInfo.Duration = dur
			}
			if metaInfo.Width <= 0 && pw > 0 && ph > 0 {
				metaInfo.Width = pw
				metaInfo.Height = ph
			}
		}
		if len(metaInfo.CoverJPEG) == 0 {
			if jpg, th, ok := mediameta.ExtractVideoCoverFFmpeg(ctx, w.tmpPath, metaInfo.Duration); ok {
				metaInfo.CoverJPEG = jpg
				metaInfo.ThumbHash = th
				metaInfo.HasThumb = true
			}
		}
		metaInfo.Sanitize()
		if w.fs.mediaCache != nil && (metaInfo.Duration <= 0 || metaInfo.Duration >= 1.5) {
			if sheet, serr := mediameta.GenerateSpriteSheetFFmpeg(ctx, w.tmpPath, metaInfo.Duration); serr == nil && sheet != nil {
				if metaInfo.Duration <= 0 && sheet.Duration > 0 {
					metaInfo.Duration = sheet.Duration
					metaInfo.Sanitize()
				}
				spriteCachePayload, _ = mediameta.EncodeSpriteCacheEntry(sheet)
			}
		}
		if metaInfo.IsEmpty() {
			metaInfo = nil
		}
	}
	if _, err := w.tmp.Seek(0, io.SeekStart); err != nil {
		return err
	}
	var (
		upRes *tg.UploadResult
		err   error
	)
	if richUp, ok := w.fs.media.(tg.RichMediaUploader); ok && metaInfo != nil && len(metaInfo.CoverJPEG) > 0 {
		upRes, err = richUp.UploadStreamWithOptions(ctx, w.fs.storageChatID, w.name, mimeType, w.tmp, size, tg.UploadOptions{
			ThumbJPEG: metaInfo.CoverJPEG,
		}, nil)
	} else {
		upRes, err = w.fs.media.UploadStream(ctx, w.fs.storageChatID, w.name, mimeType, w.tmp, size, nil)
	}
	_ = w.tmp.Close()
	if err != nil {
		return err
	}

	metaMap := map[string]any{"sha256": upRes.SHA256}
	if metaInfo != nil && !metaInfo.IsEmpty() {
		metaMap["media"] = metaInfo
	}
	metaBytes, _ := json.Marshal(metaMap)
	req := cloud.RegisterRequest{
		Parent:      w.parentID,
		Name:        w.name,
		Mime:        upRes.Mime,
		Size:        upRes.Size,
		StorageMode: "mtproto",
		StorageMeta: metaBytes,
		Overwrite:   true,
	}
	if upRes.Size > 0 {
		req.TelegramChatID = strconv.FormatInt(upRes.ChatID, 10)
		req.TelegramMessageID = strconv.Itoa(upRes.MessageID)
	}

	regResp, err := w.fs.cloud.RegisterEntry(ctx, req)
	if err != nil {
		if upRes.MessageID > 0 {
			_ = w.fs.media.DeleteMessages(context.Background(), upRes.ChatID, []int{upRes.MessageID})
		}
		return mapCloudErr(err)
	}

	if regResp != nil && regResp.ID != "" {
		if w.fs.thumbCache != nil && metaInfo != nil && len(metaInfo.CoverJPEG) > 0 {
			w.fs.thumbCache.Put(fmt.Sprintf("%s-%d", regResp.ID, regResp.SyncSeq), metaInfo.CoverJPEG)
		}
		if w.fs.mediaCache != nil && len(spriteCachePayload) > 0 {
			w.fs.mediaCache.Put(fmt.Sprintf("sprite_%s_%d", regResp.ID, regResp.SyncSeq), spriteCachePayload)
		}
	}

	if w.fs.syncer != nil {
		_, _ = w.fs.syncer.SyncOnce(ctx)
	}
	if len(regResp.Replaced) > 0 && w.fs.media != nil {
		candidates, excludedIDs := cloud.ReplacedTelegramRefs(regResp.Replaced, w.fs.storageChatID)
		batches, ferr := w.fs.store.FilterUnsharedTelegramRefs(ctx, candidates, excludedIDs, w.fs.storageChatID)
		if ferr == nil {
			w.fs.deleteMessageBatches(ctx, batches)
		}
	}
	return nil
}

func ptrEqual(a, b *string) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return *a == *b
}

func mapCloudErr(err error) error {
	var apiErr *cloud.APIError
	if errors.As(err, &apiErr) {
		switch apiErr.Status {
		case http.StatusNotFound:
			return os.ErrNotExist
		case http.StatusConflict:
			return os.ErrExist
		case http.StatusForbidden, http.StatusUnauthorized:
			return os.ErrPermission
		}
	}
	return err
}
