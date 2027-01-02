import { previewType } from "../../web/public/js/media/media-types.js";
import { extensionGroups } from "../../web/public/js/core/file-icons.js";
import { handleWebDav } from "./webdav.js";

const MiB = 1024 * 1024;
const downloadLimit = 20 * MiB;
const defaults = { title: "云盘", description: "", maxUploadMiB: 20, mediaEdgeCache: false };
const configKey = "site:config";
const validStorageModes = new Set(["direct", "mtproto"]);
const currentSyncSeqExpr = "(SELECT value FROM sync_meta WHERE key = 'entries_seq')";
const imageTypes = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif"]);
const companionTrackTypes = new Set([
  "text/vtt", "application/x-subrip", "text/x-ssa", "text/x-lrc"
]);
const hostableMediaTypes = new Set([
  ...imageTypes,
  "video/mp4", "video/quicktime", "video/webm", "video/ogg",
  "audio/mpeg", "audio/wav", "audio/mp4", "audio/aac", "audio/ogg", "audio/flac", "audio/webm",
  ...companionTrackTypes
]);
const imageExtensions = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
  ["image/avif", "avif"],
  ["video/mp4", "mp4"],
  ["video/quicktime", "mov"],
  ["video/webm", "webm"],
  ["video/ogg", "ogv"],
  ["audio/mpeg", "mp3"],
  ["audio/wav", "wav"],
  ["audio/mp4", "m4a"],
  ["audio/aac", "aac"],
  ["audio/ogg", "ogg"],
  ["audio/flac", "flac"],
  ["audio/webm", "weba"],
  ["text/vtt", "vtt"],
  ["application/x-subrip", "srt"],
  ["text/x-ssa", "ass"],
  ["text/x-lrc", "lrc"]
]);
const hostableMediaExtPattern = /\.(jpe?g|png|gif|webp|avif|mp4|m4v|mov|webm|ogv|mp3|wav|m4a|aac|ogg|opus|flac|weba|lrc|srt|vtt|ass|ssa)$/i;
const companionTrackExtMap = new Map([
  ["vtt", "text/vtt"],
  ["srt", "application/x-subrip"],
  ["ass", "text/x-ssa"],
  ["ssa", "text/x-ssa"],
  ["lrc", "text/x-lrc"]
]);
const maxCompanionLyricsBytes = 1 * MiB;
const maxCompanionSubtitleBytes = 8 * MiB;
const inlineMediaPrefix = /^(?:video|audio)\//;
const columns = "id, parent_id, kind, name, mime, size, tags, share_code, share_expires_at, allow_upload, image_host, image_code, referer_allowlist, image_blocked, image_views, image_last_viewed_at, storage_mode, storage_meta, sync_seq, created_at";
const activeShare = "(share_expires_at IS NULL OR share_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))";
const shareDurations = new Set([3600, 86400, 604800, 2592000]);
const shortSharePath = /^\/s\/([a-zA-Z0-9_-]{12}|[a-f0-9]{18})$/;
const directImagePath = /^\/i\/([a-zA-Z0-9_-]{12})(?:\.[a-zA-Z0-9]{2,5})?$/;
const shareDownloadPath = /^\/api\/share\/([a-zA-Z0-9_-]{12}|[a-f0-9]{18})\/download$/;
const inboxPath = /^\/api\/inbox\/([a-zA-Z0-9_-]{12}|[a-f0-9]{18})$/;
const imageApiPath = /^\/api\/image(?:\/([^/]+))?$/;
const uuidPattern = /^[a-f0-9-]{36}$/;
const tokenApiPath = /^\/api\/tokens(?:\/([a-f0-9-]{36})(\/rotate)?)?$/;

const imageApiCorsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Media-Meta, X-Media-Thumb",
  "Access-Control-Max-Age": "86400"
};

const directMediaCorsPreflightHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, If-None-Match, If-Range",
  "Access-Control-Expose-Headers": "Accept-Ranges, Content-Range, Content-Length, ETag, X-Media-Meta, X-Edge-Cache",
  "Access-Control-Max-Age": "86400"
};

let cachedConfig = null;
let cachedConfigUntil = 0;
const configCacheMs = 20_000;
const sessionCookieName = "tcd_session";
const sessionDefaultTtlSec = 24 * 3600;
const sessionRememberTtlSec = 30 * 24 * 3600;
const fileStreamDefaultTtlSec = 3600;
const fileStreamMinTtlSec = 60;
const fileStreamMaxTtlSec = 24 * 3600;
const sessionVersionCacheMs = 15_000;
let cachedSessionVersion = null;
let cachedSessionVersionUntil = 0;
let cachedHmacSecret = null;
let cachedHmacKeyPromise = null;
const deviceTouchIntervalMs = 10 * 60 * 1000;
const deviceLastTouchedCache = new Map();
const filePathCache = new Map();
const filePathTtlMs = 45 * 60 * 1000;
const filePathMaxEntries = 512;
const diagCookieName = "tcd_diag";

function roundDiagMs(ms) {
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms * 10) / 10 : 0;
}

function wantsDiagTiming(request) {
  if (request.headers.get("X-TCD-Debug") === "1") return true;
  return readCookie(request, diagCookieName) === "1";
}

function createDiagContext() {
  const startedAt = performance.now();
  const spans = [];
  return {
    startedAt,
    authorized: false,
    d1Ms: 0,
    d1Calls: 0,
    spans,
    addSpan(name, durMs, desc = "") {
      spans.push({ name, durMs: roundDiagMs(durMs), desc });
    },
    formatServerTiming() {
      const items = [];
      for (const s of spans) {
        if (!s.name) continue;
        let part = `${s.name};dur=${s.durMs.toFixed(1)}`;
        if (s.desc) {
          part += `;desc="${String(s.desc).replace(/"/g, "")}"`;
        }
        items.push(part);
      }
      if (this.d1Calls > 0) {
        items.push(`d1;dur=${roundDiagMs(this.d1Ms).toFixed(1)};desc="q=${this.d1Calls}"`);
      }
      items.push(`worker_total;dur=${roundDiagMs(performance.now() - startedAt).toFixed(1)}`);
      return items.join(", ");
    }
  };
}

