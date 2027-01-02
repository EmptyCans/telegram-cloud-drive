const DIAG_STORAGE_KEY = "tcd-diag-enabled";
const DIAG_ANON_KEY = "tcd-diag-anonymize";
const DIAG_COOKIE_NAME = "tcd_diag";
const DIAG_CHANNEL_NAME = "tcd-diagnostics";
const IDB_NAME = "tcd-diag-v1";
const IDB_STORE = "events";
const SERIES_CAP = 240;
const EVENTS_CAP = 500;

function readInitialEnabled() {
  try {
    if (localStorage.getItem(DIAG_STORAGE_KEY) === "1") return true;
  } catch {}
  try {
    if (typeof document !== "undefined" && document.cookie) {
      for (const part of document.cookie.split(";")) {
        const eq = part.indexOf("=");
        if (eq > 0 && part.slice(0, eq).trim() === DIAG_COOKIE_NAME && part.slice(eq + 1).trim() === "1") {
          return true;
        }
      }
    }
  } catch {}
  return false;
}

function readInitialAnonymize() {
  try {
    const raw = localStorage.getItem(DIAG_ANON_KEY);
    if (raw === "0") return false;
  } catch {}
  return true;
}

function writeDiagCookie(enabled) {
  if (typeof document === "undefined") return;
  try {
    const secure = typeof location !== "undefined" && location.protocol === "https:" ? "; Secure" : "";
    if (enabled) {
      document.cookie = `${DIAG_COOKIE_NAME}=1; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
    } else {
      document.cookie = `${DIAG_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
    }
  } catch {}
}

export function scrubSensitiveString(input) {
  if (typeof input !== "string" || !input) return "";
  return input
    .replace(/\/bot\d+:[A-Za-z0-9_-]+/g, "/bot[REDACTED]")
    .replace(/([?&](?:sig|st|token|admin_token|password)=)[^&#\s]+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1[REDACTED]")
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+)@/g, "$1[REDACTED]@");
}

function fnv1aHex(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0").slice(0, 6);
}

export function anonymizeDiagFileName(name, salt = "tcd") {
  const trimmed = String(name || "").trim();
  if (!trimmed) return "";
  const dot = trimmed.lastIndexOf(".");
  const ext = dot > 0 && dot < trimmed.length - 1 && trimmed.length - dot <= 10
    ? trimmed.slice(dot).toLowerCase()
    : "";
  return `[file_${fnv1aHex(`${salt}:${trimmed}`)}${ext}]`;
}

export function parseServerTimingHeader(rawHeader) {
  if (typeof rawHeader !== "string" || !rawHeader.trim()) return [];
  const phases = [];
  for (const metric of rawHeader.split(",")) {
    const parts = metric.split(";").map((s) => s.trim()).filter(Boolean);
    if (!parts.length) continue;
    const name = parts[0];
    let durMs = 0;
    let meta = "";
    for (let i = 1; i < parts.length; i += 1) {
      const p = parts[i];
      const eq = p.indexOf("=");
      if (eq <= 0) continue;
      const k = p.slice(0, eq).trim().toLowerCase();
      const v = p.slice(eq + 1).trim().replace(/^"|"$/g, "");
      if (k === "dur") {
        const n = Number.parseFloat(v);
        if (Number.isFinite(n) && n >= 0) durMs = Math.round(n * 10) / 10;
      } else if (k === "desc") {
        meta = v;
      }
    }
    phases.push({ name, dur_ms: durMs, ...(meta ? { meta } : {}) });
  }
  return phases;
}

const diagState = {
  enabled: readInitialEnabled(),
  anonymize: readInitialAnonymize(),
  isLocalClient: false,
  isDesktopApp: false,
  sseConnected: false,
  sseSource: null,
  sseReconnectTimer: 0,
  perfObserver: null,
  browserSamplerTimer: 0,
  winUpBytes: 0,
  winDownBytes: 0,
  winRtts: [],
  totalUpBytes: 0,
  totalDownBytes: 0,
  eventSeq: 0,
  environment: {},
  gauges: {
    goroutines: 0,
    heap_alloc_mib: 0,
    heap_sys_mib: 0,
    l1_cache_items: 0,
    l1_cache_mib: 0,
    inline_buf_mib: 0,
    upload_mem_mib: 0,
    inflight_dl: 0,
    inflight_bg_dl: 0,
    inflight_ul: 0,
    active_streams: 0,
    active_uploads: 0,
    active_thumbs: 0,
    active_sprites: 0,
    backfill_queue: 0
  },
  counters: {
    total_up_bytes: 0,
    total_down_bytes: 0,
    local_hits: 0,
    l1_hits: 0,
    l2_hits: 0,
    thumb_cache_hits: 0,
    remote_fetches: 0,
    canceled_prefetches: 0,
    flood_waits: 0,
    flood_wait_seconds: 0,
    rpc_retries: 0,
    dc_disconnects: 0,
    dropped_disk_events: 0
  },
  diskFiles: 0,
  diskBytes: 0,
  series: [],
  streams: [],
  dcPools: [],
  transfers: [],
  events: [],
  mediaPlayers: new Map(),
  activeBitmaps: new Map(),
  browserMem: {
    jsHeapMiB: 0,
    coverCacheItems: 0,
    coverCacheBytes: 0,
    coverPending: 0,
    coverObjectUrls: 0
  },
  seenResourceEnds: new Set()
};

const stateListeners = new Set();
const streamListeners = new Set();
let broadcastCh = null;

function ensureBroadcastChannel() {
  if (broadcastCh || typeof BroadcastChannel === "undefined") return broadcastCh;
  try {
    broadcastCh = new BroadcastChannel(DIAG_CHANNEL_NAME);
    broadcastCh.addEventListener("message", (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "diag-state" && typeof msg.enabled === "boolean") {
        if (diagState.enabled !== msg.enabled) {
          applyEnabledInternal(msg.enabled, { broadcast: false });
        }
      } else if (msg.type === "diag-streams" && Array.isArray(msg.streams)) {
        for (const fn of streamListeners) {
          try { fn(msg.streams); } catch {}
        }
      } else if (msg.type === "diag-media-player" && msg.player?.id) {
        if (msg.player.closed) {
          diagState.mediaPlayers.delete(msg.player.id);
        } else {
          diagState.mediaPlayers.set(msg.player.id, { ...msg.player, updatedAt: Date.now() });
        }
        notifyListeners("media");
      } else if (msg.type === "diag-browser-event" && msg.event && !diagState.isLocalClient) {
        pushLocalEvent(msg.event);
        notifyListeners("event");
      } else if (msg.type === "diag-bitmap" && msg.id) {
        if (msg.closed) {
          diagState.activeBitmaps.delete(msg.id);
        } else if (msg.info) {
          diagState.activeBitmaps.set(msg.id, { ...msg.info, updatedAt: Date.now() });
        }
        notifyListeners("media");
      } else if (msg.type === "diag-toggle-drawer") {
        toggleDiagnosticsDrawer();
      }
    });
  } catch {}
  return broadcastCh;
}

function postBroadcast(payload) {
  try {
    ensureBroadcastChannel()?.postMessage(payload);
  } catch {}
}

function notifyListeners(reason = "tick") {
  for (const fn of stateListeners) {
    try { fn(diagState, reason); } catch {}
  }
}

export function subscribeDiagnostics(listener) {
  ensureBroadcastChannel();
  stateListeners.add(listener);
  return () => stateListeners.delete(listener);
}

export function subscribeStreamTelemetry(listener) {
  ensureBroadcastChannel();
  streamListeners.add(listener);
  if (diagState.streams.length > 0) {
    try { listener(diagState.streams); } catch {}
  }
  return () => streamListeners.delete(listener);
}

export function getDiagnosticsState() {
  return diagState;
}

export function isDiagnosticsEnabled() {
  return diagState.enabled;
}

export function isDiagnosticsAnonymized() {
  return diagState.anonymize;
}

export function setDiagnosticsAnonymized(value) {
  diagState.anonymize = Boolean(value);
  try {
    localStorage.setItem(DIAG_ANON_KEY, diagState.anonymize ? "1" : "0");
  } catch {}
  notifyListeners("prefs");
}

// IndexedDB rolling event persistence for pure Cloud Web mode (zero Cloud D1/KV writes)
let idbPromise = null;
function openDiagIdb() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (idbPromise) return idbPromise;
  idbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: "seq", autoIncrement: true });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return idbPromise;
}

async function persistBrowserEventIdb(ev) {
  if (diagState.isLocalClient) return;
  const db = await openDiagIdb();
  if (!db) return;
  try {
    const tx = db.transaction(IDB_STORE, "readwrite");
    const store = tx.objectStore(IDB_STORE);
    const copy = { ...ev };
    delete copy.seq;
    store.add(copy);
    const countReq = store.count();
    countReq.onsuccess = () => {
      const extra = countReq.result - EVENTS_CAP;
      if (extra > 0) {
        let removed = 0;
        const curReq = store.openCursor();
        curReq.onsuccess = () => {
          const cursor = curReq.result;
          if (cursor && removed < extra) {
            cursor.delete();
            removed += 1;
            cursor.continue();
          }
        };
      }
    };
  } catch {}
}

