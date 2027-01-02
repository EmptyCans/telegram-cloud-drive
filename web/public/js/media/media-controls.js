import { localizeValue } from "../core/drive-i18n.js";
import {
  flushClientDiagEvents,
  isDiagnosticsEnabled,
  publishMediaTelemetry,
  recordMediaExperienceEvent,
  registerActiveImageBitmap,
  subscribeDiagnostics,
  subscribeStreamTelemetry,
  unregisterActiveImageBitmap
} from "../core/diagnostics.js";
import { thumbHashToDataURL } from "./media-meta.js";
import {
  MAX_LYRICS_BYTES,
  MAX_SUBTITLE_BYTES,
  extractEmbeddedAudioLyrics,
  findActiveLyricIndex,
  findActiveSubtitleCues,
  parseLyrics,
  parseSubtitles
} from "./media-tracks.js";

const VOLUME_STORAGE_KEY = "tcd-media-volume";
const MUTED_STORAGE_KEY = "tcd-media-muted";
const PROGRESS_STORAGE_KEY = "tcd-media-progress-v1";
const LYRICS_OPEN_STORAGE_KEY = "tcd-lyrics-open";
const TRACK_OFFSET_STORAGE_KEY = "tcd-track-offset-v1";
const SUB_SCALE_STORAGE_KEY = "tcd-sub-scale";
const SUB_BG_STORAGE_KEY = "tcd-sub-bg";
const PROGRESS_MAX_ITEMS = 200;
const PROGRESS_MIN_DURATION_SEC = 15;
const PROGRESS_MIN_POSITION_SEC = 3;
const PROGRESS_END_MARGIN_SEC = 3;
const PROGRESS_SAVE_THROTTLE_MS = 3000;
const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];

function readProgressStore() {
  try {
    const raw = localStorage.getItem(PROGRESS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}
  return {};
}

function writeProgressStore(store) {
  try {
    const keys = Object.keys(store);
    let out = store;
    if (keys.length > PROGRESS_MAX_ITEMS) {
      const sorted = keys
        .map((k) => [k, Number(store[k]?.u) || 0])
        .sort((a, b) => b[1] - a[1])
        .slice(0, PROGRESS_MAX_ITEMS);
      out = {};
      for (const [k] of sorted) out[k] = store[k];
    }
    localStorage.setItem(PROGRESS_STORAGE_KEY, JSON.stringify(out));
  } catch {}
}

export function removeMediaProgress(mediaKey) {
  if (!mediaKey) return;
  const store = readProgressStore();
  if (!(mediaKey in store)) return;
  delete store[mediaKey];
  writeProgressStore(store);
}

export function readMediaProgress(mediaKey, duration = 0) {
  if (!mediaKey) return null;
  const entry = readProgressStore()[mediaKey];
  if (!entry || !Number.isFinite(entry.t)) return null;
  if (Number.isFinite(duration) && duration > 0) {
    if (duration < PROGRESS_MIN_DURATION_SEC) return null;
    if (entry.t < PROGRESS_MIN_POSITION_SEC) return null;
    if (entry.t >= duration - PROGRESS_END_MARGIN_SEC || entry.t / duration >= 0.98) {
      removeMediaProgress(mediaKey);
      return null;
    }
    if (Number.isFinite(entry.d) && entry.d > 0 && Math.abs(entry.d - duration) > Math.max(2, duration * 0.02)) {
      removeMediaProgress(mediaKey);
      return null;
    }
  }
  return entry.t;
}

export function saveMediaProgress(mediaKey, currentTime, duration) {
  if (!mediaKey || !Number.isFinite(duration) || duration < PROGRESS_MIN_DURATION_SEC || !Number.isFinite(currentTime)) {
    return;
  }
  if (currentTime < PROGRESS_MIN_POSITION_SEC || currentTime >= duration - PROGRESS_END_MARGIN_SEC || currentTime / duration >= 0.98) {
    removeMediaProgress(mediaKey);
    return;
  }
  const store = readProgressStore();
  store[mediaKey] = {
    t: Math.round(currentTime * 10) / 10,
    d: Math.round(duration * 10) / 10,
    u: Math.floor(Date.now() / 1000)
  };
  writeProgressStore(store);
}

export function clearSavedMediaProgress() {
  try {
    localStorage.removeItem(PROGRESS_STORAGE_KEY);
  } catch {}
}

function readSavedVolume() {
  try {
    const raw = Number.parseFloat(localStorage.getItem(VOLUME_STORAGE_KEY) ?? "");
    if (Number.isFinite(raw) && raw >= 0 && raw <= 1) return raw;
  } catch {}
  return 1;
}

function readSavedMuted() {
  try {
    return localStorage.getItem(MUTED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function saveVolumePrefs(volume, muted) {
  try {
    localStorage.setItem(VOLUME_STORAGE_KEY, String(Math.max(0, Math.min(1, volume))));
    localStorage.setItem(MUTED_STORAGE_KEY, muted ? "1" : "0");
  } catch {}
}

function readLyricsOpenPref() {
  try {
    return localStorage.getItem(LYRICS_OPEN_STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
}

function saveLyricsOpenPref(open) {
  try {
    localStorage.setItem(LYRICS_OPEN_STORAGE_KEY, open ? "1" : "0");
  } catch {}
}

function readSubScalePref() {
  try {
    const raw = localStorage.getItem(SUB_SCALE_STORAGE_KEY);
    if (raw === "sm" || raw === "md" || raw === "lg") return raw;
  } catch {}
  return "md";
}

function saveSubScalePref(val) {
  try {
    localStorage.setItem(SUB_SCALE_STORAGE_KEY, val);
  } catch {}
}

function readSubBgPref() {
  try {
    const raw = localStorage.getItem(SUB_BG_STORAGE_KEY);
    if (raw === "outline" || raw === "box") return raw;
  } catch {}
  return "outline";
}

function saveSubBgPref(val) {
  try {
    localStorage.setItem(SUB_BG_STORAGE_KEY, val);
  } catch {}
}

export function readTrackOffset(trackKey) {
  if (!trackKey) return 0;
  try {
    const raw = localStorage.getItem(TRACK_OFFSET_STORAGE_KEY);
    if (!raw) return 0;
    const map = JSON.parse(raw);
    const val = Number(map?.[trackKey]?.o);
    if (Number.isFinite(val) && Math.abs(val) <= 60) {
      return Math.round(val * 10) / 10;
    }
  } catch {}
  return 0;
}

export function saveTrackOffset(trackKey, offsetSec) {
  if (!trackKey) return;
  try {
    const raw = localStorage.getItem(TRACK_OFFSET_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    const store = (parsed && typeof parsed === "object" && !Array.isArray(parsed)) ? parsed : {};
    const clean = Math.round(Math.max(-60, Math.min(60, Number(offsetSec) || 0)) * 10) / 10;
    if (Math.abs(clean) < 0.05) {
      delete store[trackKey];
    } else {
      store[trackKey] = { o: clean, u: Math.floor(Date.now() / 1000) };
    }
    const keys = Object.keys(store);
    let out = store;
    if (keys.length > 120) {
      const top = keys
        .map((k) => [k, Number(store[k]?.u) || 0])
        .sort((a, b) => b[1] - a[1])
        .slice(0, 120);
      out = {};
      for (const [k] of top) out[k] = store[k];
    }
    localStorage.setItem(TRACK_OFFSET_STORAGE_KEY, JSON.stringify(out));
  } catch {}
}

function formatOffsetLabel(sec) {
  const clean = Math.round((Number(sec) || 0) * 10) / 10;
  if (Math.abs(clean) < 0.05) return "0.0s";
  return `${clean > 0 ? "+" : ""}${clean.toFixed(1)}s`;
}

async function readBoundedResponseBytes(resp, maxBytes) {
  const lenHdr = Number(resp.headers?.get?.("Content-Length"));
  if (Number.isFinite(lenHdr) && lenHdr > maxBytes && resp.status !== 200) {
    throw new Error("track_too_large");
  }
  if (!resp.body || typeof resp.body.getReader !== "function") {
    const buf = await resp.arrayBuffer();
    return new Uint8Array(buf, 0, Math.min(buf.byteLength, maxBytes));
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const take = Math.min(value.byteLength, maxBytes - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
      if (total >= maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.byteLength;
  }
  return merged;
}

export function formatMediaDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "--:--";
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

export function playOrderLabelKey(playOrder) {
  if (playOrder === "sequential") return "顺序播放";
  if (playOrder === "one") return "单曲循环";
  if (playOrder === "shuffle") return "随机播放";
  return "列表循环";
}

export function createPlayOrderIcon(playOrder, size = 15.5) {
  if (playOrder === "sequential") {
    return makeSvg(["M3 7h15", "m14 3 4 4-4 4", "M3 17h18"], size);
  }
  if (playOrder === "one") {
    return makeSvg([
      "m17 2 4 4-4 4",
      "M3 11v-1a4 4 0 0 1 4-4h14",
      "m7 22-4-4 4-4",
      "M21 13v1a4 4 0 0 1-4 4H3",
      "M11 10.5 12.5 9v6"
    ], size);
  }
  if (playOrder === "shuffle") {
    return makeSvg([
      "m18 14 4 4-4 4",
      "m18 2 4 4-4 4",
      "M2 18h1.97a4 4 0 0 0 3.3-1.7l5.46-8.6A4 4 0 0 1 16.03 6H22",
      "M2 6h1.97a4 4 0 0 1 3.3 1.7l1.4 2.2",
      "M13.5 14.3l1.23 2A4 4 0 0 0 18.03 18H22"
    ], size);
  }
  return makeSvg(["m17 2 4 4-4 4", "M3 11v-1a4 4 0 0 1 4-4h14", "m7 22-4-4 4-4", "M21 13v1a4 4 0 0 1-4 4H3"], size);
}

export function createQueueListIcon(size = 15) {
  return makeSvg([
    "M3 6h13",
    "M3 12h10",
    "M3 18h10",
    "M19 10v8",
    "m19 10 3-1",
    { tag: "circle", cx: 17, cy: 18, r: 2 }
  ], size);
}

function makeSvg(paths, size = 16, viewBox = "0 0 24 24", strokeWidth = 1.85) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", String(strokeWidth));
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const spec of paths) {
    if (typeof spec === "string") {
      const p = document.createElementNS(ns, "path");
      p.setAttribute("d", spec);
      svg.append(p);
    } else {
      const el = document.createElementNS(ns, spec.tag || "path");
      for (const [k, v] of Object.entries(spec)) {
        if (k !== "tag") el.setAttribute(k, String(v));
      }
      svg.append(el);
    }
  }
  return svg;
}

function makeSolidPlayIcon(size = 18) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "currentColor");
  svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", "M7.5 5.25c0-1.02 1.12-1.64 1.99-1.1l10.2 6.35c.82.51.82 1.7 0 2.2l-10.2 6.35c-.87.54-1.99-.08-1.99-1.1V5.25Z");
  svg.append(p);
  return svg;
}

function makeSolidPauseIcon(size = 18) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "currentColor");
  svg.setAttribute("aria-hidden", "true");
  for (const x of [6.5, 13.75]) {
    const rect = document.createElementNS(ns, "rect");
    rect.setAttribute("x", String(x));
    rect.setAttribute("y", "4.75");
    rect.setAttribute("width", "3.75");
    rect.setAttribute("height", "14.5");
    rect.setAttribute("rx", "1.35");
    svg.append(rect);
  }
  return svg;
}

function volumeIconNode(volume, muted, size = 16) {
  if (muted || volume <= 0.01) {
    return makeSvg([
      "M11 5 6 9H2v6h4l5 4V5Z",
      "m22 9-6 6",
      "m16 9 6 6"
    ], size);
  }
  if (volume < 0.5) {
    return makeSvg([
      "M11 5 6 9H2v6h4l5 4V5Z",
      "M15.54 8.46a5 5 0 0 1 0 7.07"
    ], size);
  }
  return makeSvg([
    "M11 5 6 9H2v6h4l5 4V5Z",
    "M15.54 8.46a5 5 0 0 1 0 7.07",
    "M19.07 4.93a10 10 0 0 1 0 14.14"
  ], size);
}

function bindLocalizedTip(el, translate, key) {
  localizeValue(el, () => translate(key), "@aria-label");
  localizeValue(el, () => translate(key), "title");
}

function isTextInputTarget(target) {
  return Boolean(target?.closest?.("input:not([type='range']), textarea, select, [contenteditable]:not([contenteditable='false'])"));
}

function isPlayerKeyboardActive(root) {
  if (!root?.isConnected) return false;
  if (root.closest(".tcd-bg-media-park")) return false;
  const hostDialog = root.closest("dialog");
  if (hostDialog && !hostDialog.open) return false;
  const openDialogs = document.querySelectorAll("dialog[open]");
  if (openDialogs.length > 0) {
    const topDialog = openDialogs[openDialogs.length - 1];
    if (topDialog !== hostDialog) return false;
  }
  return true;
}

function formatHudBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB"];
  let v = n;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u += 1;
  }
  return `${u === 0 ? Math.round(v) : v.toFixed(v >= 100 ? 0 : 1)} ${units[u]}`;
}

function createMediaStatsHud(mediaEl, {
  kind = "video",
  entryId = "",
  mediaKey = "",
  name = "",
  src = "",
  fileSize = 0,
  mediaMeta = null,
  isLocalMode = false,
  translate = (s) => s,
  onToggle = null
} = {}) {
  const playerId = `${kind}-${entryId || mediaKey || Math.random().toString(36).slice(2, 8)}`;
  const panel = document.createElement("div");
  panel.className = `tcd-stats-hud is-${kind}`;
  panel.hidden = true;

  const head = document.createElement("div");
  head.className = "tcd-stats-head";
  const titleEl = document.createElement("strong");
  titleEl.className = "tcd-stats-title";
  localizeValue(titleEl, () => translate("详细统计"));
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "tcd-stats-close";
  closeBtn.append(makeSvg(["M18 6 6 18", "m6 6 12 12"], 12.5, "0 0 24 24", 2));
  bindLocalizedTip(closeBtn, translate, "关闭统计");
  head.append(titleEl, closeBtn);

  const grid = document.createElement("dl");
  grid.className = "tcd-stats-grid";
  const mkRow = (labelKey, onlyWhen = true) => {
    const wrap = document.createElement("div");
    wrap.className = "tcd-stats-row";
    wrap.hidden = !onlyWhen;
    const dt = document.createElement("dt");
    localizeValue(dt, () => translate(labelKey));
    const dd = document.createElement("dd");
    dd.textContent = "—";
    wrap.append(dt, dd);
    grid.append(wrap);
    return { wrap, dt, dd };
  };

  const rowFormat = mkRow("媒体规格");
  const rowTransport = mkRow("传输通道");
  const rowBuffer = mkRow("缓冲前瞻");
  const rowRate = mkRow("实时码率");
  const rowTtfb = mkRow("首包耗时");
  const rowStalls = mkRow("缓冲卡顿");
  const rowFrames = mkRow("解码 / 丢帧", kind === "video");
  const rowChunks = mkRow("分片命中", false);
  const rowChunkRtt = mkRow("分片延迟", false);

  panel.append(head, grid);

  let isOpen = false;
  let loadStartedAt = performance.now();
  let ttfbMs = 0;
  let initialReady = false;
  let firstFrameReported = false;
  let stallCount = 0;
  let stallTotalMs = 0;
  let stallStartedAt = 0;
  let longStallTimer = 0;
  let seekStartedAt = 0;
  let seekTargetSec = 0;
  let userSeeking = false;
  let lastBufSampleAt = performance.now();
  let lastBufBytesEst = 0;
  let lastRemoteChunks = 0;
  let smoothedBps = 0;
  let matchedStream = null;
  let tickTimer = 0;

  function computeBufferedAheadSec() {
    const cur = mediaEl.currentTime || 0;
    let ahead = 0;
    for (let i = 0; i < mediaEl.buffered.length; i += 1) {
      const s = mediaEl.buffered.start(i);
      const e = mediaEl.buffered.end(i);
      if (s <= cur + 0.5 && e > cur) {
        ahead = Math.max(ahead, e - cur);
      }
    }
    return ahead;
  }

  function computeTotalBufferedSec() {
    let total = 0;
    for (let i = 0; i < mediaEl.buffered.length; i += 1) {
      total += Math.max(0, mediaEl.buffered.end(i) - mediaEl.buffered.start(i));
    }
    return total;
  }

  function clearLongStallTimer() {
    if (longStallTimer) {
      clearTimeout(longStallTimer);
      longStallTimer = 0;
    }
  }

  function finishActiveStall(reason = "recovered") {
    clearLongStallTimer();
    if (stallStartedAt <= 0) return;
    const dur = Math.max(1, Math.round(performance.now() - stallStartedAt));
    stallTotalMs += dur;
    stallStartedAt = 0;
    if (dur >= 80 && isDiagnosticsEnabled()) {
      recordMediaExperienceEvent({
        isLocalMode,
        action: "rebuffer",
        level: dur >= 1000 || reason === "aborted" ? "warn" : "info",
        entryId,
        name,
        durMs: dur,
        dcId: matchedStream?.dc_id || 0,
        detail: `at ${formatMediaDuration(mediaEl.currentTime || 0)} · #${stallCount} (${reason})`,
        phases: [{ name: "stall", dur_ms: dur, meta: reason }],
        flushNow: reason === "aborted"
      });
    }
  }

  function finishActiveSeek() {
    if (seekStartedAt <= 0) return;
    const seekMs = Math.max(1, Math.round(performance.now() - seekStartedAt));
    seekStartedAt = 0;
    if (isDiagnosticsEnabled()) {
      const targetPos = Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : seekTargetSec;
      recordMediaExperienceEvent({
        isLocalMode,
        action: "seek",
        level: seekMs >= 1500 ? "warn" : "info",
        entryId,
        name,
        durMs: seekMs,
        dcId: matchedStream?.dc_id || 0,
        detail: `to ${formatMediaDuration(targetPos)} · buf=${computeBufferedAheadSec().toFixed(1)}s`,
        phases: [{ name: "seek_recover", dur_ms: seekMs }]
      });
    }
  }

  const onFirstData = () => {
    if (ttfbMs <= 0) {
      ttfbMs = Math.max(1, Math.round(performance.now() - loadStartedAt));
    }
  };
  const onCanPlay = () => {
    onFirstData();
    initialReady = true;
    if (!firstFrameReported) {
      firstFrameReported = true;
      if (isDiagnosticsEnabled()) {
        const readyMs = Math.max(1, Math.round(performance.now() - loadStartedAt));
        recordMediaExperienceEvent({
          isLocalMode,
          action: "first_frame",
          level: readyMs >= 2000 ? "warn" : "info",
          entryId,
          name,
          size: fileSize || matchedStream?.size || 0,
          durMs: readyMs,
          ttfbMs,
          dcId: matchedStream?.dc_id || 0,
          detail: `buf=${computeBufferedAheadSec().toFixed(1)}s`,
          phases: [
            { name: "ttfb", dur_ms: ttfbMs },
            { name: "decode_ready", dur_ms: Math.max(0, readyMs - ttfbMs) }
          ]
        });
      }
    }
    finishActiveSeek();
    finishActiveStall("recovered");
  };
  const onPlaying = () => {
    finishActiveSeek();
    finishActiveStall("recovered");
  };
  const onWaiting = () => {
    if (!initialReady || userSeeking || mediaEl.ended) return;
    if (stallStartedAt === 0) {
      stallCount += 1;
      stallStartedAt = performance.now();
      clearLongStallTimer();
      if (isDiagnosticsEnabled()) {
        longStallTimer = window.setTimeout(() => {
          longStallTimer = 0;
          if (stallStartedAt > 0 && isDiagnosticsEnabled()) {
            const elapsed = Math.round(performance.now() - stallStartedAt);
            recordMediaExperienceEvent({
              isLocalMode,
              action: "rebuffer_hang",
              level: "warn",
              entryId,
              name,
              durMs: elapsed,
              dcId: matchedStream?.dc_id || 0,
              detail: `at ${formatMediaDuration(mediaEl.currentTime || 0)} · #${stallCount} (>3s)`,
              phases: [{ name: "stalling", dur_ms: elapsed }],
              flushNow: true
            });
          }
        }, 3000);
      }
    }
  };
  const onSeeking = () => {
    userSeeking = true;
    clearLongStallTimer();
    stallStartedAt = 0;
    if (initialReady) {
      seekStartedAt = performance.now();
      seekTargetSec = mediaEl.currentTime || 0;
    }
  };
  const onSeeked = () => {
    userSeeking = false;
    if (mediaEl.readyState >= 3) {
      finishActiveSeek();
    }
  };
  const onMediaError = () => {
    if (!isDiagnosticsEnabled()) return;
    const code = mediaEl.error?.code || 0;
    const msg = mediaEl.error?.message || "decode_or_network_error";
    recordMediaExperienceEvent({
      isLocalMode,
      action: "media_error",
      level: "error",
      entryId,
      name,
      dcId: matchedStream?.dc_id || 0,
      detail: `code=${code} ${msg}`.trim(),
      flushNow: true
    });
  };

  mediaEl.addEventListener("loadedmetadata", onFirstData);
  mediaEl.addEventListener("loadeddata", onFirstData);
  mediaEl.addEventListener("canplay", onCanPlay);
  mediaEl.addEventListener("playing", onPlaying);
  mediaEl.addEventListener("waiting", onWaiting);
  mediaEl.addEventListener("seeking", onSeeking);
  mediaEl.addEventListener("seeked", onSeeked);
  mediaEl.addEventListener("error", onMediaError);

  const unsubStreams = subscribeStreamTelemetry((streams) => {
    if (!Array.isArray(streams)) return;
    const found = streams.find((s) => (entryId && s.entry_id === entryId) || (name && s.name === name));
    if (found) {
      matchedStream = found;
      if (isOpen) updateHudDOM();
    }
  });

  function sampleMetrics() {
    const now = performance.now();
    const dt = (now - lastBufSampleAt) / 1000;
    const dur = Number.isFinite(mediaEl.duration) && mediaEl.duration > 0
      ? mediaEl.duration
      : (mediaMeta?.duration > 0 ? mediaMeta.duration : 0);
    const knownBytes = matchedStream?.size || fileSize || 0;
    if (dt >= 0.4) {
      let deltaBytes = 0;
      if (matchedStream) {
        const curChunks = (matchedStream.remote_fetches || 0) + (matchedStream.l2_hits || 0);
        if (lastRemoteChunks > 0 && curChunks > lastRemoteChunks) {
          deltaBytes = (curChunks - lastRemoteChunks) * (matchedStream.chunk_size || 524288);
        }
        lastRemoteChunks = curChunks;
      }
      if (deltaBytes <= 0 && dur > 0 && knownBytes > 0) {
        const estBytes = (computeTotalBufferedSec() / dur) * knownBytes;
        if (lastBufBytesEst > 0 && estBytes > lastBufBytesEst) {
          deltaBytes = estBytes - lastBufBytesEst;
        }
        lastBufBytesEst = estBytes;
      }
      if (deltaBytes > 0) {
        const inst = deltaBytes / dt;
        smoothedBps = smoothedBps > 0 ? (smoothedBps * 0.6 + inst * 0.4) : inst;
      } else if (dt >= 1.5) {
        smoothedBps = smoothedBps < 2048 ? 0 : smoothedBps * 0.45;
      }
      lastBufSampleAt = now;
    }

    const bufferAheadSec = computeBufferedAheadSec();
    const activeStallMs = stallStartedAt > 0 ? (now - stallStartedAt) : 0;
    const totalStallMs = stallTotalMs + activeStallMs;

    let decodedFrames = 0;
    let droppedFrames = 0;
    if (kind === "video") {
      if (typeof mediaEl.getVideoPlaybackQuality === "function") {
        const q = mediaEl.getVideoPlaybackQuality();
        decodedFrames = Number(q?.totalVideoFrames || 0);
        droppedFrames = Number(q?.droppedVideoFrames || 0);
      } else {
        decodedFrames = Number(mediaEl.webkitDecodedFrameCount || 0);
        droppedFrames = Number(mediaEl.webkitDroppedFrameCount || 0);
      }
    }

    if (isDiagnosticsEnabled()) {
      publishMediaTelemetry({
        id: playerId,
        kind,
        entryId,
        mediaKey,
        name,
        src,
        dcId: matchedStream?.dc_id || 0,
        bufferAheadSec: Math.round(bufferAheadSec * 10) / 10,
        bitrateBps: Math.round(smoothedBps),
        ttfbMs,
        stallCount,
        stallTotalMs: Math.round(totalStallMs),
        decodedFrames,
        droppedFrames
      });
    }

    return {
      bufferAheadSec,
      totalStallMs,
      decodedFrames,
      droppedFrames,
      knownBytes
    };
  }

  function updateHudDOM() {
    const m = sampleMetrics();
    const ext = /\.([a-z0-9]{2,5})$/i.exec(name || "")?.[1]?.toUpperCase() || kind.toUpperCase();
    const codec = mediaMeta?.codec || ext;
    const fmtParts = [];
    if (kind === "video") {
      const vw = mediaEl.videoWidth || mediaMeta?.width || 0;
      const vh = mediaEl.videoHeight || mediaMeta?.height || 0;
      if (vw > 0 && vh > 0) fmtParts.push(`${vw}×${vh}`);
    }
    fmtParts.push(codec);
    if (m.knownBytes > 0) fmtParts.push(formatHudBytes(m.knownBytes));
    rowFormat.dd.textContent = fmtParts.join(" · ");

    const isBlob = String(src || "").startsWith("blob:");
    if (isBlob) {
      rowTransport.dd.textContent = "Blob Memory";
    } else if (isLocalMode || String(src || "").startsWith("/stream/")) {
      rowTransport.dd.textContent = matchedStream?.dc_id > 0
        ? `MTProto /stream · DC${matchedStream.dc_id}`
        : "MTProto /stream";
    } else {
      rowTransport.dd.textContent = "Cloud Edge Range";
    }

    rowBuffer.dd.textContent = `${m.bufferAheadSec.toFixed(1)} s`;
    rowBuffer.dd.classList.toggle("is-low", !mediaEl.paused && !mediaEl.ended && m.bufferAheadSec < 1.5);
    rowRate.dd.textContent = smoothedBps > 0 ? `${formatHudBytes(smoothedBps)}/s` : "0 B/s";
    rowTtfb.dd.textContent = ttfbMs > 0 ? `${ttfbMs} ms` : "…";
    rowStalls.dd.textContent = stallCount > 0
      ? `${stallCount} (${(m.totalStallMs / 1000).toFixed(1)} s)`
      : "0";
    rowStalls.dd.classList.toggle("is-low", stallCount > 0);

    if (kind === "video") {
      const dropPct = m.decodedFrames > 0 ? ((m.droppedFrames / m.decodedFrames) * 100).toFixed(1) : "0.0";
      rowFrames.dd.textContent = `${m.decodedFrames} / ${m.droppedFrames} (${dropPct}%)`;
    }

    if (matchedStream) {
      rowChunks.wrap.hidden = false;
      rowChunkRtt.wrap.hidden = false;
      rowChunks.dd.textContent = `L1 ${matchedStream.l1_hits || 0} · L2 ${matchedStream.l2_hits || 0} · Remote ${matchedStream.remote_fetches || 0} · Cancel ${matchedStream.canceled_prefetches || 0}`;
      rowChunkRtt.dd.textContent = `${(matchedStream.last_chunk_rtt_ms || 0).toFixed(0)} ms (avg ${(matchedStream.avg_chunk_rtt_ms || 0).toFixed(0)} ms)`;
    }
  }

  function syncTimerState() {
    clearInterval(tickTimer);
    tickTimer = 0;
    if (isDiagnosticsEnabled()) {
      tickTimer = window.setInterval(() => {
        if (isOpen) updateHudDOM();
        else sampleMetrics();
      }, isOpen ? 500 : 1200);
    }
  }

  function setOpen(next) {
    const target = Boolean(next && isDiagnosticsEnabled());
    isOpen = target;
    panel.hidden = !isOpen;
    onToggle?.(isOpen);
    if (isOpen) updateHudDOM();
    syncTimerState();
  }

  closeBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    setOpen(false);
  });

  const unsubDiag = subscribeDiagnostics(() => {
    if (!isDiagnosticsEnabled() && isOpen) {
      setOpen(false);
    } else {
      syncTimerState();
    }
    onToggle?.(isOpen);
  });

  syncTimerState();

  return {
    element: panel,
    isOpen: () => isOpen,
    toggle: () => setOpen(!isOpen),
    setOpen,
    resetLoadTimer() {
      loadStartedAt = performance.now();
      firstFrameReported = false;
    },
    destroy() {
      finishActiveStall("aborted");
      clearLongStallTimer();
      clearInterval(tickTimer);
      unsubStreams();
      unsubDiag();
      mediaEl.removeEventListener("loadedmetadata", onFirstData);
      mediaEl.removeEventListener("loadeddata", onFirstData);
      mediaEl.removeEventListener("canplay", onCanPlay);
      mediaEl.removeEventListener("playing", onPlaying);
      mediaEl.removeEventListener("waiting", onWaiting);
      mediaEl.removeEventListener("seeking", onSeeking);
      mediaEl.removeEventListener("seeked", onSeeked);
      mediaEl.removeEventListener("error", onMediaError);
      if (isDiagnosticsEnabled()) {
        publishMediaTelemetry({ id: playerId, closed: true });
        flushClientDiagEvents();
      }
    }
  };
}

