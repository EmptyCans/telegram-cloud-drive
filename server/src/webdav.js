import { previewType } from "../../web/public/js/media/media-types.js";

const DAV_PREFIX = "/dav";
const DAV_READ_METHODS = new Set(["OPTIONS", "PROPFIND", "GET", "HEAD"]);
const DAV_ALLOW_ALL = "OPTIONS, PROPFIND, GET, HEAD, PUT, MKCOL, DELETE, MOVE, COPY, LOCK, UNLOCK";
const DAV_ALLOW_COLLECTION = "OPTIONS, PROPFIND, MKCOL, DELETE, MOVE, COPY, LOCK, UNLOCK";
const DAV_MAX_COPY_ENTRIES = 500;

function escapeXml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function encodeDavSegment(segment) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

function encodeDavHref(segments, isCollection) {
  if (!segments.length) return `${DAV_PREFIX}/`;
  return `${DAV_PREFIX}/${segments.map(encodeDavSegment).join("/")}${isCollection ? "/" : ""}`;
}

function parseDavSegments(pathname, validName, HttpError) {
  const rest = pathname === DAV_PREFIX ? "" : pathname.slice(DAV_PREFIX.length);
  const parts = rest.split("/").filter((part) => part.length > 0);
  const segments = [];
  for (const part of parts) {
    let decoded;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      throw new HttpError(400, "Invalid URL encoding");
    }
    if (decoded === "." || decoded === ".." || /[\u0000-\u001f\u007f/\\]/.test(decoded)) {
      throw new HttpError(400, "Invalid WebDAV path");
    }
    segments.push(validName(decoded));
  }
  return segments;
}

function unauthorizedDavResponse() {
  return new Response("Unauthorized", {
    status: 401,
    headers: {
      "WWW-Authenticate": 'Basic realm="Telegram Cloud Drive WebDAV", charset="UTF-8"',
      "Cache-Control": "no-store"
    }
  });
}

function parseAuthSecret(request) {
  const header = request.headers.get("Authorization") ?? "";
  const basic = header.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i);
  if (basic) {
    let raw;
    try {
      const binary = atob(basic[1]);
      const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
      raw = new TextDecoder().decode(bytes);
    } catch {
      return null;
    }
    const colon = raw.indexOf(":");
    if (colon < 0) return null;
    return raw.slice(colon + 1);
  }
  const bearer = header.match(/^Bearer\s+(.+)$/i);
  return bearer ? bearer[1] : null;
}

function formatHttpDate(iso) {
  const ms = Date.parse(iso ?? "");
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toUTCString();
}

function formatIsoDate(iso) {
  const ms = Date.parse(iso ?? "");
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();
}

function davEtag(entry, deps = null) {
  const encoded = encodeDavSegment((entry.name ?? "file").toWellFormed());
  const preview = entry.kind === "file" && deps ? previewType(entry) : null;
  const isInline = Boolean(preview && (deps.imageTypes.has(preview) || deps.inlineMediaPrefix.test(preview)));
  const versionTag = entry.sync_seq !== undefined && entry.sync_seq !== null ? String(entry.sync_seq) : String(entry.size ?? 0);
  return `"${entry.id}-${versionTag}-${isInline ? "i" : "a"}-${encoded}"`;
}

function davContentType(entry, imageTypes, inlineMediaPrefix) {
  const preview = previewType(entry);
  if (preview && (imageTypes.has(preview) || inlineMediaPrefix.test(preview) || preview.startsWith("text/") || preview === "application/pdf")) {
    return preview;
  }
  return entry.mime || "application/octet-stream";
}

async function readBoundedText(request, maxBytes, HttpError, overflowMsg = "请求体过大") {
  if (Number(request.headers.get("Content-Length")) > maxBytes) {
    throw new HttpError(413, overflowMsg);
  }
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, overflowMsg);
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return text;
}

async function assertEmptyRequestBody(request, HttpError, nonEmptyMsg) {
  if (Number(request.headers.get("Content-Length")) > 0) {
    throw new HttpError(415, nonEmptyMsg);
  }
  const reader = request.body?.getReader();
  if (!reader) return;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    if (value && value.byteLength > 0) {
      await reader.cancel().catch(() => {});
      throw new HttpError(415, nonEmptyMsg);
    }
  }
}

function parsePropfindBody(xmlText) {
  const text = (xmlText ?? "").trim();
  if (!text || /<\s*(?:[A-Za-z0-9_-]+:)?allprop\b/i.test(text)) {
    return { mode: "allprop", names: null };
  }
  if (/<\s*(?:[A-Za-z0-9_-]+:)?propname\b/i.test(text)) {
    return { mode: "propname", names: null };
  }
  const propBlock = text.match(/<\s*(?:[A-Za-z0-9_-]+:)?prop\b[^>]*>([\s\S]*?)<\/\s*(?:[A-Za-z0-9_-]+:)?prop\s*>/i);
  if (!propBlock) return { mode: "allprop", names: null };
  const names = [];
  const tagRegex = /<\s*(?:[A-Za-z0-9_-]+:)?([A-Za-z0-9_-]+)\b[^>]*>/g;
  let match;
  while ((match = tagRegex.exec(propBlock[1])) !== null) {
    const local = match[1];
    if (local && !names.includes(local)) names.push(local);
  }
  return names.length ? { mode: "prop", names } : { mode: "allprop", names: null };
}