async function loadPersistedBrowserEventsIdb() {
  if (diagState.isLocalClient) return [];
  const db = await openDiagIdb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result.slice(-EVENTS_CAP) : []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

async function clearPersistedBrowserEventsIdb() {
  const db = await openDiagIdb();
  if (!db) return;
  try {
    const tx = db.transaction(IDB_STORE, "readwrite");
    tx.objectStore(IDB_STORE).clear();
  } catch {}
}

function pushLocalEvent(ev, { persist = true } = {}) {
  const item = {
    seq: (diagState.eventSeq += 1),
    ts: ev.ts || Date.now(),
    kind: ev.kind || "api",
    level: ev.level || "info",
    origin: ev.origin || "",
    entry_id: ev.entry_id || "",
    name: ev.name || "",
    method: ev.method || "",
    status: ev.status || 0,
    size: ev.size || 0,
    offset: ev.offset || 0,
    dur_ms: Number.isFinite(ev.dur_ms) ? Math.round(ev.dur_ms * 10) / 10 : 0,
    ttfb_ms: Number.isFinite(ev.ttfb_ms) ? Math.round(ev.ttfb_ms * 10) / 10 : 0,
    dc_id: ev.dc_id || 0,
    source: ev.source || "cloud",
    detail: scrubSensitiveString(ev.detail || ""),
    phases: Array.isArray(ev.phases) ? ev.phases : []
  };
  diagState.events.push(item);
  if (diagState.events.length > EVENTS_CAP) {
    diagState.events.splice(0, diagState.events.length - EVENTS_CAP);
  }
  if (persist && !diagState.isLocalClient) {
    void persistBrowserEventIdb(item);
  }
}

export function recordBrowserUploadBytes(deltaBytes) {
  if (!diagState.enabled || !(deltaBytes > 0)) return;
  diagState.winUpBytes += deltaBytes;
  diagState.totalUpBytes += deltaBytes;
}

export function recordBrowserTransferEvent({
  kind = "upload",
  level = "info",
  name = "",
  size = 0,
  status = 200,
  durMs = 0,
  serverTimingHeader = "",
  detail = ""
} = {}) {
  if (!diagState.enabled || diagState.isLocalClient) return;
  const phases = parseServerTimingHeader(serverTimingHeader);
  if (durMs > 0) diagState.winRtts.push(durMs);
  pushLocalEvent({
    kind,
    level: status >= 400 ? "error" : (durMs >= 1500 ? "warn" : level),
    name,
    size,
    status,
    dur_ms: durMs,
    source: "cloud",
    detail,
    phases
  });
  notifyListeners("event");
}

export function publishMediaTelemetry(playerStats) {
  if (!diagState.enabled || !playerStats?.id) return;
  const payload = { ...playerStats, updatedAt: Date.now() };
  if (payload.closed) {
    diagState.mediaPlayers.delete(payload.id);
  } else {
    diagState.mediaPlayers.set(payload.id, payload);
  }
  postBroadcast({ type: "diag-media-player", player: payload });
  notifyListeners("media");
}

const pendingClientEvents = [];
let clientEventFlushTimer = 0;

export function flushClientDiagEvents() {
  if (clientEventFlushTimer) {
    clearTimeout(clientEventFlushTimer);
    clientEventFlushTimer = 0;
  }
  if (!pendingClientEvents.length) return;
  const batch = pendingClientEvents.splice(0, 16);
  if (typeof fetch !== "function") return;
  void fetch("/api/local/diag/client-events", {
    method: "POST",
    credentials: "same-origin",
    keepalive: true,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ events: batch })
  }).catch(() => {});
}

function sampleBrowserJsHeapMiB() {
  try {
    if (typeof performance !== "undefined" && performance?.memory?.usedJSHeapSize) {
      const mib = Math.round((performance.memory.usedJSHeapSize / (1024 * 1024)) * 10) / 10;
      diagState.browserMem.jsHeapMiB = mib;
      return mib;
    }
  } catch {}
  return diagState.browserMem.jsHeapMiB || 0;
}

function sumActiveBitmapBytes() {
  let total = 0;
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [id, info] of diagState.activeBitmaps) {
    if (info.updatedAt && info.updatedAt < cutoff) {
      diagState.activeBitmaps.delete(id);
      continue;
    }
    total += Number(info.bytes || 0);
  }
  return total;
}

export function reportCoverDiagnostics({
  cacheItems = 0,
  cacheBytes = 0,
  pending = 0,
  objectUrls = 0
} = {}) {
  diagState.browserMem.coverCacheItems = cacheItems;
  diagState.browserMem.coverCacheBytes = cacheBytes;
  diagState.browserMem.coverPending = pending;
  diagState.browserMem.coverObjectUrls = objectUrls;
}

export function registerActiveImageBitmap(id, info) {
  if (!id || !info) return;
  const payload = { ...info, updatedAt: Date.now() };
  diagState.activeBitmaps.set(id, payload);
  postBroadcast({ type: "diag-bitmap", id, info: payload });
  if (diagState.enabled) notifyListeners("media");
}

export function unregisterActiveImageBitmap(id) {
  if (!id) return;
  diagState.activeBitmaps.delete(id);
  postBroadcast({ type: "diag-bitmap", id, closed: true });
  if (diagState.enabled) notifyListeners("media");
}

export function recordMediaExperienceEvent({
  kind = "player",
  isLocalMode = false,
  action = "playback",
  level = "info",
  entryId = "",
  name = "",
  size = 0,
  offset = 0,
  durMs = 0,
  ttfbMs = 0,
  dcId = 0,
  detail = "",
  phases = [],
  flushNow = false
} = {}) {
  if (!diagState.enabled) return;
  const safeKind = (kind === "image" || kind === "thumb" || kind === "player") ? kind : "player";
  const cleanDetail = scrubSensitiveString(detail || "");
  if (diagState.isLocalClient || isLocalMode) {
    if (pendingClientEvents.length >= 32) {
      pendingClientEvents.shift();
    }
    pendingClientEvents.push({
      ts: Date.now(),
      kind: safeKind,
      level,
      action,
      entry_id: entryId,
      name,
      size,
      offset,
      dur_ms: Number.isFinite(durMs) ? Math.round(durMs * 10) / 10 : 0,
      ttfb_ms: Number.isFinite(ttfbMs) ? Math.round(ttfbMs * 10) / 10 : 0,
      dc_id: dcId || 0,
      detail: cleanDetail,
      phases: Array.isArray(phases) ? phases : []
    });
    if (flushNow || pendingClientEvents.length >= 8) {
      flushClientDiagEvents();
    } else if (!clientEventFlushTimer && typeof window !== "undefined") {
      clientEventFlushTimer = window.setTimeout(flushClientDiagEvents, 250);
    }
    return;
  }

  const ev = {
    ts: Date.now(),
    kind: safeKind,
    level,
    origin: safeKind,
    entry_id: entryId,
    name,
    method: action,
    size,
    offset,
    dur_ms: durMs,
    ttfb_ms: ttfbMs,
    dc_id: dcId || 0,
    source: "browser",
    detail: cleanDetail,
    phases: Array.isArray(phases) ? phases : []
  };
  if (typeof window !== "undefined" && window.parent !== window) {
    postBroadcast({ type: "diag-browser-event", event: ev });
  } else {
    pushLocalEvent(ev);
    notifyListeners("event");
  }
}

function shouldObserveResourceUrl(rawName) {
  if (!rawName) return false;
  try {
    const u = new URL(rawName, location.origin);
    if (u.origin !== location.origin) return false;
    const p = u.pathname;
    if (p.startsWith("/api/local/diag") || p.startsWith("/api/local/transfers") || p === "/api/local/events") {
      return false;
    }
    return (
      p.startsWith("/api/") ||
      p.startsWith("/stream/") ||
      p.startsWith("/s/") ||
      p.startsWith("/i/") ||
      p.startsWith("/dav/")
    );
  } catch {
    return false;
  }
}

function extractEntryNameFromUrl(u) {
  const qName = u.searchParams.get("name");
  if (qName) return qName;
  const streamMatch = u.pathname.match(/^\/stream\/[^/]+\/(.+)$/);
  if (streamMatch) {
    try { return decodeURIComponent(streamMatch[1]); } catch {}
  }
  const dlMatch = u.pathname.match(/^\/api\/entries\/[^/]+\/download\/(.+)$/);
  if (dlMatch) {
    try { return decodeURIComponent(dlMatch[1]); } catch {}
  }
  return u.pathname;
}

function handleResourceTimingEntries(entries) {
  if (!diagState.enabled) return;
  let added = false;
  for (const entry of entries) {
    if (!shouldObserveResourceUrl(entry.name)) continue;
    const dedupeKey = `${entry.name}|${Math.round(entry.startTime * 10)}`;
    if (diagState.seenResourceEnds.has(dedupeKey)) continue;
    if (diagState.seenResourceEnds.size >= 600) {
      diagState.seenResourceEnds.clear();
    }
    diagState.seenResourceEnds.add(dedupeKey);

    const bytes = Number(entry.transferSize || entry.encodedBodySize || 0);
    if (bytes > 0 && !diagState.isLocalClient) {
      diagState.winDownBytes += bytes;
      diagState.totalDownBytes += bytes;
    }
    const ttfbMs = entry.responseStart > entry.requestStart
      ? Math.round((entry.responseStart - entry.requestStart) * 10) / 10
      : 0;
    const durMs = Math.round((entry.duration || 0) * 10) / 10;
    if (ttfbMs > 0 && !diagState.isLocalClient) {
      diagState.winRtts.push(ttfbMs);
    }

    const phases = Array.isArray(entry.serverTiming)
      ? entry.serverTiming
          .filter((st) => st?.name)
          .map((st) => ({
            name: st.name,
            dur_ms: Math.round((Number(st.duration) || 0) * 10) / 10,
            ...(st.description ? { meta: st.description } : {})
          }))
      : [];

    // In Local Client mode, Go collector already records upload/stream/chunk events accurately;
    // only append browser resource events in Cloud Web mode OR when Go didn't emit it (e.g. Worker API with Server-Timing).
    if (!diagState.isLocalClient || (phases.some((p) => p.name === "worker_total") && durMs >= 20)) {
      let u = null;
      try { u = new URL(entry.name, location.origin); } catch {}
      const path = u?.pathname || entry.name;
      const isStream = path.startsWith("/stream/") || path.includes("/download") || path.includes("/preview") || path.startsWith("/i/") || path.startsWith("/s/");
      const isUpload = path.includes("/upload") || path.startsWith("/api/image");
      if (isUpload && !diagState.isLocalClient && phases.length === 0) {
        continue;
      }
      const status = Number(entry.responseStatus || 0);
      const level = status >= 400 ? "error" : (durMs >= 1000 ? "warn" : "info");
      pushLocalEvent({
        kind: isUpload ? "upload" : (isStream ? "stream" : "api"),
        level,
        name: u ? extractEntryNameFromUrl(u) : path,
        status,
        size: bytes,
        dur_ms: durMs,
        ttfb_ms: ttfbMs,
        source: "cloud",
        detail: scrubSensitiveString(u ? `${u.pathname}${u.search ? "?…" : ""}` : path),
        phases
      });
      added = true;
    }
  }
  if (added) notifyListeners("event");
}

