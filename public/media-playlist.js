import { isClientOnlyFile, previewType } from "./media-types.js";
import { getEntryMediaMeta } from "./media-meta.js";

export const PLAY_ORDERS = Object.freeze(["loop", "sequential", "one", "shuffle"]);
export const PLAYLIST_LARGE_FOLDER_THRESHOLD = 2000;

const NATURAL_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base"
});

export function isValidPlayOrder(order) {
  return PLAY_ORDERS.includes(order);
}

export function isAudioEntry(entry) {
  if (!entry || !entry.id || entry.kind === "folder") return false;
  const type = previewType(entry);
  return Boolean(type && type.startsWith("audio/"));
}

export function isPlayableAudioEntry(entry, { isLocalMode = false } = {}) {
  if (!isAudioEntry(entry)) return false;
  if (!isLocalMode && isClientOnlyFile(entry)) return false;
  return true;
}

export function normalizePlaylistTrack(entry, { resolveFolderLabel = null } = {}) {
  if (!entry || !entry.id) return null;
  const mediaMeta = entry.mediaMeta ?? getEntryMediaMeta(entry) ?? null;
  const parentId = entry.parent_id ?? null;
  const folderLabel = typeof resolveFolderLabel === "function"
    ? String(resolveFolderLabel(parentId) || "")
    : String(entry.folderLabel || "");
  return {
    id: String(entry.id),
    parent_id: parentId,
    kind: "file",
    folderLabel,
    name: String(entry.name || ""),
    mime: entry.mime || previewType(entry) || "audio/mpeg",
    size: Number.isFinite(entry.size) ? entry.size : 0,
    storage_mode: entry.storage_mode || "direct",
    sync_seq: Number(entry.sync_seq || 1),
    storage_meta: mediaMeta ? { media: mediaMeta } : null,
    mediaMeta,
    ...(entry.folder_file_code ? { folder_file_code: String(entry.folder_file_code) } : {}),
    ...(entry.share_code ? { share_code: String(entry.share_code) } : {}),
    ...(entry.created_at ? { created_at: String(entry.created_at) } : {}),
    ...(Array.isArray(entry.tags) && entry.tags.length ? { tags: entry.tags.slice() } : {})
  };
}

export function classifyAudioCandidates(entries, { isLocalMode = false, resolveFolderLabel = null } = {}) {
  const playable = [];
  let skippedClientOnly = 0;
  let skippedNonAudio = 0;
  if (!Array.isArray(entries)) {
    return { playable, skippedClientOnly, skippedNonAudio };
  }
  for (const entry of entries) {
    if (!entry || entry.kind === "folder") continue;
    if (!isAudioEntry(entry)) {
      skippedNonAudio += 1;
      continue;
    }
    if (!isLocalMode && isClientOnlyFile(entry)) {
      skippedClientOnly += 1;
      continue;
    }
    const normalized = normalizePlaylistTrack(entry, { resolveFolderLabel });
    if (normalized) playable.push(normalized);
  }
  return { playable, skippedClientOnly, skippedNonAudio };
}

export function resolveRelativeFolderSegments(parentId, rootFolderId = null, folderMap = null) {
  if (!parentId || parentId === rootFolderId || !folderMap) return [];
  const getFolder = typeof folderMap.get === "function"
    ? (id) => folderMap.get(id)
    : (id) => folderMap[id];
  const segments = [];
  const visited = new Set();
  let curId = parentId;
  while (curId && curId !== rootFolderId && !visited.has(curId)) {
    visited.add(curId);
    const folder = getFolder(curId);
    if (!folder) break;
    segments.unshift(String(folder.name || ""));
    curId = folder.parent_id ?? null;
  }
  return segments;
}

export function sortTracksNaturallyByPath(tracks, { rootFolderId = null, folderMap = null } = {}) {
  if (!Array.isArray(tracks) || tracks.length <= 1) return Array.isArray(tracks) ? tracks.slice() : [];
  const segCache = new Map();
  const getSegments = (parentId) => {
    const key = parentId ?? "";
    if (!segCache.has(key)) {
      segCache.set(key, resolveRelativeFolderSegments(parentId, rootFolderId, folderMap));
    }
    return segCache.get(key);
  };
  return tracks.slice().sort((a, b) => {
    const segsA = getSegments(a.parent_id);
    const segsB = getSegments(b.parent_id);
    const minLen = Math.min(segsA.length, segsB.length);
    for (let i = 0; i < minLen; i += 1) {
      const cmp = NATURAL_COLLATOR.compare(segsA[i], segsB[i]);
      if (cmp !== 0) return cmp;
    }
    if (segsA.length !== segsB.length) {
      return segsA.length - segsB.length;
    }
    const nameCmp = NATURAL_COLLATOR.compare(a.name || "", b.name || "");
    if (nameCmp !== 0) return nameCmp;
    return String(a.id).localeCompare(String(b.id));
  });
}