function buildPropXml(entry, isCollection, propSpec, deps) {
  const createdAt = entry?.created_at ?? null;
  const props = {
    resourcetype: isCollection ? "<D:collection/>" : "",
    displayname: escapeXml(entry?.name || "dav"),
    getlastmodified: escapeXml(formatHttpDate(createdAt)),
    creationdate: escapeXml(formatIsoDate(createdAt)),
    getetag: entry ? escapeXml(davEtag(entry, deps)) : '"dav-root"',
    supportedlock: "<D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry>",
    ...(isCollection ? {} : {
      getcontentlength: String(entry?.size ?? 0),
      getcontenttype: escapeXml(davContentType(entry, deps.imageTypes, deps.inlineMediaPrefix))
    })
  };
  if (propSpec.mode === "propname") {
    const keys = Object.keys(props).map((k) => `<D:${k}/>`).join("");
    return `<D:propstat><D:prop>${keys}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>`;
  }
  if (propSpec.mode === "allprop") {
    const body = Object.entries(props).map(([k, v]) => (v ? `<D:${k}>${v}</D:${k}>` : `<D:${k}/>`)).join("");
    return `<D:propstat><D:prop>${body}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>`;
  }
  const found = [];
  const missing = [];
  for (const name of propSpec.names) {
    if (Object.hasOwn(props, name)) {
      const val = props[name];
      found.push(val ? `<D:${name}>${val}</D:${name}>` : `<D:${name}/>`);
    } else {
      missing.push(`<D:${name}/>`);
    }
  }
  let xml = "";
  if (found.length) xml += `<D:propstat><D:prop>${found.join("")}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>`;
  if (missing.length) xml += `<D:propstat><D:prop>${missing.join("")}</D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>`;
  return xml || `<D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat>`;
}

async function resolveDavTarget(db, jailRootId, segments) {
  let rootEntry = null;
  if (jailRootId) {
    rootEntry = await db.prepare(
      "SELECT id, parent_id, kind, name, sync_seq, created_at FROM entries WHERE id = ?1 AND kind = 'folder' AND deleted_at IS NULL LIMIT 1"
    ).bind(jailRootId).first();
    if (!rootEntry) return { exists: false, parentExists: false, blockedByFile: false, entry: null, parentId: null, isRoot: true, name: "" };
  }
  if (!segments.length) {
    return { exists: true, parentExists: true, blockedByFile: false, entry: rootEntry, parentId: jailRootId, isRoot: true, name: "" };
  }
  let currentParent = jailRootId;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const row = await db.prepare(
      `SELECT id, parent_id, kind, name, mime, size, telegram_file_id, telegram_message_id, telegram_chat_id,
              tags, image_host, image_code, referer_allowlist, storage_mode, storage_meta, sync_seq, created_at
       FROM entries
       WHERE parent_id IS ?1 AND name = ?2 AND deleted_at IS NULL
       ORDER BY created_at DESC, id DESC LIMIT 1`
    ).bind(currentParent, seg).first();
    if (i < segments.length - 1) {
      if (!row) return { exists: false, isRoot: false, parentExists: false, blockedByFile: false, entry: null, parentId: null, name: segments[segments.length - 1] };
      if (row.kind !== "folder") return { exists: false, isRoot: false, parentExists: false, blockedByFile: true, entry: null, parentId: null, name: segments[segments.length - 1] };
      currentParent = row.id;
    } else if (!row) {
      return { exists: false, isRoot: false, parentExists: true, blockedByFile: false, entry: null, parentId: currentParent, name: seg };
    } else {
      return { exists: true, isRoot: false, parentExists: true, blockedByFile: false, entry: row, parentId: currentParent, name: seg };
    }
  }
}

async function listUniqueChildren(db, folderId) {
  const { results } = await db.prepare(
    `SELECT id, parent_id, kind, name, mime, size, tags, image_host, image_code, sync_seq, created_at
     FROM entries
     WHERE parent_id IS ?1 AND deleted_at IS NULL
     ORDER BY created_at DESC, id DESC
     LIMIT 5000`
  ).bind(folderId).all();
  const seen = new Set();
  const unique = [];
  for (const row of results) {
    if (seen.has(row.name)) continue;
    seen.add(row.name);
    unique.push(row);
  }
  unique.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
    const cmp = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
  });
  return unique;
}

async function removeAllDuplicatesAt(db, env, parentId, name) {
  const { results } = await db.prepare(
    "SELECT id FROM entries WHERE parent_id IS ?1 AND name = ?2 AND deleted_at IS NULL ORDER BY created_at DESC, id DESC"
  ).bind(parentId, name).all();
  for (const row of results) {
    await env.removeEntry(db, row.id, env.workerEnv, "skip");
  }
}

