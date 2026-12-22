import { previewType } from "../public/media-types.js";
import { extensionGroups } from "../public/file-icons.js";

const MiB = 1024 * 1024;
const downloadLimit = 20 * MiB;
const defaults = { title: "云盘", description: "", maxUploadMiB: 20, externalUploadEnabled: false };
const configKey = "site:config";
const imageTypes = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif"]);
const imageExtensions = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
  ["image/avif", "avif"]
]);
const inlineMediaPrefix = /^(?:video|audio)\//;
const columns = "id, parent_id, kind, name, mime, size, tags, share_code, share_expires_at, image_host, image_code, created_at";
const activeShare = "(share_expires_at IS NULL OR share_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))";
const shareDurations = new Set([3600, 86400, 604800, 2592000]);
const shortSharePath = /^\/s\/([a-zA-Z0-9_-]{12}|[a-f0-9]{18})$/;
const directImagePath = /^\/i\/([a-zA-Z0-9_-]{12}|[a-f0-9]{18})(?:\.[a-zA-Z0-9]{2,5})?$/;
const shareDownloadPath = /^\/api\/share\/([a-zA-Z0-9_-]{12}|[a-f0-9]{18})\/download$/;
const inboxPath = /^\/api\/inbox\/([a-zA-Z0-9_-]{12}|[a-f0-9]{18})$/;
const imageApiPath = /^\/api\/image\/([a-zA-Z0-9_-]{12}|[a-f0-9]{18}|[a-f0-9-]{36})$/;

const imageApiCorsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400"
};

let schemaReady = false;
let cachedConfig = null;
let cachedConfigUntil = 0;
const configCacheMs = 20_000;
const filePathCache = new Map();
const filePathTtlMs = 45 * 60 * 1000;
const filePathMaxEntries = 512;

function hasSharedAncestor(folder, code) {
  return `EXISTS (
    WITH RECURSIVE ancestors(id, parent_id) AS (
      SELECT seed.id, seed.parent_id FROM entries AS seed WHERE seed.id = ${folder} AND seed.kind = 'folder' AND seed.deleted_at IS NULL
      UNION
      SELECT e.id, e.parent_id FROM entries e JOIN ancestors a ON e.id = a.parent_id
      WHERE e.kind = 'folder' AND e.deleted_at IS NULL
    )
    SELECT 1 FROM ancestors JOIN entries USING (id)
    WHERE share_code ${code ? "= " + code : "IS NOT NULL"} AND ${activeShare}
  )`;
}

function hasImageHostAncestor(folder) {
  return `EXISTS (
    WITH RECURSIVE img_ancestors(id, parent_id, image_host) AS (
      SELECT seed.id, seed.parent_id, seed.image_host FROM entries AS seed WHERE seed.id = ${folder} AND seed.kind = 'folder' AND seed.deleted_at IS NULL
      UNION
      SELECT e.id, e.parent_id, e.image_host FROM entries e JOIN img_ancestors a ON e.id = a.parent_id
      WHERE e.kind = 'folder' AND e.deleted_at IS NULL
    )
    SELECT 1 FROM img_ancestors WHERE image_host = 1
  )`;
}

function detectImageMime(chunks) {
  const header = new Uint8Array(16);
  let filled = 0;
  for (const chunk of chunks) {
    const slice = chunk.subarray(0, 16 - filled);
    header.set(slice, filled);
    filled += slice.byteLength;
    if (filled >= 16) break;
  }
  if (filled >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return "image/jpeg";
  if (filled >= 8 && header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 &&
      header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a) return "image/png";
  if (filled >= 6 && header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x38 &&
      (header[4] === 0x37 || header[4] === 0x39) && header[5] === 0x61) return "image/gif";
  if (filled >= 12 && header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46 &&
      header[8] === 0x57 && header[9] === 0x45 && header[10] === 0x42 && header[11] === 0x50) return "image/webp";
  if (filled >= 12 && header[4] === 0x66 && header[5] === 0x74 && header[6] === 0x79 && header[7] === 0x70) {
    const brand = String.fromCharCode(header[8], header[9], header[10], header[11]);
    if (brand === "avif" || brand === "avis" || brand === "mif1") return "image/avif";
  }
  return null;
}

function imageExtension(name, mime) {
  return imageExtensions.get(mime) ??
    name?.match(/\.(jpe?g|png|gif|webp|avif)$/i)?.[1]?.toLowerCase()?.replace("jpeg", "jpg") ?? "png";
}

function imageLinkPayload(origin, code, name, mime) {
  const url = `${origin}/i/${code}.${imageExtension(name, mime)}`;
  const safeAlt = name.replace(/["<>]/g, "");
  const safeMd = name.replace(/[[\]\r\n]/g, "");
  return {
    image_code: code,
    url,
    markdown: `![${safeMd}](${url})`,
    html: `<img src="${url}" alt="${safeAlt}">`,
    bbcode: `[img]${url}[/img]`
  };
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(data, status = 200, extraHeaders = undefined) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store", ...extraHeaders }
  });
}

function newShareCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_");
}

async function sharePage(env, url, page) {
  const asset = await env.ASSETS.fetch(new URL(page, url));
  const headers = new Headers(asset.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(asset.body, { status: asset.status, headers });
}

function bearerToken(request) {
  return request.headers.get("Authorization")?.match(/^Bearer (.+)$/i)?.[1];
}

async function sameSecret(provided, expected) {
  const hash = value => crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const [actual, required] = await Promise.all([hash(provided), hash(expected)]);
  return crypto.subtle.timingSafeEqual(actual, required);
}

async function requireAdmin(request, env) {
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 8) {
    throw new HttpError(503, "登录暂不可用，请联系管理员");
  }
  const provided = bearerToken(request);
  if (!provided) throw new HttpError(401, "请输入管理员密钥");
  if (!await sameSecret(provided, env.ADMIN_TOKEN)) throw new HttpError(401, "管理员密钥不正确");
}

function validateConfig(value) {
  const title = value?.title?.trim?.();
  const description = value?.description?.trim?.();
  const maxUploadMiB = value?.maxUploadMiB;
  if (!title || title.length > 60 || typeof description !== "string" || description.length > 200 ||
      !Number.isInteger(maxUploadMiB) || maxUploadMiB < 1 || maxUploadMiB > 20) {
    throw new HttpError(400, "请填写站点名称，上传限制须为 1–20 MiB");
  }
  return { title, description, maxUploadMiB, externalUploadEnabled: value.externalUploadEnabled === true };
}

async function getConfig(env, fresh = false) {
  const now = Date.now();
  if (!fresh && cachedConfig && now < cachedConfigUntil) return cachedConfig;
  const stored = await env.CONFIG.get(configKey, fresh ? "json" : { type: "json", cacheTtl: 60 });
  const value = stored === null ? defaults : validateConfig(stored);
  cachedConfig = value;
  cachedConfigUntil = now + configCacheMs;
  return value;
}

async function bodyJson(request) {
  try {
    const reader = request.body?.getReader();
    if (!reader) throw new Error();
    const decoder = new TextDecoder();
    let body = "";
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 8192) {
        await reader.cancel();
        throw new Error();
      }
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } catch {
    throw new HttpError(400, "请求必须是有效的 JSON，且不超过 8 KiB");
  }
}