/**
 * Interactive image inspection stage with cursor-anchored wheel zoom, drag pan,
 * 2-finger touch pinch, double-click zoom, 90-degree rotation, horizontal flip, and 1:1 / Fit toggle.
 */
export function createImageViewer(src, {
  alt = "",
  entryId = "",
  fileSize = 0,
  fetchMs = 0,
  serverPhases = [],
  isLocalMode = false,
  translate = (s) => s,
  standalone = false,
  onLoad = null,
  onError = null
} = {}) {
  const viewerId = `img-${entryId || Math.random().toString(36).slice(2, 8)}`;
  const root = document.createElement("div");
  root.className = "media-image-viewer" + (standalone ? " is-standalone" : "");

  const viewport = document.createElement("div");
  viewport.className = "media-image-viewport";

  const img = document.createElement("img");
  img.className = "media-image-target";
  img.alt = alt;
  img.draggable = false;
  viewport.append(img);

  const toolbar = document.createElement("div");
  toolbar.className = "media-image-toolbar";
  toolbar.setAttribute("role", "toolbar");
  localizeValue(toolbar, () => translate("图片查看工具"), "@aria-label");
  toolbar.hidden = true;

  const mkToolBtn = (icon, tipKey, onClick, extraClass = "") => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = ("media-tool-btn " + extraClass).trim();
    if (icon) btn.append(icon);
    bindLocalizedTip(btn, translate, tipKey);
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
    return btn;
  };

  const mkSep = () => {
    const sep = document.createElement("span");
    sep.className = "media-tool-sep";
    sep.setAttribute("aria-hidden", "true");
    return sep;
  };

  let naturalW = 0;
  let naturalH = 0;
  let fitScale = 1;
  let scale = 1;
  let mode = "fit"; // "fit" | "custom"
  let panX = 0;
  let panY = 0;
  let quarterTurns = 0; // unbounded integer so CSS rotation never spins backward across 270 -> 0
  let flipX = 1;
  let loaded = false;
  let animTimer = 0;

  const zoomOutBtn = mkToolBtn(
    makeSvg(["M5 12h14"], 15, "0 0 24 24", 2),
    "缩小",
    () => stepZoom(1 / 1.25, true)
  );

  const zoomReadoutBtn = document.createElement("button");
  zoomReadoutBtn.type = "button";
  zoomReadoutBtn.className = "media-tool-btn media-zoom-readout";
  zoomReadoutBtn.textContent = "100%";
  bindLocalizedTip(zoomReadoutBtn, translate, "切换 1:1 原始尺寸与适应窗口");
  zoomReadoutBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleActualOrFit(true);
  });

  const zoomInBtn = mkToolBtn(
    makeSvg(["M12 5v14", "M5 12h14"], 15, "0 0 24 24", 2),
    "放大",
    () => stepZoom(1.25, true)
  );

  const rotateLeftBtn = mkToolBtn(
    makeSvg(["M3 12a9 9 0 1 0 3-6.7L3 8", "M3 3v5h5"], 15),
    "向左旋转 90°",
    () => rotateBy(-1)
  );

  const rotateRightBtn = mkToolBtn(
    makeSvg(["M21 12a9 9 0 1 1-3-6.7L21 8", "M21 3v5h-5"], 15),
    "向右旋转 90°",
    () => rotateBy(1)
  );

  const flipBtn = mkToolBtn(
    makeSvg(["m8 7-5 5 5 5", "m16 7 5 5-5 5", "M12 4v16"], 15),
    "水平翻转",
    () => {
      flipX *= -1;
      flipBtn.setAttribute("aria-pressed", String(flipX < 0));
      applyTransform(true);
    }
  );
  flipBtn.setAttribute("aria-pressed", "false");

  const actualBtn = mkToolBtn(
    null,
    "1:1 原始尺寸",
    () => toggleActualOrFit(true),
    "media-tool-pill"
  );
  actualBtn.textContent = "1:1";
  actualBtn.setAttribute("aria-pressed", "false");

  const resetBtn = mkToolBtn(
    makeSvg(["M15 3h6v6", "M9 21H3v-6", "M21 3l-7 7", "M3 21l7-7"], 14.5),
    "重置视图",
    () => resetAll(true)
  );

  toolbar.append(
    zoomOutBtn,
    zoomReadoutBtn,
    zoomInBtn,
    mkSep(),
    rotateLeftBtn,
    rotateRightBtn,
    flipBtn,
    mkSep(),
    actualBtn,
    resetBtn
  );
  root.append(viewport, toolbar);

  function orientedNaturalSize() {
    const swapped = Math.abs(quarterTurns) % 2 === 1;
    return {
      ow: swapped ? naturalH : naturalW,
      oh: swapped ? naturalW : naturalH
    };
  }

  function stageAvailableBox() {
    const rect = viewport.getBoundingClientRect();
    const pad = standalone ? 40 : 44;
    const bottomReserve = 66;
    const restingOffsetY = -22;
    return {
      width: Math.max(80, rect.width - pad),
      height: Math.max(80, rect.height - pad - bottomReserve),
      rawWidth: Math.max(80, rect.width),
      rawHeight: Math.max(80, rect.height),
      centerX: rect.left + rect.width / 2,
      centerY: rect.top + rect.height / 2 + restingOffsetY
    };
  }

  function computeFitScale() {
    if (!naturalW || !naturalH) return 1;
    const { ow, oh } = orientedNaturalSize();
    const box = stageAvailableBox();
    return Math.min(1, box.width / ow, box.height / oh);
  }

  function minAllowedScale() {
    return Math.min(0.1, fitScale * 0.5);
  }

  function maxAllowedScale() {
    return Math.max(8, fitScale * 12);
  }

  function clampPan(nextPanX, nextPanY, targetScale = scale) {
    if (!naturalW || !naturalH) return { x: 0, y: 0 };
    const { ow, oh } = orientedNaturalSize();
    const box = stageAvailableBox();
    const visW = ow * targetScale;
    const visH = oh * targetScale;
    const slack = 28;
    const maxX = visW > box.rawWidth - 24 ? (visW - box.rawWidth) / 2 + slack : 0;
    const maxY = visH > box.rawHeight - 24 ? (visH - box.rawHeight) / 2 + slack : 0;
    return {
      x: maxX === 0 ? 0 : Math.max(-maxX, Math.min(maxX, nextPanX)),
      y: maxY === 0 ? 0 : Math.max(-maxY, Math.min(maxY, nextPanY))
    };
  }

  function canPanAtCurrentScale() {
    if (!loaded) return false;
    const { ow, oh } = orientedNaturalSize();
    const box = stageAvailableBox();
    return ow * scale > box.rawWidth - 24 || oh * scale > box.rawHeight - 24;
  }

  function syncToolbarState() {
    const pct = Math.max(1, Math.round(scale * 100));
    zoomReadoutBtn.textContent = `${pct}%`;
    const isAtActual = Math.abs(scale - 1) < 0.015 && mode === "custom";
    actualBtn.setAttribute("aria-pressed", String(isAtActual));
    zoomOutBtn.disabled = scale <= minAllowedScale() + 0.002;
    zoomInBtn.disabled = scale >= maxAllowedScale() - 0.01;
    const isDefault =
      mode === "fit" &&
      Math.abs(scale - fitScale) < 0.005 &&
      quarterTurns % 4 === 0 &&
      flipX === 1 &&
      Math.abs(panX) < 0.5 &&
      Math.abs(panY) < 0.5;
    resetBtn.disabled = isDefault;
    viewport.classList.toggle("is-pannable", canPanAtCurrentScale());
  }

  function applyTransform(animate = false) {
    if (!loaded) return;
    if (animate) {
      clearTimeout(animTimer);
      img.classList.add("is-animating");
      animTimer = setTimeout(() => img.classList.remove("is-animating"), 220);
    } else {
      img.classList.remove("is-animating");
    }
    const clamped = clampPan(panX, panY, scale);
    panX = clamped.x;
    panY = clamped.y;
    const deg = quarterTurns * 90;
    img.style.transform = `translate3d(calc(-50% + ${panX.toFixed(2)}px), calc(-50% + ${panY.toFixed(2)}px), 0) rotate(${deg}deg) scale(${(scale * flipX).toFixed(5)}, ${scale.toFixed(5)})`;
    syncToolbarState();
  }

  function zoomAroundPoint(targetScale, clientX, clientY, animate = false) {
    if (!loaded) return;
    const clampedScale = Math.max(minAllowedScale(), Math.min(maxAllowedScale(), targetScale));
    const box = stageAvailableBox();
    const cx = clientX - box.centerX;
    const cy = clientY - box.centerY;
    const ratio = clampedScale / (scale || 1);
    panX = cx - (cx - panX) * ratio;
    panY = cy - (cy - panY) * ratio;
    scale = clampedScale;
    mode = Math.abs(scale - fitScale) < 0.006 && Math.abs(panX) < 1 && Math.abs(panY) < 1 ? "fit" : "custom";
    applyTransform(animate);
  }

  function stepZoom(factor, animate = true) {
    if (!loaded) return;
    const box = stageAvailableBox();
    let next = scale * factor;
    if (Math.abs(next - 1) < 0.04) next = 1;
    else if (Math.abs(next - fitScale) < fitScale * 0.04) next = fitScale;
    zoomAroundPoint(next, box.centerX, box.centerY, animate);
  }

  function toggleActualOrFit(animate = true) {
    if (!loaded) return;
    const box = stageAvailableBox();
    if (Math.abs(scale - 1) > 0.015) {
      zoomAroundPoint(1, box.centerX, box.centerY, animate);
      mode = "custom";
      syncToolbarState();
    } else {
      fitScale = computeFitScale();
      scale = fitScale;
      panX = 0;
      panY = 0;
      mode = "fit";
      applyTransform(animate);
    }
  }

  function rotateBy(deltaTurns) {
    if (!loaded) return;
    quarterTurns += deltaTurns;
    fitScale = computeFitScale();
    if (mode === "fit") {
      scale = fitScale;
      panX = 0;
      panY = 0;
    }
    applyTransform(true);
  }

  function resetAll(animate = true) {
    if (!loaded) return;
    // Normalize quarterTurns to nearest multiple of 4 so animation takes shortest angle (<= 180 deg)
    const mod = ((quarterTurns % 4) + 4) % 4;
    if (mod === 1) quarterTurns -= 1;
    else if (mod === 2) quarterTurns -= 2;
    else if (mod === 3) quarterTurns += 1;
    flipX = 1;
    flipBtn.setAttribute("aria-pressed", "false");
    fitScale = computeFitScale();
    scale = fitScale;
    panX = 0;
    panY = 0;
    mode = "fit";
    applyTransform(animate);
  }

  // Wheel & trackpad pinch zoom
  viewport.addEventListener("wheel", (event) => {
    if (!loaded) return;
    event.preventDefault();
    const delta = event.deltaMode === 1 ? event.deltaY * 18 : (event.deltaMode === 2 ? event.deltaY * 120 : event.deltaY);
    const factor = Math.exp(-delta * (event.ctrlKey ? 0.006 : 0.002));
    zoomAroundPoint(scale * factor, event.clientX, event.clientY, false);
  }, { passive: false });

  // Double-click toggle between Fit and zoomed-in detail at cursor
  viewport.addEventListener("dblclick", (event) => {
    if (!loaded || event.target.closest(".media-image-toolbar")) return;
    event.preventDefault();
    if (scale <= fitScale * 1.08) {
      const target = Math.max(1, fitScale * 2.25);
      zoomAroundPoint(target, event.clientX, event.clientY, true);
    } else {
      fitScale = computeFitScale();
      scale = fitScale;
      panX = 0;
      panY = 0;
      mode = "fit";
      applyTransform(true);
    }
  });

  // Multi-pointer pan + 2-finger touch pinch
  const activePointers = new Map();
  let lastPinchDist = 0;
  let lastPinchMid = null;

  function pointerDistanceAndMid() {
    const pts = [...activePointers.values()];
    if (pts.length < 2) return null;
    const dx = pts[1].x - pts[0].x;
    const dy = pts[1].y - pts[0].y;
    return {
      dist: Math.hypot(dx, dy),
      midX: (pts[0].x + pts[1].x) / 2,
      midY: (pts[0].y + pts[1].y) / 2
    };
  }

  viewport.addEventListener("pointerdown", (event) => {
    if (!loaded || (event.pointerType === "mouse" && event.button !== 0)) return;
    activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (activePointers.size === 2) {
      const info = pointerDistanceAndMid();
      lastPinchDist = info?.dist || 0;
      lastPinchMid = info ? { x: info.midX, y: info.midY } : null;
      try { viewport.setPointerCapture(event.pointerId); } catch {}
      viewport.classList.add("is-dragging");
      return;
    }
    if (activePointers.size === 1 && canPanAtCurrentScale()) {
      event.preventDefault();
      try { viewport.setPointerCapture(event.pointerId); } catch {}
      viewport.classList.add("is-dragging");
    }
  });

  viewport.addEventListener("pointermove", (event) => {
    if (!activePointers.has(event.pointerId)) return;
    const prev = activePointers.get(event.pointerId);
    activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (activePointers.size >= 2) {
      const info = pointerDistanceAndMid();
      if (info && lastPinchDist > 4 && lastPinchMid) {
        panX += info.midX - lastPinchMid.x;
        panY += info.midY - lastPinchMid.y;
        const factor = info.dist / lastPinchDist;
        zoomAroundPoint(scale * factor, info.midX, info.midY, false);
      }
      if (info) {
        lastPinchDist = info.dist;
        lastPinchMid = { x: info.midX, y: info.midY };
      }
      return;
    }

    if (activePointers.size === 1 && viewport.classList.contains("is-dragging")) {
      panX += event.clientX - prev.x;
      panY += event.clientY - prev.y;
      applyTransform(false);
    }
  });

  function releasePointer(event) {
    if (!activePointers.has(event.pointerId)) return;
    activePointers.delete(event.pointerId);
    try {
      if (viewport.hasPointerCapture(event.pointerId)) viewport.releasePointerCapture(event.pointerId);
    } catch {}
    if (activePointers.size < 2) {
      lastPinchDist = 0;
      lastPinchMid = null;
    }
    if (activePointers.size === 0) {
      viewport.classList.remove("is-dragging");
    }
  }
  viewport.addEventListener("pointerup", releasePointer);
  viewport.addEventListener("pointercancel", releasePointer);

  function handleKeydown(event) {
    if (!loaded || !root.isConnected || event.altKey || event.ctrlKey || event.metaKey) return;
    const openDialogs = document.querySelectorAll("dialog[open]");
    if (openDialogs.length > 0 && openDialogs[openDialogs.length - 1] !== root.closest("dialog")) return;
    if (isTextInputTarget(event.target)) return;

    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      stepZoom(1.25, true);
    } else if (event.key === "-" || event.key === "_") {
      event.preventDefault();
      stepZoom(1 / 1.25, true);
    } else if (event.key === "0") {
      event.preventDefault();
      resetAll(true);
    } else if (event.key === "1") {
      event.preventDefault();
      toggleActualOrFit(true);
    } else if (event.key === "r") {
      event.preventDefault();
      rotateBy(1);
    } else if (event.key === "R") {
      event.preventDefault();
      rotateBy(-1);
    }
  }
  document.addEventListener("keydown", handleKeydown);

  const resizeObserver = typeof ResizeObserver === "function"
    ? new ResizeObserver(() => {
        if (!loaded) return;
        fitScale = computeFitScale();
        if (mode === "fit") {
          scale = fitScale;
          panX = 0;
          panY = 0;
        }
        applyTransform(false);
      })
    : null;
  resizeObserver?.observe(viewport);

  const decodeStartedAt = performance.now();

  img.addEventListener("load", () => {
    naturalW = img.naturalWidth || 1;
    naturalH = img.naturalHeight || 1;
    img.style.width = `${naturalW}px`;
    img.style.height = `${naturalH}px`;
    loaded = true;
    toolbar.hidden = false;
    fitScale = computeFitScale();
    scale = fitScale;
    panX = 0;
    panY = 0;
    mode = "fit";
    applyTransform(false);
    img.classList.add("is-ready");

    const bitmapBytes = naturalW * naturalH * 4;
    registerActiveImageBitmap(viewerId, {
      width: naturalW,
      height: naturalH,
      bytes: bitmapBytes,
      name: alt
    });
    if (isDiagnosticsEnabled()) {
      const decodeMs = Math.max(0.5, Math.round((performance.now() - decodeStartedAt) * 10) / 10);
      const safeFetchMs = Number.isFinite(fetchMs) && fetchMs > 0 ? Math.round(fetchMs * 10) / 10 : 0;
      const totalMs = Math.round((safeFetchMs + decodeMs) * 10) / 10;
      const bitmapMiB = Math.round((bitmapBytes / (1024 * 1024)) * 10) / 10;
      const phases = [];
      if (Array.isArray(serverPhases) && serverPhases.length > 0) {
        phases.push(...serverPhases);
      } else if (safeFetchMs > 0) {
        phases.push({ name: "blob_fetch", dur_ms: safeFetchMs });
      }
      phases.push({ name: "img_decode", dur_ms: decodeMs, meta: `${naturalW}x${naturalH}` });
      recordMediaExperienceEvent({
        kind: "image",
        isLocalMode,
        action: "image_open",
        level: (totalMs >= 1500 || bitmapMiB >= 64) ? "warn" : "info",
        entryId,
        name: alt,
        size: fileSize,
        durMs: totalMs,
        ttfbMs: safeFetchMs,
        detail: `${naturalW}×${naturalH} · bitmap ${bitmapMiB} MiB`,
        phases
      });
    }
    onLoad?.({ width: naturalW, height: naturalH });
  });

  img.addEventListener("error", () => {
    if (isDiagnosticsEnabled()) {
      const failMs = Math.max(1, Math.round(performance.now() - decodeStartedAt));
      recordMediaExperienceEvent({
        kind: "image",
        isLocalMode,
        action: "image_error",
        level: "error",
        entryId,
        name: alt,
        size: fileSize,
        durMs: failMs,
        detail: "img decode or load failed",
        flushNow: true
      });
    }
    onError?.();
  });

  img.src = src;

  return {
    element: root,
    destroy() {
      unregisterActiveImageBitmap(viewerId);
      clearTimeout(animTimer);
      resizeObserver?.disconnect();
      document.removeEventListener("keydown", handleKeydown);
      img.removeAttribute("src");
    }
  };
}

