-- Migration number: 0001 	 2026-12-28T00:00:00.000Z
-- Baseline schema for Telegram Cloud Drive (idempotent for existing D1 deployments).

CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY,
  parent_id TEXT REFERENCES entries(id),
  kind TEXT NOT NULL CHECK (kind IN ('folder', 'file')),
  name TEXT NOT NULL,
  mime TEXT,
  size INTEGER,
  telegram_file_id TEXT,
  telegram_message_id TEXT,
  telegram_chat_id TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  share_code TEXT,
  share_expires_at TEXT,
  image_host INTEGER NOT NULL DEFAULT 0,
  image_code TEXT,
  referer_allowlist TEXT,
  image_blocked INTEGER NOT NULL DEFAULT 0,
  image_views INTEGER NOT NULL DEFAULT 0,
  image_last_viewed_at TEXT,
  storage_mode TEXT NOT NULL DEFAULT 'direct',
  storage_meta TEXT,
  sync_seq INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS entries_parent_active
  ON entries(parent_id, kind, created_at DESC, id)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS entries_parent_name_active
  ON entries(parent_id, name, created_at DESC, id)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS entries_folders_active
  ON entries(name COLLATE NOCASE, id)
  WHERE kind = 'folder' AND deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS entries_share_code
  ON entries(share_code)
  WHERE share_code IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS entries_image_code
  ON entries(image_code)
  WHERE image_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS entries_sync_seq
  ON entries(sync_seq, id);

CREATE TABLE IF NOT EXISTS folder_file_links (
  folder_code TEXT NOT NULL,
  file_id TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(9)))),
  PRIMARY KEY (folder_code, file_id)
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('none', 'image', 'all')) DEFAULT 'image',
  webdav_access TEXT NOT NULL CHECK (webdav_access IN ('none', 'read', 'readwrite')) DEFAULT 'none',
  default_folder_id TEXT REFERENCES entries(id),
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')) DEFAULT 'active',
  upload_count INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  daily_date TEXT,
  daily_upload_count INTEGER NOT NULL DEFAULT 0,
  daily_bytes INTEGER NOT NULL DEFAULT 0,
  daily_max_count INTEGER,
  daily_max_bytes INTEGER,
  last_used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS api_tokens_status
  ON api_tokens(status, created_at DESC);

CREATE TABLE IF NOT EXISTS sync_meta (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);

INSERT OR IGNORE INTO sync_meta (key, value) VALUES ('entries_seq', 1);

UPDATE sync_meta
  SET value = MAX(value, COALESCE((SELECT MAX(sync_seq) FROM entries), 1))
  WHERE key = 'entries_seq';