function validName(value) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 180 ||
      /[\u0000-\u001f\u007f/\\]/.test(value) || [".", ".."].includes(value.trim())) {
    throw new HttpError(400, "名称须为 1–180 字符，且不能包含路径分隔符");
  }
  return value.trim();
}

async function database(env) {
  const db = env.DB;
  if (schemaReady) return db;
  // Keep the existing table and file short codes when adding links for subfolders.
  const folderLinksTable = `CREATE TABLE IF NOT EXISTS folder_file_links (
    folder_code TEXT NOT NULL,
    file_id TEXT NOT NULL,
    code TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(9)))),
    PRIMARY KEY (folder_code, file_id)
  )`;
  const [{ results: fields }] = await db.batch([
    db.prepare("PRAGMA table_info(entries)"),
    db.prepare(folderLinksTable)
  ]);
  if (!fields.length) {
    await db.batch([
      db.prepare(entriesTable("entries")),
      ...entryIndexes(db)
    ]);
  } else {
    for (const [column, definition] of [
      ["telegram_chat_id", "TEXT"],
      ["share_expires_at", "TEXT"],
      ["share_code", "TEXT"],
      ["image_host", "INTEGER NOT NULL DEFAULT 0"],
      ["image_code", "TEXT"]
    ]) {
      if (fields.some(({ name }) => name === column)) continue;
      try {
        await db.prepare(`ALTER TABLE entries ADD COLUMN ${column} ${definition}`).run();
      } catch (error) {
        if (!error.message.includes("duplicate column name: " + column)) throw error;
      }
    }
    if (fields.some(({ name }) => name === "share_token")) {
      await migrateShareCodes(db);
    } else {
      await db.batch(entryIndexes(db));
    }
  }
  schemaReady = true;
  return db;
}

function entriesTable(table) {
  return `CREATE TABLE IF NOT EXISTS ${table} (
        id TEXT PRIMARY KEY,
        parent_id TEXT REFERENCES ${table}(id),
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
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        deleted_at TEXT
      )`;
}

function entryIndexes(db) {
  return [
    db.prepare("CREATE INDEX IF NOT EXISTS entries_parent_active ON entries(parent_id, kind, created_at DESC, id) WHERE deleted_at IS NULL"),
    db.prepare("CREATE INDEX IF NOT EXISTS entries_folders_active ON entries(name COLLATE NOCASE, id) WHERE kind = 'folder' AND deleted_at IS NULL"),
    db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS entries_share_code ON entries(share_code) WHERE share_code IS NOT NULL"),
    db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS entries_image_code ON entries(image_code) WHERE image_code IS NOT NULL")
  ];
}

async function migrateShareCodes(db) {
  // SQLite requires rebuilding the table to remove a column with an inline UNIQUE constraint.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const randomCode = Array(12).fill(`substr('${alphabet}', (random() & 63) + 1, 1)`).join(" || ");
  const savedColumns = columns + ", telegram_file_id, telegram_message_id, telegram_chat_id, deleted_at";
  const migratedColumns = savedColumns.replace("share_code,", `CASE
    WHEN share_code IS NOT NULL THEN share_code
    WHEN share_token IS NOT NULL AND deleted_at IS NULL AND ${activeShare} THEN ${randomCode}
    ELSE NULL END,`);
  try {
    await db.batch([
      db.prepare("PRAGMA defer_foreign_keys = ON"),
      db.prepare(entriesTable("entries_short_links")),
      db.prepare(`INSERT INTO entries_short_links (${savedColumns}) SELECT ${migratedColumns} FROM entries`),
      db.prepare("DROP TABLE entries"),
      db.prepare("ALTER TABLE entries_short_links RENAME TO entries"),
      ...entryIndexes(db)
    ]);
  } catch (error) {
    const { results } = await db.prepare("PRAGMA table_info(entries)").all();
    if (!results.some(({ name }) => name === "share_code") ||
        results.some(({ name }) => name === "share_token")) throw error;
  }
}

const entrySort = new Map([
  ["name-asc", "name COLLATE NOCASE ASC"],
  ["name-desc", "name COLLATE NOCASE DESC"],
  ["size-asc", "size ASC, name COLLATE NOCASE ASC"],
  ["size-desc", "size DESC, name COLLATE NOCASE ASC"],
  ["created-asc", "created_at ASC"],
  ["created-desc", "created_at DESC"]
]);

function entryTypeFilter(type, firstParameter) {
  if (type === "folder") return { sql: "kind = 'folder'", values: [] };
  const extensions = type === "pdf" ? ["pdf"] : extensionGroups.get(type);
  if (!extensions) return { sql: "1", values: [] };
  const values = extensions.map(extension => "." + extension);
  const sql = values.map((value, i) =>
    `substr(lower(name), -${value.length}) = ?${firstParameter ? firstParameter + i : ""}`).join(" OR ");
  return { sql: `kind = 'file' AND (${sql})`, values };
}

async function addFolderEntryCodes(db, entries, folderCode = null) {
  const eligible = folderCode === null
    ? entries.filter((entry) => entry.kind === "file" || !(entry.share_code && (!entry.share_expires_at || Date.parse(entry.share_expires_at) > Date.now())))
    : entries;
  if (!eligible.length) return entries;
  const ids = JSON.stringify(eligible.map(entry => entry.id));
  const scopes = folderCode === null ? `
    SELECT file.id AS file_id, (
      WITH RECURSIVE ancestors(id, parent_id, depth) AS (
        SELECT id, parent_id, 0 FROM entries
        WHERE id = file.parent_id AND kind = 'folder' AND deleted_at IS NULL
        UNION ALL
        SELECT e.id, e.parent_id, a.depth + 1 FROM entries e JOIN ancestors a ON e.id = a.parent_id
        WHERE e.kind = 'folder' AND e.deleted_at IS NULL
      )
      SELECT share_code FROM ancestors a JOIN entries USING (id)
      WHERE share_code IS NOT NULL AND ${activeShare} ORDER BY a.depth LIMIT 1
    ) AS folder_code
    FROM entries file JOIN json_each(?1) ids ON file.id = ids.value
  ` : "SELECT value AS file_id, ?2 AS folder_code FROM json_each(?1)";
  const { results: links } = await db.prepare(`SELECT scope.file_id, scope.folder_code, link.code
    FROM (${scopes}) scope LEFT JOIN folder_file_links link USING (folder_code, file_id)
    WHERE scope.folder_code IS NOT NULL`).bind(...(folderCode === null ? [ids] : [ids, folderCode])).all();
  const codes = new Map(links.filter(link => link.code).map(link => [link.file_id, link.code]));
  const missing = links.filter(link => !link.code);
  if (missing.length) {
    const pairs = `SELECT json_extract(value, '$.folder_code') AS folder_code,
      json_extract(value, '$.file_id') AS file_id FROM json_each(?1)`;
    const pending = JSON.stringify(missing);
    const [, { results }] = await db.batch([
      db.prepare(`INSERT INTO folder_file_links (folder_code, file_id)
        ${pairs} WHERE true ON CONFLICT (folder_code, file_id) DO NOTHING`).bind(pending),
      db.prepare(`SELECT link.file_id, link.code FROM (${pairs}) pending
        JOIN folder_file_links link USING (folder_code, file_id)`).bind(pending)
    ]);
    for (const link of results) codes.set(link.file_id, link.code);
  }
  return entries.map(entry => {
    const code = codes.get(entry.id);
    if (!code) return entry;
    return entry.kind === "folder" ? { ...entry, folder_code: code } : { ...entry, folder_file_code: code };
  });
}