function startPerformanceObserver() {
  if (diagState.perfObserver || typeof PerformanceObserver === "undefined") return;
  try {
    const obs = new PerformanceObserver((list) => {
      handleResourceTimingEntries(list.getEntries());
    });
    obs.observe({ type: "resource", buffered: false });
    diagState.perfObserver = obs;
  } catch {}
}

function stopPerformanceObserver() {
  if (!diagState.perfObserver) return;
  try { diagState.perfObserver.disconnect(); } catch {}
  diagState.perfObserver = null;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)));
  return Math.round(sorted[idx] * 10) / 10;
}

function startBrowserFallbackSampler() {
  if (diagState.browserSamplerTimer || diagState.isLocalClient || typeof window === "undefined") return;
  let lastAt = performance.now();
  diagState.browserSamplerTimer = window.setInterval(() => {
    if (!diagState.enabled || diagState.isLocalClient) return;
    const nowPerf = performance.now();
    const elapsedSec = Math.max(0.2, (nowPerf - lastAt) / 1000);
    lastAt = nowPerf;

    const upBps = Math.round(diagState.winUpBytes / elapsedSec);
    const downBps = Math.round(diagState.winDownBytes / elapsedSec);
    diagState.winUpBytes = 0;
    diagState.winDownBytes = 0;

    const rtts = diagState.winRtts.splice(0, diagState.winRtts.length).sort((a, b) => a - b);
    const p50 = rtts.length
      ? percentile(rtts, 0.5)
      : (diagState.series.at(-1)?.rtt_p50_ms || 0);
    const p95 = rtts.length
      ? percentile(rtts, 0.95)
      : (diagState.series.at(-1)?.rtt_p95_ms || 0);

    let heapMiB = 0;
    try {
      if (performance?.memory?.usedJSHeapSize) {
        heapMiB = Math.round((performance.memory.usedJSHeapSize / (1024 * 1024)) * 10) / 10;
      }
    } catch {}

    const activePlayers = [...diagState.mediaPlayers.values()].filter((p) => Date.now() - p.updatedAt < 15000);
    diagState.gauges.heap_alloc_mib = heapMiB;
    diagState.gauges.active_streams = activePlayers.length;
    diagState.counters.total_up_bytes = diagState.totalUpBytes;
    diagState.counters.total_down_bytes = diagState.totalDownBytes;

    const pt = {
      ts: Date.now(),
      up_bps: upBps,
      down_bps: downBps,
      rtt_p50_ms: p50,
      rtt_p95_ms: p95,
      goroutines: 0,
      heap_mib: heapMiB,
      inflight_dl: activePlayers.length,
      inflight_ul: 0,
      active_streams: activePlayers.length,
      l1_hits: 0,
      l2_hits: 0,
      remote_fetches: 0,
      seek_cancels: 0,
      flood_waits: 0
    };
    diagState.series.push(pt);
    if (diagState.series.length > SERIES_CAP) {
      diagState.series.splice(0, diagState.series.length - SERIES_CAP);
    }
    notifyListeners("tick");
  }, 1000);
}

function stopBrowserFallbackSampler() {
  if (!diagState.browserSamplerTimer) return;
  clearInterval(diagState.browserSamplerTimer);
  diagState.browserSamplerTimer = 0;
}

function applyGoSnapshot(payload) {
  const snap = payload?.snapshot;
  if (!snap) return;
  if (payload.environment) diagState.environment = payload.environment;
  if (Array.isArray(payload.transfers)) diagState.transfers = payload.transfers;
  diagState.diskFiles = Number(snap.disk_files || 0);
  diagState.diskBytes = Number(snap.disk_bytes || 0);
  if (snap.gauges) diagState.gauges = { ...diagState.gauges, ...snap.gauges };
  if (snap.counters) diagState.counters = { ...diagState.counters, ...snap.counters };
  if (Array.isArray(snap.series)) diagState.series = snap.series.slice(-SERIES_CAP);
  if (Array.isArray(snap.dc_pools)) diagState.dcPools = snap.dc_pools;
  if (Array.isArray(snap.streams)) {
    diagState.streams = snap.streams;
    postBroadcast({ type: "diag-streams", streams: snap.streams });
    for (const fn of streamListeners) {
      try { fn(snap.streams); } catch {}
    }
  }
  if (Array.isArray(snap.events)) {
    diagState.events = snap.events.slice(-EVENTS_CAP);
    diagState.eventSeq = Number(snap.head_event_seq || diagState.events.at(-1)?.seq || 0);
  }
}

function applyGoTick(payload) {
  const frame = payload?.tick;
  if (!frame) return;
  sampleBrowserJsHeapMiB();
  if (Array.isArray(payload.transfers)) diagState.transfers = payload.transfers;
  diagState.diskFiles = Number(frame.disk_files || 0);
  diagState.diskBytes = Number(frame.disk_bytes || 0);
  if (frame.gauges) diagState.gauges = { ...diagState.gauges, ...frame.gauges };
  if (frame.counters) diagState.counters = { ...diagState.counters, ...frame.counters };
  if (frame.point) {
    diagState.series.push(frame.point);
    if (diagState.series.length > SERIES_CAP) {
      diagState.series.splice(0, diagState.series.length - SERIES_CAP);
    }
  }
  if (Array.isArray(frame.dc_pools)) diagState.dcPools = frame.dc_pools;
  if (Array.isArray(frame.streams)) {
    diagState.streams = frame.streams;
    postBroadcast({ type: "diag-streams", streams: frame.streams });
    for (const fn of streamListeners) {
      try { fn(frame.streams); } catch {}
    }
  }
  if (Array.isArray(frame.new_events) && frame.new_events.length > 0) {
    for (const ev of frame.new_events) {
      diagState.events.push(ev);
    }
    if (diagState.events.length > EVENTS_CAP) {
      diagState.events.splice(0, diagState.events.length - EVENTS_CAP);
    }
    diagState.eventSeq = Number(frame.head_event_seq || diagState.eventSeq);
  }
}

function disconnectLocalSse() {
  if (diagState.sseReconnectTimer) {
    clearTimeout(diagState.sseReconnectTimer);
    diagState.sseReconnectTimer = 0;
  }
  if (diagState.sseSource) {
    try { diagState.sseSource.close(); } catch {}
    diagState.sseSource = null;
  }
  diagState.sseConnected = false;
}

function connectLocalSse() {
  if (typeof EventSource === "undefined" || typeof window === "undefined") return;
  if (!diagState.enabled || !diagState.isLocalClient) return;
  // Embedded preview iframes receive stream updates via BroadcastChannel without opening duplicate SSE streams.
  if (window.parent !== window) return;
  if (diagState.sseSource) return;

  try {
    const es = new EventSource("/api/local/diag/stream", { withCredentials: true });
    diagState.sseSource = es;
    es.addEventListener("init", (event) => {
      diagState.sseConnected = true;
      try {
        applyGoSnapshot(JSON.parse(event.data));
        notifyListeners("init");
      } catch {}
    });
    es.addEventListener("tick", (event) => {
      diagState.sseConnected = true;
      try {
        applyGoTick(JSON.parse(event.data));
        notifyListeners("tick");
      } catch {}
    });
    es.onerror = () => {
      diagState.sseConnected = false;
      try { es.close(); } catch {}
      if (diagState.sseSource === es) diagState.sseSource = null;
      notifyListeners("sse");
      if (diagState.enabled && diagState.isLocalClient && !diagState.sseReconnectTimer) {
        diagState.sseReconnectTimer = window.setTimeout(() => {
          diagState.sseReconnectTimer = 0;
          connectLocalSse();
        }, 2500);
      }
    };
  } catch {}
}

function applyEnabledInternal(enabled, { broadcast = true } = {}) {
  diagState.enabled = Boolean(enabled);
  try {
    localStorage.setItem(DIAG_STORAGE_KEY, diagState.enabled ? "1" : "0");
  } catch {}
  writeDiagCookie(diagState.enabled);

  if (diagState.enabled) {
    startPerformanceObserver();
    if (diagState.isLocalClient) {
      stopBrowserFallbackSampler();
      connectLocalSse();
    } else {
      disconnectLocalSse();
      if (diagState.events.length === 0) {
        void loadPersistedBrowserEventsIdb().then((saved) => {
          if (saved.length > 0 && diagState.events.length === 0) {
            diagState.events = saved;
            notifyListeners("init");
          }
        });
      }
      startBrowserFallbackSampler();
    }
  } else {
    stopPerformanceObserver();
    stopBrowserFallbackSampler();
    disconnectLocalSse();
  }

  if (broadcast) {
    postBroadcast({ type: "diag-state", enabled: diagState.enabled });
  }
  notifyListeners("state");
}

export async function setDiagnosticsEnabled(enabled, { syncServer = true } = {}) {
  const next = Boolean(enabled);
  if (syncServer && diagState.isLocalClient) {
    const resp = await fetch("/api/local/diag/toggle", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: next })
    });
    if (!resp.ok) {
      const payload = await resp.json().catch(() => ({}));
      throw new Error(payload?.error || `HTTP ${resp.status}`);
    }
  }
  applyEnabledInternal(next, { broadcast: true });
  return diagState.enabled;
}

export function configureDiagnosticsRuntime({
  isLocalClient = false,
  isDesktopApp = false,
  serverEnabled = undefined
} = {}) {
  ensureBroadcastChannel();
  const prevLocal = diagState.isLocalClient;
  diagState.isLocalClient = Boolean(isLocalClient);
  diagState.isDesktopApp = Boolean(isDesktopApp);

  if (diagState.isLocalClient && typeof serverEnabled === "boolean") {
    applyEnabledInternal(serverEnabled, { broadcast: true });
    return;
  }
  if (prevLocal !== diagState.isLocalClient || diagState.enabled) {
    applyEnabledInternal(diagState.enabled, { broadcast: false });
  }
}

