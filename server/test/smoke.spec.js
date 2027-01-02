import { SELF, env, reset } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { previewType } from "../../web/public/js/media/media-types.js";
import { adminHeaders, readResponseText, seedFile, testUrl } from "./helpers/seed.js";
import { telegramMock } from "./helpers/telegram-mock.js";

describe("Worker Vitest Harness & Migration Smoke Suite", () => {
  it("applies D1 baseline migrations and serves health, config, and session checks", async () => {
    const healthRes = await SELF.fetch(testUrl("/api/health"));
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ status: "ok" });

    const cfgRes = await SELF.fetch(testUrl("/api/config"));
    expect(cfgRes.status).toBe(200);
    expect(await cfgRes.json()).toEqual({
      title: "云盘",
      description: "",
      maxUploadMiB: 20,
      mediaEdgeCache: false,
      cookieAuth: true
    });

    const unauthRes = await SELF.fetch(testUrl("/api/session"));
    expect(unauthRes.status).toBe(401);

    const authRes = await SELF.fetch(testUrl("/api/session"), {
      headers: adminHeaders()
    });
    expect(authRes.status).toBe(200);
    expect(await authRes.json()).toEqual({ ok: true, auth_mode: "bearer", principal: "admin" });

    const { results: applied } = await env.DB.prepare("SELECT name FROM d1_migrations").all();
    expect(applied.map((r) => r.name)).toContain("0001_baseline_schema.sql");
    expect(applied.map((r) => r.name)).toContain("0003_add_token_client_access.sql");
  });

  it("uploads, downloads with Range, and deletes via in-memory Telegram mock without real network", async () => {
    const payloadText = "Hello from Vitest Cloudflare Workers runtime!";
    const uploadRes = await SELF.fetch(testUrl("/api/upload?name=greeting.txt&tags=smoke,ci"), {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "text/plain" }),
      body: payloadText
    });
    expect(uploadRes.status).toBe(201);
    const created = await uploadRes.json();
    expect(created.id).toMatch(/^[a-f0-9-]{36}$/);
    expect(created.name).toBe("greeting.txt");
    expect(created.tags).toEqual(["smoke", "ci"]);
    expect(telegramMock.sentMessages).toHaveLength(1);
    expect(telegramMock.sentMessages[0].fileName).toBe("greeting.txt");

    // Full download
    const fullRes = await SELF.fetch(testUrl(`/api/entries/${created.id}/download`), {
      headers: adminHeaders()
    });
    expect(fullRes.status).toBe(200);
    expect(await readResponseText(fullRes)).toBe(payloadText);

    // Partial Range download (206)
    const rangeRes = await SELF.fetch(testUrl(`/api/entries/${created.id}/download`), {
      headers: adminHeaders({ Range: "bytes=0-4" })
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("Content-Range")).toBe(`bytes 0-4/${payloadText.length}`);
    expect(await readResponseText(rangeRes)).toBe("Hello");

    // Delete entry and confirm mocked Telegram deleteMessage ledger
    const delRes = await SELF.fetch(testUrl(`/api/entries/${created.id}`), {
      method: "DELETE",
      headers: adminHeaders()
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toMatchObject({
      removed: 1,
      originalConfirmed: 1,
      originalUnconfirmed: 0
    });
    expect(telegramMock.deletedMessages).toHaveLength(1);
    expect(telegramMock.deletedMessages[0].messageId).toBe(telegramMock.sentMessages[0].messageId);
  });

  it("self-heals an unmigrated empty D1 database on first request with exact schema parity", async () => {
    const queryObjectsSql =
      "SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name != 'd1_migrations' AND name != '_cf_KV' AND name NOT LIKE '_cf_%' ORDER BY type, name";
    const { results: migratedObjects } = await env.DB.prepare(queryObjectsSql).all();

    // Wipe D1 completely (0 tables, no d1_migrations) to simulate Fork auto-provisioned blank DB
    await reset();
    const { results: emptyCheck } = await env.DB.prepare(queryObjectsSql).all();
    expect(emptyCheck).toEqual([]);

    // Trigger body-consuming POST /api/folders on completely empty DB
    const createFolderRes = await SELF.fetch(testUrl("/api/folders"), {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ name: "AutoBootstrapped" })
    });
    expect(createFolderRes.status).toBe(201);
    const folder = await createFolderRes.json();
    expect(folder.name).toBe("AutoBootstrapped");

    const { results: bootstrappedObjects } = await env.DB.prepare(queryObjectsSql).all();
    expect(bootstrappedObjects).toEqual(migratedObjects);
  });

  it("self-heals an existing D1 database missing newly added columns (e.g. Git auto-deploy without d1 migrations apply)", async () => {
    await reset();
    // Simulate an existing pre-0002 production D1 database that has `entries` WITHOUT `allow_upload`
    await env.DB.prepare(`CREATE TABLE entries (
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
    )`).run();
    const legacyFolderId = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO entries (id, parent_id, kind, name, sync_seq) VALUES (?1, NULL, 'folder', 'LegacyDocs', 5)"
    ).bind(legacyFolderId).run();

    // Also create a pre-0003 api_tokens table WITHOUT client_access column
    await env.DB.prepare(`CREATE TABLE api_tokens (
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
    )`).run();

    // First admin load hits /api/entries, /api/folders, and /api/tokens -> must auto-add allow_upload & client_access
    const [entriesRes, foldersRes, tokensRes] = await Promise.all([
      SELF.fetch(testUrl("/api/entries"), { headers: adminHeaders() }),
      SELF.fetch(testUrl("/api/folders"), { headers: adminHeaders() }),
      SELF.fetch(testUrl("/api/tokens"), { headers: adminHeaders() })
    ]);
    expect(entriesRes.status).toBe(200);
    expect(foldersRes.status).toBe(200);
    expect(tokensRes.status).toBe(200);

    const { entries } = await entriesRes.json();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: legacyFolderId,
      name: "LegacyDocs",
      allow_upload: false
    });

    const syncRes = await SELF.fetch(testUrl("/api/sync?since_seq=0"), {
      headers: adminHeaders()
    });
    expect(syncRes.status).toBe(200);
    const syncBody = await syncRes.json();
    expect(syncBody.head_seq).toBeGreaterThanOrEqual(5);
  });

  it("strictly blocks any unmocked outbound network calls from escaping the sandbox", async () => {
    const seeded = await seedFile(env.DB, { name: "escape-check.txt", content: "secret" });
    telegramMock.setEnabled(false);

    // Worker wraps failed outbound Telegram calls in 502 instead of reaching real api.telegram.org
    const res = await SELF.fetch(testUrl(`/api/entries/${seeded.id}/download`), {
      headers: adminHeaders()
    });
    expect(res.status).toBe(502);

    // Direct unmocked fetch throws immediately
    await expect(() => fetch("https://example.com/probe")).rejects.toThrow(
      /Blocked unmocked outbound fetch/
    );
  });

  it("supports inline preview resolution for all built-in text note formats", async () => {
    for (const ext of ["txt", "json", "csv", "xml", "yml", "yaml", "log"]) {
      expect(previewType({ name: `note.${ext}`, mime: "application/octet-stream" })).toBe("text/plain");
    }
    expect(previewType({ name: "readme.markdown", mime: "application/octet-stream" })).toBe("text/markdown");

    const note = await seedFile(env.DB, {
      name: "settings.json",
      mime: "application/json",
      content: '{"ok":true}',
      shareCode: "JsonNote1234"
    });
    expect(note.shareCode).toBe("JsonNote1234");
    const shareRes = await SELF.fetch(testUrl("/s/JsonNote1234"), {
      headers: { Accept: "text/html" }
    });
    expect(shareRes.status).toBe(200);
    expect(shareRes.headers.get("Content-Type")).toContain("text/html");
  });
});
