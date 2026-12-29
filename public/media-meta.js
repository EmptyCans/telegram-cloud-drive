const THUMB_DATA_URL_CACHE = new Map();
const MAX_THUMB_CACHE = 256;

function clampControlText(val, maxRunes) {
  if (typeof val !== "string") return "";
  const cleaned = val.replace(/[\u0000-\u001F\u007F]+/g, " ").trim();
  if (!cleaned) return "";
  const chars = Array.from(cleaned);
  return chars.length > maxRunes ? chars.slice(0, maxRunes).join("") : cleaned;
}

export function normalizeMediaMeta(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  const dur = Number(raw.duration);
  if (Number.isFinite(dur) && dur > 0 && dur <= 86400 * 30) {
    out.duration = Math.round(dur * 100) / 100;
  }
  const w = Number(raw.width);
  const h = Number(raw.height);
  if (Number.isInteger(w) && w > 0 && w <= 65535) out.width = w;
  if (Number.isInteger(h) && h > 0 && h <= 65535) out.height = h;
  const codec = clampControlText(raw.codec, 32);
  if (codec) out.codec = codec;
  const title = clampControlText(raw.title, 200);
  if (title) out.title = title;
  const artist = clampControlText(raw.artist, 200);
  if (artist) out.artist = artist;
  const album = clampControlText(raw.album, 200);
  if (album) out.album = album;
  const year = Number(raw.year);
  if (Number.isInteger(year) && year >= 1600 && year <= 3000) out.year = year;
  if (typeof raw.thumb_hash === "string") {
    const th = raw.thumb_hash.trim();
    if (th.length >= 16 && th.length <= 64 && /^[A-Za-z0-9+/=_-]+$/.test(th)) {
      out.thumb_hash = th;
    }
  }
  if (raw.has_thumb === true) out.has_thumb = true;
  return Object.keys(out).length > 0 ? out : null;
}

export function mergeMediaMeta(primary, fallback) {
  const a = normalizeMediaMeta(primary);
  const b = normalizeMediaMeta(fallback);
  if (!a) return b;
  if (!b) return a;
  return {
    ...b,
    ...a,
    has_thumb: Boolean(a.has_thumb || b.has_thumb) || undefined
  };
}

export function getEntryMediaMeta(item) {
  if (!item) return null;
  let sm = item.storage_meta;
  if (typeof sm === "string") {
    const trimmed = sm.trim();
    if (!trimmed) return null;
    try {
      sm = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!sm || typeof sm !== "object") return null;
  return normalizeMediaMeta(sm.media);
}

export function encodeMediaMetaHeader(meta) {
  const clean = normalizeMediaMeta(meta);
  if (!clean) return "";
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(clean));
    let bin = "";
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  } catch {
    return "";
  }
}

export function decodeMediaMetaHeader(rawB64) {
  if (typeof rawB64 !== "string" || !rawB64.trim() || rawB64.length > 8192) return null;
  try {
    const std = rawB64.trim().replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(std);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const jsonText = new TextDecoder("utf-8").decode(bytes);
    return normalizeMediaMeta(JSON.parse(jsonText));
  } catch {
    return null;
  }
}

