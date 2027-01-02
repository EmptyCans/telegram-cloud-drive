import { SELF, env } from "cloudflare:test";
import { telegramMock } from "./telegram-mock.js";

export const TEST_ORIGIN = "https://drive.test";
export const TEST_ADMIN_TOKEN = "test-admin-token-123456";
export const TEST_STORAGE_CHAT_ID = "-1009876543210";
export const TINY_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
]);

export function adminHeaders(extra = {}) {
  return {
    Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
    ...extra
  };
}

export function basicAuthHeaders(username, password, extra = {}) {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return {
    Authorization: `Basic ${btoa(binary)}`,
    ...extra
  };
}

export function testUrl(pathname) {
  return new URL(pathname, TEST_ORIGIN).href;
}

export async function readResponseText(response) {
  return new TextDecoder().decode(await response.arrayBuffer());
}

async function nextSyncSeq(db, explicitSeq = null) {
  if (Number.isInteger(explicitSeq)) {
    await db.prepare("UPDATE sync_meta SET value = MAX(value, ?1) WHERE key = 'entries_seq'").bind(explicitSeq).run();
    return explicitSeq;
  }
  const row = await db
    .prepare("UPDATE sync_meta SET value = value + 1 WHERE key = 'entries_seq' RETURNING value")
    .first();
  return Number(row?.value ?? 1);
}

export async function seedFolder(
  db = env.DB,
  {
    id = crypto.randomUUID(),
    parentId = null,
    name = "Folder",
    tags = [],
    shareCode = null,
    shareExpiresAt = null,
    allowUpload = false,
    imageHost = false,
    refererAllowlist = null,
    syncSeq = null,
    createdAt = new Date().toISOString(),
    deletedAt = null
  } = {}
) {
  const seq = await nextSyncSeq(db, syncSeq);
  await db
    .prepare(
      `INSERT INTO entries (
        id, parent_id, kind, name, tags, share_code, share_expires_at,
        allow_upload, image_host, referer_allowlist, sync_seq, created_at, deleted_at
      ) VALUES (?1, ?2, 'folder', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`
    )
    .bind(
      id,
      parentId,
      name,
      JSON.stringify(tags),
      shareCode,
      shareExpiresAt,
      allowUpload ? 1 : 0,
      imageHost ? 1 : 0,
      refererAllowlist ? JSON.stringify(refererAllowlist) : null,
      seq,
      createdAt,
      deletedAt
    )
    .run();

  return {
    id,
    parentId,
    kind: "folder",
    name,
    tags,
    shareCode,
    shareExpiresAt,
    allowUpload,
    imageHost,
    refererAllowlist,
    syncSeq: seq,
    createdAt,
    deletedAt
  };
}

export async function seedFile(
  db = env.DB,
  {
    id = crypto.randomUUID(),
    parentId = null,
    name = "note.txt",
    mime = "text/plain",
    content = "hello telegram cloud drive",
    size = null,
    fileId = undefined,
    messageId = undefined,
    chatId = TEST_STORAGE_CHAT_ID,
    tags = [],
    shareCode = null,
    shareExpiresAt = null,
    imageCode = null,
    imageBlocked = false,
    imageViews = 0,
    imageLastViewedAt = null,
    storageMode = "direct",
    storageMeta = null,
    syncSeq = null,
    createdAt = new Date().toISOString(),
    deletedAt = null,
    registerInTelegram = true
  } = {}
) {
  const rawBytes =
    content === null
      ? new Uint8Array(0)
      : content instanceof Uint8Array
        ? content
        : new TextEncoder().encode(String(content));
  const resolvedSize = size ?? rawBytes.byteLength;

  let resolvedFileId = fileId;
  let resolvedMsgId = messageId;
  if (storageMode === "direct" && registerInTelegram && resolvedSize > 0 && fileId !== null) {
    const tgRecord = telegramMock.putFile({
      fileId: fileId ?? null,
      chatId,
      messageId: messageId ?? null,
      fileName: name,
      mimeType: mime,
      content: rawBytes
    });
    resolvedFileId ??= tgRecord.fileId;
    resolvedMsgId ??= tgRecord.messageId;
  } else {
    resolvedFileId = fileId ?? null;
    resolvedMsgId = messageId ?? null;
  }

  const seq = await nextSyncSeq(db, syncSeq);
  await db
    .prepare(
      `INSERT INTO entries (
        id, parent_id, kind, name, mime, size,
        telegram_file_id, telegram_message_id, telegram_chat_id,
        tags, share_code, share_expires_at, image_code, image_blocked,
        image_views, image_last_viewed_at, storage_mode, storage_meta,
        sync_seq, created_at, deleted_at
      ) VALUES (?1, ?2, 'file', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)`
    )
    .bind(
      id,
      parentId,
      name,
      mime,
      resolvedSize,
      resolvedFileId,
      resolvedMsgId !== null ? String(resolvedMsgId) : null,
      chatId,
      JSON.stringify(tags),
      shareCode,
      shareExpiresAt,
      imageCode,
      imageBlocked ? 1 : 0,
      imageViews,
      imageLastViewedAt,
      storageMode,
      storageMeta ? JSON.stringify(storageMeta) : null,
      seq,
      createdAt,
      deletedAt
    )
    .run();

  return {
    id,
    parentId,
    kind: "file",
    name,
    mime,
    size: resolvedSize,
    fileId: resolvedFileId,
    messageId: resolvedMsgId !== null ? String(resolvedMsgId) : null,
    chatId,
    tags,
    shareCode,
    shareExpiresAt,
    imageCode,
    imageBlocked,
    storageMode,
    syncSeq: seq,
    createdAt,
    deletedAt
  };
}

export async function createApiToken(payload = {}) {
  const body = {
    name: payload.name ?? "Test Token",
    scope: payload.scope ?? (payload.client_access ? "none" : "all"),
    webdav_access: payload.webdav_access ?? "none",
    ...(payload.client_access !== undefined ? { client_access: Boolean(payload.client_access) } : {}),
    default_folder_id: payload.default_folder_id ?? null,
    daily_max_count: payload.daily_max_count ?? null,
    daily_max_bytes: payload.daily_max_bytes ?? null
  };
  const res = await SELF.fetch(testUrl("/api/tokens"), {
    method: "POST",
    headers: adminHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(body)
  });
  if (res.status !== 201) {
    throw new Error(`Failed to create test API token (${res.status}): ${await res.text()}`);
  }
  return res.json();
}