async function ensureImageCodes(db, entries, knownInImageHost = null) {
  const candidates = entries.filter((entry) =>
    entry.kind === "file" && !entry.image_code && (imageTypes.has(entry.mime) || imageTypes.has(previewType(entry)))
  );
  if (!candidates.length || knownInImageHost === false) return entries;
  let eligible = candidates;
  if (knownInImageHost === null) {
    const ids = JSON.stringify(candidates.map((entry) => entry.id));
    const { results } = await db.prepare(`SELECT item.id FROM entries item JOIN json_each(?1) ids ON item.id = ids.value
      WHERE item.parent_id IS NOT NULL AND ${hasImageHostAncestor("item.parent_id")}`).bind(ids).all();
    const allowed = new Set(results.map((row) => row.id));
    eligible = candidates.filter((entry) => allowed.has(entry.id));
  }
  if (!eligible.length) return entries;
  const batchResults = await db.batch(eligible.map((entry) =>
    db.prepare("UPDATE entries SET image_code = coalesce(image_code, ?1) WHERE id = ?2 RETURNING id, image_code")
      .bind(newShareCode(), entry.id)
  ));
  const assigned = new Map();
  for (const { results } of batchResults) {
    if (results?.[0]?.image_code) assigned.set(results[0].id, results[0].image_code);
  }
  return entries.map((entry) => assigned.has(entry.id) ? { ...entry, image_code: assigned.get(entry.id) } : entry);
}

async function list(db, url) {
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 120);
  const tag = (url.searchParams.get("tag") ?? "").trim().slice(0, 24);
  const parent = url.searchParams.get("parent") || null;
  let offset = Math.max(0, Math.min(1000000, Number.parseInt(url.searchParams.get("offset"), 10) || 0));
  const focus = url.searchParams.get("focus");
  const order = entrySort.get(url.searchParams.get("sort")) ?? entrySort.get("created-desc");
  const conditions = ["deleted_at IS NULL"];
  const parameters = [];
  if (q) {
    conditions.push("instr(lower(name), lower(?)) > 0");
    parameters.push(q);
  }
  if (!q && !tag) {
    conditions.push("parent_id IS ?");
    parameters.push(parent);
  }
  if (tag) {
    conditions.push("EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)");
    parameters.push(tag);
  }
  const filter = entryTypeFilter(url.searchParams.get("type"));
  conditions.push(filter.sql);
  parameters.push(...filter.values);
  const where = conditions.join(" AND ");
  const sortOrder = `kind DESC, ${order}, id`;
  if (focus) {
    const match = await db.prepare(`SELECT position FROM (
      SELECT id, row_number() OVER (ORDER BY ${sortOrder}) - 1 AS position
      FROM entries WHERE ${where}
    ) WHERE id = ?`).bind(...parameters, focus).first();
    if (!match) throw new HttpError(404, "文件已移动或删除，请重新打开链接管理");
    offset = Math.floor(match.position / 50) * 50;
  }
  const { results } = await db.prepare(
    `SELECT ${columns} FROM entries WHERE ${where} ORDER BY ${sortOrder} LIMIT 51 OFFSET ?`
  ).bind(...parameters, offset).all();
  const withFolderCodes = await addFolderEntryCodes(db, results.slice(0, 50));
  const entries = await ensureImageCodes(db, withFolderCodes, !q && !tag && !parent ? false : null);
  return json({
    entries: entries.map((entry) => ({ ...entry, image_host: Boolean(entry.image_host), tags: JSON.parse(entry.tags) })),
    hasMore: results.length > 50,
    ...(focus ? { offset } : {})
  });
}

async function createEntry(db, { parent, kind, name, mime = null, size = null, fileId = null, messageId = null, chatId = null, inboxCode = null, imageHost = false, imageCode = null, origin = null }) {
  const id = crypto.randomUUID();
  const insert = db.prepare(`INSERT INTO entries
    (id, parent_id, kind, name, mime, size, telegram_file_id, telegram_message_id, telegram_chat_id, image_host, image_code)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?11, ?12
    WHERE ?2 IS NULL OR EXISTS (
      SELECT 1 FROM entries WHERE id = ?2 AND kind = 'folder' AND deleted_at IS NULL
      AND (?10 IS NULL OR ${hasSharedAncestor("?2", "?10")})
    )`)
    .bind(id, parent, kind, name, mime, size, fileId, messageId, chatId, inboxCode, Number(Boolean(imageHost)), imageCode);
  if (inboxCode && kind === "folder") {
    const [, { results }] = await db.batch([
      insert,
      db.prepare(`INSERT INTO folder_file_links (folder_code, file_id)
        SELECT ?1, id FROM entries WHERE id = ?2 RETURNING code`).bind(inboxCode, id)
    ]);
    if (!results.length) throw new HttpError(404, "收件链接已失效");
    return json({ id, folder_code: results[0].code }, 201);
  }
  const result = await insert.run();
  if (!result.meta.changes) throw new HttpError(404, inboxCode ? "收件链接已失效" : "目录已不存在");
  return json({
    id,
    ...(imageCode && origin ? imageLinkPayload(origin, imageCode, name, mime) : imageCode ? { image_code: imageCode } : {})
  }, 201);
}

function telegramToken(env) {
  if (!env.TELEGRAM_BOT_TOKEN || !/^\d+:[A-Za-z0-9_-]+$/.test(env.TELEGRAM_BOT_TOKEN)) {
    throw new HttpError(503, "文件服务暂不可用，请联系管理员");
  }
  return env.TELEGRAM_BOT_TOKEN;
}

async function telegram(env, method, body) {
  const token = telegramToken(env);
  let response;
  let data;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", body, redirect: "manual" });
    data = await response.json();
  } catch {
    throw new HttpError(502, "文件服务连接失败，请稍后重试");
  }
  if (response.status === 429) {
    const seconds = data.parameters?.retry_after;
    throw new HttpError(429, Number.isSafeInteger(seconds) && seconds > 0
      ? "文件操作过于频繁，请在 " + seconds + " 秒后重试"
      : "文件操作过于频繁，请稍后重试");
  }
  if (!response.ok || !data.ok) throw new HttpError(502, "文件操作失败，请稍后重试");
  return data.result;
}

