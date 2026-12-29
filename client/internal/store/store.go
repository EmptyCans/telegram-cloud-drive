package store

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

var ErrNotFound = errors.New("entry not found")

type Entry struct {
	ID                string          `json:"id"`
	ParentID          *string         `json:"parent_id"`
	Kind              string          `json:"kind"`
	Name              string          `json:"name"`
	Mime              *string         `json:"mime"`
	Size              *int64          `json:"size"`
	TelegramFileID    *string         `json:"telegram_file_id"`
	TelegramMessageID *string         `json:"telegram_message_id"`
	TelegramChatID    *string         `json:"telegram_chat_id"`
	Tags              []string        `json:"tags"`
	ShareCode         *string         `json:"share_code"`
	ShareExpiresAt    *string         `json:"share_expires_at"`
	AllowUpload       bool            `json:"allow_upload"`
	ImageHost         bool            `json:"image_host"`
	ImageCode         *string         `json:"image_code"`
	RefererAllowlist  []string        `json:"referer_allowlist"`
	ImageBlocked      bool            `json:"image_blocked"`
	StorageMode       string          `json:"storage_mode"`
	StorageMeta       json.RawMessage `json:"storage_meta"`
	SyncSeq           int64           `json:"sync_seq"`
	CreatedAt         string          `json:"created_at"`
	DeletedAt         *string         `json:"deleted_at"`
}

func (e *Entry) FileSize() int64 {
	if e == nil || e.Size == nil {
		return 0
	}
	return *e.Size
}

func (e *Entry) MimeType() string {
	if e == nil || e.Mime == nil || *e.Mime == "" {
		return "application/octet-stream"
	}
	return *e.Mime
}

func (e *Entry) CreatedTime() time.Time {
	if e == nil || e.CreatedAt == "" {
		return time.Now().UTC()
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		if t, err := time.Parse(layout, e.CreatedAt); err == nil {
			return t
		}
	}
	return time.Now().UTC()
}

type SyncState struct {
	LastSeq    int64  `json:"last_seq"`
	LastID     string `json:"last_id"`
	HeadSeq    int64  `json:"head_seq"`
	LastSyncAt string `json:"last_sync_at"`
}

type Stats struct {
	Folders      int64 `json:"folders"`
	Files        int64 `json:"files"`
	DirectFiles  int64 `json:"direct_files"`
	MTProtoFiles int64 `json:"mtproto_files"`
	TotalBytes   int64 `json:"total_bytes"`
}

type TelegramRef struct {
	ChatID    int64
	MessageID int
}

func ResolveTelegramRef(rawChatID *string, rawMsgID *string, defaultChatID int64) (TelegramRef, bool) {
	if rawMsgID == nil {
		return TelegramRef{}, false
	}
	midStr := strings.TrimSpace(*rawMsgID)
	if midStr == "" {
		return TelegramRef{}, false
	}
	mid, err := strconv.Atoi(midStr)
	if err != nil || mid <= 0 {
		return TelegramRef{}, false
	}
	cid := defaultChatID
	if rawChatID != nil {
		if cidStr := strings.TrimSpace(*rawChatID); cidStr != "" {
			parsed, err := strconv.ParseInt(cidStr, 10, 64)
			if err != nil || parsed == 0 {
				return TelegramRef{}, false
			}
			cid = parsed
		}
	}
	if cid == 0 {
		return TelegramRef{}, false
	}
	return TelegramRef{ChatID: cid, MessageID: mid}, true
}

type PathResolution struct {
	Exists        bool
	IsRoot        bool
	ParentExists  bool
	BlockedByFile bool
	Entry         *Entry
	ParentID      *string
	Name          string
	Segments      []string
}

type Store struct {
	writeDB *sql.DB
	readDB  *sql.DB
}

func Open(dbPath string) (*Store, error) {
	writeDSN := fmt.Sprintf("file:%s?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)", dbPath)
	writeDB, err := sql.Open("sqlite", writeDSN)
	if err != nil {
		return nil, fmt.Errorf("open sqlite writer: %w", err)
	}
	writeDB.SetMaxOpenConns(1)

	s := &Store{writeDB: writeDB, readDB: writeDB}
	if err := s.initSchema(context.Background()); err != nil {
		_ = writeDB.Close()
		return nil, err
	}

	isMemory := dbPath == ":memory:" || strings.Contains(strings.ToLower(dbPath), "mode=memory")
	if !isMemory {
		readDSN := fmt.Sprintf("file:%s?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=query_only(1)", dbPath)
		readDB, err := sql.Open("sqlite", readDSN)
		if err != nil {
			_ = writeDB.Close()
			return nil, fmt.Errorf("open sqlite reader: %w", err)
		}
		readDB.SetMaxOpenConns(4)
		readDB.SetMaxIdleConns(4)
		s.readDB = readDB
	}
	return s, nil
}