/**
 * Custom cinema video player with buffered timeline scrubber, hover timestamp preview,
 * +/-10s skip, playback speed menu, 90-degree aspect-fitted rotation, PiP, and Fullscreen.
 */
export function createVideoPlayer(src, {
  name = "",
  entryId = "",
  fileSize = 0,
  isLocalMode = false,
  mediaKey = "",
  mediaMeta = null,
  posterUrl = "",
  spriteUrl = "",
  authHeaders = null,
  publicAccess = false,
  allowLocalTrackLoad = false,
  initialSidecarTracks = [],
  translate = (s) => s,
  embedded = false,
  onMetadata = null,
  onError = null,
  onHotkey = null,
  onPipChange = null,
  onCoverChange = null
} = {}) {
  const root = document.createElement("div");
  root.className = "tcd-video-player is-paused" + (embedded ? " is-embedded" : " is-standalone");
  root.tabIndex = -1;

  const stage = document.createElement("div");
  stage.className = "tcd-video-stage";

  const video = document.createElement("video");
  video.className = "tcd-video-el";
  video.playsInline = true;
  video.preload = "metadata";
  video.controls = false;
  if (name) video.setAttribute("aria-label", name);
  video.volume = readSavedVolume();
  video.muted = readSavedMuted();
  const posterAbort = new AbortController();
  let posterObjectUrl = "";
  const thDataUrl = mediaMeta?.thumb_hash ? thumbHashToDataURL(mediaMeta.thumb_hash) : "";
  if (thDataUrl) video.poster = thDataUrl;
  if (posterUrl) {
    void fetch(posterUrl, {
      credentials: publicAccess ? "omit" : "same-origin",
      ...(authHeaders ? { headers: authHeaders } : {}),
      signal: posterAbort.signal,
      priority: "low"
    }).then((resp) => (resp.ok && resp.status !== 204 ? resp.blob() : null))
      .then((blob) => {
        if (!blob || blob.size === 0 || posterAbort.signal.aborted) return;
        posterObjectUrl = URL.createObjectURL(blob);
        video.poster = posterObjectUrl;
        onCoverChange?.(posterObjectUrl);
      })
      .catch(() => {});
  }
  stage.append(video);

  // Top-right subtle indicator pills (rotation / playback rate)
  const badges = document.createElement("div");
  badges.className = "tcd-video-badges";
  const rateBadge = document.createElement("span");
  rateBadge.className = "tcd-video-badge";
  rateBadge.hidden = true;
  const rotBadge = document.createElement("span");
  rotBadge.className = "tcd-video-badge";
  rotBadge.hidden = true;
  badges.append(rateBadge, rotBadge);

  // Center play button & buffering spinner
  const centerPlay = document.createElement("button");
  centerPlay.type = "button";
  centerPlay.className = "tcd-video-center-play";
  centerPlay.append(makeSolidPlayIcon(24));
  bindLocalizedTip(centerPlay, translate, "播放");

  const bufferSpinner = document.createElement("div");
  bufferSpinner.className = "tcd-video-spinner";
  bufferSpinner.hidden = true;
  localizeValue(bufferSpinner, () => translate("正在缓冲…"), "@aria-label");

  // Bottom control bar
  const chrome = document.createElement("div");
  chrome.className = "tcd-video-chrome";

  const timeline = document.createElement("div");
  timeline.className = "tcd-video-timeline";
  timeline.tabIndex = 0;
  timeline.setAttribute("role", "slider");
  timeline.setAttribute("aria-valuemin", "0");
  timeline.setAttribute("aria-valuemax", "100");
  timeline.setAttribute("aria-valuenow", "0");
  localizeValue(timeline, () => translate("播放进度"), "@aria-label");

  const track = document.createElement("div");
  track.className = "tcd-video-track";
  const bufferedBar = document.createElement("div");
  bufferedBar.className = "tcd-video-buffered";
  const playedBar = document.createElement("div");
  playedBar.className = "tcd-video-played";
  const thumb = document.createElement("span");
  thumb.className = "tcd-video-thumb";
  const hoverCard = document.createElement("div");
  hoverCard.className = "tcd-video-hover-card";
  hoverCard.hidden = true;
  const hoverFrame = document.createElement("div");
  hoverFrame.className = "tcd-video-hover-frame";
  hoverFrame.hidden = true;
  const hoverTime = document.createElement("span");
  hoverTime.className = "tcd-video-hover-time";
  hoverCard.append(hoverFrame, hoverTime);
  track.append(bufferedBar, playedBar, thumb);
  timeline.append(track, hoverCard);

  const spriteAbort = new AbortController();
  let spriteObjectUrl = "";
  let spritePollTimer = 0;
  let spriteStartTimer = 0;
  let spriteStarted = false;
  let spriteState = null;
  let lastHoverClientX = null;

  function ensureSpriteSheetLoading() {
    if (!spriteUrl || spriteStarted || spriteAbort.signal.aborted) return;
    spriteStarted = true;
    clearTimeout(spriteStartTimer);
    spriteStartTimer = 0;
    loadSpriteSheet(0);
  }

  function loadSpriteSheet(attempt = 0) {
    if (!spriteUrl || spriteAbort.signal.aborted) return;
    void fetch(spriteUrl, {
      credentials: publicAccess ? "omit" : "same-origin",
      ...(authHeaders ? { headers: authHeaders } : {}),
      signal: spriteAbort.signal,
      priority: "low"
    }).then(async (resp) => {
      if (spriteAbort.signal.aborted) return;
      if (resp.status === 202 && attempt < 6) {
        const delays = [1800, 2800, 4000, 5500, 7500, 10000];
        spritePollTimer = setTimeout(() => loadSpriteSheet(attempt + 1), delays[attempt] || 8000);
        return;
      }
      if (!resp.ok || resp.status === 204) return;
      const metaRaw = resp.headers.get("X-Sprite-Meta") || "";
      if (!metaRaw) return;
      let parsed;
      try {
        parsed = JSON.parse(metaRaw);
      } catch {
        return;
      }
      const cols = Number(parsed?.cols) || 0;
      const rows = Number(parsed?.rows) || 0;
      const count = Number(parsed?.count) || 0;
      const frameW = Number(parsed?.frame_w) || 160;
      const frameH = Number(parsed?.frame_h) || 90;
      if (cols <= 0 || rows <= 0 || count <= 0 || frameW <= 0 || frameH <= 0) return;
      const blob = await resp.blob();
      if (!blob || blob.size === 0 || spriteAbort.signal.aborted) return;
      spriteObjectUrl = URL.createObjectURL(blob);
      const pre = new Image();
      pre.decoding = "async";
      pre.src = spriteObjectUrl;
      try { await pre.decode?.(); } catch {}
      if (spriteAbort.signal.aborted) return;
      spriteState = { cols, rows, count, frameW, frameH };
      hoverFrame.style.width = `${frameW}px`;
      hoverFrame.style.height = `${frameH}px`;
      hoverFrame.style.backgroundImage = `url("${spriteObjectUrl}")`;
      hoverFrame.style.backgroundSize = `${cols * frameW}px ${rows * frameH}px`;
      hoverFrame.hidden = false;
      hoverCard.classList.add("has-sprite");
      if (!hoverCard.hidden && lastHoverClientX !== null) {
        updateHoverTimestamp(lastHoverClientX);
      }
    }).catch(() => {});
  }

  const bar = document.createElement("div");
  bar.className = "tcd-video-bar";

  const leftControls = document.createElement("div");
  leftControls.className = "tcd-video-group";

  const mkCtrlBtn = (icon, tipKey, onClick, extraClass = "") => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = ("tcd-vbtn " + extraClass).trim();
    if (icon) btn.append(icon);
    bindLocalizedTip(btn, translate, tipKey);
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      onClick(e);
    });
    return btn;
  };

  const playBtn = mkCtrlBtn(makeSolidPlayIcon(17), "播放", () => togglePlay());
  const back10Btn = mkCtrlBtn(
    makeSvg(["M3 12a9 9 0 1 0 3-6.7L3 8", "M3 3v5h5", "M9.5 10.5v5", "M12.5 11.5a1.5 1.5 0 0 1 3 0v2a1.5 1.5 0 0 1-3 0v-2Z"], 16),
    "快退 10 秒",
    () => seekBy(-10)
  );
  const fwd10Btn = mkCtrlBtn(
    makeSvg(["M21 12a9 9 0 1 1-3-6.7L21 8", "M21 3v5h-5", "M9.5 10.5v5", "M12.5 11.5a1.5 1.5 0 0 1 3 0v2a1.5 1.5 0 0 1-3 0v-2Z"], 16),
    "快进 10 秒",
    () => seekBy(10)
  );

  const volumeWrap = document.createElement("div");
  volumeWrap.className = "tcd-volume-wrap";
  const muteBtn = mkCtrlBtn(volumeIconNode(video.volume, video.muted, 16), "静音", () => {
    if (video.muted || video.volume === 0) {
      video.muted = false;
      if (video.volume === 0) video.volume = 0.75;
    } else {
      video.muted = true;
    }
    saveVolumePrefs(video.volume, video.muted);
  });
  const volSlider = document.createElement("input");
  volSlider.type = "range";
  volSlider.className = "tcd-volume-slider";
  volSlider.min = "0";
  volSlider.max = "1";
  volSlider.step = "0.02";
  volSlider.value = String(video.muted ? 0 : video.volume);
  localizeValue(volSlider, () => translate("音量"), "@aria-label");
  volSlider.addEventListener("input", () => {
    const val = Number.parseFloat(volSlider.value);
    video.volume = val;
    video.muted = val === 0;
    saveVolumePrefs(video.volume, video.muted);
  });
  volumeWrap.append(muteBtn, volSlider);

  const timeEl = document.createElement("span");
  timeEl.className = "tcd-video-time";
  timeEl.textContent = `00:00 / ${formatMediaDuration(mediaMeta?.duration > 0 ? mediaMeta.duration : NaN)}`;

  leftControls.append(playBtn, back10Btn, fwd10Btn, volumeWrap, timeEl);

  const rightControls = document.createElement("div");
  rightControls.className = "tcd-video-group";

  let quarterTurns = 0;
  const rotateBtn = mkCtrlBtn(
    makeSvg(["M21 12a9 9 0 1 1-3-6.7L21 8", "M21 3v5h-5"], 15.5),
    "旋转画面 90°",
    () => rotateVideo(1)
  );

  // Speed selector popover
  const speedWrap = document.createElement("div");
  speedWrap.className = "tcd-speed-wrap";
  const speedBtn = document.createElement("button");
  speedBtn.type = "button";
  speedBtn.className = "tcd-vbtn tcd-speed-btn";
  speedBtn.textContent = "1.0×";
  speedBtn.setAttribute("aria-haspopup", "menu");
  speedBtn.setAttribute("aria-expanded", "false");
  bindLocalizedTip(speedBtn, translate, "播放倍速");

  const speedMenu = document.createElement("div");
  speedMenu.className = "tcd-speed-menu";
  speedMenu.setAttribute("role", "menu");
  speedMenu.hidden = true;

  function setPlaybackRate(rate) {
    video.playbackRate = rate;
    speedBtn.textContent = `${rate === 1 ? "1.0" : rate}×`;
    rateBadge.hidden = rate === 1;
    rateBadge.textContent = `${rate}×`;
    for (const item of speedMenu.querySelectorAll("button")) {
      const active = Number(item.dataset.rate) === rate;
      item.setAttribute("aria-checked", String(active));
      item.classList.toggle("is-active", active);
    }
    closeSpeedMenu();
  }

  for (const r of PLAYBACK_RATES) {
    const opt = document.createElement("button");
    opt.type = "button";
    opt.setAttribute("role", "menuitemradio");
    opt.dataset.rate = String(r);
    opt.textContent = `${r === 1 ? "1.0" : r}×`;
    opt.setAttribute("aria-checked", String(r === 1));
    if (r === 1) opt.classList.add("is-active");
    opt.addEventListener("click", (e) => {
      e.stopPropagation();
      setPlaybackRate(r);
    });
    speedMenu.append(opt);
  }

  function closeSpeedMenu() {
    speedMenu.hidden = true;
    speedBtn.setAttribute("aria-expanded", "false");
  }

  // Custom DOM Subtitle Overlay (9-grid alignment + control-bar avoidance + PiP TextTrack mirror)
  const subOverlay = document.createElement("div");
  subOverlay.className = "tcd-video-subtitles";
  subOverlay.hidden = true;
  const subZones = new Map();
  for (const [zName, aligns] of [["top", [7, 8, 9]], ["mid", [4, 5, 6]], ["bottom", [1, 2, 3]]]) {
    const row = document.createElement("div");
    row.className = `tcd-sub-row is-${zName}`;
    for (const an of aligns) {
      const cell = document.createElement("div");
      const hPos = an % 3 === 1 ? "left" : (an % 3 === 2 ? "center" : "right");
      cell.className = `tcd-sub-cell is-${hPos}`;
      cell.dataset.align = String(an);
      subZones.set(an, cell);
      row.append(cell);
    }
    subOverlay.append(row);
  }

  // CC Subtitle Menu & Controls
  const ccWrap = document.createElement("div");
  ccWrap.className = "tcd-cc-wrap";
  ccWrap.hidden = true;
  const ccBtn = document.createElement("button");
  ccBtn.type = "button";
  ccBtn.className = "tcd-vbtn tcd-cc-btn";
  ccBtn.setAttribute("aria-haspopup", "menu");
  ccBtn.setAttribute("aria-expanded", "false");
  ccBtn.setAttribute("aria-pressed", "false");
  ccBtn.append(makeSvg([
    { tag: "rect", x: 2, y: 5, width: 20, height: 14, rx: 2.5 },
    "M10.2 10.2a2.2 2.2 0 1 0 0 3.6",
    "M16.8 10.2a2.2 2.2 0 1 0 0 3.6"
  ], 16));
  bindLocalizedTip(ccBtn, translate, "字幕（C）");

  const ccMenu = document.createElement("div");
  ccMenu.className = "tcd-cc-menu";
  ccMenu.setAttribute("role", "menu");
  ccMenu.hidden = true;

  const ccTrackList = document.createElement("div");
  ccTrackList.className = "tcd-cc-tracks";

  const ccLocalInput = document.createElement("input");
  ccLocalInput.type = "file";
  ccLocalInput.accept = ".srt,.vtt,.ass,.ssa";
  ccLocalInput.hidden = true;

  const ccLocalBtn = document.createElement("button");
  ccLocalBtn.type = "button";
  ccLocalBtn.className = "tcd-cc-local-btn";
  ccLocalBtn.hidden = true;
  ccLocalBtn.append(makeSvg([
    "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z",
    "M14 2v6h6",
    "M9 15h6",
    "M12 12v6"
  ], 13.5));
  const ccLocalLabel = document.createElement("span");
  localizeValue(ccLocalLabel, () => translate("加载本地字幕…"));
  ccLocalBtn.append(ccLocalLabel);
  ccLocalBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    ccLocalInput.click();
  });

  const ccHint = document.createElement("p");
  ccHint.className = "tcd-cc-hint";
  ccHint.hidden = true;

  const ccPrefsBox = document.createElement("div");
  ccPrefsBox.className = "tcd-cc-prefs";
  ccPrefsBox.hidden = true;

  // Row 1: Font size (小 / 标准 / 大)
  const mkPrefRow = (titleKey) => {
    const row = document.createElement("div");
    row.className = "tcd-cc-pref-row";
    const lbl = document.createElement("span");
    lbl.className = "tcd-cc-pref-label";
    localizeValue(lbl, () => translate(titleKey));
    const seg = document.createElement("div");
    seg.className = "tcd-cc-seg";
    row.append(lbl, seg);
    return { row, seg };
  };

  const sizeRow = mkPrefRow("字幕字号");
  const sizeButtons = new Map();
  for (const [val, labelKey] of [["sm", "小"], ["md", "标准"], ["lg", "大"]]) {
    const b = document.createElement("button");
    b.type = "button";
    localizeValue(b, () => translate(labelKey));
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      applySubScale(val, true);
    });
    sizeButtons.set(val, b);
    sizeRow.seg.append(b);
  }

  // Row 2: Backdrop style (描边 / 暗底)
  const bgRow = mkPrefRow("字幕底衬");
  const bgButtons = new Map();
  for (const [val, labelKey] of [["outline", "描边"], ["box", "暗底"]]) {
    const b = document.createElement("button");
    b.type = "button";
    localizeValue(b, () => translate(labelKey));
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      applySubBg(val, true);
    });
    bgButtons.set(val, b);
    bgRow.seg.append(b);
  }

  // Row 3: Timing Offset (-0.5s / -0.1s / 0.0s / +0.1s / +0.5s)
  const offsetRow = mkPrefRow("时间偏移");
  const subOffsetReadout = document.createElement("button");
  subOffsetReadout.type = "button";
  subOffsetReadout.className = "is-readout";
  subOffsetReadout.textContent = "0.0s";
  bindLocalizedTip(subOffsetReadout, translate, "重置字幕时间偏移");

  const mkSubStepBtn = (delta, text) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = text;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      adjustSubtitleOffset(delta, false);
    });
    return b;
  };
  subOffsetReadout.addEventListener("click", (e) => {
    e.stopPropagation();
    adjustSubtitleOffset(0, true);
  });
  offsetRow.seg.append(
    mkSubStepBtn(-0.5, "-0.5"),
    mkSubStepBtn(-0.1, "-0.1"),
    subOffsetReadout,
    mkSubStepBtn(0.1, "+0.1"),
    mkSubStepBtn(0.5, "+0.5")
  );

  ccPrefsBox.append(sizeRow.row, bgRow.row, offsetRow.row);
  ccMenu.append(ccTrackList, ccHint, ccLocalBtn, ccLocalInput, ccPrefsBox);
  ccWrap.append(ccBtn, ccMenu);

  function closeCcMenu() {
    ccMenu.hidden = true;
    ccBtn.setAttribute("aria-expanded", "false");
  }

  ccBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    closeSpeedMenu();
    const nextOpen = ccMenu.hidden;
    ccMenu.hidden = !nextOpen;
    ccBtn.setAttribute("aria-expanded", String(nextOpen));
    showChromeTemporarily();
  });

  speedBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    closeCcMenu();
    const nextOpen = speedMenu.hidden;
    speedMenu.hidden = !nextOpen;
    speedBtn.setAttribute("aria-expanded", String(nextOpen));
    showChromeTemporarily();
  });
  speedWrap.append(speedBtn, speedMenu);

  const pipBtn = mkCtrlBtn(
    makeSvg([
      { tag: "rect", x: 2, y: 4, width: 20, height: 15, rx: 2 },
      { tag: "rect", x: 12, y: 11, width: 8, height: 6, rx: 1 }
    ], 15.5),
    "画中画",
    async () => {
      try {
        if (document.pictureInPictureElement === video) await document.exitPictureInPicture();
        else await video.requestPictureInPicture();
      } catch {}
    }
  );
  pipBtn.hidden = !document.pictureInPictureEnabled;

  const fsEnterIcon = () => makeSvg(["M8 3H5a2 2 0 0 0-2 2v3", "M21 8V5a2 2 0 0 0-2-2h-3", "M3 16v3a2 2 0 0 0 2 2h3", "M16 21h3a2 2 0 0 0 2-2v-3"], 15.5);
  const fsExitIcon = () => makeSvg(["M8 3v3a2 2 0 0 1-2 2H3", "M21 8h-3a2 2 0 0 1-2-2V3", "M3 16h3a2 2 0 0 1 2 2v3", "M16 21v-3a2 2 0 0 1 2-2h3"], 15.5);
  const fsBtn = mkCtrlBtn(fsEnterIcon(), "全屏", () => toggleFullscreen());

  const statsBtn = mkCtrlBtn(
    makeSvg(["M3 12h4l3-8 4 16 3-8h4"], 15.5),
    "详细统计（I）",
    () => statsHud.toggle(),
    "tcd-stats-btn"
  );
  statsBtn.hidden = !isDiagnosticsEnabled();
  statsBtn.setAttribute("aria-pressed", "false");

  const statsHud = createMediaStatsHud(video, {
    kind: "video",
    entryId,
    mediaKey,
    name,
    src,
    fileSize,
    mediaMeta,
    isLocalMode,
    translate,
    onToggle: (open) => {
      statsBtn.hidden = !isDiagnosticsEnabled();
      statsBtn.setAttribute("aria-pressed", String(open));
    }
  });

  rightControls.append(statsBtn, ccWrap, rotateBtn, speedWrap, pipBtn, fsBtn);
  bar.append(leftControls, rightControls);
  chrome.append(timeline, bar);

  const resumePill = document.createElement("div");
  resumePill.className = "tcd-video-resume-pill";
  resumePill.hidden = true;
  const resumeLabel = document.createElement("span");
  resumeLabel.className = "tcd-resume-text";
  const resumeResetBtn = document.createElement("button");
  resumeResetBtn.type = "button";
  resumeResetBtn.className = "tcd-resume-btn";
  localizeValue(resumeResetBtn, () => translate("从头播放"));
  resumePill.append(resumeLabel, resumeResetBtn);

  root.append(stage, subOverlay, statsHud.element, badges, centerPlay, bufferSpinner, resumePill, chrome);

  let hideTimer = 0;
  let resumeTimer = 0;
  let resumeChecked = false;
  let suppressSaveUntil = 0;
  let lastProgressSavedAt = 0;
  let scrubbing = false;

  function hideResumePill() {
    clearTimeout(resumeTimer);
    resumePill.hidden = true;
  }

  function scheduleResumeHide(delay = 4800) {
    clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => {
      if (resumePill.matches(":hover, :focus-within")) {
        scheduleResumeHide(2400);
        return;
      }
      resumePill.hidden = true;
    }, delay);
  }

  function showResumePill(sec) {
    const timeText = formatMediaDuration(sec);
    localizeValue(resumeLabel, () => translate("已恢复至 {time}", { time: timeText }));
    resumePill.hidden = false;
    scheduleResumeHide(4800);
  }

  function persistProgressNow() {
    if (!mediaKey || !resumeChecked || performance.now() < suppressSaveUntil) return;
    if (video.ended) {
      removeMediaProgress(mediaKey);
      return;
    }
    saveMediaProgress(mediaKey, video.currentTime || 0, video.duration);
    lastProgressSavedAt = performance.now();
  }

  resumeResetBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    hideResumePill();
    suppressSaveUntil = performance.now() + 250;
    removeMediaProgress(mediaKey);
    video.currentTime = 0;
    syncTimeAndProgress();
    renderActiveSubtitles(true);
    showChromeTemporarily();
  });

  function showChromeTemporarily() {
    root.classList.remove("is-idle");
    clearTimeout(hideTimer);
    if (!video.paused && !scrubbing && speedMenu.hidden && ccMenu.hidden) {
      hideTimer = setTimeout(() => {
        if (!video.paused && !scrubbing && speedMenu.hidden && ccMenu.hidden && !chrome.matches(":hover, :focus-within")) {
          root.classList.add("is-idle");
        }
      }, 2400);
    }
  }

  function applyVideoRotation() {
    const mod = ((quarterTurns % 4) + 4) % 4;
    rotBadge.hidden = mod === 0;
    rotBadge.textContent = `${mod * 90}°`;
    const deg = quarterTurns * 90;
    if (mod % 2 === 0) {
      video.style.transform = deg === 0 ? "" : `rotate(${deg}deg)`;
      return;
    }
    const rect = stage.getBoundingClientRect();
    const vw = video.videoWidth || 16;
    const vh = video.videoHeight || 9;
    if (rect.width <= 0 || rect.height <= 0) {
      video.style.transform = `rotate(${deg}deg)`;
      return;
    }
    // Unrotated <video> object-fit: contain box inside rect.width x rect.height
    const unrotScale = Math.min(rect.width / vw, rect.height / vh);
    const boxW = vw * unrotScale;
    const boxH = vh * unrotScale;
    // Scale needed so rotated (boxH x boxW) fits inside (rect.width x rect.height)
    const targetScale = Math.min(rect.width / vh, rect.height / vw);
    const factor = (boxW > 0 && boxH > 0) ? Math.min(rect.width / boxH, rect.height / boxW, (vw * targetScale) / boxW + 4) : 1;
    video.style.transform = `rotate(${deg}deg) scale(${factor.toFixed(4)})`;
  }

  function rotateVideo(delta = 1) {
    quarterTurns += delta;
    applyVideoRotation();
    showChromeTemporarily();
  }

  function togglePlay() {
    if (video.paused || video.ended) {
      void video.play().catch(() => {});
    } else {
      video.pause();
    }
  }

  function seekBy(deltaSec) {
    if (!Number.isFinite(video.duration) || video.duration <= 0) return;
    video.currentTime = Math.max(0, Math.min(video.duration, (video.currentTime || 0) + deltaSec));
    renderActiveSubtitles(true);
    showChromeTemporarily();
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (root.requestFullscreen) {
        await root.requestFullscreen();
      } else if (video.webkitEnterFullscreen) {
        video.webkitEnterFullscreen();
      }
    } catch {}
  }

  function syncPlayState() {
    const paused = video.paused || video.ended;
    root.classList.toggle("is-paused", paused);
    playBtn.replaceChildren(paused ? makeSolidPlayIcon(17) : makeSolidPauseIcon(17));
    bindLocalizedTip(playBtn, translate, paused ? "播放" : "暂停");
    centerPlay.hidden = !paused;
    showChromeTemporarily();
  }

  function syncTimeAndProgress() {
    const dur = Number.isFinite(video.duration) && video.duration > 0
      ? video.duration
      : (mediaMeta?.duration > 0 ? mediaMeta.duration : NaN);
    const cur = video.currentTime || 0;
    timeEl.textContent = `${formatMediaDuration(cur)} / ${formatMediaDuration(dur)}`;
    if (Number.isFinite(dur) && dur > 0) {
      const pct = Math.max(0, Math.min(100, (cur / dur) * 100));
      playedBar.style.width = `${pct.toFixed(3)}%`;
      thumb.style.left = `${pct.toFixed(3)}%`;
      timeline.setAttribute("aria-valuenow", String(Math.round(pct)));
      timeline.setAttribute("aria-valuetext", `${formatMediaDuration(cur)} / ${formatMediaDuration(dur)}`);

      let bufEnd = 0;
      for (let i = 0; i < video.buffered.length; i += 1) {
        if (video.buffered.start(i) <= cur + 0.5 && video.buffered.end(i) > bufEnd) {
          bufEnd = video.buffered.end(i);
        }
      }
      bufferedBar.style.width = `${Math.max(0, Math.min(100, (bufEnd / dur) * 100)).toFixed(2)}%`;
    } else {
      playedBar.style.width = "0%";
      thumb.style.left = "0%";
      bufferedBar.style.width = "0%";
    }
  }

  function syncVolumeUI() {
    const effective = video.muted ? 0 : video.volume;
    volSlider.value = String(effective);
    muteBtn.replaceChildren(volumeIconNode(video.volume, video.muted, 16));
    bindLocalizedTip(muteBtn, translate, video.muted || video.volume === 0 ? "取消静音" : "静音");
  }

  video.addEventListener("play", syncPlayState);
  video.addEventListener("pause", () => {
    syncPlayState();
    if (!video.ended) persistProgressNow();
  });
  video.addEventListener("ended", () => {
    removeMediaProgress(mediaKey);
    hideResumePill();
    syncPlayState();
  });
  video.addEventListener("loadedmetadata", () => {
    if (!resumeChecked) {
      resumeChecked = true;
      const savedSec = readMediaProgress(mediaKey, video.duration);
      if (savedSec !== null) {
        suppressSaveUntil = performance.now() + 450;
        try { video.currentTime = savedSec; } catch {}
        showResumePill(savedSec);
      }
    }
    syncTimeAndProgress();
    renderActiveSubtitles(true);
    applyVideoRotation();
    onMetadata?.({
      duration: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined,
      width: video.videoWidth || undefined,
      height: video.videoHeight || undefined
    });
  });
  video.addEventListener("durationchange", syncTimeAndProgress);
  video.addEventListener("timeupdate", () => {
    renderActiveSubtitles();
    if (!scrubbing) {
      syncTimeAndProgress();
      if (performance.now() - lastProgressSavedAt >= PROGRESS_SAVE_THROTTLE_MS) {
        persistProgressNow();
      }
    }
  });
  video.addEventListener("progress", syncTimeAndProgress);
  video.addEventListener("volumechange", syncVolumeUI);
  video.addEventListener("waiting", () => { bufferSpinner.hidden = false; });
  video.addEventListener("playing", () => { bufferSpinner.hidden = true; });
  video.addEventListener("canplay", () => {
    bufferSpinner.hidden = true;
    if (spriteUrl && !spriteStarted && !spriteStartTimer) {
      spriteStartTimer = setTimeout(() => {
        spriteStartTimer = 0;
        ensureSpriteSheetLoading();
      }, 1200);
    }
  });
  video.addEventListener("seeking", () => { bufferSpinner.hidden = false; });
  video.addEventListener("seeked", () => {
    bufferSpinner.hidden = true;
    renderActiveSubtitles(true);
    persistProgressNow();
  });
  video.addEventListener("error", () => {
    bufferSpinner.hidden = true;
    onError?.();
  });

  // Stage click / double-click
  centerPlay.addEventListener("click", (e) => {
    e.stopPropagation();
    togglePlay();
  });
  stage.addEventListener("click", () => {
    if (!speedMenu.hidden || !ccMenu.hidden) {
      closeSpeedMenu();
      closeCcMenu();
      return;
    }
    togglePlay();
  });
  root.addEventListener("click", (e) => {
    if (e.target === root) {
      if (!speedMenu.hidden || !ccMenu.hidden) {
        closeSpeedMenu();
        closeCcMenu();
        return;
      }
      togglePlay();
    }
  });
  stage.addEventListener("dblclick", (e) => {
    e.preventDefault();
    void toggleFullscreen();
  });

  root.addEventListener("pointermove", showChromeTemporarily);
  root.addEventListener("pointerleave", () => {
    if (!video.paused && !scrubbing && speedMenu.hidden && ccMenu.hidden) {
      clearTimeout(hideTimer);
      root.classList.add("is-idle");
    }
  });

  // Scrubber pointer interactions
  function ratioFromClientX(clientX) {
    const rect = timeline.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  }

  function effectiveVideoDuration() {
    if (Number.isFinite(video.duration) && video.duration > 0) return video.duration;
    return mediaMeta?.duration > 0 ? mediaMeta.duration : NaN;
  }

  function updateHoverTimestamp(clientX) {
    const dur = effectiveVideoDuration();
    const rect = timeline.getBoundingClientRect();
    if (!Number.isFinite(dur) || dur <= 0 || rect.width <= 0) {
      hoverCard.hidden = true;
      return;
    }
    lastHoverClientX = clientX;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    hoverTime.textContent = formatMediaDuration(ratio * dur);
    if (spriteState) {
      const idx = Math.min(spriteState.count - 1, Math.max(0, Math.floor(ratio * spriteState.count)));
      const col = idx % spriteState.cols;
      const row = Math.floor(idx / spriteState.cols);
      hoverFrame.style.backgroundPosition = `-${col * spriteState.frameW}px -${row * spriteState.frameH}px`;
    }
    const halfCard = spriteState ? (spriteState.frameW / 2 + 4) : 28;
    const rawPx = ratio * rect.width;
    const clampedPx = rect.width > halfCard * 2
      ? Math.max(halfCard, Math.min(rect.width - halfCard, rawPx))
      : rect.width / 2;
    hoverCard.style.left = `${clampedPx.toFixed(1)}px`;
    hoverCard.hidden = false;
  }

  timeline.addEventListener("pointerenter", () => {
    ensureSpriteSheetLoading();
  });
  timeline.addEventListener("pointermove", (e) => {
    updateHoverTimestamp(e.clientX);
    if (scrubbing && Number.isFinite(video.duration) && video.duration > 0) {
      const ratio = ratioFromClientX(e.clientX);
      playedBar.style.width = `${(ratio * 100).toFixed(3)}%`;
      thumb.style.left = `${(ratio * 100).toFixed(3)}%`;
      video.currentTime = ratio * video.duration;
      timeEl.textContent = `${formatMediaDuration(video.currentTime)} / ${formatMediaDuration(video.duration)}`;
    }
  });
  timeline.addEventListener("pointerleave", () => {
    if (!scrubbing) {
      hoverCard.hidden = true;
      lastHoverClientX = null;
    }
  });
  timeline.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (!Number.isFinite(video.duration) || video.duration <= 0) return;
    e.preventDefault();
    e.stopPropagation();
    scrubbing = true;
    root.classList.add("is-scrubbing");
    try { timeline.setPointerCapture(e.pointerId); } catch {}
    const ratio = ratioFromClientX(e.clientX);
    video.currentTime = ratio * video.duration;
    syncTimeAndProgress();
    updateHoverTimestamp(e.clientX);
  });
  const endScrub = (e) => {
    if (!scrubbing) return;
    scrubbing = false;
    root.classList.remove("is-scrubbing");
    hoverCard.hidden = true;
    lastHoverClientX = null;
    try {
      if (timeline.hasPointerCapture(e.pointerId)) timeline.releasePointerCapture(e.pointerId);
    } catch {}
    showChromeTemporarily();
  };
  timeline.addEventListener("pointerup", endScrub);
  timeline.addEventListener("pointercancel", endScrub);

  const onDocClick = (e) => {
    if (!speedMenu.hidden && !speedWrap.contains(e.target)) closeSpeedMenu();
    if (!ccMenu.hidden && !ccWrap.contains(e.target)) closeCcMenu();
  };
  document.addEventListener("pointerdown", onDocClick);

  const onFullscreenChange = () => {
    const isFs = document.fullscreenElement === root;
    root.classList.toggle("is-fullscreen", isFs);
    fsBtn.replaceChildren(isFs ? fsExitIcon() : fsEnterIcon());
    bindLocalizedTip(fsBtn, translate, isFs ? "退出全屏" : "全屏");
    applyVideoRotation();
  };
  document.addEventListener("fullscreenchange", onFullscreenChange);

  const onKeydown = (e) => {
    if (!isPlayerKeyboardActive(root) || e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
    if (isTextInputTarget(e.target)) return;
    if (e.key === "Escape") {
      if (!speedMenu.hidden || !ccMenu.hidden) {
        e.preventDefault();
        e.stopPropagation();
        closeSpeedMenu();
        closeCcMenu();
        return;
      }
      if (embedded && onHotkey) {
        e.preventDefault();
        e.stopPropagation();
        onHotkey("Escape");
      }
      return;
    }
    if (e.key === " " || e.key.toLowerCase() === "k") {
      if (e.target?.closest?.("button") && e.key === " ") return;
      e.preventDefault();
      togglePlay();
    } else if (e.key.toLowerCase() === "c") {
      if (subtitleTracks.length > 0) {
        e.preventDefault();
        toggleSubtitlesQuick();
        showChromeTemporarily();
      } else if (!ccWrap.hidden) {
        e.preventDefault();
        ccBtn.click();
      }
    } else if (e.key.toLowerCase() === "m") {
      e.preventDefault();
      muteBtn.click();
    } else if (e.key.toLowerCase() === "f") {
      e.preventDefault();
      void toggleFullscreen();
    } else if (e.key.toLowerCase() === "i" && isDiagnosticsEnabled()) {
      e.preventDefault();
      statsHud.toggle();
      showChromeTemporarily();
    } else if (e.key.toLowerCase() === "r") {
      e.preventDefault();
      rotateVideo(e.shiftKey ? -1 : 1);
    } else if (e.key.toLowerCase() === "j" || (e.key === "ArrowLeft" && e.shiftKey)) {
      e.preventDefault();
      seekBy(-10);
    } else if (e.key.toLowerCase() === "l" || (e.key === "ArrowRight" && e.shiftKey)) {
      e.preventDefault();
      seekBy(10);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      video.muted = false;
      video.volume = Math.min(1, video.volume + 0.05);
      saveVolumePrefs(video.volume, video.muted);
      showChromeTemporarily();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      video.volume = Math.max(0, video.volume - 0.05);
      if (video.volume === 0) video.muted = true;
      saveVolumePrefs(video.volume, video.muted);
      showChromeTemporarily();
    } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      const playingOrTimeline = !video.paused || document.activeElement === timeline;
      if (!embedded || playingOrTimeline) {
        e.preventDefault();
        e.stopPropagation();
        seekBy(e.key === "ArrowLeft" ? -5 : 5);
      } else if (embedded && onHotkey) {
        e.preventDefault();
        e.stopPropagation();
        onHotkey(e.key);
      }
    }
  };
  document.addEventListener("keydown", onKeydown, true);

  const ro = typeof ResizeObserver === "function"
    ? new ResizeObserver(() => applyVideoRotation())
    : null;
  ro?.observe(stage);

  const onVisibilityHide = () => {
    if (document.visibilityState === "hidden") persistProgressNow();
  };
  window.addEventListener("pagehide", persistProgressNow);
  document.addEventListener("visibilitychange", onVisibilityHide);

  // ==========================================================================
  // Subtitle State Machine, DOM Overlay Renderer & PiP Native TextTrack Mirror
  // ==========================================================================
  const subAbort = new AbortController();
  const subOffsetKey = mediaKey ? `sub:${mediaKey}` : "";
  let subtitleOffsetSec = readTrackOffset(subOffsetKey);
  let canLoadLocalSubtitle = Boolean(allowLocalTrackLoad && !publicAccess);
  let subtitleTracks = []; // [{ id, kind: "sidecar"|"local", label, format, url, credentials, timeline }]
  let activeSubTrackId = "";
  let lastEnabledSubTrackId = "";
  let activeSubTimeline = null;
  let lastRenderedSignature = "";
  let subLoadSeq = 0;
  let lastSubSidecarSig = null;
  let pipTextTrack = null;

  function applySubScale(scaleKey, persist = false) {
    const valid = (scaleKey === "sm" || scaleKey === "lg") ? scaleKey : "md";
    const factor = valid === "sm" ? "0.85" : (valid === "lg" ? "1.22" : "1");
    subOverlay.style.setProperty("--tcd-sub-scale", factor);
    for (const [k, btn] of sizeButtons) {
      btn.classList.toggle("is-active", k === valid);
      btn.setAttribute("aria-pressed", String(k === valid));
    }
    if (persist) saveSubScalePref(valid);
  }

  function applySubBg(bgKey, persist = false) {
    const valid = bgKey === "box" ? "box" : "outline";
    subOverlay.classList.toggle("is-box-bg", valid === "box");
    for (const [k, btn] of bgButtons) {
      btn.classList.toggle("is-active", k === valid);
      btn.setAttribute("aria-pressed", String(k === valid));
    }
    if (persist) saveSubBgPref(valid);
  }

  function syncSubOffsetUI() {
    subOffsetReadout.textContent = formatOffsetLabel(subtitleOffsetSec);
    subOffsetReadout.classList.toggle("is-shifted", Math.abs(subtitleOffsetSec) >= 0.05);
  }

  function adjustSubtitleOffset(delta, reset = false) {
    subtitleOffsetSec = reset ? 0 : Math.round(Math.max(-60, Math.min(60, subtitleOffsetSec + delta)) * 10) / 10;
    saveTrackOffset(subOffsetKey, subtitleOffsetSec);
    syncSubOffsetUI();
    renderActiveSubtitles(true);
    if (document.pictureInPictureElement === video) {
      syncPipTextTrack();
    }
  }

  applySubScale(readSubScalePref(), false);
  applySubBg(readSubBgPref(), false);
  syncSubOffsetUI();

  function clearSubtitleCells() {
    for (const cell of subZones.values()) {
      if (cell.childElementCount > 0) cell.replaceChildren();
    }
  }

  function renderActiveSubtitles(force = false) {
    if (!activeSubTimeline || !activeSubTrackId || document.pictureInPictureElement === video) {
      if (lastRenderedSignature !== "") {
        lastRenderedSignature = "";
        clearSubtitleCells();
      }
      subOverlay.hidden = true;
      return;
    }

    const effectiveTime = (video.currentTime || 0) + subtitleOffsetSec;
    const cues = findActiveSubtitleCues(activeSubTimeline, effectiveTime);
    if (!cues.length) {
      if (lastRenderedSignature !== "") {
        lastRenderedSignature = "";
        clearSubtitleCells();
      }
      subOverlay.hidden = true;
      return;
    }

    const sig = cues.map((c) => `${c.start}:${c.end}:${c.align}:${c.plainText}`).join("|");
    if (!force && sig === lastRenderedSignature) {
      subOverlay.hidden = false;
      return;
    }
    lastRenderedSignature = sig;
    clearSubtitleCells();

    for (const cue of cues) {
      const cell = subZones.get(cue.align) || subZones.get(2);
      const box = document.createElement("div");
      box.className = "tcd-sub-cue";
      if (cue.color) box.style.color = cue.color;

      const isBilingual = cue.lines.length >= 2;
      for (let li = 0; li < cue.lines.length; li += 1) {
        const lineEl = document.createElement("div");
        lineEl.className = "tcd-sub-line" + (isBilingual && li > 0 ? " is-secondary" : "");
        for (const seg of cue.lines[li]) {
          if (!seg.bold && !seg.italic && !seg.underline) {
            lineEl.append(document.createTextNode(seg.text));
          } else {
            const span = document.createElement("span");
            if (seg.bold) span.classList.add("is-b");
            if (seg.italic) span.classList.add("is-i");
            if (seg.underline) span.classList.add("is-u");
            span.textContent = seg.text;
            lineEl.append(span);
          }
        }
        box.append(lineEl);
      }
      cell.append(box);
    }
    subOverlay.hidden = false;
  }

  function syncPipTextTrack() {
    if (typeof VTTCue !== "function" || typeof video.addTextTrack !== "function") return;
    const inPip = document.pictureInPictureElement === video;
    if (!inPip || !activeSubTimeline || !activeSubTrackId) {
      if (pipTextTrack) pipTextTrack.mode = "disabled";
      return;
    }
    if (!pipTextTrack) {
      try {
        pipTextTrack = video.addTextTrack("subtitles", "TCD");
      } catch {
        return;
      }
    }
    while (pipTextTrack.cues && pipTextTrack.cues.length > 0) {
      pipTextTrack.removeCue(pipTextTrack.cues[0]);
    }
    for (const c of activeSubTimeline.cues) {
      const s = Math.max(0, c.start - subtitleOffsetSec);
      const e = Math.max(s + 0.05, c.end - subtitleOffsetSec);
      if (e <= 0) continue;
      try {
        pipTextTrack.addCue(new VTTCue(s, e, c.plainText));
      } catch {}
    }
    pipTextTrack.mode = "showing";
  }

  const onEnterPip = () => {
    syncPipTextTrack();
    renderActiveSubtitles(true);
    onPipChange?.(true);
  };
  const onLeavePip = () => {
    if (pipTextTrack) pipTextTrack.mode = "disabled";
    renderActiveSubtitles(true);
    onPipChange?.(false);
  };
  video.addEventListener("enterpictureinpicture", onEnterPip);
  video.addEventListener("leavepictureinpicture", onLeavePip);

  function formatSubTrackLabel(t) {
    if (t.kind === "local") return `${translate("本地字幕")} · ${t.label}`;
    const main = t.label || translate("默认字幕");
    return t.format ? `${main} · ${t.format}` : main;
  }

  function rebuildCcMenuUI() {
    // Strictly hide CC button on single-file public share pages where both companion binding
    // and manual local subtitle loading are intentionally disabled.
    const shouldShowCc = subtitleTracks.length > 0 || canLoadLocalSubtitle;
    ccWrap.hidden = !shouldShowCc;
    ccLocalBtn.hidden = !canLoadLocalSubtitle;

    const hasActive = Boolean(activeSubTrackId && activeSubTimeline);
    ccBtn.setAttribute("aria-pressed", String(hasActive));
    ccBtn.classList.toggle("is-active", hasActive);
    ccPrefsBox.hidden = !hasActive;

    ccTrackList.replaceChildren();
    if (subtitleTracks.length > 0) {
      const offBtn = document.createElement("button");
      offBtn.type = "button";
      offBtn.className = "tcd-cc-item" + (!activeSubTrackId ? " is-active" : "");
      offBtn.setAttribute("role", "menuitemradio");
      offBtn.setAttribute("aria-checked", String(!activeSubTrackId));
      localizeValue(offBtn, () => translate("关闭字幕"));
      offBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        disableSubtitles();
        closeCcMenu();
      });
      ccTrackList.append(offBtn);

      for (const t of subtitleTracks) {
        const itemBtn = document.createElement("button");
        itemBtn.type = "button";
        const selected = t.id === activeSubTrackId;
        itemBtn.className = "tcd-cc-item" + (selected ? " is-active" : "");
        itemBtn.setAttribute("role", "menuitemradio");
        itemBtn.setAttribute("aria-checked", String(selected));
        const nameSpan = document.createElement("span");
        nameSpan.className = "tcd-cc-item-name";
        nameSpan.textContent = formatSubTrackLabel(t);
        itemBtn.append(nameSpan);
        itemBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          void activateSubtitleTrack(t.id);
          closeCcMenu();
        });
        ccTrackList.append(itemBtn);
      }
      ccHint.hidden = true;
    } else if (canLoadLocalSubtitle) {
      ccHint.hidden = false;
      localizeValue(ccHint, () => translate(
        isLocalMode
          ? "同目录未检测到外挂字幕；若视频含内封或特效字幕，建议点击右侧「用系统应用打开」。"
          : "同目录未检测到外挂字幕，可加载本地 .srt / .vtt / .ass 字幕试看。"
      ));
    }
  }

  function disableSubtitles() {
    if (activeSubTrackId) lastEnabledSubTrackId = activeSubTrackId;
    activeSubTrackId = "";
    activeSubTimeline = null;
    if (pipTextTrack) pipTextTrack.mode = "disabled";
    renderActiveSubtitles(true);
    rebuildCcMenuUI();
  }

  function toggleSubtitlesQuick() {
    if (activeSubTrackId) {
      disableSubtitles();
    } else if (subtitleTracks.length > 0) {
      const target = subtitleTracks.find((t) => t.id === lastEnabledSubTrackId) || subtitleTracks[0];
      void activateSubtitleTrack(target.id);
    }
  }

  async function activateSubtitleTrack(trackId) {
    const track = subtitleTracks.find((t) => t.id === trackId);
    if (!track) return;
    activeSubTrackId = track.id;
    lastEnabledSubTrackId = track.id;
    const seq = (subLoadSeq += 1);
    rebuildCcMenuUI();

    if (!track.timeline && track.url) {
      const t0 = performance.now();
      try {
        const creds = track.credentials || (publicAccess ? "omit" : "same-origin");
        const hdrs = creds === "same-origin" && authHeaders ? { headers: authHeaders } : {};
        const resp = await fetch(track.url, {
          credentials: creds,
          ...hdrs,
          signal: subAbort.signal
        });
        if (!resp.ok || subAbort.signal.aborted || seq !== subLoadSeq) return;
        const bytes = await readBoundedResponseBytes(resp, MAX_SUBTITLE_BYTES);
        if (subAbort.signal.aborted || seq !== subLoadSeq) return;
        track.timeline = parseSubtitles(bytes, track.name || "");
        if (isDiagnosticsEnabled()) {
          recordMediaExperienceEvent({
            isLocalMode,
            action: "subtitle_load",
            entryId,
            name,
            size: bytes.byteLength,
            durMs: Math.max(0.5, Math.round((performance.now() - t0) * 10) / 10),
            detail: `sidecar ${track.timeline.format.toUpperCase()} (${track.timeline.encoding}, ${track.timeline.cues.length} cues)`
          });
        }
      } catch {
        return;
      }
    }
    if (seq !== subLoadSeq || !track.timeline) return;
    activeSubTimeline = track.timeline;
    rebuildCcMenuUI();
    renderActiveSubtitles(true);
    if (document.pictureInPictureElement === video) {
      syncPipTextTrack();
    }
  }

  ccLocalInput.addEventListener("change", async () => {
    const file = ccLocalInput.files?.[0];
    ccLocalInput.value = "";
    if (!file || file.size === 0 || file.size > MAX_SUBTITLE_BYTES) return;
    try {
      const buf = await file.arrayBuffer();
      const tl = parseSubtitles(buf, file.name);
      if (!tl.cues.length) return;
      const localTrack = {
        id: "__local__",
        kind: "local",
        name: file.name,
        label: file.name,
        format: tl.format.toUpperCase(),
        timeline: tl
      };
      const idx = subtitleTracks.findIndex((t) => t.id === "__local__");
      if (idx >= 0) subtitleTracks[idx] = localTrack;
      else subtitleTracks.unshift(localTrack);
      await activateSubtitleTrack("__local__");
      closeCcMenu();
    } catch {}
  });

  function setSidecarTracks(tracks) {
    if (!Array.isArray(tracks)) return;
    const valid = tracks.filter((t) => t && t.url);
    const sig = valid.map((t) => `${t.id || ""}:${t.url}`).join("|");
    if (sig === lastSubSidecarSig) return;
    lastSubSidecarSig = sig;

    const prevMap = new Map(subtitleTracks.filter((t) => t.kind === "sidecar").map((t) => [t.id, t]));
    const keptLocal = subtitleTracks.filter((t) => t.kind === "local");
    const mapped = valid.map((t) => {
      const id = `sidecar:${t.id || t.url}`;
      const existing = prevMap.get(id);
      return existing || {
        id,
        kind: "sidecar",
        name: t.name || "",
        label: t.label || "",
        format: t.format || "",
        url: t.url,
        credentials: t.credentials || (publicAccess ? "omit" : "same-origin"),
        timeline: null
      };
    });
    subtitleTracks = [...keptLocal, ...mapped];
    rebuildCcMenuUI();
    if (!activeSubTrackId && mapped.length > 0 && keptLocal.length === 0) {
      void activateSubtitleTrack(mapped[0].id);
    }
  }

  function setSidecarContext(ctx = {}) {
    if (typeof ctx.allowLocalLoad === "boolean") {
      canLoadLocalSubtitle = ctx.allowLocalLoad;
    }
    if (Array.isArray(ctx.tracks)) {
      setSidecarTracks(ctx.tracks);
    } else {
      rebuildCcMenuUI();
    }
  }

  if (Array.isArray(initialSidecarTracks) && initialSidecarTracks.length > 0) {
    setSidecarTracks(initialSidecarTracks);
  } else {
    rebuildCcMenuUI();
  }

  statsHud.resetLoadTimer();
  video.src = src;

  return {
    element: root,
    video,
    togglePlay,
    getCoverSrc: () => posterObjectUrl || thDataUrl || "",
    refreshLayout() {
      applyVideoRotation();
      renderActiveSubtitles(true);
    },
    setSidecarTracks,
    setSidecarContext,
    destroy() {
      persistProgressNow();
      statsHud.destroy();
      posterAbort.abort();
      spriteAbort.abort();
      subAbort.abort();
      video.removeEventListener("enterpictureinpicture", onEnterPip);
      video.removeEventListener("leavepictureinpicture", onLeavePip);
      if (document.pictureInPictureElement === video) {
        void document.exitPictureInPicture().catch(() => {});
      }
      clearTimeout(spritePollTimer);
      clearTimeout(spriteStartTimer);
      if (posterObjectUrl) {
        URL.revokeObjectURL(posterObjectUrl);
        posterObjectUrl = "";
      }
      if (spriteObjectUrl) {
        URL.revokeObjectURL(spriteObjectUrl);
        spriteObjectUrl = "";
      }
      clearTimeout(hideTimer);
      clearTimeout(resumeTimer);
      ro?.disconnect();
      window.removeEventListener("pagehide", persistProgressNow);
      document.removeEventListener("visibilitychange", onVisibilityHide);
      document.removeEventListener("pointerdown", onDocClick);
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      document.removeEventListener("keydown", onKeydown, true);
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
  };
}