function attachDiagServerTiming(response, diag) {
  if (!response || !diag?.authorized) return response;
  const headerVal = diag.formatServerTiming();
  if (!headerVal) return response;
  const headers = new Headers(response.headers);
  const prev = headers.get("Server-Timing");
  headers.set("Server-Timing", prev ? `${prev}, ${headerVal}` : headerVal);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

function hasSharedAncestor(folder, code) {
  return `EXISTS (
    WITH RECURSIVE ancestors(id, parent_id) AS (
      SELECT id, parent_id FROM entries WHERE id = ${folder} AND kind = 'folder' AND deleted_at IS NULL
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
      SELECT id, parent_id, image_host FROM entries WHERE id = ${folder} AND kind = 'folder' AND deleted_at IS NULL
      UNION
      SELECT e.id, e.parent_id, e.image_host FROM entries e JOIN img_ancestors a ON e.id = a.parent_id
      WHERE e.kind = 'folder' AND e.deleted_at IS NULL
    )
    SELECT 1 FROM img_ancestors WHERE image_host = 1
  )`;
}

const ftypAudioBrands = new Set(["M4A ", "M4B ", "F4A "]);
const ftypQuickTimeBrands = new Set(["qt  "]);
const ftypVideoBrands = new Set([
  "isom", "iso2", "iso3", "iso4", "iso5", "iso6",
  "mp41", "mp42", "avc1", "mp71", "M4V ", "F4V ", "dash",
  "3gp4", "3gp5", "3gp6", "3gp7", "MSNV",
  "NDAS", "NDSC", "NDSH", "NDSM", "NDSP", "NDSS",
  "NDXC", "NDXH", "NDXM", "NDXP", "NDXS"
]);
const ftypRejectedImageBrands = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs"]);

function readHeaderSample(chunks, maxLen = 64) {
  const header = new Uint8Array(maxLen);
  let filled = 0;
  for (const chunk of chunks) {
    const slice = chunk.subarray(0, maxLen - filled);
    header.set(slice, filled);
    filled += slice.byteLength;
    if (filled >= maxLen) break;
  }
  return { header, filled };
}

function detectImageMime(chunks) {
  const { header, filled } = readHeaderSample(chunks, 64);
  if (filled >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return "image/jpeg";
  if (filled >= 8 && header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 &&
      header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a) return "image/png";
  if (filled >= 6 && header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x38 &&
      (header[4] === 0x37 || header[4] === 0x39) && header[5] === 0x61) return "image/gif";
  if (filled >= 12 && header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46 &&
      header[8] === 0x57 && header[9] === 0x45 && header[10] === 0x42 && header[11] === 0x50) return "image/webp";
  if (filled >= 12 && header[4] === 0x66 && header[5] === 0x74 && header[6] === 0x79 && header[7] === 0x70) {
    const majorBrand = String.fromCharCode(header[8], header[9], header[10], header[11]);
    if (majorBrand === "avif" || majorBrand === "avis") return "image/avif";
    if (majorBrand === "mif1" || majorBrand === "msf1") {
      const boxSize = ((header[0] << 24) >>> 0) | (header[1] << 16) | (header[2] << 8) | header[3];
      const scanEnd = boxSize >= 16 ? Math.min(filled, boxSize) : filled;
      for (let off = 16; off + 4 <= scanEnd; off += 4) {
        const compat = String.fromCharCode(header[off], header[off + 1], header[off + 2], header[off + 3]);
        if (compat === "avif" || compat === "avis") return "image/avif";
      }
    }
  }
  return null;
}

function detectHostableMediaMime(chunks, name = "", contentType = "", totalSize = null) {
  const imageMime = detectImageMime(chunks);
  if (imageMime) return imageMime;
  const { header, filled } = readHeaderSample(chunks, 64);
  const lowerName = String(name ?? "").toLowerCase();
  const normType = String(contentType ?? "").split(";")[0].trim().toLowerCase();

  // WAV: RIFF....WAVE
  if (filled >= 12 && header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46 &&
      header[8] === 0x57 && header[9] === 0x41 && header[10] === 0x56 && header[11] === 0x45) {
    return "audio/wav";
  }
  // FLAC: fLaC
  if (filled >= 4 && header[0] === 0x66 && header[1] === 0x4c && header[2] === 0x61 && header[3] === 0x43) {
    return "audio/flac";
  }
  // Ogg: OggS (Vorbis / Opus / Theora)
  if (filled >= 4 && header[0] === 0x4f && header[1] === 0x67 && header[2] === 0x67 && header[3] === 0x53) {
    const ascii = String.fromCharCode(...header.subarray(0, filled));
    if (ascii.includes("\x80theora") || lowerName.endsWith(".ogv") || normType === "video/ogg") {
      return "video/ogg";
    }
    return "audio/ogg";
  }
  // WebM (EBML header 1A 45 DF A3 with "webm" DocType)
  if (filled >= 16 && header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) {
    const ascii = String.fromCharCode(...header.subarray(0, filled)).toLowerCase();
    if (ascii.includes("webm")) {
      return (lowerName.endsWith(".weba") || normType === "audio/webm") ? "audio/webm" : "video/webm";
    }
    return null;
  }
  // ISO BMFF: ....ftyp (MP4 / M4V / MOV / M4A, excluding HEIC/HEIF non-AVIF images)
  if (filled >= 12 && header[4] === 0x66 && header[5] === 0x74 && header[6] === 0x79 && header[7] === 0x70) {
    const majorBrand = String.fromCharCode(header[8], header[9], header[10], header[11]);
    const boxSize = ((header[0] << 24) >>> 0) | (header[1] << 16) | (header[2] << 8) | header[3];
    const scanEnd = boxSize >= 16 ? Math.min(filled, boxSize) : filled;
    const brands = [majorBrand];
    for (let off = 16; off + 4 <= scanEnd; off += 4) {
      brands.push(String.fromCharCode(header[off], header[off + 1], header[off + 2], header[off + 3]));
    }
    if (brands.some((b) => ftypRejectedImageBrands.has(b))) return null;
    if (brands.some((b) => ftypQuickTimeBrands.has(b))) return "video/quicktime";
    if (brands.some((b) => ftypAudioBrands.has(b))) return "audio/mp4";
    if (brands.some((b) => ftypVideoBrands.has(b))) {
      if (lowerName.endsWith(".m4a") || normType === "audio/mp4" || normType === "audio/x-m4a") return "audio/mp4";
      if (lowerName.endsWith(".mov") || normType === "video/quicktime") return "video/quicktime";
      return "video/mp4";
    }
    return null;
  }
  // ID3v2-tagged audio (MP3 / FLAC / AAC)
  if (filled >= 10 && header[0] === 0x49 && header[1] === 0x44 && header[2] === 0x33 &&
      header[3] < 0xff && header[4] < 0xff &&
      (header[6] & 0x80) === 0 && (header[7] & 0x80) === 0 && (header[8] & 0x80) === 0 && (header[9] & 0x80) === 0) {
    if (lowerName.endsWith(".flac") || normType === "audio/flac") return "audio/flac";
    if (lowerName.endsWith(".aac") || normType === "audio/aac" || normType === "audio/aacp") return "audio/aac";
    return "audio/mpeg";
  }
  // Raw MPEG Audio frame sync (MP3) or AAC ADTS sync
  if (filled >= 4 && header[0] === 0xff && (header[1] & 0xe0) === 0xe0) {
    const versionBits = (header[1] >> 3) & 0x03;
    const layerBits = (header[1] >> 1) & 0x03;
    if (layerBits === 0 && (header[1] & 0xf6) === 0xf0) {
      const sampleIdx = (header[2] >> 2) & 0x0f;
      if (sampleIdx < 13) return "audio/aac";
    } else if (versionBits !== 0x01 && layerBits !== 0) {
      const bitrateIdx = (header[2] >> 4) & 0x0f;
      const sampleIdx = (header[2] >> 2) & 0x03;
      if (bitrateIdx !== 0x0f && sampleIdx !== 0x03) return "audio/mpeg";
    }
  }
  return detectCompanionTrackMime(chunks, name, totalSize);
}

function detectCompanionTrackMime(chunks, name = "", totalSize = null) {
  const extMatch = String(name ?? "").toLowerCase().match(/\.(lrc|srt|vtt|ass|ssa)$/);
  if (!extMatch) return null;
  const ext = extMatch[1];
  const maxBytes = ext === "lrc" ? maxCompanionLyricsBytes : maxCompanionSubtitleBytes;
  if (Number.isFinite(totalSize) && totalSize > maxBytes) return null;
  const { header, filled } = readHeaderSample(chunks, 512);
  if (filled === 0) return null;
  // Reject binary executables / archives / PDFs disguised with subtitle/lyrics extension
  if ((filled >= 2 && header[0] === 0x4d && header[1] === 0x5a) || // MZ
      (filled >= 4 && header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46) || // ELF
      (filled >= 4 && header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04) || // ZIP
      (filled >= 5 && header[0] === 0x25 && header[1] === 0x50 && header[2] === 0x44 && header[3] === 0x46 && header[4] === 0x2d) || // %PDF-
      (filled >= 2 && header[0] === 0x1f && header[1] === 0x8b)) { // GZIP
    return null;
  }
  const hasUtf16Bom = filled >= 2 && (
    (header[0] === 0xff && header[1] === 0xfe) ||
    (header[0] === 0xfe && header[1] === 0xff)
  );
  if (!hasUtf16Bom) {
    for (let i = 0; i < filled; i += 1) {
      if (header[i] === 0x00) return null;
    }
  }
  let textSample = "";
  try {
    textSample = hasUtf16Bom
      ? new TextDecoder(header[0] === 0xff ? "utf-16le" : "utf-16be").decode(header.subarray(2, filled))
      : new TextDecoder("utf-8").decode(header.subarray(0, filled));
  } catch {
    return null;
  }
  const leading = textSample.replace(/^\uFEFF/, "").trimStart().slice(0, 64).toLowerCase();
  if (!leading) return null;
  if (leading.startsWith("<!doctype html") || leading.startsWith("<html") || leading.startsWith("<script") || leading.startsWith("<?php")) {
    return null;
  }
  return companionTrackExtMap.get(ext) ?? null;
}

function isHostableMediaFileName(name) {
  return hostableMediaExtPattern.test(String(name ?? ""));
}

function entryHostableMediaType(item) {
  if (!item || item.kind === "folder") return null;
  const extMatch = String(item.name ?? "").toLowerCase().match(/\.(lrc|srt|vtt|ass|ssa)$/);
  if (extMatch) return companionTrackExtMap.get(extMatch[1]) ?? null;
  if (hostableMediaTypes.has(item.mime)) return item.mime;
  const inferred = previewType(item);
  return hostableMediaTypes.has(inferred) ? inferred : null;
}

function directMediaContentType(type) {
  if (type === "text/vtt") return "text/vtt; charset=utf-8";
  if (companionTrackTypes.has(type)) return "text/plain; charset=utf-8";
  return type;
}

function isAllowedInMediaHost(item) {
  if (!item || item.kind !== "file") return true;
  if (isClientOnlyEntry(item)) return false;
  const mediaType = entryHostableMediaType(item);
  if (!mediaType) return false;
  const hasExt = /\.[a-z0-9]{1,8}$/i.test(String(item.name ?? ""));
  if (hasExt && !isHostableMediaFileName(item.name)) return false;
  return true;
}

function imageExtension(name, mime) {
  const matchedExt = name?.match(hostableMediaExtPattern)?.[1]?.toLowerCase()?.replace("jpeg", "jpg");
  return matchedExt ?? imageExtensions.get(mime) ?? "png";
}

function imageLinkPayload(origin, code, name, mime) {
  const url = `${origin}/i/${code}.${imageExtension(name, mime)}`;
  const safeAlt = name.replace(/["<>]/g, "");
  const safeMd = name.replace(/[[\]\r\n]/g, "");
  if (typeof mime === "string" && mime.startsWith("audio/")) {
    const audioTag = `<audio controls preload="metadata" src="${url}"></audio>`;
    return {
      image_code: code,
      url,
      markdown: audioTag,
      html: audioTag,
      bbcode: `[audio]${url}[/audio]`
    };
  }
  if (typeof mime === "string" && mime.startsWith("video/")) {
    const videoTag = `<video controls preload="metadata" playsinline src="${url}"></video>`;
    return {
      image_code: code,
      url,
      markdown: videoTag,
      html: videoTag,
      bbcode: `[video]${url}[/video]`
    };
  }
  if (companionTrackTypes.has(mime)) {
    const isLyrics = mime === "text/x-lrc";
    const trackHtml = isLyrics ? url : `<track kind="subtitles" src="${url}" default>`;
    return {
      image_code: code,
      url,
      markdown: `[${safeMd}](${url})`,
      html: trackHtml,
      bbcode: `[url=${url}]${safeAlt}[/url]`
    };
  }
  return {
    image_code: code,
    url,
    markdown: `![${safeMd}](${url})`,
    html: `<img src="${url}" alt="${safeAlt}">`,
    bbcode: `[img]${url}[/img]`
  };
}

class HttpError extends Error {
  constructor(status, message, code = undefined, headers = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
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

function sanitizeMediaMeta(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.duration === "number" && Number.isFinite(raw.duration) && raw.duration > 0 && raw.duration <= 86400 * 30) {
    out.duration = Math.round(raw.duration * 100) / 100;
  }
  const w = Number(raw.width);
  const h = Number(raw.height);
  if (Number.isInteger(w) && Number.isInteger(h) && w > 0 && w <= 65535 && h > 0 && h <= 65535) {
    out.width = w;
    out.height = h;
  }
  const cleanStr = (v, maxLen) => typeof v === "string"
    ? v.replace(/[\u0000-\u001F\u007F\uFEFF]+/g, " ").trim().slice(0, maxLen)
    : "";
  const codec = cleanStr(raw.codec, 32);
  if (codec) out.codec = codec;
  const title = cleanStr(raw.title, 160);
  if (title) out.title = title;
  const artist = cleanStr(raw.artist, 160);
  if (artist) out.artist = artist;
  const album = cleanStr(raw.album, 160);
  if (album) out.album = album;
  const year = Number(raw.year);
  if (Number.isInteger(year) && year >= 1000 && year <= 2999) out.year = year;
  if (typeof raw.thumb_hash === "string" && raw.thumb_hash.length >= 8 && raw.thumb_hash.length <= 64 && /^[A-Za-z0-9+/=]+$/.test(raw.thumb_hash)) {
    out.thumb_hash = raw.thumb_hash;
  }
  if (raw.has_thumb === true) out.has_thumb = true;
  return Object.keys(out).length > 0 ? out : null;
}

function publicStorageMeta(rawCol) {
  const parsed = parseJsonColumn(rawCol);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const media = sanitizeMediaMeta(parsed.media);
  return media ? { media } : null;
}

function encodeMediaMetaHeader(rawCol) {
  const pub = publicStorageMeta(rawCol);
  if (!pub?.media) return "";
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(pub.media));
    let bin = "";
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  } catch {
    return "";
  }
}

function decodeBase64Bytes(raw, maxChars) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxChars) return null;
  try {
    const norm = trimmed.replaceAll("-", "+").replaceAll("_", "/");
    const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
    const bin = atob(norm + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function decodeMediaMetaHeader(request) {
  const bytes = decodeBase64Bytes(request.headers.get("X-Media-Meta"), 4096);
  if (!bytes) return null;
  try {
    return sanitizeMediaMeta(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return null;
  }
}

function decodeMediaThumbHeader(request) {
  const bytes = decodeBase64Bytes(request.headers.get("X-Media-Thumb"), 131072);
  if (!bytes || bytes.byteLength < 32 || bytes.byteLength > 98304) return null;
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null;
  return bytes;
}

function generateApiToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const secret = btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `tcd_${secret}`;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function utcDateString() {
  return new Date().toISOString().slice(0, 10);
}

function normalizeTags(input) {
  if (input === undefined || input === null || input === "") return [];
  let items = input;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        items = JSON.parse(trimmed);
      } catch {
        items = trimmed.split(/[,，]/);
      }
    } else {
      items = trimmed.split(/[,，]/);
    }
  }
  if (!Array.isArray(items) ||
      items.some((tag) => typeof tag !== "string" || tag.trim().length > 24)) {
    throw new HttpError(400, "最多设置 8 个标签，每个标签不超过 24 字符");
  }
  const tags = [...new Set(items.map((tag) => tag.trim()).filter(Boolean))];
  if (tags.length > 8) {
    throw new HttpError(400, "最多设置 8 个标签，每个标签不超过 24 字符");
  }
  return tags;
}

function parseAllowlistColumn(raw) {
  if (raw === null || raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeRefererPattern(raw) {
  if (typeof raw !== "string") {
    throw new HttpError(400, "允许外嵌的域名格式无效，请使用 example.com 或 *.example.com");
  }
  let value = raw.trim().toLowerCase();
  if (/^https?:\/\//.test(value)) {
    value = value.replace(/^https?:\/\//, "").split(/[/?#]/)[0];
  }
  value = value.replace(/:\d+$/, "").replace(/\.+$/, "");
  if (!value || value.length > 253 ||
      !/^(\*\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value)) {
    throw new HttpError(400, "允许外嵌的域名格式无效，请使用 example.com 或 *.example.com");
  }
  return value;
}

function normalizeRefererAllowlist(input) {
  if (input === null || input === undefined) return null;
  const rawItems = typeof input === "string" ? input.split(/[\s,，;]+/) : input;
  if (!Array.isArray(rawItems)) {
    throw new HttpError(400, "Referer 白名单格式无效");
  }
  const list = [...new Set(rawItems.map((item) => typeof item === "string" ? item.trim() : "").filter(Boolean).map(normalizeRefererPattern))];
  if (list.length > 50) throw new HttpError(400, "单个目录最多设置 50 个允许域名");
  return list;
}

function patternMatchesHost(pattern, hostname) {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1);
    return hostname.endsWith(suffix) && hostname.length > suffix.length;
  }
  return hostname === pattern;
}

function allowlistMatchesHost(list, hostname) {
  return list.some((pattern) => patternMatchesHost(pattern, hostname));
}

function patternCovers(parentPattern, childPattern) {
  if (parentPattern === childPattern) return true;
  if (childPattern.startsWith("*.")) {
    if (!parentPattern.startsWith("*.")) return false;
    return childPattern.slice(1).endsWith(parentPattern.slice(1));
  }
  return patternMatchesHost(parentPattern, childPattern);
}

function isAllowlistSubset(childList, parentList) {
  if (parentList === null) return true;
  return childList.every((child) => parentList.some((parent) => patternCovers(parent, child)));
}

function intersectAllowlists(listA, listB) {
  if (listA === null) return listB;
  if (listB === null) return listA;
  return [...new Set([
    ...listA.filter((a) => listB.some((b) => patternCovers(b, a))),
    ...listB.filter((b) => listA.some((a) => patternCovers(a, b)))
  ])];
}

function assertEmbedProtected(request, url) {
  const secSite = request.headers.get("Sec-Fetch-Site");
  const secDest = request.headers.get("Sec-Fetch-Dest");
  const secMode = request.headers.get("Sec-Fetch-Mode");
  if (secSite) {
    if (secSite === "same-origin") return;
    if (secSite === "none" && (secDest === "document" || secMode === "navigate")) return;
    if ((secSite === "cross-site" || secSite === "same-site") && secMode === "navigate" && secDest === "document") return;
    throw new HttpError(403, "不允许外部网站或 Markdown 嵌入该链接，请直接打开网页访问");
  }
  const referer = request.headers.get("Referer");
  const accept = (request.headers.get("Accept") ?? "").toLowerCase();
  const isHtmlNav = accept.includes("text/html");
  if (referer) {
    let refOrigin = null;
    try {
      refOrigin = new URL(referer).origin;
    } catch {}
    if (refOrigin === url.origin || isHtmlNav) return;
    throw new HttpError(403, "不允许外部网站或 Markdown 嵌入该链接，请直接打开网页访问");
  }
  // Allow direct non-browser CLI/player clients (curl, VLC, PotPlayer) that omit both Sec-Fetch-* and Referer.
}

async function sharePage(env, url, page) {
  const asset = await env.ASSETS.fetch(new URL(page, url));
  const headers = new Headers(asset.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "same-origin");
  headers.set("X-Frame-Options", "SAMEORIGIN");
  headers.set("Content-Security-Policy", "frame-ancestors 'self'");
  headers.set("X-Content-Type-Options", "nosniff");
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

function toBase64Url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(str) {
  if (typeof str !== "string" || !str || !/^[A-Za-z0-9_-]+$/.test(str)) return null;
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  try {
    const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/") + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function randomHex(byteLength = 16) {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

function getAdminHmacKey(secret) {
  if (cachedHmacKeyPromise && cachedHmacSecret === secret) return cachedHmacKeyPromise;
  cachedHmacSecret = secret;
  cachedHmacKeyPromise = crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
  return cachedHmacKeyPromise;
}

function readCookie(request, name) {
  const raw = request.headers.get("Cookie");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

function formatSessionSetCookie(value, url, { maxAgeSec = null } = {}) {
  const attrs = [
    `${sessionCookieName}=${value}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/"
  ];
  if (url.protocol === "https:") attrs.push("Secure");
  if (maxAgeSec !== null) attrs.push(`Max-Age=${maxAgeSec}`);
  return attrs.join("; ");
}

function assertCookieSameOrigin(request, url, { requireExplicitOrigin = false } = {}) {
  const secSite = (request.headers.get("Sec-Fetch-Site") ?? "").trim().toLowerCase();
  if (secSite && secSite !== "same-origin" && (requireExplicitOrigin || secSite !== "none")) {
    throw new HttpError(403, "已拒绝跨站请求");
  }
  const rawOrigin = (request.headers.get("Origin") ?? "").trim();
  let matchedOrigin = false;
  if (rawOrigin) {
    if (rawOrigin.toLowerCase() === "null") throw new HttpError(403, "已拒绝跨站请求");
    let parsedOrigin = null;
    try {
      parsedOrigin = new URL(rawOrigin).origin;
    } catch {}
    if (parsedOrigin !== url.origin) throw new HttpError(403, "已拒绝跨站请求");
    matchedOrigin = true;
  }
  if (requireExplicitOrigin && !matchedOrigin && secSite !== "same-origin") {
    const rawReferer = (request.headers.get("Referer") ?? "").trim();
    let refererMatched = false;
    if (rawReferer) {
      try {
        refererMatched = new URL(rawReferer).origin === url.origin;
      } catch {}
    }
    if (!refererMatched) {
      throw new HttpError(403, "缺少同源校验头，已拒绝 Cookie 写请求");
    }
  }
}

async function getSessionVersion(db, fresh = false) {
  const now = Date.now();
  if (!fresh && cachedSessionVersion !== null && now < cachedSessionVersionUntil) {
    return cachedSessionVersion;
  }
  const row = await db.prepare("SELECT value FROM sync_meta WHERE key = 'session_version'").first();
  const ver = Number.isSafeInteger(Number(row?.value)) && Number(row?.value) >= 1 ? Number(row.value) : 1;
  cachedSessionVersion = ver;
  cachedSessionVersionUntil = now + sessionVersionCacheMs;
  return ver;
}

async function bumpSessionVersion(db) {
  const row = await db.prepare(
    `INSERT INTO sync_meta (key, value) VALUES ('session_version', 2)
     ON CONFLICT(key) DO UPDATE SET value = value + 1
     RETURNING value`
  ).first();
  const nextVer = Number(row?.value ?? 2);
  cachedSessionVersion = nextVer;
  cachedSessionVersionUntil = Date.now() + sessionVersionCacheMs;
  return nextVer;
}

async function signSessionToken(secret, sessionVersion, expSec) {
  const nonce = randomHex(16);
  const signingInput = `tcd-web-session-v1.${sessionVersion}.${expSec}.${nonce}`;
  const key = await getAdminHmacKey(secret);
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput));
  return `v1.${sessionVersion}.${expSec}.${nonce}.${toBase64Url(new Uint8Array(sigBuf))}`;
}

async function verifySessionToken(rawCookie, secret, db) {
  if (typeof rawCookie !== "string" || rawCookie.length > 256) return null;
  const parts = rawCookie.split(".");
  if (parts.length !== 5 || parts[0] !== "v1") return null;
  const [, verRaw, expRaw, nonce, sigRaw] = parts;
  if (!/^\d+$/.test(verRaw) || !/^\d+$/.test(expRaw) || !/^[a-f0-9]{16,64}$/i.test(nonce)) return null;
  const ver = Number(verRaw);
  const expSec = Number(expRaw);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(ver) || ver < 1 || !Number.isSafeInteger(expSec) || expSec <= nowSec) {
    return null;
  }
  const sigBytes = fromBase64Url(sigRaw);
  if (!sigBytes || sigBytes.byteLength !== 32) return null;
  const key = await getAdminHmacKey(secret);
  const signingInput = `tcd-web-session-v1.${ver}.${expSec}.${nonce}`;
  const validSig = await crypto.subtle.verify("HMAC", key, sigBytes, new TextEncoder().encode(signingInput));
  if (!validSig) return null;
  const currentVer = await getSessionVersion(db);
  if (ver !== currentVer) return null;
  return { version: ver, expSec };
}

async function signFileStreamSignature(secret, entryId, sessionVersion, expSec) {
  const signingInput = `tcd-file-stream-v1.${entryId}.${sessionVersion}.${expSec}`;
  const key = await getAdminHmacKey(secret);
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput));
  return toBase64Url(new Uint8Array(sigBuf));
}

async function verifyFileStreamSignature(url, entryId, secret, db) {
  const expRaw = url.searchParams.get("exp");
  const sigRaw = url.searchParams.get("sig");
  if (!expRaw || !sigRaw || !/^\d+$/.test(expRaw)) return false;
  const expSec = Number(expRaw);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(expSec) || expSec <= nowSec || expSec > nowSec + fileStreamMaxTtlSec + 60) {
    return false;
  }
  const sigBytes = fromBase64Url(sigRaw);
  if (!sigBytes || sigBytes.byteLength !== 32) return false;
  const currentVer = await getSessionVersion(db);
  const key = await getAdminHmacKey(secret);
  const signingInput = `tcd-file-stream-v1.${entryId}.${currentVer}.${expSec}`;
  return crypto.subtle.verify("HMAC", key, sigBytes, new TextEncoder().encode(signingInput));
}

async function mintEntryStreamUrl(request, db, env, entryId, url) {
  const item = await db
    .prepare("SELECT id, name, mime, size, telegram_file_id, storage_mode FROM entries WHERE id = ?1 AND kind = 'file' AND deleted_at IS NULL LIMIT 1")
    .bind(entryId)
    .first();
  if (!item) throw new HttpError(404, "文件不存在或已被删除");
  if (isClientOnlyEntry(item)) {
    throw new HttpError(422, "该文件由本地客户端上传，请使用本地客户端下载或打开");
  }
  if (!item.telegram_file_id && Number(item.size) !== 0) {
    throw new HttpError(404, "文件不存在或内容暂不可用");
  }
  if (item.size > downloadLimit) throw new HttpError(413, "文件超过下载大小限制");

  let ttlSec = fileStreamDefaultTtlSec;
  const contentLength = Number(request.headers.get("Content-Length") ?? "0");
  if (contentLength > 0 || request.headers.get("Content-Type")?.includes("application/json")) {
    const body = await bodyJson(request).catch(() => ({}));
    if (body?.ttl !== undefined && body?.ttl !== null) {
      if (!Number.isInteger(body.ttl) || body.ttl < fileStreamMinTtlSec || body.ttl > fileStreamMaxTtlSec) {
        throw new HttpError(400, "流链接有效期须为 60–86400 秒");
      }
      ttlSec = body.ttl;
    }
  }
  const expSec = Math.floor(Date.now() / 1000) + ttlSec;
  const version = await getSessionVersion(db);
  const sig = await signFileStreamSignature(env.ADMIN_TOKEN, item.id, version, expSec);
  const encodedFileName = encodeURIComponent(item.name.toWellFormed()).replace(/['()*]/g, (ch) =>
    "%" + ch.charCodeAt(0).toString(16).toUpperCase()
  );
  const streamUrl = new URL(`/api/entries/${item.id}/download/${encodedFileName}`, url.origin);
  streamUrl.searchParams.set("exp", String(expSec));
  streamUrl.searchParams.set("sig", sig);
  return json({
    url: streamUrl.href,
    expires_at: new Date(expSec * 1000).toISOString(),
    expires_in: ttlSec
  });
}

async function createAdminSession(request, env, url) {
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 8) {
    throw new HttpError(503, "登录暂不可用，请联系管理员");
  }
  assertCookieSameOrigin(request, url, { requireExplicitOrigin: false });
  const body = await bodyJson(request);
  const provided = typeof body?.token === "string" ? body.token.trim() : "";
  if (!provided) throw new HttpError(401, "请输入管理员密钥");
  if (!await sameSecret(provided, env.ADMIN_TOKEN)) throw new HttpError(401, "管理员密钥不正确");

  const remember = Boolean(body?.remember);
  const ttlSec = remember
    ? (body?.ttl_days === 7 ? 7 * 86400 : sessionRememberTtlSec)
    : sessionDefaultTtlSec;
  const expSec = Math.floor(Date.now() / 1000) + ttlSec;
  const db = await database(env);
  const version = await getSessionVersion(db);
  const cookieToken = await signSessionToken(env.ADMIN_TOKEN, version, expSec);
  return json(
    {
      ok: true,
      auth_mode: "cookie",
      principal: "admin",
      persistent: remember,
      expires_at: new Date(expSec * 1000).toISOString()
    },
    200,
    {
      "Set-Cookie": formatSessionSetCookie(cookieToken, url, {
        maxAgeSec: remember ? ttlSec : null
      })
    }
  );
}

function clearAdminSession(request, url) {
  assertCookieSameOrigin(request, url, { requireExplicitOrigin: false });
  return json(
    { ok: true },
    200,
    { "Set-Cookie": formatSessionSetCookie("", url, { maxAgeSec: 0 }) }
  );
}

async function revokeAllAdminSessions(request, db, env, url, adminAuth) {
  let keepCurrent = false;
  let remember = false;
  const contentLength = Number(request.headers.get("Content-Length") ?? "0");
  if (contentLength > 0 || request.headers.get("Content-Type")?.includes("application/json")) {
    const body = await bodyJson(request).catch(() => ({}));
    keepCurrent = Boolean(body?.keep_current);
    remember = Boolean(body?.remember);
  }
  const nextVersion = await bumpSessionVersion(db);
  if (keepCurrent && adminAuth.authMode === "cookie") {
    const ttlSec = remember ? sessionRememberTtlSec : sessionDefaultTtlSec;
    const expSec = Math.floor(Date.now() / 1000) + ttlSec;
    const freshToken = await signSessionToken(env.ADMIN_TOKEN, nextVersion, expSec);
    return json(
      { ok: true, session_version: nextVersion, kept_current: true },
      200,
      {
        "Set-Cookie": formatSessionSetCookie(freshToken, url, {
          maxAgeSec: remember ? ttlSec : null
        })
      }
    );
  }
  return json(
    { ok: true, session_version: nextVersion, kept_current: false },
    200,
    { "Set-Cookie": formatSessionSetCookie("", url, { maxAgeSec: 0 }) }
  );
}

function touchDeviceTokenLastUsed(db, tokenRow, ctx = null) {
  if (!tokenRow?.id) return;
  const now = Date.now();
  const cachedTouch = deviceLastTouchedCache.get(tokenRow.id) ?? 0;
  if (now - cachedTouch < deviceTouchIntervalMs) return;
  const persistedMs = tokenRow.last_used_at ? Date.parse(tokenRow.last_used_at) : NaN;
  if (Number.isFinite(persistedMs) && now - persistedMs < deviceTouchIntervalMs) {
    deviceLastTouchedCache.set(tokenRow.id, persistedMs);
    return;
  }
  if (deviceLastTouchedCache.size >= 256) {
    deviceLastTouchedCache.delete(deviceLastTouchedCache.keys().next().value);
  }
  deviceLastTouchedCache.set(tokenRow.id, now);
  const updatePromise = db
    .prepare("UPDATE api_tokens SET last_used_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1")
    .bind(tokenRow.id)
    .run()
    .catch(() => {});
  if (ctx?.waitUntil) ctx.waitUntil(updatePromise);
  return updatePromise;
}

function assertRootAdmin(adminAuth) {
  if (adminAuth?.principal !== "admin") {
    throw new HttpError(
      403,
      "此操作需要云端主管理员密钥权限，当前设备专用凭证无权执行",
      "ROOT_ADMIN_REQUIRED"
    );
  }
}

async function requireAdmin(request, env, db, url, ctx = null) {
  const diag = env?.__diag ?? null;
  const t0 = diag ? performance.now() : 0;
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 8) {
    throw new HttpError(503, "登录暂不可用，请联系管理员");
  }
  const provided = bearerToken(request);
  if (provided) {
    if (await sameSecret(provided, env.ADMIN_TOKEN)) {
      if (diag) {
        diag.authorized = true;
        diag.addSpan("auth", performance.now() - t0, "bearer");
      }
      return { authMode: "bearer", principal: "admin", tokenRow: null };
    }
    if (provided.startsWith("tcd_")) {
      const hash = await sha256Hex(provided);
      const tokenRow = await db
        .prepare("SELECT * FROM api_tokens WHERE token_hash = ?1 LIMIT 1")
        .bind(hash)
        .first();
      if (tokenRow && tokenRow.status === "active" && Boolean(tokenRow.client_access)) {
        touchDeviceTokenLastUsed(db, tokenRow, ctx);
        if (diag) {
          diag.authorized = true;
          diag.addSpan("auth", performance.now() - t0, "device_token");
        }
        return {
          authMode: "bearer",
          principal: "device",
          tokenRow
        };
      }
    }
    throw new HttpError(401, "管理员密钥不正确");
  }
  const rawCookie = readCookie(request, sessionCookieName);
  if (!rawCookie) throw new HttpError(401, "请输入管理员密钥");
  const verified = await verifySessionToken(rawCookie, env.ADMIN_TOKEN, db);
  if (!verified) throw new HttpError(401, "登录已过期，请重新登录");
  const isSafeMethod = request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS";
  assertCookieSameOrigin(request, url, { requireExplicitOrigin: !isSafeMethod });
  if (diag) {
    diag.authorized = true;
    diag.addSpan("auth", performance.now() - t0, "cookie");
  }
  return { authMode: "cookie", principal: "admin", sessionVersion: verified.version, tokenRow: null };
}

function validateConfig(value) {
  const title = value?.title?.trim?.();
  const description = value?.description?.trim?.();
  const maxUploadMiB = value?.maxUploadMiB;
  if (!title || title.length > 60 || typeof description !== "string" || description.length > 200 ||
      !Number.isInteger(maxUploadMiB) || maxUploadMiB < 1 || maxUploadMiB > 20) {
    throw new HttpError(400, "请填写站点名称，上传限制须为 1–20 MiB");
  }
  if (value?.mediaEdgeCache !== undefined && typeof value.mediaEdgeCache !== "boolean") {
    throw new HttpError(400, "无效的媒体边缘缓存设置");
  }
  return { title, description, maxUploadMiB, mediaEdgeCache: Boolean(value?.mediaEdgeCache) };
}

function shouldEdgeCachePublicMedia(env, config, isImage) {
  if (isImage) return true;
  if (config?.mediaEdgeCache) return true;
  const rawEnv = String(env?.MEDIA_EDGE_CACHE ?? "").trim().toLowerCase();
  return rawEnv === "1" || rawEnv === "true";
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

function isClientOnlyEntry(item) {
  return (item?.storage_mode ?? "direct") !== "direct";
}

function parseJsonColumn(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function bumpSyncSeqStmt(db) {
  return db.prepare("UPDATE sync_meta SET value = value + 1 WHERE key = 'entries_seq'");
}

async function bodyJson(request, maxBytes = 8192) {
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
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new Error();
      }
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } catch {
    throw new HttpError(400, `请求必须是有效的 JSON，且不超过 ${Math.round(maxBytes / 1024)} KiB`);
  }
}

const systemJunkExact = new Set([
  ".ds_store", "thumbs.db", "ehthumbs.db", "ehthumbs_vista.db", "desktop.ini",
  ".localized", ".spotlight-v100", ".trashes", ".fseventsd", ".temporaryitems", ".apdisk"
]);
const systemJunkPrefix = /^(?:\._|~\$|\.~lock\.)/i;

function isSystemJunkName(name) {
  const trimmed = String(name ?? "").trim();
  return systemJunkExact.has(trimmed.toLowerCase()) || systemJunkPrefix.test(trimmed);
}

function validName(value) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 180 ||
      /[\u0000-\u001f\u007f/\\]/.test(value) || [".", ".."].includes(value.trim())) {
    throw new HttpError(400, "名称须为 1–180 字符，且不能包含路径分隔符");
  }
  return value.trim();
}

function assertAllowedEntryName(value) {
  const name = validName(value);
  if (isSystemJunkName(name)) {
    throw new HttpError(403, "已拦截系统垃圾文件，禁止创建或上传");
  }
  return name;
}

const RAW_STMT = Symbol("rawStmt");
const wrappedDatabases = new WeakMap();
const bootstrapPromises = new WeakMap();

const API_TOKENS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS api_tokens (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('none', 'image', 'all')) DEFAULT 'image',
    webdav_access TEXT NOT NULL CHECK (webdav_access IN ('none', 'read', 'readwrite')) DEFAULT 'none',
    client_access INTEGER NOT NULL DEFAULT 0,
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
  )`;
const API_TOKENS_INDEX_SQL = "CREATE INDEX IF NOT EXISTS api_tokens_status ON api_tokens(status, created_at DESC)";

const BASELINE_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS entries (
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
    allow_upload INTEGER NOT NULL DEFAULT 0,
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
  )`,
  "CREATE INDEX IF NOT EXISTS entries_parent_active ON entries(parent_id, kind, created_at DESC, id) WHERE deleted_at IS NULL",
  "CREATE INDEX IF NOT EXISTS entries_parent_name_active ON entries(parent_id, name, created_at DESC, id) WHERE deleted_at IS NULL",
  "CREATE INDEX IF NOT EXISTS entries_folders_active ON entries(name COLLATE NOCASE, id) WHERE kind = 'folder' AND deleted_at IS NULL",
  "CREATE UNIQUE INDEX IF NOT EXISTS entries_share_code ON entries(share_code) WHERE share_code IS NOT NULL",
  "CREATE UNIQUE INDEX IF NOT EXISTS entries_image_code ON entries(image_code) WHERE image_code IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS entries_sync_seq ON entries(sync_seq, id)",
  `CREATE TABLE IF NOT EXISTS folder_file_links (
    folder_code TEXT NOT NULL,
    file_id TEXT NOT NULL,
    code TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(9)))),
    PRIMARY KEY (folder_code, file_id)
  )`,
  API_TOKENS_TABLE_SQL,
  API_TOKENS_INDEX_SQL,
  `CREATE TABLE IF NOT EXISTS sync_meta (
    key TEXT PRIMARY KEY,
    value INTEGER NOT NULL
  )`,
  "INSERT OR IGNORE INTO sync_meta (key, value) VALUES ('entries_seq', 1)",
  "UPDATE sync_meta SET value = MAX(value, COALESCE((SELECT MAX(sync_seq) FROM entries), 1)) WHERE key = 'entries_seq'"
];

const ENTRY_INCREMENTAL_COLUMNS = [
  ["telegram_chat_id", "TEXT"],
  ["share_expires_at", "TEXT"],
  ["share_code", "TEXT"],
  ["allow_upload", "INTEGER NOT NULL DEFAULT 0"],
  ["image_host", "INTEGER NOT NULL DEFAULT 0"],
  ["image_code", "TEXT"],
  ["referer_allowlist", "TEXT"],
  ["image_blocked", "INTEGER NOT NULL DEFAULT 0"],
  ["image_views", "INTEGER NOT NULL DEFAULT 0"],
  ["image_last_viewed_at", "TEXT"],
  ["storage_mode", "TEXT NOT NULL DEFAULT 'direct'"],
  ["storage_meta", "TEXT"],
  ["sync_seq", "INTEGER NOT NULL DEFAULT 1"]
];

const TOKEN_INCREMENTAL_COLUMNS = [
  ["client_access", "INTEGER NOT NULL DEFAULT 0"]
];

function isMissingSchemaError(error) {
  const msg = error?.message ?? "";
  return (
    /no such table:\s*(?:entries|folder_file_links|api_tokens|sync_meta)\b/i.test(msg) ||
    /no such column:\s*(?:\w+\.)?(?:telegram_chat_id|share_expires_at|share_code|allow_upload|image_host|image_code|referer_allowlist|image_blocked|image_views|image_last_viewed_at|storage_mode|storage_meta|sync_seq|webdav_access|client_access)\b/i.test(msg) ||
    /table\s+(?:entries|api_tokens)\s+has no column named\s+\w+/i.test(msg)
  );
}

async function migrateLegacyApiTokens(rawDb) {
  const cols = "id, name, token_hash, token_prefix, scope, default_folder_id, status, upload_count, total_bytes, daily_date, daily_upload_count, daily_bytes, daily_max_count, daily_max_bytes, last_used_at, created_at, revoked_at";
  await rawDb.batch([
    rawDb.prepare("PRAGMA defer_foreign_keys = ON"),
    rawDb.prepare(API_TOKENS_TABLE_SQL.replace("CREATE TABLE IF NOT EXISTS api_tokens", "CREATE TABLE IF NOT EXISTS api_tokens_v2")),
    rawDb.prepare(`INSERT INTO api_tokens_v2 (${cols}, webdav_access) SELECT ${cols}, 'none' FROM api_tokens`),
    rawDb.prepare("DROP TABLE api_tokens"),
    rawDb.prepare("ALTER TABLE api_tokens_v2 RENAME TO api_tokens"),
    rawDb.prepare(API_TOKENS_INDEX_SQL)
  ]);
}

async function upgradeExistingDatabase(rawDb) {
  const { results: entryCols } = await rawDb.prepare("PRAGMA table_info(entries)").all();
  if (!entryCols.length) {
    await rawDb.batch(BASELINE_SCHEMA_STATEMENTS.map((sql) => rawDb.prepare(sql)));
    return;
  }
  const existingCols = new Set(entryCols.map((col) => col.name));
  for (const [column, definition] of ENTRY_INCREMENTAL_COLUMNS) {
    if (existingCols.has(column)) continue;
    try {
      await rawDb.prepare(`ALTER TABLE entries ADD COLUMN ${column} ${definition}`).run();
    } catch (err) {
      if (!/duplicate column name/i.test(err?.message ?? "")) throw err;
    }
  }
  await rawDb.batch(BASELINE_SCHEMA_STATEMENTS.slice(1).map((sql) => rawDb.prepare(sql)));
  const tokenMeta = await rawDb.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'api_tokens'").first();
  const tokenSql = tokenMeta?.sql ?? "";
  if (tokenSql && (!tokenSql.includes("webdav_access") || !tokenSql.includes("'none'"))) {
    await migrateLegacyApiTokens(rawDb);
  }
  const { results: tokenCols } = await rawDb.prepare("PRAGMA table_info(api_tokens)").all();
  const existingTokenCols = new Set(tokenCols.map((col) => col.name));
  for (const [column, definition] of TOKEN_INCREMENTAL_COLUMNS) {
    if (existingTokenCols.has(column)) continue;
    try {
      await rawDb.prepare(`ALTER TABLE api_tokens ADD COLUMN ${column} ${definition}`).run();
    } catch (err) {
      if (!/duplicate column name/i.test(err?.message ?? "")) throw err;
    }
  }
}

function ensureDatabaseSchema(rawDb) {
  let pending = bootstrapPromises.get(rawDb);
  if (!pending) {
    pending = upgradeExistingDatabase(rawDb)
      .finally(() => bootstrapPromises.delete(rawDb));
    bootstrapPromises.set(rawDb, pending);
  }
  return pending;
}

async function runWithSchemaFallback(rawDb, execute) {
  try {
    return await execute();
  } catch (error) {
    if (!isMissingSchemaError(error)) throw error;
    await ensureDatabaseSchema(rawDb);
    return execute();
  }
}

function wrapStatement(rawDb, buildRawStmt) {
  return {
    get [RAW_STMT]() {
      return buildRawStmt();
    },
    bind(...values) {
      return wrapStatement(rawDb, () => buildRawStmt().bind(...values));
    },
    first(...args) {
      return runWithSchemaFallback(rawDb, () => buildRawStmt().first(...args));
    },
    all(...args) {
      return runWithSchemaFallback(rawDb, () => buildRawStmt().all(...args));
    },
    run(...args) {
      return runWithSchemaFallback(rawDb, () => buildRawStmt().run(...args));
    },
    raw(...args) {
      return runWithSchemaFallback(rawDb, () => buildRawStmt().raw(...args));
    }
  };
}

function wrapStmtWithDiag(stmt, diag) {
  const timed = async (fn) => {
    const t0 = performance.now();
    try {
      return await fn();
    } finally {
      diag.d1Ms += performance.now() - t0;
      diag.d1Calls += 1;
    }
  };
  return {
    get [RAW_STMT]() {
      return stmt[RAW_STMT] ?? stmt;
    },
    bind(...values) {
      return wrapStmtWithDiag(stmt.bind(...values), diag);
    },
    first(...args) {
      return timed(() => stmt.first(...args));
    },
    all(...args) {
      return timed(() => stmt.all(...args));
    },
    run(...args) {
      return timed(() => stmt.run(...args));
    },
    raw(...args) {
      return timed(() => stmt.raw(...args));
    }
  };
}

function database(env) {
  const rawDb = env.DB;
  if (!rawDb) return rawDb;
  let wrapped = wrappedDatabases.get(rawDb);
  if (!wrapped) {
    wrapped = {
      prepare(sql) {
        return wrapStatement(rawDb, () => rawDb.prepare(sql));
      },
      batch(statements) {
        return runWithSchemaFallback(rawDb, () =>
          rawDb.batch(statements.map((stmt) => stmt?.[RAW_STMT] ?? stmt))
        );
      }
    };
    wrappedDatabases.set(rawDb, wrapped);
  }
  const diag = env?.__diag ?? null;
  if (!diag) return wrapped;
  return {
    prepare(sql) {
      return wrapStmtWithDiag(wrapped.prepare(sql), diag);
    },
    async batch(statements) {
      const t0 = performance.now();
      try {
        return await wrapped.batch(statements);
      } finally {
        diag.d1Ms += performance.now() - t0;
        diag.d1Calls += 1;
      }
    }
  };
}

const entrySort = new Map([
  ["name-asc", "name COLLATE NOCASE ASC"],
  ["name-desc", "name COLLATE NOCASE DESC"],
  ["size-asc", "size ASC, name COLLATE NOCASE ASC"],
  ["size-desc", "size DESC, name COLLATE NOCASE ASC"],
  ["created-asc", "created_at ASC"],
  ["created-desc", "created_at DESC"],
  ["views-desc", "(image_code IS NULL) ASC, image_views DESC, created_at DESC, name COLLATE NOCASE ASC"],
  ["views-asc", "(image_code IS NULL) ASC, image_views ASC, created_at DESC, name COLLATE NOCASE ASC"]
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
    entry.kind === "file" && Number(entry.size) > 0 && !entry.image_code && !isClientOnlyEntry(entry) &&
    Boolean(entryHostableMediaType(entry))
  );
  if (!candidates.length || knownInImageHost === false) return entries;
  let eligible = candidates;
  if (knownInImageHost === null) {
    const ids = JSON.stringify(candidates.map((entry) => entry.id));
    const { results } = await db.prepare(`SELECT item.id FROM entries item JOIN json_each(?1) ids ON item.id = ids.value
      WHERE item.parent_id IS NOT NULL AND item.storage_mode = 'direct' AND item.size > 0 AND item.image_code IS NULL AND ${hasImageHostAncestor("item.parent_id")}`).bind(ids).all();
    const allowed = new Set(results.map((row) => row.id));
    eligible = candidates.filter((entry) => allowed.has(entry.id));
  }
  if (!eligible.length) return entries;
  const [, ...batchResults] = await db.batch([
    bumpSyncSeqStmt(db),
    ...eligible.map((entry) =>
      db.prepare(`UPDATE entries SET image_code = ?1, sync_seq = ${currentSyncSeqExpr}
        WHERE id = ?2 AND storage_mode = 'direct' AND size > 0 AND image_code IS NULL RETURNING id, image_code`)
        .bind(newShareCode(), entry.id)
    )
  ]);
  const assigned = new Map();
  for (const { results } of batchResults) {
    if (results?.[0]?.image_code) assigned.set(results[0].id, results[0].image_code);
  }
  return entries.map((entry) => assigned.has(entry.id) ? { ...entry, image_code: assigned.get(entry.id) } : entry);
}

async function getFolderChain(db, folderId) {
  if (!folderId) return { exists: true, inImageHost: false, effectiveAllowlist: null, parentEffectiveAllowlist: null, folders: [] };
  const { results } = await db.prepare(`WITH RECURSIVE chain(id, parent_id, name, image_host, referer_allowlist, depth) AS (
      SELECT id, parent_id, name, image_host, referer_allowlist, 0 FROM entries
      WHERE id = ?1 AND kind = 'folder' AND deleted_at IS NULL
      UNION ALL
      SELECT e.id, e.parent_id, e.name, e.image_host, e.referer_allowlist, c.depth + 1
      FROM entries e JOIN chain c ON e.id = c.parent_id
      WHERE e.kind = 'folder' AND e.deleted_at IS NULL
    )
    SELECT id, parent_id, name, image_host, referer_allowlist FROM chain ORDER BY depth DESC`).bind(folderId).all();
  if (!results.length) return { exists: false, inImageHost: false, effectiveAllowlist: null, parentEffectiveAllowlist: null, folders: [] };
  let effectiveAllowlist = null;
  let parentEffectiveAllowlist = null;
  for (let i = 0; i < results.length; i += 1) {
    if (i === results.length - 1) parentEffectiveAllowlist = effectiveAllowlist;
    effectiveAllowlist = intersectAllowlists(effectiveAllowlist, parseAllowlistColumn(results[i].referer_allowlist));
  }
  return {
    exists: true,
    inImageHost: results.some((row) => Boolean(row.image_host)),
    effectiveAllowlist,
    parentEffectiveAllowlist,
    folders: results
  };
}

const compactColumns = "id, parent_id, kind, name, mime, size, storage_mode, storage_meta, sync_seq, created_at";

function parsePageLimit(url, defaultLimit = 50, maxLimit = 200) {
  const raw = url.searchParams.get("limit");
  if (raw === null || raw === "") return defaultLimit;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return defaultLimit;
  return Math.min(maxLimit, parsed);
}

async function list(db, url) {
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 120);
  const tag = (url.searchParams.get("tag") ?? "").trim().slice(0, 24);
  const parent = url.searchParams.get("parent") || null;
  const filter = entryTypeFilter(url.searchParams.get("type"));
  const hasCriteria = Boolean(q || tag || filter.sql !== "1");
  const recursive = url.searchParams.get("recursive") === "1" && hasCriteria;
  const limit = parsePageLimit(url, 50, 200);
  const compact = url.searchParams.get("compact") === "1";
  let offset = Math.max(0, Math.min(1000000, Number.parseInt(url.searchParams.get("offset"), 10) || 0));
  const focus = url.searchParams.get("focus");
  const order = entrySort.get(url.searchParams.get("sort")) ?? entrySort.get("created-desc");
  const ctePrefix = recursive && parent
    ? `WITH RECURSIVE scope_folders(id) AS (
        SELECT id FROM entries WHERE id = ? AND kind = 'folder' AND deleted_at IS NULL
        UNION
        SELECT e.id FROM entries e JOIN scope_folders s ON e.parent_id = s.id
        WHERE e.kind = 'folder' AND e.deleted_at IS NULL
      ) `
    : "";
  const conditions = ["deleted_at IS NULL"];
  const parameters = [];
  if (recursive && parent) {
    parameters.push(parent);
    conditions.push("parent_id IN (SELECT id FROM scope_folders)");
  } else if (!recursive) {
    conditions.push("parent_id IS ?");
    parameters.push(parent);
  }
  if (q) {
    conditions.push("instr(lower(name), lower(?)) > 0");
    parameters.push(q);
  }
  if (tag) {
    conditions.push("EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)");
    parameters.push(tag);
  }
  conditions.push(filter.sql);
  parameters.push(...filter.values);
  const where = conditions.join(" AND ");
  const sortOrder = `kind DESC, ${order}, id`;
  if (focus) {
    const match = await db.prepare(`${ctePrefix}SELECT position FROM (
      SELECT id, row_number() OVER (ORDER BY ${sortOrder}) - 1 AS position
      FROM entries WHERE ${where}
    ) WHERE id = ?`).bind(...parameters, focus).first();
    if (!match) throw new HttpError(404, "文件已移动或删除，请重新打开链接管理");
    offset = Math.floor(match.position / limit) * limit;
  }
  if (compact) {
    const [{ results }, headRes] = await db.batch([
      db.prepare(
        `${ctePrefix}SELECT ${compactColumns} FROM entries WHERE ${where} ORDER BY ${sortOrder} LIMIT ? OFFSET ?`
      ).bind(...parameters, limit + 1, offset),
      db.prepare("SELECT value FROM sync_meta WHERE key = 'entries_seq'")
    ]);
    const headSeq = Number(headRes.results?.[0]?.value ?? 1);
    return json({
      entries: results.slice(0, limit).map((entry) => ({
        id: entry.id,
        parent_id: entry.parent_id ?? null,
        kind: entry.kind,
        name: entry.name,
        mime: entry.mime ?? null,
        size: entry.size ?? null,
        storage_mode: entry.storage_mode || "direct",
        storage_meta: parseJsonColumn(entry.storage_meta),
        sync_seq: Number(entry.sync_seq || 1),
        created_at: entry.created_at
      })),
      hasMore: results.length > limit,
      headSeq,
      ...(focus ? { offset } : {})
    });
  }
  const [{ results }, headRes] = await db.batch([
    db.prepare(
      `${ctePrefix}SELECT ${columns} FROM entries WHERE ${where} ORDER BY ${sortOrder} LIMIT ? OFFSET ?`
    ).bind(...parameters, limit + 1, offset),
    db.prepare("SELECT value FROM sync_meta WHERE key = 'entries_seq'")
  ]);
  const headSeq = Number(headRes.results?.[0]?.value ?? 1);
  const withFolderCodes = await addFolderEntryCodes(db, results.slice(0, limit));
  const entries = await ensureImageCodes(db, withFolderCodes, !recursive && !parent ? false : null);
  return json({
    entries: entries.map((entry) => ({
      ...entry,
      allow_upload: Boolean(entry.allow_upload),
      image_host: Boolean(entry.image_host),
      image_blocked: Boolean(entry.image_blocked),
      image_views: Number(entry.image_views || 0),
      referer_allowlist: parseAllowlistColumn(entry.referer_allowlist),
      storage_mode: entry.storage_mode || "direct",
      storage_meta: parseJsonColumn(entry.storage_meta),
      sync_seq: Number(entry.sync_seq || 1),
      tags: JSON.parse(entry.tags)
    })),
    hasMore: results.length > limit,
    headSeq,
    ...(focus ? { offset } : {})
  });
}

async function hasSiblingWithName(db, parent, name, excludeId = null) {
  const row = await db.prepare(
    `SELECT id FROM entries WHERE parent_id IS ?1 AND name = ?2 AND deleted_at IS NULL
     ${excludeId ? "AND id != ?3" : ""} LIMIT 1`
  ).bind(...(excludeId ? [parent, name, excludeId] : [parent, name])).first();
  return Boolean(row);
}

function splitNameExtension(name) {
  const dot = name.lastIndexOf(".");
  const hasExt = dot > 0 && dot < name.length - 1;
  return {
    stem: hasExt ? name.slice(0, dot) : name,
    ext: hasExt ? name.slice(dot) : ""
  };
}

function buildNumberedName(name, index) {
  const { stem, ext } = splitNameExtension(name);
  const suffix = ` (${index})`;
  const budget = Math.max(1, 180 - suffix.length - ext.length);
  return `${stem.slice(0, budget)}${suffix}${ext}`.slice(0, 180);
}

async function resolveUniqueUploadName(db, parent, desiredName) {
  if (!await hasSiblingWithName(db, parent, desiredName)) return desiredName;
  const { stem, ext } = splitNameExtension(desiredName);
  const prefixBudget = Math.min(160, Math.max(1, 172 - ext.length));
  const prefix = stem.slice(0, prefixBudget).replace(/[\\%_]/g, "\\$&");
  const { results } = await db.prepare(
    `SELECT name FROM entries WHERE parent_id IS ?1 AND deleted_at IS NULL
     AND (name = ?2 OR name LIKE ?3 ESCAPE '\\')`
  ).bind(parent, desiredName, `${prefix}%`).all();
  const taken = new Set(results.map((r) => r.name));
  if (!taken.has(desiredName)) return desiredName;
  for (let i = 1; i < 10000; i += 1) {
    const candidate = buildNumberedName(desiredName, i);
    if (!taken.has(candidate)) return candidate;
  }
  return buildNumberedName(desiredName, crypto.randomUUID().slice(0, 6));
}

async function createEntry(db, { parent, kind, name, mime = null, size = null, fileId = null, messageId = null, chatId = null, inboxCode = null, imageHost = false, imageCode = null, tags = [], refererAllowlist = null, storageMode = "direct", storageMeta = null, origin = null }) {
  name = assertAllowedEntryName(name);
  const id = crypto.randomUUID();
  const allowlistJson = refererAllowlist === null ? null : JSON.stringify(refererAllowlist);
  const metaJson = storageMeta === null || storageMeta === undefined ? null : (typeof storageMeta === "string" ? storageMeta : JSON.stringify(storageMeta));
  const insert = db.prepare(`INSERT INTO entries
    (id, parent_id, kind, name, mime, size, telegram_file_id, telegram_message_id, telegram_chat_id, tags, image_host, image_code, referer_allowlist, storage_mode, storage_meta, sync_seq)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?13, ?11, ?12, ?14, ?15, ?16, ${currentSyncSeqExpr}
    WHERE (?2 IS NULL OR EXISTS (
      SELECT 1 FROM entries WHERE id = ?2 AND kind = 'folder' AND deleted_at IS NULL
      AND (?10 IS NULL OR ${hasSharedAncestor("?2", "?10")})
    ))
    AND NOT EXISTS (
      SELECT 1 FROM entries WHERE parent_id IS ?2 AND name = ?4 AND deleted_at IS NULL
    )`)
    .bind(id, parent, kind, name, mime, size, fileId, messageId, chatId, inboxCode, Number(Boolean(imageHost)), imageCode, JSON.stringify(tags), allowlistJson, storageMode, metaJson);
  if (inboxCode && kind === "folder") {
    const [, , { results }] = await db.batch([
      bumpSyncSeqStmt(db),
      insert,
      db.prepare(`INSERT INTO folder_file_links (folder_code, file_id)
        SELECT ?1, id FROM entries WHERE id = ?2 RETURNING code`).bind(inboxCode, id)
    ]);
    if (!results.length) {
      if (await hasSiblingWithName(db, parent, name)) throw new HttpError(409, "同目录下已存在同名项目");
      throw new HttpError(404, "收件链接已失效");
    }
    return json({ id, folder_code: results[0].code }, 201);
  }
  const [, result] = await db.batch([bumpSyncSeqStmt(db), insert]);
  if (!result.meta.changes) {
    if (await hasSiblingWithName(db, parent, name)) throw new HttpError(409, "同目录下已存在同名项目");
    throw new HttpError(404, inboxCode ? "收件链接已失效" : "目录已不存在");
  }
  return json({
    id,
    parent_id: parent ?? null,
    name,
    tags,
    storage_mode: storageMode,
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
  const diag = env?.__diag ?? null;
  const t0 = diag ? performance.now() : 0;
  let response;
  let data;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(25000)
    });
    data = await response.json();
  } catch (err) {
    if (diag) diag.addSpan(`tg_${method}`, performance.now() - t0, "ERR");
    console.error(JSON.stringify({
      message: "telegram_fetch_failed",
      method,
      error: err instanceof Error ? err.message : String(err)
    }));
    throw new HttpError(502, "文件服务连接失败，请稍后重试");
  }
  if (response.status === 429) {
    const seconds = data?.parameters?.retry_after;
    const validSeconds = Number.isSafeInteger(seconds) && seconds > 0;
    if (diag) diag.addSpan(`tg_${method}`, performance.now() - t0, validSeconds ? `429_${seconds}s` : "429");
    console.error(JSON.stringify({ message: "telegram_rate_limited", method, retry_after: validSeconds ? seconds : null }));
    throw new HttpError(
      429,
      validSeconds ? "文件操作过于频繁，请在 " + seconds + " 秒后重试" : "文件操作过于频繁，请稍后重试",
      undefined,
      validSeconds ? { "Retry-After": String(seconds) } : undefined
    );
  }
  if (!response.ok || !data?.ok) {
    if (diag) diag.addSpan(`tg_${method}`, performance.now() - t0, `HTTP_${response.status}`);
    console.error(JSON.stringify({
      message: "telegram_api_error",
      method,
      status: response.status,
      description: data?.description ?? null
    }));
    throw new HttpError(502, "文件操作失败，请稍后重试");
  }
  if (diag && method !== "getFile") {
    diag.addSpan(`tg_${method}`, performance.now() - t0);
  }
  return data.result;
}

async function saveTelegramFile(db, env, { blob = null, chunks = null, size, contentType, name, parent, inboxCode = null, inImageHost = false, requireImage = false, tags = [], tokenRow = null, createdFolders = 0, origin = null, mediaMeta = null, mediaThumb = null }) {
  if (!size) throw new HttpError(400, "请选择非空文件");
  precheckTokenDailyQuota(tokenRow, size);
  const mustBeMedia = Boolean(inImageHost || requireImage);
  if (mustBeMedia && name && !isHostableMediaFileName(name)) {
    throw new HttpError(400, "图床目录仅支持上传图片、音视频或配套字幕歌词文件");
  }
  const companionExt = mustBeMedia ? String(name ?? "").toLowerCase().match(/\.(lrc|srt|vtt|ass|ssa)$/)?.[1] : null;
  if (companionExt) {
    const maxTrackBytes = companionExt === "lrc" ? maxCompanionLyricsBytes : maxCompanionSubtitleBytes;
    if (size > maxTrackBytes) {
      throw new HttpError(413, companionExt === "lrc" ? "歌词文件不能超过 1 MiB" : "字幕文件不能超过 8 MiB");
    }
  }
  const sampleLen = companionExt ? 512 : 64;
  const headerChunks = chunks ?? [new Uint8Array(await blob.slice(0, sampleLen).arrayBuffer())];
  const detectedMime = mustBeMedia
    ? detectHostableMediaMime(headerChunks, name, contentType, size)
    : detectImageMime(headerChunks);
  if (mustBeMedia && !detectedMime) {
    throw new HttpError(400, "图床目录仅支持上传图片、音视频或配套字幕歌词文件");
  }
  const normType = String(contentType ?? "").split(";")[0].trim().toLowerCase();
  const mime = detectedMime ?? (hostableMediaTypes.has(normType) ? normType : "application/octet-stream");
  if (!name) {
    const prefix = mime.startsWith("video/") ? "video" : mime.startsWith("audio/") ? "audio" : "image";
    name = `${prefix}-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomUUID().slice(0, 6)}.${imageExtension("", mime)}`;
  }
  const baseName = assertAllowedEntryName(name);
  let savedName = await resolveUniqueUploadName(db, parent, baseName);
  const form = new FormData();
  form.set("chat_id", env.TELEGRAM_STORAGE_CHAT_ID);
  form.set("disable_content_type_detection", "true");
  const documentBlob = blob
    ? (blob.type === mime ? blob : blob.slice(0, blob.size, mime))
    : new Blob(chunks, { type: mime });
  form.set("document", documentBlob, savedName);
  if (mediaThumb && !imageTypes.has(mime) && !companionTrackTypes.has(mime)) {
    form.set("thumbnail", new Blob([mediaThumb], { type: "image/jpeg" }), "thumb.jpg");
  }
  const message = await telegram(env, "sendDocument", form);
  if (!message.document?.file_id) throw new HttpError(502, "文件保存失败，请稍后重试");
  const messageId = String(message.message_id);
  const chatId = String(message.chat?.id ?? env.TELEGRAM_STORAGE_CHAT_ID);
  const thumbFileId = message.document?.thumbnail?.file_id ?? message.document?.thumb?.file_id ?? null;
  const cleanMedia = sanitizeMediaMeta(
    mediaMeta || thumbFileId
      ? { ...(mediaMeta ?? {}), ...(thumbFileId ? { has_thumb: true } : {}) }
      : null
  );
  const storageMeta = (cleanMedia || thumbFileId)
    ? {
        ...(cleanMedia ? { media: cleanMedia } : {}),
        ...(thumbFileId ? { thumb_file_id: thumbFileId } : {})
      }
    : null;
  const imageCode = mustBeMedia && hostableMediaTypes.has(mime) ? newShareCode() : null;
  let created;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      created = await createEntry(db, {
        parent, kind: "file", name: savedName, mime, size, fileId: message.document.file_id,
        messageId, chatId, inboxCode, imageCode, tags, storageMeta, origin
      });
      break;
    } catch (error) {
      if (error instanceof HttpError && error.status === 409 && attempt < 3) {
        savedName = await resolveUniqueUploadName(db, parent, baseName);
        continue;
      }
      await telegram(env, "deleteMessage", new URLSearchParams({ chat_id: chatId, message_id: messageId })).catch(() => {});
      throw error;
    }
  }
  if (tokenRow) {
    const recorded = await recordTokenUpload(db, tokenRow, size);
    if (!recorded) {
      const payload = await created.json();
      await db.batch([
        bumpSyncSeqStmt(db),
        db.prepare(`UPDATE entries SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), sync_seq = ${currentSyncSeqExpr} WHERE id = ?1`).bind(payload.id)
      ]).catch(() => {});
      await telegram(env, "deleteMessage", new URLSearchParams({ chat_id: chatId, message_id: messageId })).catch(() => {});
      throw new HttpError(429, "该上传凭证今日上传额度已满或已被作废");
    }
    if (createdFolders) {
      const payload = await created.json();
      return json({ ...payload, created_folders: createdFolders }, 201);
    }
  } else if (createdFolders) {
    const payload = await created.json();
    return json({ ...payload, created_folders: createdFolders }, 201);
  }
  return created;
}

async function inspectTargetFolder(db, parent) {
  if (!parent) return { exists: true, inImageHost: false };
  const row = await db.prepare(
    `SELECT ${hasImageHostAncestor("?1")} AS in_image_host FROM entries WHERE id = ?1 AND kind = 'folder' AND deleted_at IS NULL`
  ).bind(parent).first();
  return row ? { exists: true, inImageHost: Boolean(row.in_image_host) } : { exists: false, inImageHost: false };
}

async function upload(request, db, env, { name, parent, inboxCode, maxUploadMiB, requireImage = false, allowAutoName = false, tags = [], tokenRow = null, subpath = "", allowCreateSubfolders = false, deferredFolderResolver = null, createdFolders = 0, origin = null }) {
  if (!allowAutoName || name) name = assertAllowedEntryName(name);
  maxUploadMiB ??= (await getConfig(env)).maxUploadMiB;
  const limit = maxUploadMiB * MiB;
  const tooLarge = () => new HttpError(413, `文件不能超过 ${maxUploadMiB} MiB`);
  const contentLength = Number(request.headers.get("Content-Length"));
  if (contentLength > limit) throw tooLarge();
  precheckTokenDailyQuota(tokenRow, Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0);
  if (!/^-?\d+$/.test(env.TELEGRAM_STORAGE_CHAT_ID ?? "")) {
    throw new HttpError(503, "文件服务暂不可用，请联系管理员");
  }
  const baseTarget = await inspectTargetFolder(db, parent);
  if (!baseTarget.exists) throw new HttpError(404, "目录已不存在");
  if (subpath) {
    await resolveSubpath(db, parent, subpath, { allowCreate: allowCreateSubfolders, dryRun: true });
  } else if (requireImage && !baseTarget.inImageHost) {
    throw new HttpError(403, "目标目录未开启图床权限");
  }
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
  if (!size) throw new HttpError(400, "请选择非空文件");
  const reqContentType = request.headers.get("Content-Type");
  const mustBeMediaEarly = requireImage || Boolean(baseTarget.inImageHost);
  const validateTrackCap = (fileName, byteSize) => {
    const cExt = String(fileName ?? "").toLowerCase().match(/\.(lrc|srt|vtt|ass|ssa)$/)?.[1];
    if (!cExt) return;
    const cap = cExt === "lrc" ? maxCompanionLyricsBytes : maxCompanionSubtitleBytes;
    if (byteSize > cap) throw new HttpError(413, cExt === "lrc" ? "歌词文件不能超过 1 MiB" : "字幕文件不能超过 8 MiB");
  };
  if (mustBeMediaEarly) {
    if (name && !isHostableMediaFileName(name)) {
      throw new HttpError(400, "图床目录仅支持上传图片、音视频或配套字幕歌词文件");
    }
    validateTrackCap(name, size);
    if (!detectHostableMediaMime(chunks, name, reqContentType)) {
      throw new HttpError(400, "图床目录仅支持上传图片、音视频或配套字幕歌词文件");
    }
  }
  let targetParent = parent;
  let inImageHost = baseTarget.inImageHost;
  if (deferredFolderResolver) {
    const resolved = await deferredFolderResolver();
    targetParent = resolved.folderId;
    createdFolders += resolved.createdFolders;
    const target = await inspectTargetFolder(db, targetParent);
    if (!target.exists) throw new HttpError(404, "目录已不存在");
    inImageHost = target.inImageHost;
  } else if (subpath) {
    const resolved = await resolveSubpath(db, parent, subpath, { allowCreate: allowCreateSubfolders });
    targetParent = resolved.folderId;
    createdFolders += resolved.createdFolders;
    const target = await inspectTargetFolder(db, targetParent);
    if (!target.exists) throw new HttpError(404, "目录已不存在");
    inImageHost = target.inImageHost;
  }
  if (requireImage && !inImageHost) throw new HttpError(403, "目标目录未开启图床权限");
  if (inImageHost && !mustBeMediaEarly) {
    if (name && !isHostableMediaFileName(name)) {
      throw new HttpError(400, "图床目录仅支持上传图片、音视频或配套字幕歌词文件");
    }
    validateTrackCap(name, size);
    if (!detectHostableMediaMime(chunks, name, reqContentType)) {
      throw new HttpError(400, "图床目录仅支持上传图片、音视频或配套字幕歌词文件");
    }
  }
  return saveTelegramFile(db, env, {
    chunks,
    size,
    contentType: reqContentType,
    name,
    parent: targetParent,
    inboxCode: inboxCode ?? null,
    inImageHost,
    requireImage: requireImage || Boolean(inImageHost),
    tags,
    tokenRow,
    createdFolders,
    origin,
    mediaMeta: decodeMediaMetaHeader(request),
    mediaThumb: decodeMediaThumbHeader(request)
  });
}

function validTelegramFilePath(filePath) {
  return typeof filePath === "string" && /^[\w./-]+$/.test(filePath) && !filePath.split("/").includes("..");
}

async function resolveTelegramFilePath(env, fileId, forceRefresh = false) {
  const diag = env?.__diag ?? null;
  const t0 = diag ? performance.now() : 0;
  const now = Date.now();
  if (!forceRefresh) {
    const cached = filePathCache.get(fileId);
    if (cached) {
      if (cached.expiresAt > now) {
        filePathCache.delete(fileId);
        filePathCache.set(fileId, cached);
        if (diag) diag.addSpan("tg_path", performance.now() - t0, "HIT");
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
  if (diag) diag.addSpan("tg_path", performance.now() - t0, forceRefresh ? "REFRESH" : "MISS");
  return file.file_path;
}

function parseSingleByteRange(rawRange, knownSize) {
  if (!rawRange) return { type: "none" };
  const trimmed = rawRange.trim();
  if (!/^bytes=/i.test(trimmed)) return { type: "none" };
  if (trimmed.includes(",")) return { type: "ignore" };
  const match = trimmed.match(/^bytes=(\d*)-(\d*)$/i);
  if (!match) return { type: "unsatisfiable" };
  const [, startStr, endStr] = match;
  if (startStr === "" && endStr === "") return { type: "unsatisfiable" };
  if (startStr === "") {
    const suffixLen = Number(endStr);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) return { type: "unsatisfiable" };
    if (knownSize === 0) return { type: "unsatisfiable" };
    return { type: "valid", header: `bytes=-${suffixLen}` };
  }
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0) return { type: "unsatisfiable" };
  if (endStr !== "") {
    const end = Number(endStr);
    if (!Number.isSafeInteger(end) || end < start) return { type: "unsatisfiable" };
  }
  if (Number.isSafeInteger(knownSize) && knownSize >= 0 && start >= knownSize) {
    return { type: "unsatisfiable" };
  }
  return { type: "valid", header: trimmed };
}

function resolveByteRangeBounds(rangeHeader, totalSize) {
  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) return null;
  const match = String(rangeHeader ?? "").trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!match) return null;
  const [, startStr, endStr] = match;
  if (startStr === "") {
    const suffixLen = Number(endStr);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) return null;
    const len = Math.min(suffixLen, totalSize);
    return { start: totalSize - len, end: totalSize - 1 };
  }
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return null;
  const end = endStr === "" ? totalSize - 1 : Math.min(Number(endStr), totalSize - 1);
  if (!Number.isSafeInteger(end) || end < start) return null;
  return { start, end };
}

function sliceReadableStream(stream, start, end) {
  const reader = stream.getReader();
  let offset = 0;
  return new ReadableStream({
    async pull(controller) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        const chunkStart = offset;
        const chunkEnd = offset + value.byteLength - 1;
        offset += value.byteLength;
        if (chunkEnd < start) continue;
        const sliceFrom = Math.max(0, start - chunkStart);
        const sliceTo = Math.min(value.byteLength, end - chunkStart + 1);
        if (sliceTo > sliceFrom) {
          controller.enqueue(value.subarray(sliceFrom, sliceTo));
        }
        if (chunkEnd >= end) {
          controller.close();
          await reader.cancel().catch(() => {});
          return;
        }
        return;
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    }
  });
}

async function streamTelegramItem(request, env, item, { inlineType = null, publicCache = false, edgeCacheEnabled = true, ctx = null, cacheOrigin = null } = {}) {
  if (isClientOnlyEntry(item)) throw new HttpError(422, "该文件由本地客户端上传，请使用本地客户端下载或打开");
  const isZeroByteDirect = Number(item.size) === 0 && !item.telegram_file_id;
  if (!item.telegram_file_id && !isZeroByteDirect) throw new HttpError(404, "文件不存在或内容暂不可用");
  if (item.size > downloadLimit) throw new HttpError(413, "文件超过下载大小限制");
  const encodedName = encodeURIComponent(item.name.toWellFormed()).replace(/[!'()*]/g, (character) =>
    "%" + character.charCodeAt(0).toString(16).toUpperCase());
  const versionTag = item.sync_seq !== undefined && item.sync_seq !== null ? String(item.sync_seq) : String(item.size ?? 0);
  const etag = `"${item.id}-${versionTag}-${inlineType ? "i" : "a"}-${encodedName}"`;
  const isInlineAV = Boolean(inlineType && inlineMediaPrefix.test(inlineType));
  const useEdgeCache = Boolean(publicCache && edgeCacheEnabled && cacheOrigin && typeof caches !== "undefined");
  const baseHeaders = {
    "Content-Type": inlineType || "application/octet-stream",
    "X-File-Mime": hostableMediaTypes.has(item.mime) ? item.mime : "application/octet-stream",
    "Content-Disposition": `${inlineType ? "inline" : "attachment"}; filename*=UTF-8''${encodedName}`,
    "Cache-Control": isInlineAV ? (useEdgeCache ? "public, max-age=604800" : "private, max-age=1800") : "private, no-cache",
    "ETag": etag,
    ...(item._mediaMetaHdr ? { "X-Media-Meta": item._mediaMetaHdr } : {}),
    ...(publicCache ? {
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Expose-Headers": "Accept-Ranges, Content-Range, Content-Length, ETag, X-Media-Meta, X-Edge-Cache",
      "X-Edge-Cache": useEdgeCache ? "MISS" : "BYPASS"
    } : {
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Frame-Options": "SAMEORIGIN",
      "Vary": "Authorization, Cookie"
    }),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": publicCache ? "default-src 'none'; sandbox" : "default-src 'none'; sandbox; frame-ancestors 'self'"
  };
  const parsedRange = parseSingleByteRange(request.headers.get("Range"), Number.isSafeInteger(item.size) ? item.size : null);
  if (parsedRange.type === "unsatisfiable") {
    const crSize = Number.isSafeInteger(item.size) && item.size >= 0 ? String(item.size) : "*";
    return new Response(null, {
      status: 416,
      headers: {
        ...baseHeaders,
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes */${crSize}`,
        "Cache-Control": "no-store"
      }
    });
  }
  const upstreamHeaders = parsedRange.type === "valid" ? { Range: parsedRange.header } : undefined;
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (!upstreamHeaders && ifNoneMatch && ifNoneMatch.split(",").map((part) => part.trim()).includes(etag)) {
    return new Response(null, { status: 304, headers: baseHeaders });
  }
  if (isZeroByteDirect) {
    return new Response(request.method === "HEAD" ? null : new Uint8Array(0), {
      status: 200,
      headers: {
        ...baseHeaders,
        "Accept-Ranges": "bytes",
        "Content-Length": "0"
      }
    });
  }
  const diag = env?.__diag ?? null;
  const edgeCache = useEdgeCache ? caches.default : null;
  const cacheKey = edgeCache
    ? new Request(new URL(`/_internal_tg_cache/${encodeURIComponent(item.telegram_file_id)}`, cacheOrigin).href)
    : null;
  if (edgeCache && cacheKey) {
    const tCache = diag ? performance.now() : 0;
    const matchReq = upstreamHeaders
      ? new Request(cacheKey.url, { headers: { Range: parsedRange.header } })
      : cacheKey;
    const cached = await edgeCache.match(matchReq).catch(() => null);
    if (cached) {
      if (diag) diag.addSpan("edge_cache", performance.now() - tCache, "HIT");
      const headers = new Headers(baseHeaders);
      headers.set("Accept-Ranges", "bytes");
      headers.set("X-Edge-Cache", "HIT");
      if (cached.status === 416) {
        const cachedCR = cached.headers.get("Content-Range");
        await cached.body?.cancel().catch(() => {});
        const crSize = Number.isSafeInteger(item.size) && item.size >= 0 ? String(item.size) : "*";
        return new Response(null, {
          status: 416,
          headers: {
            ...baseHeaders,
            "Accept-Ranges": "bytes",
            "Content-Range": cachedCR || `bytes */${crSize}`,
            "Cache-Control": "no-store"
          }
        });
      }
      if (upstreamHeaders && cached.status === 206) {
        const cr = cached.headers.get("Content-Range");
        if (cr) headers.set("Content-Range", cr);
        const cl = cached.headers.get("Content-Length");
        if (cl) headers.set("Content-Length", cl);
        if (request.method === "HEAD") {
          await cached.body?.cancel().catch(() => {});
          return new Response(null, { status: 206, headers });
        }
        return new Response(cached.body, { status: 206, headers });
      }
      const cachedLen = Number(cached.headers.get("Content-Length"));
      const totalSize = Number.isSafeInteger(cachedLen) && cachedLen > 0
        ? cachedLen
        : (Number.isSafeInteger(item.size) && item.size > 0 ? item.size : null);
      if (upstreamHeaders && totalSize) {
        const bounds = resolveByteRangeBounds(parsedRange.header, totalSize);
        if (!bounds) {
          await cached.body?.cancel().catch(() => {});
          return new Response(null, {
            status: 416,
            headers: {
              ...baseHeaders,
              "Accept-Ranges": "bytes",
              "Content-Range": `bytes */${totalSize}`,
              "Cache-Control": "no-store"
            }
          });
        }
        headers.set("Content-Range", `bytes ${bounds.start}-${bounds.end}/${totalSize}`);
        headers.set("Content-Length", String(bounds.end - bounds.start + 1));
        if (request.method === "HEAD") {
          await cached.body?.cancel().catch(() => {});
          return new Response(null, { status: 206, headers });
        }
        return new Response(sliceReadableStream(cached.body, bounds.start, bounds.end), { status: 206, headers });
      }
      if (!upstreamHeaders) {
        const contentLength = cached.headers.get("Content-Length");
        if (contentLength) headers.set("Content-Length", contentLength);
        else if (Number.isSafeInteger(item.size) && item.size >= 0) headers.set("Content-Length", String(item.size));
        if (request.method === "HEAD") {
          await cached.body?.cancel().catch(() => {});
          return new Response(null, { status: 200, headers });
        }
        return new Response(cached.body, { status: 200, headers });
      }
      await cached.body?.cancel().catch(() => {});
    } else if (diag) {
      diag.addSpan("edge_cache", performance.now() - tCache, "MISS");
    }
  }
  const token = telegramToken(env);
  const hadCachedPath = filePathCache.has(item.telegram_file_id);
  let filePath = await resolveTelegramFilePath(env, item.telegram_file_id);
  const tUpstream = diag ? performance.now() : 0;
  let upstream = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`, {
    headers: upstreamHeaders,
    redirect: "manual"
  }).catch(() => null);
  if (diag) diag.addSpan("tg_ttfb", performance.now() - tUpstream, upstream ? String(upstream.status) : "ERR");
  if (upstream?.status === 416) {
    const upstreamCR = upstream.headers.get("Content-Range");
    await upstream.body?.cancel().catch(() => {});
    const crSize = Number.isSafeInteger(item.size) && item.size >= 0 ? String(item.size) : "*";
    return new Response(null, {
      status: 416,
      headers: {
        ...baseHeaders,
        "Accept-Ranges": "bytes",
        "Content-Range": upstreamCR || `bytes */${crSize}`,
        "Cache-Control": "no-store"
      }
    });
  }
  if (hadCachedPath && (!upstream || (!upstream.ok && upstream.status !== 206))) {
    await upstream?.body?.cancel().catch(() => {});
    filePathCache.delete(item.telegram_file_id);
    filePath = await resolveTelegramFilePath(env, item.telegram_file_id, true);
    const tRetry = diag ? performance.now() : 0;
    upstream = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`, {
      headers: upstreamHeaders,
      redirect: "manual"
    }).catch(() => null);
    if (diag) diag.addSpan("tg_retry", performance.now() - tRetry, upstream ? String(upstream.status) : "ERR");
    if (upstream?.status === 416) {
      const upstreamCR = upstream.headers.get("Content-Range");
      await upstream.body?.cancel().catch(() => {});
      const crSize = Number.isSafeInteger(item.size) && item.size >= 0 ? String(item.size) : "*";
      return new Response(null, {
        status: 416,
        headers: {
          ...baseHeaders,
          "Accept-Ranges": "bytes",
          "Content-Range": upstreamCR || `bytes */${crSize}`,
          "Cache-Control": "no-store"
        }
      });
    }
  }
  const validStatus = upstream?.status === 200 || (Boolean(upstreamHeaders) && upstream?.status === 206);
  if (!validStatus || !upstream.body) {
    await upstream?.body?.cancel().catch(() => {});
    throw new HttpError(502, "下载失败，请稍后重试");
  }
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
  if (request.method === "HEAD") {
    await upstream.body.cancel().catch(() => {});
    return new Response(null, { status: upstream.status, headers });
  }
  if (edgeCache && cacheKey && request.method === "GET") {
    const cacheHeaders = new Headers({
      "Content-Type": inlineType || "application/octet-stream",
      "Cache-Control": "public, max-age=604800"
    });
    if (upstream.status === 200) {
      const [clientBody, cacheBody] = upstream.body.tee();
      const contentLength = headers.get("Content-Length");
      if (contentLength) cacheHeaders.set("Content-Length", contentLength);
      const cachePut = edgeCache.put(cacheKey, new Response(cacheBody, { status: 200, headers: cacheHeaders })).catch(() => {});
      if (ctx?.waitUntil) ctx.waitUntil(cachePut);
      return new Response(clientBody, { status: 200, headers });
    }
    if (upstream.status === 206) {
      const crMatch = (headers.get("Content-Range") ?? "").match(/^bytes\s+0-(\d+)\/(\d+)$/i);
      const endByte = crMatch ? Number(crMatch[1]) : -1;
      const totalBytes = crMatch ? Number(crMatch[2]) : -1;
      if (totalBytes > 0 && endByte === totalBytes - 1) {
        const [clientBody, cacheBody] = upstream.body.tee();
        cacheHeaders.set("Content-Length", String(totalBytes));
        const cachePut = edgeCache.put(cacheKey, new Response(cacheBody, { status: 200, headers: cacheHeaders })).catch(() => {});
        if (ctx?.waitUntil) ctx.waitUntil(cachePut);
        return new Response(clientBody, { status: 206, headers });
      }
      const warmCache = (async () => {
        const fullResp = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`, { redirect: "manual" }).catch(() => null);
        if (!fullResp || fullResp.status !== 200 || !fullResp.body) {
          await fullResp?.body?.cancel().catch(() => {});
          return;
        }
        const fullLen = fullResp.headers.get("Content-Length") || (Number.isSafeInteger(item.size) && item.size > 0 ? String(item.size) : null);
        if (fullLen) cacheHeaders.set("Content-Length", fullLen);
        await edgeCache.put(cacheKey, new Response(fullResp.body, { status: 200, headers: cacheHeaders })).catch(() => {});
      })();
      if (ctx?.waitUntil) ctx.waitUntil(warmCache);
    }
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}

async function content(request, db, env, column, id, preview, inboxCode = null, allowMediaInline = false) {
  const expiry = column === "share_code" ? `AND ${activeShare}` : "";
  const scope = inboxCode ? `AND ${hasSharedAncestor("item.parent_id", "?2")}` : "";
  const item = await db.prepare(
    `SELECT id, name, mime, size, telegram_file_id, sync_seq, storage_mode, storage_meta FROM entries AS item
     WHERE ${column} = ?1 AND kind = 'file' AND deleted_at IS NULL ${expiry} ${scope}`
  ).bind(...(inboxCode ? [id, inboxCode] : [id])).first();
  if (!item) throw new HttpError(404, "文件不存在或链接已失效");
  const reqUrl = new URL(request.url);
  const type = (preview || allowMediaInline || reqUrl.searchParams.get("thumb") === "1") ? previewType(item) : undefined;
  if (reqUrl.searchParams.get("thumb") === "1") {
    const parsedMeta = parseJsonColumn(item.storage_meta);
    if (parsedMeta?.thumb_file_id && !isClientOnlyEntry(item)) {
      return streamTelegramItem(request, env, {
        ...item,
        id: `${item.id}-thumb`,
        mime: "image/jpeg",
        size: 0,
        telegram_file_id: parsedMeta.thumb_file_id
      }, { inlineType: "image/jpeg" });
    }
    if (!imageTypes.has(type)) {
      return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    }
  }
  const inlineType = (preview && imageTypes.has(type)) || (allowMediaInline && inlineMediaPrefix.test(type ?? "")) ? type : null;
  item._mediaMetaHdr = encodeMediaMetaHeader(item.storage_meta);
  return streamTelegramItem(request, env, item, { inlineType });
}

async function directImage(request, db, env, ctx, code, url) {
  const item = await db.prepare(
    "SELECT id, parent_id, name, mime, size, telegram_file_id, image_blocked, sync_seq, storage_mode, storage_meta FROM entries WHERE image_code = ?1 AND kind = 'file' AND deleted_at IS NULL LIMIT 1"
  ).bind(code).first();
  if (!item || !item.parent_id || isClientOnlyEntry(item)) throw new HttpError(404, "媒体不存在或外链已失效");
  const type = entryHostableMediaType(item);
  if (!type) throw new HttpError(404, "媒体不存在或外链已失效");
  const chain = await getFolderChain(db, item.parent_id);
  if (!chain.exists || !chain.inImageHost) throw new HttpError(404, "媒体不存在或外链已失效");
  if (item.image_blocked) throw new HttpError(403, "该媒体外链已被管理员阻断");
  if (chain.effectiveAllowlist !== null) {
    const secSite = request.headers.get("Sec-Fetch-Site");
    const referer = request.headers.get("Referer");
    let refererUrl = null;
    try {
      if (referer) refererUrl = new URL(referer);
    } catch {}
    const sameOrigin = secSite === "same-origin" || (refererUrl && refererUrl.origin === url.origin);
    if (!sameOrigin) {
      if (!refererUrl) throw new HttpError(403, "该目录已启用 Referer 白名单，禁止空来源访问");
      const hostname = refererUrl.hostname.toLowerCase();
      if (!allowlistMatchesHost(chain.effectiveAllowlist, hostname)) {
        throw new HttpError(403, "当前来源域名未被允许访问该图床外链");
      }
    }
  }
  if (url.searchParams.get("thumb") === "1") {
    const parsedMeta = parseJsonColumn(item.storage_meta);
    if (parsedMeta?.thumb_file_id) {
      return streamTelegramItem(request, env, {
        ...item,
        id: `${item.id}-thumb`,
        mime: "image/jpeg",
        size: 0,
        telegram_file_id: parsedMeta.thumb_file_id
      }, {
        inlineType: "image/jpeg",
        publicCache: true,
        edgeCacheEnabled: true,
        ctx,
        cacheOrigin: url.origin
      });
    }
    if (!imageTypes.has(type)) {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Cross-Origin-Resource-Policy": "cross-origin",
          "Cache-Control": "no-store"
        }
      });
    }
  }
  item._mediaMetaHdr = encodeMediaMetaHeader(item.storage_meta);
  const isImage = imageTypes.has(type);
  const config = isImage ? null : await getConfig(env);
  const edgeCacheEnabled = shouldEdgeCachePublicMedia(env, config, isImage);
  const response = await streamTelegramItem(request, env, item, {
    inlineType: directMediaContentType(type),
    publicCache: true,
    edgeCacheEnabled,
    ctx,
    cacheOrigin: url.origin
  });
  const rangeHeader = request.headers.get("Range");
  const isCountableGet = request.method === "GET" && (
    response.status === 200 ||
    (response.status === 206 && (!rangeHeader || /^bytes=0-\d*$/i.test(rangeHeader.trim())))
  );
  if (isCountableGet) {
    const recordView = db.prepare(
      "UPDATE entries SET image_views = image_views + 1, image_last_viewed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1"
    ).bind(item.id).run().catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(recordView);
    else await recordView;
  }
  return response;
}

async function assertSubtreeMediaOnly(db, folderId, errorMessage) {
  const { results: files } = await db.prepare(`WITH RECURSIVE sub(id, kind, name, mime, size, storage_mode) AS (
      SELECT id, kind, name, mime, size, storage_mode FROM entries WHERE id = ?1 AND deleted_at IS NULL
      UNION ALL
      SELECT e.id, e.kind, e.name, e.mime, e.size, e.storage_mode FROM entries e JOIN sub ON e.parent_id = sub.id
      WHERE sub.kind = 'folder' AND e.deleted_at IS NULL
    )
    SELECT id, kind, name, mime, size, storage_mode FROM sub WHERE kind = 'file'`).bind(folderId).all();
  for (const file of files) {
    if (!isAllowedInMediaHost(file) || Number(file.size) <= 0) {
      throw new HttpError(409, errorMessage);
    }
  }
}

async function moveEntry(db, id, parent) {
  if (parent !== null && (typeof parent !== "string" || !uuidPattern.test(parent))) {
    throw new HttpError(400, "目标目录无效");
  }
  const target = await db.prepare(
    "SELECT id, kind, name, mime, size, storage_mode FROM entries WHERE id = ?1 AND deleted_at IS NULL"
  ).bind(id).first();
  if (!target) throw new HttpError(404, "项目不存在");
  const parentChain = parent ? await getFolderChain(db, parent) : null;
  if (parent && !parentChain.exists) {
    throw new HttpError(409, "无法移动：目标目录已不存在");
  }
  if (parentChain?.inImageHost) {
    if (target.kind === "file") {
      if (!isAllowedInMediaHost(target) || Number(target.size) <= 0) {
        throw new HttpError(400, "图床目录仅允许存放图片、音频或视频媒体文件");
      }
    } else if (target.kind === "folder") {
      await assertSubtreeMediaOnly(db, id, "无法移动：该目录包含非媒体文件，图床目录仅允许存放图片、音频或视频");
    }
  }
  if (target.kind === "folder" && parent) {
    if (parentChain.effectiveAllowlist !== null) {
      const { results: subtree } = await db.prepare(`WITH RECURSIVE sub(id, kind, referer_allowlist) AS (
          SELECT id, kind, referer_allowlist FROM entries WHERE id = ?1 AND deleted_at IS NULL
          UNION ALL
          SELECT e.id, e.kind, e.referer_allowlist FROM entries e JOIN sub ON e.parent_id = sub.id
          WHERE e.kind = 'folder' AND e.deleted_at IS NULL
        )
        SELECT referer_allowlist FROM sub WHERE kind = 'folder' AND referer_allowlist IS NOT NULL`).bind(id).all();
      for (const row of subtree) {
        const list = parseAllowlistColumn(row.referer_allowlist);
        if (list !== null && !isAllowlistSubset(list, parentChain.effectiveAllowlist)) {
          throw new HttpError(409, "无法移动：该目录或子目录的 Referer 白名单超出了目标上级目录的允许范围");
        }
      }
    }
  }
  const [, { results: movedRows }] = await db.batch([
    bumpSyncSeqStmt(db),
    db.prepare(`WITH RECURSIVE ancestors(id, parent_id) AS (
      SELECT id, parent_id FROM entries WHERE id = ?1 AND kind = 'folder' AND deleted_at IS NULL
      UNION
      SELECT entries.id, entries.parent_id FROM entries JOIN ancestors ON entries.id = ancestors.parent_id
      WHERE entries.deleted_at IS NULL
    )
    UPDATE entries SET parent_id = ?1, sync_seq = ${currentSyncSeqExpr}
    WHERE id = ?2 AND deleted_at IS NULL AND (
      ?1 IS NULL OR (
        EXISTS (SELECT 1 FROM ancestors WHERE id = ?1)
        AND NOT EXISTS (SELECT 1 FROM ancestors WHERE id = ?2)
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM entries dup WHERE dup.parent_id IS ?1 AND dup.name = entries.name AND dup.deleted_at IS NULL AND dup.id != entries.id
    )
    RETURNING id`).bind(parent, id)
  ]);
  const moved = movedRows?.[0];
  if (!moved) {
    if (await hasSiblingWithName(db, parent, target.name, id)) {
      throw new HttpError(409, "目标目录已存在同名项目");
    }
    throw new HttpError(409, "无法移动：项目或目标目录已不存在，或者目标目录位于该项目内");
  }
  return json({ ok: true });
}

async function updateEntry(db, id, body, url) {
  if (body?.parent !== undefined) return moveEntry(db, id, body.parent);
  if (body?.share !== undefined) {
    if (typeof body.share !== "boolean") throw new HttpError(400, "无效的分享设置");
    if (body.image_host !== undefined && typeof body.image_host !== "boolean") {
      throw new HttpError(400, "无效的图床设置");
    }
    if (body.allow_upload !== undefined && typeof body.allow_upload !== "boolean") {
      throw new HttpError(400, "无效的访客上传设置");
    }
    if (body.image_host === true) {
      await assertSubtreeMediaOnly(db, id, "该目录包含非媒体文件，请先移出或清理后再开启图床");
    }
    const duration = body.duration;
    if (duration != null && !shareDurations.has(duration)) throw new HttpError(400, "无效的链接有效期");
    const expires = duration ? new Date(Date.now() + duration * 1000).toISOString() : null;
    const shareStatements = [
      bumpSyncSeqStmt(db),
      ...(body.share
        ? []
        : [
            db.prepare(
              "DELETE FROM folder_file_links WHERE folder_code IN (SELECT share_code FROM entries WHERE id = ?1 AND share_code IS NOT NULL)"
            ).bind(id)
          ]),
      db.prepare(`UPDATE entries
        SET share_code = CASE WHEN ?1 THEN coalesce(share_code, ?2) ELSE NULL END,
            share_expires_at = CASE WHEN NOT ?1 THEN NULL WHEN ?3 THEN ?4 ELSE share_expires_at END,
            image_host = CASE WHEN ?6 AND kind = 'folder' THEN ?7 ELSE image_host END,
            allow_upload = CASE
              WHEN kind != 'folder' OR NOT ?1 THEN 0
              WHEN (CASE WHEN ?6 THEN ?7 ELSE image_host END) = 1 THEN 0
              WHEN ?8 THEN ?9
              ELSE allow_upload
            END,
            sync_seq = ${currentSyncSeqExpr}
        WHERE id = ?5 AND deleted_at IS NULL RETURNING share_code, share_expires_at, allow_upload, image_host`)
        .bind(
          Number(body.share),
          newShareCode(),
          Number(duration !== undefined),
          expires,
          id,
          Number(body.image_host !== undefined),
          Number(Boolean(body.image_host)),
          Number(body.allow_upload !== undefined),
          Number(Boolean(body.allow_upload))
        )
    ];
    const shareBatchRes = await db.batch(shareStatements);
    const item = shareBatchRes[shareBatchRes.length - 1]?.results?.[0];
    if (!item) throw new HttpError(404, "项目不存在");
    return json({
      ...item,
      allow_upload: Boolean(item.allow_upload),
      image_host: Boolean(item.image_host)
    });
  }
  if (body?.image_host !== undefined) {
    if (typeof body.image_host !== "boolean") throw new HttpError(400, "无效的图床设置");
    if (body.image_host) {
      await assertSubtreeMediaOnly(db, id, "该目录包含非媒体文件，请先移出或清理后再开启图床");
    }
    const [, { results: [folder] }] = await db.batch([
      bumpSyncSeqStmt(db),
      db.prepare(
        `UPDATE entries
         SET image_host = ?1,
             allow_upload = CASE WHEN ?1 THEN 0 ELSE allow_upload END,
             sync_seq = ${currentSyncSeqExpr}
         WHERE id = ?2 AND kind = 'folder' AND deleted_at IS NULL RETURNING image_host, allow_upload`
      ).bind(Number(body.image_host), id)
    ]);
    if (!folder) throw new HttpError(404, "目录不存在");
    return json({
      image_host: Boolean(folder.image_host),
      allow_upload: Boolean(folder.allow_upload)
    });
  }
  if (body?.allow_upload !== undefined) {
    if (typeof body.allow_upload !== "boolean") throw new HttpError(400, "无效的访客上传设置");
    const [, { results: [folder] }] = await db.batch([
      bumpSyncSeqStmt(db),
      db.prepare(
        `UPDATE entries
         SET allow_upload = CASE WHEN image_host = 1 THEN 0 ELSE ?1 END,
             sync_seq = ${currentSyncSeqExpr}
         WHERE id = ?2 AND kind = 'folder' AND deleted_at IS NULL RETURNING allow_upload, image_host`
      ).bind(Number(body.allow_upload), id)
    ]);
    if (!folder) throw new HttpError(404, "目录不存在");
    return json({
      allow_upload: Boolean(folder.allow_upload),
      image_host: Boolean(folder.image_host)
    });
  }
  if (body?.referer_allowlist !== undefined) {
    const folder = await db.prepare(
      "SELECT id, parent_id FROM entries WHERE id = ?1 AND kind = 'folder' AND deleted_at IS NULL"
    ).bind(id).first();
    if (!folder) throw new HttpError(404, "目录不存在");
    const allowlist = normalizeRefererAllowlist(body.referer_allowlist);
    let effectiveBound = allowlist;
    if (folder.parent_id) {
      const parentChain = await getFolderChain(db, folder.parent_id);
      if (allowlist !== null && !isAllowlistSubset(allowlist, parentChain.effectiveAllowlist)) {
        throw new HttpError(400, "子目录的白名单只能收缩，不能超出上级目录白名单范围");
      }
      effectiveBound = intersectAllowlists(parentChain.effectiveAllowlist, allowlist);
    }
    if (effectiveBound !== null) {
      const { results: descRows } = await db.prepare(`WITH RECURSIVE sub(id, referer_allowlist) AS (
          SELECT id, referer_allowlist FROM entries WHERE parent_id = ?1 AND kind = 'folder' AND deleted_at IS NULL
          UNION ALL
          SELECT e.id, e.referer_allowlist FROM entries e JOIN sub ON e.parent_id = sub.id
          WHERE e.kind = 'folder' AND e.deleted_at IS NULL
        )
        SELECT referer_allowlist FROM sub WHERE referer_allowlist IS NOT NULL`).bind(id).all();
      for (const row of descRows) {
        const childList = parseAllowlistColumn(row.referer_allowlist);
        if (childList !== null && !isAllowlistSubset(childList, effectiveBound)) {
          throw new HttpError(409, "存在子目录的 Referer 白名单超出新设置范围，请先收缩或清空子目录白名单");
        }
      }
    }
    await db.batch([
      bumpSyncSeqStmt(db),
      db.prepare(
        `UPDATE entries SET referer_allowlist = ?1, sync_seq = ${currentSyncSeqExpr}
         WHERE id = ?2 AND kind = 'folder' AND deleted_at IS NULL`
      ).bind(allowlist === null ? null : JSON.stringify(allowlist), id)
    ]);
    return json({ referer_allowlist: allowlist });
  }
  if (body?.image_blocked !== undefined) {
    if (typeof body.image_blocked !== "boolean") throw new HttpError(400, "无效的阻断状态");
    const [, { results: [file] }] = await db.batch([
      bumpSyncSeqStmt(db),
      db.prepare(
        `UPDATE entries SET image_blocked = ?1, sync_seq = ${currentSyncSeqExpr}
         WHERE id = ?2 AND kind = 'file' AND deleted_at IS NULL RETURNING image_blocked`
      ).bind(Number(body.image_blocked), id)
    ]);
    if (!file) throw new HttpError(404, "文件不存在");
    return json({ image_blocked: Boolean(file.image_blocked) });
  }
  if (body?.reset_image_code === true) {
    const file = await db.prepare(
      "SELECT id, parent_id, name, mime, storage_mode FROM entries WHERE id = ?1 AND kind = 'file' AND deleted_at IS NULL"
    ).bind(id).first();
    if (!file) throw new HttpError(404, "文件不存在");
    if (isClientOnlyEntry(file)) throw new HttpError(403, "客户端大文件不支持图床直链");
    const type = entryHostableMediaType(file);
    if (!type) throw new HttpError(400, "仅支持为图片、音频或视频媒体文件重置图床短码");
    const chain = await getFolderChain(db, file.parent_id);
    if (!file.parent_id || !chain.exists || !chain.inImageHost) {
      throw new HttpError(403, "仅图床目录内的媒体文件支持重置图床短码");
    }
    const nextCode = newShareCode();
    await db.batch([
      bumpSyncSeqStmt(db),
      db.prepare(
        `UPDATE entries SET image_code = ?1, image_blocked = 0, image_views = 0, image_last_viewed_at = NULL, sync_seq = ${currentSyncSeqExpr}
         WHERE id = ?2`
      ).bind(nextCode, id)
    ]);
    return json({
      ...imageLinkPayload(url.origin, nextCode, file.name, type),
      image_blocked: false,
      image_views: 0
    });
  }
  if (body?.name !== undefined) {
    const nextName = assertAllowedEntryName(body.name);
    const targetRow = await db.prepare(
      "SELECT id, parent_id, kind FROM entries WHERE id = ?1 AND deleted_at IS NULL"
    ).bind(id).first();
    if (!targetRow) throw new HttpError(404, "项目不存在");
    if (targetRow.kind === "file" && targetRow.parent_id) {
      const targetParent = await inspectTargetFolder(db, targetRow.parent_id);
      if (targetParent.inImageHost && !isHostableMediaFileName(nextName)) {
        throw new HttpError(400, "图床目录内的文件必须保持图片、音频或视频扩展名");
      }
    }
    const [, { meta }] = await db.batch([
      bumpSyncSeqStmt(db),
      db.prepare(
        `UPDATE entries SET name = ?1, sync_seq = ${currentSyncSeqExpr}
         WHERE id = ?2 AND deleted_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM entries dup WHERE dup.parent_id IS entries.parent_id AND dup.name = ?1
             AND dup.deleted_at IS NULL AND dup.id != entries.id
         )`
      ).bind(nextName, id)
    ]);
    if (!meta.changes) {
      const existing = await db.prepare("SELECT id FROM entries WHERE id = ?1 AND deleted_at IS NULL").bind(id).first();
      if (existing) throw new HttpError(409, "同目录下已存在同名项目");
      throw new HttpError(404, "项目不存在");
    }
    return json({ ok: true });
  }
  if (body?.tags !== undefined) {
    const tags = normalizeTags(body.tags);
    const [, { meta }] = await db.batch([
      bumpSyncSeqStmt(db),
      db.prepare(`UPDATE entries SET tags = ?, sync_seq = ${currentSyncSeqExpr} WHERE id = ? AND deleted_at IS NULL`)
        .bind(JSON.stringify(tags), id)
    ]);
    if (!meta.changes) throw new HttpError(404, "项目不存在");
    return json({ ok: true, tags });
  }
  if (body?.media_meta !== undefined) {
    if (body.media_meta !== null && (typeof body.media_meta !== "object" || Array.isArray(body.media_meta))) {
      throw new HttpError(400, "无效的媒体元数据");
    }
    const row = await db.prepare(
      "SELECT storage_meta FROM entries WHERE id = ?1 AND kind = 'file' AND deleted_at IS NULL"
    ).bind(id).first();
    if (!row) throw new HttpError(404, "文件不存在");
    const existing = parseJsonColumn(row.storage_meta);
    const nextObj = (existing && typeof existing === "object" && !Array.isArray(existing)) ? { ...existing } : {};
    const cleanMedia = sanitizeMediaMeta(body.media_meta);
    if (cleanMedia) {
      nextObj.media = { ...(sanitizeMediaMeta(nextObj.media) ?? {}), ...cleanMedia };
    } else {
      delete nextObj.media;
    }
    const nextJson = Object.keys(nextObj).length ? JSON.stringify(nextObj) : null;
    if (nextJson && nextJson.length > 32768) throw new HttpError(400, "storage_meta 体积不能超过 32 KiB");
    await db.batch([
      bumpSyncSeqStmt(db),
      db.prepare(`UPDATE entries SET storage_meta = ?1, sync_seq = ${currentSyncSeqExpr} WHERE id = ?2 AND kind = 'file' AND deleted_at IS NULL`)
        .bind(nextJson, id)
    ]);
    return json({ ok: true, storage_meta: nextObj });
  }
  throw new HttpError(400, "无效的修改参数");
}

async function collectActiveTelegramRefKeys(db, rawMessageIds) {
  const candidateMsgIds = [...new Set(
    rawMessageIds.filter((id) => typeof id === "string" && id.length > 0)
  )];
  const sharedKeys = new Set();
  for (let start = 0; start < candidateMsgIds.length; start += 50) {
    const chunk = candidateMsgIds.slice(start, start + 50);
    const placeholders = chunk.map(() => "?").join(", ");
    const { results: refs } = await db.prepare(
      `SELECT DISTINCT telegram_chat_id, telegram_message_id FROM entries
       WHERE deleted_at IS NULL AND telegram_message_id IN (${placeholders})`
    ).bind(...chunk).all();
    for (const ref of refs) {
      const refChat = ref.telegram_chat_id !== null && ref.telegram_chat_id !== undefined && String(ref.telegram_chat_id).trim() !== ""
        ? String(ref.telegram_chat_id).trim()
        : null;
      if (refChat) {
        sharedKeys.add(`${refChat}:${ref.telegram_message_id}`);
      } else {
        sharedKeys.add(`*:${ref.telegram_message_id}`);
      }
    }
  }
  return sharedKeys;
}

async function cleanupTelegramMessages(db, env, files, legacyMode = "skip") {
  const cutoff = Date.now() - 48 * 60 * 60 * 1000;
  const sharedKeys = await collectActiveTelegramRefKeys(
    db,
    files.map((file) => file.telegram_message_id)
  );
  const groups = new Map();
  let skippedShared = 0;
  for (const file of files) {
    if (Date.parse(file.created_at) <= cutoff) continue;
    const chatId = file.telegram_chat_id ?? (legacyMode === "current" ? env.TELEGRAM_STORAGE_CHAT_ID : null);
    const messageId = Number(file.telegram_message_id);
    if (!/^-?\d+$/.test(chatId ?? "") || !Number.isSafeInteger(messageId) || messageId < 1) continue;
    const rawMsgId = String(file.telegram_message_id);
    if (sharedKeys.has(`${chatId}:${rawMsgId}`) || sharedKeys.has(`*:${rawMsgId}`)) {
      skippedShared += 1;
      continue;
    }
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
  return { confirmed, skippedShared };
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
  const allowLegacy = Number(legacyMode === "current" || legacyMode === "skip");
  const [, , { results }] = await db.batch([
    bumpSyncSeqStmt(db),
    db.prepare(`${tree}
      DELETE FROM folder_file_links
      WHERE (?2 OR NOT EXISTS (${legacy}))
        AND (
          file_id IN (SELECT id FROM descendants)
          OR folder_code IN (SELECT share_code FROM entries WHERE id IN (SELECT id FROM descendants) AND share_code IS NOT NULL)
        )`).bind(id, allowLegacy),
    db.prepare(`${tree}
      UPDATE entries SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), share_code = NULL, share_expires_at = NULL, sync_seq = ${currentSyncSeqExpr}
      WHERE id IN (SELECT id FROM descendants)
        AND (?2 OR NOT EXISTS (${legacy}))
      RETURNING kind, telegram_chat_id, telegram_message_id, created_at`)
      .bind(id, allowLegacy)
  ]);
  if (!results.length) {
    if (await db.prepare(`${tree} ${legacy} LIMIT 1`).bind(id).first()) {
      return json({ code: "LEGACY_DESTINATION", error: "部分旧文件未记录原始存储位置" }, 409);
    }
    throw new HttpError(404, "项目不存在");
  }

  const files = results.filter((entry) => entry.kind === "file" && entry.telegram_message_id);
  const { confirmed, skippedShared } = await cleanupTelegramMessages(db, env, files, legacyMode);
  return json({ removed: results.length, originalConfirmed: confirmed, originalUnconfirmed: Math.max(0, files.length - skippedShared - confirmed) });
}

async function ensureChildFolder(db, parentId, name) {
  name = assertAllowedEntryName(name);
  const newId = crypto.randomUUID();
  await db.batch([
    bumpSyncSeqStmt(db),
    db.prepare(`INSERT INTO entries (id, parent_id, kind, name, image_host, sync_seq)
      SELECT ?1, ?2, 'folder', ?3, 0, ${currentSyncSeqExpr}
      WHERE (?2 IS NULL OR EXISTS (SELECT 1 FROM entries WHERE id = ?2 AND kind = 'folder' AND deleted_at IS NULL))
        AND NOT EXISTS (SELECT 1 FROM entries WHERE parent_id IS ?2 AND name = ?3 AND deleted_at IS NULL)`)
      .bind(newId, parentId, name)
  ]);
  const { results } = await db.prepare(
    "SELECT id, kind FROM entries WHERE parent_id IS ?1 AND name = ?2 AND deleted_at IS NULL LIMIT 2"
  ).bind(parentId, name).all();
  if (!results.length) throw new HttpError(404, "上级目录已不存在");
  if (results.some((r) => r.kind !== "folder")) throw new HttpError(409, "同目录下已存在同名文件，无法创建目录");
  if (results.length > 1) throw new HttpError(409, "目标路径有同名目录，无法确定上传位置");
  return results[0].id;
}

function parsePathSegments(rawPath, maxDepth = 16) {
  const normalized = (rawPath ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (!normalized) return [];
  if (normalized.length > 4096) throw new HttpError(400, "目录路径过长");
  const segments = normalized.split("/");
  if (segments.length > maxDepth) throw new HttpError(400, `目标路径最多支持 ${maxDepth} 层目录`);
  return segments.map(assertAllowedEntryName);
}

async function resolveSubpath(db, baseParent, rawPath, { allowCreate = false, dryRun = false } = {}) {
  const names = parsePathSegments(rawPath, 16);
  let parent = baseParent;
  let createdFolders = 0;
  for (const name of names) {
    const { results } = await db.prepare(
      "SELECT id, kind FROM entries WHERE parent_id IS ?1 AND name = ?2 AND deleted_at IS NULL LIMIT 2"
    ).bind(parent, name).all();
    if (results.some((r) => r.kind !== "folder")) throw new HttpError(409, "同目录下已存在同名文件，无法创建目录");
    if (results.length > 1) throw new HttpError(409, "目标路径有同名目录，无法确定上传位置");
    if (results.length === 1) {
      parent = results[0].id;
      continue;
    }
    if (!allowCreate) throw new HttpError(404, "目标目录不存在");
    if (dryRun) return { folderId: parent, createdFolders: 0 };
    parent = await ensureChildFolder(db, parent, name);
    createdFolders += 1;
  }
  return { folderId: parent, createdFolders };
}

async function publicFolder(request, db, env, url, code, folder) {
  const { id, root_id: rootId = id } = folder;
  const imageHost = Boolean(folder.image_host || folder.in_image_host);
  const allowUpload = !imageHost && Boolean(folder.root_allow_upload ?? folder.allow_upload);
  if (request.method === "POST") {
    if (imageHost) throw new HttpError(403, "图床目录仅限管理员上传，不开放访客上传");
    if (!allowUpload) throw new HttpError(403, "该公开目录为只读分享，未开放访客上传");
    if (url.searchParams.get("action") === "mkdir") {
      const body = await bodyJson(request);
      return createEntry(db, { parent: id, kind: "folder", name: assertAllowedEntryName(body?.name), inboxCode: code });
    }
    return upload(request, db, env, {
      name: url.searchParams.get("name"),
      parent: id,
      inboxCode: code,
      requireImage: false,
      origin: url.origin
    });
  }

  const offset = Math.max(0, Math.min(1000000, Number.parseInt(url.searchParams.get("offset"), 10) || 0));
  const limit = parsePageLimit(url, 50, 200);
  const query = (url.searchParams.get("q") ?? "").trim().slice(0, 120);
  const sortKey = url.searchParams.get("sort");
  const order = (sortKey && !sortKey.startsWith("views-") ? entrySort.get(sortKey) : null) ?? entrySort.get("created-desc");
  const filter = entryTypeFilter(url.searchParams.get("type"), 5);
  const hasCriteria = Boolean(query || filter.sql !== "1");
  const recursive = url.searchParams.get("recursive") === "1" && hasCriteria;
  const entriesSql = recursive
    ? `WITH RECURSIVE scope_folders(id) AS (
        SELECT id FROM entries WHERE id = ?1 AND kind = 'folder' AND deleted_at IS NULL AND ${hasSharedAncestor("?1", "?2")}
        UNION
        SELECT e.id FROM entries e JOIN scope_folders s ON e.parent_id = s.id
        WHERE e.kind = 'folder' AND e.deleted_at IS NULL
      )
      SELECT id, parent_id, kind, name, mime, size, image_host, storage_mode, storage_meta, created_at FROM entries
      WHERE parent_id IN (SELECT id FROM scope_folders) AND deleted_at IS NULL
      AND (?4 = '' OR instr(lower(name), lower(?4)) > 0)
      AND ${filter.sql}
      ORDER BY kind DESC, ${order}, id LIMIT ${limit + 1} OFFSET ?3`
    : `SELECT id, parent_id, kind, name, mime, size, image_host, storage_mode, storage_meta, created_at FROM entries
      WHERE parent_id = ?1 AND deleted_at IS NULL AND ${hasSharedAncestor("?1", "?2")}
      AND (?4 = '' OR instr(lower(name), lower(?4)) > 0)
      AND ${filter.sql}
      ORDER BY kind DESC, ${order}, id LIMIT ${limit + 1} OFFSET ?3`;
  const entriesQuery = db.prepare(entriesSql).bind(id, code, offset, query, ...filter.values);
  if (url.searchParams.get("tree") === "0") {
    const { results } = await entriesQuery.all();
    const entries = await addFolderEntryCodes(db, results.slice(0, limit), code);
    return json({ id, name: folder.name, parent: folder.parent_id ?? null, root: id === rootId,
      imageHost, allowUpload, entries: entries.map((entry) => ({ ...entry, image_host: Boolean(entry.image_host), storage_meta: publicStorageMeta(entry.storage_meta) })),
      hasMore: results.length > limit });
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
  const entries = await addFolderEntryCodes(db, results.slice(0, limit), code);
  return json({
    id,
    name: folder.name,
    parent: folder.parent_id ?? null,
    root: id === rootId,
    imageHost,
    allowUpload,
    entries: entries.map((entry) => ({ ...entry, image_host: Boolean(entry.image_host), storage_meta: publicStorageMeta(entry.storage_meta) })),
    folders: folders.map((item) => ({ ...item, image_host: Boolean(item.image_host) })),
    rootId,
    hasMore: results.length > limit,
    maxUploadMiB,
    siteTitle
  });
}

async function publicShares(db, url) {
  const offset = Math.max(0, Math.min(1000000, Number.parseInt(url.searchParams.get("offset"), 10) || 0));
  const whereClause = `WHERE deleted_at IS NULL AND share_code IS NOT NULL AND ${activeShare}
    AND NOT ${hasSharedAncestor("item.parent_id")}`;
  const [{ results }, countRes] = await db.batch([
    db.prepare(`SELECT id, name, kind, mime, size, created_at, share_code, image_host, storage_mode, storage_meta FROM entries AS item
      ${whereClause}
      ORDER BY kind DESC, name COLLATE NOCASE, id LIMIT 51 OFFSET ?`).bind(offset),
    db.prepare(`SELECT count(*) AS total FROM entries AS item ${whereClause}`)
  ]);
  const total = Number(countRes.results?.[0]?.total ?? 0);
  return json({
    entries: results.slice(0, 50).map((entry) => ({
      ...entry,
      image_host: Boolean(entry.image_host),
      storage_mode: entry.storage_mode || "direct",
      storage_meta: publicStorageMeta(entry.storage_meta)
    })),
    hasMore: results.length > 50,
    total
  });
}

async function activeShortShare(db, code) {
  const item = await db.prepare(`SELECT item.id, item.kind, item.name, item.mime, item.allow_upload, item.image_host, item.storage_mode,
      CASE WHEN item.kind = 'folder' THEN ${hasImageHostAncestor("item.id")} ELSE 0 END AS in_image_host
    FROM entries AS item
    WHERE item.share_code = ? AND item.deleted_at IS NULL AND ${activeShare}`).bind(code).first();
  if (!item) throw new HttpError(404, "分享链接已失效");
  return item;
}

async function activeFolderEntry(db, code) {
  const item = await db.prepare(`SELECT link.folder_code, root.id AS root_id, root.allow_upload AS root_allow_upload,
      item.id, item.parent_id, item.kind, item.name, item.mime, item.allow_upload, item.image_host, item.storage_mode,
      CASE WHEN item.kind = 'folder' THEN ${hasImageHostAncestor("item.id")} ELSE 0 END AS in_image_host
    FROM folder_file_links link JOIN entries item ON item.id = link.file_id
    JOIN entries root ON root.share_code = link.folder_code
    WHERE link.code = ?1 AND item.deleted_at IS NULL
    AND ${hasSharedAncestor("CASE WHEN item.kind = 'folder' THEN item.id ELSE item.parent_id END", "link.folder_code")}`).bind(code).first();
  if (!item) throw new HttpError(404, "分享链接已失效");
  return item;
}

async function syncEntries(db, url) {
  const rawSinceSeq = url.searchParams.get("since_seq");
  const sinceSeq = rawSinceSeq === null || rawSinceSeq === "" ? 0 : Number.parseInt(rawSinceSeq, 10);
  if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0) {
    throw new HttpError(400, "since_seq 必须为非负整数");
  }
  const sinceId = (url.searchParams.get("since_id") ?? "").trim();
  if (sinceId.length > 64) throw new HttpError(400, "since_id 参数无效");
  const rawLimit = url.searchParams.get("limit");
  const limit = rawLimit === null || rawLimit === ""
    ? 500
    : Math.max(1, Math.min(1000, Number.parseInt(rawLimit, 10) || 500));

  const headStmt = db.prepare("SELECT value FROM sync_meta WHERE key = 'entries_seq'");
  const activeOnlyClause = sinceSeq === 0 ? " AND deleted_at IS NULL" : "";
  const querySql = sinceId
    ? `SELECT id, parent_id, kind, name, mime, size,
            telegram_file_id, telegram_message_id, telegram_chat_id,
            tags, share_code, share_expires_at, allow_upload,
            image_host, image_code, referer_allowlist, image_blocked,
            storage_mode, storage_meta, sync_seq, created_at, deleted_at
     FROM entries
     WHERE (sync_seq, id) > (?1, ?2)${activeOnlyClause}
     ORDER BY sync_seq ASC, id ASC
     LIMIT ?3`
    : `SELECT id, parent_id, kind, name, mime, size,
            telegram_file_id, telegram_message_id, telegram_chat_id,
            tags, share_code, share_expires_at, allow_upload,
            image_host, image_code, referer_allowlist, image_blocked,
            storage_mode, storage_meta, sync_seq, created_at, deleted_at
     FROM entries
     WHERE sync_seq > ?1${activeOnlyClause}
     ORDER BY sync_seq ASC, id ASC
     LIMIT ?2`;
  const entriesStmt = sinceId
    ? db.prepare(querySql).bind(sinceSeq, sinceId, limit + 1)
    : db.prepare(querySql).bind(sinceSeq, limit + 1);

  const [headRes, entriesRes] = await db.batch([headStmt, entriesStmt]);
  const headSeq = Number(headRes.results?.[0]?.value ?? 1);
  const serverTime = new Date().toISOString();
  const results = entriesRes.results ?? [];
  if (sinceSeq >= headSeq && !sinceId && results.length === 0) {
    return json({
      entries: [],
      head_seq: headSeq,
      next_seq: sinceSeq,
      next_id: "",
      has_more: false,
      server_time: serverTime
    });
  }

  const hasMore = results.length > limit;
  const page = results.slice(0, limit).map((row) => ({
    id: row.id,
    parent_id: row.parent_id ?? null,
    kind: row.kind,
    name: row.name,
    mime: row.mime ?? null,
    size: row.size !== null && row.size !== undefined ? Number(row.size) : null,
    telegram_file_id: row.telegram_file_id ?? null,
    telegram_message_id: row.telegram_message_id ?? null,
    telegram_chat_id: row.telegram_chat_id ?? null,
    tags: parseJsonColumn(row.tags) ?? [],
    share_code: row.share_code ?? null,
    share_expires_at: row.share_expires_at ?? null,
    allow_upload: Boolean(row.allow_upload),
    image_host: Boolean(row.image_host),
    image_code: row.image_code ?? null,
    referer_allowlist: parseAllowlistColumn(row.referer_allowlist),
    image_blocked: Boolean(row.image_blocked),
    storage_mode: row.storage_mode || "direct",
    storage_meta: parseJsonColumn(row.storage_meta),
    sync_seq: Number(row.sync_seq || 1),
    created_at: row.created_at,
    deleted_at: row.deleted_at ?? null
  }));
  const last = page[page.length - 1];
  const nextSeq = hasMore ? last.sync_seq : Math.max(headSeq, last ? last.sync_seq : sinceSeq);
  const nextId = hasMore ? last.id : "";
  return json({
    entries: page,
    head_seq: headSeq,
    next_seq: nextSeq,
    next_id: nextId,
    has_more: hasMore,
    server_time: serverTime
  });
}

async function registerEntry(db, env, body, url, tokenRow = null) {
  const parent = body?.parent === undefined || body?.parent === "" ? null : body.parent;
  if (parent !== null && (typeof parent !== "string" || !uuidPattern.test(parent))) {
    throw new HttpError(400, "目标目录标识无效");
  }
  const baseName = assertAllowedEntryName(body?.name);
  const storageMode = body?.storage_mode === undefined ? "mtproto" : body.storage_mode;
  if (typeof storageMode !== "string" || !validStorageModes.has(storageMode)) {
    throw new HttpError(400, "storage_mode 必须为 direct 或 mtproto");
  }
  const size = body?.size;
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new HttpError(400, "size 必须为非负整数");
  }
  if (storageMode === "direct" && size > downloadLimit) {
    throw new HttpError(413, "direct 模式单文件不能超过 20 MiB");
  }
  if (tokenRow) {
    precheckTokenDailyQuota(tokenRow, size);
  }
  const rawMime = typeof body?.mime === "string" ? body.mime.trim() : "";
  const mime = rawMime ? rawMime.slice(0, 180) : "application/octet-stream";
  const chatId = body?.telegram_chat_id !== undefined && body?.telegram_chat_id !== null && String(body.telegram_chat_id).trim()
    ? String(body.telegram_chat_id).trim()
    : null;
  const messageId = body?.telegram_message_id !== undefined && body?.telegram_message_id !== null && String(body.telegram_message_id).trim()
    ? String(body.telegram_message_id).trim()
    : null;
  const fileId = body?.telegram_file_id !== undefined && body?.telegram_file_id !== null && String(body.telegram_file_id).trim()
    ? String(body.telegram_file_id).trim()
    : null;
  if (size > 0) {
    if (!/^-?\d+$/.test(chatId ?? "") || !/^\d+$/.test(messageId ?? "")) {
      throw new HttpError(400, "非空文件必须提供有效的 telegram_chat_id 和 telegram_message_id");
    }
    if (storageMode === "direct" && !fileId) {
      throw new HttpError(400, "direct 模式非空文件必须提供 telegram_file_id");
    }
  }
  const tags = normalizeTags(body?.tags);
  const overwrite = Boolean(body?.overwrite);
  const autoRename = Boolean(body?.auto_rename);
  let metaJson = null;
  if (body?.storage_meta !== undefined && body?.storage_meta !== null) {
    if (typeof body.storage_meta !== "object") throw new HttpError(400, "storage_meta 必须为 JSON 对象或数组");
    let normalizedMeta = body.storage_meta;
    if (!Array.isArray(body.storage_meta) && body.storage_meta.media !== undefined) {
      normalizedMeta = { ...body.storage_meta };
      const cleanMedia = sanitizeMediaMeta(body.storage_meta.media);
      if (cleanMedia) normalizedMeta.media = cleanMedia;
      else delete normalizedMeta.media;
    }
    metaJson = JSON.stringify(normalizedMeta);
    if (metaJson.length > 32768) throw new HttpError(400, "storage_meta 体积不能超过 32 KiB");
  }

  const target = await inspectTargetFolder(db, parent);
  if (!target.exists) throw new HttpError(404, "目录已不存在");
  if (target.inImageHost) {
    const regCandidate = { kind: "file", name: baseName, mime, size, storage_mode: storageMode };
    if (storageMode !== "direct" || size <= 0 || !isAllowedInMediaHost(regCandidate) || !isHostableMediaFileName(baseName)) {
      throw new HttpError(400, "图床目录仅允许存放云端可直出的图片、音频或视频媒体文件");
    }
  }
  const regMediaType = entryHostableMediaType({ kind: "file", name: baseName, mime });
  const imageCode = storageMode === "direct" && size > 0 && target.inImageHost && regMediaType
    ? newShareCode()
    : null;

  let savedName = baseName;
  let replaced = [];
  let inserted = null;

  if (overwrite) {
    const folderConflict = await db.prepare(
      "SELECT id FROM entries WHERE parent_id IS ?1 AND name = ?2 AND kind = 'folder' AND deleted_at IS NULL LIMIT 1"
    ).bind(parent, savedName).first();
    if (folderConflict) {
      throw new HttpError(409, "目标路径是目录，无法覆盖写入");
    }
    const newId = crypto.randomUUID();
    const [, updateResult, insertResult] = await db.batch([
      bumpSyncSeqStmt(db),
      db.prepare(
        `UPDATE entries
         SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
             share_code = NULL,
             share_expires_at = NULL,
             sync_seq = ${currentSyncSeqExpr}
         WHERE parent_id IS ?1
           AND name = ?2
           AND kind = 'file'
           AND deleted_at IS NULL
           AND (?1 IS NULL OR EXISTS (SELECT 1 FROM entries WHERE id = ?1 AND kind = 'folder' AND deleted_at IS NULL))
           AND NOT EXISTS (SELECT 1 FROM entries WHERE parent_id IS ?1 AND name = ?2 AND kind = 'folder' AND deleted_at IS NULL)
         RETURNING id, telegram_chat_id, telegram_message_id`
      ).bind(parent, savedName),
      db.prepare(
        `INSERT INTO entries (id, parent_id, kind, name, mime, size, telegram_file_id, telegram_message_id, telegram_chat_id, tags, image_host, image_code, storage_mode, storage_meta, sync_seq)
         SELECT ?1, ?2, 'file', ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, ?10, ?11, ?12, ${currentSyncSeqExpr}
         WHERE (?2 IS NULL OR EXISTS (SELECT 1 FROM entries WHERE id = ?2 AND kind = 'folder' AND deleted_at IS NULL))
           AND NOT EXISTS (SELECT 1 FROM entries WHERE parent_id IS ?2 AND name = ?3 AND deleted_at IS NULL)
         RETURNING ${columns}, telegram_file_id, telegram_message_id, telegram_chat_id`
      ).bind(newId, parent, savedName, mime, size, fileId, messageId, chatId, JSON.stringify(tags), imageCode, storageMode, metaJson)
    ]);
    inserted = insertResult.results?.[0] ?? null;
    if (!inserted) {
      const parentCheck = await inspectTargetFolder(db, parent);
      if (!parentCheck.exists) throw new HttpError(404, "目录已不存在");
      throw new HttpError(409, "写入冲突，请重试");
    }
    const rawReplaced = updateResult.results ?? [];
    const sharedKeys = await collectActiveTelegramRefKeys(
      db,
      rawReplaced.map((row) => row.telegram_message_id)
    );
    replaced = rawReplaced.map((row) => {
      const rawMsg = typeof row.telegram_message_id === "string" && row.telegram_message_id.length > 0
        ? row.telegram_message_id
        : null;
      const rawChat = row.telegram_chat_id !== null && row.telegram_chat_id !== undefined && String(row.telegram_chat_id).trim() !== ""
        ? String(row.telegram_chat_id).trim()
        : null;
      const effectiveChat = rawChat ?? (env?.TELEGRAM_STORAGE_CHAT_ID ?? null);
      const isShared = Boolean(rawMsg) && (
        sharedKeys.has(`*:${rawMsg}`) ||
        (effectiveChat
          ? sharedKeys.has(`${effectiveChat}:${rawMsg}`)
          : [...sharedKeys].some((key) => key.endsWith(`:${rawMsg}`)))
      );
      return {
        id: row.id,
        telegram_chat_id: isShared ? null : (row.telegram_chat_id ?? null),
        telegram_message_id: isShared ? null : rawMsg
      };
    });
  } else {
    if (autoRename) savedName = await resolveUniqueUploadName(db, parent, baseName);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const newId = crypto.randomUUID();
      const [, insertResult] = await db.batch([
        bumpSyncSeqStmt(db),
        db.prepare(
          `INSERT INTO entries (id, parent_id, kind, name, mime, size, telegram_file_id, telegram_message_id, telegram_chat_id, tags, image_host, image_code, storage_mode, storage_meta, sync_seq)
           SELECT ?1, ?2, 'file', ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, ?10, ?11, ?12, ${currentSyncSeqExpr}
           WHERE (?2 IS NULL OR EXISTS (SELECT 1 FROM entries WHERE id = ?2 AND kind = 'folder' AND deleted_at IS NULL))
             AND NOT EXISTS (SELECT 1 FROM entries WHERE parent_id IS ?2 AND name = ?3 AND deleted_at IS NULL)
           RETURNING ${columns}, telegram_file_id, telegram_message_id, telegram_chat_id`
        ).bind(newId, parent, savedName, mime, size, fileId, messageId, chatId, JSON.stringify(tags), imageCode, storageMode, metaJson)
      ]);
      inserted = insertResult.results?.[0] ?? null;
      if (inserted) break;
      if (autoRename && attempt < 3 && await hasSiblingWithName(db, parent, savedName)) {
        savedName = await resolveUniqueUploadName(db, parent, baseName);
        continue;
      }
      if (await hasSiblingWithName(db, parent, savedName)) throw new HttpError(409, "同目录下已存在同名项目");
      throw new HttpError(404, "目录已不存在");
    }
  }

  if (tokenRow) {
    if (!await recordTokenUpload(db, tokenRow, Number(inserted.size || 0))) {
      await db.prepare(
        `UPDATE entries SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), share_code = NULL, share_expires_at = NULL WHERE id = ?1`
      ).bind(inserted.id).run().catch(() => {});
      throw new HttpError(429, "该设备凭证今日上传额度已用尽");
    }
    deviceLastTouchedCache.set(tokenRow.id, Date.now());
  }

  return json({
    id: inserted.id,
    parent_id: inserted.parent_id ?? null,
    kind: inserted.kind,
    name: inserted.name,
    mime: inserted.mime,
    size: Number(inserted.size || 0),
    telegram_file_id: inserted.telegram_file_id ?? null,
    telegram_message_id: inserted.telegram_message_id ?? null,
    telegram_chat_id: inserted.telegram_chat_id ?? null,
    tags,
    storage_mode: inserted.storage_mode || storageMode,
    storage_meta: parseJsonColumn(inserted.storage_meta),
    sync_seq: Number(inserted.sync_seq || 1),
    created_at: inserted.created_at,
    replaced,
    ...(imageCode ? imageLinkPayload(url.origin, imageCode, inserted.name, mime) : {})
  }, 201);
}

function formatTokenRecord(row, today = utcDateString()) {
  const isToday = row.daily_date === today;
  const boundDeleted = Boolean(row.default_folder_id) && (row.default_folder_deleted_at !== null || !row.default_folder_name);
  return {
    id: row.id,
    name: row.name,
    token_prefix: row.token_prefix,
    scope: row.scope,
    webdav_access: row.webdav_access ?? "none",
    client_access: Boolean(row.client_access),
    default_folder_id: row.default_folder_id ?? null,
    default_folder_name: row.default_folder_name ?? null,
    default_folder_valid: !row.default_folder_id || !boundDeleted,
    status: row.status,
    upload_count: Number(row.upload_count || 0),
    total_bytes: Number(row.total_bytes || 0),
    daily_date: today,
    daily_upload_count: isToday ? Number(row.daily_upload_count || 0) : 0,
    daily_bytes: isToday ? Number(row.daily_bytes || 0) : 0,
    daily_max_count: row.daily_max_count !== null && row.daily_max_count !== undefined ? Number(row.daily_max_count) : null,
    daily_max_bytes: row.daily_max_bytes !== null && row.daily_max_bytes !== undefined ? Number(row.daily_max_bytes) : null,
    last_used_at: row.last_used_at ?? null,
    created_at: row.created_at,
    revoked_at: row.revoked_at ?? null
  };
}

function precheckTokenDailyQuota(tokenRow, incomingSize = 0) {
  if (!tokenRow) return;
  const today = utcDateString();
  const usedCount = tokenRow.daily_date === today ? Number(tokenRow.daily_upload_count || 0) : 0;
  const usedBytes = tokenRow.daily_date === today ? Number(tokenRow.daily_bytes || 0) : 0;
  if (tokenRow.daily_max_count !== null && tokenRow.daily_max_count !== undefined && usedCount >= Number(tokenRow.daily_max_count)) {
    throw new HttpError(429, "该上传凭证已达到今日上传次数上限");
  }
  if (tokenRow.daily_max_bytes !== null && tokenRow.daily_max_bytes !== undefined && usedBytes + incomingSize > Number(tokenRow.daily_max_bytes)) {
    throw new HttpError(429, "该上传凭证今日上传流量额度不足");
  }
}

async function recordTokenUpload(db, tokenRow, bytes) {
  if (!tokenRow) return true;
  const today = utcDateString();
  const { meta } = await db.prepare(`UPDATE api_tokens
    SET daily_date = ?1,
        daily_upload_count = CASE WHEN daily_date = ?1 THEN daily_upload_count ELSE 0 END + 1,
        daily_bytes = CASE WHEN daily_date = ?1 THEN daily_bytes ELSE 0 END + ?2,
        upload_count = upload_count + 1,
        total_bytes = total_bytes + ?2,
        last_used_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = ?3
      AND status = 'active'
      AND (daily_max_count IS NULL OR (CASE WHEN daily_date = ?1 THEN daily_upload_count ELSE 0 END) < daily_max_count)
      AND (daily_max_bytes IS NULL OR (CASE WHEN daily_date = ?1 THEN daily_bytes ELSE 0 END) + ?2 <= daily_max_bytes)`)
    .bind(today, bytes, tokenRow.id).run();
  return meta.changes > 0;
}

async function refundTokenUpload(db, tokenRow, bytes) {
  if (!tokenRow) return;
  const today = utcDateString();
  await db.prepare(`UPDATE api_tokens
    SET daily_upload_count = CASE WHEN daily_date = ?1 AND daily_upload_count > 0 THEN daily_upload_count - 1 ELSE daily_upload_count END,
        daily_bytes = CASE WHEN daily_date = ?1 AND daily_bytes >= ?2 THEN daily_bytes - ?2 ELSE 0 END,
        upload_count = CASE WHEN upload_count > 0 THEN upload_count - 1 ELSE 0 END,
        total_bytes = CASE WHEN total_bytes >= ?2 THEN total_bytes - ?2 ELSE 0 END
    WHERE id = ?3`).bind(today, bytes, tokenRow.id).run().catch(() => {});
}

async function authenticateUpload(request, db, env, { requiredScope = "image" } = {}) {
  const diag = env?.__diag ?? null;
  const t0 = diag ? performance.now() : 0;
  const provided = bearerToken(request);
  if (!provided) throw new HttpError(401, "接口需要携带 Bearer 上传凭证");
  if (env.ADMIN_TOKEN && env.ADMIN_TOKEN.length >= 8 && await sameSecret(provided, env.ADMIN_TOKEN)) {
    if (diag) {
      diag.authorized = true;
      diag.addSpan("auth", performance.now() - t0, "bearer");
    }
    return { isAdmin: true, tokenRow: null };
  }
  const hash = await sha256Hex(provided);
  const tokenRow = await db.prepare(`SELECT t.*, f.name AS default_folder_name, f.deleted_at AS default_folder_deleted_at
    FROM api_tokens t
    LEFT JOIN entries f ON f.id = t.default_folder_id AND f.kind = 'folder'
    WHERE t.token_hash = ?1 LIMIT 1`).bind(hash).first();
  if (!tokenRow || tokenRow.status !== "active") {
    throw new HttpError(401, "上传凭证无效或已作废");
  }
  if (requiredScope === "image" && tokenRow.scope === "none") {
    throw new HttpError(403, "该凭证未开启图床 API 上传权限");
  }
  if (requiredScope === "all" && tokenRow.scope !== "all") {
    throw new HttpError(403, "该凭证仅限图床上传，无全盘上传权限");
  }
  if (tokenRow.default_folder_id && (tokenRow.default_folder_deleted_at !== null || !tokenRow.default_folder_name)) {
    throw new HttpError(404, "该凭证绑定的默认目录已不存在");
  }
  if (diag) {
    diag.authorized = true;
    diag.addSpan("auth", performance.now() - t0, "api_token");
  }
  return { isAdmin: false, tokenRow };
}

async function resolveUploadPath(db, path, { baseParent = null, allowCreate = false, dryRun = false } = {}) {
  if (!path || path === "/") return { folderId: baseParent, createdFolders: 0 };
  if (baseParent !== null) {
    return resolveSubpath(db, baseParent, path, { allowCreate, dryRun });
  }
  if (!path.startsWith("/") || path.length > 4096) throw new HttpError(400, "请提供绝对目录路径");
  return resolveSubpath(db, null, path, { allowCreate, dryRun });
}

async function resolveImageUploadFolder(db, { rootFolderId = null, rawPath = "", allowCreate = true, dryRun = false } = {}) {
  const trimmed = (rawPath ?? "").trim();
  if (rootFolderId) {
    const chain = await getFolderChain(db, rootFolderId);
    if (!chain.exists) throw new HttpError(404, "目录已不存在");
    if (!chain.inImageHost) throw new HttpError(403, "目标目录未开启图床权限");
    if (!trimmed || trimmed === "/") return { folderId: rootFolderId, createdFolders: 0 };
    return resolveSubpath(db, rootFolderId, trimmed, { allowCreate, dryRun });
  }
  if (!trimmed) {
    const { results } = await db.prepare(
      "SELECT id FROM entries WHERE kind = 'folder' AND image_host = 1 AND deleted_at IS NULL LIMIT 2"
    ).all();
    if (!results.length) throw new HttpError(404, "未找到已开启图床权限的目录，请先在网盘开启图床或指定 path 参数");
    if (results.length > 1) throw new HttpError(409, "存在多个图床目录，请通过 path 参数或目录接口指定目标目录");
    return { folderId: results[0].id, createdFolders: 0 };
  }
  if (!trimmed.startsWith("/")) {
    const { results } = await db.prepare(
      "SELECT id FROM entries WHERE kind = 'folder' AND image_host = 1 AND deleted_at IS NULL LIMIT 2"
    ).all();
    if (!results.length) throw new HttpError(404, "未找到已开启图床权限的目录，请先在网盘开启图床或使用以 / 开头的绝对路径");
    if (results.length > 1) throw new HttpError(409, "存在多个图床目录，请使用以 / 开头的完整目录路径或绑定凭证默认目录");
    return resolveSubpath(db, results[0].id, trimmed, { allowCreate, dryRun });
  }
  const names = parsePathSegments(trimmed, 32);
  if (!names.length) throw new HttpError(400, "请通过 path 指定已开启图床权限的目录");
  let parent = null;
  let enteredImageHost = false;
  let createdFolders = 0;
  for (const name of names) {
    const { results } = await db.prepare(
      "SELECT id, kind, image_host FROM entries WHERE parent_id IS ?1 AND name = ?2 AND deleted_at IS NULL LIMIT 2"
    ).bind(parent, name).all();
    if (results.some((r) => r.kind !== "folder")) throw new HttpError(409, "同目录下已存在同名文件，无法创建目录");
    if (results.length > 1) throw new HttpError(409, "目标路径有同名目录，无法确定上传位置");
    if (results.length === 1) {
      parent = results[0].id;
      if (results[0].image_host) enteredImageHost = true;
      continue;
    }
    if (!enteredImageHost) {
      throw new HttpError(404, "目标图床根目录不存在，请先创建并开启图床权限");
    }
    if (!allowCreate) throw new HttpError(404, "目标目录不存在");
    if (dryRun) return { folderId: parent, createdFolders: 0 };
    parent = await ensureChildFolder(db, parent, name);
    createdFolders += 1;
  }
  if (!enteredImageHost) throw new HttpError(403, "目标目录未开启图床权限");
  return { folderId: parent, createdFolders };
}

async function externalUpload(request, env, url) {
  const config = await getConfig(env);
  const db = await database(env);
  const { tokenRow } = await authenticateUpload(request, db, env, { requiredScope: "all" });
  precheckTokenDailyQuota(tokenRow, 0);
  const name = assertAllowedEntryName(url.searchParams.get("name"));
  const tags = normalizeTags(url.searchParams.get("tags"));
  const allowCreate = url.searchParams.get("mkdir") === "1";
  const rawPath = url.searchParams.get("path");
  const baseParent = tokenRow?.default_folder_id ?? null;
  const prechecked = await resolveUploadPath(db, rawPath, {
    baseParent,
    allowCreate,
    dryRun: true
  });
  return upload(request, db, env, {
    name,
    parent: prechecked.folderId,
    maxUploadMiB: config.maxUploadMiB,
    tags,
    tokenRow,
    deferredFolderResolver: allowCreate && rawPath && rawPath !== "/"
      ? () => resolveUploadPath(db, rawPath, { baseParent, allowCreate: true })
      : null,
    origin: url.origin
  });
}

async function parseBoundedFormData(request, contentType, maxBytes, maxUploadMiB) {
  const tooLarge = () => new HttpError(413, `文件不能超过 ${maxUploadMiB} MiB`);
  if (Number(request.headers.get("Content-Length")) > maxBytes) {
    throw tooLarge();
  }
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "请选择非空图片文件");
  let received = 0;
  let overflowed = false;
  const limitedStream = new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      received += value.byteLength;
      if (received > maxBytes) {
        overflowed = true;
        await reader.cancel().catch(() => {});
        controller.error(tooLarge());
        return;
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    }
  });
  try {
    return await new Response(limitedStream, {
      headers: { "Content-Type": contentType }
    }).formData();
  } catch (error) {
    if (overflowed || (error instanceof HttpError && error.status === 413)) {
      throw tooLarge();
    }
    throw new HttpError(400, "无法解析表单文件数据");
  }
}

async function uploadImageBody(request, db, env, url, { rootFolderId = null, maxUploadMiB, tokenRow = null, cors = false }) {
  maxUploadMiB ??= (await getConfig(env)).maxUploadMiB;
  const contentType = request.headers.get("Content-Type") ?? "";
  let response;
  if (contentType.toLowerCase().startsWith("multipart/form-data")) {
    const limit = maxUploadMiB * MiB;
    const maxMultipartBytes = limit + 65536;
    if (Number(request.headers.get("Content-Length")) > maxMultipartBytes) {
      throw new HttpError(413, `文件不能超过 ${maxUploadMiB} MiB`);
    }
    precheckTokenDailyQuota(tokenRow, 0);
    if (!/^-?\d+$/.test(env.TELEGRAM_STORAGE_CHAT_ID ?? "")) {
      throw new HttpError(503, "文件服务暂不可用，请联系管理员");
    }
    let formData = await parseBoundedFormData(request, contentType, maxMultipartBytes, maxUploadMiB);
    const part = formData.get("file") ?? formData.get("image") ?? [...formData.values()].find((item) => item instanceof Blob);
    if (!(part instanceof Blob) || !part.size) throw new HttpError(400, "请选择非空图片文件");
    if (part.size > limit) throw new HttpError(413, `文件不能超过 ${maxUploadMiB} MiB`);
    precheckTokenDailyQuota(tokenRow, part.size);
    const rawPath = url.searchParams.get("path") ?? url.searchParams.get("dir") ??
      (typeof formData.get("path") === "string" ? formData.get("path") : null) ??
      (typeof formData.get("dir") === "string" ? formData.get("dir") : "");
    const rawTags = url.searchParams.get("tags") ?? (typeof formData.get("tags") === "string" ? formData.get("tags") : "");
    formData = null;
    const tags = normalizeTags(rawTags);
    const explicitName = url.searchParams.get("name") || (typeof part.name === "string" && part.name !== "blob" ? part.name : "");
    if (explicitName) assertAllowedEntryName(explicitName);
    await resolveImageUploadFolder(db, { rootFolderId, rawPath, allowCreate: true, dryRun: true });
    const sampleBytes = new Uint8Array(await part.slice(0, 512).arrayBuffer());
    if (explicitName && !isHostableMediaFileName(explicitName)) {
      throw new HttpError(400, "图床目录仅支持上传图片、音视频或配套字幕歌词文件");
    }
    const mpCompanionExt = String(explicitName ?? "").toLowerCase().match(/\.(lrc|srt|vtt|ass|ssa)$/)?.[1];
    if (mpCompanionExt) {
      const maxTrackBytes = mpCompanionExt === "lrc" ? maxCompanionLyricsBytes : maxCompanionSubtitleBytes;
      if (part.size > maxTrackBytes) {
        throw new HttpError(413, mpCompanionExt === "lrc" ? "歌词文件不能超过 1 MiB" : "字幕文件不能超过 8 MiB");
      }
    }
    if (!detectHostableMediaMime([sampleBytes], explicitName, part.type)) {
      throw new HttpError(400, "图床目录仅支持上传图片、音视频或配套字幕歌词文件");
    }
    const { folderId, createdFolders } = await resolveImageUploadFolder(db, { rootFolderId, rawPath, allowCreate: true });
    response = await saveTelegramFile(db, env, {
      blob: part,
      size: part.size,
      contentType: part.type,
      name: explicitName,
      parent: folderId,
      inImageHost: true,
      requireImage: true,
      tags,
      tokenRow,
      createdFolders,
      origin: url.origin,
      mediaMeta: decodeMediaMetaHeader(request),
      mediaThumb: decodeMediaThumbHeader(request)
    });
  } else {
    precheckTokenDailyQuota(tokenRow, 0);
    const rawPath = url.searchParams.get("path") ?? url.searchParams.get("dir") ?? "";
    const tags = normalizeTags(url.searchParams.get("tags"));
    const prechecked = await resolveImageUploadFolder(db, { rootFolderId, rawPath, allowCreate: true, dryRun: true });
    response = await upload(request, db, env, {
      name: url.searchParams.get("name") || "",
      parent: prechecked.folderId,
      maxUploadMiB,
      requireImage: true,
      allowAutoName: true,
      tags,
      tokenRow,
      deferredFolderResolver: rawPath && rawPath !== "/"
        ? () => resolveImageUploadFolder(db, { rootFolderId, rawPath, allowCreate: true })
        : null,
      origin: url.origin
    });
  }
  if (!cors) return response;
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(imageApiCorsHeaders)) headers.set(k, v);
  return new Response(response.body, { status: response.status, headers });
}

async function imageHostApiUpload(request, env, url, target = null) {
  const config = await getConfig(env);
  const db = await database(env);
  if (target && !uuidPattern.test(target)) {
    throw new HttpError(403, "公开图床免密上传已关闭，请携带上传凭证访问 /api/image 或指定目录 ID");
  }
  const { tokenRow } = await authenticateUpload(request, db, env, { requiredScope: "image" });
  let rootFolderId = target ?? tokenRow?.default_folder_id ?? null;
  if (target && tokenRow?.default_folder_id && target !== tokenRow.default_folder_id) {
    const targetChain = await getFolderChain(db, target);
    if (!targetChain.exists) throw new HttpError(404, "目录已不存在");
    if (!targetChain.folders.some((folder) => folder.id === tokenRow.default_folder_id)) {
      throw new HttpError(403, "该凭证仅限上传到其绑定的默认目录及其子目录");
    }
  }
  return uploadImageBody(request, db, env, url, {
    rootFolderId,
    maxUploadMiB: config.maxUploadMiB,
    tokenRow,
    cors: true
  });
}

async function externalImageUpload(request, env, url) {
  const config = await getConfig(env);
  const db = await database(env);
  const { tokenRow } = await authenticateUpload(request, db, env, { requiredScope: "image" });
  return uploadImageBody(request, db, env, url, {
    rootFolderId: tokenRow?.default_folder_id ?? null,
    maxUploadMiB: config.maxUploadMiB,
    tokenRow
  });
}

function validateTokenQuotaInput(body) {
  const result = {};
  if (body?.daily_max_count !== undefined) {
    if (body.daily_max_count === null || body.daily_max_count === "") {
      result.daily_max_count = null;
    } else if (Number.isInteger(body.daily_max_count) && body.daily_max_count >= 1 && body.daily_max_count <= 1000000) {
      result.daily_max_count = body.daily_max_count;
    } else {
      throw new HttpError(400, "每日上传次数上限须为 1–1000000 的整数或留空");
    }
  }
  if (body?.daily_max_bytes !== undefined) {
    if (body.daily_max_bytes === null || body.daily_max_bytes === "") {
      result.daily_max_bytes = null;
    } else if (Number.isSafeInteger(body.daily_max_bytes) && body.daily_max_bytes >= 1024) {
      result.daily_max_bytes = body.daily_max_bytes;
    } else {
      throw new HttpError(400, "每日上传流量上限无效");
    }
  }
  return result;
}

async function validateTokenFolder(db, folderId, scope) {
  if (folderId === null || folderId === undefined || folderId === "") return null;
  if (typeof folderId !== "string" || !uuidPattern.test(folderId)) {
    throw new HttpError(400, "默认目录标识无效");
  }
  const chain = await getFolderChain(db, folderId);
  if (!chain.exists) throw new HttpError(404, "指定的默认目录不存在");
  if (scope === "image" && !chain.inImageHost) {
    throw new HttpError(400, "图床凭证绑定的默认目录必须已开启图床权限");
  }
  return folderId;
}

async function handleTokensApi(request, db, pathname) {
  const match = pathname.match(tokenApiPath);
  const id = match[1];
  const rotate = Boolean(match[2]);
  const { method } = request;
  const selectSql = `SELECT t.id, t.name, t.token_prefix, t.scope, t.webdav_access, t.client_access, t.default_folder_id, t.status,
      t.upload_count, t.total_bytes, t.daily_date, t.daily_upload_count, t.daily_bytes,
      t.daily_max_count, t.daily_max_bytes, t.last_used_at, t.created_at, t.revoked_at,
      f.name AS default_folder_name, f.deleted_at AS default_folder_deleted_at
    FROM api_tokens t
    LEFT JOIN entries f ON f.id = t.default_folder_id AND f.kind = 'folder'`;
  if (!id && method === "GET") {
    const { results } = await db.prepare(`${selectSql} ORDER BY t.created_at DESC`).all();
    const today = utcDateString();
    return json({ tokens: results.map((row) => formatTokenRecord(row, today)), today_utc: today });
  }
  if (!id && method === "POST") {
    const body = await bodyJson(request);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 60) throw new HttpError(400, "凭证名称须为 1–60 字符");
    const clientAccess = Boolean(body?.client_access);
    const scope = body?.scope === undefined ? (clientAccess ? "none" : "image") : body.scope;
    if (scope !== "none" && scope !== "image" && scope !== "all") throw new HttpError(400, "凭证权限范围无效");
    const webdavAccess = body?.webdav_access === undefined ? "none" : body.webdav_access;
    if (webdavAccess !== "none" && webdavAccess !== "read" && webdavAccess !== "readwrite") {
      throw new HttpError(400, "WebDAV 权限配置无效");
    }
    if (!clientAccess && scope === "none" && webdavAccess === "none") {
      throw new HttpError(400, "请至少启用一项客户端同步、上传 API 或 WebDAV 权限");
    }
    const defaultFolderId = await validateTokenFolder(db, body?.default_folder_id, scope);
    const quota = validateTokenQuotaInput(body);
    const tokenId = crypto.randomUUID();
    const plaintext = generateApiToken();
    const hash = await sha256Hex(plaintext);
    const prefix = plaintext.slice(0, 12);
    await db.prepare(`INSERT INTO api_tokens
      (id, name, token_hash, token_prefix, scope, webdav_access, client_access, default_folder_id, daily_max_count, daily_max_bytes)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`)
      .bind(tokenId, name, hash, prefix, scope, webdavAccess, clientAccess ? 1 : 0, defaultFolderId, quota.daily_max_count ?? null, quota.daily_max_bytes ?? null)
      .run();
    const row = await db.prepare(`${selectSql} WHERE t.id = ?1`).bind(tokenId).first();
    return json({ token: plaintext, record: formatTokenRecord(row) }, 201);
  }
  if (id && rotate && method === "POST") {
    const plaintext = generateApiToken();
    const hash = await sha256Hex(plaintext);
    const prefix = plaintext.slice(0, 12);
    const { meta } = await db.prepare(
      "UPDATE api_tokens SET token_hash = ?1, token_prefix = ?2, status = 'active', revoked_at = NULL WHERE id = ?3"
    ).bind(hash, prefix, id).run();
    if (!meta.changes) throw new HttpError(404, "凭证不存在");
    const row = await db.prepare(`${selectSql} WHERE t.id = ?1`).bind(id).first();
    return json({ token: plaintext, record: formatTokenRecord(row) });
  }
  if (id && !rotate && method === "PATCH") {
    const existing = await db.prepare("SELECT * FROM api_tokens WHERE id = ?1").bind(id).first();
    if (!existing) throw new HttpError(404, "凭证不存在");
    const body = await bodyJson(request);
    const updates = [];
    const params = [];
    if (body?.name !== undefined) {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!name || name.length > 60) throw new HttpError(400, "凭证名称须为 1–60 字符");
      updates.push("name = ?");
      params.push(name);
    }
    const nextScope = body?.scope !== undefined ? body.scope : existing.scope;
    if (nextScope !== "none" && nextScope !== "image" && nextScope !== "all") throw new HttpError(400, "凭证权限范围无效");
    const nextWebdav = body?.webdav_access !== undefined ? body.webdav_access : (existing.webdav_access ?? "none");
    if (nextWebdav !== "none" && nextWebdav !== "read" && nextWebdav !== "readwrite") {
      throw new HttpError(400, "WebDAV 权限配置无效");
    }
    const nextClientAccess = body?.client_access !== undefined
      ? Boolean(body.client_access)
      : Boolean(existing.client_access);
    if (!nextClientAccess && nextScope === "none" && nextWebdav === "none") {
      throw new HttpError(400, "请至少启用一项客户端同步、上传 API 或 WebDAV 权限");
    }
    if (body?.scope !== undefined) {
      updates.push("scope = ?");
      params.push(nextScope);
    }
    if (body?.webdav_access !== undefined) {
      updates.push("webdav_access = ?");
      params.push(nextWebdav);
    }
    if (body?.client_access !== undefined) {
      updates.push("client_access = ?");
      params.push(nextClientAccess ? 1 : 0);
    }
    if (body?.default_folder_id !== undefined || body?.scope !== undefined) {
      const nextFolder = await validateTokenFolder(
        db,
        body?.default_folder_id !== undefined ? body.default_folder_id : existing.default_folder_id,
        nextScope
      );
      if (body?.default_folder_id !== undefined) {
        updates.push("default_folder_id = ?");
        params.push(nextFolder);
      }
    }
    if (body?.status !== undefined) {
      if (body.status !== "active" && body.status !== "revoked") throw new HttpError(400, "凭证状态无效");
      updates.push("status = ?");
      params.push(body.status);
      updates.push(body.status === "revoked" ? "revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')" : "revoked_at = NULL");
    }
    const quota = validateTokenQuotaInput(body);
    if (quota.daily_max_count !== undefined) {
      updates.push("daily_max_count = ?");
      params.push(quota.daily_max_count);
    }
    if (quota.daily_max_bytes !== undefined) {
      updates.push("daily_max_bytes = ?");
      params.push(quota.daily_max_bytes);
    }
    if (!updates.length) throw new HttpError(400, "未提供需要修改的凭证字段");
    await db.prepare(`UPDATE api_tokens SET ${updates.join(", ")} WHERE id = ?`).bind(...params, id).run();
    const row = await db.prepare(`${selectSql} WHERE t.id = ?1`).bind(id).first();
    return json({ record: formatTokenRecord(row) });
  }
  if (id && !rotate && method === "DELETE") {
    const { meta } = await db.prepare("DELETE FROM api_tokens WHERE id = ?1").bind(id).run();
    if (!meta.changes) throw new HttpError(404, "凭证不存在");
    return json({ ok: true });
  }
  throw new HttpError(404, "接口不存在");
}

async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const { pathname } = url;
  const { method } = request;
  if (pathname === "/api/config" && method === "GET") {
    return json({ ...(await getConfig(env)), cookieAuth: true });
  }
  if (pathname === "/api/public-shares" && method === "GET") return publicShares(await database(env), url);
  if (pathname === "/api/health" && method === "GET") return json({ status: "ok" });
  if (pathname === "/dav" || pathname.startsWith("/dav/")) {
    return handleWebDav(request, env, ctx, url, {
      MiB,
      HttpError,
      database,
      getConfig,
      validName,
      assertAllowedEntryName,
      sameSecret,
      sha256Hex,
      imageTypes,
      hostableMediaTypes,
      inlineMediaPrefix,
      detectImageMime,
      detectHostableMediaMime,
      isHostableMediaFileName,
      entryHostableMediaType,
      isAllowedInMediaHost,
      assertSubtreeMediaOnly,
      telegram,
      getFolderChain,
      parseAllowlistColumn,
      isAllowlistSubset,
      newShareCode,
      createEntry,
      removeEntry,
      cleanupTelegramMessages,
      streamTelegramItem,
      precheckTokenDailyQuota,
      recordTokenUpload,
      refundTokenUpload,
      touchTokenLastUsed: touchDeviceTokenLastUsed,
      bumpSyncSeqStmt,
      currentSyncSeqExpr
    });
  }
  if (pathname === "/api/external/upload" && method === "POST") return externalUpload(request, env, url);
  if (pathname === "/api/external/image" && method === "POST") return externalImageUpload(request, env, url);
  const imageApi = pathname.match(imageApiPath);
  if (imageApi) {
    if (method === "OPTIONS") return new Response(null, { status: 204, headers: imageApiCorsHeaders });
    if (method === "POST") return imageHostApiUpload(request, env, url, imageApi[1] ?? null);
  }
  const directImg = pathname.match(directImagePath);
  if (directImg) {
    if (method === "OPTIONS") return new Response(null, { status: 204, headers: directMediaCorsPreflightHeaders });
    if (method === "GET" || method === "HEAD") {
      return directImage(request, await database(env), env, ctx, directImg[1], url);
    }
  }
  const shortShare = pathname.match(shortSharePath);
  if (shortShare && (method === "GET" || method === "HEAD")) {
    if (url.searchParams.has("file") || url.searchParams.has("folder")) {
      throw new HttpError(404, "分享链接已失效，请索取新的短链接");
    }
    const code = shortShare[1];
    const db = await database(env);
    if (code.length === 18) {
      const item = await activeFolderEntry(db, code);
      if (item.kind === "folder") return sharePage(env, url, "/inbox");
      if (isClientOnlyEntry(item) || previewType(item)) return sharePage(env, url, "/html-preview");
      assertEmbedProtected(request, url);
      return content(request, db, env, "id", item.id, false, item.folder_code);
    }
    const item = await activeShortShare(db, code);
    if (item.kind === "folder") return sharePage(env, url, "/inbox");
    if (isClientOnlyEntry(item) || previewType(item)) return sharePage(env, url, "/html-preview");
    assertEmbedProtected(request, url);
    return content(request, db, env, "share_code", code, false);
  }
  const sharedFile = pathname.match(shareDownloadPath);
  if (sharedFile && (method === "GET" || method === "HEAD")) {
    assertEmbedProtected(request, url);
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
  if (pathname === "/api/session" && method === "POST") return createAdminSession(request, env, url);
  if (pathname === "/api/session" && method === "DELETE") return clearAdminSession(request, url);
  const signedStreamMatch = (method === "GET" || method === "HEAD") &&
    (url.searchParams.has("sig") || url.searchParams.has("exp")) &&
    pathname.match(/^\/api\/entries\/([a-f0-9-]{36})\/download(?:\/[^/]+)?$/);
  if (signedStreamMatch) {
    if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 8) {
      throw new HttpError(503, "登录暂不可用，请联系管理员");
    }
    const tAuth = env?.__diag ? performance.now() : 0;
    const streamDb = await database(env);
    const entryId = signedStreamMatch[1];
    if (!await verifyFileStreamSignature(url, entryId, env.ADMIN_TOKEN, streamDb)) {
      throw new HttpError(401, "临时流媒体链接无效或已过期");
    }
    if (env?.__diag) {
      env.__diag.authorized = true;
      env.__diag.addSpan("auth", performance.now() - tAuth, "signed_url");
    }
    return content(request, streamDb, env, "id", entryId, false, null, true);
  }
  const db = await database(env);
  const adminAuth = await requireAdmin(request, env, db, url, ctx);
  if (pathname === "/api/session" && method === "GET") {
    return json({
      ok: true,
      auth_mode: adminAuth.authMode,
      principal: adminAuth.principal,
      ...(adminAuth.tokenRow ? { token_id: adminAuth.tokenRow.id, token_name: adminAuth.tokenRow.name } : {})
    });
  }
  if (pathname === "/api/session/revoke-all" && method === "POST") {
    assertRootAdmin(adminAuth);
    return revokeAllAdminSessions(request, db, env, url, adminAuth);
  }
  if (pathname === "/api/config" && method === "PUT") {
    assertRootAdmin(adminAuth);
    const input = await bodyJson(request);
    const settings = validateConfig(input);
    try {
      await env.CONFIG.put(configKey, JSON.stringify(settings));
      cachedConfig = settings;
      cachedConfigUntil = Date.now() + configCacheMs;
    } catch (error) {
      if (/429|rate.limit/i.test(error?.message ?? "")) throw new HttpError(429, "配置保存过于频繁，请稍后重试");
      throw error;
    }
    return json({ ...settings, cookieAuth: true });
  }
  if (tokenApiPath.test(pathname)) {
    assertRootAdmin(adminAuth);
    return handleTokensApi(request, db, pathname);
  }
  if (pathname === "/api/links" && method === "GET") {
    const offset = Math.max(0, Math.min(1000000, Number.parseInt(url.searchParams.get("offset"), 10) || 0));
    const q = (url.searchParams.get("q") ?? "").trim().slice(0, 180);
    const status = (url.searchParams.get("status") ?? "all").trim();
    const expiredExpr = "item.share_expires_at IS NOT NULL AND item.share_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
    let statusSql = "1";
    if (status === "active") statusSql = activeShare;
    else if (status === "expired") statusSql = `(${expiredExpr})`;
    else if (status === "image") statusSql = "(item.kind = 'folder' AND item.image_host = 1)";

    const listStmt = q
      ? db.prepare(`WITH RECURSIVE folder_paths(id, path) AS (
          SELECT id, '/' || name FROM entries WHERE parent_id IS NULL AND kind = 'folder' AND deleted_at IS NULL
          UNION ALL
          SELECT e.id, fp.path || '/' || e.name FROM entries e JOIN folder_paths fp ON e.parent_id = fp.id
          WHERE e.kind = 'folder' AND e.deleted_at IS NULL
        )
        SELECT item.id, item.parent_id, item.name, item.kind, item.mime, item.share_code, item.share_expires_at, item.allow_upload, item.image_host
        FROM entries AS item
        LEFT JOIN folder_paths fp ON fp.id = item.parent_id
        WHERE item.share_code IS NOT NULL AND item.deleted_at IS NULL
          AND ${statusSql}
          AND instr(lower(coalesce(fp.path, '') || '/' || item.name), lower(?1)) > 0
        ORDER BY item.name COLLATE NOCASE, item.id LIMIT 51 OFFSET ?2`).bind(q, offset)
      : db.prepare(`SELECT id, parent_id, name, kind, mime, share_code, share_expires_at, allow_upload, image_host
        FROM entries AS item
        WHERE item.share_code IS NOT NULL AND item.deleted_at IS NULL
          AND ${statusSql}
        ORDER BY item.name COLLATE NOCASE, item.id LIMIT 51 OFFSET ?1`).bind(offset);

    const expiredCountStmt = db.prepare(
      `SELECT count(*) AS count FROM entries AS item WHERE item.share_code IS NOT NULL AND item.deleted_at IS NULL AND (${expiredExpr})`
    );
    const [{ results }, expiredRes] = await db.batch([listStmt, expiredCountStmt]);
    return json({
      links: results.slice(0, 50).map((item) => ({
        ...item,
        allow_upload: Boolean(item.allow_upload),
        image_host: Boolean(item.image_host)
      })),
      hasMore: results.length > 50,
      expiredCount: Number(expiredRes.results?.[0]?.count ?? 0)
    });
  }
  if (pathname === "/api/links" && method === "DELETE" && url.searchParams.get("expired") === "1") {
    const expiredExpr = "share_expires_at IS NOT NULL AND share_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
    const [, , updateRes] = await db.batch([
      bumpSyncSeqStmt(db),
      db.prepare(
        `DELETE FROM folder_file_links WHERE folder_code IN (
          SELECT share_code FROM entries WHERE share_code IS NOT NULL AND deleted_at IS NULL AND (${expiredExpr})
        )`
      ),
      db.prepare(
        `UPDATE entries
         SET share_code = NULL, share_expires_at = NULL, allow_upload = 0, sync_seq = ${currentSyncSeqExpr}
         WHERE share_code IS NOT NULL AND deleted_at IS NULL AND (${expiredExpr})`
      )
    ]);
    return json({ cleared: Number(updateRes.meta?.changes ?? 0) });
  }
  if (pathname === "/api/sync" && method === "GET") return syncEntries(db, url);
  if (pathname === "/api/entries/register" && method === "POST") {
    return registerEntry(db, env, await bodyJson(request, 65536), url, adminAuth.tokenRow);
  }
  if (pathname === "/api/entries" && method === "GET") return list(db, url);
  if (pathname === "/api/folders" && method === "GET") {
    const { results } = await db.prepare(`SELECT id, parent_id, kind, name, tags,
      share_code, share_expires_at, allow_upload, image_host, referer_allowlist FROM entries
      WHERE kind = 'folder' AND deleted_at IS NULL ORDER BY name COLLATE NOCASE, id`).all();
    const withCodes = await addFolderEntryCodes(db, results);
    return json({
      folders: withCodes.map(({ kind: _kind, ...item }) => ({
        ...item,
        allow_upload: Boolean(item.allow_upload),
        image_host: Boolean(item.image_host),
        referer_allowlist: parseAllowlistColumn(item.referer_allowlist),
        tags: JSON.parse(item.tags || "[]")
      }))
    });
  }
  if (pathname === "/api/folders" && method === "POST") {
    const body = await bodyJson(request);
    const parent = body?.parent ?? null;
    if (parent !== null && typeof parent !== "string") throw new HttpError(400, "目录标识无效");
    let refererAllowlist = null;
    if (body?.referer_allowlist !== undefined) {
      refererAllowlist = normalizeRefererAllowlist(body.referer_allowlist);
      if (refererAllowlist !== null && parent) {
        const parentChain = await getFolderChain(db, parent);
        if (!parentChain.exists) throw new HttpError(404, "目录已不存在");
        if (!isAllowlistSubset(refererAllowlist, parentChain.effectiveAllowlist)) {
          throw new HttpError(400, "子目录的白名单只能收缩，不能超出上级目录白名单范围");
        }
      }
    }
    return createEntry(db, {
      parent,
      kind: "folder",
      name: assertAllowedEntryName(body?.name),
      imageHost: Boolean(body?.image_host),
      refererAllowlist
    });
  }
  if (pathname === "/api/upload" && method === "POST") {
    const tags = normalizeTags(url.searchParams.get("tags"));
    const subpath = url.searchParams.get("subpath") || "";
    const parent = url.searchParams.get("parent") || null;
    if (adminAuth.tokenRow) precheckTokenDailyQuota(adminAuth.tokenRow, 0);
    return upload(request, db, env, {
      name: url.searchParams.get("name"),
      parent,
      tags,
      subpath,
      allowCreateSubfolders: Boolean(subpath),
      tokenRow: adminAuth.tokenRow,
      origin: url.origin
    });
  }
  const entry = pathname.match(/^\/api\/entries\/([a-f0-9-]{36})(\/(?:preview|download(?:\/[^/]+)?|stream-url))?$/);
  if (entry) {
    if (entry[2] === "/stream-url" && method === "POST") {
      return mintEntryStreamUrl(request, db, env, entry[1], url);
    }
    if (entry[2] && entry[2] !== "/stream-url" && (method === "GET" || method === "HEAD")) {
      const isPreview = entry[2] === "/preview";
      return content(request, db, env, "id", entry[1], isPreview, null, isPreview || url.searchParams.get("preview") === "1");
    }
    if (!entry[2] && method === "PATCH") return updateEntry(db, entry[1], await bodyJson(request), url);
    if (!entry[2] && method === "DELETE") return removeEntry(db, entry[1], env, url.searchParams.get("legacy"));
  }
  throw new HttpError(404, "接口不存在");
}

export default {
  __resetTestCaches() {
    cachedConfig = null;
    cachedConfigUntil = 0;
    cachedSessionVersion = null;
    cachedSessionVersionUntil = 0;
    cachedHmacSecret = null;
    cachedHmacKeyPromise = null;
    deviceLastTouchedCache.clear();
    filePathCache.clear();
  },
  async fetch(request, env, ctx) {
    const diag = wantsDiagTiming(request) ? createDiagContext() : null;
    const scopedEnv = diag ? Object.assign(Object.create(env), { __diag: diag }) : env;
    const maybePromoteAdminCookieForDiag = async () => {
      if (!diag || diag.authorized || !env?.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 8 || !env?.DB) return;
      const rawCookie = readCookie(request, sessionCookieName);
      if (!rawCookie) return;
      const verified = await verifySessionToken(rawCookie, env.ADMIN_TOKEN, database(env)).catch(() => null);
      if (verified) diag.authorized = true;
    };
    try {
      const res = await handle(request, scopedEnv, ctx);
      if (diag && !diag.authorized) await maybePromoteAdminCookieForDiag();
      return diag ? attachDiagServerTiming(res, diag) : res;
    } catch (error) {
      const pathname = new URL(request.url).pathname;
      const corsHeaders = pathname === "/api/image" || pathname.startsWith("/api/image/") ? imageApiCorsHeaders : undefined;
      const errHeaders = error instanceof HttpError && error.headers
        ? { ...(corsHeaders ?? {}), ...error.headers }
        : corsHeaders;
      const errRes = error instanceof HttpError
        ? json(error.code ? { error: error.message, code: error.code } : { error: error.message }, error.status, errHeaders)
        : json({ error: "服务暂不可用，请稍后重试" }, 500, corsHeaders);
      if (!(error instanceof HttpError)) {
        console.error(JSON.stringify({
          message: "unhandled_worker_error",
          method: request.method,
          path: pathname,
          error: error instanceof Error ? error.message : String(error)
        }));
      }
      if (diag && !diag.authorized) await maybePromoteAdminCookieForDiag();
      const finalErrRes = request.method === "HEAD"
        ? new Response(null, { status: errRes.status, headers: errRes.headers })
        : errRes;
      return diag ? attachDiagServerTiming(finalErrRes, diag) : finalErrRes;
    }
  },
  async scheduled(_controller, env, _ctx) {
    try {
      const db = await database(env);
      await db.batch([
        db.prepare(`DELETE FROM folder_file_links
          WHERE NOT EXISTS (SELECT 1 FROM entries f WHERE f.id = folder_file_links.file_id AND f.deleted_at IS NULL)
             OR NOT EXISTS (
               SELECT 1 FROM entries r
               WHERE r.share_code = folder_file_links.folder_code
                 AND r.deleted_at IS NULL
                 AND (r.share_expires_at IS NULL OR r.share_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
             )`),
        db.prepare(`DELETE FROM entries
          WHERE id IN (
            SELECT id FROM entries
            WHERE deleted_at IS NOT NULL
              AND deleted_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
            LIMIT 1000
          )`)
      ]);
    } catch (error) {
      console.error(JSON.stringify({
        message: "scheduled_cleanup_failed",
        error: error instanceof Error ? error.message : String(error)
      }));
    }
  }
};