func (s *Store) Close() error {
	var readErr error
	if s.readDB != nil && s.readDB != s.writeDB {
		readErr = s.readDB.Close()
	}
	writeErr := s.writeDB.Close()
	if writeErr != nil {
		return writeErr
	}
	return readErr
}

func (s *Store) initSchema(ctx context.Context) error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS entries (
			id TEXT PRIMARY KEY,
			parent_id TEXT,
			kind TEXT NOT NULL,
			name TEXT NOT NULL,
			mime TEXT,
			size INTEGER,
			telegram_file_id TEXT,
			telegram_message_id TEXT,
			telegram_chat_id TEXT,
			tags TEXT NOT NULL DEFAULT '[]',
			share_code TEXT,
			share_expires_at TEXT,
			allow_upload INTEGER NOT NULL DEFAULT 0,
			image_host INTEGER NOT NULL DEFAULT 0,
			image_code TEXT,
			referer_allowlist TEXT,
			image_blocked INTEGER NOT NULL DEFAULT 0,
			storage_mode TEXT NOT NULL DEFAULT 'direct',
			storage_meta TEXT,
			sync_seq INTEGER NOT NULL DEFAULT 1,
			created_at TEXT NOT NULL,
			deleted_at TEXT
		)`,
		`CREATE INDEX IF NOT EXISTS idx_entries_parent_active ON entries(parent_id, kind, name COLLATE NOCASE) WHERE deleted_at IS NULL`,
		`CREATE INDEX IF NOT EXISTS idx_entries_parent_name_active ON entries(parent_id, name, created_at DESC, id) WHERE deleted_at IS NULL`,
		`CREATE INDEX IF NOT EXISTS idx_entries_parent_kind_created_active ON entries(parent_id, kind DESC, created_at DESC, id) WHERE deleted_at IS NULL`,
		`CREATE INDEX IF NOT EXISTS idx_entries_folders_active ON entries(kind, name COLLATE NOCASE, id) WHERE deleted_at IS NULL`,
		`CREATE INDEX IF NOT EXISTS idx_entries_tg_msg_active ON entries(telegram_message_id) WHERE deleted_at IS NULL AND kind = 'file'`,
		`CREATE INDEX IF NOT EXISTS idx_entries_sync_seq ON entries(sync_seq, id)`,
		`CREATE TABLE IF NOT EXISTS sync_state (
			key TEXT PRIMARY KEY,
			last_seq INTEGER NOT NULL DEFAULT 0,
			last_id TEXT NOT NULL DEFAULT '',
			head_seq INTEGER NOT NULL DEFAULT 0,
			last_sync_at TEXT NOT NULL DEFAULT ''
		)`,
		`INSERT OR IGNORE INTO sync_state (key, last_seq, last_id, head_seq, last_sync_at) VALUES ('main', 0, '', 0, '')`,
		`CREATE TABLE IF NOT EXISTS tg_peers (
			chat_id INTEGER PRIMARY KEY,
			access_hash INTEGER NOT NULL,
			title TEXT NOT NULL DEFAULT '',
			updated_at TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS kv_cache (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)`,
	}
	for _, stmt := range stmts {
		if _, err := s.writeDB.ExecContext(ctx, stmt); err != nil {
			return fmt.Errorf("init schema: %w", err)
		}
	}
	// Idempotent column migration for existing local mirror.db files.
	if _, err := s.writeDB.ExecContext(ctx, `ALTER TABLE entries ADD COLUMN allow_upload INTEGER NOT NULL DEFAULT 0`); err != nil {
		if !strings.Contains(strings.ToLower(err.Error()), "duplicate column name") {
			return fmt.Errorf("migrate allow_upload column: %w", err)
		}
	}
	// Purge historical soft-deleted tombstones accumulated by older versions.
	if _, err := s.writeDB.ExecContext(ctx, `DELETE FROM entries WHERE deleted_at IS NOT NULL`); err != nil {
		return fmt.Errorf("compact local tombstones: %w", err)
	}
	return nil
}

func (s *Store) GetSyncState(ctx context.Context) (SyncState, error) {
	var st SyncState
	err := s.readDB.QueryRowContext(ctx,
		`SELECT last_seq, last_id, head_seq, last_sync_at FROM sync_state WHERE key = 'main'`,
	).Scan(&st.LastSeq, &st.LastID, &st.HeadSeq, &st.LastSyncAt)
	return st, err
}

func (s *Store) GetKV(ctx context.Context, key string) (value string, updatedAt string, ok bool, err error) {
	err = s.readDB.QueryRowContext(ctx, `SELECT value, updated_at FROM kv_cache WHERE key = ?`, key).Scan(&value, &updatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", false, nil
	}
	if err != nil {
		return "", "", false, err
	}
	return value, updatedAt, true, nil
}

func (s *Store) SetKV(ctx context.Context, key, value string) error {
	_, err := s.writeDB.ExecContext(ctx,
		`INSERT INTO kv_cache (key, value, updated_at) VALUES (?, ?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		key, value, time.Now().UTC().Format(time.RFC3339Nano),
	)
	return err
}