async function checkMoveRefererCompatible(db, folderId, destParentId, deps, { rootOnly = false } = {}) {
  if (!destParentId) return;
  const parentChain = await deps.getFolderChain(db, destParentId);
  if (!parentChain.exists) throw new deps.HttpError(409, "目标目录已不存在");
  if (parentChain.effectiveAllowlist === null) return;
  const { results: subtree } = rootOnly
    ? await db.prepare(
        "SELECT referer_allowlist FROM entries WHERE id = ?1 AND kind = 'folder' AND deleted_at IS NULL AND referer_allowlist IS NOT NULL"
      ).bind(folderId).all()
    : await db.prepare(`WITH RECURSIVE sub(id, kind, referer_allowlist) AS (
        SELECT id, kind, referer_allowlist FROM entries WHERE id = ?1 AND deleted_at IS NULL
        UNION ALL
        SELECT e.id, e.kind, e.referer_allowlist FROM entries e JOIN sub ON e.parent_id = sub.id
        WHERE e.kind = 'folder' AND e.deleted_at IS NULL
      )
      SELECT referer_allowlist FROM sub WHERE kind = 'folder' AND referer_allowlist IS NOT NULL`).bind(folderId).all();
  for (const row of subtree) {
    const list = deps.parseAllowlistColumn(row.referer_allowlist);
    if (list !== null && !deps.isAllowlistSubset(list, parentChain.effectiveAllowlist)) {
      throw new deps.HttpError(409, "无法移动：该目录或子目录的 Referer 白名单超出了目标上级目录的允许范围");
    }
  }
}

async function collectCopyTree(db, sourceEntry, maxDepth) {
  const rootNode = { ...sourceEntry, _parentKey: null };
  if (sourceEntry.kind !== "folder" || maxDepth === "0") {
    return [rootNode];
  }
  const rowScanCap = DAV_MAX_COPY_ENTRIES * 2 + 64;
  const { results } = await db.prepare(`WITH RECURSIVE subtree(
      id, parent_id, kind, name, mime, size, telegram_file_id, telegram_message_id, telegram_chat_id,
      tags, image_host, image_code, referer_allowlist, storage_mode, storage_meta, created_at, depth
    ) AS (
      SELECT id, parent_id, kind, name, mime, size, telegram_file_id, telegram_message_id, telegram_chat_id,
             tags, image_host, image_code, referer_allowlist, storage_mode, storage_meta, created_at, 1
      FROM entries
      WHERE parent_id = ?1 AND deleted_at IS NULL
      UNION ALL
      SELECT e.id, e.parent_id, e.kind, e.name, e.mime, e.size, e.telegram_file_id, e.telegram_message_id, e.telegram_chat_id,
             e.tags, e.image_host, e.image_code, e.referer_allowlist, e.storage_mode, e.storage_meta, e.created_at, s.depth + 1
      FROM entries e
      JOIN subtree s ON e.parent_id = s.id
      WHERE s.kind = 'folder' AND e.deleted_at IS NULL AND s.depth < 64
    )
    SELECT id, parent_id, kind, name, mime, size, telegram_file_id, telegram_message_id, telegram_chat_id,
           tags, image_host, image_code, referer_allowlist, storage_mode, storage_meta, created_at
    FROM subtree
    ORDER BY depth ASC, created_at DESC, id DESC
    LIMIT ?2`).bind(sourceEntry.id, rowScanCap).all();

  const byParent = new Map();
  for (const child of results) {
    let bucket = byParent.get(child.parent_id);
    if (!bucket) {
      bucket = { seen: new Set(), items: [] };
      byParent.set(child.parent_id, bucket);
    }
    if (bucket.seen.has(child.name)) continue;
    bucket.seen.add(child.name);
    bucket.items.push(child);
  }

  const rows = [rootNode];
  const queue = [sourceEntry.id];
  for (let qi = 0; qi < queue.length; qi += 1) {
    const parentId = queue[qi];
    const bucket = byParent.get(parentId);
    if (!bucket) continue;
    for (const child of bucket.items) {
      if (rows.length >= DAV_MAX_COPY_ENTRIES) {
        throw new Error("COPY_LIMIT_EXCEEDED");
      }
      rows.push({ ...child, _parentKey: parentId });
      if (child.kind === "folder") {
        queue.push(child.id);
      }
    }
  }
  return rows;
}