async function saveTelegramFile(db, env, { chunks, size, contentType, name, parent, inboxCode = null, inImageHost = false, requireImage = false, origin = null }) {
  if (!size) throw new HttpError(400, "请选择非空文件");
  const detectedMime = detectImageMime(chunks);
  if (requireImage && !detectedMime) {
    throw new HttpError(400, "图床仅支持上传 JPG、PNG、GIF、WebP 或 AVIF 图片");
  }
  const mime = detectedMime ?? (imageTypes.has(contentType) ? contentType : "application/octet-stream");
  if (!name) {
    name = `image-${new Date().toISOString().replace(/[:.]/g, "-")}.${imageExtension("", mime)}`;
  }
  name = validName(name);
  const form = new FormData();
  form.set("chat_id", env.TELEGRAM_STORAGE_CHAT_ID);
  form.set("disable_content_type_detection", "true");
  form.set("document", new Blob(chunks, { type: mime }), name);
  const message = await telegram(env, "sendDocument", form);
  if (!message.document?.file_id) throw new HttpError(502, "文件保存失败，请稍后重试");
  const messageId = String(message.message_id);
  const chatId = String(message.chat?.id ?? env.TELEGRAM_STORAGE_CHAT_ID);
  const imageCode = (inImageHost || requireImage) && imageTypes.has(mime) ? newShareCode() : null;
  try {
    return await createEntry(db, {
      parent, kind: "file", name, mime, size, fileId: message.document.file_id,
      messageId, chatId, inboxCode, imageCode, origin
    });
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      await telegram(env, "deleteMessage", new URLSearchParams({ chat_id: chatId, message_id: messageId })).catch(() => {});
    }
    throw error;
  }
}

async function inspectTargetFolder(db, parent) {
  if (!parent) return { exists: true, inImageHost: false };
  const row = await db.prepare(
    `SELECT ${hasImageHostAncestor("?1")} AS in_image_host FROM entries WHERE id = ?1 AND kind = 'folder' AND deleted_at IS NULL`
  ).bind(parent).first();
  return row ? { exists: true, inImageHost: Boolean(row.in_image_host) } : { exists: false, inImageHost: false };
}

async function upload(request, db, env, { name, parent, inboxCode, maxUploadMiB, requireImage = false, allowAutoName = false, origin = null }) {
  if (!allowAutoName || name) name = validName(name);
  maxUploadMiB ??= (await getConfig(env)).maxUploadMiB;
  const limit = maxUploadMiB * MiB;
  const tooLarge = () => new HttpError(413, `文件不能超过 ${maxUploadMiB} MiB`);
  if (Number(request.headers.get("Content-Length")) > limit) throw tooLarge();
  if (!/^-?\d+$/.test(env.TELEGRAM_STORAGE_CHAT_ID ?? "")) {
    throw new HttpError(503, "文件服务暂不可用，请联系管理员");
  }
  const target = await inspectTargetFolder(db, parent);
  if (!target.exists) throw new HttpError(404, "目录已不存在");
  if (requireImage && !target.inImageHost) throw new HttpError(403, "目标目录未开启图床权限");
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "请选择非空文件");
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  return saveTelegramFile(db, env, {
    chunks,
    size,
    contentType: request.headers.get("Content-Type"),
    name,
    parent,
    inboxCode: inboxCode ?? null,
    inImageHost: target.inImageHost,
    requireImage: requireImage || Boolean(inboxCode && target.inImageHost),
    origin
  });
}

function validTelegramFilePath(filePath) {
  return typeof filePath === "string" && /^[\w./-]+$/.test(filePath) && !filePath.split("/").includes("..");
}

async function resolveTelegramFilePath(env, fileId, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh) {
    const cached = filePathCache.get(fileId);
    if (cached) {
      if (cached.expiresAt > now) {
        filePathCache.delete(fileId);
        filePathCache.set(fileId, cached);
        return cached.path;
      }
      filePathCache.delete(fileId);
    }
  }
  const file = await telegram(env, "getFile", new URLSearchParams({ file_id: fileId }));
  if (!validTelegramFilePath(file.file_path)) {
    throw new HttpError(502, "无法读取文件，请稍后重试");
  }
  if (filePathCache.size >= filePathMaxEntries) {
    filePathCache.delete(filePathCache.keys().next().value);
  }
  filePathCache.set(fileId, { path: file.file_path, expiresAt: now + filePathTtlMs });
  return file.file_path;
}

async function streamTelegramItem(request, env, item, { inlineType = null, publicCache = false } = {}) {
  if (item.size > downloadLimit) throw new HttpError(413, "文件超过下载大小限制");
  const encodedName = encodeURIComponent(item.name.toWellFormed()).replace(/['()*]/g, (character) =>
    "%" + character.charCodeAt(0).toString(16).toUpperCase());
  const etag = `"${item.id}-${inlineType ? "i" : "a"}-${encodedName}"`;
  const baseHeaders = {
    "Content-Type": inlineType || "application/octet-stream",
    "X-File-Mime": imageTypes.has(item.mime) ? item.mime : "application/octet-stream",
    "Content-Disposition": `${inlineType ? "inline" : "attachment"}; filename*=UTF-8''${encodedName}`,
    "Cache-Control": publicCache ? "public, max-age=300, stale-while-revalidate=60" : "private, no-cache",
    "ETag": etag,
    ...(publicCache ? {
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Access-Control-Allow-Origin": "*"
    } : { "Vary": "Authorization" }),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox"
  };
  const range = request.headers.get("Range");
  const upstreamHeaders = range && /^bytes=\d*-\d*$/.test(range) ? { Range: range } : undefined;
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (!upstreamHeaders && ifNoneMatch && ifNoneMatch.split(",").map((part) => part.trim()).includes(etag)) {
    return new Response(null, { status: 304, headers: baseHeaders });
  }
  const token = telegramToken(env);
  const hadCachedPath = filePathCache.has(item.telegram_file_id);
  let filePath = await resolveTelegramFilePath(env, item.telegram_file_id);
  let upstream = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`, {
    headers: upstreamHeaders,
    redirect: "manual"
  }).catch(() => null);
  if (hadCachedPath && (!upstream || (!upstream.ok && upstream.status !== 206))) {
    filePathCache.delete(item.telegram_file_id);
    filePath = await resolveTelegramFilePath(env, item.telegram_file_id, true);
    upstream = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`, {
      headers: upstreamHeaders,
      redirect: "manual"
    }).catch(() => null);
  }
  const validStatus = upstream?.status === 200 || (Boolean(upstreamHeaders) && upstream?.status === 206);
  if (!validStatus || !upstream.body) throw new HttpError(502, "下载失败，请稍后重试");
  const headers = new Headers(baseHeaders);
  headers.set("Accept-Ranges", "bytes");
  if (!upstream.headers.has("Content-Encoding")) {
    const contentLength = upstream.headers.get("Content-Length");
    if (contentLength) headers.set("Content-Length", contentLength);
    else if (upstream.status === 200 && Number.isSafeInteger(item.size) && item.size >= 0) {
      headers.set("Content-Length", String(item.size));
    }
  }
  if (upstream.status === 206) {
    const contentRange = upstream.headers.get("Content-Range");
    if (contentRange) headers.set("Content-Range", contentRange);
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}

async function content(request, db, env, column, id, preview, inboxCode = null, allowMediaInline = false) {
  const expiry = column === "share_code" ? `AND ${activeShare}` : "";
  const scope = inboxCode ? `AND ${hasSharedAncestor("item.parent_id", "?2")}` : "";
  const item = await db.prepare(
    `SELECT id, name, mime, size, telegram_file_id FROM entries AS item
     WHERE ${column} = ?1 AND kind = 'file' AND deleted_at IS NULL ${expiry} ${scope}`
  ).bind(...(inboxCode ? [id, inboxCode] : [id])).first();
  if (!item) throw new HttpError(404, "文件不存在或链接已失效");
  const type = (preview || allowMediaInline) ? previewType(item) : undefined;
  const inlineType = (preview && imageTypes.has(type)) || (allowMediaInline && inlineMediaPrefix.test(type ?? "")) ? type : null;
  return streamTelegramItem(request, env, item, { inlineType });
}