export function formatCompactDuration(seconds) {
  const num = Number(seconds);
  if (!Number.isFinite(num) || num <= 0) return "";
  const total = Math.max(1, Math.round(num));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

export function formatDimensionsText(meta) {
  if (!meta || !(meta.width > 0) || !(meta.height > 0)) return "";
  return `${meta.width} × ${meta.height}`;
}

export function inferCoverMediaType(item, previewMime = "") {
  if (previewMime) return previewMime;
  const rawMime = typeof item?.mime === "string" ? item.mime.trim().toLowerCase() : "";
  if (/^(image|video|audio)\//.test(rawMime)) return rawMime;
  const name = typeof item?.name === "string" ? item.name.toLowerCase() : "";
  if (/\.(mp4|m4v|mov|mkv|webm|avi|ts|mts|m2ts|flv|wmv)$/.test(name)) return "video/x-matroska";
  if (/\.(mp3|flac|m4a|aac|ogg|oga|opus|wav|wma|ape)$/.test(name)) return "audio/octet-stream";
  return "";
}

export function formatArtistAlbum(meta, { includeYear = false } = {}) {
  if (!meta) return "";
  const parts = [meta.artist, meta.album].filter(Boolean);
  if (!parts.length) return "";
  let line = parts.join(" · ");
  if (includeYear && meta.year) line += ` (${meta.year})`;
  return line;
}

export function formatEntryMediaSummary(meta, { includeDuration = false } = {}) {
  if (!meta) return "";
  const parts = [];
  if (includeDuration && meta.duration > 0) {
    parts.push(formatCompactDuration(meta.duration));
  }
  const artistAlbum = formatArtistAlbum(meta);
  if (artistAlbum) {
    parts.push(artistAlbum);
  } else {
    const dims = formatDimensionsText(meta);
    if (dims) parts.push(dims);
    if (meta.codec) parts.push(meta.codec);
  }
  return parts.join(" · ");
}

/**
 * Standard compact ThumbHash encoder (RGBA -> Uint8Array), matching Go mediameta.EncodeThumbHash.
 */
export function rgbaToThumbHash(w, h, rgba) {
  if (w <= 0 || h <= 0 || w > 100 || h > 100 || !rgba || rgba.length < w * h * 4) return null;
  let avgR = 0;
  let avgG = 0;
  let avgB = 0;
  let avgA = 0;
  const n = w * h;
  for (let i = 0, j = 0; i < n; i += 1, j += 4) {
    const alpha = rgba[j + 3] / 255;
    avgR += (alpha / 255) * rgba[j];
    avgG += (alpha / 255) * rgba[j + 1];
    avgB += (alpha / 255) * rgba[j + 2];
    avgA += alpha;
  }
  if (avgA > 0) {
    avgR /= avgA;
    avgG /= avgA;
    avgB /= avgA;
  }

  const hasAlpha = avgA < n;
  const lLimit = hasAlpha ? 5 : 7;
  const maxWH = Math.max(w, h);
  const lx = Math.max(1, Math.round((lLimit * w) / maxWH));
  const ly = Math.max(1, Math.round((lLimit * h) / maxWH));
  const l = new Float32Array(n);
  const p = new Float32Array(n);
  const q = new Float32Array(n);
  const a = new Float32Array(n);

  for (let i = 0, j = 0; i < n; i += 1, j += 4) {
    const alpha = rgba[j + 3] / 255;
    const r = avgR * (1 - alpha) + (alpha / 255) * rgba[j];
    const g = avgG * (1 - alpha) + (alpha / 255) * rgba[j + 1];
    const b = avgB * (1 - alpha) + (alpha / 255) * rgba[j + 2];
    l[i] = (r + g + b) / 3;
    p[i] = (r + g) / 2 - b;
    q[i] = r - g;
    a[i] = alpha;
  }

  function encodeChannel(channel, nx, ny) {
    let dc = 0;
    const ac = [];
    let scale = 0;
    const fx = new Float32Array(w);
    for (let cy = 0; cy < ny; cy += 1) {
      for (let cx = 0; cx * ny < nx * (ny - cy); cx += 1) {
        let f = 0;
        for (let x = 0; x < w; x += 1) {
          fx[x] = Math.cos((Math.PI / w) * cx * (x + 0.5));
        }
        for (let y = 0; y < h; y += 1) {
          const fy = Math.cos((Math.PI / h) * cy * (y + 0.5));
          const row = y * w;
          for (let x = 0; x < w; x += 1) {
            f += channel[row + x] * fx[x] * fy;
          }
        }
        f /= n;
        if (cx > 0 || cy > 0) {
          ac.push(f);
          scale = Math.max(scale, Math.abs(f));
        } else {
          dc = f;
        }
      }
    }
    if (scale > 0) {
      for (let i = 0; i < ac.length; i += 1) {
        ac[i] = 0.5 + (0.5 / scale) * ac[i];
      }
    }
    return [dc, ac, scale];
  }

  const [lDC, lAC, lScale] = encodeChannel(l, Math.max(3, lx), Math.max(3, ly));
  const [pDC, pAC, pScale] = encodeChannel(p, 3, 3);
  const [qDC, qAC, qScale] = encodeChannel(q, 3, 3);
  const [aDC, aAC, aScale] = hasAlpha ? encodeChannel(a, 5, 5) : [0, [], 0];

  const isLandscape = w > h;
  const header24 =
    Math.round(63 * lDC) |
    (Math.round(31.5 + 31.5 * pDC) << 6) |
    (Math.round(31.5 + 31.5 * qDC) << 12) |
    (Math.round(31 * lScale) << 18) |
    (hasAlpha ? 1 << 23 : 0);
  const header16 =
    (isLandscape ? ly : lx) |
    (Math.round(63 * pScale) << 3) |
    (Math.round(63 * qScale) << 9) |
    (isLandscape ? 1 << 15 : 0);

  const hash = [
    header24 & 255,
    (header24 >> 8) & 255,
    (header24 >> 16) & 255,
    header16 & 255,
    (header16 >> 8) & 255
  ];
  if (hasAlpha) {
    hash.push(Math.round(15 * aDC) | (Math.round(15 * aScale) << 4));
  }
  let acIndex = 0;
  for (const list of hasAlpha ? [lAC, pAC, qAC, aAC] : [lAC, pAC, qAC]) {
    for (const v of list) {
      const nib = Math.max(0, Math.min(15, Math.round(15 * v)));
      if ((acIndex & 1) === 0) hash.push(nib);
      else hash[hash.length - 1] |= nib << 4;
      acIndex += 1;
    }
  }
  return new Uint8Array(hash);
}

export function rgbaToThumbHashBase64(w, h, rgba) {
  const bytes = rgbaToThumbHash(w, h, rgba);
  if (!bytes) return "";
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/**
 * Decodes a binary ThumbHash into { w, h, rgba }.
 */
export function thumbHashToRGBA(hash) {
  if (!hash || hash.length < 5) return null;
  const header24 = hash[0] | (hash[1] << 8) | (hash[2] << 16);
  const header16 = hash[3] | (hash[4] << 8);
  const lDC = (header24 & 63) / 63;
  const pDC = ((header24 >> 6) & 63) / 31.5 - 1;
  const qDC = ((header24 >> 12) & 63) / 31.5 - 1;
  const lScale = ((header24 >> 18) & 31) / 31;
  const hasAlpha = (header24 >> 23) !== 0;
  const pScale = ((header16 >> 3) & 63) / 63;
  const qScale = ((header16 >> 9) & 63) / 63;
  const isLandscape = (header16 >> 15) !== 0;
  const lLimit = hasAlpha ? 5 : 7;
  const dim = Math.max(1, header16 & 7);
  const rawLx = isLandscape ? lLimit : dim;
  const rawLy = isLandscape ? dim : lLimit;
  const lx = Math.max(3, rawLx);
  const ly = Math.max(3, rawLy);
  const aDC = hasAlpha ? (hash[5] & 15) / 15 : 1;
  const aScale = hasAlpha ? ((hash[5] >> 4) & 15) / 15 : 0;

  const acStart = hasAlpha ? 6 : 5;
  let acIndex = 0;
  const decodeChannel = (nx, ny, scale) => {
    const ac = [];
    for (let cy = 0; cy < ny; cy += 1) {
      for (let cx = cy ? 0 : 1; cx * ny < nx * (ny - cy); cx += 1) {
        const byteIdx = acStart + (acIndex >> 1);
        const data = byteIdx < hash.length ? (hash[byteIdx] >> ((acIndex & 1) << 2)) & 15 : 7;
        ac.push((data / 7.5 - 1) * scale);
        acIndex += 1;
      }
    }
    return ac;
  };

  const lAC = decodeChannel(lx, ly, lScale);
  const pAC = decodeChannel(3, 3, pScale * 1.25);
  const qAC = decodeChannel(3, 3, qScale * 1.25);
  const aAC = hasAlpha ? decodeChannel(5, 5, aScale) : [];

  const ratio = rawLx / rawLy;
  const w = Math.max(1, Math.round(ratio > 1 ? 32 : 32 * ratio));
  const h = Math.max(1, Math.round(ratio > 1 ? 32 / ratio : 32));
  const rgba = new Uint8ClampedArray(w * h * 4);
  const fx = new Float32Array(Math.max(lx, hasAlpha ? 5 : 3));
  const fy = new Float32Array(Math.max(ly, hasAlpha ? 5 : 3));

  for (let y = 0, i = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1, i += 4) {
      let l = lDC;
      let p = pDC;
      let q = qDC;
      let a = aDC;

      const maxCx = Math.max(lx, hasAlpha ? 5 : 3);
      const maxCy = Math.max(ly, hasAlpha ? 5 : 3);
      for (let cx = 0; cx < maxCx; cx += 1) fx[cx] = Math.cos((Math.PI / w) * (x + 0.5) * cx);
      for (let cy = 0; cy < maxCy; cy += 1) fy[cy] = Math.cos((Math.PI / h) * (y + 0.5) * cy);

      for (let cy = 0, j = 0; cy < ly; cy += 1) {
        const fy2 = fy[cy] * 2;
        for (let cx = cy ? 0 : 1; cx * ly < lx * (ly - cy); cx += 1, j += 1) {
          l += lAC[j] * fx[cx] * fy2;
        }
      }
      for (let cy = 0, j = 0; cy < 3; cy += 1) {
        const fy2 = fy[cy] * 2;
        for (let cx = cy ? 0 : 1; cx < 3 - cy; cx += 1, j += 1) {
          const f = fx[cx] * fy2;
          p += pAC[j] * f;
          q += qAC[j] * f;
        }
      }
      if (hasAlpha) {
        for (let cy = 0, j = 0; cy < 5; cy += 1) {
          const fy2 = fy[cy] * 2;
          for (let cx = cy ? 0 : 1; cx < 5 - cy; cx += 1, j += 1) {
            a += aAC[j] * fx[cx] * fy2;
          }
        }
      }

      const b = l - (2 / 3) * p;
      const r = (3 * l - b + q) / 2;
      const g = r - q;
      rgba[i] = Math.max(0, Math.min(255, Math.round(r * 255)));
      rgba[i + 1] = Math.max(0, Math.min(255, Math.round(g * 255)));
      rgba[i + 2] = Math.max(0, Math.min(255, Math.round(b * 255)));
      rgba[i + 3] = Math.max(0, Math.min(255, Math.round(a * 255)));
    }
  }
  return { w, h, rgba };
}

export function thumbHashToDataURL(base64Hash) {
  if (typeof base64Hash !== "string" || !base64Hash.trim()) return "";
  const key = base64Hash.trim();
  const cached = THUMB_DATA_URL_CACHE.get(key);
  if (cached) {
    THUMB_DATA_URL_CACHE.delete(key);
    THUMB_DATA_URL_CACHE.set(key, cached);
    return cached;
  }
  if (typeof document === "undefined") return "";
  try {
    const std = key.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(std);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const decoded = thumbHashToRGBA(bytes);
    if (!decoded) return "";
    const canvas = document.createElement("canvas");
    canvas.width = decoded.w;
    canvas.height = decoded.h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return "";
    const imgData = new ImageData(decoded.rgba, decoded.w, decoded.h);
    ctx.putImageData(imgData, 0, 0);
    const url = canvas.toDataURL("image/png");
    if (THUMB_DATA_URL_CACHE.size >= MAX_THUMB_CACHE) {
      THUMB_DATA_URL_CACHE.delete(THUMB_DATA_URL_CACHE.keys().next().value);
    }
    THUMB_DATA_URL_CACHE.set(key, url);
    return url;
  } catch {
    return "";
  }
}

function detectMediaKindForUpload(file) {
  const type = (file?.type || "").toLowerCase();
  if (type.startsWith("video/")) return "video";
  if (type.startsWith("audio/")) return "audio";
  const name = (file?.name || "").toLowerCase();
  if (/\.(mp4|m4v|mov|mkv|webm|avi|ts|mts|m2ts)$/i.test(name)) return "video";
  if (/\.(mp3|flac|m4a|aac|ogg|oga|opus|wav)$/i.test(name)) return "audio";
  return "";
}

async function blobToBase64(blob) {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function renderSourceToThumbAndHash(source, srcW, srcH, maxDim = 320) {
  if (!(srcW > 0) || !(srcH > 0) || typeof document === "undefined") return null;
  const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
  const tw = Math.max(1, Math.round(srcW * scale));
  const th = Math.max(1, Math.round(srcH * scale));
  const canvas = document.createElement("canvas");
  canvas.width = tw;
  canvas.height = th;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.fillStyle = "#18181b";
  ctx.fillRect(0, 0, tw, th);
  ctx.drawImage(source, 0, 0, tw, th);

  const hashScale = Math.min(1, 64 / Math.max(tw, th));
  const hw = Math.max(1, Math.round(tw * hashScale));
  const hh = Math.max(1, Math.round(th * hashScale));
  let smallData;
  let mean = 128;
  let variance = 100;
  if (hw === tw && hh === th) {
    smallData = ctx.getImageData(0, 0, tw, th).data;
  } else {
    const hCanvas = document.createElement("canvas");
    hCanvas.width = hw;
    hCanvas.height = hh;
    const hCtx = hCanvas.getContext("2d", { willReadFrequently: true });
    if (!hCtx) return null;
    hCtx.drawImage(canvas, 0, 0, hw, hh);
    smallData = hCtx.getImageData(0, 0, hw, hh).data;
  }

  const count = hw * hh;
  if (count > 0) {
    let sum = 0;
    let sumSq = 0;
    for (let i = 0; i < smallData.length; i += 4) {
      const lum = 0.299 * smallData[i] + 0.587 * smallData[i + 1] + 0.114 * smallData[i + 2];
      sum += lum;
      sumSq += lum * lum;
    }
    mean = sum / count;
    variance = Math.max(0, sumSq / count - mean * mean);
  }

  const thumbHash = rgbaToThumbHashBase64(hw, hh, smallData);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
  if (!blob || blob.size === 0 || blob.size > 180 * 1024) {
    return { thumbHash, thumbBase64: "", mean, stddev: Math.sqrt(variance) };
  }
  const thumbBase64 = await blobToBase64(blob);
  return { thumbHash, thumbBase64, mean, stddev: Math.sqrt(variance) };
}

async function extractVideoUploadMedia(file, signal) {
  if (typeof document === "undefined") return null;
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.preload = "metadata";
  video.muted = true;
  video.playsInline = true;

  const waitEvent = (targetTime = null, timeoutMs = 2600) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("timeout")), timeoutMs);
      const onAbort = () => finish(new Error("aborted"));
      const onError = () => finish(new Error("decode error"));
      const onMeta = () => {
        if (targetTime === null) finish();
      };
      const onSeeked = () => finish();
      const onLoadedData = () => {
        if (targetTime === null && video.readyState >= 2) finish();
      };
      function finish(err) {
        clearTimeout(timer);
        video.removeEventListener("loadedmetadata", onMeta);
        video.removeEventListener("loadeddata", onLoadedData);
        video.removeEventListener("seeked", onSeeked);
        video.removeEventListener("error", onError);
        signal?.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve();
      }
      video.addEventListener("loadedmetadata", onMeta);
      video.addEventListener("loadeddata", onLoadedData);
      video.addEventListener("seeked", onSeeked);
      video.addEventListener("error", onError);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      if (targetTime !== null) {
        try {
          video.currentTime = targetTime;
        } catch (e) {
          finish(e);
        }
      }
    });

  try {
    const metaPromise = waitEvent(null, 2400);
    video.src = url;
    await metaPromise;

    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const width = video.videoWidth || 0;
    const height = video.videoHeight || 0;
    if (!width || !height) {
      return duration > 0 ? { meta: normalizeMediaMeta({ duration }), thumbBase64: "" } : null;
    }

    const seek1 = duration > 0.4 ? Math.min(4, Math.max(0.12, duration * 0.1)) : 0.05;
    await waitEvent(seek1, 2000).catch(() => {});
    let frame = await renderSourceToThumbAndHash(video, width, height, 320);

    const isNearSolid = frame && ((frame.mean < 14 && frame.stddev < 8) || (frame.mean > 243 && frame.stddev < 6));
    if (isNearSolid && duration > 2.5 && !signal?.aborted) {
      const seek2 = Math.min(14, duration * 0.28);
      if (Math.abs(seek2 - seek1) > 0.4) {
        const ok2 = await waitEvent(seek2, 1600).then(() => true).catch(() => false);
        if (ok2) {
          const frame2 = await renderSourceToThumbAndHash(video, width, height, 320);
          if (frame2 && frame2.stddev > frame.stddev) frame = frame2;
        }
      }
    }

    const meta = normalizeMediaMeta({
      duration,
      width,
      height,
      thumb_hash: frame?.thumbHash || undefined,
      has_thumb: Boolean(frame?.thumbBase64) || undefined
    });
    return meta ? { meta, thumbBase64: frame?.thumbBase64 || "" } : null;
  } catch {
    return null;
  } finally {
    try {
      video.pause();
      video.removeAttribute("src");
      video.load();
    } catch {}
    URL.revokeObjectURL(url);
  }
}