function buildSeededWaveform(seedText, barCount = 52) {
  let h = 2166136261 >>> 0;
  const str = String(seedText || "audio");
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  const bars = new Float32Array(barCount);
  for (let i = 0; i < barCount; i += 1) {
    h ^= h << 13;
    h ^= h >>> 17;
    h ^= h << 5;
    const rand = ((h >>> 0) % 1000) / 1000;
    const arch = Math.sin(((i + 0.5) / barCount) * Math.PI);
    const phrase = 0.5 + 0.5 * Math.sin(i * 0.55 + (h % 7));
    bars[i] = Math.max(0.18, Math.min(0.96, 0.22 + 0.42 * rand + 0.22 * arch + 0.14 * phrase));
  }
  return bars;
}

function isVoiceRecordingName(name = "") {
  return /\.(opus|ogg|m4a|wav|weba|amr)$/i.test(name) || /voice|record|memo|录音|语音|会议/i.test(name);
}

/**
 * Daylight "Mineral Studio Deck" audio & voice player with 52-bar interactive waveform
 * canvas scrubber (modulated live by Web Audio AnalyserNode when playing), -10s/+15s skip,
 * loop toggle, playback rate (0.75x-2.0x), and volume persistence.
 */
export function createAudioPlayer(src, {
  name = "",
  entryId = "",
  fileSize = 0,
  isLocalMode = false,
  mediaKey = "",
  resumeProgress = true,
  mediaMeta = null,
  coverUrl = "",
  authHeaders = null,
  publicAccess = false,
  allowLocalTrackLoad = false,
  initialSidecarTracks = [],
  inMemoryBlob = null,
  downloadUrl = "",
  translate = (s) => s,
  embedded = false,
  onMetadata = null,
  onError = null,
  onHotkey = null,
  onCoverChange = null,
  onCyclePlayOrder = null,
  onToggleQueue = null
} = {}) {
  const root = document.createElement("div");
  root.className = "tcd-audio-deck" + (embedded ? " is-embedded" : " is-standalone");
  const mainCol = document.createElement("div");
  mainCol.className = "tcd-audio-main";

  const audio = document.createElement("audio");
  audio.preload = "metadata";
  audio.volume = readSavedVolume();
  audio.muted = readSavedMuted();

  const hasMusicTags = Boolean(mediaMeta?.artist || mediaMeta?.album || mediaMeta?.title);
  const isVoice = !hasMusicTags && isVoiceRecordingName(name);
  const extMatch = /\.([a-z0-9]{2,5})$/i.exec(name || "");
  const extUpper = mediaMeta?.codec || (extMatch ? extMatch[1].toUpperCase() : "AUDIO");

  // Header: Emblem / Album Art Sleeve + Title + Artist/Album/Format
  const head = document.createElement("div");
  head.className = "tcd-audio-head";

  const emblem = document.createElement("div");
  emblem.className = "tcd-audio-emblem";
  const makeFallbackEmblemSvg = () => (
    isVoice
      ? makeSvg([
          { tag: "rect", x: 9, y: 2, width: 6, height: 12, rx: 3 },
          "M5 10a7 7 0 0 0 14 0",
          "M12 17v4",
          "M8 21h8"
        ], 20)
      : makeSvg([
          "M9 18V5l12-2v13",
          { tag: "circle", cx: 6, cy: 18, r: 3 },
          { tag: "circle", cx: 18, cy: 16, r: 3 }
        ], 20)
  );
  const coverAbort = new AbortController();
  let coverObjectUrl = "";
  const mountAlbumCover = (imgSrc, isPlaceholder = false) => {
    const img = document.createElement("img");
    img.className = "tcd-audio-cover-img" + (isPlaceholder ? " is-thumbhash" : "");
    img.alt = "";
    img.decoding = "async";
    img.src = imgSrc;
    root.classList.add("has-album-art");
    emblem.classList.add("has-cover");
    emblem.replaceChildren(img);
  };
  const audioThumbDataUrl = mediaMeta?.thumb_hash ? thumbHashToDataURL(mediaMeta.thumb_hash) : "";
  if (audioThumbDataUrl) {
    mountAlbumCover(audioThumbDataUrl, true);
  } else {
    emblem.append(makeFallbackEmblemSvg());
  }
  if (coverUrl) {
    void fetch(coverUrl, {
      credentials: publicAccess ? "omit" : "same-origin",
      ...(authHeaders ? { headers: authHeaders } : {}),
      signal: coverAbort.signal,
      priority: "low"
    }).then((resp) => (resp.ok && resp.status !== 204 ? resp.blob() : null))
      .then((blob) => {
        if (!blob || blob.size === 0 || coverAbort.signal.aborted) return;
        coverObjectUrl = URL.createObjectURL(blob);
        mountAlbumCover(coverObjectUrl, false);
        onCoverChange?.(coverObjectUrl);
      })
      .catch(() => {});
  }

  const meta = document.createElement("div");
  meta.className = "tcd-audio-meta";
  const titleEl = document.createElement("strong");
  titleEl.className = "tcd-audio-title";
  const displayTitle = mediaMeta?.title || name || translate("音频");
  titleEl.textContent = displayTitle;
  titleEl.title = mediaMeta?.title && name && mediaMeta.title !== name
    ? `${mediaMeta.title} (${name})`
    : (name || displayTitle);
  const subEl = document.createElement("span");
  subEl.className = "tcd-audio-sub";
  const artistText = mediaMeta?.artist || "";
  const albumYearText = [
    mediaMeta?.album || "",
    mediaMeta?.year ? `(${mediaMeta.year})` : ""
  ].filter(Boolean).join(" ");
  if (artistText || albumYearText) {
    if (artistText) {
      const artistEl = document.createElement("span");
      artistEl.className = "tcd-audio-artist";
      artistEl.textContent = artistText;
      subEl.append(artistEl);
    }
    const restParts = [albumYearText, extUpper].filter(Boolean).join(" · ");
    if (restParts) {
      const restEl = document.createElement("span");
      restEl.textContent = (artistText ? " · " : "") + restParts;
      subEl.append(restEl);
    }
    subEl.title = [artistText, albumYearText, extUpper].filter(Boolean).join(" · ");
  } else {
    localizeValue(subEl, () => `${extUpper} · ${translate(isVoice ? "语音与录音" : "音频回放")}`);
  }
  meta.append(titleEl, subEl);
  head.append(emblem, meta);

  // Waveform Well
  const waveWell = document.createElement("div");
  waveWell.className = "tcd-audio-wave-well";

  const waveStage = document.createElement("div");
  waveStage.className = "tcd-audio-wave-stage";
  waveStage.tabIndex = 0;
  waveStage.setAttribute("role", "slider");
  waveStage.setAttribute("aria-valuemin", "0");
  waveStage.setAttribute("aria-valuemax", "100");
  waveStage.setAttribute("aria-valuenow", "0");
  localizeValue(waveStage, () => translate("播放进度"), "@aria-label");

  const canvas = document.createElement("canvas");
  canvas.className = "tcd-audio-canvas";
  const hoverBadge = document.createElement("span");
  hoverBadge.className = "tcd-audio-hover-time";
  hoverBadge.hidden = true;
  waveStage.append(canvas, hoverBadge);

  const timeRow = document.createElement("div");
  timeRow.className = "tcd-audio-times";
  const curTimeEl = document.createElement("span");
  curTimeEl.className = "tcd-audio-cur";
  curTimeEl.textContent = "00:00";

  const resumePill = document.createElement("div");
  resumePill.className = "tcd-audio-resume-pill";
  resumePill.hidden = true;
  const resumeLabel = document.createElement("span");
  resumeLabel.className = "tcd-resume-text";
  const resumeResetBtn = document.createElement("button");
  resumeResetBtn.type = "button";
  resumeResetBtn.className = "tcd-resume-btn";
  localizeValue(resumeResetBtn, () => translate("从头播放"));
  resumePill.append(resumeLabel, resumeResetBtn);

  const totalTimeEl = document.createElement("span");
  totalTimeEl.className = "tcd-audio-dur";
  totalTimeEl.textContent = mediaMeta?.duration > 0 ? formatMediaDuration(mediaMeta.duration) : "--:--";
  timeRow.append(curTimeEl, resumePill, totalTimeEl);
  waveWell.append(waveStage, timeRow);

  // Transport Row
  const transport = document.createElement("div");
  transport.className = "tcd-audio-transport";

  const mkDeckBtn = (icon, tipKey, onClick, cls = "") => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = ("tcd-abtn " + cls).trim();
    if (icon) btn.append(icon);
    bindLocalizedTip(btn, translate, tipKey);
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      onClick(e);
    });
    return btn;
  };

  const hasManagedPlaylist = typeof onCyclePlayOrder === "function";
  const loopBtn = mkDeckBtn(
    createPlayOrderIcon("loop", 15.5),
    hasManagedPlaylist ? "列表循环" : "循环播放",
    () => {
      if (hasManagedPlaylist) {
        onCyclePlayOrder();
        return;
      }
      audio.loop = !audio.loop;
      loopBtn.setAttribute("aria-pressed", String(audio.loop));
    }
  );
  loopBtn.setAttribute("aria-pressed", "false");

  const back10Btn = mkDeckBtn(
    makeSvg(["M3 12a9 9 0 1 0 3-6.7L3 8", "M3 3v5h5"], 16.5),
    "快退 10 秒",
    () => seekBy(-10),
    "tcd-abtn-skip"
  );
  const backLabel = document.createElement("small");
  backLabel.textContent = "10";
  back10Btn.append(backLabel);

  const playBtn = mkDeckBtn(makeSolidPlayIcon(20), "播放", () => togglePlay(), "tcd-abtn-play");

  const fwd15Btn = mkDeckBtn(
    makeSvg(["M21 12a9 9 0 1 1-3-6.7L21 8", "M21 3v5h-5"], 16.5),
    "快进 15 秒",
    () => seekBy(15),
    "tcd-abtn-skip"
  );
  const fwdLabel = document.createElement("small");
  fwdLabel.textContent = "15";
  fwd15Btn.append(fwdLabel);

  const audioRates = [0.75, 1, 1.25, 1.5, 2];
  const speedBtn = document.createElement("button");
  speedBtn.type = "button";
  speedBtn.className = "tcd-abtn tcd-abtn-rate";
  speedBtn.textContent = "1.0×";
  bindLocalizedTip(speedBtn, translate, "播放倍速");
  speedBtn.addEventListener("click", () => {
    const idx = audioRates.indexOf(audio.playbackRate);
    const next = audioRates[(idx + 1) % audioRates.length];
    audio.playbackRate = next;
    speedBtn.textContent = `${next === 1 ? "1.0" : next}×`;
    speedBtn.classList.toggle("is-boosted", next !== 1);
  });

  transport.append(loopBtn, back10Btn, playBtn, fwd15Btn, speedBtn);

  // Utility Footer Row (Volume + optional Standalone Download)
  const foot = document.createElement("div");
  foot.className = "tcd-audio-foot";

  const volGroup = document.createElement("div");
  volGroup.className = "tcd-audio-vol";
  const muteBtn = mkDeckBtn(volumeIconNode(audio.volume, audio.muted, 15.5), "静音", () => {
    if (audio.muted || audio.volume === 0) {
      audio.muted = false;
      if (audio.volume === 0) audio.volume = 0.75;
    } else {
      audio.muted = true;
    }
    saveVolumePrefs(audio.volume, audio.muted);
  }, "tcd-abtn-ghost");
  const volSlider = document.createElement("input");
  volSlider.type = "range";
  volSlider.className = "tcd-audio-vol-slider";
  volSlider.min = "0";
  volSlider.max = "1";
  volSlider.step = "0.02";
  volSlider.value = String(audio.muted ? 0 : audio.volume);
  localizeValue(volSlider, () => translate("音量"), "@aria-label");
  volSlider.addEventListener("input", () => {
    const val = Number.parseFloat(volSlider.value);
    audio.volume = val;
    audio.muted = val === 0;
    saveVolumePrefs(audio.volume, audio.muted);
  });
  volGroup.append(muteBtn, volSlider);
  foot.append(volGroup);

  const footRight = document.createElement("div");
  footRight.className = "tcd-audio-foot-actions";

  let localLyricsInput = null;
  let loadLyricsBtn = null;
  let canLoadLocalLyrics = Boolean(allowLocalTrackLoad && !publicAccess);

  function ensureLocalLyricsControls() {
    if (!canLoadLocalLyrics || localLyricsInput) return;
    localLyricsInput = document.createElement("input");
    localLyricsInput.type = "file";
    localLyricsInput.accept = ".lrc,.txt";
    localLyricsInput.hidden = true;
    loadLyricsBtn = mkDeckBtn(
      makeSvg([
        "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z",
        "M14 2v6h6",
        "M9 15h6",
        "M12 12v6"
      ], 14.5),
      "加载本地歌词",
      () => localLyricsInput.click(),
      "tcd-abtn-ghost tcd-load-lyrics-btn"
    );
    localLyricsInput.addEventListener("change", async () => {
      const file = localLyricsInput.files?.[0];
      localLyricsInput.value = "";
      if (!file || file.size === 0 || file.size > MAX_LYRICS_BYTES) return;
      try {
        const buf = await file.arrayBuffer();
        const parsed = parseLyrics(buf);
        if (!parsed.cues.length) return;
        root.dataset.lyricsAutoOpened = "1";
        registerOrUpdateSource({
          id: "__local__",
          kind: "local",
          label: file.name,
          parsed
        }, { autoSelect: true });
        setLyricsOpen(true, true);
      } catch {}
    });
    footRight.prepend(loadLyricsBtn, localLyricsInput);
  }
  ensureLocalLyricsControls();

  const lyricsToggleBtn = document.createElement("button");
  lyricsToggleBtn.type = "button";
  lyricsToggleBtn.className = "tcd-abtn tcd-lyrics-toggle-btn";
  lyricsToggleBtn.hidden = true;
  lyricsToggleBtn.setAttribute("aria-pressed", "false");
  localizeValue(lyricsToggleBtn, () => translate("词"));
  bindLocalizedTip(lyricsToggleBtn, translate, "显示/收起歌词（C）");
  footRight.append(lyricsToggleBtn);

  const queueToggleBtn = document.createElement("button");
  queueToggleBtn.type = "button";
  queueToggleBtn.className = "tcd-abtn tcd-queue-toggle-btn";
  queueToggleBtn.hidden = true;
  queueToggleBtn.setAttribute("aria-pressed", "false");
  queueToggleBtn.setAttribute("aria-expanded", "false");
  const queueCountSpan = document.createElement("span");
  queueCountSpan.className = "tcd-queue-count-badge";
  queueToggleBtn.append(createQueueListIcon(14.5), queueCountSpan);
  bindLocalizedTip(queueToggleBtn, translate, "播放列表");
  queueToggleBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    onToggleQueue?.(queueToggleBtn);
  });
  if (typeof onToggleQueue === "function") {
    footRight.append(queueToggleBtn);
  }

  const audioStatsBtn = mkDeckBtn(
    makeSvg(["M3 12h4l3-8 4 16 3-8h4"], 14.5),
    "详细统计（I）",
    () => audioStatsHud.toggle(),
    "tcd-abtn-ghost tcd-audio-stats-btn"
  );
  audioStatsBtn.hidden = !isDiagnosticsEnabled();
  audioStatsBtn.setAttribute("aria-pressed", "false");
  footRight.append(audioStatsBtn);

  if (!embedded && downloadUrl) {
    const dlLink = document.createElement("a");
    dlLink.className = "tcd-audio-dl";
    dlLink.href = downloadUrl;
    dlLink.download = name || "audio";
    dlLink.append(makeSvg(["M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "m7 10 5 5 5-5", "M12 15V3"], 14.5));
    const dlText = document.createElement("span");
    localizeValue(dlText, () => translate("下载原文件"));
    dlLink.append(dlText);
    footRight.append(dlLink);
  }
  foot.append(footRight);

  const audioStatsHud = createMediaStatsHud(audio, {
    kind: "audio",
    entryId,
    mediaKey,
    name,
    src,
    fileSize,
    mediaMeta,
    isLocalMode,
    translate,
    onToggle: (open) => {
      audioStatsBtn.hidden = !isDiagnosticsEnabled();
      audioStatsBtn.setAttribute("aria-pressed", String(open));
    }
  });

  // Right-Column Daylight Studio Lyrics Stage
  const lyricsPane = document.createElement("aside");
  lyricsPane.className = "tcd-lyrics-pane";
  lyricsPane.hidden = true;
  localizeValue(lyricsPane, () => translate("歌词面板"), "@aria-label");

  const lyricsHead = document.createElement("div");
  lyricsHead.className = "tcd-lyrics-head";

  const lyricsSourceWrap = document.createElement("div");
  lyricsSourceWrap.className = "tcd-lyrics-source-wrap";
  const lyricsBadge = document.createElement("span");
  lyricsBadge.className = "tcd-lyrics-badge";
  const lyricsSelect = document.createElement("select");
  lyricsSelect.className = "tcd-lyrics-select";
  lyricsSelect.hidden = true;
  localizeValue(lyricsSelect, () => translate("切换歌词来源"), "@aria-label");
  lyricsSourceWrap.append(lyricsBadge, lyricsSelect);

  const lyricsOffsetGroup = document.createElement("div");
  lyricsOffsetGroup.className = "tcd-lyrics-offset";
  lyricsOffsetGroup.hidden = true;

  const offsetMinusBtn = document.createElement("button");
  offsetMinusBtn.type = "button";
  offsetMinusBtn.className = "tcd-lyrics-offset-btn";
  offsetMinusBtn.textContent = "-0.5s";
  bindLocalizedTip(offsetMinusBtn, translate, "歌词延后 0.5 秒");

  const offsetResetBtn = document.createElement("button");
  offsetResetBtn.type = "button";
  offsetResetBtn.className = "tcd-lyrics-offset-readout";
  offsetResetBtn.textContent = "0.0s";
  bindLocalizedTip(offsetResetBtn, translate, "重置歌词时间偏移");

  const offsetPlusBtn = document.createElement("button");
  offsetPlusBtn.type = "button";
  offsetPlusBtn.className = "tcd-lyrics-offset-btn";
  offsetPlusBtn.textContent = "+0.5s";
  bindLocalizedTip(offsetPlusBtn, translate, "歌词提前 0.5 秒");

  lyricsOffsetGroup.append(offsetMinusBtn, offsetResetBtn, offsetPlusBtn);
  lyricsHead.append(lyricsSourceWrap, lyricsOffsetGroup);

  const lyricsViewport = document.createElement("div");
  lyricsViewport.className = "tcd-lyrics-viewport";
  const lyricsList = document.createElement("div");
  lyricsList.className = "tcd-lyrics-list";
  lyricsViewport.append(lyricsList);
  lyricsPane.append(lyricsHead, lyricsViewport);

  mainCol.append(head, waveWell, transport, foot);
  root.append(mainCol, lyricsPane, audioStatsHud.element);

  const barCount = 52;
  const baseBars = buildSeededWaveform(name, barCount);
  const liveBars = new Float32Array(baseBars);
  let hoverRatio = -1;
  let scrubbing = false;
  let scrubRatio = 0;
  let rafId = 0;
  let resumeTimer = 0;
  let resumeChecked = false;
  let suppressSaveUntil = 0;
  let lastProgressSavedAt = 0;
  let audioCtx = null;
  let analyser = null;
  let freqBins = null;
  let webAudioTried = false;

  function hideResumePill() {
    clearTimeout(resumeTimer);
    resumePill.hidden = true;
  }

  function scheduleResumeHide(delay = 4800) {
    clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => {
      if (resumePill.matches(":hover, :focus-within")) {
        scheduleResumeHide(2400);
        return;
      }
      resumePill.hidden = true;
    }, delay);
  }

  function showResumePill(sec) {
    const timeText = formatMediaDuration(sec);
    localizeValue(resumeLabel, () => translate("已恢复至 {time}", { time: timeText }));
    resumePill.hidden = false;
    scheduleResumeHide(4800);
  }

  function persistProgressNow() {
    if (!mediaKey || !resumeChecked || performance.now() < suppressSaveUntil) return;
    if (audio.ended && !audio.loop) {
      removeMediaProgress(mediaKey);
      return;
    }
    saveMediaProgress(mediaKey, audio.currentTime || 0, audio.duration);
    lastProgressSavedAt = performance.now();
  }

  resumeResetBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    hideResumePill();
    suppressSaveUntil = performance.now() + 250;
    removeMediaProgress(mediaKey);
    audio.currentTime = 0;
    syncTimeUI();
    syncActiveLyric(true);
    drawWaveform();
  });

  function ensureWebAudio() {
    if (webAudioTried) return;
    webAudioTried = true;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      audioCtx = new Ctx();
      const source = audioCtx.createMediaElementSource(audio);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 128;
      analyser.smoothingTimeConstant = 0.78;
      source.connect(analyser);
      analyser.connect(audioCtx.destination);
      freqBins = new Uint8Array(analyser.frequencyBinCount);
    } catch {
      // Fall back cleanly to deterministic envelope without affecting audio output
      analyser = null;
      if (audioCtx) {
        audioCtx.close().catch(() => {});
        audioCtx = null;
      }
    }
  }

  function drawWaveform() {
    const rect = waveStage.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const dpr = Math.min(2.5, window.devicePixelRatio || 1);
    const pxW = Math.round(rect.width * dpr);
    const pxH = Math.round(rect.height * dpr);
    if (canvas.width !== pxW || canvas.height !== pxH) {
      canvas.width = pxW;
      canvas.height = pxH;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, pxW, pxH);

    const dur = audio.duration;
    const cur = audio.currentTime || 0;
    const playedRatio = scrubbing
      ? scrubRatio
      : (Number.isFinite(dur) && dur > 0 ? Math.max(0, Math.min(1, cur / dur)) : 0);

    let bufRatio = 0;
    if (Number.isFinite(dur) && dur > 0) {
      for (let i = 0; i < audio.buffered.length; i += 1) {
        if (audio.buffered.start(i) <= cur + 0.5 && audio.buffered.end(i) / dur > bufRatio) {
          bufRatio = Math.min(1, audio.buffered.end(i) / dur);
        }
      }
    }

    if (analyser && !audio.paused && !audio.muted && freqBins) {
      analyser.getByteFrequencyData(freqBins);
      for (let i = 0; i < barCount; i += 1) {
        const binIdx = Math.min(freqBins.length - 1, Math.floor((i / barCount) * (freqBins.length * 0.72)));
        const energy = freqBins[binIdx] / 255;
        const target = Math.max(0.16, Math.min(0.98, baseBars[i] * 0.58 + energy * 0.56));
        liveBars[i] = liveBars[i] * 0.62 + target * 0.38;
      }
    } else {
      for (let i = 0; i < barCount; i += 1) {
        liveBars[i] = liveBars[i] * 0.84 + baseBars[i] * 0.16;
      }
    }

    const gap = 3 * dpr;
    const totalGaps = (barCount - 1) * gap;
    const barW = Math.max(2 * dpr, (pxW - totalGaps) / barCount);
    const midY = pxH / 2;
    const maxBarH = pxH - 8 * dpr;
    const radius = Math.min(barW / 2, 3 * dpr);

    for (let i = 0; i < barCount; i += 1) {
      const barCenterRatio = (i + 0.5) / barCount;
      const h = Math.max(5 * dpr, liveBars[i] * maxBarH);
      const x = i * (barW + gap);
      const y = midY - h / 2;

      if (barCenterRatio <= playedRatio) {
        ctx.fillStyle = "#244cc8";
      } else if (hoverRatio >= 0 && barCenterRatio <= hoverRatio) {
        ctx.fillStyle = "#8ca6f5";
      } else if (barCenterRatio <= bufRatio) {
        ctx.fillStyle = "#cbd5e1";
      } else {
        ctx.fillStyle = "#e4e4e7";
      }

      ctx.beginPath();
      if (typeof ctx.roundRect === "function") {
        ctx.roundRect(x, y, barW, h, radius);
      } else {
        ctx.rect(x, y, barW, h);
      }
      ctx.fill();
    }
  }

  function tickVisualizer() {
    drawWaveform();
    syncActiveLyric(false);
    if (!audio.paused && !audio.ended) {
      rafId = requestAnimationFrame(tickVisualizer);
    } else {
      rafId = 0;
    }
  }

  function togglePlay() {
    if (audio.paused || audio.ended) {
      ensureWebAudio();
      if (audioCtx?.state === "suspended") audioCtx.resume().catch(() => {});
      void audio.play().catch(() => {});
    } else {
      audio.pause();
    }
  }

  function seekBy(deltaSec) {
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    audio.currentTime = Math.max(0, Math.min(audio.duration, (audio.currentTime || 0) + deltaSec));
    syncTimeUI();
    syncActiveLyric(true);
    drawWaveform();
  }

  function syncPlayUI() {
    const paused = audio.paused || audio.ended;
    root.classList.toggle("is-playing", !paused);
    playBtn.replaceChildren(paused ? makeSolidPlayIcon(20) : makeSolidPauseIcon(20));
    bindLocalizedTip(playBtn, translate, paused ? "播放" : "暂停");
    cancelAnimationFrame(rafId);
    if (!paused) {
      rafId = requestAnimationFrame(tickVisualizer);
    } else {
      drawWaveform();
    }
  }

  function effectiveAudioDuration() {
    if (Number.isFinite(audio.duration) && audio.duration > 0) return audio.duration;
    return mediaMeta?.duration > 0 ? mediaMeta.duration : NaN;
  }

  function syncTimeUI() {
    const dur = effectiveAudioDuration();
    const cur = scrubbing && Number.isFinite(dur) ? scrubRatio * dur : (audio.currentTime || 0);
    curTimeEl.textContent = formatMediaDuration(cur);
    totalTimeEl.textContent = formatMediaDuration(dur);
    if (Number.isFinite(dur) && dur > 0) {
      const pct = Math.round((cur / dur) * 100);
      waveStage.setAttribute("aria-valuenow", String(Math.max(0, Math.min(100, pct))));
      waveStage.setAttribute("aria-valuetext", `${formatMediaDuration(cur)} / ${formatMediaDuration(dur)}`);
    }
  }

  function syncVolumeUI() {
    volSlider.value = String(audio.muted ? 0 : audio.volume);
    muteBtn.replaceChildren(volumeIconNode(audio.volume, audio.muted, 15.5));
    bindLocalizedTip(muteBtn, translate, audio.muted || audio.volume === 0 ? "取消静音" : "静音");
  }

  audio.addEventListener("play", syncPlayUI);
  audio.addEventListener("pause", () => {
    syncPlayUI();
    if (!audio.ended) persistProgressNow();
  });
  audio.addEventListener("ended", () => {
    if (!audio.loop) {
      removeMediaProgress(mediaKey);
      hideResumePill();
    }
    syncPlayUI();
  });
  audio.addEventListener("loadedmetadata", () => {
    if (!resumeChecked) {
      resumeChecked = true;
      if (resumeProgress) {
        const savedSec = readMediaProgress(mediaKey, audio.duration);
        if (savedSec !== null) {
          suppressSaveUntil = performance.now() + 450;
          try { audio.currentTime = savedSec; } catch {}
          showResumePill(savedSec);
        }
      } else if (mediaKey) {
        removeMediaProgress(mediaKey);
      }
    }
    syncTimeUI();
    syncActiveLyric(true);
    drawWaveform();
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      onMetadata?.({ duration: audio.duration });
    }
  });
  audio.addEventListener("durationchange", syncTimeUI);
  audio.addEventListener("timeupdate", () => {
    if (!scrubbing) {
      syncTimeUI();
      syncActiveLyric(false);
      if (!rafId) drawWaveform();
      if (performance.now() - lastProgressSavedAt >= PROGRESS_SAVE_THROTTLE_MS) {
        persistProgressNow();
      }
    }
  });
  audio.addEventListener("progress", () => {
    if (!rafId) drawWaveform();
  });
  audio.addEventListener("volumechange", syncVolumeUI);
  audio.addEventListener("seeked", () => {
    syncActiveLyric(true);
    persistProgressNow();
  });
  audio.addEventListener("error", () => {
    onError?.();
  });

  function waveRatioFromX(clientX) {
    const rect = waveStage.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  }

  function updateWaveHover(clientX) {
    hoverRatio = waveRatioFromX(clientX);
    const dur = effectiveAudioDuration();
    if (Number.isFinite(dur) && dur > 0) {
      hoverBadge.textContent = formatMediaDuration(hoverRatio * dur);
      hoverBadge.style.left = `${(hoverRatio * 100).toFixed(2)}%`;
      hoverBadge.hidden = false;
    }
    if (!rafId) drawWaveform();
  }

  waveStage.addEventListener("pointermove", (e) => {
    updateWaveHover(e.clientX);
    if (scrubbing && Number.isFinite(audio.duration) && audio.duration > 0) {
      scrubRatio = hoverRatio;
      audio.currentTime = scrubRatio * audio.duration;
      syncTimeUI();
      if (!rafId) drawWaveform();
    }
  });
  waveStage.addEventListener("pointerleave", () => {
    hoverRatio = -1;
    if (!scrubbing) hoverBadge.hidden = true;
    if (!rafId) drawWaveform();
  });
  waveStage.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    e.preventDefault();
    scrubbing = true;
    scrubRatio = waveRatioFromX(e.clientX);
    try { waveStage.setPointerCapture(e.pointerId); } catch {}
    audio.currentTime = scrubRatio * audio.duration;
    syncTimeUI();
    updateWaveHover(e.clientX);
  });
  const finishWaveScrub = (e) => {
    if (!scrubbing) return;
    scrubbing = false;
    hoverBadge.hidden = true;
    try {
      if (waveStage.hasPointerCapture(e.pointerId)) waveStage.releasePointerCapture(e.pointerId);
    } catch {}
    if (!rafId) drawWaveform();
  };
  waveStage.addEventListener("pointerup", finishWaveScrub);
  waveStage.addEventListener("pointercancel", finishWaveScrub);

  const onKeydown = (e) => {
    if (!isPlayerKeyboardActive(root) || e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
    if (isTextInputTarget(e.target)) return;
    if (e.key === "Escape") {
      if (embedded && onHotkey) {
        e.preventDefault();
        e.stopPropagation();
        onHotkey("Escape");
      }
      return;
    }
    if (e.key === " " || e.key.toLowerCase() === "k") {
      if (e.target?.closest?.("button, a") && e.key === " ") return;
      e.preventDefault();
      togglePlay();
    } else if (e.key.toLowerCase() === "c" && lyricSources.length > 0) {
      e.preventDefault();
      setLyricsOpen(!lyricsOpen, true);
    } else if (e.key.toLowerCase() === "i" && isDiagnosticsEnabled()) {
      e.preventDefault();
      audioStatsHud.toggle();
    } else if (e.key.toLowerCase() === "m") {
      e.preventDefault();
      muteBtn.click();
    } else if (e.key.toLowerCase() === "j" || (e.key === "ArrowLeft" && e.shiftKey)) {
      e.preventDefault();
      seekBy(-10);
    } else if (e.key.toLowerCase() === "l" || (e.key === "ArrowRight" && e.shiftKey)) {
      e.preventDefault();
      seekBy(15);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      audio.muted = false;
      audio.volume = Math.min(1, audio.volume + 0.05);
      saveVolumePrefs(audio.volume, audio.muted);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      audio.volume = Math.max(0, audio.volume - 0.05);
      if (audio.volume === 0) audio.muted = true;
      saveVolumePrefs(audio.volume, audio.muted);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      const playingOrWave = !audio.paused || document.activeElement === waveStage;
      if (!embedded || playingOrWave) {
        e.preventDefault();
        e.stopPropagation();
        seekBy(e.key === "ArrowLeft" ? -5 : 5);
      } else if (embedded && onHotkey) {
        e.preventDefault();
        e.stopPropagation();
        onHotkey(e.key);
      }
    }
  };
  document.addEventListener("keydown", onKeydown, true);

  const ro = typeof ResizeObserver === "function"
    ? new ResizeObserver(() => drawWaveform())
    : null;
  ro?.observe(waveStage);
  queueMicrotask(() => drawWaveform());

  const onVisibilityHide = () => {
    if (document.visibilityState === "hidden") persistProgressNow();
  };
  window.addEventListener("pagehide", persistProgressNow);
  document.addEventListener("visibilitychange", onVisibilityHide);

  // ==========================================================================
  // Lyrics Discovery, Parsing & Two-Column Studio Synchronization
  // ==========================================================================
  const lyricsAbort = new AbortController();
  const lyricsOffsetKey = mediaKey ? `lyr:${mediaKey}` : "";
  let lyricsOffsetSec = readTrackOffset(lyricsOffsetKey);
  let lyricSources = []; // [{ id, kind: "sidecar"|"embedded"|"local", label, labelKey, url, parsed }]
  let activeLyricSourceId = "";
  let activeLyrics = null; // { synced, cues }
  let activeLyricIdx = -1;
  let lyricLineNodes = [];
  let lyricsOpen = false;
  let manualScrollPauseUntil = 0;
  let programmaticScrollUntil = 0;
  let lyricsLoadSeq = 0;
  let lastLyricSidecarSig = null;

  function syncOffsetReadout() {
    offsetResetBtn.textContent = formatOffsetLabel(lyricsOffsetSec);
    offsetResetBtn.classList.toggle("is-shifted", Math.abs(lyricsOffsetSec) >= 0.05);
  }
  syncOffsetReadout();

  function adjustLyricsOffset(delta, reset = false) {
    lyricsOffsetSec = reset ? 0 : Math.round(Math.max(-60, Math.min(60, lyricsOffsetSec + delta)) * 10) / 10;
    saveTrackOffset(lyricsOffsetKey, lyricsOffsetSec);
    syncOffsetReadout();
    manualScrollPauseUntil = 0;
    syncActiveLyric(true);
  }
  offsetMinusBtn.addEventListener("click", () => adjustLyricsOffset(-0.5));
  offsetPlusBtn.addEventListener("click", () => adjustLyricsOffset(0.5));
  offsetResetBtn.addEventListener("click", () => adjustLyricsOffset(0, true));

  const pauseAutoFollow = () => {
    if (performance.now() < programmaticScrollUntil) return;
    manualScrollPauseUntil = performance.now() + 4000;
  };
  lyricsViewport.addEventListener("wheel", pauseAutoFollow, { passive: true });
  lyricsViewport.addEventListener("touchmove", pauseAutoFollow, { passive: true });
  lyricsViewport.addEventListener("pointerdown", (e) => {
    if (!e.target?.closest?.(".tcd-lyric-line")) pauseAutoFollow();
  });

  function centerLyricNode(node, smooth = true) {
    if (!node || lyricsPane.hidden) return;
    const viewH = lyricsViewport.clientHeight;
    if (viewH <= 0) return;
    const target = Math.max(0, node.offsetTop - viewH / 2 + node.offsetHeight / 2);
    programmaticScrollUntil = performance.now() + (smooth ? 420 : 80);
    try {
      lyricsViewport.scrollTo({ top: target, behavior: smooth ? "smooth" : "auto" });
    } catch {
      lyricsViewport.scrollTop = target;
    }
  }

  function syncActiveLyric(forceCenter = false) {
    if (!activeLyrics || !activeLyrics.synced || !lyricLineNodes.length) return;
    const effectiveClock = (audio.currentTime || 0) + lyricsOffsetSec;
    const nextIdx = findActiveLyricIndex(activeLyrics.cues, effectiveClock, activeLyricIdx);
    if (nextIdx === activeLyricIdx && !forceCenter) return;

    if (activeLyricIdx >= 0 && lyricLineNodes[activeLyricIdx]) {
      lyricLineNodes[activeLyricIdx].classList.remove("is-active");
      lyricLineNodes[activeLyricIdx].removeAttribute("aria-current");
    }
    activeLyricIdx = nextIdx;
    if (activeLyricIdx >= 0 && lyricLineNodes[activeLyricIdx]) {
      const node = lyricLineNodes[activeLyricIdx];
      node.classList.add("is-active");
      node.setAttribute("aria-current", "true");
      if (forceCenter || performance.now() >= manualScrollPauseUntil) {
        centerLyricNode(node, !forceCenter);
      }
    }
  }

  function setLyricsOpen(nextOpen, persistPref = false) {
    const canOpen = Boolean(nextOpen && lyricSources.length > 0);
    lyricsOpen = canOpen;
    root.classList.toggle("has-lyrics", lyricSources.length > 0);
    root.classList.toggle("is-lyrics-open", lyricsOpen);
    lyricsPane.hidden = !lyricsOpen;
    lyricsToggleBtn.hidden = lyricSources.length === 0;
    lyricsToggleBtn.setAttribute("aria-pressed", String(lyricsOpen));
    if (persistPref && lyricSources.length > 0) {
      saveLyricsOpenPref(lyricsOpen);
    }
    queueMicrotask(() => {
      drawWaveform();
      if (lyricsOpen && activeLyricIdx >= 0 && lyricLineNodes[activeLyricIdx]) {
        centerLyricNode(lyricLineNodes[activeLyricIdx], false);
      }
    });
  }

  lyricsToggleBtn.addEventListener("click", () => {
    setLyricsOpen(!lyricsOpen, true);
  });

  function formatSourceDisplayName(source) {
    if (!source) return "";
    if (source.kind === "embedded") return translate("内嵌歌词");
    if (source.kind === "local") return `${translate("本地歌词")} · ${source.label}`;
    const suffix = source.label ? ` · ${source.label}` : "";
    return `${translate("外挂歌词")}${suffix}`;
  }

  function syncLyricsSourceControls() {
    if (!lyricSources.length) return;
    const cur = lyricSources.find((s) => s.id === activeLyricSourceId) || lyricSources[0];
    if (lyricSources.length <= 1) {
      lyricsSelect.hidden = true;
      lyricsBadge.hidden = false;
      lyricsBadge.textContent = formatSourceDisplayName(cur);
      return;
    }
    lyricsBadge.hidden = true;
    lyricsSelect.hidden = false;
    lyricsSelect.replaceChildren();
    for (const s of lyricSources) {
      const opt = document.createElement("option");
      opt.value = s.id;
      opt.textContent = formatSourceDisplayName(s);
      opt.selected = s.id === cur.id;
      lyricsSelect.append(opt);
    }
  }

  lyricsSelect.addEventListener("change", () => {
    void activateLyricSource(lyricsSelect.value);
  });

  function renderParsedLyrics(parsed) {
    activeLyrics = parsed;
    activeLyricIdx = -1;
    lyricLineNodes = [];
    lyricsList.replaceChildren();
    lyricsOffsetGroup.hidden = !parsed?.synced;

    if (!parsed || !parsed.cues.length) {
      const emptyEl = document.createElement("p");
      emptyEl.className = "tcd-lyrics-empty";
      localizeValue(emptyEl, () => translate("暂无可展示的歌词内容"));
      lyricsList.append(emptyEl);
      return;
    }

    const frag = document.createDocumentFragment();
    for (let i = 0; i < parsed.cues.length; i += 1) {
      const cue = parsed.cues[i];
      const row = document.createElement(parsed.synced ? "button" : "div");
      if (parsed.synced) {
        row.type = "button";
        row.className = "tcd-lyric-line";
      } else {
        row.className = "tcd-lyric-line is-static";
      }

      const copy = document.createElement("span");
      copy.className = "tcd-lyric-copy";
      const primaryEl = document.createElement("span");
      primaryEl.className = "tcd-lyric-primary";
      primaryEl.textContent = cue.primary;
      copy.append(primaryEl);

      if (cue.secondary) {
        const secEl = document.createElement("span");
        secEl.className = "tcd-lyric-secondary";
        secEl.textContent = cue.secondary;
        copy.append(secEl);
      }
      row.append(copy);

      if (parsed.synced && Number.isFinite(cue.time)) {
        const timeTag = document.createElement("span");
        timeTag.className = "tcd-lyric-time";
        timeTag.textContent = formatMediaDuration(cue.time);
        row.append(timeTag);
        row.addEventListener("click", (e) => {
          e.stopPropagation();
          const targetSec = Math.max(0, cue.time - lyricsOffsetSec);
          if (Number.isFinite(audio.duration) && audio.duration > 0) {
            audio.currentTime = Math.min(audio.duration, targetSec);
          } else {
            try { audio.currentTime = targetSec; } catch {}
          }
          manualScrollPauseUntil = 0;
          syncTimeUI();
          syncActiveLyric(true);
          if (audio.paused) togglePlay();
        });
      }

      lyricLineNodes.push(row);
      frag.append(row);
    }
    lyricsList.append(frag);
    lyricsViewport.scrollTop = 0;
    syncActiveLyric(true);
  }

  async function activateLyricSource(sourceId) {
    const source = lyricSources.find((s) => s.id === sourceId);
    if (!source) return;
    activeLyricSourceId = source.id;
    syncLyricsSourceControls();
    const seq = (lyricsLoadSeq += 1);

    if (!source.parsed && source.url) {
      const t0 = performance.now();
      try {
        const creds = source.credentials || (publicAccess ? "omit" : "same-origin");
        const hdrs = creds === "same-origin" && authHeaders ? { headers: authHeaders } : {};
        const resp = await fetch(source.url, {
          credentials: creds,
          ...hdrs,
          signal: lyricsAbort.signal
        });
        if (!resp.ok || lyricsAbort.signal.aborted || seq !== lyricsLoadSeq) return;
        const bytes = await readBoundedResponseBytes(resp, MAX_LYRICS_BYTES);
        if (lyricsAbort.signal.aborted || seq !== lyricsLoadSeq) return;
        source.parsed = parseLyrics(bytes);
        if (isDiagnosticsEnabled()) {
          recordMediaExperienceEvent({
            isLocalMode,
            action: "lyrics_load",
            entryId,
            name,
            size: bytes.byteLength,
            durMs: Math.max(0.5, Math.round((performance.now() - t0) * 10) / 10),
            detail: `sidecar (${source.parsed.encoding}, ${source.parsed.cues.length} lines)`
          });
        }
      } catch {
        return;
      }
    }
    if (seq !== lyricsLoadSeq || !source.parsed) return;

    if (!lyricsOpen && root.dataset.lyricsAutoOpened !== "1") {
      root.dataset.lyricsAutoOpened = "1";
      setLyricsOpen(readLyricsOpenPref(), false);
    } else {
      root.classList.toggle("has-lyrics", lyricSources.length > 0);
      lyricsToggleBtn.hidden = lyricSources.length === 0;
    }
    renderParsedLyrics(source.parsed);
  }

  function registerOrUpdateSource(newSource, { autoSelect = false } = {}) {
    const existingIdx = lyricSources.findIndex((s) => s.id === newSource.id);
    if (existingIdx >= 0) {
      lyricSources[existingIdx] = { ...lyricSources[existingIdx], ...newSource };
    } else if (newSource.kind === "local") {
      lyricSources.unshift(newSource);
    } else if (newSource.kind === "sidecar") {
      const firstEmbedded = lyricSources.findIndex((s) => s.kind === "embedded");
      if (firstEmbedded >= 0) lyricSources.splice(firstEmbedded, 0, newSource);
      else lyricSources.push(newSource);
    } else {
      lyricSources.push(newSource);
    }
    root.classList.toggle("has-lyrics", lyricSources.length > 0);
    lyricsToggleBtn.hidden = lyricSources.length === 0;
    syncLyricsSourceControls();
    if (autoSelect || !activeLyricSourceId) {
      void activateLyricSource(newSource.id);
    }
  }

  function setSidecarTracks(tracks) {
    if (!Array.isArray(tracks)) return;
    const valid = tracks.filter((t) => t && t.url);
    const sig = valid.map((t) => `${t.id || ""}:${t.url}`).join("|");
    if (sig === lastLyricSidecarSig) return;
    lastLyricSidecarSig = sig;

    const prevSidecars = new Map(lyricSources.filter((s) => s.kind === "sidecar").map((s) => [s.id, s]));
    lyricSources = lyricSources.filter((s) => s.kind !== "sidecar");
    for (const t of valid) {
      const id = `sidecar:${t.id || t.url}`;
      const existing = prevSidecars.get(id);
      lyricSources.push(existing || {
        id,
        kind: "sidecar",
        label: t.label || t.format || "LRC",
        url: t.url,
        credentials: t.credentials || (publicAccess ? "omit" : "same-origin"),
        parsed: null
      });
    }
    lyricSources.sort((a, b) => {
      const rank = (k) => (k === "local" ? 0 : (k === "sidecar" ? 1 : 2));
      return rank(a.kind) - rank(b.kind);
    });
    const hasSidecars = valid.length > 0;
    if (lyricSources.some((s) => s.parsed)) {
      root.classList.toggle("has-lyrics", true);
      lyricsToggleBtn.hidden = false;
    }
    syncLyricsSourceControls();

    const cur = lyricSources.find((s) => s.id === activeLyricSourceId);
    if (hasSidecars && (!cur || cur.kind === "embedded")) {
      const firstSidecar = lyricSources.find((s) => s.kind === "sidecar");
      if (firstSidecar) void activateLyricSource(firstSidecar.id);
    }
  }

  function setSidecarContext(ctx = {}) {
    if (ctx.allowLocalLoad === true && !canLoadLocalLyrics) {
      canLoadLocalLyrics = true;
      ensureLocalLyricsControls();
    } else if (ctx.allowLocalLoad === false && loadLyricsBtn) {
      loadLyricsBtn.hidden = true;
    }
    if (Array.isArray(ctx.tracks)) {
      setSidecarTracks(ctx.tracks);
    }
  }

  async function probeEmbeddedLyrics() {
    const t0 = performance.now();
    try {
      if (isLocalMode && entryId && !publicAccess) {
        const resp = await fetch(`/api/local/lyrics/${encodeURIComponent(entryId)}`, {
          credentials: "same-origin",
          signal: lyricsAbort.signal
        });
        if (!resp.ok || lyricsAbort.signal.aborted) return;
        const data = await resp.json().catch(() => null);
        if (!data?.has_lyrics || lyricsAbort.signal.aborted) return;
        let parsed = null;
        if (typeof data.content === "string" && data.content.trim()) {
          parsed = parseLyrics(data.content);
        } else if (typeof data.raw_b64 === "string" && data.raw_b64) {
          const bin = atob(data.raw_b64);
          const raw = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i += 1) raw[i] = bin.charCodeAt(i);
          parsed = parseLyrics(raw);
        }
        if (parsed?.cues?.length) {
          registerOrUpdateSource({
            id: "__embedded__",
            kind: "embedded",
            label: "TAG",
            parsed
          }, { autoSelect: !activeLyricSourceId });
        }
        return;
      }

      // In-memory blob fast path (<= 256 KiB audio files already fetched in html-preview)
      if (inMemoryBlob instanceof Blob && inMemoryBlob.size >= 16) {
        const buf = await inMemoryBlob.slice(0, Math.min(inMemoryBlob.size, MAX_LYRICS_BYTES * 2)).arrayBuffer();
        const extracted = extractEmbeddedAudioLyrics(buf, { totalSize: inMemoryBlob.size });
        if (extracted.lyrics && !lyricsAbort.signal.aborted) {
          const parsed = parseLyrics(extracted.lyrics);
          if (parsed.cues.length) {
            registerOrUpdateSource({
              id: "__embedded__",
              kind: "embedded",
              label: "TAG",
              parsed
            }, { autoSelect: !activeLyricSourceId });
          }
        }
        return;
      }

      // Cloud / standalone Range head-slice embedded tag inspection (<= 256 KiB initial probe)
      const targetUrl = downloadUrl || src;
      if (!targetUrl || targetUrl.startsWith("blob:")) return;
      const headSliceEnd = 262143;
      const resp = await fetch(targetUrl, {
        credentials: publicAccess ? "omit" : "same-origin",
        headers: {
          ...(authHeaders || {}),
          Range: `bytes=0-${headSliceEnd}`
        },
        signal: lyricsAbort.signal
      });
      if (!resp.ok || lyricsAbort.signal.aborted) return;
      const headBytes = await readBoundedResponseBytes(resp, headSliceEnd + 1);
      if (lyricsAbort.signal.aborted || headBytes.byteLength < 16) return;

      let totalBytes = fileSize || 0;
      const cr = resp.headers.get("Content-Range") || "";
      const crMatch = /\/(\d+)\s*$/.exec(cr);
      if (crMatch) totalBytes = Number(crMatch[1]) || totalBytes;

      let extracted = extractEmbeddedAudioLyrics(headBytes, { totalSize: totalBytes });
      if (!extracted.lyrics && extracted.nextRange && !lyricsAbort.signal.aborted) {
        const { start, end, tailMoov } = extracted.nextRange;
        const span = end - start + 1;
        if (span > 0 && span <= 2 * 1024 * 1024) {
          const r2 = await fetch(targetUrl, {
            credentials: publicAccess ? "omit" : "same-origin",
            headers: {
              ...(authHeaders || {}),
              Range: `bytes=${start}-${end}`
            },
            signal: lyricsAbort.signal
          });
          if (r2.status === 206 && !lyricsAbort.signal.aborted) {
            const b2 = await readBoundedResponseBytes(r2, span);
            extracted = extractEmbeddedAudioLyrics(b2, {
              totalSize: totalBytes,
              isTailMoovSlice: Boolean(tailMoov)
            });
          }
        }
      }

      if (extracted.lyrics && !lyricsAbort.signal.aborted) {
        const parsed = parseLyrics(extracted.lyrics);
        if (parsed.cues.length) {
          if (isDiagnosticsEnabled()) {
            recordMediaExperienceEvent({
              isLocalMode: false,
              action: "lyrics_load",
              entryId,
              name,
              size: extracted.lyrics.length,
              durMs: Math.max(0.5, Math.round((performance.now() - t0) * 10) / 10),
              detail: `embedded (${parsed.encoding}, ${parsed.cues.length} lines)`
            });
          }
          registerOrUpdateSource({
            id: "__embedded__",
            kind: "embedded",
            label: "TAG",
            parsed
          }, { autoSelect: !activeLyricSourceId });
        }
      }
    } catch {}
  }

  if (Array.isArray(initialSidecarTracks) && initialSidecarTracks.length > 0) {
    setSidecarTracks(initialSidecarTracks);
  }
  void probeEmbeddedLyrics();

  audioStatsHud.resetLoadTimer();
  audio.src = src;

  let currentManagedOrder = "";
  function setPlaylistUI({
    playOrder = "loop",
    count = 0,
    hasMore = false,
    queueOpen = false,
    displayTitle: nextTitle = ""
  } = {}) {
    if (hasManagedPlaylist) {
      audio.loop = false;
      if (currentManagedOrder !== playOrder) {
        currentManagedOrder = playOrder;
        loopBtn.replaceChildren(createPlayOrderIcon(playOrder, 15.5));
        bindLocalizedTip(loopBtn, translate, playOrderLabelKey(playOrder));
      }
      loopBtn.setAttribute("aria-pressed", String(playOrder === "one" || playOrder === "shuffle"));
    }
    if (typeof onToggleQueue === "function") {
      queueToggleBtn.hidden = !(count > 0);
      queueCountSpan.textContent = count > 0 ? (hasMore ? `${count}+` : String(count)) : "";
      queueToggleBtn.setAttribute("aria-pressed", String(Boolean(queueOpen)));
      queueToggleBtn.setAttribute("aria-expanded", String(Boolean(queueOpen)));
    }
    if (nextTitle && !mediaMeta?.title && titleEl.textContent !== nextTitle) {
      titleEl.textContent = nextTitle;
      titleEl.title = nextTitle;
    }
  }

  function replayFromStart() {
    hideResumePill();
    suppressSaveUntil = performance.now() + 250;
    removeMediaProgress(mediaKey);
    try { audio.currentTime = 0; } catch {}
    syncTimeUI();
    syncActiveLyric(true);
    drawWaveform();
    ensureWebAudio();
    if (audioCtx?.state === "suspended") audioCtx.resume().catch(() => {});
    void audio.play().catch(() => {});
  }

  return {
    element: root,
    audio,
    togglePlay,
    replayFromStart,
    setPlaylistUI,
    getCoverSrc: () => coverObjectUrl || audioThumbDataUrl || "",
    refreshLayout() {
      drawWaveform();
      if (lyricsOpen && activeLyricIdx >= 0 && lyricLineNodes[activeLyricIdx]) {
        centerLyricNode(lyricLineNodes[activeLyricIdx], false);
      }
    },
    setSidecarTracks,
    setSidecarContext,
    destroy() {
      persistProgressNow();
      audioStatsHud.destroy();
      coverAbort.abort();
      lyricsAbort.abort();
      if (coverObjectUrl) {
        URL.revokeObjectURL(coverObjectUrl);
        coverObjectUrl = "";
      }
      cancelAnimationFrame(rafId);
      clearTimeout(resumeTimer);
      ro?.disconnect();
      window.removeEventListener("pagehide", persistProgressNow);
      document.removeEventListener("visibilitychange", onVisibilityHide);
      document.removeEventListener("keydown", onKeydown, true);
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      if (audioCtx) {
        audioCtx.close().catch(() => {});
        audioCtx = null;
      }
    }
  };
}
