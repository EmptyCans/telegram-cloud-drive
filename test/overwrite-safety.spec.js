import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  TEST_STORAGE_CHAT_ID,
  adminHeaders,
  basicAuthHeaders,
  seedFile,
  seedFolder,
  testUrl
} from "./helpers/seed.js";
import { telegramMock } from "./helpers/telegram-mock.js";

describe("Overwrite Atomicity & Shared Telegram Message Reference Safety", () => {
  it("handles registerEntry conflict, auto_rename, and normal overwrite with sync_seq advancement", async () => {
    const folder = await seedFolder(env.DB, { name: "Videos" });
    const original = await seedFile(env.DB, {
      parentId: folder.id,
      name: "clip.mp4",
      mime: "video/mp4",
      size: 10240,
      messageId: "2001",
      chatId: TEST_STORAGE_CHAT_ID,
      shareCode: "ShareClip123",
      storageMode: "mtproto"
    });

    // 1. overwrite: false, auto_rename: false -> 409 conflict
    const conflictRes = await SELF.fetch(testUrl("/api/entries/register"), {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        parent: folder.id,
        name: "clip.mp4",
        size: 20480,
        mime: "video/mp4",
        storage_mode: "mtproto",
        telegram_chat_id: TEST_STORAGE_CHAT_ID,
        telegram_message_id: "2002",
        overwrite: false
      })
    });
    expect(conflictRes.status).toBe(409);

    // 2. overwrite: false, auto_rename: true -> creates clip (1).mp4
    const autoRenameRes = await SELF.fetch(testUrl("/api/entries/register"), {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        parent: folder.id,
        name: "clip.mp4",
        size: 20480,
        mime: "video/mp4",
        storage_mode: "mtproto",
        telegram_chat_id: TEST_STORAGE_CHAT_ID,
        telegram_message_id: "2003",
        overwrite: false,
        auto_rename: true
      })
    });
    expect(autoRenameRes.status).toBe(201);
    const renamed = await autoRenameRes.json();
    expect(renamed.name).toBe("clip (1).mp4");

    // 3. overwrite: true -> soft-deletes original, clears its share_code, returns replaced metadata
    const overwriteRes = await SELF.fetch(testUrl("/api/entries/register"), {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        parent: folder.id,
        name: "clip.mp4",
        size: 30720,
        mime: "video/mp4",
        storage_mode: "mtproto",
        telegram_chat_id: TEST_STORAGE_CHAT_ID,
        telegram_message_id: "2004",
        overwrite: true
      })
    });
    expect(overwriteRes.status).toBe(201);
    const overwritten = await overwriteRes.json();
    expect(overwritten.id).not.toBe(original.id);
    expect(overwritten.sync_seq).toBeGreaterThan(original.syncSeq);
    expect(overwritten.replaced).toEqual([
      {
        id: original.id,
        telegram_chat_id: TEST_STORAGE_CHAT_ID,
        telegram_message_id: "2001"
      }
    ]);

    const oldRow = await env.DB.prepare(
      "SELECT deleted_at, share_code, sync_seq FROM entries WHERE id = ?1"
    )
      .bind(original.id)
      .first();
    expect(oldRow.deleted_at).not.toBeNull();
    expect(oldRow.share_code).toBeNull();
    expect(oldRow.sync_seq).toBe(overwritten.sync_seq);
  });

  it("protects shared Telegram message during DELETE until the final WebDAV COPY clone is deleted", async () => {
    const src = await seedFile(env.DB, {
      name: "shared.txt",
      content: "shared-payload",
      messageId: "3100"
    });

    // Clone via WebDAV COPY so two active entries share (chatId, 3100)
    const copyRes = await SELF.fetch(testUrl("/dav/shared.txt"), {
      method: "COPY",
      headers: basicAuthHeaders("drive", "test-admin-token-123456", {
        Destination: testUrl("/dav/shared-copy.txt")
      })
    });
    expect(copyRes.status).toBe(201);

    // Deleting original must NOT delete underlying Telegram message 3100
    const delFirst = await SELF.fetch(testUrl(`/api/entries/${src.id}`), {
      method: "DELETE",
      headers: adminHeaders()
    });
    expect(delFirst.status).toBe(200);
    expect(telegramMock.deletedMessages).toHaveLength(0);

    // Clone remains downloadable
    const getClone = await SELF.fetch(testUrl("/dav/shared-copy.txt"), {
      headers: basicAuthHeaders("drive", "test-admin-token-123456")
    });
    expect(getClone.status).toBe(200);

    // Deleting the last clone now deletes Telegram message 3100
    const cloneRow = await env.DB.prepare(
      "SELECT id FROM entries WHERE name = 'shared-copy.txt' AND deleted_at IS NULL"
    ).first();
    const delSecond = await SELF.fetch(testUrl(`/api/entries/${cloneRow.id}`), {
      method: "DELETE",
      headers: adminHeaders()
    });
    expect(delSecond.status).toBe(200);
    expect(telegramMock.deletedMessages).toHaveLength(1);
    expect(telegramMock.deletedMessages[0].messageId).toBe("3100");
  });

  it("preserves original file when registerEntry overwrite hits a concurrent conflict during batch", async () => {
    const folder = await seedFolder(env.DB, { name: "RaceDir" });
    const existing = await seedFile(env.DB, {
      parentId: folder.id,
      name: "target.bin",
      size: 512,
      messageId: "4001",
      storageMode: "mtproto"
    });

    // Simulate a concurrent request inserting a conflicting folder right after registerEntry's precheck SELECT
    const origBatch = env.DB.batch.bind(env.DB);
    let injected = false;
    const spyBatch = async (stmts) => {
      if (!injected && stmts.length === 3) {
        injected = true;
        await env.DB.prepare(
          "INSERT INTO entries (id, parent_id, kind, name, sync_seq) VALUES (?1, ?2, 'folder', 'target.bin', 99)"
        )
          .bind(crypto.randomUUID(), folder.id)
          .run();
      }
      return origBatch(stmts);
    };
    env.DB.batch = spyBatch;
    try {
      const res = await SELF.fetch(testUrl("/api/entries/register"), {
        method: "POST",
        headers: adminHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          parent: folder.id,
          name: "target.bin",
          size: 1024,
          storage_mode: "mtproto",
          telegram_chat_id: TEST_STORAGE_CHAT_ID,
          telegram_message_id: "4002",
          overwrite: true
        })
      });
      expect(res.status).toBe(409);
    } finally {
      env.DB.batch = origBatch;
    }

    const rowAfter = await env.DB.prepare("SELECT deleted_at FROM entries WHERE id = ?1")
      .bind(existing.id)
      .first();
    expect(rowAfter.deleted_at).toBeNull();
  });

  it("omits still-referenced Telegram messages from registerEntry overwrite replaced list", async () => {
    await seedFile(env.DB, {
      name: "movie.mkv",
      mime: "video/x-matroska",
      content: "stream",
      messageId: "5001"
    });

    const copyRes = await SELF.fetch(testUrl("/dav/movie.mkv"), {
      method: "COPY",
      headers: basicAuthHeaders("drive", "test-admin-token-123456", {
        Destination: testUrl("/dav/movie-backup.mkv")
      })
    });
    expect(copyRes.status).toBe(201);

    const overwriteRes = await SELF.fetch(testUrl("/api/entries/register"), {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        parent: null,
        name: "movie.mkv",
        size: 4096,
        mime: "video/x-matroska",
        storage_mode: "mtproto",
        telegram_chat_id: TEST_STORAGE_CHAT_ID,
        telegram_message_id: "5002",
        overwrite: true
      })
    });
    expect(overwriteRes.status).toBe(201);
    const body = await overwriteRes.json();

    // Message 5001 is still actively referenced by movie-backup.mkv, so client must NOT be told to delete it
    const leakedSharedMsg = body.replaced.some((item) => item.telegram_message_id === "5001");
    expect(leakedSharedMsg).toBe(false);
  });

  it("deletes Telegram message when another channel happens to have an active entry with the same message_id", async () => {
    await seedFile(env.DB, {
      name: "other-channel.txt",
      chatId: "-1001111111111",
      messageId: "7777",
      registerInTelegram: false
    });
    const currentChannelFile = await seedFile(env.DB, {
      name: "current-channel.txt",
      chatId: TEST_STORAGE_CHAT_ID,
      messageId: "7777"
    });

    const delRes = await SELF.fetch(testUrl(`/api/entries/${currentChannelFile.id}`), {
      method: "DELETE",
      headers: adminHeaders()
    });
    expect(delRes.status).toBe(200);
    expect(telegramMock.deletedMessages).toEqual([
      expect.objectContaining({
        chatId: TEST_STORAGE_CHAT_ID,
        messageId: "7777"
      })
    ]);
  });
});