async function directImage(request, db, env, code) {
  let item;
  if (code.length === 18) {
    const linked = await activeFolderEntry(db, code);
    if (linked.kind !== "file") throw new HttpError(404, "图片不存在或外链已失效");
    item = await db.prepare(
      "SELECT id, name, mime, size, telegram_file_id FROM entries WHERE id = ? AND kind = 'file' AND deleted_at IS NULL"
    ).bind(linked.id).first();
  } else {
    item = await db.prepare(`SELECT id, name, mime, size, telegram_file_id FROM entries AS item
      WHERE (image_code = ?1 OR share_code = ?1)
        AND kind = 'file' AND deleted_at IS NULL
        AND (
          (share_code = ?1 AND ${activeShare})
          OR (item.parent_id IS NOT NULL AND (${hasImageHostAncestor("item.parent_id")} OR ${hasSharedAncestor("item.parent_id")}))
        )
      LIMIT 1`).bind(code).first();
  }
  if (!item) throw new HttpError(404, "图片不存在或外链已失效");
  const type = imageTypes.has(item.mime) ? item.mime : previewType(item);
  if (!imageTypes.has(type)) throw new HttpError(404, "图片不存在或外链已失效");
  return streamTelegramItem(request, env, item, { inlineType: type, publicCache: true });
}

async function moveEntry(db, id, parent) {
  if (parent !== null && (typeof parent !== "string" || !/^[a-f0-9-]{36}$/.test(parent))) {
    throw new HttpError(400, "目标目录无效");
  }
  const moved = await db.prepare(`WITH RECURSIVE ancestors(id, parent_id) AS (
    SELECT id, parent_id FROM entries WHERE id = ?1 AND kind = 'folder' AND deleted_at IS NULL
    UNION
    SELECT entries.id, entries.parent_id FROM entries JOIN ancestors ON entries.id = ancestors.parent_id
    WHERE entries.deleted_at IS NULL
  )
  UPDATE entries SET parent_id = ?1
  WHERE id = ?2 AND deleted_at IS NULL AND (
    ?1 IS NULL OR (
      EXISTS (SELECT 1 FROM ancestors WHERE id = ?1)
      AND NOT EXISTS (SELECT 1 FROM ancestors WHERE id = ?2)
    )
  )
  RETURNING id`).bind(parent, id).first();
  if (!moved) throw new HttpError(409, "无法移动：项目或目标目录已不存在，或者目标目录位于该项目内");
  return json({ ok: true });
}

async function updateEntry(db, id, body) {
  if (body?.parent !== undefined) return moveEntry(db, id, body.parent);
  if (body?.share !== undefined) {
    if (typeof body.share !== "boolean") throw new HttpError(400, "无效的分享设置");
    if (body.image_host !== undefined && typeof body.image_host !== "boolean") {
      throw new HttpError(400, "无效的图床设置");
    }
    const duration = body.duration;
    if (duration != null && !shareDurations.has(duration)) throw new HttpError(400, "无效的链接有效期");
    const expires = duration ? new Date(Date.now() + duration * 1000).toISOString() : null;
    const item = await db.prepare(`UPDATE entries
      SET share_code = CASE WHEN ?1 THEN coalesce(share_code, ?2) ELSE NULL END,
          share_expires_at = CASE WHEN NOT ?1 THEN NULL WHEN ?3 THEN ?4 ELSE share_expires_at END,
          image_host = CASE WHEN ?6 AND kind = 'folder' THEN ?7 ELSE image_host END
      WHERE id = ?5 AND deleted_at IS NULL RETURNING share_code, share_expires_at, image_host`)
      .bind(
        Number(body.share),
        newShareCode(),
        Number(duration !== undefined),
        expires,
        id,
        Number(body.image_host !== undefined),
        Number(Boolean(body.image_host))
      ).first();
    if (!item) throw new HttpError(404, "项目不存在");
    return json({ ...item, image_host: Boolean(item.image_host) });
  }
  if (body?.image_host !== undefined) {
    if (typeof body.image_host !== "boolean") throw new HttpError(400, "无效的图床设置");
    const folder = await db.prepare(
      "UPDATE entries SET image_host = ?1 WHERE id = ?2 AND kind = 'folder' AND deleted_at IS NULL RETURNING image_host"
    ).bind(Number(body.image_host), id).first();
    if (!folder) throw new HttpError(404, "目录不存在");
    return json({ image_host: Boolean(folder.image_host) });
  }
  if (body?.name !== undefined) {
    const { meta } = await db.prepare("UPDATE entries SET name = ? WHERE id = ? AND deleted_at IS NULL")
      .bind(validName(body.name), id).run();
    if (!meta.changes) throw new HttpError(404, "项目不存在");
    return json({ ok: true });
  }
  if (!Array.isArray(body?.tags) || body.tags.length > 8 ||
      body.tags.some((tag) => typeof tag !== "string" || !tag.trim() || tag.trim().length > 24)) {
    throw new HttpError(400, "最多设置 8 个标签，每个标签不超过 24 字符");
  }
  const tags = [...new Set(body.tags.map((tag) => tag.trim()))];
  const { meta } = await db.prepare("UPDATE entries SET tags = ? WHERE id = ? AND deleted_at IS NULL")
    .bind(JSON.stringify(tags), id).run();
  if (!meta.changes) throw new HttpError(404, "项目不存在");
  return json({ ok: true });
}

async function removeEntry(db, id, env, legacyMode) {
  const tree = `WITH RECURSIVE descendants(id) AS (
    SELECT id FROM entries WHERE id = ? AND deleted_at IS NULL
    UNION ALL
    SELECT entries.id FROM entries JOIN descendants ON entries.parent_id = descendants.id
    WHERE entries.deleted_at IS NULL
  )`;
  const legacy = `SELECT 1 FROM entries JOIN descendants USING (id)
    WHERE kind = 'file' AND telegram_chat_id IS NULL AND telegram_message_id IS NOT NULL`;
  const { results } = await db.prepare(`${tree}
    UPDATE entries SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), share_code = NULL, share_expires_at = NULL
    WHERE id IN (SELECT id FROM descendants)
      AND (? OR NOT EXISTS (${legacy}))
    RETURNING kind, telegram_chat_id, telegram_message_id, created_at`)
    .bind(id, Number(legacyMode === "current" || legacyMode === "skip")).all();
  if (!results.length) {
    if (await db.prepare(`${tree} ${legacy} LIMIT 1`).bind(id).first()) {
      return json({ code: "LEGACY_DESTINATION", error: "部分旧文件未记录原始存储位置" }, 409);
    }
    throw new HttpError(404, "项目不存在");
  }

  const files = results.filter((entry) => entry.kind === "file");
  const cutoff = Date.now() - 48 * 60 * 60 * 1000;
  const groups = new Map();
  for (const file of files) {
    if (Date.parse(file.created_at) <= cutoff) continue;
    const chatId = file.telegram_chat_id ?? (legacyMode === "current" ? env.TELEGRAM_STORAGE_CHAT_ID : null);
    const messageId = Number(file.telegram_message_id);
    if (!/^-?\d+$/.test(chatId ?? "") || !Number.isSafeInteger(messageId) || messageId < 1) continue;
    if (!groups.has(chatId)) groups.set(chatId, new Set());
    groups.get(chatId).add(messageId);
  }
  let confirmed = 0;
  let requestsLeft = 40;
  for (const [chatId, group] of groups) {
    const messages = [...group];
    for (let start = 0; start < messages.length && requestsLeft > 0; start += 100) {
      const batch = messages.slice(start, start + 100);
      requestsLeft -= 1;
      try {
        const single = batch.length === 1;
        const parameters = single ? { message_id: String(batch[0]) } : { message_ids: JSON.stringify(batch) };
        const success = await telegram(env, single ? "deleteMessage" : "deleteMessages",
          new URLSearchParams({ chat_id: chatId, ...parameters }));
        if (success === true) confirmed += batch.length;
      } catch {
        // Keep the drive deletion and report original messages that could not be confirmed.
      }
    }
  }
  return json({ removed: results.length, originalConfirmed: confirmed, originalUnconfirmed: files.length - confirmed });
}