export async function clearDiagnosticsRecords() {
  if (diagState.isLocalClient) {
    await fetch("/api/local/diag/clear", {
      method: "POST",
      credentials: "same-origin"
    }).catch(() => {});
  }
  diagState.series = [];
  diagState.events = [];
  diagState.totalUpBytes = 0;
  diagState.totalDownBytes = 0;
  diagState.counters = {
    ...diagState.counters,
    total_up_bytes: 0,
    total_down_bytes: 0,
    local_hits: 0,
    l1_hits: 0,
    l2_hits: 0,
    thumb_cache_hits: 0,
    remote_fetches: 0,
    canceled_prefetches: 0,
    flood_waits: 0,
    flood_wait_seconds: 0,
    rpc_retries: 0,
    dc_disconnects: 0
  };
  diagState.diskFiles = 0;
  diagState.diskBytes = 0;
  await clearPersistedBrowserEventsIdb();
  notifyListeners("clear");
}

function buildBrowserContextSnapshot(anonymize, salt) {
  const nav = typeof navigator !== "undefined" ? navigator : {};
  const conn = nav.connection || nav.mozConnection || nav.webkitConnection || null;
  const players = [...diagState.mediaPlayers.values()].map((p) => ({
    ...p,
    name: anonymize && p.name ? anonymizeDiagFileName(p.name, salt) : (p.name || ""),
    src: scrubSensitiveString(p.src || "")
  }));
  const bitmaps = [...diagState.activeBitmaps.values()].map((b) => ({
    width: b.width || 0,
    height: b.height || 0,
    bytes: b.bytes || 0,
    name: anonymize && b.name ? anonymizeDiagFileName(b.name, salt) : (b.name || "")
  }));
  const jsHeapMiB = sampleBrowserJsHeapMiB();
  const bitmapBytes = sumActiveBitmapBytes();
  return {
    url_origin: typeof location !== "undefined" ? location.origin : "",
    pathname: typeof location !== "undefined" ? location.pathname : "",
    language: nav.language || "",
    hardware_concurrency: nav.hardwareConcurrency || null,
    device_memory_gib: nav.deviceMemory || null,
    viewport: typeof window !== "undefined" ? `${window.innerWidth}x${window.innerHeight}` : "",
    device_pixel_ratio: typeof window !== "undefined" ? window.devicePixelRatio : 1,
    network: conn ? {
      effective_type: conn.effectiveType || "",
      downlink_mbps: conn.downlink ?? null,
      rtt_ms: conn.rtt ?? null
    } : null,
    browser_memory: {
      js_heap_mib: jsHeapMiB || null,
      cover_cache_items: diagState.browserMem.coverCacheItems || 0,
      cover_cache_bytes: diagState.browserMem.coverCacheBytes || 0,
      cover_pending: diagState.browserMem.coverPending || 0,
      cover_object_urls: diagState.browserMem.coverObjectUrls || 0,
      active_bitmap_mib: Math.round((bitmapBytes / (1024 * 1024)) * 100) / 100,
      active_image_bitmaps: bitmaps
    },
    active_media_players: players
  };
}

function triggerDownloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function formatStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export async function exportDiagnosticsBundle({ anonymize = diagState.anonymize } = {}) {
  const saltBytes = new Uint8Array(6);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(saltBytes);
  }
  const salt = Array.from(saltBytes, (b) => b.toString(16).padStart(2, "0")).join("") || "tcd";
  const browserCtx = buildBrowserContextSnapshot(anonymize, salt);

  if (diagState.isLocalClient) {
    const resp = await fetch(`/api/local/diag/export?anonymize=${anonymize ? "1" : "0"}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(browserCtx)
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const blob = await resp.blob();
    const disp = resp.headers.get("Content-Disposition") || "";
    const fnMatch = disp.match(/filename="([^"]+)"/);
    triggerDownloadBlob(blob, fnMatch?.[1] || `tcd-diagnostics-local-${formatStamp()}.json`);
    return;
  }

  const persisted = await loadPersistedBrowserEventsIdb();
  const sanitizeEv = (ev) => ({
    ...ev,
    name: anonymize && ev.name ? anonymizeDiagFileName(ev.name, salt) : ev.name,
    detail: scrubSensitiveString(ev.detail || "")
  });
  const bundle = {
    schema: "tcd-diagnostics-v1",
    exported_at: new Date().toISOString(),
    mode: "cloud_web",
    anonymized: Boolean(anonymize),
    environment: browserCtx,
    gauges: diagState.gauges,
    counters: diagState.counters,
    time_series: diagState.series,
    memory_events: diagState.events.map(sanitizeEv),
    persisted_idb_events: persisted.map(sanitizeEv)
  };
  const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json;charset=utf-8" });
  triggerDownloadBlob(blob, `tcd-diagnostics-cloud-${formatStamp()}.json`);
}

// --- Diagnostics Console Drawer UI ("The Mineral Ledger") ---

const DIAG_HEIGHT_KEY = "tcd-diag-drawer-height";
let consoleController = null;

function formatDiagBytes(bytes) {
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

function formatDiagRate(bps) {
  const n = Number(bps);
  if (!Number.isFinite(n) || n <= 0) return "0 B/s";
  return `${formatDiagBytes(n)}/s`;
}

function formatDiagClock(ts) {
  if (!ts) return "--:--:--";
  const d = new Date(ts);
  const pad = (v, l = 2) => String(v).padStart(l, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function makeDiagSvg(paths, size = 14, strokeWidth = 1.85) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", String(strokeWidth));
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

function prepareHiDpiCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(120, Math.floor(rect.width));
  const h = Math.max(48, Math.floor(rect.height));
  const dpr = Math.min(2.5, window.devicePixelRatio || 1);
  const targetW = Math.round(w * dpr);
  const targetH = Math.round(h * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

function drawGridLines(ctx, w, h, padTop = 10, padBottom = 16) {
  const plotH = Math.max(20, h - padTop - padBottom);
  ctx.strokeStyle = "#f0f0f2";
  ctx.lineWidth = 1;
  for (const frac of [0, 0.5, 1]) {
    const y = Math.round(padTop + plotH * frac) + 0.5;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }
  return { padTop, plotH };
}

function drawSeriesLine(ctx, points, getVal, maxVal, w, padTop, plotH, color, { fill = "", dashed = false } = {}) {
  if (!points.length || maxVal <= 0) return;
  const stepX = w / Math.max(1, SERIES_CAP - 1);
  const startOffset = SERIES_CAP - points.length;
  ctx.save();
  if (dashed) ctx.setLineDash([4, 3]);
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.6;
  ctx.lineJoin = "round";
  ctx.beginPath();
  let firstX = 0;
  let lastX = 0;
  for (let i = 0; i < points.length; i += 1) {
    const x = (startOffset + i) * stepX;
    const v = Math.max(0, Number(getVal(points[i])) || 0);
    const y = padTop + plotH - Math.min(1, v / maxVal) * plotH;
    if (i === 0) {
      firstX = x;
      ctx.moveTo(x, y);
    } else {
      ctx.lineTo(x, y);
    }
    lastX = x;
  }
  ctx.stroke();
  if (fill && points.length >= 2) {
    ctx.setLineDash([]);
    ctx.lineTo(lastX, padTop + plotH);
    ctx.lineTo(firstX, padTop + plotH);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
  }
  ctx.restore();
}

function drawChunkStripCanvas(canvas, buckets, cursorOffset, totalSize) {
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(160, Math.floor(rect.width || 480));
  const h = Math.max(14, Math.floor(rect.height || 18));
  const dpr = Math.min(2.5, window.devicePixelRatio || 1);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const bins = Array.isArray(buckets) && buckets.length > 0 ? buckets : new Array(96).fill(0);
  const count = bins.length;
  const cellW = w / count;
  const gap = cellW >= 4 ? 1 : 0.5;

  for (let i = 0; i < count; i += 1) {
    const state = Number(bins[i]) || 0;
    if (state === 3) ctx.fillStyle = "#1e3a8a"; // in-flight
    else if (state === 2) ctx.fillStyle = "#244cc8"; // L1 hot memory
    else if (state === 1) ctx.fillStyle = "#94a3b8"; // L2 persistent disk
    else ctx.fillStyle = "#f4f4f5"; // uncached
    const x = i * cellW;
    ctx.fillRect(x, 2, Math.max(1, cellW - gap), h - 4);
  }

  if (totalSize > 0 && cursorOffset >= 0) {
    const ratio = Math.max(0, Math.min(1, cursorOffset / totalSize));
    const cx = Math.min(w - 1.5, Math.max(1.5, ratio * w));
    ctx.fillStyle = "#09090b";
    ctx.fillRect(cx - 1, 0, 2, h);
  }
}

export function openDiagnosticsDrawer() {
  consoleController?.setOpen(true);
}

export function closeDiagnosticsDrawer() {
  consoleController?.setOpen(false);
}

export function toggleDiagnosticsDrawer() {
  if (!diagState.enabled) return;
  consoleController?.setOpen(!consoleController.isOpen());
}

export function mountDiagnosticsConsole({
  translate = (s) => s,
  localizeValue = (el, fn, prop = "textContent") => {
    if (prop.startsWith("@")) el.setAttribute(prop.slice(1), fn());
    else el[prop] = fn();
  },
  onNotify = null
} = {}) {
  if (typeof document === "undefined" || window.parent !== window) return null;
  if (consoleController) return consoleController;

  let isOpen = false;
  let activeTab = "overview"; // "overview" | "streams" | "waterfall"
  let waterfallFilter = "all"; // "all" | "slow" | "errors"
  let rafPending = false;

  // 1. Header DIAG Pill Trigger
  const pill = document.createElement("button");
  pill.type = "button";
  pill.id = "diag-header-pill";
  pill.className = "diag-header-pill";
  pill.hidden = !diagState.enabled;
  pill.setAttribute("aria-expanded", "false");
  localizeValue(pill, () => translate("诊断控制台（Ctrl+Shift+D）"), "@aria-label");
  localizeValue(pill, () => translate("诊断控制台（Ctrl+Shift+D）"), "title");

  const pillDot = document.createElement("span");
  pillDot.className = "diag-pill-dot";
  pillDot.setAttribute("aria-hidden", "true");
  const pillCode = document.createElement("span");
  pillCode.className = "diag-pill-code";
  pillCode.textContent = "DIAG";
  const pillMetric = document.createElement("span");
  pillMetric.className = "diag-pill-metric";
  pillMetric.textContent = "0 B/s";
  pill.append(pillDot, pillCode, pillMetric);

  const headerActions = document.querySelector(".site-header .header-actions");
  if (headerActions) {
    headerActions.prepend(pill);
  }

  // 2. Bottom-Docked Diagnostics Console Drawer
  // Uses HTML Popover API (popover="manual") so it enters the browser's native #top-layer
  // and always renders & remains interactive ABOVE modal <dialog> (showModal) overlays.
  const drawer = document.createElement("aside");
  drawer.id = "diag-console-drawer";
  drawer.className = "diag-console-drawer";
  drawer.setAttribute("popover", "manual");
  drawer.hidden = true;
  drawer.setAttribute("role", "region");
  localizeValue(drawer, () => translate("开发者诊断控制台"), "@aria-label");
  const supportsPopover = typeof drawer.showPopover === "function";

  let savedH = 360;
  try {
    const rawH = Number.parseInt(localStorage.getItem(DIAG_HEIGHT_KEY) || "", 10);
    if (Number.isFinite(rawH) && rawH >= 240 && rawH <= 900) savedH = rawH;
  } catch {}
  drawer.style.setProperty("--diag-drawer-h", `${savedH}px`);

  const resizeHandle = document.createElement("div");
  resizeHandle.className = "diag-resize-handle";
  resizeHandle.setAttribute("aria-hidden", "true");

  // Header bar
  const head = document.createElement("div");
  head.className = "diag-drawer-head";

  const headLeft = document.createElement("div");
  headLeft.className = "diag-head-left";
  const liveDot = document.createElement("span");
  liveDot.className = "diag-live-dot";
  liveDot.setAttribute("aria-hidden", "true");
  const titleEl = document.createElement("strong");
  titleEl.className = "diag-drawer-title";
  localizeValue(titleEl, () => translate("诊断控制台"));
  const modeBadge = document.createElement("span");
  modeBadge.className = "diag-mode-badge";

  const tabBar = document.createElement("div");
  tabBar.className = "diag-tabs";
  tabBar.setAttribute("role", "tablist");
  const tabDefs = [
    ["overview", "实时总览"],
    ["streams", "分片矩阵与传输"],
    ["waterfall", "链路瀑布流"]
  ];
  const tabBtns = new Map();
  for (const [id, labelKey] of tabDefs) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "diag-tab-btn";
    b.setAttribute("role", "tab");
    b.setAttribute("aria-selected", String(id === activeTab));
    localizeValue(b, () => translate(labelKey));
    b.addEventListener("click", () => {
      activeTab = id;
      for (const [tid, btn] of tabBtns) {
        btn.setAttribute("aria-selected", String(tid === activeTab));
      }
      paneOverview.hidden = activeTab !== "overview";
      paneStreams.hidden = activeTab !== "streams";
      paneWaterfall.hidden = activeTab !== "waterfall";
      scheduleRender();
    });
    tabBtns.set(id, b);
    tabBar.append(b);
  }
  headLeft.append(liveDot, titleEl, modeBadge, tabBar);

  const headRight = document.createElement("div");
  headRight.className = "diag-head-right";
  const storageMeta = document.createElement("span");
  storageMeta.className = "diag-storage-meta";

  const anonLabel = document.createElement("label");
  anonLabel.className = "diag-anon-check";
  const anonInput = document.createElement("input");
  anonInput.type = "checkbox";
  anonInput.checked = diagState.anonymize;
  anonInput.addEventListener("change", () => {
    setDiagnosticsAnonymized(anonInput.checked);
  });
  const anonText = document.createElement("span");
  localizeValue(anonText, () => translate("匿名化文件名"));
  anonLabel.append(anonInput, anonText);

  const clearBtn = document.createElement("button");
  clearBtn.type = "button";
  clearBtn.className = "diag-btn";
  localizeValue(clearBtn, () => translate("清空"));
  clearBtn.addEventListener("click", async () => {
    clearBtn.disabled = true;
    try {
      await clearDiagnosticsRecords();
      onNotify?.(translate("已清空诊断记录与本地滚动日志。"));
    } finally {
      clearBtn.disabled = false;
    }
  });

  const exportBtn = document.createElement("button");
  exportBtn.type = "button";
  exportBtn.className = "primary diag-btn diag-export-btn";
  const exportIcon = makeDiagSvg(["M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "m7 10 5 5 5-5", "M12 15V3"], 13.5, 2);
  const exportLabel = document.createElement("span");
  localizeValue(exportLabel, () => translate("导出诊断包"));
  exportBtn.append(exportIcon, exportLabel);
  exportBtn.addEventListener("click", async () => {
    exportBtn.disabled = true;
    try {
      await exportDiagnosticsBundle({ anonymize: anonInput.checked });
      onNotify?.(translate("已导出脱敏诊断包 JSON。"));
    } catch (err) {
      onNotify?.(err?.message || translate("导出诊断包失败"), true);
    } finally {
      exportBtn.disabled = false;
    }
  });

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "diag-close-btn";
  closeBtn.append(makeDiagSvg(["M18 6 6 18", "m6 6 12 12"], 14, 2));
  localizeValue(closeBtn, () => translate("收起控制台"), "@aria-label");
  localizeValue(closeBtn, () => translate("收起控制台"), "title");
  closeBtn.addEventListener("click", () => setOpen(false));

  headRight.append(storageMeta, anonLabel, clearBtn, exportBtn, closeBtn);
  head.append(headLeft, headRight);

  // Body container
  const body = document.createElement("div");
  body.className = "diag-drawer-body";

  // Pane 1: Live Overview (Summary Strip + 2x2 Canvas Grid)
  const paneOverview = document.createElement("div");
  paneOverview.className = "diag-pane diag-overview-pane";

  const summaryStrip = document.createElement("div");
  summaryStrip.className = "diag-summary-strip";
  const mkSummaryCell = (labelKey) => {
    const cell = document.createElement("div");
    cell.className = "diag-summary-cell";
    const lbl = document.createElement("span");
    lbl.className = "diag-summary-label";
    localizeValue(lbl, () => translate(labelKey));
    const val = document.createElement("strong");
    val.className = "diag-summary-val";
    val.textContent = "—";
    const sub = document.createElement("span");
    sub.className = "diag-summary-sub";
    sub.textContent = "";
    cell.append(lbl, val, sub);
    summaryStrip.append(cell);
    return { cell, lbl, val, sub };
  };
  const sumThroughput = mkSummaryCell("实时吞吐（下行 / 上行）");
  const sumLatency = mkSummaryCell("延迟分布（P50 / P95）");
  const sumRuntime = mkSummaryCell("并发与内存");
  const sumCache = mkSummaryCell("分片缓存与限流");

  const chartsGrid = document.createElement("div");
  chartsGrid.className = "diag-charts-grid";
  const mkChartBox = (titleKey) => {
    const box = document.createElement("div");
    box.className = "diag-chart-box";
    const top = document.createElement("div");
    top.className = "diag-chart-head";
    const ttl = document.createElement("span");
    ttl.className = "diag-chart-title";
    localizeValue(ttl, () => translate(titleKey));
    const meta = document.createElement("span");
    meta.className = "diag-chart-legend";
    top.append(ttl, meta);
    const canvas = document.createElement("canvas");
    canvas.className = "diag-chart-canvas";
    box.append(top, canvas);
    chartsGrid.append(box);
    return { box, ttl, meta, canvas };
  };
  const chartThroughput = mkChartBox("吞吐曲线（近 2 分钟）");
  const chartRtt = mkChartBox("分片 / 接口 RTT 与限流标记");
  const chartConcurrency = mkChartBox("协程、内存与在途并发");
  const chartCache = mkChartBox("分片命中层级与预读取消");

  paneOverview.append(summaryStrip, chartsGrid);

  // Pane 2: Chunk Matrix & Active Transfers
  const paneStreams = document.createElement("div");
  paneStreams.className = "diag-pane diag-streams-pane";
  paneStreams.hidden = true;

  const streamsLegend = document.createElement("div");
  streamsLegend.className = "diag-streams-legend";
  const legendItems = [
    ["is-l1", "L1 内存热块"],
    ["is-l2", "L2 磁盘缓存"],
    ["is-inflight", "MTProto 拉取中"],
    ["is-empty", "未缓存"],
    ["is-cursor", "播放读取游标"]
  ];
  for (const [cls, key] of legendItems) {
    const item = document.createElement("span");
    item.className = "diag-legend-item";
    const sw = document.createElement("i");
    sw.className = `diag-legend-swatch ${cls}`;
    const tx = document.createElement("span");
    localizeValue(tx, () => translate(key));
    item.append(sw, tx);
    streamsLegend.append(item);
  }
  const streamsList = document.createElement("div");
  streamsList.className = "diag-streams-list";
  paneStreams.append(streamsLegend, streamsList);

  // Pane 3: Phase Waterfall & Environment
  const paneWaterfall = document.createElement("div");
  paneWaterfall.className = "diag-pane diag-waterfall-pane";
  paneWaterfall.hidden = true;

  const wfToolbar = document.createElement("div");
  wfToolbar.className = "diag-wf-toolbar";
  const wfFilters = document.createElement("div");
  wfFilters.className = "diag-tabs is-compact";
  const filterDefs = [
    ["all", "全部事件"],
    ["media", "媒体与图片"],
    ["slow", "慢请求 ≥1s"],
    ["errors", "异常与限流"]
  ];
  const wfFilterBtns = new Map();
  for (const [fid, fKey] of filterDefs) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "diag-tab-btn";
    b.setAttribute("aria-selected", String(fid === waterfallFilter));
    localizeValue(b, () => translate(fKey));
    b.addEventListener("click", () => {
      waterfallFilter = fid;
      for (const [k, btn] of wfFilterBtns) {
        btn.setAttribute("aria-selected", String(k === waterfallFilter));
      }
      renderWaterfallPane();
    });
    wfFilterBtns.set(fid, b);
    wfFilters.append(b);
  }
  const envSummary = document.createElement("div");
  envSummary.className = "diag-env-summary";
  wfToolbar.append(wfFilters, envSummary);

  const wfTableWrap = document.createElement("div");
  wfTableWrap.className = "diag-wf-table-wrap";
  const wfTable = document.createElement("table");
  wfTable.className = "diag-wf-table";
  const wfThead = document.createElement("thead");
  const wfHeadRow = document.createElement("tr");
  for (const colKey of ["时间", "类型", "目标 / 接口", "通道", "耗时", "阶段分解（Server-Timing）"]) {
    const th = document.createElement("th");
    localizeValue(th, () => translate(colKey));
    wfHeadRow.append(th);
  }
  wfThead.append(wfHeadRow);
  const wfTbody = document.createElement("tbody");
  wfTable.append(wfThead, wfTbody);
  wfTableWrap.append(wfTable);
  paneWaterfall.append(wfToolbar, wfTableWrap);

  body.append(paneOverview, paneStreams, paneWaterfall);
  drawer.append(resizeHandle, head, body);
  // Isolate pointer/click/arrow-key bubbling from ancestor modal <dialog> backdrop & navigation listeners.
  for (const evtName of ["pointerdown", "mousedown", "click", "dblclick"]) {
    drawer.addEventListener(evtName, (ev) => ev.stopPropagation());
  }
  drawer.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
      ev.stopPropagation();
    }
  });
  document.body.append(drawer);

  // Resize drag handler (works both on the 15px top border hit-zone and empty header bar space,
  // disabling iframe pointer capture during drag so modal preview iframes never swallow pointermove).
  function startDrawerResize(event, captureTarget) {
    if (event.button !== 0) return;
    event.preventDefault();
    const pointerId = event.pointerId;
    const startY = event.clientY;
    const parsedVar = Number.parseFloat(drawer.style.getPropertyValue("--diag-drawer-h"));
    const startH = Number.isFinite(parsedVar) && parsedVar > 0
      ? parsedVar
      : Math.max(240, Math.round(drawer.getBoundingClientRect().height - 8));
    let curH = startH;
    let finished = false;

    document.body.classList.add("is-resizing-diag");
    try { captureTarget.setPointerCapture?.(pointerId); } catch {}

    const onMove = (ev) => {
      if (finished) return;
      const maxH = Math.floor(window.innerHeight * 0.8);
      curH = Math.max(220, Math.min(maxH, Math.round(startH + (startY - ev.clientY))));
      drawer.style.setProperty("--diag-drawer-h", `${curH}px`);
      scheduleRender();
    };
    const onFinish = () => {
      if (finished) return;
      finished = true;
      document.body.classList.remove("is-resizing-diag");
      try {
        if (captureTarget.hasPointerCapture?.(pointerId)) {
          captureTarget.releasePointerCapture(pointerId);
        }
      } catch {}
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onFinish);
      window.removeEventListener("pointercancel", onFinish);
      captureTarget.removeEventListener("lostpointercapture", onFinish);
      try { localStorage.setItem(DIAG_HEIGHT_KEY, String(curH)); } catch {}
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onFinish);
    window.addEventListener("pointercancel", onFinish);
    captureTarget.addEventListener("lostpointercapture", onFinish);
  }

  resizeHandle.addEventListener("pointerdown", (event) => startDrawerResize(event, resizeHandle));
  head.addEventListener("pointerdown", (event) => {
    if (event.target.closest("button, input, label, a, select, .diag-tabs")) return;
    startDrawerResize(event, head);
  });

  function renderPill() {
    pill.hidden = !diagState.enabled;
    if (!diagState.enabled) return;
    const latest = diagState.series.at(-1);
    const downBps = latest?.down_bps || 0;
    const upBps = latest?.up_bps || 0;
    const activeRate = downBps >= upBps ? downBps : upBps;
    const prefix = downBps >= upBps ? "↓" : "↑";
    const p50 = latest?.rtt_p50_ms || 0;
    pillMetric.textContent = activeRate > 0
      ? `${prefix} ${formatDiagRate(activeRate)}`
      : (p50 > 0 ? `${Math.round(p50)} ms` : (diagState.isLocalClient ? (diagState.sseConnected ? "LIVE" : "…") : "WEB"));
    const hasAlert = (diagState.counters.flood_waits > 0) ||
      diagState.events.slice(-8).some((e) => e.level === "error" || e.kind === "flood_wait");
    pillDot.classList.toggle("is-alert", hasAlert);
    liveDot.classList.toggle("is-alert", hasAlert);
  }

  function renderHeaderMeta() {
    modeBadge.textContent = diagState.isLocalClient
      ? (diagState.sseConnected ? "MTProto · SSE" : "MTProto · 离线")
      : "Cloud Web";
    anonInput.checked = diagState.anonymize;
    if (diagState.isLocalClient) {
      storageMeta.textContent = `${translate("滚动日志")} ${formatDiagBytes(diagState.diskBytes)} (${diagState.diskFiles}/5)`;
    } else {
      storageMeta.textContent = `${translate("本地缓冲")} ${diagState.events.length}/${EVENTS_CAP}`;
    }
  }

  function renderOverviewPane() {
    const latest = diagState.series.at(-1);
    const downBps = latest?.down_bps || 0;
    const upBps = latest?.up_bps || 0;
    sumThroughput.val.textContent = `↓ ${formatDiagRate(downBps)} · ↑ ${formatDiagRate(upBps)}`;
    sumThroughput.sub.textContent = `${translate("累计")} ↓ ${formatDiagBytes(diagState.counters.total_down_bytes)} · ↑ ${formatDiagBytes(diagState.counters.total_up_bytes)}`;

    const p50 = latest?.rtt_p50_ms ?? 0;
    const p95 = latest?.rtt_p95_ms ?? 0;
    sumLatency.val.textContent = `${p50.toFixed(1)} ms / ${p95.toFixed(1)} ms`;
    sumLatency.sub.textContent = diagState.isLocalClient
      ? `RPC ${translate("重试")} ${diagState.counters.rpc_retries} · DC ${translate("重连")} ${diagState.counters.dc_disconnects}`
      : `${translate("近期请求样本")} ${diagState.events.length}`;

    const jsHeapMiB = sampleBrowserJsHeapMiB();
    const bitmapMiB = sumActiveBitmapBytes() / (1024 * 1024);
    const coverMiB = (diagState.browserMem.coverCacheBytes || 0) / (1024 * 1024);

    if (diagState.isLocalClient) {
      const g = diagState.gauges;
      const bgDl = g.inflight_bg_dl || 0;
      const fgDl = Math.max(0, (g.inflight_dl || 0) - bgDl);
      const dlText = bgDl > 0 ? `${fgDl}+${bgDl}bg` : `${g.inflight_dl || 0}`;
      const bufMiB = (g.l1_cache_mib || 0) + (g.inline_buf_mib || 0) + (g.upload_mem_mib || 0);
      const webParts = [];
      if (jsHeapMiB > 0) webParts.push(`Web ${jsHeapMiB.toFixed(0)}M`);
      if (bitmapMiB > 0.1) webParts.push(`${translate("位图")} ${bitmapMiB.toFixed(1)}M`);
      else if (coverMiB > 0.1) webParts.push(`${translate("封面")} ${coverMiB.toFixed(1)}M`);
      const webText = webParts.length > 0 ? ` · ${webParts.join(" ")}` : "";

      sumRuntime.val.textContent = `${g.goroutines} G · Heap ${g.heap_alloc_mib.toFixed(1)} / ${(g.heap_sys_mib || g.heap_alloc_mib).toFixed(0)} MiB`;
      sumRuntime.sub.textContent = `DL ${dlText} / UL ${g.inflight_ul} · L1/Buf ${bufMiB.toFixed(1)}M${webText}`;

      const c = diagState.counters;
      const totalChunks = c.local_hits + c.l1_hits + c.l2_hits + c.remote_fetches;
      const hitPct = totalChunks > 0 ? Math.round(((c.local_hits + c.l1_hits + c.l2_hits) / totalChunks) * 100) : 0;
      const thumbTail = (c.thumb_cache_hits || 0) > 0 ? ` · ${translate("缩略图")} ${c.thumb_cache_hits}` : "";
      sumCache.val.textContent = `${translate("命中率")} ${hitPct}% · FLOOD ${c.flood_waits}`;
      sumCache.sub.textContent = `L1 ${c.l1_hits + c.local_hits} · L2 ${c.l2_hits} · MTProto ${c.remote_fetches}${thumbTail}`;
    } else {
      const g = diagState.gauges;
      const bmpTail = bitmapMiB > 0.1 ? ` · ${translate("位图")} ${bitmapMiB.toFixed(1)} MiB` : "";
      sumRuntime.val.textContent = `${translate("活跃播放器")} ${g.active_streams}${bmpTail}`;
      sumRuntime.sub.textContent = jsHeapMiB > 0
        ? `JS Heap ${jsHeapMiB.toFixed(1)} MiB · ${translate("封面")} ${diagState.browserMem.coverCacheItems || 0}`
        : translate("纯浏览器无状态观测");

      const conn = navigator?.connection || null;
      sumCache.val.textContent = conn?.effectiveType ? `${String(conn.effectiveType).toUpperCase()} · ${conn.downlink || "?"} Mbps` : "Server-Timing";
      sumCache.sub.textContent = translate("零云端日志写入 · 仅本地导出");
    }

    const pts = diagState.series;
    // Chart 1: Throughput
    {
      const { ctx, w, h } = prepareHiDpiCanvas(chartThroughput.canvas);
      const { padTop, plotH } = drawGridLines(ctx, w, h);
      let maxBps = 1024 * 256;
      for (const p of pts) maxBps = Math.max(maxBps, p.down_bps || 0, p.up_bps || 0);
      maxBps *= 1.15;
      drawSeriesLine(ctx, pts, (p) => p.down_bps, maxBps, w, padTop, plotH, "#244cc8", {
        fill: "rgba(36, 76, 200, 0.09)"
      });
      drawSeriesLine(ctx, pts, (p) => p.up_bps, maxBps, w, padTop, plotH, "#09090b", { dashed: true });
      chartThroughput.meta.textContent = `${translate("峰值")} ${formatDiagRate(maxBps / 1.15)}`;
    }

    // Chart 2: RTT & FLOOD_WAIT markers
    {
      const { ctx, w, h } = prepareHiDpiCanvas(chartRtt.canvas);
      const { padTop, plotH } = drawGridLines(ctx, w, h);
      let maxMs = 100;
      for (const p of pts) maxMs = Math.max(maxMs, p.rtt_p95_ms || 0, p.rtt_p50_ms || 0);
      maxMs *= 1.15;
      drawSeriesLine(ctx, pts, (p) => p.rtt_p95_ms, maxMs, w, padTop, plotH, "#94a3b8", { dashed: true });
      drawSeriesLine(ctx, pts, (p) => p.rtt_p50_ms, maxMs, w, padTop, plotH, "#244cc8", {
        fill: "rgba(36, 76, 200, 0.06)"
      });
      const stepX = w / Math.max(1, SERIES_CAP - 1);
      const startOffset = SERIES_CAP - pts.length;
      ctx.strokeStyle = "#c42742";
      ctx.lineWidth = 1.5;
      for (let i = 0; i < pts.length; i += 1) {
        if ((pts[i].flood_waits || 0) > 0) {
          const x = (startOffset + i) * stepX;
          ctx.beginPath();
          ctx.moveTo(x, padTop);
          ctx.lineTo(x, padTop + plotH);
          ctx.stroke();
        }
      }
      chartRtt.meta.textContent = `P50 ${p50.toFixed(0)} ms · P95 ${p95.toFixed(0)} ms`;
    }

    // Chart 3: Concurrency, Goroutines & Memory Curve
    {
      const { ctx, w, h } = prepareHiDpiCanvas(chartConcurrency.canvas);
      const { padTop, plotH } = drawGridLines(ctx, w, h);
      let maxHeap = 16;
      for (const p of pts) maxHeap = Math.max(maxHeap, p.heap_mib || 0);
      if (diagState.isLocalClient) {
        let maxG = 20;
        for (const p of pts) {
          maxG = Math.max(maxG, p.goroutines || 0, ((p.inflight_dl || 0) + (p.inflight_ul || 0)) * 4);
        }
        maxG *= 1.15;
        drawSeriesLine(ctx, pts, (p) => p.heap_mib || 0, maxHeap * 1.2, w, padTop, plotH, "#0f766e", {
          dashed: true,
          fill: "rgba(15, 118, 110, 0.06)"
        });
        drawSeriesLine(ctx, pts, (p) => p.goroutines, maxG, w, padTop, plotH, "#09090b");
        drawSeriesLine(ctx, pts, (p) => ((p.inflight_dl || 0) + (p.inflight_ul || 0)) * 4, maxG, w, padTop, plotH, "#244cc8", {
          fill: "rgba(36, 76, 200, 0.08)"
        });
        chartConcurrency.meta.textContent = `${diagState.gauges.goroutines}G · Heap ${diagState.gauges.heap_alloc_mib.toFixed(1)}M (${translate("峰值")} ${maxHeap.toFixed(1)}M)`;
      } else {
        let maxS = 4;
        for (const p of pts) maxS = Math.max(maxS, p.active_streams || 0);
        if (maxHeap > 16) {
          drawSeriesLine(ctx, pts, (p) => p.heap_mib || 0, maxHeap * 1.2, w, padTop, plotH, "#0f766e", { dashed: true });
        }
        drawSeriesLine(ctx, pts, (p) => p.active_streams, maxS, w, padTop, plotH, "#244cc8", {
          fill: "rgba(36, 76, 200, 0.08)"
        });
        chartConcurrency.meta.textContent = jsHeapMiB > 0
          ? `${diagState.gauges.active_streams} active · Heap ${jsHeapMiB.toFixed(1)}M`
          : `${diagState.gauges.active_streams} active`;
      }
    }

    // Chart 4: Stacked Cache Tier & Seek Cancel Bars
    {
      const { ctx, w, h } = prepareHiDpiCanvas(chartCache.canvas);
      const { padTop, plotH } = drawGridLines(ctx, w, h);
      let maxOps = 4;
      for (const p of pts) {
        const sum = (p.l1_hits || 0) + (p.l2_hits || 0) + (p.remote_fetches || 0) + (p.seek_cancels || 0);
        if (sum > maxOps) maxOps = sum;
      }
      const stepX = w / Math.max(1, SERIES_CAP);
      const barW = Math.max(1.5, stepX - 1);
      const startOffset = SERIES_CAP - pts.length;
      for (let i = 0; i < pts.length; i += 1) {
        const p = pts[i];
        const x = (startOffset + i) * stepX;
        let yCursor = padTop + plotH;
        const segments = [
          [p.l1_hits || 0, "#244cc8"],
          [p.l2_hits || 0, "#64748b"],
          [p.remote_fetches || 0, "#cbd5e1"],
          [p.seek_cancels || 0, "#c42742"]
        ];
        for (const [val, color] of segments) {
          if (val <= 0) continue;
          const bh = Math.max(1.5, (val / maxOps) * plotH);
          yCursor -= bh;
          ctx.fillStyle = color;
          ctx.fillRect(x, yCursor, barW, bh);
        }
      }
      chartCache.meta.textContent = diagState.isLocalClient
        ? `L1 ${diagState.counters.l1_hits} · L2 ${diagState.counters.l2_hits} · Remote ${diagState.counters.remote_fetches}`
        : "Browser Resource Observer";
    }
  }

  function renderStreamsPane() {
    streamsList.replaceChildren();
    const activeTransfers = (diagState.transfers || []).filter((t) => t && t.status !== "done");
    const streams = diagState.streams || [];
    const players = [...diagState.mediaPlayers.values()].filter((p) => Date.now() - p.updatedAt < 30000);

    for (const tx of activeTransfers) {
      const row = document.createElement("div");
      row.className = "diag-stream-row";
      const top = document.createElement("div");
      top.className = "diag-stream-top";
      const title = document.createElement("strong");
      title.className = "diag-stream-name";
      title.textContent = `↑ ${tx.name || tx.id}`;
      const meta = document.createElement("span");
      meta.className = "diag-stream-stats";
      const pct = tx.size > 0 ? Math.min(100, Math.round(((tx.uploaded || 0) / tx.size) * 100)) : 0;
      meta.textContent = `${tx.status} · ${formatDiagBytes(tx.uploaded || 0)} / ${formatDiagBytes(tx.size || 0)} (${pct}%)`;
      top.append(title, meta);

      const barTrack = document.createElement("div");
      barTrack.className = "diag-upload-track";
      const barFill = document.createElement("div");
      barFill.className = "diag-upload-fill";
      barFill.style.width = `${pct}%`;
      barTrack.append(barFill);
      row.append(top, barTrack);
      streamsList.append(row);
    }

    for (const s of streams) {
      const row = document.createElement("div");
      row.className = "diag-stream-row";
      const top = document.createElement("div");
      top.className = "diag-stream-top";

      const left = document.createElement("div");
      left.className = "diag-stream-title-group";
      const nameEl = document.createElement("strong");
      nameEl.className = "diag-stream-name";
      nameEl.textContent = s.name || s.entry_id || s.key;
      left.append(nameEl);
      if (s.dc_id > 0) {
        const dc = document.createElement("span");
        dc.className = "diag-dc-chip";
        dc.textContent = `DC${s.dc_id}`;
        left.append(dc);
      }
      const stateChip = document.createElement("span");
      stateChip.className = "diag-reader-chip" + (s.active_readers > 0 ? " is-active" : "");
      stateChip.textContent = s.active_readers > 0
        ? `${translate("活跃读取")} ×${s.active_readers}`
        : translate("最近缓存会话");
      left.append(stateChip);

      const stats = document.createElement("span");
      stats.className = "diag-stream-stats";
      stats.textContent = `${formatDiagBytes(s.cursor_offset || 0)} / ${formatDiagBytes(s.size || 0)} · L1:${s.l1_hits || 0} L2:${s.l2_hits || 0} MTProto:${s.remote_fetches || 0} ${translate("取消")}:${s.canceled_prefetches || 0} · RTT ${(s.last_chunk_rtt_ms || 0).toFixed(0)}ms (${translate("均值")} ${(s.avg_chunk_rtt_ms || 0).toFixed(0)}ms)`;

      top.append(left, stats);

      const canvas = document.createElement("canvas");
      canvas.className = "diag-chunk-canvas";
      row.append(top, canvas);
      streamsList.append(row);
      queueMicrotask(() => {
        if (canvas.isConnected) {
          drawChunkStripCanvas(canvas, s.buckets, s.cursor_offset || 0, s.size || 0);
        }
      });
    }

    if (!streams.length && players.length > 0) {
      for (const p of players) {
        const row = document.createElement("div");
        row.className = "diag-stream-row";
        const top = document.createElement("div");
        top.className = "diag-stream-top";
        const nameEl = document.createElement("strong");
        nameEl.className = "diag-stream-name";
        nameEl.textContent = `▶ ${p.name || p.mediaKey || p.kind}`;
        const stats = document.createElement("span");
        stats.className = "diag-stream-stats";
        stats.textContent = `${translate("缓冲前瞻")} ${(p.bufferAheadSec || 0).toFixed(1)}s · TTFB ${Math.round(p.ttfbMs || 0)}ms · ${translate("卡顿")} ${p.stallCount || 0}`;
        top.append(nameEl, stats);
        row.append(top);
        streamsList.append(row);
      }
    }

    if (!streamsList.childElementCount) {
      const empty = document.createElement("p");
      empty.className = "diag-empty-note";
      localizeValue(empty, () => translate("当前无活跃流媒体分片或上传任务；播放音视频或上传大文件时将在此实时展示 512 KiB 分片缓存矩阵。"));
      streamsList.append(empty);
    }
  }

  function renderWaterfallPane() {
    const env = diagState.environment || {};
    if (diagState.isLocalClient && Object.keys(env).length > 0) {
      const proxyLabel = env.proxy_url || env.proxy_mode || "direct";
      const ffLabel = env.ffmpeg_available ? `FFmpeg(${env.ffmpeg_source || "ok"})` : "FFmpeg:none";
      const poolText = Array.isArray(diagState.dcPools) && diagState.dcPools.length > 0
        ? " · Pool " + diagState.dcPools.map((p) => {
            const modeTag = p.mode === "media_only" ? "media" : "reg";
            const evTag = p.slot_evictions > 0 ? ` ev:${p.slot_evictions}` : "";
            return `DC${p.dc_id}(${modeTag} ${p.in_use_slots}/${p.allocated_slots || p.max_slots}${evTag})`;
          }).join(" ")
        : "";
      envSummary.textContent = `MTProto: ${env.mtproto_state || "?"} · Proxy: ${proxyLabel} · ${ffLabel} · UL×${env.upload_threads || 4} · Prefetch ${env.download_prefetch_mib || 4}MiB${poolText}`;
    } else {
      envSummary.textContent = `${location.origin} · Server-Timing`;
    }

    const rawEvents = diagState.events || [];
    const filtered = [];
    for (let i = rawEvents.length - 1; i >= 0 && filtered.length < 120; i -= 1) {
      const ev = rawEvents[i];
      if (waterfallFilter === "media" && ev.kind !== "player" && ev.kind !== "image" && ev.kind !== "thumb" && ev.kind !== "ffmpeg" && ev.kind !== "stream") continue;
      if (waterfallFilter === "slow" && !(ev.dur_ms >= 1000)) continue;
      if (waterfallFilter === "errors" && ev.level !== "error" && ev.level !== "warn" && ev.kind !== "flood_wait") continue;
      filtered.push(ev);
    }

    wfTbody.replaceChildren();
    if (!filtered.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 6;
      td.className = "diag-wf-empty";
      td.textContent = translate("暂无匹配的诊断链路记录");
      tr.append(td);
      wfTbody.append(tr);
      return;
    }

    for (const ev of filtered) {
      const tr = document.createElement("tr");
      if (ev.level === "error") tr.className = "is-error";
      else if (ev.level === "warn" || ev.dur_ms >= 1000) tr.className = "is-warn";

      const tdTime = document.createElement("td");
      tdTime.className = "diag-wf-mono";
      tdTime.textContent = formatDiagClock(ev.ts);

      const tdKind = document.createElement("td");
      const kindBadge = document.createElement("span");
      kindBadge.className = `diag-kind-badge is-${ev.level || "info"}`;
      kindBadge.textContent = String(ev.kind || "api").toUpperCase();
      tdKind.append(kindBadge);

      const tdTarget = document.createElement("td");
      tdTarget.className = "diag-wf-target";
      const mainName = ev.name || ev.method || ev.detail || "—";
      const labelWithAction = (ev.name && ev.method && (ev.kind === "player" || ev.kind === "image" || ev.kind === "thumb" || ev.kind === "ffmpeg"))
        ? `${mainName} [${ev.method}]`
        : mainName;
      tdTarget.textContent = ev.size > 0 ? `${labelWithAction} (${formatDiagBytes(ev.size)})` : labelWithAction;
      if (ev.detail && ev.detail !== mainName) {
        const sub = document.createElement("span");
        sub.className = "diag-wf-detail";
        sub.textContent = ` · ${ev.detail}`;
        tdTarget.append(sub);
      }

      const tdSource = document.createElement("td");
      tdSource.className = "diag-wf-mono";
      const baseSrc = ev.dc_id > 0
        ? `${ev.source || "mtproto"} · DC${ev.dc_id}`
        : (ev.source || "cloud");
      tdSource.textContent = ev.origin && ev.origin !== ev.source
        ? `${baseSrc} [${ev.origin}]`
        : baseSrc;

      const tdDur = document.createElement("td");
      tdDur.className = "diag-wf-mono diag-wf-dur";
      tdDur.textContent = `${(ev.dur_ms || 0).toFixed(1)} ms`;

      const tdPhases = document.createElement("td");
      tdPhases.className = "diag-wf-phases";
      if (Array.isArray(ev.phases) && ev.phases.length > 0) {
        const total = Math.max(1, ev.dur_ms || ev.phases.reduce((acc, p) => acc + (p.dur_ms || 0), 0));
        for (const p of ev.phases) {
          const chip = document.createElement("span");
          chip.className = "diag-phase-chip";
          const pct = Math.min(100, Math.max(6, Math.round(((p.dur_ms || 0) / total) * 100)));
          chip.style.setProperty("--phase-pct", `${pct}%`);
          chip.textContent = p.meta
            ? `${p.name} ${(p.dur_ms || 0).toFixed(1)}ms (${p.meta})`
            : `${p.name} ${(p.dur_ms || 0).toFixed(1)}ms`;
          tdPhases.append(chip);
        }
      } else if (ev.ttfb_ms > 0) {
        const chip = document.createElement("span");
        chip.className = "diag-phase-chip";
        chip.textContent = `ttfb ${ev.ttfb_ms.toFixed(1)}ms`;
        tdPhases.append(chip);
      } else {
        tdPhases.textContent = "—";
      }

      tr.append(tdTime, tdKind, tdTarget, tdSource, tdDur, tdPhases);
      wfTbody.append(tr);
    }
  }

  function renderNow() {
    rafPending = false;
    renderPill();
    if (!isOpen || !diagState.enabled) return;
    renderHeaderMeta();
    if (activeTab === "overview") renderOverviewPane();
    else if (activeTab === "streams") renderStreamsPane();
    else if (activeTab === "waterfall") renderWaterfallPane();
  }

  function scheduleRender() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(renderNow);
  }

  // Per WHATWG HTML §6.4.4 ("Blocked by a modal dialog"), dialog.showModal() marks EVERY node
  // outside the active modal <dialog> as inert (skipping hit-testing so clicks/hovers pass right
  // through to the dialog underneath), even if that node is a top-layer popover!
  // Re-parenting drawer inside the topmost active modal <dialog> (and back to document.body on close)
  // keeps it exempt from modal inertness while popover="manual" keeps it full-viewport on #top-layer.
  function resolveTopModalDialog() {
    const dialogs = document.querySelectorAll("dialog[open]");
    for (let i = dialogs.length - 1; i >= 0; i -= 1) {
      const dlg = dialogs[i];
      try {
        if (dlg.matches(":modal")) return dlg;
      } catch {
        return dlg;
      }
    }
    return null;
  }

  function syncDrawerHost({ forceTop = false } = {}) {
    const desiredHost = (isOpen && resolveTopModalDialog()) || document.body;
    if (!desiredHost) return;
    const hostChanged = !drawer.isConnected || drawer.parentElement !== desiredHost;
    if (hostChanged) {
      desiredHost.append(drawer);
    }
    if (!isOpen) {
      if (supportsPopover) {
        try {
          if (drawer.matches(":popover-open")) drawer.hidePopover();
        } catch {}
      }
      return;
    }
    if (supportsPopover && (hostChanged || forceTop || !drawer.matches(":popover-open"))) {
      try {
        if (drawer.matches(":popover-open")) drawer.hidePopover();
        drawer.showPopover();
      } catch {}
    }
    if (hostChanged) {
      scheduleRender();
    }
  }

  function setOpen(nextOpen) {
    const target = Boolean(nextOpen && diagState.enabled);
    if (isOpen === target) return;
    isOpen = target;
    if (isOpen) {
      drawer.hidden = false;
      syncDrawerHost({ forceTop: true });
    } else {
      syncDrawerHost();
      drawer.hidden = true;
      if (drawer.parentElement !== document.body && document.body) {
        document.body.append(drawer);
      }
    }
    document.body.classList.toggle("has-diag-drawer", isOpen);
    pill.setAttribute("aria-expanded", String(isOpen));
    if (isOpen) scheduleRender();
  }

  // Re-host & re-promote drawer whenever any modal <dialog> opens, closes, or is dynamically added/removed
  if (typeof MutationObserver === "function") {
    const dialogObserver = new MutationObserver((mutations) => {
      if (!isOpen) return;
      let shouldSync = !drawer.isConnected;
      if (!shouldSync) {
        for (const m of mutations) {
          if (m.type === "attributes" && m.target?.nodeName === "DIALOG") {
            shouldSync = true;
            break;
          }
          if (m.type === "childList") {
            for (const n of m.addedNodes) {
              if (n?.nodeName === "DIALOG") { shouldSync = true; break; }
            }
            if (shouldSync) break;
            for (const n of m.removedNodes) {
              if (n?.nodeName === "DIALOG") { shouldSync = true; break; }
            }
            if (shouldSync) break;
          }
        }
      }
      if (shouldSync) {
        queueMicrotask(() => syncDrawerHost({ forceTop: true }));
      }
    });
    dialogObserver.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["open"]
    });
  }
  document.addEventListener("close", (ev) => {
    if (isOpen && ev.target?.nodeName === "DIALOG") {
      syncDrawerHost({ forceTop: true });
    }
  }, true);

  pill.addEventListener("click", () => setOpen(!isOpen));

  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "d") {
      if (!diagState.enabled) return;
      event.preventDefault();
      setOpen(!isOpen);
      return;
    }
    if (event.key === "Escape" && isOpen && !document.querySelector("dialog[open]")) {
      event.preventDefault();
      setOpen(false);
    }
  });

  window.addEventListener("resize", () => {
    if (isOpen) scheduleRender();
  });

  subscribeDiagnostics((_st, reason) => {
    if (!diagState.enabled && isOpen) {
      setOpen(false);
    }
    if (reason === "state" || reason === "clear" || reason === "init" || isOpen) {
      scheduleRender();
    } else {
      renderPill();
    }
  });

  renderPill();

  consoleController = {
    isOpen: () => isOpen,
    setOpen,
    refresh: scheduleRender
  };
  return consoleController;
}

// Auto-arm passive browser observers if Diagnostics Mode was persisted ON across reloads.
if (typeof window !== "undefined") {
  ensureBroadcastChannel();
  if (window.parent !== window && typeof document !== "undefined") {
    document.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "d") {
        if (!diagState.enabled) return;
        event.preventDefault();
        postBroadcast({ type: "diag-toggle-drawer" });
      }
    });
  }
  if (diagState.enabled) {
    writeDiagCookie(true);
    startPerformanceObserver();
    if (window.parent === window) {
      startBrowserFallbackSampler();
    }
  }
}