export async function handleWebDav(request, workerEnv, ctx, url, deps) {
  const { method } = request;
  if (method === "OPTIONS") {
    return new Response(null, {
      status: 200,
      headers: {
        "Allow": DAV_ALLOW_ALL,
        "DAV": "1, 2",
        "MS-Author-Via": "DAV",
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store"
      }
    });
  }

  const secret = parseAuthSecret(request);
  if (!secret) return unauthorizedDavResponse();

  const db = await deps.database(workerEnv);
  let auth;
  if (workerEnv.ADMIN_TOKEN && workerEnv.ADMIN_TOKEN.length >= 8 && await deps.sameSecret(secret, workerEnv.ADMIN_TOKEN)) {
    auth = { isAdmin: true, tokenRow: null, access: "readwrite", jailRootId: null };
  } else {
    const hash = await deps.sha256Hex(secret);
    const tokenRow = await db.prepare(`SELECT t.*, f.name AS default_folder_name, f.deleted_at AS default_folder_deleted_at
      FROM api_tokens t
      LEFT JOIN entries f ON f.id = t.default_folder_id AND f.kind = 'folder'
      WHERE t.token_hash = ?1 LIMIT 1`).bind(hash).first();
    if (!tokenRow || tokenRow.status !== "active") return unauthorizedDavResponse();
    if (tokenRow.default_folder_id && (tokenRow.default_folder_deleted_at !== null || !tokenRow.default_folder_name)) {
      throw new deps.HttpError(404, "该凭证绑定的默认目录已不存在");
    }
    const access = tokenRow.webdav_access ?? "none";
    if (access === "none") throw new deps.HttpError(403, "该凭证未开启 WebDAV 访问权限");
    auth = { isAdmin: false, tokenRow, access, jailRootId: tokenRow.default_folder_id ?? null };
  }

  if (!DAV_READ_METHODS.has(method) && auth.access !== "readwrite") {
    throw new deps.HttpError(403, "该凭证仅限 WebDAV 只读访问");
  }
  if (auth.tokenRow && method !== "PUT") {
    await deps.touchTokenLastUsed?.(db, auth.tokenRow, ctx);
  }

  const segments = parseDavSegments(url.pathname, deps.validName, deps.HttpError);

  const target = await resolveDavTarget(db, auth.jailRootId, segments);
  const cleanupEnv = { removeEntry: deps.removeEntry, workerEnv };

  if (method === "PROPFIND") {
    const depthRaw = request.headers.get("Depth");
    const depth = depthRaw === null ? "1" : depthRaw.trim().toLowerCase();
    if (depth === "infinity") {
      return new Response('<?xml version="1.0" encoding="utf-8"?><D:error xmlns:D="DAV:"><D:propfind-finite-depth/></D:error>', {
        status: 403,
        headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "no-store" }
      });
    }
    if (depth !== "0" && depth !== "1") throw new deps.HttpError(400, "无效的 Depth 请求头");
    if (!target.exists) throw new deps.HttpError(404, "资源不存在");
    const propSpec = parsePropfindBody(await readBoundedText(request, 65536, deps.HttpError, "PROPFIND 请求体不能超过 64 KiB"));
    const isCollection = target.isRoot || target.entry?.kind === "folder";
    const responses = [
      `<D:response><D:href>${escapeXml(encodeDavHref(segments, isCollection))}</D:href>${buildPropXml(target.entry, isCollection, propSpec, deps)}</D:response>`
    ];
    if (depth === "1" && isCollection) {
      const folderId = target.isRoot ? auth.jailRootId : target.entry.id;
      const children = await listUniqueChildren(db, folderId);
      for (const child of children) {
        const childIsDir = child.kind === "folder";
        responses.push(
          `<D:response><D:href>${escapeXml(encodeDavHref([...segments, child.name], childIsDir))}</D:href>${buildPropXml(child, childIsDir, propSpec, deps)}</D:response>`
        );
      }
    }
    const xml = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${responses.join("")}</D:multistatus>`;
    return new Response(xml, {
      status: 207,
      headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "no-store" }
    });
  }

  if (method === "GET" || method === "HEAD") {
    if (!target.exists) throw new deps.HttpError(404, "文件不存在");
    if (target.isRoot || target.entry.kind === "folder") {
      return new Response("Method Not Allowed", { status: 405, headers: { "Allow": DAV_ALLOW_COLLECTION, "Cache-Control": "no-store" } });
    }
    const entry = target.entry;
    if ((entry.storage_mode ?? "direct") !== "direct") {
      throw new deps.HttpError(422, "该文件由本地客户端上传，请使用本地客户端的 WebDAV 访问");
    }
    const etag = davEtag(entry, deps);
    const lastModified = formatHttpDate(entry.created_at);
    if (!entry.telegram_file_id || !entry.size) {
      const ifNoneMatch = request.headers.get("If-None-Match");
      if (ifNoneMatch && ifNoneMatch.split(",").map((part) => part.trim()).includes(etag)) {
        return new Response(null, { status: 304, headers: { "ETag": etag, "Last-Modified": lastModified, "Cache-Control": "private, no-cache" } });
      }
      if (request.headers.get("Range")) {
        return new Response(null, { status: 416, headers: { "Content-Range": "bytes */0", "Cache-Control": "no-store" } });
      }
      return new Response(method === "HEAD" ? null : new Uint8Array(0), {
        status: 200,
        headers: {
          "Content-Type": davContentType(entry, deps.imageTypes, deps.inlineMediaPrefix),
          "Content-Length": "0",
          "Accept-Ranges": "bytes",
          "ETag": etag,
          "Last-Modified": lastModified,
          "Cache-Control": "private, no-cache"
        }
      });
    }
    const preview = previewType(entry);
    const inlineType = (preview && (deps.imageTypes.has(preview) || deps.inlineMediaPrefix.test(preview))) ? preview : null;
    const streamed = await deps.streamTelegramItem(request, workerEnv, entry, { inlineType });
    const headers = new Headers(streamed.headers);
    headers.set("Last-Modified", lastModified);
    if (!inlineType) headers.set("Content-Type", davContentType(entry, deps.imageTypes, deps.inlineMediaPrefix));
    return new Response(streamed.body, { status: streamed.status, headers });
  }

  if (method === "MKCOL") {
    await assertEmptyRequestBody(request, deps.HttpError, "MKCOL 不支持请求体");
    if (!segments.length) return new Response(null, { status: 405, headers: { "Allow": DAV_ALLOW_COLLECTION } });
    deps.assertAllowedEntryName(target.name);
    if (!target.parentExists || target.blockedByFile) throw new deps.HttpError(409, "上级目录不存在或路径包含文件");
    if (target.exists) return new Response(null, { status: 405, headers: { "Allow": DAV_ALLOW_COLLECTION } });
    await deps.createEntry(db, { parent: target.parentId, kind: "folder", name: target.name });
    return new Response(null, { status: 201, headers: { "Cache-Control": "no-store" } });
  }

  if (method === "PUT") {
    if (!segments.length) return new Response(null, { status: 405, headers: { "Allow": DAV_ALLOW_COLLECTION } });
    const name = deps.assertAllowedEntryName(target.name);
    if (!target.parentExists || target.blockedByFile) throw new deps.HttpError(409, "上级目录不存在或路径包含文件");
    if (target.exists && target.entry.kind === "folder") throw new deps.HttpError(409, "目标路径是目录，无法写入文件");
    if (request.headers.get("If-None-Match")?.trim() === "*" && target.exists) {
      throw new deps.HttpError(412, "目标文件已存在");
    }

    const config = await deps.getConfig(workerEnv);
    const limit = config.maxUploadMiB * deps.MiB;
    const contentLength = Number(request.headers.get("Content-Length"));
    if (contentLength > limit) throw new deps.HttpError(413, `文件不能超过 ${config.maxUploadMiB} MiB`);
    deps.precheckTokenDailyQuota(auth.tokenRow, Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0);

    const chunks = [];
    let size = 0;
    if (request.body) {
      const reader = request.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          await reader.cancel();
          throw new deps.HttpError(413, `文件不能超过 ${config.maxUploadMiB} MiB`);
        }
        chunks.push(value);
      }
    }
    deps.precheckTokenDailyQuota(auth.tokenRow, size);

    const parentChain = target.parentId ? await deps.getFolderChain(db, target.parentId) : { exists: true, inImageHost: false };
    if (!parentChain.exists) {
      throw new deps.HttpError(409, "上级目录已不存在");
    }
    if (parentChain.inImageHost && !deps.isHostableMediaFileName(name)) {
      throw new deps.HttpError(400, "图床目录仅允许存放图片、音频或视频媒体文件");
    }

    let fileId = null;
    let messageId = null;
    let chatId = null;
    let mime = "application/octet-stream";
    if (size > 0) {
      const reqMime = request.headers.get("Content-Type")?.split(";")[0]?.trim()?.toLowerCase() ?? "";
      const detectedMime = parentChain.inImageHost
        ? deps.detectHostableMediaMime(chunks, name, reqMime, size)
        : deps.detectImageMime(chunks);
      if (parentChain.inImageHost && !detectedMime) {
        throw new deps.HttpError(400, "图床目录仅允许存放图片、音频或视频媒体文件");
      }
      if (!/^-?\d+$/.test(workerEnv.TELEGRAM_STORAGE_CHAT_ID ?? "")) {
        throw new deps.HttpError(503, "文件服务暂不可用，请联系管理员");
      }
      mime = detectedMime ?? (deps.hostableMediaTypes.has(reqMime) ? reqMime : "application/octet-stream");
      const form = new FormData();
      form.set("chat_id", workerEnv.TELEGRAM_STORAGE_CHAT_ID);
      form.set("disable_content_type_detection", "true");
      form.set("document", new Blob(chunks, { type: mime }), name);
      const message = await deps.telegram(workerEnv, "sendDocument", form);
      if (!message.document?.file_id) throw new deps.HttpError(502, "文件保存失败，请稍后重试");
      fileId = message.document.file_id;
      messageId = String(message.message_id);
      chatId = String(message.chat?.id ?? workerEnv.TELEGRAM_STORAGE_CHAT_ID);
    }

    const imageCode = size > 0 && parentChain.inImageHost && deps.hostableMediaTypes.has(mime) ? deps.newShareCode() : null;

    const folderConflict = await db.prepare(
      "SELECT id FROM entries WHERE parent_id IS ?1 AND name = ?2 AND kind = 'folder' AND deleted_at IS NULL LIMIT 1"
    ).bind(target.parentId, name).first();
    if (folderConflict) {
      if (messageId) await deps.telegram(workerEnv, "deleteMessage", new URLSearchParams({ chat_id: chatId, message_id: messageId })).catch(() => {});
      throw new deps.HttpError(409, "目标路径是目录，无法写入文件");
    }

    if (auth.tokenRow) {
      const recorded = await deps.recordTokenUpload(db, auth.tokenRow, size);
      if (!recorded) {
        if (messageId) await deps.telegram(workerEnv, "deleteMessage", new URLSearchParams({ chat_id: chatId, message_id: messageId })).catch(() => {});
        throw new deps.HttpError(429, "该上传凭证今日上传额度已满或已被作废");
      }
    }

    const newId = crypto.randomUUID();
    const [, updateResult, insertResult] = await db.batch([
      deps.bumpSyncSeqStmt(db),
      db.prepare(
        `UPDATE entries
         SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
             share_code = NULL,
             share_expires_at = NULL,
             sync_seq = ${deps.currentSyncSeqExpr}
         WHERE parent_id IS ?1
           AND name = ?2
           AND kind = 'file'
           AND deleted_at IS NULL
           AND (?1 IS NULL OR EXISTS (SELECT 1 FROM entries WHERE id = ?1 AND kind = 'folder' AND deleted_at IS NULL))
           AND NOT EXISTS (SELECT 1 FROM entries WHERE parent_id IS ?1 AND name = ?2 AND kind = 'folder' AND deleted_at IS NULL)
         RETURNING id, telegram_chat_id, telegram_message_id, created_at`
      ).bind(target.parentId, name),
      db.prepare(
        `INSERT INTO entries (id, parent_id, kind, name, mime, size, telegram_file_id, telegram_message_id, telegram_chat_id, tags, image_host, image_code, storage_mode, sync_seq)
         SELECT ?1, ?2, 'file', ?3, ?4, ?5, ?6, ?7, ?8, '[]', 0, ?9, 'direct', ${deps.currentSyncSeqExpr}
         WHERE (?2 IS NULL OR EXISTS (SELECT 1 FROM entries WHERE id = ?2 AND kind = 'folder' AND deleted_at IS NULL))
           AND NOT EXISTS (SELECT 1 FROM entries WHERE parent_id IS ?2 AND name = ?3 AND deleted_at IS NULL)
         RETURNING id`
      ).bind(newId, target.parentId, name, mime, size, fileId, messageId, chatId, imageCode)
    ]);

    if (!insertResult.results?.length && !insertResult.meta?.changes) {
      if (auth.tokenRow && deps.refundTokenUpload) {
        await deps.refundTokenUpload(db, auth.tokenRow, size);
      }
      if (messageId) await deps.telegram(workerEnv, "deleteMessage", new URLSearchParams({ chat_id: chatId, message_id: messageId })).catch(() => {});
      throw new deps.HttpError(409, "写入冲突，请重试");
    }

    const replacedRows = updateResult.results ?? [];
    const oldFiles = replacedRows.filter((row) => row.telegram_message_id);
    if (oldFiles.length) {
      const cleanup = deps.cleanupTelegramMessages(db, workerEnv, oldFiles, "skip").catch(() => {});
      if (ctx?.waitUntil) ctx.waitUntil(cleanup);
      else await cleanup;
    }

    const etag = davEtag({ id: newId, name });
    return new Response(null, {
      status: replacedRows.length ? 204 : 201,
      headers: { "ETag": etag, "Cache-Control": "no-store" }
    });
  }

  if (method === "DELETE") {
    if (!segments.length) return new Response(null, { status: 405, headers: { "Allow": DAV_ALLOW_COLLECTION } });
    if (!target.exists) throw new deps.HttpError(404, "资源不存在");
    await removeAllDuplicatesAt(db, cleanupEnv, target.parentId, target.name);
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }

  if (method === "MOVE" || method === "COPY") {
    if (!segments.length) return new Response(null, { status: 405, headers: { "Allow": DAV_ALLOW_COLLECTION } });
    if (!target.exists) throw new deps.HttpError(404, "源资源不存在");
    const destHeader = request.headers.get("Destination");
    if (!destHeader) throw new deps.HttpError(400, "缺少 Destination 请求头");
    let destUrl;
    try {
      destUrl = new URL(destHeader, url);
    } catch {
      throw new deps.HttpError(400, "Destination 地址无效");
    }
    if (destUrl.origin !== url.origin || (destUrl.pathname !== DAV_PREFIX && !destUrl.pathname.startsWith(`${DAV_PREFIX}/`))) {
      throw new deps.HttpError(502, "Destination 必须位于当前站点的 /dav 路径下");
    }
    const destSegments = parseDavSegments(destUrl.pathname, deps.validName, deps.HttpError);
    if (!destSegments.length) return new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });
    deps.assertAllowedEntryName(destSegments[destSegments.length - 1]);
    if (segments.length === destSegments.length && segments.every((s, idx) => s === destSegments[idx])) {
      throw new deps.HttpError(403, "源路径与目标路径相同");
    }
    if (segments.length < destSegments.length && segments.every((s, idx) => s === destSegments[idx])) {
      throw new deps.HttpError(409, "不能将目录移动或复制到自身子目录内");
    }
    if (destSegments.length < segments.length && destSegments.every((s, idx) => s === segments[idx])) {
      throw new deps.HttpError(409, "不能将源路径覆盖到其上级目录");
    }

    const destTarget = await resolveDavTarget(db, auth.jailRootId, destSegments);
    if (!destTarget.parentExists || destTarget.blockedByFile) {
      throw new deps.HttpError(409, "目标上级目录不存在");
    }
    const overwrite = (request.headers.get("Overwrite") ?? "T").trim().toUpperCase() !== "F";
    if (destTarget.exists && !overwrite) {
      throw new deps.HttpError(412, "目标位置已存在同名项目");
    }

    const destParentChain = destTarget.parentId ? await deps.getFolderChain(db, destTarget.parentId) : { exists: true, inImageHost: false };
    if (!destParentChain.exists) {
      throw new deps.HttpError(409, "目标上级目录不存在");
    }

    if (method === "MOVE") {
      if (destParentChain.inImageHost) {
        if (target.entry.kind === "file") {
          const movedCandidate = { ...target.entry, name: destTarget.name };
          if (!deps.isAllowedInMediaHost(movedCandidate) || !deps.isHostableMediaFileName(destTarget.name) || Number(target.entry.size) <= 0) {
            throw new deps.HttpError(409, "图床目录仅允许存放图片、音频或视频媒体文件");
          }
        } else if (target.entry.kind === "folder") {
          await deps.assertSubtreeMediaOnly(db, target.entry.id, "图床目录仅允许存放图片、音频或视频媒体文件");
        }
      }
      if (target.entry.kind === "folder") {
        await checkMoveRefererCompatible(db, target.entry.id, destTarget.parentId, deps);
      }
      const moveAncestorsCte = `WITH RECURSIVE ancestors(id, parent_id) AS (
        SELECT id, parent_id FROM entries WHERE id = ?1 AND kind = 'folder' AND deleted_at IS NULL
        UNION
        SELECT entries.id, entries.parent_id FROM entries JOIN ancestors ON entries.id = ancestors.parent_id
        WHERE entries.deleted_at IS NULL
      ),
      dest_roots(id) AS (
        SELECT id FROM entries
        WHERE parent_id IS ?1 AND name = ?2 AND id != ?3 AND deleted_at IS NULL
          AND EXISTS (SELECT 1 FROM entries src WHERE src.id = ?3 AND src.deleted_at IS NULL)
          AND (?1 IS NULL OR (
            EXISTS (SELECT 1 FROM ancestors WHERE id = ?1)
            AND NOT EXISTS (SELECT 1 FROM ancestors WHERE id = ?3)
          ))
      ),
      dest_descendants(id) AS (
        SELECT id FROM dest_roots
        UNION ALL
        SELECT e.id FROM entries e JOIN dest_descendants d ON e.parent_id = d.id
        WHERE e.deleted_at IS NULL
      )`;
      const [, , replacedRes, { results: movedRows }] = await db.batch([
        deps.bumpSyncSeqStmt(db),
        db.prepare(`${moveAncestorsCte}
          DELETE FROM folder_file_links
          WHERE file_id IN (SELECT id FROM dest_descendants)
             OR folder_code IN (SELECT share_code FROM entries WHERE id IN (SELECT id FROM dest_descendants) AND share_code IS NOT NULL)`)
          .bind(destTarget.parentId, destTarget.name, target.entry.id),
        db.prepare(`${moveAncestorsCte}
          UPDATE entries
          SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
              share_code = NULL,
              share_expires_at = NULL,
              sync_seq = ${deps.currentSyncSeqExpr}
          WHERE id IN (SELECT id FROM dest_descendants)
          RETURNING id, kind, telegram_chat_id, telegram_message_id, created_at`)
          .bind(destTarget.parentId, destTarget.name, target.entry.id),
        db.prepare(`WITH RECURSIVE ancestors(id, parent_id) AS (
            SELECT id, parent_id FROM entries WHERE id = ?1 AND kind = 'folder' AND deleted_at IS NULL
            UNION
            SELECT entries.id, entries.parent_id FROM entries JOIN ancestors ON entries.id = ancestors.parent_id
            WHERE entries.deleted_at IS NULL
          )
          UPDATE entries SET parent_id = ?1, name = ?2, sync_seq = ${deps.currentSyncSeqExpr}
          WHERE id = ?3 AND deleted_at IS NULL
            AND (?1 IS NULL OR (
              EXISTS (SELECT 1 FROM ancestors WHERE id = ?1)
              AND NOT EXISTS (SELECT 1 FROM ancestors WHERE id = ?3)
            ))
            AND NOT EXISTS (SELECT 1 FROM entries dup WHERE dup.parent_id IS ?1 AND dup.name = ?2 AND dup.deleted_at IS NULL AND dup.id != ?3)
          RETURNING id`)
          .bind(destTarget.parentId, destTarget.name, target.entry.id)
      ]);
      const moved = movedRows?.[0];
      if (!moved) throw new deps.HttpError(409, "目标位置已存在同名项目或目录已变化");
      const replacedFiles = (replacedRes.results ?? []).filter((row) => row.kind === "file" && row.telegram_message_id);
      if (replacedFiles.length) {
        const cleanup = deps.cleanupTelegramMessages(db, workerEnv, replacedFiles, "skip").catch(() => {});
        if (ctx?.waitUntil) ctx.waitUntil(cleanup);
        else await cleanup;
      }
      return new Response(null, { status: destTarget.exists || (replacedRes.results?.length ?? 0) > 0 ? 204 : 201, headers: { "Cache-Control": "no-store" } });
    }

    const depthHeader = request.headers.get("Depth");
    const copyDepth = depthHeader === null ? "infinity" : depthHeader.trim().toLowerCase();
    if (target.entry.kind === "folder" && copyDepth !== "infinity" && copyDepth !== "0") {
      throw new deps.HttpError(400, "无效的 Depth 请求头");
    }
    if (target.entry.kind === "folder") {
      await checkMoveRefererCompatible(db, target.entry.id, destTarget.parentId, deps, { rootOnly: copyDepth === "0" });
    }

    let copyNodes;
    try {
      copyNodes = await collectCopyTree(db, target.entry, copyDepth);
    } catch (error) {
      if (error?.message === "COPY_LIMIT_EXCEEDED") {
        throw new deps.HttpError(413, `单次复制最多支持 ${DAV_MAX_COPY_ENTRIES} 个项目`);
      }
      throw error;
    }

    const priorDestRows = destTarget.exists
      ? (await db.prepare(
          "SELECT id FROM entries WHERE parent_id IS ?1 AND name = ?2 AND deleted_at IS NULL"
        ).bind(destTarget.parentId, destTarget.name).all()).results
      : [];

    const idMap = new Map();
    const imageHostMap = new Map();
    const stmts = [];
    const insertedIds = [];
    for (let i = 0; i < copyNodes.length; i += 1) {
      const src = copyNodes[i];
      const newId = crypto.randomUUID();
      insertedIds.push(newId);
      idMap.set(src.id, newId);
      const isTop = i === 0;
      const newParent = isTop ? destTarget.parentId : idMap.get(src._parentKey);
      const newName = isTop ? destTarget.name : src.name;
      const parentInImageHost = isTop ? Boolean(destParentChain.inImageHost) : Boolean(imageHostMap.get(src._parentKey));
      if (src.kind === "folder") {
        imageHostMap.set(src.id, parentInImageHost || Boolean(src.image_host));
      }
      const srcMode = src.storage_mode || "direct";
      if (src.kind === "file" && parentInImageHost) {
        const copyCandidate = { ...src, name: newName, storage_mode: srcMode };
        if (!deps.isAllowedInMediaHost(copyCandidate) || !deps.isHostableMediaFileName(newName) || Number(src.size) <= 0) {
          throw new deps.HttpError(409, "图床目录仅允许存放图片、音频或视频媒体文件");
        }
      }
      const copyMediaType = deps.entryHostableMediaType({ ...src, name: newName });
      const nextImageCode = src.kind === "file" && srcMode === "direct" && src.size > 0 && parentInImageHost && copyMediaType
        ? deps.newShareCode()
        : null;
      stmts.push(
        db.prepare(
          `INSERT INTO entries (id, parent_id, kind, name, mime, size, telegram_file_id, telegram_message_id, telegram_chat_id, tags, image_host, image_code, referer_allowlist, storage_mode, storage_meta, sync_seq)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ${deps.currentSyncSeqExpr})`
        ).bind(
          newId,
          newParent,
          src.kind,
          newName,
          src.mime ?? null,
          src.size ?? null,
          src.telegram_file_id ?? null,
          src.telegram_message_id ?? null,
          src.telegram_chat_id ?? null,
          src.tags ?? "[]",
          src.kind === "folder" ? Number(Boolean(src.image_host)) : 0,
          nextImageCode,
          src.kind === "folder" ? (src.referer_allowlist ?? null) : null,
          srcMode,
          src.storage_meta ?? null
        )
      );
    }
    try {
      for (let start = 0; start < stmts.length; start += 49) {
        await db.batch([deps.bumpSyncSeqStmt(db), ...stmts.slice(start, start + 49)]);
      }
    } catch (copyErr) {
      // Roll back newly inserted nodes while preserving priorDestRows intact.
      for (let start = 0; start < insertedIds.length; start += 49) {
        const slice = insertedIds.slice(start, start + 49);
        const ph = slice.map(() => "?").join(", ");
        await db.prepare(`DELETE FROM entries WHERE id IN (${ph})`).bind(...slice).run().catch(() => {});
      }
      throw copyErr;
    }

    // Only remove pre-existing destination duplicates AFTER all copied nodes are safely committed.
    for (const row of priorDestRows) {
      await cleanupEnv.removeEntry(db, row.id, cleanupEnv.workerEnv, "skip").catch(() => {});
    }
    return new Response(null, { status: destTarget.exists || priorDestRows.length > 0 ? 204 : 201, headers: { "Cache-Control": "no-store" } });
  }

  if (method === "LOCK") {
    if (!target.exists && !target.parentExists) throw new deps.HttpError(409, "上级目录不存在");
    const token = `opaquelocktoken:${crypto.randomUUID()}`;
    const lockXml = `<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth><D:timeout>Second-3600</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`;
    return new Response(lockXml, {
      status: 200,
      headers: { "Content-Type": "application/xml; charset=utf-8", "Lock-Token": `<${token}>`, "Cache-Control": "no-store" }
    });
  }

  if (method === "UNLOCK") {
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }

  if (method === "PROPPATCH") {
    return new Response("Forbidden", { status: 403, headers: { "Cache-Control": "no-store" } });
  }

  return new Response("Method Not Allowed", { status: 405, headers: { "Allow": DAV_ALLOW_ALL, "Cache-Control": "no-store" } });
}