func (s *Store) DeleteKV(ctx context.Context, key string) error {
	_, err := s.writeDB.ExecContext(ctx, `DELETE FROM kv_cache WHERE key = ?`, key)
	return err
}

func (s *Store) ResetSyncState(ctx context.Context) error {
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `DELETE FROM entries`); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE sync_state SET last_seq = 0, last_id = '', head_seq = 0, last_sync_at = '' WHERE key = 'main'`); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) ApplySyncBatch(ctx context.Context, entries []Entry, nextSeq int64, nextID string, headSeq int64, syncedAt string) error {
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	delStmt, err := tx.PrepareContext(ctx, `DELETE FROM entries WHERE id = ?`)
	if err != nil {
		return err
	}
	defer delStmt.Close()

	stmt, err := tx.PrepareContext(ctx, `INSERT INTO entries (
		id, parent_id, kind, name, mime, size,
		telegram_file_id, telegram_message_id, telegram_chat_id,
		tags, share_code, share_expires_at, allow_upload,
		image_host, image_code, referer_allowlist, image_blocked,
		storage_mode, storage_meta, sync_seq, created_at, deleted_at
	) VALUES (
		?, ?, ?, ?, ?, ?,
		?, ?, ?,
		?, ?, ?, ?,
		?, ?, ?, ?,
		?, ?, ?, ?, NULL
	) ON CONFLICT(id) DO UPDATE SET
		parent_id = excluded.parent_id,
		kind = excluded.kind,
		name = excluded.name,
		mime = excluded.mime,
		size = excluded.size,
		telegram_file_id = excluded.telegram_file_id,
		telegram_message_id = excluded.telegram_message_id,
		telegram_chat_id = excluded.telegram_chat_id,
		tags = excluded.tags,
		share_code = excluded.share_code,
		share_expires_at = excluded.share_expires_at,
		allow_upload = excluded.allow_upload,
		image_host = excluded.image_host,
		image_code = excluded.image_code,
		referer_allowlist = excluded.referer_allowlist,
		image_blocked = excluded.image_blocked,
		storage_mode = excluded.storage_mode,
		storage_meta = excluded.storage_meta,
		sync_seq = excluded.sync_seq,
		created_at = excluded.created_at,
		deleted_at = NULL`)
	if err != nil {
		return err
	}
	defer stmt.Close()

	for _, entry := range entries {
		if entry.DeletedAt != nil && strings.TrimSpace(*entry.DeletedAt) != "" {
			if _, err := delStmt.ExecContext(ctx, entry.ID); err != nil {
				return err
			}
			continue
		}
		tagsJSON := "[]"
		if len(entry.Tags) > 0 {
			if b, err := json.Marshal(entry.Tags); err == nil {
				tagsJSON = string(b)
			}
		}
		var allowlist any
		if entry.RefererAllowlist != nil {
			if b, err := json.Marshal(entry.RefererAllowlist); err == nil {
				allowlist = string(b)
			}
		}
		var meta any
		if len(entry.StorageMeta) > 0 && string(entry.StorageMeta) != "null" {
			meta = string(entry.StorageMeta)
		}
		mode := entry.StorageMode
		if mode == "" {
			mode = "direct"
		}
		if _, err := stmt.ExecContext(ctx,
			entry.ID, entry.ParentID, entry.Kind, entry.Name, entry.Mime, entry.Size,
			entry.TelegramFileID, entry.TelegramMessageID, entry.TelegramChatID,
			tagsJSON, entry.ShareCode, entry.ShareExpiresAt, boolToInt(entry.AllowUpload),
			boolToInt(entry.ImageHost), entry.ImageCode, allowlist, boolToInt(entry.ImageBlocked),
			mode, meta, entry.SyncSeq, entry.CreatedAt,
		); err != nil {
			return err
		}
	}

	if _, err := tx.ExecContext(ctx,
		`UPDATE sync_state SET last_seq = ?, last_id = ?, head_seq = ?, last_sync_at = ? WHERE key = 'main'`,
		nextSeq, nextID, headSeq, syncedAt,
	); err != nil {
		return err
	}
	return tx.Commit()
}

const entrySelectCols = `id, parent_id, kind, name, mime, size,
	telegram_file_id, telegram_message_id, telegram_chat_id,
	tags, share_code, share_expires_at, allow_upload,
	image_host, image_code, referer_allowlist, image_blocked,
	storage_mode, storage_meta, sync_seq, created_at, deleted_at`

func scanEntry(scanner interface{ Scan(dest ...any) error }) (*Entry, error) {
	var e Entry
	var parentID, mime, tgFileID, tgMsgID, tgChatID, shareCode, shareExpires, imageCode, allowlist, storageMeta, deletedAt sql.NullString
	var size sql.NullInt64
	var tagsRaw string
	var allowUpload, imageHost, imageBlocked int
	if err := scanner.Scan(
		&e.ID, &parentID, &e.Kind, &e.Name, &mime, &size,
		&tgFileID, &tgMsgID, &tgChatID,
		&tagsRaw, &shareCode, &shareExpires, &allowUpload,
		&imageHost, &imageCode, &allowlist, &imageBlocked,
		&e.StorageMode, &storageMeta, &e.SyncSeq, &e.CreatedAt, &deletedAt,
	); err != nil {
		return nil, err
	}
	e.ParentID = nullStrPtr(parentID)
	e.Mime = nullStrPtr(mime)
	if size.Valid {
		v := size.Int64
		e.Size = &v
	}
	e.TelegramFileID = nullStrPtr(tgFileID)
	e.TelegramMessageID = nullStrPtr(tgMsgID)
	e.TelegramChatID = nullStrPtr(tgChatID)
	e.ShareCode = nullStrPtr(shareCode)
	e.ShareExpiresAt = nullStrPtr(shareExpires)
	e.AllowUpload = allowUpload != 0
	e.ImageHost = imageHost != 0
	e.ImageCode = nullStrPtr(imageCode)
	e.ImageBlocked = imageBlocked != 0
	e.DeletedAt = nullStrPtr(deletedAt)
	if tagsRaw != "" {
		_ = json.Unmarshal([]byte(tagsRaw), &e.Tags)
	}
	if e.Tags == nil {
		e.Tags = []string{}
	}
	if allowlist.Valid && allowlist.String != "" {
		var list []string
		if json.Unmarshal([]byte(allowlist.String), &list) == nil {
			e.RefererAllowlist = list
		}
	}
	if storageMeta.Valid && storageMeta.String != "" {
		e.StorageMeta = json.RawMessage(storageMeta.String)
	}
	if e.StorageMode == "" {
		e.StorageMode = "direct"
	}
	return &e, nil
}

func (s *Store) GetByID(ctx context.Context, id string) (*Entry, error) {
	row := s.readDB.QueryRowContext(ctx,
		`SELECT `+entrySelectCols+` FROM entries WHERE id = ? AND deleted_at IS NULL LIMIT 1`, id)
	e, err := scanEntry(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return e, err
}

func (s *Store) ListChildren(ctx context.Context, parentID *string) ([]Entry, error) {
	var rows *sql.Rows
	var err error
	if parentID == nil || *parentID == "" {
		rows, err = s.readDB.QueryContext(ctx,
			`SELECT `+entrySelectCols+` FROM entries
			 WHERE parent_id IS NULL AND deleted_at IS NULL
			 ORDER BY created_at DESC, id DESC`)
	} else {
		rows, err = s.readDB.QueryContext(ctx,
			`SELECT `+entrySelectCols+` FROM entries
			 WHERE parent_id = ? AND deleted_at IS NULL
			 ORDER BY created_at DESC, id DESC`, *parentID)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	seen := make(map[string]struct{})
	var out []Entry
	for rows.Next() {
		e, err := scanEntry(rows)
		if err != nil {
			return nil, err
		}
		if _, dup := seen[e.Name]; dup {
			continue
		}
		seen[e.Name] = struct{}{}
		out = append(out, *e)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	sortEntries(out)
	return out, nil
}

func (s *Store) Search(ctx context.Context, query string, limit int) ([]Entry, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	q := strings.TrimSpace(query)
	rows, err := s.readDB.QueryContext(ctx,
		`SELECT `+entrySelectCols+` FROM entries
		 WHERE deleted_at IS NULL AND (? = '' OR instr(lower(name), lower(?)) > 0)
		 ORDER BY kind DESC, created_at DESC, id ASC LIMIT ?`, q, q, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Entry
	for rows.Next() {
		e, err := scanEntry(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *e)
	}
	return out, rows.Err()
}

var extensionGroups = map[string][]string{
	"document": {"doc", "docx", "odt", "rtf", "txt", "md"},
	"sheet":    {"xls", "xlsx", "ods", "csv", "tsv"},
	"slides":   {"ppt", "pptx", "odp", "key"},
	"archive":  {"zip", "rar", "7z", "tar", "gz", "bz2", "xz"},
	"code":     {"html", "htm", "css", "js", "ts", "json", "xml", "yaml", "yml", "py", "go", "sh", "sql"},
	"app":      {"exe", "msi", "apk", "dmg", "pkg"},
	"image":    {"jpg", "jpeg", "png", "gif", "webp", "avif", "svg", "bmp", "tif", "tiff", "heic", "ico", "psd"},
	"video":    {"mp4", "m4v", "mov", "webm", "ogv", "avi", "mkv", "wmv", "flv", "mpeg", "mpg"},
	"audio":    {"mp3", "wav", "m4a", "aac", "ogg", "opus", "flac", "weba", "wma", "aiff", "mid", "midi"},
}

var entrySortSQL = map[string]string{
	"name-asc":     "name COLLATE NOCASE ASC",
	"name-desc":    "name COLLATE NOCASE DESC",
	"size-asc":     "size ASC, name COLLATE NOCASE ASC",
	"size-desc":    "size DESC, name COLLATE NOCASE ASC",
	"created-asc":  "created_at ASC",
	"created-desc": "created_at DESC",
	"views-desc":   "(image_code IS NULL) ASC, created_at DESC, name COLLATE NOCASE ASC",
	"views-asc":    "(image_code IS NULL) ASC, created_at ASC, name COLLATE NOCASE ASC",
}

type QueryOptions struct {
	ParentID  *string
	Query     string
	Tag       string
	Type      string
	Recursive bool
	Sort      string
	Offset    int
	Limit     int
	FocusID   string
}

type QueryResult struct {
	Entries []Entry
	HasMore bool
	Offset  int
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 || len(s) <= maxRunes {
		return s
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes])
}

// QueryEntries mirrors Cloudflare Worker GET /api/entries against local SQLite.
func (s *Store) QueryEntries(ctx context.Context, opt QueryOptions) (QueryResult, error) {
	q := truncateRunes(strings.TrimSpace(opt.Query), 120)
	tag := truncateRunes(strings.TrimSpace(opt.Tag), 24)
	limit := opt.Limit
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	offset := opt.Offset
	if offset < 0 {
		offset = 0
	}
	if offset > 1000000 {
		offset = 1000000
	}

	typeSQL, typeVals := buildTypeFilter(opt.Type)
	hasCriteria := q != "" || tag != "" || typeSQL != "1"
	recursive := opt.Recursive && hasCriteria
	orderSQL := entrySortSQL[opt.Sort]
	if orderSQL == "" {
		orderSQL = entrySortSQL["created-desc"]
	}

	var ctePrefix string
	conditions := []string{"deleted_at IS NULL"}
	var params []any

	if recursive && opt.ParentID != nil && *opt.ParentID != "" {
		ctePrefix = `WITH RECURSIVE scope_folders(id) AS (
			SELECT id FROM entries WHERE id = ? AND kind = 'folder' AND deleted_at IS NULL
			UNION
			SELECT e.id FROM entries e JOIN scope_folders s ON e.parent_id = s.id
			WHERE e.kind = 'folder' AND e.deleted_at IS NULL
		) `
		params = append(params, *opt.ParentID)
		conditions = append(conditions, "parent_id IN (SELECT id FROM scope_folders)")
	} else if !recursive {
		if opt.ParentID == nil || *opt.ParentID == "" {
			conditions = append(conditions, "parent_id IS NULL")
		} else {
			conditions = append(conditions, "parent_id = ?")
			params = append(params, *opt.ParentID)
		}
	}
	if q != "" {
		conditions = append(conditions, "instr(lower(name), lower(?)) > 0")
		params = append(params, q)
	}
	if tag != "" {
		conditions = append(conditions, "EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)")
		params = append(params, tag)
	}
	if typeSQL != "1" {
		conditions = append(conditions, typeSQL)
		params = append(params, typeVals...)
	}

	where := strings.Join(conditions, " AND ")
	sortOrder := "kind DESC, " + orderSQL + ", id"

	if opt.FocusID != "" {
		focusParams := append(append([]any{}, params...), opt.FocusID)
		var pos int
		err := s.readDB.QueryRowContext(ctx,
			ctePrefix+`SELECT position FROM (
				SELECT id, row_number() OVER (ORDER BY `+sortOrder+`) - 1 AS position
				FROM entries WHERE `+where+`
			) WHERE id = ?`, focusParams...,
		).Scan(&pos)
		if errors.Is(err, sql.ErrNoRows) {
			return QueryResult{}, ErrNotFound
		}
		if err != nil {
			return QueryResult{}, err
		}
		offset = (pos / limit) * limit
	}

	queryParams := append(append([]any{}, params...), limit+1, offset)
	rows, err := s.readDB.QueryContext(ctx,
		ctePrefix+`SELECT `+entrySelectCols+` FROM entries WHERE `+where+` ORDER BY `+sortOrder+` LIMIT ? OFFSET ?`,
		queryParams...,
	)
	if err != nil {
		return QueryResult{}, err
	}
	defer rows.Close()

	var all []Entry
	for rows.Next() {
		e, err := scanEntry(rows)
		if err != nil {
			return QueryResult{}, err
		}
		all = append(all, *e)
	}
	if err := rows.Err(); err != nil {
		return QueryResult{}, err
	}
	hasMore := len(all) > limit
	if hasMore {
		all = all[:limit]
	}
	if all == nil {
		all = []Entry{}
	}
	return QueryResult{Entries: all, HasMore: hasMore, Offset: offset}, nil
}

func buildTypeFilter(typ string) (string, []any) {
	if typ == "folder" {
		return "kind = 'folder'", nil
	}
	var exts []string
	if typ == "pdf" {
		exts = []string{"pdf"}
	} else if group, ok := extensionGroups[typ]; ok {
		exts = group
	}
	if len(exts) == 0 {
		return "1", nil
	}
	parts := make([]string, 0, len(exts))
	vals := make([]any, 0, len(exts))
	for _, ext := range exts {
		suffix := "." + ext
		parts = append(parts, fmt.Sprintf("substr(lower(name), -%d) = ?", len(suffix)))
		vals = append(vals, suffix)
	}
	return "kind = 'file' AND (" + strings.Join(parts, " OR ") + ")", vals
}

func (s *Store) ListFolders(ctx context.Context) ([]Entry, error) {
	rows, err := s.readDB.QueryContext(ctx,
		`SELECT `+entrySelectCols+` FROM entries
		 WHERE kind = 'folder' AND deleted_at IS NULL
		 ORDER BY name COLLATE NOCASE, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Entry{}
	for rows.Next() {
		e, err := scanEntry(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *e)
	}
	return out, rows.Err()
}