async function publicFolder(request, db, env, url, code, folder) {
  const { id, root_id: rootId = id } = folder;
  const imageHost = Boolean(folder.image_host || folder.in_image_host);
  if (request.method === "POST") {
    if (url.searchParams.get("action") === "mkdir") {
      if (imageHost) throw new HttpError(403, "公开图床目录不支持访客新建文件夹");
      const body = await bodyJson(request);
      return createEntry(db, { parent: id, kind: "folder", name: validName(body?.name), inboxCode: code });
    }
    return upload(request, db, env, {
      name: url.searchParams.get("name"),
      parent: id,
      inboxCode: code,
      requireImage: imageHost,
      origin: url.origin
    });
  }

  const offset = Math.max(0, Math.min(1000000, Number.parseInt(url.searchParams.get("offset"), 10) || 0));
  const query = (url.searchParams.get("q") ?? "").trim().slice(0, 120);
  const order = entrySort.get(url.searchParams.get("sort")) ?? entrySort.get("created-desc");
  const filter = entryTypeFilter(url.searchParams.get("type"), 5);
  const entriesQuery = db.prepare(`SELECT id, kind, name, mime, size, image_host, image_code, created_at FROM entries
    WHERE parent_id = ?1 AND deleted_at IS NULL AND ${hasSharedAncestor("?1", "?2")}
    AND (?4 = '' OR instr(lower(name), lower(?4)) > 0)
    AND ${filter.sql}
    ORDER BY kind DESC, ${order}, id LIMIT 51 OFFSET ?3`).bind(id, code, offset, query, ...filter.values);
  if (url.searchParams.get("tree") === "0") {
    const { results } = await entriesQuery.all();
    const withFolderCodes = await addFolderEntryCodes(db, results.slice(0, 50), code);
    const entries = await ensureImageCodes(db, withFolderCodes, imageHost);
    return json({ id, name: folder.name, parent: folder.parent_id ?? null, root: id === rootId,
      imageHost, entries: entries.map((entry) => ({ ...entry, image_host: Boolean(entry.image_host) })),
      hasMore: results.length > 50 });
  }
  const tree = `WITH RECURSIVE tree(id, parent_id, name, image_host) AS (
    SELECT id, NULL, name, image_host FROM entries WHERE id = ?1 AND share_code = ?2 AND deleted_at IS NULL AND ${activeShare}
    UNION
    SELECT e.id, e.parent_id, e.name, e.image_host FROM entries e JOIN tree ON e.parent_id = tree.id
    WHERE e.kind = 'folder' AND e.deleted_at IS NULL AND e.id <> ?1
  )`;
  const createFolderLinks = db.prepare(`${tree}
    INSERT INTO folder_file_links (folder_code, file_id)
    SELECT ?2, tree.id FROM tree
    WHERE tree.id <> ?1 AND NOT EXISTS (
      SELECT 1 FROM folder_file_links WHERE folder_code = ?2 AND file_id = tree.id
    )`).bind(rootId, code);
  const treeQuery = db.prepare(`${tree}
    SELECT tree.id, tree.parent_id, tree.name, tree.image_host, coalesce(link.code, ?2) AS folder_code
    FROM tree LEFT JOIN folder_file_links link ON link.folder_code = ?2 AND link.file_id = tree.id
    ORDER BY tree.name COLLATE NOCASE, tree.id`).bind(rootId, code);
  const [[, { results }, { results: folders }], { title: siteTitle, maxUploadMiB }] = await Promise.all([
    db.batch([createFolderLinks, entriesQuery, treeQuery]),
    getConfig(env)
  ]);
  const withFolderCodes = await addFolderEntryCodes(db, results.slice(0, 50), code);
  const entries = await ensureImageCodes(db, withFolderCodes, imageHost);
  return json({
    id,
    name: folder.name,
    parent: folder.parent_id ?? null,
    root: id === rootId,
    imageHost,
    entries: entries.map((entry) => ({ ...entry, image_host: Boolean(entry.image_host) })),
    folders: folders.map((item) => ({ ...item, image_host: Boolean(item.image_host) })),
    rootId,
    hasMore: results.length > 50,
    maxUploadMiB,
    siteTitle
  });
}

async function publicShares(db, url) {
  const offset = Math.max(0, Math.min(1000000, Number.parseInt(url.searchParams.get("offset"), 10) || 0));
  const { results } = await db.prepare(`SELECT name, kind, mime, share_code, image_host FROM entries AS item
    WHERE deleted_at IS NULL AND share_code IS NOT NULL AND ${activeShare}
    AND NOT ${hasSharedAncestor("item.parent_id")}
    ORDER BY kind DESC, name COLLATE NOCASE, id LIMIT 51 OFFSET ?`).bind(offset).all();
  return json({
    entries: results.slice(0, 50).map((entry) => ({ ...entry, image_host: Boolean(entry.image_host) })),
    hasMore: results.length > 50
  });
}

async function activeShortShare(db, code) {
  const item = await db.prepare(`SELECT item.id, item.kind, item.name, item.mime, item.image_host,
      CASE WHEN item.kind = 'folder' THEN ${hasImageHostAncestor("item.id")} ELSE 0 END AS in_image_host
    FROM entries AS item
    WHERE item.share_code = ? AND item.deleted_at IS NULL AND ${activeShare}`).bind(code).first();
  if (!item) throw new HttpError(404, "分享链接已失效");
  return item;
}

async function activeFolderEntry(db, code) {
  const item = await db.prepare(`SELECT link.folder_code, root.id AS root_id,
      item.id, item.parent_id, item.kind, item.name, item.mime, item.image_host,
      CASE WHEN item.kind = 'folder' THEN ${hasImageHostAncestor("item.id")} ELSE 0 END AS in_image_host
    FROM folder_file_links link JOIN entries item ON item.id = link.file_id
    JOIN entries root ON root.share_code = link.folder_code
    WHERE link.code = ?1 AND item.deleted_at IS NULL
    AND ${hasSharedAncestor("CASE WHEN item.kind = 'folder' THEN item.id ELSE item.parent_id END", "link.folder_code")}`).bind(code).first();
  if (!item) throw new HttpError(404, "分享链接已失效");
  return item;
}