function decodeSynchsafe32(b0, b1, b2, b3) {
  return ((b0 & 0x7f) << 21) | ((b1 & 0x7f) << 14) | ((b2 & 0x7f) << 7) | (b3 & 0x7f);
}

function decodeID3String(bytes) {
  if (!bytes || !bytes.length) return "";
  const enc = bytes[0];
  const body = bytes.subarray(1);
  let text = "";
  try {
    if (enc === 0) {
      text = new TextDecoder("iso-8859-1").decode(body);
    } else if (enc === 1) {
      text = new TextDecoder("utf-16").decode(body);
    } else if (enc === 2) {
      text = new TextDecoder("utf-16be").decode(body);
    } else {
      text = new TextDecoder("utf-8").decode(body);
    }
  } catch {
    return "";
  }
  return text.split("\0")[0].trim();
}

function parseID3APIC(data, isV22 = false) {
  if (!data || data.length < 8) return null;
  const enc = data[0];
  let pos = 1;
  if (isV22) {
    pos += 3;
  } else {
    while (pos < data.length && data[pos] !== 0) pos += 1;
    pos += 1;
  }
  if (pos >= data.length) return null;
  pos += 1; // picture type
  if (enc === 1 || enc === 2) {
    while (pos + 1 < data.length && !(data[pos] === 0 && data[pos + 1] === 0)) pos += 2;
    pos += 2;
  } else {
    while (pos < data.length && data[pos] !== 0) pos += 1;
    pos += 1;
  }
  if (pos >= data.length || data.length - pos < 32) return null;
  return data.subarray(pos);
}

