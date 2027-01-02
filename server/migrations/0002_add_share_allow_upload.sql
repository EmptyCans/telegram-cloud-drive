-- Make shared folders read-only by default; guest upload requires explicit opt-in.
ALTER TABLE entries ADD COLUMN allow_upload INTEGER NOT NULL DEFAULT 0;