function externalUploadKey(env) {
  const key = env.EXTERNAL_UPLOAD_KEY;
  return typeof key === "string" && /^[\x21-\x7e]{32,256}$/.test(key) && key !== env.ADMIN_TOKEN ? key : null;
}

async function resolveUploadPath(db, path) {
  if (path === "/") return null;
  if (!path || !path.startsWith("/") || path.length > 4096) throw new HttpError(400, "请提供绝对目录路径");
  const segments = path.slice(1).split("/");
  if (segments.length > 32) throw new HttpError(400, "目标路径最多支持 32 层目录");
  const names = segments.map(validName);
  let parent = null;
  for (const name of names) {
    const { results } = await db.prepare(`SELECT id FROM entries
      WHERE parent_id IS ? AND name = ? AND kind = 'folder' AND deleted_at IS NULL LIMIT 2`)
      .bind(parent, name).all();
    if (!results.length) throw new HttpError(404, "目标目录不存在");
    if (results.length > 1) throw new HttpError(409, "目标路径有同名目录，无法确定上传位置");
    parent = results[0].id;
  }
  return parent;
}

async function externalUpload(request, env, url) {
  const key = externalUploadKey(env);
  const provided = bearerToken(request);
  if (!key || !provided || !await sameSecret(provided, key)) throw new HttpError(401, "上传接口密钥无效");
  const config = await getConfig(env);
  if (!config.externalUploadEnabled) throw new HttpError(403, "对外上传接口未开启");
  const name = validName(url.searchParams.get("name"));
  const db = await database(env);
  const parent = await resolveUploadPath(db, url.searchParams.get("path"));
  return upload(request, db, env, { name, parent, maxUploadMiB: config.maxUploadMiB, origin: url.origin });
}

async function resolveExternalImageFolder(db, rawPath) {
  if (rawPath) {
    const parent = await resolveUploadPath(db, rawPath);
    if (!parent) throw new HttpError(400, "请通过 path 指定已开启图床权限的目录");
    return parent;
  }
  const { results } = await db.prepare(
    "SELECT id FROM entries WHERE kind = 'folder' AND image_host = 1 AND deleted_at IS NULL LIMIT 2"
  ).all();
  if (!results.length) throw new HttpError(404, "未找到已开启图床权限的目录，请先在网盘开启图床或指定 path 参数");
  if (results.length > 1) throw new HttpError(409, "存在多个图床目录，请通过 path 参数指定目标目录");
  return results[0].id;
}

async function uploadImageBody(request, db, env, url, { parent, inboxCode = null, maxUploadMiB, cors = false }) {
  maxUploadMiB ??= (await getConfig(env)).maxUploadMiB;
  const contentType = request.headers.get("Content-Type") ?? "";
  let response;
  if (contentType.toLowerCase().startsWith("multipart/form-data")) {
    const limit = maxUploadMiB * MiB;
    if (Number(request.headers.get("Content-Length")) > limit + 65536) {
      throw new HttpError(413, `文件不能超过 ${maxUploadMiB} MiB`);
    }
    if (!/^-?\d+$/.test(env.TELEGRAM_STORAGE_CHAT_ID ?? "")) {
      throw new HttpError(503, "文件服务暂不可用，请联系管理员");
    }
    const target = await inspectTargetFolder(db, parent);
    if (!target.exists) throw new HttpError(404, "目录已不存在");
    if (!target.inImageHost) throw new HttpError(403, "目标目录未开启图床权限");
    let formData;
    try {
      formData = await request.formData();
    } catch {
      throw new HttpError(400, "无法解析表单文件数据");
    }
    const part = formData.get("file") ?? formData.get("image") ?? [...formData.values()].find((item) => item instanceof Blob);
    if (!(part instanceof Blob) || !part.size) throw new HttpError(400, "请选择非空图片文件");
    if (part.size > limit) throw new HttpError(413, `文件不能超过 ${maxUploadMiB} MiB`);
    const bytes = new Uint8Array(await part.arrayBuffer());
    const explicitName = url.searchParams.get("name") || (typeof part.name === "string" && part.name !== "blob" ? part.name : "");
    response = await saveTelegramFile(db, env, {
      chunks: [bytes],
      size: bytes.byteLength,
      contentType: part.type,
      name: explicitName,
      parent,
      inboxCode,
      inImageHost: true,
      requireImage: true,
      origin: url.origin
    });
  } else {
    response = await upload(request, db, env, {
      name: url.searchParams.get("name") || "",
      parent,
      inboxCode,
      maxUploadMiB,
      requireImage: true,
      allowAutoName: true,
      origin: url.origin
    });
  }
  if (!cors) return response;
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(imageApiCorsHeaders)) headers.set(k, v);
  return new Response(response.body, { status: response.status, headers });
}

async function requirePrivateImageAuth(request, env, config) {
  const provided = bearerToken(request);
  if (!provided) throw new HttpError(401, "私有图床接口需要携带 Bearer 密钥");
  const adminOk = env.ADMIN_TOKEN && env.ADMIN_TOKEN.length >= 8 && await sameSecret(provided, env.ADMIN_TOKEN);
  if (adminOk) return;
  const extKey = config.externalUploadEnabled ? externalUploadKey(env) : null;
  const extOk = extKey && await sameSecret(provided, extKey);
  if (extOk) return;
  throw new HttpError(401, "图床密钥无效");
}

async function imageHostApiUpload(request, env, url, target) {
  const config = await getConfig(env);
  const db = await database(env);
  if (target.length === 36) {
    await requirePrivateImageAuth(request, env, config);
    return uploadImageBody(request, db, env, url, {
      parent: target,
      maxUploadMiB: config.maxUploadMiB,
      cors: true
    });
  }
  const folder = target.length === 18 ? await activeFolderEntry(db, target) : await activeShortShare(db, target);
  if (folder.kind !== "folder") throw new HttpError(404, "图床接口地址已失效");
  if (!folder.image_host && !folder.in_image_host) {
    throw new HttpError(403, "该公开目录未开启图床权限");
  }
  return uploadImageBody(request, db, env, url, {
    parent: folder.id,
    inboxCode: folder.folder_code ?? target,
    maxUploadMiB: config.maxUploadMiB,
    cors: true
  });
}

async function externalImageUpload(request, env, url) {
  const key = externalUploadKey(env);
  const provided = bearerToken(request);
  if (!key || !provided || !await sameSecret(provided, key)) throw new HttpError(401, "上传接口密钥无效");
  const config = await getConfig(env);
  if (!config.externalUploadEnabled) throw new HttpError(403, "对外上传接口未开启");
  const db = await database(env);
  const parent = await resolveExternalImageFolder(db, url.searchParams.get("path"));
  return uploadImageBody(request, db, env, url, { parent, maxUploadMiB: config.maxUploadMiB });
}

