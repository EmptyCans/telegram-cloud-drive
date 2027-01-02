import {
  isDiagnosticsEnabled,
  parseServerTimingHeader,
  recordMediaExperienceEvent,
  reportCoverDiagnostics
} from "../core/diagnostics.js";
import { thumbHashToDataURL } from "./media-meta.js";

const coverBlobCache = new Map();
const maxCachedCovers = 240;
let coverCacheBytes = 0;

function rememberCover(key, blob) {
  if (!blob) return;
  const existing = coverBlobCache.get(key);
  if (existing) {
    coverCacheBytes -= existing.size || 0;
    coverBlobCache.delete(key);
  } else if (coverBlobCache.size >= maxCachedCovers) {
    const oldestKey = coverBlobCache.keys().next().value;
    const oldest = coverBlobCache.get(oldestKey);
    coverCacheBytes -= oldest?.size || 0;
    coverBlobCache.delete(oldestKey);
  }
  coverBlobCache.set(key, blob);
  coverCacheBytes = Math.max(0, coverCacheBytes + (blob.size || 0));
}

export function clearCoverCache() {
  coverBlobCache.clear();
  coverCacheBytes = 0;
  reportCoverDiagnostics({ cacheItems: 0, cacheBytes: 0, pending: 0, objectUrls: 0 });
}

function frameReady(video, signal) {
  return new Promise((resolve, reject) => {
    const ready = () => finish();
    const fail = () => finish(new Error("无法生成视频封面"));
    const timer = setTimeout(fail, 8000);
    function onMetadata() {
      if (video.readyState < 2 && Number.isFinite(video.duration) && video.duration > 0) {
        video.currentTime = Math.min(0.08, video.duration / 2);
      }
    }
    function finish(error) {
      clearTimeout(timer);
      video.removeEventListener("loadedmetadata", onMetadata);
      video.removeEventListener("loadeddata", ready);
      video.removeEventListener("seeked", ready);
      video.removeEventListener("error", fail);
      signal.removeEventListener("abort", fail);
      if (error) reject(error);
      else resolve();
    }
    video.addEventListener("loadedmetadata", onMetadata, { once: true });
    video.addEventListener("loadeddata", ready, { once: true });
    video.addEventListener("seeked", ready, { once: true });
    video.addEventListener("error", fail, { once: true });
    signal.addEventListener("abort", fail, { once: true });
    if (signal.aborted) fail();
  });
}