function parseAudioHeadSlice(buf) {
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  const out = { meta: {}, coverBytes: null };
  if (bytes.length < 12) return out;

  // FLAC ("fLaC")
  if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
    out.meta.codec = "FLAC";
    let pos = 4;
    while (pos + 4 <= bytes.length) {
      const last = (bytes[pos] & 0x80) !== 0;
      const btype = bytes[pos] & 0x7f;
      const blen = (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
      pos += 4;
      if (pos + blen > bytes.length) break;
      const block = bytes.subarray(pos, pos + blen);
      if (btype === 0 && blen >= 18) {
        const sr = (block[10] << 12) | (block[11] << 4) | (block[12] >> 4);
        const hi = block[13] & 0x0f;
        const lo = ((block[14] << 24) >>> 0) + (block[15] << 16) + (block[16] << 8) + block[17];
        const samples = hi * 4294967296 + lo;
        if (sr > 0 && samples > 0) out.meta.duration = samples / sr;
      } else if (btype === 4 && blen >= 8) {
        const dv = new DataView(block.buffer, block.byteOffset, block.byteLength);
        let p = 0;
        const vlen = dv.getUint32(p, true);
        p += 4 + vlen;
        if (p + 4 <= block.length) {
          const count = Math.min(256, dv.getUint32(p, true));
          p += 4;
          const dec = new TextDecoder("utf-8");
          for (let i = 0; i < count && p + 4 <= block.length; i += 1) {
            const clen = dv.getUint32(p, true);
            p += 4;
            if (p + clen > block.length) break;
            const raw = dec.decode(block.subarray(p, p + clen));
            p += clen;
            const eq = raw.indexOf("=");
            if (eq > 0) {
              const k = raw.slice(0, eq).trim().toUpperCase();
              const v = raw.slice(eq + 1).trim();
              if (k === "TITLE" && !out.meta.title) out.meta.title = v;
              else if (k === "ARTIST" && !out.meta.artist) out.meta.artist = v;
              else if (k === "ALBUM" && !out.meta.album) out.meta.album = v;
              else if ((k === "DATE" || k === "YEAR") && !out.meta.year) {
                const ym = /^(\d{4})/.exec(v);
                if (ym) out.meta.year = Number(ym[1]);
              }
            }
          }
        }
      } else if (btype === 6 && blen >= 32 && !out.coverBytes) {
        const dv = new DataView(block.buffer, block.byteOffset, block.byteLength);
        let p = 4;
        const mimeLen = dv.getUint32(p, false);
        p += 4 + mimeLen;
        if (p + 4 <= block.length) {
          const descLen = dv.getUint32(p, false);
          p += 4 + descLen + 16;
          if (p + 4 <= block.length) {
            const dataLen = dv.getUint32(p, false);
            p += 4;
            if (dataLen > 32 && p + dataLen <= block.length) {
              out.coverBytes = block.subarray(p, p + dataLen);
            }
          }
        }
      }
      pos += blen;
      if (last) break;
    }
    return out;
  }

  // ID3v2 ("ID3")
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    const ver = bytes[3];
    const flags = bytes[5];
    const tagSize = decodeSynchsafe32(bytes[6], bytes[7], bytes[8], bytes[9]);
    const end = Math.min(bytes.length, 10 + tagSize);
    let pos = 10;
    if ((flags & 0x40) !== 0 && pos + 4 <= end) {
      const extSize = ver === 4
        ? decodeSynchsafe32(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3])
        : view.getUint32(pos, false);
      pos += extSize >= 4 ? extSize : 4;
    }
    const headerLen = ver === 2 ? 6 : 10;
    while (pos + headerLen <= end) {
      if (bytes[pos] === 0) break;
      let fid = "";
      let fsize = 0;
      if (ver === 2) {
        fid = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2]);
        fsize = (bytes[pos + 3] << 16) | (bytes[pos + 4] << 8) | bytes[pos + 5];
      } else {
        fid = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
        fsize = ver === 4
          ? decodeSynchsafe32(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7])
          : view.getUint32(pos + 4, false);
      }
      pos += headerLen;
      if (fsize <= 0 || pos + fsize > end) break;
      const fdata = bytes.subarray(pos, pos + fsize);
      pos += fsize;
      if (fid === "TIT2" || fid === "TT2") out.meta.title ||= decodeID3String(fdata);
      else if (fid === "TPE1" || fid === "TP1") out.meta.artist ||= decodeID3String(fdata);
      else if (fid === "TALB" || fid === "TAL") out.meta.album ||= decodeID3String(fdata);
      else if (fid === "TDRC" || fid === "TYER" || fid === "TYE") {
        const ym = /^(\d{4})/.exec(decodeID3String(fdata));
        if (ym && !out.meta.year) out.meta.year = Number(ym[1]);
      } else if ((fid === "APIC" || fid === "PIC") && !out.coverBytes) {
        out.coverBytes = parseID3APIC(fdata, ver === 2);
      }
    }
  }
  return out;
}

