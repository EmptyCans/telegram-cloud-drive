-- Allow issuing revocable device-dedicated sync & drive tokens for desktop/CLI clients.
ALTER TABLE api_tokens ADD COLUMN client_access INTEGER NOT NULL DEFAULT 0;