async function resize(source, width, height) {
  if (!width || !height) return null;
  const scale = Math.min(1, 240 / width, 160 / height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  canvas.getContext("2d").drawImage(source, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/webp", 0.82));
}

async function makeVideoCoverFromUrl(url, signal, revokeAfter = false) {
  const video = document.createElement("video");
  video.preload = "metadata";
  video.muted = true;
  video.playsInline = true;
  try {
    const ready = frameReady(video, signal);
    video.src = url;
    await ready;
    return await resize(video, video.videoWidth, video.videoHeight);
  } finally {
    video.removeAttribute("src");
    video.load();
    if (revokeAfter) URL.revokeObjectURL(url);
  }
}

async function makeCover(blob, type, signal) {
  if (!blob || blob.size === 0) return null;
  const source = blob.slice(0, blob.size, type);
  if (type.startsWith("image/")) {
    const image = await createImageBitmap(source);
    try {
      return await resize(image, image.width, image.height);
    } finally {
      image.close();
    }
  }
  return makeVideoCoverFromUrl(URL.createObjectURL(source), signal, true);
}

function replaceTileVisualKeepBadges(tile, imageNode) {
  const badges = [...tile.querySelectorAll(".tile-duration-badge")];
  tile.replaceChildren(imageNode, ...badges);
}

export function observeCovers(grid, headers, options = {}) {
  const controller = new AbortController();
  const { signal } = controller;
  const urls = new Set();
  const observedTiles = new WeakSet();
  const tileObjectUrls = new WeakMap();
  const pendingImages = [];
  const pendingVideos = [];
  const hasBearer = Boolean(headers?.Authorization);
  const credentials = options.credentials ?? (hasBearer ? "same-origin" : "omit");
  const keyPrefix = (hasBearer || credentials !== "omit") ? "auth:" : "pub:";
  let active = 0;

  function mountThumbHash(tile) {
    const hash = tile.dataset.thumbHash;
    if (!hash) return false;
    const dataUrl = thumbHashToDataURL(hash);
    if (!dataUrl) return false;
    const type = tile.dataset.coverType || "";
    const image = document.createElement("img");
    image.alt = "";
    image.decoding = "async";
    image.className = "is-thumbhash-img";
    image.src = dataUrl;
    tile.classList.add("media-cover", "media-cover-instant", "is-thumbhash");
    tile.classList.toggle("video-cover", type.startsWith("video/"));
    replaceTileVisualKeepBadges(tile, image);
    return true;
  }

  function mountCover(tile, cover, type = "", immediate = false) {
    const prevUrl = tileObjectUrls.get(tile);
    if (prevUrl) {
      URL.revokeObjectURL(prevUrl);
      urls.delete(prevUrl);
    }
    const url = URL.createObjectURL(cover);
    urls.add(url);
    tileObjectUrls.set(tile, url);
    const image = document.createElement("img");
    image.alt = "";
    image.decoding = "async";
    image.src = url;
    tile.classList.remove("is-thumbhash");
    tile.classList.add("media-cover");
    tile.classList.toggle("media-cover-instant", immediate);
    tile.classList.toggle("video-cover", type.startsWith("video/"));
    replaceTileVisualKeepBadges(tile, image);
  }

  function syncCoverDiag() {
    if (!isDiagnosticsEnabled()) return;
    reportCoverDiagnostics({
      cacheItems: coverBlobCache.size,
      cacheBytes: coverCacheBytes,
      pending: pendingImages.length + pendingVideos.length + active,
      objectUrls: urls.size
    });
  }

  async function fill(tile) {
    const type = tile.dataset.coverType || "";
    const sourceUrl = tile.dataset.coverSource;
    if (!sourceUrl) return;
    const cacheKey = keyPrefix + sourceUrl;
    const cached = coverBlobCache.get(cacheKey);
    if (cached) {
      rememberCover(cacheKey, cached);
      if (!signal.aborted) mountCover(tile, cached, type, true);
      syncCoverDiag();
      return;
    }
    const diagOn = isDiagnosticsEnabled();
    const t0 = diagOn ? performance.now() : 0;
    let serverPhases = [];
    let fetchMs = 0;
    let usedVideoFallback = false;
    let cover;
    const isDedicatedThumb = /[?&]thumb=1(?:&|$)/.test(sourceUrl);
    if (!isDedicatedThumb && !hasBearer && type.startsWith("video/")) {
      usedVideoFallback = true;
      const separator = sourceUrl.includes("?") ? "&" : "?";
      cover = await makeVideoCoverFromUrl(sourceUrl + separator + "preview=1", signal, false);
    } else {
      const response = await fetch(sourceUrl, {
        credentials,
        ...(hasBearer ? { headers } : {}),
        signal,
        priority: "low"
      });
      if (!response.ok || response.status === 204) return;
      if (diagOn) {
        fetchMs = Math.round((performance.now() - t0) * 10) / 10;
        serverPhases = parseServerTimingHeader(response.headers.get("Server-Timing") || "");
      }
      const responseType = response.headers.get("Content-Type")?.split(";")[0].trim() || type;
      const blob = await response.blob();
      if (!blob || blob.size === 0) return;
      cover = await makeCover(blob, responseType, signal);
    }
    if (!cover || signal.aborted) return;
    rememberCover(cacheKey, cover);
    mountCover(tile, cover, type);
    if (diagOn) {
      syncCoverDiag();
      const totalMs = Math.round((performance.now() - t0) * 10) / 10;
      if (totalMs >= 600 || usedVideoFallback) {
        const decodeMs = Math.max(0, Math.round((totalMs - fetchMs) * 10) / 10);
        const label = tile.closest("[data-entry-name]")?.dataset?.entryName || sourceUrl.split("?")[0];
        recordMediaExperienceEvent({
          kind: "thumb",
          action: usedVideoFallback ? "video_cover" : "thumb_tile",
          level: totalMs >= 1500 ? "warn" : "info",
          name: label,
          size: cover.size || 0,
          durMs: totalMs,
          ttfbMs: fetchMs,
          detail: `webp ${Math.round((cover.size || 0) / 1024)} KiB`,
          phases: [
            ...serverPhases,
            ...(decodeMs >= 1 ? [{ name: "canvas_webp", dur_ms: decodeMs }] : [])
          ]
        });
      }
    }
  }

  function processQueue() {
    while (!signal.aborted && active < 4 && (pendingImages.length || pendingVideos.length)) {
      active += 1;
      const next = pendingImages.shift() ?? pendingVideos.shift();
      fill(next).catch(() => {
        // Keep the ThumbHash placeholder or file icon if no sharp cover can be rendered.
      }).finally(() => {
        active -= 1;
        processQueue();
      });
    }
  }

  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      const isLegacyVideoProbe =
        entry.target.dataset.coverType?.startsWith("video/") &&
        !/[?&]thumb=1(?:&|$)/.test(entry.target.dataset.coverSource || "");
      const bucket = isLegacyVideoProbe ? pendingVideos : pendingImages;
      bucket.push(entry.target);
    }
    processQueue();
  }, { rootMargin: "160px" });

  function observe(container) {
    if (!container) return;
    const selector = "[data-cover-type], [data-thumb-hash]";
    const candidates = container.matches?.(selector)
      ? [container]
      : container.querySelectorAll(selector);
    for (const tile of candidates) {
      if (observedTiles.has(tile)) continue;
      observedTiles.add(tile);
      const sourceUrl = tile.dataset.coverSource;
      if (sourceUrl) {
        const cacheKey = keyPrefix + sourceUrl;
        const cached = coverBlobCache.get(cacheKey);
        if (cached) {
          rememberCover(cacheKey, cached);
          mountCover(tile, cached, tile.dataset.coverType || "", true);
          continue;
        }
      }
      if (tile.dataset.thumbHash) {
        mountThumbHash(tile);
      }
      if (sourceUrl) {
        observer.observe(tile);
      }
    }
  }
  observe(grid);
  function disconnect() {
    observer.disconnect();
    controller.abort();
    pendingImages.length = 0;
    pendingVideos.length = 0;
    for (const url of urls) URL.revokeObjectURL(url);
    urls.clear();
    syncCoverDiag();
  }
  return { observe, disconnect };
}
