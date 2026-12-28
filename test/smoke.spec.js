import { SELF, env, reset } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { previewType } from "../public/media-types.js";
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
      maxUploadMiB: 20
    });

    const unauthRes = await SELF.fetch(testUrl("/api/session"));
    expect(unauthRes.status).toBe(401);

    const authRes = await SELF.fetch(testUrl("/api/session"), {
      headers: adminHeaders()
    });
    expect(authRes.status).toBe(200);
    expect(await authRes.json()).toEqual({ ok: true });

    const { results: applied } = await env.DB.prepare("SELECT name FROM d1_migrations").all();
    expect(applied.map((r) => r.name)).toContain("0001_baseline_schema.sql");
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
