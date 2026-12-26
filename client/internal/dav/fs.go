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

	"github.com/innboom/telegram-cloud-drive/client/internal/cloud"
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
}

func NewHandler(cfg Config) http.Handler {
	if cfg.Prefix == "" {
		cfg.Prefix = "/dav"
	}
	davFS := &driveFS{
		tempDir:       cfg.TempDir,
		storageChatID: cfg.StorageChatID,
		store:         cfg.Store,
		cloud:         cfg.Cloud,
		syncer:        cfg.Syncer,
		media:         cfg.Media,
	}
	h := &webdav.Handler{
		Prefix:     cfg.Prefix,
		FileSystem: davFS,
		LockSystem: webdav.NewMemLS(),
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
		h.ServeHTTP(w, r)
	})
}

type driveFS struct {
	tempDir       string
	storageChatID int64
	store         *store.Store
	cloud         *cloud.Client
	syncer        *syncer.Syncer
	media         MediaBackend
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
		return os.ErrExist
	}
	if !res.ParentExists {
		return os.ErrNotExist
	}
	if _, err := d.cloud.CreateFolder(ctx, res.ParentID, res.Name); err != nil {
		return mapCloudErr(err)
	}
	_, _ = d.syncer.SyncOnce(ctx)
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
	if _, err := d.cloud.DeleteEntry(ctx, res.Entry.ID); err != nil {
		return mapCloudErr(err)
	}
	if d.media != nil && res.Entry.Kind == "file" && res.Entry.TelegramMessageID != nil {
		cid := d.storageChatID
		if res.Entry.TelegramChatID != nil && *res.Entry.TelegramChatID != "" {
			if parsed, err := strconv.ParseInt(*res.Entry.TelegramChatID, 10, 64); err == nil {
				cid = parsed
			}
		}
		if mid, err := strconv.Atoi(*res.Entry.TelegramMessageID); err == nil && mid > 0 {
			_ = d.media.DeleteMessages(ctx, cid, []int{mid})
		}
	}
	_, _ = d.syncer.SyncOnce(ctx)
	return nil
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
		if _, err := d.cloud.DeleteEntry(ctx, dst.Entry.ID); err != nil {
			return mapCloudErr(err)
		}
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
	_, _ = d.syncer.SyncOnce(ctx)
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
		return &davWriteFile{
			fs:       d,
			parentID: res.ParentID,
			name:     res.Name,
			tmp:      tmpFile,
			tmpPath:  tmpFile.Name(),
		}, nil
	}

	if !res.Exists {
		return nil, os.ErrNotExist
	}
	if res.IsRoot {
		return &davDir{
			fs:   d,
			info: entryFileInfo{name: "/", isDir: true, modTime: time.Now().UTC()},
		}, nil
	}
	if res.Entry.Kind == "folder" {
		id := res.Entry.ID
		return &davDir{
			fs:       d,
			folderID: &id,
			info:     entryToFileInfo(res.Entry),
		}, nil
	}
	return &davReadFile{
		fs:    d,
		entry: res.Entry,
		info:  entryToFileInfo(res.Entry),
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
		children, err := d.fs.store.ListChildren(context.Background(), d.folderID)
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
	fs     *driveFS
	entry  *store.Entry
	info   entryFileInfo
	mu     sync.Mutex
	stream *tg.StreamReader
	offset int64
	closed bool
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
	if f.entry.FileSize() == 0 && (f.entry.TelegramMessageID == nil || *f.entry.TelegramMessageID == "") {
		f.stream = tg.NewStreamReader(context.Background(), 0, 512*1024, 2, func(_ context.Context, _ int64, _ int) ([]byte, error) {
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
	stream, _, err := f.fs.media.OpenStream(context.Background(), chatID, msgID, f.entry.FileSize())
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
		return 0, io.ErrClosedPipe
	}
	if err := f.ensureStreamLocked(); err != nil {
		return 0, err
	}
	n, err := f.stream.Read(p)
	f.offset += int64(n)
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
	fs       *driveFS
	parentID *string
	name     string
	tmp      *os.File
	tmpPath  string
	written  int64
	closed   bool
}

func (w *davWriteFile) Read(p []byte) (int, error)           { return w.tmp.Read(p) }
func (w *davWriteFile) Seek(off int64, wh int) (int64, error) { return w.tmp.Seek(off, wh) }
func (w *davWriteFile) Readdir(int) ([]os.FileInfo, error)    { return nil, os.ErrInvalid }
func (w *davWriteFile) Stat() (os.FileInfo, error) {
	return entryFileInfo{name: w.name, size: w.written, modTime: time.Now().UTC()}, nil
}

func (w *davWriteFile) Write(p []byte) (int, error) {
	n, err := w.tmp.Write(p)
	w.written += int64(n)
	return n, err
}

func (w *davWriteFile) Close() error {
	if w.closed {
		return nil
	}
	w.closed = true
	defer os.Remove(w.tmpPath)

	fi, statErr := w.tmp.Stat()
	if statErr != nil {
		_ = w.tmp.Close()
		return statErr
	}
	size := fi.Size()
	if _, err := w.tmp.Seek(0, io.SeekStart); err != nil {
		_ = w.tmp.Close()
		return err
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()

	mimeType := mime.TypeByExtension(filepath.Ext(w.name))
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}

	upRes, err := w.fs.media.UploadStream(ctx, w.fs.storageChatID, w.name, mimeType, w.tmp, size, nil)
	_ = w.tmp.Close()
	if err != nil {
		return err
	}

	metaBytes, _ := json.Marshal(map[string]any{"sha256": upRes.SHA256})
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

	if len(regResp.Replaced) > 0 {
		byChat := make(map[int64][]int)
		for _, old := range regResp.Replaced {
			if old.TelegramChatID == nil || old.TelegramMessageID == nil {
				continue
			}
			cid, err1 := strconv.ParseInt(*old.TelegramChatID, 10, 64)
			mid, err2 := strconv.Atoi(*old.TelegramMessageID)
			if err1 == nil && err2 == nil && mid > 0 {
				byChat[cid] = append(byChat[cid], mid)
			}
		}
		for cid, mids := range byChat {
			_ = w.fs.media.DeleteMessages(ctx, cid, mids)
		}
	}

	_, _ = w.fs.syncer.SyncOnce(ctx)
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