func (s *Store) IsInImageHost(ctx context.Context, folderID *string) (bool, error) {
	if folderID == nil || *folderID == "" {
		return false, nil
	}
	var hit int
	err := s.readDB.QueryRowContext(ctx, `WITH RECURSIVE anc(id, parent_id, image_host, depth) AS (
		SELECT id, parent_id, image_host, 0 FROM entries WHERE id = ? AND kind = 'folder' AND deleted_at IS NULL
		UNION
		SELECT e.id, e.parent_id, e.image_host, a.depth + 1 FROM entries e JOIN anc a ON e.id = a.parent_id
		WHERE e.kind = 'folder' AND e.deleted_at IS NULL AND a.depth < 64
	) SELECT EXISTS (SELECT 1 FROM anc WHERE image_host = 1)`, *folderID).Scan(&hit)
	return hit != 0, err
}

// CollectUnsharedTelegramRefs returns all Telegram message references under rootEntryID
// (including rootEntryID itself if it is a file) that are not referenced by any active
// file outside that subtree, grouped by effective Telegram chat ID.
func (s *Store) CollectUnsharedTelegramRefs(ctx context.Context, rootEntryID string, defaultChatID int64) (map[int64][]int, error) {
	rootEntryID = strings.TrimSpace(rootEntryID)
	if rootEntryID == "" {
		return nil, nil
	}
	rows, err := s.readDB.QueryContext(ctx, `WITH RECURSIVE subtree(id, depth) AS (
		SELECT id, 0 FROM entries WHERE id = ? AND deleted_at IS NULL
		UNION
		SELECT e.id, sub.depth + 1 FROM entries e
		JOIN subtree sub ON e.parent_id = sub.id
		WHERE e.deleted_at IS NULL AND sub.depth < 64
	)
	SELECT id, telegram_chat_id, telegram_message_id
	FROM entries
	WHERE id IN (SELECT id FROM subtree)
	  AND kind = 'file'
	  AND deleted_at IS NULL
	  AND telegram_message_id IS NOT NULL
	  AND telegram_message_id != ''`, rootEntryID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var candidates []TelegramRef
	var excludedIDs []string
	for rows.Next() {
		var id string
		var rawChat, rawMsg sql.NullString
		if err := rows.Scan(&id, &rawChat, &rawMsg); err != nil {
			return nil, err
		}
		excludedIDs = append(excludedIDs, id)
		if ref, ok := ResolveTelegramRef(nullStrPtr(rawChat), nullStrPtr(rawMsg), defaultChatID); ok {
			candidates = append(candidates, ref)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return s.FilterUnsharedTelegramRefs(ctx, candidates, excludedIDs, defaultChatID)
}

// CollectChildFileTelegramRefs collects active file entries at (parentID, name)
// before an overwrite request is proxied to the cloud Worker.
func (s *Store) CollectChildFileTelegramRefs(ctx context.Context, parentID *string, name string, defaultChatID int64) ([]TelegramRef, []string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, nil, nil
	}
	var (
		rows *sql.Rows
		err  error
	)
	if parentID == nil || *parentID == "" {
		rows, err = s.readDB.QueryContext(ctx,
			`SELECT id, telegram_chat_id, telegram_message_id
			 FROM entries
			 WHERE parent_id IS NULL AND name = ? AND kind = 'file' AND deleted_at IS NULL`,
			name,
		)
	} else {
		rows, err = s.readDB.QueryContext(ctx,
			`SELECT id, telegram_chat_id, telegram_message_id
			 FROM entries
			 WHERE parent_id = ? AND name = ? AND kind = 'file' AND deleted_at IS NULL`,
			*parentID, name,
		)
	}
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()

	var candidates []TelegramRef
	var ids []string
	for rows.Next() {
		var id string
		var rawChat, rawMsg sql.NullString
		if err := rows.Scan(&id, &rawChat, &rawMsg); err != nil {
			return nil, nil, err
		}
		ids = append(ids, id)
		if ref, ok := ResolveTelegramRef(nullStrPtr(rawChat), nullStrPtr(rawMsg), defaultChatID); ok {
			candidates = append(candidates, ref)
		}
	}
	return candidates, ids, rows.Err()
}

// FilterUnsharedTelegramRefs removes any candidate (ChatID, MessageID) that is still
// referenced by an active file entry outside excludedEntryIDs.
func (s *Store) FilterUnsharedTelegramRefs(ctx context.Context, candidates []TelegramRef, excludedEntryIDs []string, defaultChatID int64) (map[int64][]int, error) {
	if len(candidates) == 0 {
		return nil, nil
	}
	seenCandidate := make(map[TelegramRef]struct{}, len(candidates))
	unique := make([]TelegramRef, 0, len(candidates))
	msgSet := make(map[string]struct{}, len(candidates))
	msgList := make([]string, 0, len(candidates))
	for _, ref := range candidates {
		if ref.ChatID == 0 || ref.MessageID <= 0 {
			continue
		}
		if _, dup := seenCandidate[ref]; dup {
			continue
		}
		seenCandidate[ref] = struct{}{}
		unique = append(unique, ref)
		msgStr := strconv.Itoa(ref.MessageID)
		if _, exists := msgSet[msgStr]; !exists {
			msgSet[msgStr] = struct{}{}
			msgList = append(msgList, msgStr)
		}
	}
	if len(unique) == 0 {
		return nil, nil
	}

	excluded := make(map[string]struct{}, len(excludedEntryIDs))
	for _, id := range excludedEntryIDs {
		if id != "" {
			excluded[id] = struct{}{}
		}
	}

	stillActive := make(map[TelegramRef]struct{})
	const chunkSize = 400
	for start := 0; start < len(msgList); start += chunkSize {
		end := start + chunkSize
		if end > len(msgList) {
			end = len(msgList)
		}
		chunk := msgList[start:end]
		placeholders := strings.Repeat("?,", len(chunk))
		placeholders = placeholders[:len(placeholders)-1]
		args := make([]any, len(chunk))
		for i, m := range chunk {
			args[i] = m
		}
		rows, err := s.readDB.QueryContext(ctx,
			`SELECT id, telegram_chat_id, telegram_message_id
			 FROM entries
			 WHERE deleted_at IS NULL
			   AND kind = 'file'
			   AND telegram_message_id IN (`+placeholders+`)`,
			args...,
		)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id string
			var rawChat, rawMsg sql.NullString
			if err := rows.Scan(&id, &rawChat, &rawMsg); err != nil {
				rows.Close()
				return nil, err
			}
			if _, skip := excluded[id]; skip {
				continue
			}
			if ref, ok := ResolveTelegramRef(nullStrPtr(rawChat), nullStrPtr(rawMsg), defaultChatID); ok {
				stillActive[ref] = struct{}{}
			}
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return nil, err
		}
		rows.Close()
	}

	out := make(map[int64][]int)
	for _, ref := range unique {
		if _, active := stillActive[ref]; active {
			continue
		}
		out[ref.ChatID] = append(out[ref.ChatID], ref.MessageID)
	}
	if len(out) == 0 {
		return nil, nil
	}
	return out, nil
}

func (s *Store) ResolvePath(ctx context.Context, rawPath string) (PathResolution, error) {
	cleaned := path.Clean("/" + strings.ReplaceAll(rawPath, "\\", "/"))
	if cleaned == "/" {
		return PathResolution{Exists: true, IsRoot: true, ParentExists: true}, nil
	}
	segments := strings.Split(strings.TrimPrefix(cleaned, "/"), "/")
	var currentParent *string
	for i, seg := range segments {
		row, err := s.findChildByName(ctx, currentParent, seg)
		if err != nil && !errors.Is(err, ErrNotFound) {
			return PathResolution{}, err
		}
		isLast := i == len(segments)-1
		if !isLast {
			if errors.Is(err, ErrNotFound) {
				return PathResolution{
					ParentExists: false,
					Name:         segments[len(segments)-1],
					Segments:     segments,
				}, nil
			}
			if row.Kind != "folder" {
				return PathResolution{
					ParentExists:  false,
					BlockedByFile: true,
					Name:          segments[len(segments)-1],
					Segments:      segments,
				}, nil
			}
			id := row.ID
			currentParent = &id
			continue
		}
		if errors.Is(err, ErrNotFound) {
			return PathResolution{
				Exists:       false,
				ParentExists: true,
				ParentID:     currentParent,
				Name:         seg,
				Segments:     segments,
			}, nil
		}
		return PathResolution{
			Exists:       true,
			ParentExists: true,
			Entry:        row,
			ParentID:     currentParent,
			Name:         seg,
			Segments:     segments,
		}, nil
	}
	return PathResolution{Exists: true, IsRoot: true, ParentExists: true}, nil
}

func (s *Store) findChildByName(ctx context.Context, parentID *string, name string) (*Entry, error) {
	var row *sql.Row
	if parentID == nil || *parentID == "" {
		row = s.readDB.QueryRowContext(ctx,
			`SELECT `+entrySelectCols+` FROM entries
			 WHERE parent_id IS NULL AND name = ? AND deleted_at IS NULL
			 ORDER BY created_at DESC, id DESC LIMIT 1`, name)
	} else {
		row = s.readDB.QueryRowContext(ctx,
			`SELECT `+entrySelectCols+` FROM entries
			 WHERE parent_id = ? AND name = ? AND deleted_at IS NULL
			 ORDER BY created_at DESC, id DESC LIMIT 1`, *parentID, name)
	}
	e, err := scanEntry(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return e, err
}

func (s *Store) EntryPath(ctx context.Context, id string) (string, error) {
	var parts []string
	cur := id
	for depth := 0; depth < 64 && cur != ""; depth++ {
		e, err := s.GetByID(ctx, cur)
		if err != nil {
			return "", err
		}
		parts = append(parts, e.Name)
		if e.ParentID == nil {
			break
		}
		cur = *e.ParentID
	}
	for i, j := 0, len(parts)-1; i < j; i, j = i+1, j-1 {
		parts[i], parts[j] = parts[j], parts[i]
	}
	return "/" + strings.Join(parts, "/"), nil
}

func (s *Store) Stats(ctx context.Context) (Stats, error) {
	var st Stats
	err := s.readDB.QueryRowContext(ctx, `SELECT
		COALESCE(SUM(CASE WHEN kind = 'folder' THEN 1 ELSE 0 END), 0),
		COALESCE(SUM(CASE WHEN kind = 'file' THEN 1 ELSE 0 END), 0),
		COALESCE(SUM(CASE WHEN kind = 'file' AND storage_mode = 'direct' THEN 1 ELSE 0 END), 0),
		COALESCE(SUM(CASE WHEN kind = 'file' AND storage_mode != 'direct' THEN 1 ELSE 0 END), 0),
		COALESCE(SUM(CASE WHEN kind = 'file' THEN COALESCE(size, 0) ELSE 0 END), 0)
	FROM entries WHERE deleted_at IS NULL`).Scan(
		&st.Folders, &st.Files, &st.DirectFiles, &st.MTProtoFiles, &st.TotalBytes,
	)
	return st, err
}

func (s *Store) GetPeerAccessHash(ctx context.Context, chatID int64) (int64, bool, error) {
	var hash int64
	err := s.readDB.QueryRowContext(ctx, `SELECT access_hash FROM tg_peers WHERE chat_id = ?`, chatID).Scan(&hash)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	return hash, true, nil
}

func (s *Store) SavePeerAccessHash(ctx context.Context, chatID, accessHash int64, title string) error {
	_, err := s.writeDB.ExecContext(ctx,
		`INSERT INTO tg_peers (chat_id, access_hash, title, updated_at)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(chat_id) DO UPDATE SET access_hash = excluded.access_hash, title = excluded.title, updated_at = excluded.updated_at`,
		chatID, accessHash, title, time.Now().UTC().Format(time.RFC3339Nano),
	)
	return err
}

// MergeEntryMediaMeta merges extracted media metadata into the local SQLite mirror's
// storage_meta JSON object immediately so listings reflect backfilled metadata right away.
func (s *Store) MergeEntryMediaMeta(ctx context.Context, entryID string, media any) error {
	if s == nil || entryID == "" || media == nil {
		return nil
	}
	var raw sql.NullString
	err := s.readDB.QueryRowContext(ctx, `SELECT storage_meta FROM entries WHERE id = ? AND deleted_at IS NULL`, entryID).Scan(&raw)
	if err != nil {
		return err
	}
	obj := make(map[string]any)
	if raw.Valid && strings.TrimSpace(raw.String) != "" && raw.String != "null" {
		_ = json.Unmarshal([]byte(raw.String), &obj)
	}
	obj["media"] = media
	merged, err := json.Marshal(obj)
	if err != nil || len(merged) > 32768 {
		return err
	}
	_, err = s.writeDB.ExecContext(ctx, `UPDATE entries SET storage_meta = ? WHERE id = ? AND deleted_at IS NULL`, string(merged), entryID)
	return err
}

func sortEntries(items []Entry) {
	if len(items) < 2 {
		return
	}
	slices.SortFunc(items, func(a, b Entry) int {
		if a.Kind != b.Kind {
			if a.Kind == "folder" {
				return -1
			}
			return 1
		}
		if c := cmp.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)); c != 0 {
			return c
		}
		return cmp.Compare(a.ID, b.ID)
	})
}

func nullStrPtr(ns sql.NullString) *string {
	if !ns.Valid {
		return nil
	}
	v := ns.String
	return &v
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}