async function probeAudioDuration(file, signal) {
  if (typeof document === "undefined") return 0;
  const url = URL.createObjectURL(file);
  const audio = document.createElement("audio");
  audio.preload = "metadata";
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("timeout")), 1800);
      const onMeta = () => finish();
      const onErr = () => finish(new Error("err"));
      const onAbort = () => finish(new Error("abort"));
      function finish(err) {
        clearTimeout(timer);
        audio.removeEventListener("loadedmetadata", onMeta);
        audio.removeEventListener("error", onErr);
        signal?.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve();
      }
      audio.addEventListener("loadedmetadata", onMeta, { once: true });
      audio.addEventListener("error", onErr, { once: true });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      audio.src = url;
    });
    return Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
  } catch {
    return 0;
  } finally {
    try {
      audio.removeAttribute("src");
      audio.load();
    } catch {}
    URL.revokeObjectURL(url);
  }
}

async function extractAudioUploadMedia(file, signal) {
  try {
    const headSlice = file.slice(0, Math.min(file.size, 1024 * 1024));
    const parsed = parseAudioHeadSlice(await headSlice.arrayBuffer());
    if (signal?.aborted) return null;

    if (!(parsed.meta.duration > 0)) {
      const probed = await probeAudioDuration(file, signal);
      if (probed > 0) parsed.meta.duration = probed;
    }

    let thumbBase64 = "";
    if (parsed.coverBytes && typeof createImageBitmap === "function" && !signal?.aborted) {
      try {
        const bmp = await createImageBitmap(new Blob([parsed.coverBytes]));
        try {
          const rendered = await renderSourceToThumbAndHash(bmp, bmp.width, bmp.height, 320);
          if (rendered) {
            if (rendered.thumbHash) parsed.meta.thumb_hash = rendered.thumbHash;
            if (rendered.thumbBase64) {
              thumbBase64 = rendered.thumbBase64;
              parsed.meta.has_thumb = true;
            }
          }
        } finally {
          bmp.close();
        }
      } catch {}
    }

    const meta = normalizeMediaMeta(parsed.meta);
    return meta ? { meta, thumbBase64 } : null;
  } catch {
    return null;
  }
}

/**
 * Best-effort bounded client pre-extractor for video & audio uploads.
 * Never throws; returns { meta, metaHeader, thumbBase64 } or null.
 */
export async function extractClientUploadMedia(file, signal = null) {
  const kind = detectMediaKindForUpload(file);
  if (!kind || !file || !(file.size > 0)) return null;
  const extracted = kind === "video"
    ? await extractVideoUploadMedia(file, signal)
    : await extractAudioUploadMedia(file, signal);
  if (!extracted?.meta) return null;
  const metaHeader = encodeMediaMetaHeader(extracted.meta);
  if (!metaHeader) return null;
  return {
    meta: extracted.meta,
    metaHeader,
    thumbBase64: extracted.thumbBase64 || ""
  };
}