export function buildFisherYatesShuffle(ids, anchorId = "", rng = Math.random) {
  const unique = [];
  const seen = new Set();
  for (const id of ids || []) {
    if (id && !seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  const hasAnchor = Boolean(anchorId && seen.has(anchorId));
  const pool = hasAnchor ? unique.filter((id) => id !== anchorId) : unique;
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.max(0, Math.min(i, Math.floor(rng() * (i + 1))));
    const tmp = pool[i];
    pool[i] = pool[j];
    pool[j] = tmp;
  }
  return hasAnchor ? [anchorId, ...pool] : pool;
}

function compareTracksBySort(a, b, sortKey = "created-desc") {
  switch (sortKey) {
    case "name-asc":
      return NATURAL_COLLATOR.compare(a.name || "", b.name || "") || a.id.localeCompare(b.id);
    case "name-desc":
      return NATURAL_COLLATOR.compare(b.name || "", a.name || "") || a.id.localeCompare(b.id);
    case "size-asc":
      return ((a.size || 0) - (b.size || 0)) || NATURAL_COLLATOR.compare(a.name || "", b.name || "");
    case "size-desc":
      return ((b.size || 0) - (a.size || 0)) || NATURAL_COLLATOR.compare(a.name || "", b.name || "");
    case "created-asc":
      return String(a.created_at || "").localeCompare(String(b.created_at || "")) || a.id.localeCompare(b.id);
    case "created-desc":
    default:
      return String(b.created_at || "").localeCompare(String(a.created_at || "")) || a.id.localeCompare(b.id);
  }
}

export function createAudioPlaylistController({
  isLocalMode = () => false,
  resolveFolderLabel = () => "",
  isFolderInScope = null,
  fetchContextPage = null,
  onLargeFolderConfirm = null,
  pageSize = 50,
  bulkPageSize = 200,
  tailPrefetchThreshold = 5,
  headPrefetchThreshold = 3,
  driftOverlap = 5,
  maxEmptyPageScans = 6,
  largeFolderThreshold = PLAYLIST_LARGE_FOLDER_THRESHOLD,
  maxConsecutiveFailures = 3,
  rng = Math.random
} = {}) {
  let mode = "context"; // "context" | "custom"
  let playOrder = "loop"; // "loop" | "sequential" | "one" | "shuffle"
  let tracks = [];
  let trackById = new Map();
  let shuffleOrder = [];
  let currentId = "";
  let evictOnLeaveId = "";
  let contextSource = null;
  let userExcludedIds = new Set();
  let suspendedByVideo = false;
  let consecutiveFailures = 0;

  let sourceEpoch = 0;
  let activeAbort = null;
  let tailFetchPromise = null;
  let headFetchPromise = null;
  let fullIndexPromise = null;

  const listeners = new Set();

  function cancelPendingFetches() {
    sourceEpoch += 1;
    activeAbort?.abort();
    activeAbort = null;
    tailFetchPromise = null;
    headFetchPromise = null;
    fullIndexPromise = null;
    if (contextSource) {
      contextSource.indexingAll = false;
    }
  }

  function ensureAbortSignal() {
    if (!activeAbort || activeAbort.signal.aborted) {
      activeAbort = new AbortController();
    }
    return activeAbort.signal;
  }

  function rebuildTrackMap() {
    trackById = new Map();
    for (const t of tracks) {
      trackById.set(t.id, t);
    }
  }

  function reconcileShuffleOrder({ preserveAnchor = true } = {}) {
    if (playOrder !== "shuffle") {
      shuffleOrder = [];
      return;
    }
    const validSet = new Set(tracks.map((t) => t.id));
    const kept = [];
    const seen = new Set();
    for (const id of shuffleOrder) {
      if (validSet.has(id) && !seen.has(id)) {
        seen.add(id);
        kept.push(id);
      }
    }
    const missing = [];
    for (const t of tracks) {
      if (!seen.has(t.id)) missing.push(t.id);
    }
    if (!kept.length) {
      shuffleOrder = buildFisherYatesShuffle(
        tracks.map((t) => t.id),
        preserveAnchor ? currentId : "",
        rng
      );
      return;
    }
    if (missing.length > 0) {
      const shuffledMissing = buildFisherYatesShuffle(missing, "", rng);
      shuffleOrder = [...kept, ...shuffledMissing];
    } else {
      shuffleOrder = kept;
    }
  }

  function getOrderedIds() {
    if (playOrder === "shuffle") {
      reconcileShuffleOrder();
      return shuffleOrder;
    }
    return tracks.map((t) => t.id);
  }

  function getDisplayTracks() {
    if (playOrder !== "shuffle") return tracks.slice();
    const ids = getOrderedIds();
    const out = [];
    for (const id of ids) {
      const t = trackById.get(id);
      if (t) out.push(t);
    }
    return out;
  }

  function computeNavAvailability() {
    if (!tracks.length || !currentId) {
      return { hasPrev: false, hasNext: false, currentIndex: -1 };
    }
    const order = getOrderedIds();
    const idx = order.indexOf(currentId);
    if (idx < 0) {
      return { hasPrev: false, hasNext: false, currentIndex: -1 };
    }
    const canFetchMoreHead = mode === "context" && Boolean(contextSource && contextSource.headOffset > 0);
    const canFetchMoreTail = mode === "context" && Boolean(contextSource && contextSource.hasMoreTail);
    const canWrapLoop = playOrder === "loop" || playOrder === "shuffle";
    const canWrapBackward = canWrapLoop && !canFetchMoreTail && order.length > 1;
    const canWrapForward = canWrapLoop && (order.length > 1 || playOrder === "loop");

    const hasPrev = idx > 0 || canFetchMoreHead || canWrapBackward;
    const hasNext = idx + 1 < order.length || canFetchMoreTail || canWrapForward || playOrder === "one";
    return { hasPrev, hasNext, currentIndex: idx };
  }

  function getState() {
    const { hasPrev, hasNext, currentIndex } = computeNavAvailability();
    return {
      mode,
      playOrder,
      tracks: tracks.slice(),
      displayTracks: getDisplayTracks(),
      currentId,
      currentIndex,
      currentTrack: currentId ? (trackById.get(currentId) || null) : null,
      hasPrev,
      hasNext,
      totalLoaded: tracks.length,
      hasMoreTail: mode === "context" ? Boolean(contextSource?.hasMoreTail) : false,
      headOffset: mode === "context" ? (contextSource?.headOffset || 0) : 0,
      indexingAll: mode === "context" ? Boolean(contextSource?.indexingAll) : false,
      suspendedByVideo,
      consecutiveFailures,
      contextSource: contextSource ? { ...contextSource } : null
    };
  }

  function notify() {
    if (!listeners.size) return;
    const snap = getState();
    for (const fn of listeners) {
      try { fn(snap); } catch {}
    }
  }

  function commitPendingEviction(nextActiveId) {
    if (!evictOnLeaveId || evictOnLeaveId === nextActiveId) return;
    const targetId = evictOnLeaveId;
    evictOnLeaveId = "";
    if (!trackById.has(targetId)) return;
    tracks = tracks.filter((t) => t.id !== targetId);
    trackById.delete(targetId);
    if (playOrder === "shuffle") {
      shuffleOrder = shuffleOrder.filter((id) => id !== targetId);
    }
  }

  function setCurrentTrackInternal(nextId) {
    commitPendingEviction(nextId);
    currentId = nextId && trackById.has(nextId) ? nextId : "";
  }

  function normalizeList(rawEntries) {
    const local = Boolean(isLocalMode());
    const out = [];
    for (const item of rawEntries || []) {
      if (!isPlayableAudioEntry(item, { isLocalMode: local })) continue;
      if (userExcludedIds.has(String(item.id))) continue;
      const t = normalizePlaylistTrack(item, { resolveFolderLabel });
      if (t) out.push(t);
    }
    return out;
  }

  async function fetchMoreTail() {
    if (mode !== "context" || !contextSource || !contextSource.hasMoreTail || typeof fetchContextPage !== "function") {
      return 0;
    }
    if (tailFetchPromise) return tailFetchPromise;

    const expectedEpoch = sourceEpoch;
    const signal = ensureAbortSignal();
    tailFetchPromise = (async () => {
      let totalAppended = 0;
      let scans = 0;
      while (
        expectedEpoch === sourceEpoch &&
        mode === "context" &&
        contextSource &&
        contextSource.hasMoreTail &&
        scans < maxEmptyPageScans
      ) {
        scans += 1;
        const queryOffset = contextSource.offsetDrifted
          ? Math.max(contextSource.headOffset, contextSource.tailOffset - driftOverlap)
          : contextSource.tailOffset;
        contextSource.offsetDrifted = false;

        const res = await fetchContextPage({
          source: { ...contextSource },
          offset: queryOffset,
          limit: pageSize,
          signal
        });
        if (expectedEpoch !== sourceEpoch || mode !== "context" || !contextSource) break;

        const rawEntries = Array.isArray(res?.entries) ? res.entries : [];
        contextSource.tailOffset = queryOffset + rawEntries.length;
        contextSource.hasMoreTail = Boolean(res?.hasMore) && rawEntries.length > 0;
        if (Number(res?.headSeq) > 0) {
          contextSource.watermarkSeq = Number(res.headSeq);
        }

        const candidates = normalizeList(rawEntries);
        const fresh = [];
        for (const t of candidates) {
          if (!trackById.has(t.id)) {
            trackById.set(t.id, t);
            tracks.push(t);
            fresh.push(t.id);
          }
        }
        if (fresh.length > 0) {
          totalAppended += fresh.length;
          if (playOrder === "shuffle") {
            const shuffledFresh = buildFisherYatesShuffle(fresh, "", rng);
            shuffleOrder.push(...shuffledFresh);
          }
          break;
        }
      }
      if (totalAppended > 0 || (contextSource && !contextSource.hasMoreTail)) {
        notify();
      }
      return totalAppended;
    })()
      .catch(() => 0)
      .finally(() => {
        if (expectedEpoch === sourceEpoch) {
          tailFetchPromise = null;
        }
      });

    return tailFetchPromise;
  }

  async function fetchMoreHead() {
    if (mode !== "context" || !contextSource || contextSource.headOffset <= 0 || typeof fetchContextPage !== "function") {
      return 0;
    }
    if (headFetchPromise) return headFetchPromise;

    const expectedEpoch = sourceEpoch;
    const signal = ensureAbortSignal();
    headFetchPromise = (async () => {
      let totalPrepended = 0;
      let scans = 0;
      while (
        expectedEpoch === sourceEpoch &&
        mode === "context" &&
        contextSource &&
        contextSource.headOffset > 0 &&
        scans < maxEmptyPageScans
      ) {
        scans += 1;
        const step = Math.min(pageSize, contextSource.headOffset);
        const nextHeadOffset = contextSource.headOffset - step;

        const res = await fetchContextPage({
          source: { ...contextSource },
          offset: nextHeadOffset,
          limit: step,
          signal
        });
        if (expectedEpoch !== sourceEpoch || mode !== "context" || !contextSource) break;

        contextSource.headOffset = nextHeadOffset;
        if (Number(res?.headSeq) > 0) {
          contextSource.watermarkSeq = Number(res.headSeq);
        }

        const rawEntries = Array.isArray(res?.entries) ? res.entries : [];
        const candidates = normalizeList(rawEntries);
        const fresh = [];
        for (const t of candidates) {
          if (!trackById.has(t.id)) {
            trackById.set(t.id, t);
            fresh.push(t);
          }
        }
        if (fresh.length > 0) {
          tracks = [...fresh, ...tracks];
          totalPrepended += fresh.length;
          if (playOrder === "shuffle") {
            const shuffledFresh = buildFisherYatesShuffle(fresh.map((t) => t.id), "", rng);
            shuffleOrder.push(...shuffledFresh);
          }
          break;
        }
      }
      if (totalPrepended > 0 || (contextSource && contextSource.headOffset === 0)) {
        notify();
      }
      return totalPrepended;
    })()
      .catch(() => 0)
      .finally(() => {
        if (expectedEpoch === sourceEpoch) {
          headFetchPromise = null;
        }
      });

    return headFetchPromise;
  }

  async function ensureHeadLoadedFromZero() {
    if (mode !== "context" || !contextSource || contextSource.headOffset <= 0 || typeof fetchContextPage !== "function") {
      return;
    }
    const expectedEpoch = sourceEpoch;
    const signal = ensureAbortSignal();
    const missingSpan = contextSource.headOffset;
    const collected = [];
    let cursor = 0;
    while (cursor < missingSpan && expectedEpoch === sourceEpoch && mode === "context" && contextSource) {
      const step = Math.min(bulkPageSize, missingSpan - cursor);
      const res = await fetchContextPage({
        source: { ...contextSource },
        offset: cursor,
        limit: step,
        signal
      });
      if (expectedEpoch !== sourceEpoch || mode !== "context" || !contextSource) return;
      const raw = Array.isArray(res?.entries) ? res.entries : [];
      if (!raw.length) break;
      cursor += raw.length;
      for (const t of normalizeList(raw)) {
        if (!trackById.has(t.id)) {
          trackById.set(t.id, t);
          collected.push(t);
        }
      }
      if (!res?.hasMore) break;
    }
    if (expectedEpoch !== sourceEpoch || mode !== "context" || !contextSource) return;
    contextSource.headOffset = 0;
    if (collected.length > 0) {
      tracks = [...collected, ...tracks];
      if (playOrder === "shuffle") {
        shuffleOrder.push(...buildFisherYatesShuffle(collected.map((t) => t.id), "", rng));
      }
      notify();
    }
  }

  async function ensureFullContextIndexedForShuffle() {
    if (mode !== "context" || !contextSource || typeof fetchContextPage !== "function") return;
    if (contextSource.headOffset === 0 && !contextSource.hasMoreTail) return;
    if (fullIndexPromise) return fullIndexPromise;

    const expectedEpoch = sourceEpoch;
    const signal = ensureAbortSignal();
    contextSource.indexingAll = true;
    notify();

    fullIndexPromise = (async () => {
      let promptChecked = false;
      const newlyDiscoveredIds = [];

      if (!contextSource.queryAudioOnly) {
        contextSource.queryAudioOnly = true;
        contextSource.headOffset = 0;
        contextSource.tailOffset = 0;
        contextSource.hasMoreTail = true;
        contextSource.offsetDrifted = false;
      } else if (contextSource.headOffset > 0) {
        const beforeIds = new Set(tracks.map((t) => t.id));
        await ensureHeadLoadedFromZero();
        if (expectedEpoch !== sourceEpoch || mode !== "context" || !contextSource) return;
        for (const t of tracks) {
          if (!beforeIds.has(t.id)) newlyDiscoveredIds.push(t.id);
        }
      }

      while (
        expectedEpoch === sourceEpoch &&
        mode === "context" &&
        contextSource &&
        contextSource.hasMoreTail
      ) {
        if (!promptChecked && tracks.length >= largeFolderThreshold && typeof onLargeFolderConfirm === "function") {
          promptChecked = true;
          const keepGoing = await onLargeFolderConfirm({ loadedCount: tracks.length });
          if (!keepGoing || expectedEpoch !== sourceEpoch || mode !== "context" || !contextSource) {
            break;
          }
        }

        const queryOffset = contextSource.offsetDrifted
          ? Math.max(contextSource.headOffset, contextSource.tailOffset - driftOverlap)
          : contextSource.tailOffset;
        contextSource.offsetDrifted = false;

        const res = await fetchContextPage({
          source: { ...contextSource },
          offset: queryOffset,
          limit: bulkPageSize,
          signal
        });
        if (expectedEpoch !== sourceEpoch || mode !== "context" || !contextSource) return;

        const raw = Array.isArray(res?.entries) ? res.entries : [];
        contextSource.tailOffset = queryOffset + raw.length;
        contextSource.hasMoreTail = Boolean(res?.hasMore) && raw.length > 0;
        if (Number(res?.headSeq) > 0) {
          contextSource.watermarkSeq = Number(res.headSeq);
        }

        for (const t of normalizeList(raw)) {
          if (!trackById.has(t.id)) {
            trackById.set(t.id, t);
            tracks.push(t);
            newlyDiscoveredIds.push(t.id);
          }
        }
      }

      if (expectedEpoch !== sourceEpoch || mode !== "context" || !contextSource) return;

      if (playOrder === "shuffle" && newlyDiscoveredIds.length > 0) {
        // Merge newly discovered unplayed tracks uniformly into the unplayed tail of shuffleOrder
        const curPos = Math.max(0, shuffleOrder.indexOf(currentId));
        const playedPrefix = shuffleOrder.slice(0, curPos + 1);
        const playedSet = new Set(playedPrefix);
        const unplayedPool = tracks.map((t) => t.id).filter((id) => !playedSet.has(id));
        shuffleOrder = [...playedPrefix, ...buildFisherYatesShuffle(unplayedPool, "", rng)];
      }
    })()
      .catch(() => {})
      .finally(() => {
        if (expectedEpoch === sourceEpoch && contextSource) {
          contextSource.indexingAll = false;
          fullIndexPromise = null;
          notify();
        }
      });

    return fullIndexPromise;
  }

  function checkBoundaryPrefetch() {
    if (mode !== "context" || !contextSource) return;
    if (playOrder === "shuffle") {
      if (contextSource.headOffset > 0 || contextSource.hasMoreTail) {
        void ensureFullContextIndexedForShuffle();
      }
      return;
    }
    const pos = tracks.findIndex((t) => t.id === currentId);
    if (contextSource.hasMoreTail && (pos < 0 || tracks.length - 1 - pos <= tailPrefetchThreshold)) {
      void fetchMoreTail();
    }
    if (contextSource.headOffset > 0 && pos >= 0 && pos <= headPrefetchThreshold) {
      void fetchMoreHead();
    }
  }

  function openFromView(selectedEntry, visibleEntries = [], sourceDescriptor = null) {
    const local = Boolean(isLocalMode());
    if (!isPlayableAudioEntry(selectedEntry, { isLocalMode: local })) {
      return null;
    }
    const targetTrack = normalizePlaylistTrack(selectedEntry, { resolveFolderLabel });
    if (!targetTrack) return null;

    consecutiveFailures = 0;
    suspendedByVideo = false;

    // Protected Custom Queue Rule: clicking an outside audio track inserts it as an immediate interlude
    // without wiping the user's curated cross-folder playlist!
    if (mode === "custom" && tracks.length > 0) {
      if (trackById.has(targetTrack.id)) {
        setCurrentTrackInternal(targetTrack.id);
        notify();
        return { track: trackById.get(targetTrack.id), inserted: false, protectedQueue: true };
      }

      const anchorIdx = tracks.findIndex((t) => t.id === currentId);
      const insertAt = anchorIdx >= 0 ? anchorIdx + 1 : tracks.length;
      tracks.splice(insertAt, 0, targetTrack);
      trackById.set(targetTrack.id, targetTrack);

      if (playOrder === "shuffle") {
        reconcileShuffleOrder();
        // Move the interlude directly after currentId in shuffleOrder so Next returns to the queue seamlessly
        shuffleOrder = shuffleOrder.filter((id) => id !== targetTrack.id);
        const sAnchor = shuffleOrder.indexOf(currentId);
        const sInsert = sAnchor >= 0 ? sAnchor + 1 : shuffleOrder.length;
        shuffleOrder.splice(sInsert, 0, targetTrack.id);
      }

      setCurrentTrackInternal(targetTrack.id);
      notify();
      return { track: targetTrack, inserted: true, protectedQueue: true };
    }

    // Context Follow Mode: initialize sliding window around current view
    cancelPendingFetches();
    userExcludedIds.clear();
    evictOnLeaveId = "";
    mode = "context";

    const pageCandidates = [];
    const seen = new Set();
    for (const item of visibleEntries || []) {
      if (!isPlayableAudioEntry(item, { isLocalMode: local })) continue;
      const norm = normalizePlaylistTrack(item, { resolveFolderLabel });
      if (norm && !seen.has(norm.id)) {
        seen.add(norm.id);
        pageCandidates.push(norm);
      }
    }
    if (!seen.has(targetTrack.id)) {
      pageCandidates.unshift(targetTrack);
    }

    tracks = pageCandidates;
    rebuildTrackMap();
    currentId = targetTrack.id;

    const pageOffset = Math.max(0, Number(sourceDescriptor?.pageOffset) || 0);
    const rawCount = Number.isFinite(sourceDescriptor?.rawPageCount)
      ? Number(sourceDescriptor.rawPageCount)
      : (Array.isArray(visibleEntries) ? visibleEntries.length : tracks.length);
    const rawAudioInPage = Array.isArray(visibleEntries)
      ? visibleEntries.filter((item) => isAudioEntry(item)).length
      : tracks.length;
    const viewFileType = String(sourceDescriptor?.fileType || "");
    const queryAudioOnly = viewFileType === "audio" || pageOffset === 0;
    const initialHeadOffset = viewFileType === "audio" ? pageOffset : (queryAudioOnly ? 0 : pageOffset);
    const initialTailOffset = queryAudioOnly
      ? initialHeadOffset + Math.max(0, viewFileType === "audio" ? rawCount : rawAudioInPage)
      : pageOffset + Math.max(0, rawCount);

    contextSource = sourceDescriptor
      ? {
          scope: sourceDescriptor.scope || "admin",
          parentId: sourceDescriptor.parentId ?? null,
          folderCode: sourceDescriptor.folderCode ?? null,
          query: String(sourceDescriptor.query || ""),
          tag: String(sourceDescriptor.tag || ""),
          fileType: viewFileType,
          queryAudioOnly,
          sort: String(sourceDescriptor.sort || "created-desc"),
          recursive: Boolean(sourceDescriptor.recursive),
          headOffset: initialHeadOffset,
          tailOffset: initialTailOffset,
          hasMoreTail: Boolean(sourceDescriptor.hasMore),
          watermarkSeq: Number(sourceDescriptor.headSeq) || 0,
          offsetDrifted: false,
          indexingAll: false
        }
      : null;

    if (playOrder === "shuffle") {
      shuffleOrder = buildFisherYatesShuffle(tracks.map((t) => t.id), currentId, rng);
    } else {
      shuffleOrder = [];
    }

    notify();
    checkBoundaryPrefetch();
    return { track: trackById.get(currentId), inserted: false, protectedQueue: false };
  }

  function playNext(entry) {
    const local = Boolean(isLocalMode());
    if (!isPlayableAudioEntry(entry, { isLocalMode: local })) return null;
    const track = normalizePlaylistTrack(entry, { resolveFolderLabel });
    if (!track) return null;

    cancelPendingFetches();
    contextSource = null;
    userExcludedIds.clear();
    evictOnLeaveId = "";
    mode = "custom";
    consecutiveFailures = 0;

    if (tracks.length === 0) {
      tracks = [track];
      rebuildTrackMap();
      currentId = track.id;
      if (playOrder === "shuffle") shuffleOrder = [track.id];
      notify();
      return { track, startedNew: true };
    }

    if (track.id === currentId) {
      notify();
      return { track: trackById.get(track.id), startedNew: false, alreadyCurrent: true };
    }

    if (trackById.has(track.id)) {
      tracks = tracks.filter((t) => t.id !== track.id);
    }
    const curIdx = tracks.findIndex((t) => t.id === currentId);
    const insertIdx = curIdx >= 0 ? curIdx + 1 : tracks.length;
    tracks.splice(insertIdx, 0, track);
    rebuildTrackMap();

    if (playOrder === "shuffle") {
      reconcileShuffleOrder();
      shuffleOrder = shuffleOrder.filter((id) => id !== track.id);
      const sCur = shuffleOrder.indexOf(currentId);
      const sInsert = sCur >= 0 ? sCur + 1 : shuffleOrder.length;
      shuffleOrder.splice(sInsert, 0, track.id);
    }

    if (!currentId) currentId = track.id;
    notify();
    return { track, startedNew: false };
  }

  function enqueue(entries, { replace = false, sortNatural = false, rootFolderId = null, folderMap = null } = {}) {
    const local = Boolean(isLocalMode());
    const { playable, skippedClientOnly, skippedNonAudio } = classifyAudioCandidates(entries, {
      isLocalMode: local,
      resolveFolderLabel
    });
    const orderedPlayable = sortNatural
      ? sortTracksNaturallyByPath(playable, { rootFolderId, folderMap })
      : playable;

    if (!orderedPlayable.length) {
      return {
        addedCount: 0,
        duplicateCount: 0,
        skippedClientOnly,
        skippedNonAudio,
        totalCount: tracks.length,
        firstAddedTrack: null
      };
    }

    cancelPendingFetches();
    contextSource = null;
    userExcludedIds.clear();
    evictOnLeaveId = "";
    mode = "custom";
    consecutiveFailures = 0;

    if (replace) {
      const deduped = [];
      const seen = new Set();
      for (const t of orderedPlayable) {
        if (!seen.has(t.id)) {
          seen.add(t.id);
          deduped.push(t);
        }
      }
      tracks = deduped;
      rebuildTrackMap();
      currentId = tracks[0]?.id || "";
      if (playOrder === "shuffle") {
        shuffleOrder = buildFisherYatesShuffle(tracks.map((t) => t.id), "", rng);
        currentId = shuffleOrder[0] || "";
      } else {
        shuffleOrder = [];
      }
      notify();
      return {
        addedCount: tracks.length,
        duplicateCount: orderedPlayable.length - tracks.length,
        skippedClientOnly,
        skippedNonAudio,
        totalCount: tracks.length,
        firstAddedTrack: currentId ? trackById.get(currentId) : null
      };
    }

    let addedCount = 0;
    let duplicateCount = 0;
    let firstAddedTrack = null;
    const addedIds = [];

    for (const t of orderedPlayable) {
      if (trackById.has(t.id)) {
        duplicateCount += 1;
        continue;
      }
      tracks.push(t);
      trackById.set(t.id, t);
      addedIds.push(t.id);
      if (!firstAddedTrack) firstAddedTrack = t;
      addedCount += 1;
    }

    const wasEmpty = !currentId && tracks.length > 0;
    if (wasEmpty) {
      currentId = tracks[0].id;
    }
    if (playOrder === "shuffle") {
      if (wasEmpty) {
        shuffleOrder = buildFisherYatesShuffle(tracks.map((t) => t.id), currentId, rng);
      } else if (addedIds.length > 0) {
        reconcileShuffleOrder();
      }
    }

    if (addedCount > 0 || wasEmpty) {
      notify();
    }
    return {
      addedCount,
      duplicateCount,
      skippedClientOnly,
      skippedNonAudio,
      totalCount: tracks.length,
      firstAddedTrack,
      startedNew: wasEmpty
    };
  }

  function selectTrack(trackId) {
    if (!trackId || !trackById.has(trackId)) return null;
    consecutiveFailures = 0;
    setCurrentTrackInternal(trackId);
    notify();
    checkBoundaryPrefetch();
    return trackById.get(currentId) || null;
  }

  async function resolveNextTrack({ trigger = "user" } = {}) {
    if (!tracks.length || !currentId) return { track: null, endedAll: true };

    if (trigger === "ended" && playOrder === "one") {
      const cur = trackById.get(currentId) || null;
      return { track: cur, replayOne: true };
    }

    let order = getOrderedIds();
    let idx = order.indexOf(currentId);
    if (idx < 0) {
      setCurrentTrackInternal(order[0] || "");
      notify();
      return { track: trackById.get(currentId) || null };
    }

    if (idx + 1 < order.length) {
      const nextId = order[idx + 1];
      setCurrentTrackInternal(nextId);
      notify();
      checkBoundaryPrefetch();
      return { track: trackById.get(currentId) || null };
    }

    // Reached end of currently loaded window — try sliding-window tail fetch first in context mode
    if (mode === "context" && contextSource?.hasMoreTail) {
      await fetchMoreTail();
      order = getOrderedIds();
      idx = order.indexOf(currentId);
      if (idx >= 0 && idx + 1 < order.length) {
        const nextId = order[idx + 1];
        setCurrentTrackInternal(nextId);
        notify();
        checkBoundaryPrefetch();
        return { track: trackById.get(currentId) || null };
      }
    }

    // Truly at the end of the source
    if (playOrder === "sequential" && trigger === "ended") {
      return { track: null, endedAll: true };
    }
    if (playOrder === "sequential" && trigger === "user") {
      return { track: null, endedAll: true };
    }

    // Wrap-around for "loop", "shuffle", or manual Next in "one"
    if (mode === "context" && contextSource && contextSource.headOffset > 0) {
      await ensureHeadLoadedFromZero();
    }

    const prevLastId = currentId;
    if (playOrder === "shuffle" && tracks.length > 1) {
      const allIds = tracks.map((t) => t.id);
      let reshuffled = buildFisherYatesShuffle(allIds, "", rng);
      if (reshuffled[0] === prevLastId && reshuffled.length > 1) {
        const swapIdx = 1 + Math.floor(rng() * (reshuffled.length - 1));
        const tmp = reshuffled[0];
        reshuffled[0] = reshuffled[swapIdx];
        reshuffled[swapIdx] = tmp;
      }
      shuffleOrder = reshuffled;
    }

    order = getOrderedIds();
    const wrapId = order[0] || "";
    setCurrentTrackInternal(wrapId);
    notify();
    checkBoundaryPrefetch();
    return { track: trackById.get(currentId) || null, wrapped: true };
  }

  async function resolvePrevTrack() {
    if (!tracks.length || !currentId) return { track: null };

    let order = getOrderedIds();
    let idx = order.indexOf(currentId);
    if (idx > 0) {
      const prevId = order[idx - 1];
      setCurrentTrackInternal(prevId);
      notify();
      checkBoundaryPrefetch();
      return { track: trackById.get(currentId) || null };
    }

    // At index 0: if started from a middle page (headOffset > 0), lazy-prepend previous page!
    if (mode === "context" && contextSource && contextSource.headOffset > 0) {
      await fetchMoreHead();
      order = getOrderedIds();
      idx = order.indexOf(currentId);
      if (idx > 0) {
        const prevId = order[idx - 1];
        setCurrentTrackInternal(prevId);
        notify();
        checkBoundaryPrefetch();
        return { track: trackById.get(currentId) || null };
      }
    }

    const canWrapBackward =
      (playOrder === "loop" || playOrder === "shuffle") &&
      (mode !== "context" || !contextSource?.hasMoreTail) &&
      order.length > 1;
    if (canWrapBackward) {
      const lastId = order[order.length - 1];
      setCurrentTrackInternal(lastId);
      notify();
      return { track: trackById.get(currentId) || null, wrapped: true };
    }

    return { track: trackById.get(currentId) || null, restartCurrent: true };
  }

  function setPlayOrder(nextOrder) {
    if (!isValidPlayOrder(nextOrder) || nextOrder === playOrder) return playOrder;
    playOrder = nextOrder;
    if (playOrder === "shuffle") {
      shuffleOrder = buildFisherYatesShuffle(tracks.map((t) => t.id), currentId, rng);
      if (mode === "context" && contextSource && (contextSource.headOffset > 0 || contextSource.hasMoreTail)) {
        void ensureFullContextIndexedForShuffle();
      }
    } else {
      shuffleOrder = [];
      checkBoundaryPrefetch();
    }
    notify();
    return playOrder;
  }

  function cyclePlayOrder() {
    const idx = PLAY_ORDERS.indexOf(playOrder);
    return setPlayOrder(PLAY_ORDERS[(idx + 1) % PLAY_ORDERS.length]);
  }

  function removeTrack(trackId) {
    if (!trackId || !trackById.has(trackId)) {
      return { removed: false, currentRemoved: false, nextTrack: trackById.get(currentId) || null };
    }
    const orderBefore = getOrderedIds();
    const posInOrder = orderBefore.indexOf(trackId);
    const wasCurrent = trackId === currentId;

    if (mode === "context") {
      userExcludedIds.add(trackId);
    }
    if (evictOnLeaveId === trackId) {
      evictOnLeaveId = "";
    }

    tracks = tracks.filter((t) => t.id !== trackId);
    trackById.delete(trackId);
    if (playOrder === "shuffle") {
      shuffleOrder = shuffleOrder.filter((id) => id !== trackId);
    }

    if (!tracks.length) {
      currentId = "";
      notify();
      return { removed: true, currentRemoved: wasCurrent, nextTrack: null };
    }

    if (wasCurrent) {
      const orderAfter = getOrderedIds();
      const nextPos = Math.min(orderAfter.length - 1, Math.max(0, posInOrder));
      currentId = orderAfter[nextPos] || orderAfter[0] || "";
      checkBoundaryPrefetch();
    }
    notify();
    return {
      removed: true,
      currentRemoved: wasCurrent,
      nextTrack: currentId ? (trackById.get(currentId) || null) : null
    };
  }

  function reorderTrack(fromDisplayIndex, toDisplayIndex) {
    const listLen = playOrder === "shuffle" ? getOrderedIds().length : tracks.length;
    if (
      fromDisplayIndex < 0 ||
      toDisplayIndex < 0 ||
      fromDisplayIndex >= listLen ||
      toDisplayIndex >= listLen ||
      fromDisplayIndex === toDisplayIndex
    ) {
      return false;
    }

    cancelPendingFetches();
    contextSource = null;
    userExcludedIds.clear();
    evictOnLeaveId = "";
    mode = "custom";

    if (playOrder === "shuffle") {
      reconcileShuffleOrder();
      const [movedId] = shuffleOrder.splice(fromDisplayIndex, 1);
      shuffleOrder.splice(toDisplayIndex, 0, movedId);
    } else {
      const [movedTrack] = tracks.splice(fromDisplayIndex, 1);
      tracks.splice(toDisplayIndex, 0, movedTrack);
    }
    notify();
    return true;
  }

  function clear() {
    cancelPendingFetches();
    tracks = [];
    trackById.clear();
    shuffleOrder = [];
    currentId = "";
    evictOnLeaveId = "";
    mode = "context";
    contextSource = null;
    userExcludedIds.clear();
    suspendedByVideo = false;
    consecutiveFailures = 0;
    notify();
  }

  // ==========================================================================
  // Real-Time Directory Mutation Synchronization (Rename / Delete / Move / Add)
  // ==========================================================================

  function syncEntriesUpdated(updatedEntries) {
    if (!Array.isArray(updatedEntries) || !updatedEntries.length || !tracks.length) {
      return { updatedCount: 0, currentUpdated: false };
    }
    let updatedCount = 0;
    let currentUpdated = false;
    for (const raw of updatedEntries) {
      if (!raw?.id || !trackById.has(raw.id)) continue;
      const existing = trackById.get(raw.id);
      const merged = normalizePlaylistTrack(
        { ...existing, ...raw },
        { resolveFolderLabel }
      );
      if (!merged) continue;
      const idx = tracks.findIndex((t) => t.id === merged.id);
      if (idx >= 0) {
        tracks[idx] = merged;
        trackById.set(merged.id, merged);
        updatedCount += 1;
        if (merged.id === currentId) currentUpdated = true;
      }
    }
    if (updatedCount > 0) notify();
    return { updatedCount, currentUpdated };
  }

  function syncEntriesRemoved({ entryIds = [], folderIds = [], isParentRemoved = null } = {}) {
    if (!tracks.length) {
      return { removedCount: 0, currentRemoved: false, nextTrack: null };
    }
    const idSet = new Set((entryIds || []).map(String));
    const folderSet = new Set((folderIds || []).map(String));
    const shouldRemove = (t) => {
      if (idSet.has(t.id)) return true;
      if (t.parent_id && folderSet.has(t.parent_id)) return true;
      if (typeof isParentRemoved === "function" && t.parent_id && isParentRemoved(t.parent_id)) return true;
      return false;
    };

    const orderBefore = getOrderedIds();
    const curOrderIdx = orderBefore.indexOf(currentId);
    let removedCount = 0;
    let currentRemoved = false;

    const survivors = [];
    for (const t of tracks) {
      if (shouldRemove(t)) {
        removedCount += 1;
        if (t.id === currentId) currentRemoved = true;
        if (t.id === evictOnLeaveId) evictOnLeaveId = "";
      } else {
        survivors.push(t);
      }
    }

    if (removedCount === 0) {
      return { removedCount: 0, currentRemoved: false, nextTrack: trackById.get(currentId) || null };
    }

    tracks = survivors;
    rebuildTrackMap();
    if (playOrder === "shuffle") {
      shuffleOrder = shuffleOrder.filter((id) => trackById.has(id));
    }
    if (contextSource) {
      contextSource.offsetDrifted = true;
      contextSource.tailOffset = Math.max(contextSource.headOffset, contextSource.tailOffset - removedCount);
    }

    if (!tracks.length) {
      currentId = "";
      notify();
      return { removedCount, currentRemoved, nextTrack: null };
    }

    if (currentRemoved) {
      const orderAfter = getOrderedIds();
      let picked = "";
      for (let i = Math.max(0, curOrderIdx); i < orderBefore.length; i += 1) {
        if (trackById.has(orderBefore[i])) {
          picked = orderBefore[i];
          break;
        }
      }
      if (!picked) picked = orderAfter[0] || "";
      currentId = picked;
      checkBoundaryPrefetch();
    }

    notify();
    return {
      removedCount,
      currentRemoved,
      nextTrack: currentId ? (trackById.get(currentId) || null) : null
    };
  }

  function matchesCurrentContextScope(entry) {
    if (!contextSource || !entry) return false;
    const entryParent = entry.parent_id ?? null;
    if (!contextSource.recursive) {
      if ((entryParent || null) !== (contextSource.parentId || null)) return false;
    } else if (contextSource.parentId) {
      if (entryParent !== contextSource.parentId) {
        if (typeof isFolderInScope === "function") {
          if (!isFolderInScope(entryParent, contextSource.parentId)) return false;
        } else {
          return false;
        }
      }
    }
    if (contextSource.query) {
      const qLower = contextSource.query.toLowerCase();
      if (!String(entry.name || "").toLowerCase().includes(qLower)) return false;
    }
    if (contextSource.tag) {
      const tags = Array.isArray(entry.tags) ? entry.tags : [];
      if (!tags.includes(contextSource.tag)) return false;
    }
    return true;
  }

  function syncEntriesMoved({ entries = [], targetParentId = null } = {}) {
    if (!Array.isArray(entries) || !entries.length || !tracks.length) {
      return { updatedCount: 0, removedCount: 0 };
    }
    const movedIds = new Set(entries.map((e) => String(e?.id || e)).filter(Boolean));
    let updatedCount = 0;
    let removedCount = 0;

    if (mode === "custom") {
      const nextFolderLabel = resolveFolderLabel(targetParentId) || "";
      for (let i = 0; i < tracks.length; i += 1) {
        if (!movedIds.has(tracks[i].id)) continue;
        const updated = {
          ...tracks[i],
          parent_id: targetParentId,
          folderLabel: nextFolderLabel
        };
        tracks[i] = updated;
        trackById.set(updated.id, updated);
        updatedCount += 1;
      }
      if (updatedCount > 0) notify();
      return { updatedCount, removedCount: 0 };
    }

    // Context mode: keep if still in contextSource scope, otherwise evict (deferring if currently playing!)
    const survivors = [];
    for (const t of tracks) {
      if (!movedIds.has(t.id)) {
        survivors.push(t);
        continue;
      }
      const candidate = { ...t, parent_id: targetParentId, folderLabel: resolveFolderLabel(targetParentId) || "" };
      if (matchesCurrentContextScope(candidate)) {
        survivors.push(candidate);
        trackById.set(candidate.id, candidate);
        updatedCount += 1;
      } else if (t.id === currentId) {
        // Let the currently playing song finish smoothly, then evict on track change!
        survivors.push(candidate);
        trackById.set(candidate.id, candidate);
        evictOnLeaveId = t.id;
        removedCount += 1;
      } else {
        removedCount += 1;
      }
    }

    if (removedCount > 0 || updatedCount > 0) {
      tracks = survivors;
      rebuildTrackMap();
      if (playOrder === "shuffle") {
        shuffleOrder = shuffleOrder.filter((id) => trackById.has(id));
      }
      if (contextSource && removedCount > 0) {
        contextSource.offsetDrifted = true;
        contextSource.tailOffset = Math.max(contextSource.headOffset, contextSource.tailOffset - removedCount);
      }
      notify();
    }
    return { updatedCount, removedCount };
  }

  function syncEntriesAdded(addedEntries) {
    if (mode !== "context" || !contextSource || !Array.isArray(addedEntries) || !addedEntries.length) {
      return { addedCount: 0 };
    }
    const local = Boolean(isLocalMode());
    let addedCount = 0;
    const addedIds = [];

    for (const raw of addedEntries) {
      if (!isPlayableAudioEntry(raw, { isLocalMode: local })) continue;
      const id = String(raw.id);
      if (trackById.has(id) || userExcludedIds.has(id)) continue;
      if (!matchesCurrentContextScope(raw)) continue;

      const norm = normalizePlaylistTrack(raw, { resolveFolderLabel });
      if (!norm) continue;

      // Insert into active window maintaining contextSource.sort order
      if (contextSource.sort === "created-asc" && contextSource.hasMoreTail) {
        // Belongs beyond the currently loaded tail window; lazy tail fetch will pick it up naturally
        continue;
      }
      let insertAt = tracks.length;
      for (let i = 0; i < tracks.length; i += 1) {
        if (compareTracksBySort(norm, tracks[i], contextSource.sort) < 0) {
          insertAt = i;
          break;
        }
      }
      tracks.splice(insertAt, 0, norm);
      trackById.set(norm.id, norm);
      addedIds.push(norm.id);
      addedCount += 1;
    }

    if (addedCount > 0) {
      contextSource.tailOffset += addedCount;
      contextSource.offsetDrifted = true;
      if (playOrder === "shuffle") {
        shuffleOrder.push(...buildFisherYatesShuffle(addedIds, "", rng));
      }
      notify();
    }
    return { addedCount };
  }

  function reconcileScopeAndFolderLabels() {
    if (!tracks.length) return { updatedCount: 0, removedCount: 0 };
    let updatedCount = 0;
    let removedCount = 0;

    if (mode === "custom") {
      for (let i = 0; i < tracks.length; i += 1) {
        const nextLabel = String(resolveFolderLabel(tracks[i].parent_id) || "");
        if (nextLabel !== tracks[i].folderLabel) {
          const updated = { ...tracks[i], folderLabel: nextLabel };
          tracks[i] = updated;
          trackById.set(updated.id, updated);
          updatedCount += 1;
        }
      }
      if (updatedCount > 0) notify();
      return { updatedCount, removedCount: 0 };
    }

    const survivors = [];
    for (const t of tracks) {
      const nextLabel = String(resolveFolderLabel(t.parent_id) || "");
      const candidate = nextLabel !== t.folderLabel ? { ...t, folderLabel: nextLabel } : t;
      if (matchesCurrentContextScope(candidate)) {
        survivors.push(candidate);
        if (candidate !== t) {
          trackById.set(candidate.id, candidate);
          updatedCount += 1;
        }
      } else if (t.id === currentId) {
        survivors.push(candidate);
        trackById.set(candidate.id, candidate);
        evictOnLeaveId = t.id;
        removedCount += 1;
      } else {
        removedCount += 1;
      }
    }

    if (updatedCount > 0 || removedCount > 0) {
      tracks = survivors;
      rebuildTrackMap();
      if (playOrder === "shuffle") {
        shuffleOrder = shuffleOrder.filter((id) => trackById.has(id));
      }
      if (contextSource && removedCount > 0) {
        contextSource.offsetDrifted = true;
        contextSource.tailOffset = Math.max(contextSource.headOffset, contextSource.tailOffset - removedCount);
      }
      notify();
    }
    return { updatedCount, removedCount };
  }

  async function reconcileContextWatermark(nextHeadSeq) {
    if (mode !== "context" || !contextSource || typeof fetchContextPage !== "function" || !tracks.length) {
      return { changed: false, currentRemoved: false, nextTrack: trackById.get(currentId) || null };
    }
    const seq = Number(nextHeadSeq) || 0;
    if (!seq) {
      return { changed: false, currentRemoved: false, nextTrack: trackById.get(currentId) || null };
    }
    if (!contextSource.watermarkSeq) {
      contextSource.watermarkSeq = seq;
      return { changed: false, currentRemoved: false, nextTrack: trackById.get(currentId) || null };
    }
    if (seq <= contextSource.watermarkSeq) {
      return { changed: false, currentRemoved: false, nextTrack: trackById.get(currentId) || null };
    }
    contextSource.watermarkSeq = seq;

    const expectedEpoch = sourceEpoch;
    const signal = ensureAbortSignal();
    const scanStart = contextSource.headOffset;
    const targetSpan = Math.max(
      pageSize,
      Math.min(
        Math.max(pageSize, contextSource.tailOffset - scanStart + pageSize),
        Math.max(bulkPageSize, tracks.length + pageSize)
      )
    );

    const freshRaw = [];
    let cursor = scanStart;
    let lastHasMore = false;
    try {
      while (cursor - scanStart < targetSpan && expectedEpoch === sourceEpoch && mode === "context" && contextSource) {
        const step = Math.min(bulkPageSize, targetSpan - (cursor - scanStart));
        const res = await fetchContextPage({
          source: { ...contextSource },
          offset: cursor,
          limit: step,
          signal
        });
        if (expectedEpoch !== sourceEpoch || mode !== "context" || !contextSource) {
          return { changed: false, currentRemoved: false, nextTrack: trackById.get(currentId) || null };
        }
        const raw = Array.isArray(res?.entries) ? res.entries : [];
        if (Number(res?.headSeq) > contextSource.watermarkSeq) {
          contextSource.watermarkSeq = Number(res.headSeq);
        }
        freshRaw.push(...raw);
        cursor += raw.length;
        lastHasMore = Boolean(res?.hasMore) && raw.length > 0;
        if (!lastHasMore) break;
      }
    } catch {
      return { changed: false, currentRemoved: false, nextTrack: trackById.get(currentId) || null };
    }

    if (expectedEpoch !== sourceEpoch || mode !== "context" || !contextSource) {
      return { changed: false, currentRemoved: false, nextTrack: trackById.get(currentId) || null };
    }

    const freshCandidates = normalizeList(freshRaw);
    const reachedFullSource = scanStart === 0 && !lastHasMore;

    if (reachedFullSource) {
      const orderBefore = getOrderedIds();
      const curOrderIdx = orderBefore.indexOf(currentId);
      const mergedTracks = [];
      const seen = new Set();
      for (const ft of freshCandidates) {
        if (seen.has(ft.id)) continue;
        seen.add(ft.id);
        const prev = trackById.get(ft.id);
        if (prev?.mediaMeta && !ft.mediaMeta) {
          mergedTracks.push({ ...ft, mediaMeta: prev.mediaMeta, storage_meta: prev.storage_meta });
        } else {
          mergedTracks.push(ft);
        }
      }
      if (evictOnLeaveId && evictOnLeaveId === currentId && !seen.has(currentId) && trackById.has(currentId)) {
        mergedTracks.push(trackById.get(currentId));
        seen.add(currentId);
      }

      const prevSig = tracks.map((t) => `${t.id}:${t.name}`).join("|");
      const nextSig = mergedTracks.map((t) => `${t.id}:${t.name}`).join("|");
      const currentRemoved = Boolean(currentId && !seen.has(currentId));

      tracks = mergedTracks;
      rebuildTrackMap();
      contextSource.headOffset = 0;
      contextSource.tailOffset = cursor;
      contextSource.hasMoreTail = false;
      contextSource.offsetDrifted = false;

      if (!tracks.length) {
        currentId = "";
        shuffleOrder = [];
        notify();
        return { changed: true, currentRemoved, nextTrack: null };
      }

      if (playOrder === "shuffle") {
        reconcileShuffleOrder();
      }
      if (currentRemoved) {
        let picked = "";
        for (let i = Math.max(0, curOrderIdx); i < orderBefore.length; i += 1) {
          if (trackById.has(orderBefore[i])) {
            picked = orderBefore[i];
            break;
          }
        }
        if (!picked) picked = getOrderedIds()[0] || "";
        currentId = picked;
      }
      const changed = prevSig !== nextSig || currentRemoved;
      if (changed) notify();
      return {
        changed,
        currentRemoved,
        nextTrack: currentId ? (trackById.get(currentId) || null) : null
      };
    }

    // Partial window reconciliation on very large (>200 tracks) folders
    const upd = syncEntriesUpdated(freshCandidates);
    const add = syncEntriesAdded(freshCandidates);
    contextSource.offsetDrifted = true;
    return {
      changed: upd.updatedCount > 0 || add.addedCount > 0,
      currentRemoved: false,
      nextTrack: trackById.get(currentId) || null
    };
  }

  function recordPlaybackSuccess() {
    if (consecutiveFailures !== 0) {
      consecutiveFailures = 0;
      notify();
    }
  }

  async function recordPlaybackFailure(failedTrackId) {
    consecutiveFailures += 1;
    const targetId = failedTrackId || currentId;
    if (consecutiveFailures >= maxConsecutiveFailures) {
      if (targetId && trackById.has(targetId)) {
        removeTrack(targetId);
      } else {
        notify();
      }
      return { circuitBroken: true, failures: consecutiveFailures, nextTrack: null };
    }
    if (targetId && trackById.has(targetId)) {
      const wasCur = targetId === currentId;
      const res = removeTrack(targetId);
      if (wasCur) {
        return { circuitBroken: false, failures: consecutiveFailures, nextTrack: res.nextTrack };
      }
    }
    const nextRes = await resolveNextTrack({ trigger: "ended" });
    return { circuitBroken: false, failures: consecutiveFailures, nextTrack: nextRes.track };
  }

  function setSuspendedByVideo(suspended) {
    const next = Boolean(suspended && tracks.length > 0);
    if (suspendedByVideo === next) return;
    suspendedByVideo = next;
    notify();
  }

  function serializeForStorage(maxTracks = 500) {
    if (!tracks.length) return null;
    let savedTracks = tracks;
    if (tracks.length > maxTracks) {
      const curIdx = Math.max(0, tracks.findIndex((t) => t.id === currentId));
      const half = Math.floor(maxTracks / 2);
      const start = Math.max(0, Math.min(tracks.length - maxTracks, curIdx - half));
      savedTracks = tracks.slice(start, start + maxTracks);
    }
    return {
      v: 1,
      mode,
      playOrder,
      currentId,
      tracks: savedTracks,
      contextSource: mode === "context" && contextSource
        ? {
            scope: contextSource.scope,
            parentId: contextSource.parentId,
            folderCode: contextSource.folderCode,
            query: contextSource.query,
            tag: contextSource.tag,
            fileType: contextSource.fileType || "",
            queryAudioOnly: contextSource.queryAudioOnly !== false,
            sort: contextSource.sort,
            recursive: contextSource.recursive,
            headOffset: contextSource.headOffset,
            tailOffset: contextSource.tailOffset,
            hasMoreTail: contextSource.hasMoreTail,
            watermarkSeq: contextSource.watermarkSeq
          }
        : null
    };
  }

  function hydrateFromStorage(payload) {
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.tracks) || !payload.tracks.length) {
      return false;
    }
    const local = Boolean(isLocalMode());
    const valid = [];
    const seen = new Set();
    for (const raw of payload.tracks) {
      if (!isPlayableAudioEntry(raw, { isLocalMode: local })) continue;
      const norm = normalizePlaylistTrack(raw, { resolveFolderLabel: null });
      if (norm && !seen.has(norm.id)) {
        seen.add(norm.id);
        valid.push(norm);
      }
    }
    if (!valid.length) return false;

    cancelPendingFetches();
    userExcludedIds.clear();
    evictOnLeaveId = "";
    consecutiveFailures = 0;
    suspendedByVideo = false;

    mode = payload.mode === "custom" ? "custom" : "context";
    playOrder = isValidPlayOrder(payload.playOrder) ? payload.playOrder : "loop";
    tracks = valid;
    rebuildTrackMap();
    currentId = (payload.currentId && trackById.has(payload.currentId))
      ? payload.currentId
      : tracks[0].id;

    if (mode === "context" && payload.contextSource && typeof payload.contextSource === "object") {
      const cs = payload.contextSource;
      contextSource = {
        scope: cs.scope || "admin",
        parentId: cs.parentId ?? null,
        folderCode: cs.folderCode ?? null,
        query: String(cs.query || ""),
        tag: String(cs.tag || ""),
        fileType: String(cs.fileType || ""),
        queryAudioOnly: cs.queryAudioOnly !== false,
        sort: String(cs.sort || "created-desc"),
        recursive: Boolean(cs.recursive),
        headOffset: Math.max(0, Number(cs.headOffset) || 0),
        tailOffset: Math.max(0, Number(cs.tailOffset) || valid.length),
        hasMoreTail: Boolean(cs.hasMoreTail),
        watermarkSeq: Number(cs.watermarkSeq) || 0,
        offsetDrifted: true,
        indexingAll: false
      };
    } else {
      contextSource = null;
      mode = "custom";
    }

    if (playOrder === "shuffle") {
      shuffleOrder = buildFisherYatesShuffle(tracks.map((t) => t.id), currentId, rng);
    } else {
      shuffleOrder = [];
    }

    notify();
    return true;
  }

  function subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return {
    subscribe,
    getState,
    openFromView,
    playNext,
    enqueue,
    selectTrack,
    resolveNextTrack,
    resolvePrevTrack,
    fetchMoreTail,
    fetchMoreHead,
    setPlayOrder,
    cyclePlayOrder,
    removeTrack,
    reorderTrack,
    clear,
    syncEntriesUpdated,
    syncEntriesRemoved,
    syncEntriesMoved,
    syncEntriesAdded,
    reconcileScopeAndFolderLabels,
    reconcileContextWatermark,
    recordPlaybackSuccess,
    recordPlaybackFailure,
    setSuspendedByVideo,
    serializeForStorage,
    hydrateFromStorage
  };
}