async function handle(request, env) {
  const url = new URL(request.url);
  const { pathname } = url;
  const { method } = request;
  if (pathname === "/api/config" && method === "GET") return json(await getConfig(env));
  if (pathname === "/api/public-shares" && method === "GET") return publicShares(await database(env), url);
  if (pathname === "/api/health" && method === "GET") return json({ status: "ok" });
  if (pathname === "/api/external/upload" && method === "POST") return externalUpload(request, env, url);
  if (pathname === "/api/external/image" && method === "POST") return externalImageUpload(request, env, url);
  const imageApi = pathname.match(imageApiPath);
  if (imageApi) {
    if (method === "OPTIONS") return new Response(null, { status: 204, headers: imageApiCorsHeaders });
    if (method === "POST") return imageHostApiUpload(request, env, url, imageApi[1]);
  }
  const directImg = pathname.match(directImagePath);
  if (directImg && (method === "GET" || method === "HEAD")) {
    return directImage(request, await database(env), env, directImg[1]);
  }
  const shortShare = pathname.match(shortSharePath);
  if (shortShare && method === "GET") {
    if (url.searchParams.has("file") || url.searchParams.has("folder")) {
      throw new HttpError(404, "分享链接已失效，请索取新的短链接");
    }
    const code = shortShare[1];
    const db = await database(env);
    if (code.length === 18) {
      const item = await activeFolderEntry(db, code);
      if (item.kind === "folder") return sharePage(env, url, "/inbox");
      if (previewType(item)) return sharePage(env, url, "/html-preview");
      return content(request, db, env, "id", item.id, false, item.folder_code);
    }
    const item = await activeShortShare(db, code);
    if (item.kind === "folder") return sharePage(env, url, "/inbox");
    const type = previewType(item);
    if (type && !imageTypes.has(type)) return sharePage(env, url, "/html-preview");
    return content(request, db, env, "share_code", code, true);
  }
  const sharedFile = pathname.match(shareDownloadPath);
  if (sharedFile && method === "GET") {
    const code = sharedFile[1];
    const mediaInline = url.searchParams.get("preview") === "1";
    const db = await database(env);
    if (code.length === 18) {
      const item = await activeFolderEntry(db, code);
      if (item.kind !== "file") throw new HttpError(404, "文件不存在或链接已失效");
      return content(request, db, env, "id", item.id, false, item.folder_code, mediaInline);
    }
    return content(request, db, env, "share_code", code, false, null, mediaInline);
  }
  const inbox = pathname.match(inboxPath);
  if (inbox && (method === "GET" || method === "POST")) {
    if (url.searchParams.has("folder")) throw new HttpError(404, "分享链接已失效，请索取新的短链接");
    const code = inbox[1];
    const db = await database(env);
    const item = code.length === 18 ? await activeFolderEntry(db, code) : await activeShortShare(db, code);
    if (item.kind !== "folder") throw new HttpError(404, "分享链接已失效");
    return publicFolder(request, db, env, url, item.folder_code ?? code, item);
  }
  if (pathname.startsWith("/f/") || pathname.startsWith("/api/inbox/")) {
    throw new HttpError(404, "分享链接已失效，请索取新的短链接");
  }
  if (!pathname.startsWith("/api/")) throw new HttpError(404, "地址不存在");
  await requireAdmin(request, env);
  if (pathname === "/api/session" && method === "GET") return json({ ok: true });
  if (pathname === "/api/config" && method === "PUT") {
    const input = await bodyJson(request);
    const settings = validateConfig(input);
    if (input.externalUploadEnabled === undefined) {
      settings.externalUploadEnabled = (await getConfig(env, true)).externalUploadEnabled;
    }
    if (input.externalUploadEnabled === true && !externalUploadKey(env)) {
      throw new HttpError(400, "请先在 Cloudflare 配置独立的 EXTERNAL_UPLOAD_KEY");
    }
    try {
      await env.CONFIG.put(configKey, JSON.stringify(settings));
      cachedConfig = settings;
      cachedConfigUntil = Date.now() + configCacheMs;
    } catch (error) {
      if (/429|rate.limit/i.test(error?.message ?? "")) throw new HttpError(429, "配置保存过于频繁，请稍后重试");
      throw error;
    }
    return json(settings);
  }
  const db = await database(env);
  if (pathname === "/api/links" && method === "GET") {
    const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset"), 10) || 0);
    const { results } = await db.prepare(`SELECT id, parent_id, name, kind, mime, share_code, share_expires_at, image_host
      FROM entries WHERE share_code IS NOT NULL AND deleted_at IS NULL
      ORDER BY name COLLATE NOCASE, id LIMIT 51 OFFSET ?`).bind(offset).all();
    return json({
      links: results.slice(0, 50).map((item) => ({ ...item, image_host: Boolean(item.image_host) })),
      hasMore: results.length > 50
    });
  }
  if (pathname === "/api/entries" && method === "GET") return list(db, url);
  if (pathname === "/api/folders" && method === "GET") {
    const { results } = await db.prepare(`SELECT id, parent_id, kind, name,
      share_code, share_expires_at, image_host FROM entries
      WHERE kind = 'folder' AND deleted_at IS NULL ORDER BY name COLLATE NOCASE, id`).all();
    const withCodes = await addFolderEntryCodes(db, results);
    return json({ folders: withCodes.map(({ kind: _kind, ...item }) => ({ ...item, image_host: Boolean(item.image_host) })) });
  }
  if (pathname === "/api/folders" && method === "POST") {
    const body = await bodyJson(request);
    const parent = body?.parent ?? null;
    if (parent !== null && typeof parent !== "string") throw new HttpError(400, "目录标识无效");
    return createEntry(db, { parent, kind: "folder", name: validName(body?.name), imageHost: Boolean(body?.image_host) });
  }
  if (pathname === "/api/upload" && method === "POST") {
    return upload(request, db, env, {
      name: url.searchParams.get("name"),
      parent: url.searchParams.get("parent") || null,
      origin: url.origin
    });
  }
  const entry = pathname.match(/^\/api\/entries\/([a-f0-9-]{36})(\/(?:preview|download))?$/);
  if (entry) {
    if (entry[2] && method === "GET") {
      const isPreview = entry[2] === "/preview";
      return content(request, db, env, "id", entry[1], isPreview, null, isPreview || url.searchParams.get("preview") === "1");
    }
    if (!entry[2] && method === "PATCH") return updateEntry(db, entry[1], await bodyJson(request));
    if (!entry[2] && method === "DELETE") return removeEntry(db, entry[1], env, url.searchParams.get("legacy"));
  }
  throw new HttpError(404, "接口不存在");
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (error) {
      if (!(error instanceof HttpError) && schemaReady && !request.bodyUsed && /no such table/i.test(error?.message ?? "")) {
        schemaReady = false;
        try {
          return await handle(request, env);
        } catch (retryError) {
          error = retryError;
        }
      }
      const corsHeaders = new URL(request.url).pathname.startsWith("/api/image/") ? imageApiCorsHeaders : undefined;
      if (error instanceof HttpError) return json({ error: error.message }, error.status, corsHeaders);
      console.error(JSON.stringify({
        message: "unhandled_worker_error",
        method: request.method,
        path: new URL(request.url).pathname,
        error: error instanceof Error ? error.message : String(error)
      }));
      return json({ error: "服务暂不可用，请稍后重试" }, 500, corsHeaders);
    }
  }
};
