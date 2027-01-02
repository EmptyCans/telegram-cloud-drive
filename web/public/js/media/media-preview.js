import { isClientOnlyFile, isDocumentPreview, previewType } from "./media-types.js";
import { fileIcon } from "../core/file-icons.js";
import { formatEntryKind, formatEntrySize } from "../core/entry-format.js";
import { clearLocalizedValue, localizeValue } from "../core/drive-i18n.js";
import {
  createAudioPlayer,
  createImageViewer,
  createPlayOrderIcon,
  createQueueListIcon,
  createVideoPlayer,
  formatMediaDuration,
  playOrderLabelKey,
  readMediaProgress
} from "./media-controls.js";
import {
  createAudioPlaylistController,
  isPlayableAudioEntry
} from "./media-playlist.js";
import {
  formatArtistAlbum,
  formatCompactDuration,
  formatDimensionsText,
  getEntryMediaMeta,
  mergeMediaMeta,
  thumbHashToDataURL
} from "./media-meta.js";

const HINT_DISMISSED_KEY = "cloud-drive-preview-hints-dismissed";
const HINT_USES_KEY = "cloud-drive-preview-shortcut-uses";
const HINT_DISMISS_USES = 2;
const PLAYLIST_ROW_HEIGHT = 48;
const supportsPopover = typeof HTMLElement !== "undefined" && typeof HTMLElement.prototype.showPopover === "function";

function readStorage(key, kind = "local") {
  try {
    const store = kind === "session" ? sessionStorage : localStorage;
    return store.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key, value, kind = "local") {
  try {
    const store = kind === "session" ? sessionStorage : localStorage;
    store.setItem(key, value);
  } catch {}
}

function removeStorage(key, kind = "local") {
  try {
    const store = kind === "session" ? sessionStorage : localStorage;
    store.removeItem(key);
  } catch {}
}

function resolveTopModalDialog() {
  if (typeof document === "undefined") return null;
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

function makeMiniSvg(paths, size = 15, strokeWidth = 1.9) {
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

function makeMiniSolidPlay(size = 15) {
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

function makeMiniSolidPause(size = 15) {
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

function makeGripDotsIcon() {
  return makeMiniSvg([
    { tag: "circle", cx: 9, cy: 6, r: 1.15 },
    { tag: "circle", cx: 15, cy: 6, r: 1.15 },
    { tag: "circle", cx: 9, cy: 12, r: 1.15 },
    { tag: "circle", cx: 15, cy: 12, r: 1.15 },
    { tag: "circle", cx: 9, cy: 18, r: 1.15 },
    { tag: "circle", cx: 15, cy: 18, r: 1.15 }
  ], 13, 1.8);
}

export function createMediaPreview(dialog, {
  load,
  download,
  address,
  openTab,
  openClient = null,
  resolveMediaSource = null,
  resolveSidecars = null,
  fetchContextPage = null,
  getViewContext = null,
  resolveFolderLabel = () => "",
  isFolderInScope = null,
  onLargeFolderConfirm = null,
  onPlaylistNotice = null,
  playlistStorageKey = null,
  playlistStorageKind = "local",
  allowLocalTrackLoad = false,
  translate,
  isLocalMode = () => false,
  isDesktopApp = () => false
}) {
  const stage = dialog.querySelector(".media-stage");
  const title = dialog.querySelector("h2");
  const headingWrap = dialog.querySelector(".media-heading");
  let subMetaEl = headingWrap?.querySelector(".media-submeta") ?? null;
  if (headingWrap && !subMetaEl) {
    subMetaEl = document.createElement("p");
    subMetaEl.className = "media-submeta";
    subMetaEl.hidden = true;
    headingWrap.append(subMetaEl);
  }
  const details = dialog.querySelector(".media-details");
  const counter = dialog.querySelector(".media-position");
  const status = dialog.querySelector("#preview-status");
  const content = dialog.querySelector("#preview-content");
  const fileMark = dialog.querySelector(".media-file-mark");
  const hints = dialog.querySelector(".media-stage-hints");
  const previous = dialog.querySelector("[data-previous]");
  const next = dialog.querySelector("[data-next]");
  const openFull = dialog.querySelector("[data-preview-full]");
  const openFullLabel = openFull?.querySelector("span") ?? openFull;
  const openClientBtn = dialog.querySelector("[data-preview-client]");
  const downloadButton = dialog.querySelector("[data-preview-download]");

  let items = [];
  let index = 0;
  let request;
  let url;
  let activeCleanup = null;
  let activeSidecarsPromise = null;
  let fgSession = null;
  let bgSession = null;
  let suspendedAudioSession = null;
  let hydratedPausedActive = false;
  let bgPark = null;
  let miniUi = null;
  let playlistUi = null;
  let playlistOpen = false;
  let playlistAnchorEl = null;
  let isRestoringBg = false;
  let bgSwitchController = null;
  let persistTimer = 0;
  let loadTimer = 0;
  let hintHideTimer = 0;
  let keyPulseTimer = 0;
  let memoryDismissed = readStorage(HINT_DISMISSED_KEY) === "1";
  let memoryShortcutUses = Number.parseInt(readStorage(HINT_USES_KEY) ?? "0", 10) || 0;
  dialog.tabIndex = -1;

  const playlist = createAudioPlaylistController({
    isLocalMode: () => Boolean(isLocalMode()),
    resolveFolderLabel,
    isFolderInScope,
    fetchContextPage,
    onLargeFolderConfirm
  });

  function resolvedStorageKey() {
    if (!playlistStorageKey) return "";
    return typeof playlistStorageKey === "function" ? String(playlistStorageKey() || "") : String(playlistStorageKey);
  }

  function persistPlaylistNow() {
    clearTimeout(persistTimer);
    persistTimer = 0;
    const key = resolvedStorageKey();
    if (!key) return;
    const hasLiveOrHydratedAudio =
      fgSession?.kind === "audio" ||
      bgSession?.kind === "audio" ||
      Boolean(suspendedAudioSession) ||
      hydratedPausedActive;
    if (!hasLiveOrHydratedAudio) {
      removeStorage(key, playlistStorageKind);
      return;
    }
    const serialized = playlist.serializeForStorage(500);
    if (!serialized) {
      removeStorage(key, playlistStorageKind);
      return;
    }
    writeStorage(key, JSON.stringify(serialized), playlistStorageKind);
  }

  function schedulePersistPlaylist() {
    if (!resolvedStorageKey() || persistTimer) return;
    persistTimer = setTimeout(persistPlaylistNow, 260);
  }

  function clearPersistedPlaylist() {
    clearTimeout(persistTimer);
    persistTimer = 0;
    const key = resolvedStorageKey();
    if (key) removeStorage(key, playlistStorageKind);
  }

  function ensureBgPark() {
    if (bgPark && bgPark.isConnected) return bgPark;
    bgPark = document.createElement("div");
    bgPark.className = "tcd-bg-media-park";
    bgPark.setAttribute("aria-hidden", "true");
    document.body.append(bgPark);
    return bgPark;
  }

  function destroySession(sess) {
    if (!sess || sess.destroyed) return;
    sess.destroyed = true;
    sess.abortController?.abort();
    sess.unbindMediaEvents?.();
    sess.player?.destroy?.();
    sess.player?.element?.remove?.();
    if (sess.objectUrl) {
      URL.revokeObjectURL(sess.objectUrl);
      sess.objectUrl = "";
    }
  }

  function destroySuspendedAudioSession() {
    if (!suspendedAudioSession) return;
    const prev = suspendedAudioSession;
    suspendedAudioSession = null;
    destroySession(prev);
  }

  function suspendAudioForVideo() {
    let stashed = false;
    if (bgSession && bgSession.kind === "audio" && !bgSession.destroyed) {
      bgSession.mediaEl?.pause?.();
      destroySuspendedAudioSession();
      suspendedAudioSession = bgSession;
      bgSession = null;
      clearMediaSessionMetadata();
      stashed = true;
    } else if (fgSession && fgSession.kind === "audio" && !fgSession.destroyed) {
      const plState = playlist.getState();
      const shouldKeep = (!fgSession.mediaEl.paused && !fgSession.mediaEl.ended) || plState.mode === "custom";
      if (shouldKeep) {
        fgSession.mediaEl?.pause?.();
        ensureBgPark().append(fgSession.player.element);
        destroySuspendedAudioSession();
        suspendedAudioSession = fgSession;
        fgSession = null;
        stashed = true;
      }
    } else if (hydratedPausedActive && playlist.getState().totalLoaded > 0) {
      stashed = true;
    }

    if (stashed) {
      setPlaylistOpen(false);
      playlist.setSuspendedByVideo(true);
      hideMiniPlayer();
      persistPlaylistNow();
    }
  }

  function resumeSuspendedAudioIfIdle() {
    if (fgSession || bgSession) return;
    if (!suspendedAudioSession && !(hydratedPausedActive && playlist.getState().suspendedByVideo)) {
      return;
    }
    playlist.setSuspendedByVideo(false);
    if (suspendedAudioSession && !suspendedAudioSession.destroyed) {
      bgSession = suspendedAudioSession;
      suspendedAudioSession = null;
    }
    syncMiniPlayerUI();
    syncMediaSessionMetadata();
    persistPlaylistNow();
  }

  function isAudioCurrentlyPlaying() {
    if (fgSession?.kind === "audio" && fgSession.mediaEl && !fgSession.mediaEl.paused && !fgSession.mediaEl.ended) {
      return true;
    }
    if (bgSession?.kind === "audio" && bgSession.mediaEl && !bgSession.mediaEl.paused && !bgSession.mediaEl.ended) {
      return true;
    }
    return false;
  }

  function syncActiveAudioDeckPlaylistUI() {
    const plState = playlist.getState();
    const targetSess = fgSession?.kind === "audio"
      ? fgSession
      : (bgSession?.kind === "audio" ? bgSession : suspendedAudioSession);
    if (!targetSess?.player?.setPlaylistUI) return;
    const isModalQueueOpen = Boolean(playlistOpen && playlistAnchorEl && dialog.contains(playlistAnchorEl));
    targetSess.player.setPlaylistUI({
      playOrder: plState.playOrder,
      count: plState.totalLoaded,
      hasMore: plState.hasMoreTail,
      queueOpen: isModalQueueOpen,
      displayTitle: plState.currentTrack?.id === targetSess.item.id
        ? (plState.currentTrack.mediaMeta?.title || plState.currentTrack.name)
        : ""
    });
  }

  function clearMediaSessionMetadata() {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.metadata = null;
      for (const act of ["play", "pause", "previoustrack", "nexttrack", "seekbackward", "seekforward"]) {
        try { navigator.mediaSession.setActionHandler(act, null); } catch {}
      }
    } catch {}
  }

  function syncMediaSessionMetadata() {
    if ((!bgSession && !hydratedPausedActive) || typeof navigator === "undefined" || !("mediaSession" in navigator)) {
      return;
    }
    try {
      const plState = playlist.getState();
      const activeItem = bgSession?.item || plState.currentTrack;
      if (!activeItem) return;
      const meta = bgSession?.runtimeMeta || plState.currentTrack?.mediaMeta || getEntryMediaMeta(activeItem);
      const trackTitle = meta?.title || activeItem.name || "";
      const artist = meta?.artist || "";
      const album = meta?.album || "";
      const coverSrc = bgSession?.coverSrc || bgSession?.player?.getCoverSrc?.() || "";
      if (typeof MediaMetadata === "function") {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: trackTitle,
          artist,
          album,
          ...(coverSrc && !coverSrc.startsWith("data:") ? { artwork: [{ src: coverSrc }] } : {})
        });
      }
      navigator.mediaSession.setActionHandler("play", () => {
        if (bgSession) {
          if (bgSession.mediaEl?.paused) bgSession.player?.togglePlay?.();
        } else if (hydratedPausedActive) {
          void materializeHydratedAndPlay();
        }
      });
      navigator.mediaSession.setActionHandler("pause", () => {
        if (bgSession && !bgSession.mediaEl?.paused) bgSession.player?.togglePlay?.();
      });
      const isAudio = (bgSession?.kind || "audio") === "audio";
      try {
        navigator.mediaSession.setActionHandler(
          "previoustrack",
          isAudio && plState.hasPrev ? () => void stepAudioPlaylist(-1, "user") : null
        );
        navigator.mediaSession.setActionHandler(
          "nexttrack",
          isAudio && plState.hasNext ? () => void stepAudioPlaylist(1, "user") : null
        );
      } catch {}
    } catch {}
  }

  // ==========================================================================
  // Top-Layer Virtual-Scrolling Playlist Drawer (.tcd-playlist-popover)
  // ==========================================================================

  function ensurePlaylistPopover() {
    if (playlistUi && playlistUi.root.isConnected) return playlistUi;

    const root = document.createElement("aside");
    root.className = "tcd-playlist-popover";
    root.hidden = true;
    root.setAttribute("role", "dialog");
    if (supportsPopover) {
      root.setAttribute("popover", "manual");
    }
    localizeValue(root, () => translate("播放列表"), "@aria-label");
    for (const evt of ["pointerdown", "mousedown", "click", "dblclick"]) {
      root.addEventListener(evt, (e) => e.stopPropagation());
    }

    const head = document.createElement("div");
    head.className = "tcd-playlist-head";

    const headLeft = document.createElement("div");
    headLeft.className = "tcd-playlist-head-left";

    const modeBtn = document.createElement("button");
    modeBtn.type = "button";
    modeBtn.className = "tcd-playlist-mode-btn";
    const modeIconWrap = document.createElement("span");
    modeIconWrap.className = "tcd-playlist-mode-icon";
    const modeLabel = document.createElement("span");
    modeLabel.className = "tcd-playlist-mode-label";
    modeBtn.append(modeIconWrap, modeLabel);
    modeBtn.addEventListener("click", () => {
      playlist.cyclePlayOrder();
    });

    const countEl = document.createElement("span");
    countEl.className = "tcd-playlist-count";
    headLeft.append(modeBtn, countEl);

    const headRight = document.createElement("div");
    headRight.className = "tcd-playlist-head-right";

    const locateBtn = document.createElement("button");
    locateBtn.type = "button";
    locateBtn.className = "tcd-playlist-icon-btn";
    locateBtn.append(makeMiniSvg([
      { tag: "circle", cx: 12, cy: 12, r: 7 },
      { tag: "circle", cx: 12, cy: 12, r: 2.2 },
      "M12 2v3",
      "M12 19v3",
      "M2 12h3",
      "M19 12h3"
    ], 14.5));
    localizeValue(locateBtn, () => translate("定位当前播放"), "@aria-label");
    localizeValue(locateBtn, () => translate("定位当前播放"), "title");
    locateBtn.addEventListener("click", () => {
      scrollPlaylistToCurrent(true);
    });

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "tcd-playlist-clear-btn";
    localizeValue(clearBtn, () => translate("清空"));
    localizeValue(clearBtn, () => translate("清空播放列表"), "@aria-label");
    localizeValue(clearBtn, () => translate("清空播放列表"), "title");
    clearBtn.addEventListener("click", () => {
      clearEntireAudioPlaylist();
    });

    headRight.append(locateBtn, clearBtn);
    head.append(headLeft, headRight);

    const viewport = document.createElement("div");
    viewport.className = "tcd-playlist-viewport";

    const spacer = document.createElement("div");
    spacer.className = "tcd-playlist-spacer";
    const rowsLayer = document.createElement("div");
    rowsLayer.className = "tcd-playlist-rows";
    const dropLine = document.createElement("div");
    dropLine.className = "tcd-playlist-drop-line";
    dropLine.hidden = true;
    spacer.append(rowsLayer, dropLine);

    const emptyEl = document.createElement("p");
    emptyEl.className = "tcd-playlist-empty";
    emptyEl.hidden = true;
    localizeValue(emptyEl, () => translate("播放列表为空"));

    viewport.append(spacer, emptyEl);

    const footNote = document.createElement("div");
    footNote.className = "tcd-playlist-foot";
    footNote.hidden = true;

    root.append(head, viewport, footNote);
    document.body.append(root);

    viewport.addEventListener("scroll", () => {
      if (!playlistOpen) return;
      renderVirtualPlaylistRows(false);
      const plState = playlist.getState();
      if (plState.hasMoreTail && viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 96) {
        void playlist.fetchMoreTail();
      }
    }, { passive: true });

    playlistUi = {
      root,
      modeBtn,
      modeIconWrap,
      modeLabel,
      countEl,
      locateBtn,
      clearBtn,
      viewport,
      spacer,
      rowsLayer,
      dropLine,
      emptyEl,
      footNote,
      lastRenderSig: "",
      lastModeOrder: "",
      dragging: false
    };
    return playlistUi;
  }

  function positionPlaylistPopover() {
    if (!playlistOpen || !playlistUi) return;
    const { root } = playlistUi;
    const inModalAnchor = Boolean(playlistAnchorEl && playlistAnchorEl.isConnected && playlistAnchorEl.closest("dialog[open]"));
    if (inModalAnchor) {
      const rect = playlistAnchorEl.getBoundingClientRect();
      const popW = Math.min(420, window.innerWidth - 24);
      const left = Math.max(12, Math.min(window.innerWidth - popW - 12, rect.right - popW));
      const spaceAbove = rect.top - 20;
      const bottom = Math.max(14, window.innerHeight - rect.top + 10);
      const maxH = Math.max(200, Math.min(400, spaceAbove));
      root.classList.add("is-anchored");
      root.style.width = `${Math.round(popW)}px`;
      root.style.left = `${Math.round(left)}px`;
      root.style.bottom = `${Math.round(bottom)}px`;
      root.style.maxHeight = `${Math.round(maxH)}px`;
    } else {
      root.classList.remove("is-anchored");
      root.style.width = "";
      root.style.left = "";
      root.style.bottom = "";
      root.style.maxHeight = "";
    }
  }

  function syncPlaylistPopoverHost({ forceTop = false } = {}) {
    if (!playlistUi) return;
    const { root } = playlistUi;
    if (!playlistOpen) {
      if (supportsPopover) {
        try {
          if (root.matches(":popover-open")) root.hidePopover();
        } catch {}
      }
      root.hidden = true;
      if (root.parentElement !== document.body && document.body) {
        document.body.append(root);
      }
      return;
    }
    const desiredHost = resolveTopModalDialog() || document.body;
    const hostChanged = !root.isConnected || root.parentElement !== desiredHost;
    if (hostChanged) {
      desiredHost.append(root);
    }
    root.hidden = false;
    if (supportsPopover && (hostChanged || forceTop || !root.matches(":popover-open"))) {
      try {
        if (root.matches(":popover-open")) root.hidePopover();
        root.showPopover();
      } catch {}
    }
    positionPlaylistPopover();
  }

  function scrollPlaylistToCurrent(smooth = false) {
    if (!playlistUi || !playlistOpen) return;
    const { currentIndex } = playlist.getState();
    if (currentIndex < 0) return;
    const viewH = playlistUi.viewport.clientHeight || 312;
    const targetTop = Math.max(0, currentIndex * PLAYLIST_ROW_HEIGHT - viewH / 2 + PLAYLIST_ROW_HEIGHT / 2);
    try {
      playlistUi.viewport.scrollTo({ top: targetTop, behavior: smooth ? "smooth" : "auto" });
    } catch {
      playlistUi.viewport.scrollTop = targetTop;
    }
    renderVirtualPlaylistRows(true);
  }

  function startPlaylistRowDrag(startEvent, fromIdx, totalRows) {
    if (!playlistUi || totalRows <= 1) return;
    if (startEvent.pointerType === "mouse" && startEvent.button !== 0) return;
    startEvent.preventDefault();
    startEvent.stopPropagation();

    const { viewport, dropLine, root } = playlistUi;
    const pointerId = startEvent.pointerId;
    playlistUi.dragging = true;
    root.classList.add("is-reordering");
    let currentDropSlot = fromIdx;
    let autoScrollRaf = 0;
    let lastClientY = startEvent.clientY;

    const updateDropSlot = (clientY) => {
      const vRect = viewport.getBoundingClientRect();
      const relY = clientY - vRect.top + viewport.scrollTop;
      currentDropSlot = Math.max(0, Math.min(totalRows, Math.round(relY / PLAYLIST_ROW_HEIGHT)));
      const toIdx = currentDropSlot > fromIdx ? currentDropSlot - 1 : currentDropSlot;
      if (toIdx === fromIdx) {
        dropLine.hidden = true;
      } else {
        const lineY = Math.max(1, Math.min(totalRows * PLAYLIST_ROW_HEIGHT - 2, currentDropSlot * PLAYLIST_ROW_HEIGHT - 1));
        dropLine.style.top = `${lineY}px`;
        dropLine.hidden = false;
      }
    };

    const tickAutoScroll = () => {
      if (!playlistUi?.dragging) {
        autoScrollRaf = 0;
        return;
      }
      const vRect = viewport.getBoundingClientRect();
      const edgeZone = 28;
      let delta = 0;
      if (lastClientY < vRect.top + edgeZone) {
        delta = -Math.ceil(((vRect.top + edgeZone - lastClientY) / edgeZone) * 7);
      } else if (lastClientY > vRect.bottom - edgeZone) {
        delta = Math.ceil(((lastClientY - (vRect.bottom - edgeZone)) / edgeZone) * 7);
      }
      if (delta !== 0) {
        viewport.scrollTop = Math.max(0, viewport.scrollTop + delta);
        updateDropSlot(lastClientY);
      }
      autoScrollRaf = requestAnimationFrame(tickAutoScroll);
    };

    updateDropSlot(lastClientY);
    autoScrollRaf = requestAnimationFrame(tickAutoScroll);

    const onMove = (ev) => {
      if (ev.pointerId !== pointerId) return;
      lastClientY = ev.clientY;
      updateDropSlot(lastClientY);
    };

    const finishDrag = (ev, cancelled = false) => {
      if (ev.pointerId !== pointerId) return;
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onCancel, true);
      cancelAnimationFrame(autoScrollRaf);
      playlistUi.dragging = false;
      root.classList.remove("is-reordering");
      dropLine.hidden = true;

      if (!cancelled) {
        const toIdx = currentDropSlot > fromIdx ? currentDropSlot - 1 : currentDropSlot;
        if (toIdx !== fromIdx) {
          playlist.reorderTrack(fromIdx, toIdx);
          persistPlaylistNow();
        }
      }
      renderVirtualPlaylistRows(true);
    };
    const onUp = (ev) => finishDrag(ev, false);
    const onCancel = (ev) => finishDrag(ev, true);

    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onCancel, true);
  }

  function renderPlaylistHeader() {
    if (!playlistUi) return;
    const plState = playlist.getState();
    const labelKey = playOrderLabelKey(plState.playOrder);
    if (playlistUi.lastModeOrder !== plState.playOrder) {
      playlistUi.lastModeOrder = plState.playOrder;
      playlistUi.modeIconWrap.replaceChildren(createPlayOrderIcon(plState.playOrder, 14.5));
    }
    localizeValue(playlistUi.modeLabel, () => translate(labelKey));
    localizeValue(playlistUi.modeBtn, () => translate(labelKey), "@aria-label");
    localizeValue(playlistUi.modeBtn, () => translate(labelKey), "title");

    const countDisplay = plState.hasMoreTail ? `${plState.totalLoaded}+` : String(plState.totalLoaded);
    const scopeLabel = plState.mode === "custom" ? translate("自定义队列") : translate("当前目录");
    playlistUi.countEl.textContent = `${scopeLabel} · ${translate("{count} 首", { count: countDisplay })}`;

    playlistUi.locateBtn.disabled = plState.currentIndex < 0;
    playlistUi.clearBtn.disabled = plState.totalLoaded === 0;

    if (plState.indexingAll) {
      playlistUi.footNote.hidden = false;
      playlistUi.footNote.textContent = translate("正在索引随机曲库…");
    } else if (plState.hasMoreTail) {
      playlistUi.footNote.hidden = true;
    } else {
      playlistUi.footNote.hidden = true;
    }
  }

  function renderVirtualPlaylistRows(force = false) {
    if (!playlistUi || !playlistOpen) return;
    renderPlaylistHeader();
    const plState = playlist.getState();
    const list = plState.displayTracks;

    if (!list.length) {
      playlistUi.spacer.hidden = true;
      playlistUi.emptyEl.hidden = false;
      playlistUi.rowsLayer.replaceChildren();
      playlistUi.lastRenderSig = "empty";
      return;
    }

    playlistUi.spacer.hidden = false;
    playlistUi.emptyEl.hidden = true;
    const totalH = list.length * PLAYLIST_ROW_HEIGHT;
    playlistUi.spacer.style.height = `${totalH}px`;

    const viewH = playlistUi.viewport.clientHeight || 312;
    const scrollTop = playlistUi.viewport.scrollTop;
    const start = Math.max(0, Math.floor(scrollTop / PLAYLIST_ROW_HEIGHT) - 4);
    const end = Math.min(list.length, Math.ceil((scrollTop + viewH) / PLAYLIST_ROW_HEIGHT) + 4);
    const playingNow = isAudioCurrentlyPlaying();
    const sig = `${start}:${end}:${plState.currentId}:${plState.playOrder}:${list.length}:${playingNow ? 1 : 0}`;
    if (!force && sig === playlistUi.lastRenderSig) {
      return;
    }
    playlistUi.lastRenderSig = sig;

    const frag = document.createDocumentFragment();
    for (let i = start; i < end; i += 1) {
      const track = list[i];
      const isActive = track.id === plState.currentId;
      const row = document.createElement("div");
      row.className = "tcd-playlist-row"
        + (isActive ? " is-active" : "")
        + (isActive && playingNow ? " is-playing" : "")
        + (i === list.length - 1 ? " is-last" : "");
      row.style.top = `${i * PLAYLIST_ROW_HEIGHT}px`;
      row.dataset.trackId = track.id;

      const grip = document.createElement("button");
      grip.type = "button";
      grip.className = "tcd-playlist-grip";
      grip.tabIndex = -1;
      localizeValue(grip, () => translate("拖动排序"), "@aria-label");
      localizeValue(grip, () => translate("拖动排序"), "title");
      if (isActive) {
        const eq = document.createElement("span");
        eq.className = "tcd-playlist-eq";
        for (let b = 0; b < 3; b += 1) {
          eq.append(document.createElement("i"));
        }
        grip.append(eq);
      } else {
        const num = document.createElement("span");
        num.className = "tcd-playlist-idx";
        num.textContent = String(i + 1);
        grip.append(num);
      }
      const dotsWrap = document.createElement("span");
      dotsWrap.className = "tcd-playlist-dots";
      dotsWrap.append(makeGripDotsIcon());
      grip.append(dotsWrap);
      grip.addEventListener("pointerdown", (ev) => startPlaylistRowDrag(ev, i, list.length));

      const itemBtn = document.createElement("button");
      itemBtn.type = "button";
      itemBtn.className = "tcd-playlist-item-btn";
      if (isActive) itemBtn.setAttribute("aria-current", "true");

      const primary = document.createElement("span");
      primary.className = "tcd-playlist-item-title";
      const displayName = track.mediaMeta?.title || track.name;
      primary.textContent = displayName;
      primary.title = track.mediaMeta?.title && track.name && track.mediaMeta.title !== track.name
        ? `${track.mediaMeta.title} (${track.name})`
        : displayName;

      const secondary = document.createElement("span");
      secondary.className = "tcd-playlist-item-sub";
      const artist = track.mediaMeta?.artist || "";
      const folderText = track.folderLabel && track.folderLabel !== "/" ? track.folderLabel : "";
      const extMatch = /\.([a-z0-9]{2,5})$/i.exec(track.name || "");
      const fallbackExt = track.mediaMeta?.codec || (extMatch ? extMatch[1].toUpperCase() : "AUDIO");
      const subParts = [artist, folderText].filter(Boolean);
      const subStr = subParts.length > 0 ? subParts.join(" · ") : fallbackExt;
      secondary.textContent = subStr;
      secondary.title = subStr;

      itemBtn.append(primary, secondary);
      itemBtn.addEventListener("click", () => {
        void activatePlaylistTrack(track.id);
      });

      const tail = document.createElement("div");
      tail.className = "tcd-playlist-item-tail";
      if (track.mediaMeta?.duration > 0) {
        const dur = document.createElement("span");
        dur.className = "tcd-playlist-item-dur";
        dur.textContent = formatMediaDuration(track.mediaMeta.duration);
        tail.append(dur);
      }

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "tcd-playlist-item-remove";
      removeBtn.append(makeMiniSvg(["M18 6 6 18", "M6 6l12 12"], 13.5, 2));
      localizeValue(removeBtn, () => translate("从播放列表移除"), "@aria-label");
      localizeValue(removeBtn, () => translate("从播放列表移除"), "title");
      removeBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void removePlaylistTrackWithSync(track.id);
      });
      tail.append(removeBtn);

      row.append(grip, itemBtn, tail);
      frag.append(row);
    }
    playlistUi.rowsLayer.replaceChildren(frag);
  }

  function setPlaylistOpen(nextOpen, anchorEl = null) {
    const target = Boolean(nextOpen && playlist.getState().totalLoaded > 0);
    if (target) {
      ensurePlaylistPopover();
      playlistAnchorEl = anchorEl || playlistAnchorEl;
    }
    if (playlistOpen === target && (!target || playlistAnchorEl === anchorEl)) {
      if (playlistOpen) {
        syncPlaylistPopoverHost({ forceTop: true });
        renderVirtualPlaylistRows(true);
      }
      return;
    }
    playlistOpen = target;
    if (!playlistOpen) {
      playlistAnchorEl = null;
    }
    syncPlaylistPopoverHost({ forceTop: playlistOpen });
    syncMiniPlayerUI();
    syncActiveAudioDeckPlaylistUI();
    if (playlistOpen) {
      queueMicrotask(() => {
        positionPlaylistPopover();
        scrollPlaylistToCurrent(false);
      });
    }
  }

  function togglePlaylistPopover(anchorEl = null) {
    if (playlistOpen && (!anchorEl || playlistAnchorEl === anchorEl)) {
      setPlaylistOpen(false);
    } else {
      setPlaylistOpen(true, anchorEl);
    }
  }

  // ==========================================================================
  // Bottom-Center Floating Mini-Player Capsule (.tcd-mini-player)
  // ==========================================================================

  function ensureMiniPlayer() {
    if (miniUi && miniUi.root.isConnected) return miniUi;
    const root = document.createElement("aside");
    root.className = "tcd-mini-player";
    root.hidden = true;
    localizeValue(root, () => translate("后台播放器"), "@aria-label");

    const lead = document.createElement("button");
    lead.type = "button";
    lead.className = "tcd-mini-lead";
    localizeValue(lead, () => translate("返回预览窗口"), "@aria-label");
    localizeValue(lead, () => translate("返回预览窗口"), "title");
    lead.addEventListener("click", () => {
      void restoreBackgroundToDialog();
    });

    const cover = document.createElement("span");
    cover.className = "tcd-mini-cover";
    cover.setAttribute("aria-hidden", "true");

    const metaWrap = document.createElement("span");
    metaWrap.className = "tcd-mini-meta";
    const titleEl = document.createElement("strong");
    titleEl.className = "tcd-mini-title";
    const subEl = document.createElement("span");
    subEl.className = "tcd-mini-sub";
    metaWrap.append(titleEl, subEl);
    lead.append(cover, metaWrap);

    const controls = document.createElement("div");
    controls.className = "tcd-mini-controls";

    const mkBtn = (cls, tipKey, icon, onClick) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = cls;
      if (icon) btn.append(icon);
      localizeValue(btn, () => translate(tipKey), "@aria-label");
      localizeValue(btn, () => translate(tipKey), "title");
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        onClick(btn);
      });
      return btn;
    };

    const prevBtn = mkBtn(
      "tcd-mini-btn",
      "上一首",
      makeMiniSvg(["M19 20 9 12l10-8v16Z", "M5 19V5"], 14.5),
      () => void stepAudioPlaylist(-1, "user")
    );
    const playBtn = mkBtn(
      "tcd-mini-play",
      "暂停",
      makeMiniSolidPause(15),
      () => {
        if (bgSession) {
          bgSession.player?.togglePlay?.();
        } else if (hydratedPausedActive) {
          void materializeHydratedAndPlay();
        }
      }
    );
    const nextBtn = mkBtn(
      "tcd-mini-btn",
      "下一首",
      makeMiniSvg(["m5 4 10 8-10 8V4Z", "M19 5v14"], 14.5),
      () => void stepAudioPlaylist(1, "user")
    );

    const queueBtn = document.createElement("button");
    queueBtn.type = "button";
    queueBtn.className = "tcd-mini-queue-btn";
    queueBtn.dataset.playlistToggle = "1";
    const queueCountEl = document.createElement("span");
    queueCountEl.className = "tcd-mini-queue-count";
    queueBtn.append(createQueueListIcon(14), queueCountEl);
    localizeValue(queueBtn, () => translate("播放列表"), "@aria-label");
    localizeValue(queueBtn, () => translate("播放列表"), "title");
    queueBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      togglePlaylistPopover(queueBtn);
    });

    const expandBtn = mkBtn(
      "tcd-mini-btn",
      "返回预览窗口",
      makeMiniSvg(["M15 3h6v6", "M9 21H3v-6", "M21 3l-7 7", "M3 21l7-7"], 14.5),
      () => void restoreBackgroundToDialog()
    );
    const closeBtn = mkBtn(
      "tcd-mini-btn is-close",
      "停止播放",
      makeMiniSvg(["M18 6 6 18", "M6 6l12 12"], 15, 2),
      () => {
        if (bgSession?.kind === "video") {
          destroyBackgroundSession();
          return;
        }
        clearEntireAudioPlaylist();
      }
    );

    controls.append(prevBtn, playBtn, nextBtn, queueBtn, expandBtn, closeBtn);

    const progress = document.createElement("div");
    progress.className = "tcd-mini-progress";
    progress.setAttribute("aria-hidden", "true");
    const progressFill = document.createElement("div");
    progressFill.className = "tcd-mini-progress-fill";
    progress.append(progressFill);

    root.append(lead, controls, progress);
    document.body.append(root);

    miniUi = {
      root,
      lead,
      cover,
      titleEl,
      subEl,
      prevBtn,
      playBtn,
      nextBtn,
      queueBtn,
      queueCountEl,
      expandBtn,
      closeBtn,
      progressFill,
      lastCoverKey: ""
    };
    return miniUi;
  }

  function hideMiniPlayer() {
    if (!miniUi) return;
    miniUi.root.hidden = true;
    miniUi.root.classList.remove("is-playing", "is-video");
    miniUi.lastCoverKey = "";
  }

  function syncMiniPlayerCover(kind, coverSrc) {
    if (!miniUi) return;
    const coverKey = `${kind}:${coverSrc}`;
    if (miniUi.lastCoverKey === coverKey) return;
    miniUi.lastCoverKey = coverKey;
    miniUi.cover.classList.toggle("has-img", Boolean(coverSrc));
    if (coverSrc) {
      const img = document.createElement("img");
      img.alt = "";
      img.decoding = "async";
      img.src = coverSrc;
      miniUi.cover.replaceChildren(img);
    } else if (kind === "video") {
      miniUi.cover.replaceChildren(makeMiniSvg([
        { tag: "rect", x: 2, y: 4, width: 20, height: 15, rx: 2 },
        { tag: "rect", x: 12, y: 11, width: 8, height: 6, rx: 1 }
      ], 16));
    } else {
      miniUi.cover.replaceChildren(makeMiniSvg([
        "M9 18V5l12-2v13",
        { tag: "circle", cx: 6, cy: 18, r: 3 },
        { tag: "circle", cx: 18, cy: 16, r: 3 }
      ], 16));
    }
  }

  function resolveHydratedMediaKey(track) {
    if (!track) return "";
    if (track.folder_file_code) return `share:${track.folder_file_code}`;
    if (track.share_code) return `share:${track.share_code}`;
    return track.id ? `entry:${track.id}` : "";
  }

  function syncMiniPlayerUI() {
    const plState = playlist.getState();
    const showHydrated = !bgSession && hydratedPausedActive && !plState.suspendedByVideo && Boolean(plState.currentTrack);
    if (!bgSession && !showHydrated) {
      hideMiniPlayer();
      return;
    }

    const ui = ensureMiniPlayer();
    const kind = bgSession ? bgSession.kind : "audio";
    const item = bgSession ? bgSession.item : plState.currentTrack;
    const mediaEl = bgSession?.mediaEl || null;
    const runtimeMeta = bgSession
      ? mergeMediaMeta(plState.currentTrack?.id === item.id ? plState.currentTrack.mediaMeta : null, bgSession.runtimeMeta)
      : (plState.currentTrack?.mediaMeta || getEntryMediaMeta(item));
    const paused = !mediaEl || mediaEl.paused || mediaEl.ended;

    ui.root.hidden = false;
    ui.root.classList.toggle("is-playing", !paused);
    ui.root.classList.toggle("is-video", kind === "video");

    const liveTrack = kind === "audio" && plState.currentTrack?.id === item.id ? plState.currentTrack : item;
    const displayTitle = runtimeMeta?.title || liveTrack?.name || item.name || "";
    if (ui.titleEl.textContent !== displayTitle) {
      ui.titleEl.textContent = displayTitle;
      ui.titleEl.title = displayTitle;
    }

    const coverSrc = bgSession
      ? (bgSession.coverSrc || bgSession.player?.getCoverSrc?.() || "")
      : (runtimeMeta?.thumb_hash ? thumbHashToDataURL(runtimeMeta.thumb_hash) : "");
    syncMiniPlayerCover(kind, coverSrc);

    const dur = Number.isFinite(mediaEl?.duration) && mediaEl.duration > 0
      ? mediaEl.duration
      : (runtimeMeta?.duration > 0 ? runtimeMeta.duration : NaN);
    let cur = mediaEl?.currentTime || 0;
    if (!mediaEl && showHydrated) {
      const savedSec = readMediaProgress(resolveHydratedMediaKey(item), Number.isFinite(dur) ? dur : 0);
      if (savedSec !== null) cur = savedSec;
    }
    const timeText = Number.isFinite(dur) && dur > 0
      ? `${formatMediaDuration(cur)} / ${formatMediaDuration(dur)}`
      : formatMediaDuration(cur);
    const pct = Number.isFinite(dur) && dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
    ui.progressFill.style.width = `${pct.toFixed(2)}%`;

    if (kind === "video") {
      ui.subEl.textContent = `${translate("画中画播放中")} · ${timeText}`;
    } else {
      const artist = runtimeMeta?.artist || "";
      ui.subEl.textContent = artist ? `${artist} · ${timeText}` : timeText;
    }

    if (ui.playBtn.dataset.paused !== String(paused)) {
      ui.playBtn.dataset.paused = String(paused);
      ui.playBtn.replaceChildren(paused ? makeMiniSolidPlay(15) : makeMiniSolidPause(15));
      const tipKey = paused ? "播放" : "暂停";
      localizeValue(ui.playBtn, () => translate(tipKey), "@aria-label");
      localizeValue(ui.playBtn, () => translate(tipKey), "title");
    }

    if (kind === "audio") {
      const showStepBtns = plState.totalLoaded > 1 || plState.hasMoreTail || plState.headOffset > 0;
      ui.prevBtn.hidden = !showStepBtns;
      ui.nextBtn.hidden = !showStepBtns;
      ui.prevBtn.disabled = !plState.hasPrev;
      ui.nextBtn.disabled = !plState.hasNext;

      ui.queueBtn.hidden = plState.totalLoaded === 0;
      ui.queueCountEl.textContent = plState.hasMoreTail ? `${plState.totalLoaded}+` : String(plState.totalLoaded);
      const isMiniQueueOpen = Boolean(playlistOpen && (!playlistAnchorEl || !dialog.contains(playlistAnchorEl)));
      ui.queueBtn.setAttribute("aria-pressed", String(isMiniQueueOpen));
      ui.queueBtn.setAttribute("aria-expanded", String(isMiniQueueOpen));
    } else {
      ui.prevBtn.hidden = true;
      ui.nextBtn.hidden = true;
      ui.queueBtn.hidden = true;
    }
  }

  function destroyBackgroundSession() {
    bgSwitchController?.abort();
    bgSwitchController = null;
    if (!bgSession) {
      if (!hydratedPausedActive) hideMiniPlayer();
      return;
    }
    const prev = bgSession;
    bgSession = null;
    clearMediaSessionMetadata();
    hideMiniPlayer();
    destroySession(prev);
    if (prev.kind === "video") {
      resumeSuspendedAudioIfIdle();
    }
  }

  function clearEntireAudioPlaylist() {
    setPlaylistOpen(false);
    hydratedPausedActive = false;
    destroySuspendedAudioSession();
    if (bgSession?.kind === "audio") {
      const prev = bgSession;
      bgSession = null;
      clearMediaSessionMetadata();
      hideMiniPlayer();
      destroySession(prev);
    } else if (!bgSession) {
      hideMiniPlayer();
    }
    playlist.clear();
    clearPersistedPlaylist();
    if (fgSession?.kind === "audio" && dialog.open) {
      clearForeground();
      dialog.close();
    } else {
      syncActiveAudioDeckPlaylistUI();
    }
  }

  function parkForegroundSession() {
    if (!fgSession || fgSession.destroyed) return;
    if (bgSession && bgSession !== fgSession) {
      const old = bgSession;
      bgSession = null;
      destroySession(old);
    }
    if (fgSession.kind === "audio") {
      hydratedPausedActive = false;
      destroySuspendedAudioSession();
    }
    const sess = fgSession;
    fgSession = null;
    sess.playlist = items.slice();
    sess.playlistIndex = index;
    ensureBgPark().append(sess.player.element);
    bgSession = sess;
    syncMiniPlayerUI();
    syncMediaSessionMetadata();
    if (sess.kind === "audio") {
      persistPlaylistNow();
    }
  }

  function syncDialogHeaderAndActions(position) {
    const { item, type } = items[position];
    const localMode = Boolean(isLocalMode());
    const desktopApp = Boolean(isDesktopApp());
    const clientOnly = !localMode && isClientOnlyFile(item);
    const largeNonMedia = localMode && Boolean(type) && !/^(audio|video)\//.test(type) && Number(item.size ?? 0) > 20 * 1024 * 1024;
    if (stage) {
      if (clientOnly || largeNonMedia || !type) stage.dataset.kind = "fallback";
      else if (type.startsWith("video/")) stage.dataset.kind = "video";
      else if (type.startsWith("audio/")) stage.dataset.kind = "audio";
      else if (type.startsWith("image/")) stage.dataset.kind = "image";
      else if (isDocumentPreview(type)) stage.dataset.kind = "document";
      else stage.dataset.kind = "fallback";
    }
    if (fileMark) {
      const meta = getEntryMediaMeta(item);
      const thUrl = meta?.thumb_hash ? thumbHashToDataURL(meta.thumb_hash) : "";
      if (thUrl) {
        const img = document.createElement("img");
        img.alt = "";
        img.src = thUrl;
        fileMark.classList.add("has-cover");
        fileMark.replaceChildren(img);
      } else {
        fileMark.classList.remove("has-cover");
        fileMark.replaceChildren(fileIcon(item.name, type));
      }
    }
    title.textContent = item.name;
    title.title = item.name;
    counter.textContent = (position + 1) + " / " + items.length;
    previous.disabled = position === 0;
    next.disabled = position === items.length - 1;
    openFull.hidden = desktopApp ? false : (clientOnly || largeNonMedia || !type);
    openFull.disabled = false;
    const openActionKey = desktopApp ? "用系统应用打开" : "在新标签页查看";
    if (openFullLabel) localizeValue(openFullLabel, () => translate(openActionKey));
    localizeValue(openFull, () => translate(openActionKey), "@aria-label");
    localizeValue(openFull, () => translate(openActionKey), "title");
    if (openClientBtn) {
      openClientBtn.hidden = !(clientOnly && typeof openClient === "function");
      openClientBtn.disabled = false;
    }
    if (downloadButton) {
      downloadButton.hidden = clientOnly;
      downloadButton.disabled = clientOnly;
    }
    syncHintsVisibility();
    return { item, type, localMode, desktopApp, clientOnly, largeNonMedia };
  }

  async function restoreBackgroundToDialog() {
    if (!bgSession && hydratedPausedActive) {
      const curTrack = playlist.getState().currentTrack;
      if (!curTrack) return;
      hydratedPausedActive = false;
      hideMiniPlayer();
      const plTracks = playlist.getState().displayTracks;
      items = plTracks.map((t) => ({ item: t, type: previewType(t) || t.mime || "audio/mpeg" }));
      const idx = Math.max(0, items.findIndex((it) => it.item.id === curTrack.id));
      await show(idx);
      return;
    }
    if (!bgSession || bgSession.destroyed) return;
    bgSwitchController?.abort();
    bgSwitchController = null;
    isRestoringBg = true;
    try {
      setPlaylistOpen(false);
      const sess = bgSession;
      bgSession = null;
      clearMediaSessionMetadata();
      hideMiniPlayer();

      clearForeground();
      if (sess.kind === "audio" && playlist.getState().totalLoaded > 0) {
        const plTracks = playlist.getState().tracks;
        if (Array.isArray(sess.playlist) && sess.playlist.some((it) => it.item.id === sess.item.id)) {
          items = sess.playlist;
        } else {
          items = plTracks.map((t) => ({ item: t, type: previewType(t) || t.mime || "audio/mpeg" }));
        }
        const foundIdx = items.findIndex((entry) => entry.item.id === sess.item.id);
        index = foundIdx >= 0 ? foundIdx : 0;
      } else if (Array.isArray(sess.playlist) && sess.playlist.length > 0) {
        items = sess.playlist;
        const foundIdx = items.findIndex((entry) => entry.item.id === sess.item.id);
        index = foundIdx >= 0 ? foundIdx : Math.max(0, Math.min(items.length - 1, sess.playlistIndex || 0));
      } else {
        items = [{ item: sess.item, type: sess.type }];
        index = 0;
      }

      fgSession = sess;
      syncDialogHeaderAndActions(index);
      renderDetails(sess.item, "", sess.runtimeMeta);
      clearLocalizedValue(status);
      status.textContent = "";
      content.replaceChildren(sess.player.element);
      syncActiveAudioDeckPlaylistUI();

      if (!dialog.open) {
        dialog.showModal();
        dialog.focus({ preventScroll: true });
      }
      if (sess.kind === "video" && document.pictureInPictureElement === sess.mediaEl) {
        await document.exitPictureInPicture().catch(() => {});
      }
      requestAnimationFrame(() => {
        if (fgSession === sess) {
          sess.player.refreshLayout?.();
        }
      });
    } finally {
      isRestoringBg = false;
    }
  }

  async function handleAudioSessionError(sess) {
    if (sess.destroyed) return;
    const isManagedAudio = sess.kind === "audio" && playlist.getState().totalLoaded > 0;
    if (!isManagedAudio) {
      if (fgSession === sess) {
        fgSession = null;
        destroySession(sess);
        content.replaceChildren();
        localizeValue(status, () => translate("浏览器无法预览此文件，请下载后打开。"));
      } else if (bgSession === sess) {
        destroyBackgroundSession();
      }
      return;
    }

    const failedName = sess.item?.name || "";
    const wasForeground = fgSession === sess && dialog.open;
    const wasBackground = bgSession === sess;
    if (!wasForeground && !wasBackground) return;

    const failRes = await playlist.recordPlaybackFailure(sess.item.id);
    if (failRes.circuitBroken || !failRes.nextTrack) {
      if (failRes.circuitBroken) {
        onPlaylistNotice?.(translate("连续多首音频无法播放，已自动暂停"), "warning");
      }
      if (wasForeground) {
        fgSession = null;
        destroySession(sess);
        content.replaceChildren();
        localizeValue(status, () => translate("浏览器无法预览此文件，请下载后打开。"));
      } else if (wasBackground) {
        destroyBackgroundSession();
      }
      persistPlaylistNow();
      return;
    }

    onPlaylistNotice?.(translate("「{name}」无法播放，已自动跳至下一首", { name: failedName }), "warning");
    setTimeout(() => {
      if (playlist.getState().currentId !== failRes.nextTrack.id) return;
      if (wasForeground && dialog.open) {
        void loadTrackIntoForegroundAudio(failRes.nextTrack, { autoPlay: true });
      } else {
        void loadTrackIntoBackgroundAudio(failRes.nextTrack, { autoPlay: true });
      }
    }, 280);
  }

  async function createRichMediaSession(item, type, playlistSnapshot, playlistPosition, controller, { autoPlay = false, resumeProgress = true } = {}) {
    const kind = type.startsWith("video/") ? "video" : "audio";
    const sidecarsPromise = typeof resolveSidecars === "function"
      ? Promise.resolve().then(() => resolveSidecars(item, controller.signal)).catch(() => [])
      : null;

    const resolved = await resolveMediaSource(item, kind, controller.signal);
    if (controller.signal.aborted) {
      if (resolved?.objectUrl) URL.revokeObjectURL(resolved.objectUrl);
      return null;
    }

    const baseMeta = mergeMediaMeta(resolved?.mediaMeta, getEntryMediaMeta(item));
    const sess = {
      kind,
      item,
      type,
      playlist: playlistSnapshot,
      playlistIndex: playlistPosition,
      player: null,
      mediaEl: null,
      objectUrl: resolved?.objectUrl || "",
      runtimeMeta: baseMeta,
      coverSrc: "",
      abortController: controller,
      unbindMediaEvents: null,
      destroyed: false
    };

    const commonOpts = {
      name: item.name,
      entryId: item.id || "",
      fileSize: item.size || 0,
      isLocalMode: Boolean(isLocalMode()),
      mediaKey: resolved?.mediaKey || (item.id ? `entry:${item.id}` : ""),
      mediaMeta: baseMeta,
      authHeaders: resolved?.authHeaders || null,
      publicAccess: Boolean(resolved?.publicAccess),
      allowLocalTrackLoad: Boolean(allowLocalTrackLoad && !resolved?.publicAccess),
      translate,
      embedded: true,
      onMetadata: (runtime) => {
        if (sess.destroyed) return;
        sess.runtimeMeta = mergeMediaMeta(runtime, sess.runtimeMeta);
        if (kind === "audio") {
          playlist.recordPlaybackSuccess();
          playlist.syncEntriesUpdated([{ id: item.id, mediaMeta: sess.runtimeMeta }]);
        }
        if (fgSession === sess && dialog.open) {
          renderDetails(item, "", sess.runtimeMeta);
        }
        if (bgSession === sess) {
          syncMiniPlayerUI();
          syncMediaSessionMetadata();
        }
      },
      onCoverChange: (coverSrc) => {
        if (sess.destroyed) return;
        sess.coverSrc = coverSrc || "";
        if (bgSession === sess) {
          syncMiniPlayerUI();
          syncMediaSessionMetadata();
        }
      },
      onHotkey: (key) => {
        if (fgSession !== sess || !dialog.open) return;
        if (key === "Escape") {
          recordShortcutUse();
          dialog.close();
        } else if (key === "ArrowLeft" || key === "ArrowRight") {
          navigateByArrow(key);
        }
      },
      onError: () => {
        void handleAudioSessionError(sess);
      }
    };

    const player = kind === "video"
      ? createVideoPlayer(resolved.src, {
          ...commonOpts,
          posterUrl: resolved?.coverUrl || "",
          spriteUrl: resolved?.spriteUrl || "",
          onPipChange: (inPip) => {
            if (sess.destroyed) return;
            if (inPip) {
              if (fgSession === sess && dialog.open) {
                parkForegroundSession();
                dialog.close();
              } else if (bgSession === sess) {
                syncMiniPlayerUI();
              }
            } else if (bgSession === sess && !isRestoringBg) {
              setTimeout(() => {
                if (sess.destroyed || bgSession !== sess || isRestoringBg) return;
                if (document.pictureInPictureElement === sess.mediaEl) return;
                if (!sess.mediaEl.paused && !sess.mediaEl.ended && !document.querySelector("dialog[open]")) {
                  void restoreBackgroundToDialog();
                } else {
                  destroyBackgroundSession();
                }
              }, 60);
            }
          }
        })
      : createAudioPlayer(resolved.src, {
          ...commonOpts,
          resumeProgress,
          coverUrl: resolved?.coverUrl || "",
          inMemoryBlob: resolved?.inMemoryBlob || null,
          downloadUrl: resolved?.downloadUrl || "",
          onCyclePlayOrder: () => {
            playlist.cyclePlayOrder();
          },
          onToggleQueue: (anchorBtn) => {
            togglePlaylistPopover(anchorBtn);
          }
        });

    sess.player = player;
    sess.mediaEl = kind === "video" ? player.video : player.audio;
    sess.coverSrc = player.getCoverSrc?.() || "";

    const onMediaTick = () => {
      if (bgSession === sess) syncMiniPlayerUI();
      if (playlistOpen && sess.kind === "audio") {
        renderVirtualPlaylistRows(false);
      }
    };
    const onMediaPlaying = () => {
      if (sess.kind === "audio") playlist.recordPlaybackSuccess();
      onMediaTick();
    };
    const onMediaEnded = () => {
      if (sess.kind !== "audio") {
        if (bgSession === sess) syncMiniPlayerUI();
        return;
      }
      if (fgSession === sess && dialog.open) {
        void stepAudioPlaylist(1, "ended");
      } else if (bgSession === sess) {
        void stepAudioPlaylist(1, "ended");
      }
    };
    for (const evt of ["play", "pause", "timeupdate", "durationchange", "loadedmetadata"]) {
      sess.mediaEl.addEventListener(evt, onMediaTick);
    }
    sess.mediaEl.addEventListener("playing", onMediaPlaying);
    sess.mediaEl.addEventListener("ended", onMediaEnded);
    sess.unbindMediaEvents = () => {
      for (const evt of ["play", "pause", "timeupdate", "durationchange", "loadedmetadata"]) {
        sess.mediaEl.removeEventListener(evt, onMediaTick);
      }
      sess.mediaEl.removeEventListener("playing", onMediaPlaying);
      sess.mediaEl.removeEventListener("ended", onMediaEnded);
    };

    if (sidecarsPromise) {
      void sidecarsPromise.then((tracks) => {
        if (sess.destroyed) return;
        player.setSidecarContext?.({
          tracks: Array.isArray(tracks) ? tracks : [],
          allowLocalLoad: Boolean(allowLocalTrackLoad && !resolved?.publicAccess)
        });
      });
    }

    if (autoPlay) {
      player.togglePlay?.();
    }
    return sess;
  }

  async function loadTrackIntoBackgroundAudio(track, { autoPlay = true, resumeProgress = false } = {}) {
    if (!track || typeof resolveMediaSource !== "function") return false;
    const type = previewType(track) || track.mime || "audio/mpeg";
    bgSwitchController?.abort();
    const controller = new AbortController();
    bgSwitchController = controller;
    try {
      const nextSess = await createRichMediaSession(
        track,
        type,
        items.slice(),
        index,
        controller,
        { autoPlay, resumeProgress }
      );
      if (!nextSess || controller.signal.aborted) {
        destroySession(nextSess);
        return false;
      }
      hydratedPausedActive = false;
      destroySuspendedAudioSession();
      const oldSess = bgSession;
      ensureBgPark().append(nextSess.player.element);
      bgSession = nextSess;
      destroySession(oldSess);
      syncActiveAudioDeckPlaylistUI();
      syncMiniPlayerUI();
      syncMediaSessionMetadata();
      persistPlaylistNow();
      return true;
    } catch {
      return false;
    } finally {
      if (bgSwitchController === controller) bgSwitchController = null;
    }
  }

  async function loadTrackIntoForegroundAudio(track, { autoPlay = true, resumeProgress = false } = {}) {
    if (!track || typeof resolveMediaSource !== "function") return false;
    const type = previewType(track) || track.mime || "audio/mpeg";
    const foundInItems = items.findIndex((entry) => entry.item.id === track.id);
    if (foundInItems >= 0) {
      index = foundInItems;
    } else {
      const plTracks = playlist.getState().tracks;
      items = plTracks.map((t) => ({ item: t, type: previewType(t) || t.mime || "audio/mpeg" }));
      index = Math.max(0, items.findIndex((entry) => entry.item.id === track.id));
    }

    clearForeground();
    const controller = new AbortController();
    request = controller;
    syncDialogHeaderAndActions(index);
    renderDetails(track);
    localizeValue(status, () => translate("正在加载预览…"));

    const sess = await createRichMediaSession(track, type, items.slice(), index, controller, { autoPlay, resumeProgress });
    if (!sess || controller.signal.aborted || !dialog.open) {
      destroySession(sess);
      return false;
    }
    hydratedPausedActive = false;
    destroySuspendedAudioSession();
    fgSession = sess;
    renderDetails(track, "", sess.runtimeMeta);
    clearLocalizedValue(status);
    status.textContent = "";
    content.append(sess.player.element);
    syncActiveAudioDeckPlaylistUI();
    persistPlaylistNow();
    return true;
  }

  async function materializeHydratedAndPlay() {
    const curTrack = playlist.getState().currentTrack;
    if (!curTrack) return;
    await loadTrackIntoBackgroundAudio(curTrack, { autoPlay: true, resumeProgress: true });
  }

  async function activatePlaylistTrack(trackId) {
    const selected = playlist.selectTrack(trackId);
    if (!selected) return;
    if (fgSession?.kind === "audio" && dialog.open) {
      if (fgSession.item.id === selected.id) {
        if (fgSession.mediaEl.paused) fgSession.player.togglePlay?.();
        return;
      }
      await loadTrackIntoForegroundAudio(selected, { autoPlay: true });
      return;
    }
    if (bgSession?.kind === "audio" && bgSession.item.id === selected.id) {
      if (bgSession.mediaEl.paused) bgSession.player.togglePlay?.();
      return;
    }
    await loadTrackIntoBackgroundAudio(selected, { autoPlay: true });
  }

  async function stepAudioPlaylist(direction, trigger = "user") {
    const activeSess = (fgSession?.kind === "audio" && dialog.open) ? fgSession : bgSession;
    const res = direction > 0
      ? await playlist.resolveNextTrack({ trigger })
      : await playlist.resolvePrevTrack();

    if (res.replayOne) {
      activeSess?.player?.replayFromStart?.();
      return;
    }
    if (res.restartCurrent) {
      if (activeSess?.mediaEl) {
        try { activeSess.mediaEl.currentTime = 0; } catch {}
      }
      return;
    }
    if (res.endedAll || !res.track) {
      syncMiniPlayerUI();
      renderVirtualPlaylistRows(true);
      return;
    }

    if (fgSession?.kind === "audio" && dialog.open) {
      if (fgSession.item.id === res.track.id) {
        fgSession.player.replayFromStart?.();
      } else {
        await loadTrackIntoForegroundAudio(res.track, { autoPlay: true });
      }
    } else if (bgSession?.kind === "audio" && bgSession.item.id === res.track.id) {
      bgSession.player.replayFromStart?.();
    } else {
      await loadTrackIntoBackgroundAudio(res.track, { autoPlay: true });
    }
  }

  async function removePlaylistTrackWithSync(trackId) {
    const res = playlist.removeTrack(trackId);
    if (!res.removed) return;
    if (!res.nextTrack) {
      clearEntireAudioPlaylist();
      return;
    }
    if (res.currentRemoved) {
      if (fgSession?.kind === "audio" && dialog.open) {
        await loadTrackIntoForegroundAudio(res.nextTrack, { autoPlay: !fgSession.mediaEl.paused });
      } else if (bgSession?.kind === "audio") {
        await loadTrackIntoBackgroundAudio(res.nextTrack, { autoPlay: !bgSession.mediaEl.paused });
      } else {
        syncMiniPlayerUI();
      }
    }
    persistPlaylistNow();
  }

  playlist.subscribe(() => {
    syncActiveAudioDeckPlaylistUI();
    syncMiniPlayerUI();
    syncMediaSessionMetadata();
    if (playlistOpen) {
      renderVirtualPlaylistRows(true);
    }
    schedulePersistPlaylist();
  });

  function pulseNavButton(btn) {
    if (!btn) return;
    clearTimeout(keyPulseTimer);
    previous.classList.remove("is-key-active");
    next.classList.remove("is-key-active");
    btn.classList.add("is-key-active");
    keyPulseTimer = setTimeout(() => btn.classList.remove("is-key-active"), 150);
  }

  function isHintsDismissed() {
    if (memoryDismissed || readStorage(HINT_DISMISSED_KEY) === "1") {
      memoryDismissed = true;
      return true;
    }
    return false;
  }

  function syncHintsVisibility() {
    if (!hints) return;
    if (isHintsDismissed()) {
      clearTimeout(hintHideTimer);
      hints.hidden = true;
      hints.classList.remove("is-dismissing");
    } else if (!hints.classList.contains("is-dismissing")) {
      hints.hidden = false;
    }
  }

  function dismissHints(animate = true) {
    memoryDismissed = true;
    writeStorage(HINT_DISMISSED_KEY, "1");
    if (!hints || hints.hidden || hints.classList.contains("is-dismissing")) return;
    clearTimeout(hintHideTimer);
    if (!animate || !dialog.open) {
      hints.hidden = true;
      hints.classList.remove("is-dismissing");
      return;
    }
    hints.classList.add("is-dismissing");
    hintHideTimer = setTimeout(() => {
      hints.hidden = true;
      hints.classList.remove("is-dismissing");
    }, 240);
  }

  function recordShortcutUse() {
    if (isHintsDismissed()) return;
    const stored = Number.parseInt(readStorage(HINT_USES_KEY) ?? "0", 10) || 0;
    memoryShortcutUses = Math.max(memoryShortcutUses, stored) + 1;
    writeStorage(HINT_USES_KEY, String(memoryShortcutUses));
    if (memoryShortcutUses >= HINT_DISMISS_USES) {
      dismissHints(true);
    }
  }

  function clearForeground() {
    clearTimeout(loadTimer);
    loadTimer = 0;
    request?.abort();
    request = undefined;
    activeSidecarsPromise = null;
    if (fgSession) {
      const prev = fgSession;
      fgSession = null;
      destroySession(prev);
    }
    if (activeCleanup) {
      activeCleanup();
      activeCleanup = null;
    }
    content.replaceChildren();
    if (stage) delete stage.dataset.kind;
    if (url) URL.revokeObjectURL(url);
    url = undefined;
  }

  function renderDetails(item, resolutionText = "", runtimeMeta = null) {
    const meta = mergeMediaMeta(runtimeMeta, getEntryMediaMeta(item));
    const dims = resolutionText || formatDimensionsText(meta);
    const dur = meta?.duration > 0 ? formatCompactDuration(meta.duration) : "";
    if (subMetaEl) {
      const artistAlbum = formatArtistAlbum(meta, { includeYear: true });
      const titleTag = meta?.title && meta.title !== item.name && !item.name.startsWith(meta.title + ".") ? meta.title : "";
      const subText = [titleTag, artistAlbum].filter(Boolean).join(" — ");
      subMetaEl.textContent = subText;
      subMetaEl.title = subText;
      subMetaEl.hidden = !subText;
    }
    localizeValue(details, () => {
      const kindText = translate(formatEntryKind(item));
      const codecText = meta?.codec && meta.codec.toUpperCase() !== kindText.trim().toUpperCase()
        ? meta.codec
        : "";
      return [
        kindText,
        Number.isFinite(item.size) ? formatEntrySize(item.size) : "",
        dims,
        codecText,
        dur
      ].filter(Boolean).join(" · ");
    });
  }

  async function show(position, { syncPlaylistFromView = true } = {}) {
    if (position < 0 || position >= items.length) return;
    const target = items[position];
    const targetIsAudio = Boolean(target.type && target.type.startsWith("audio/"));
    const targetIsVideo = Boolean(target.type && target.type.startsWith("video/"));

    if (targetIsAudio && syncPlaylistFromView) {
      playlist.openFromView(
        target.item,
        items.map((it) => it.item),
        typeof getViewContext === "function" ? getViewContext() : null
      );
    }

    if (bgSession && !bgSession.destroyed && bgSession.item.id === target.item.id) {
      bgSession.playlist = items.slice();
      bgSession.playlistIndex = position;
      await restoreBackgroundToDialog();
      return;
    }
    if (suspendedAudioSession && !suspendedAudioSession.destroyed && suspendedAudioSession.item.id === target.item.id) {
      playlist.setSuspendedByVideo(false);
      bgSession = suspendedAudioSession;
      suspendedAudioSession = null;
      bgSession.playlist = items.slice();
      bgSession.playlistIndex = position;
      await restoreBackgroundToDialog();
      return;
    }

    if (targetIsVideo) {
      suspendAudioForVideo();
    }

    index = position;
    clearForeground();
    const controller = new AbortController();
    request = controller;
    const { item, type, desktopApp, clientOnly, largeNonMedia } = syncDialogHeaderAndActions(index);
    renderDetails(item);
    localizeValue(status, () => translate("正在加载预览…"));
    if (!dialog.open) {
      dialog.showModal();
      dialog.focus({ preventScroll: true });
    } else if ((document.activeElement === previous && previous.disabled) || (document.activeElement === next && next.disabled)) {
      dialog.focus({ preventScroll: true });
    }
    if (clientOnly) {
      localizeValue(status, () => translate("该文件由本地客户端上传，请使用本地客户端下载或打开。"));
      return;
    }
    if (largeNonMedia) {
      localizeValue(status, () => translate(desktopApp
        ? "文件超过 20 MiB，可点击「用系统应用打开」或下载后查看。"
        : "文件超过 20 MiB，请下载后用本地软件打开。"));
      return;
    }
    if (!type) {
      localizeValue(status, () => translate(desktopApp
        ? "内置预览暂不支持此格式，可点击「用系统应用打开」或下载。"
        : "浏览器无法预览此文件，请下载后打开。"));
      return;
    }
    try {
      const isRichMedia = /^(audio|video)\//.test(type);
      if (targetIsAudio) {
        hydratedPausedActive = false;
        destroySuspendedAudioSession();
        if (bgSession) destroyBackgroundSession();
      } else if (targetIsVideo && bgSession?.kind === "video") {
        destroyBackgroundSession();
      }

      if (isRichMedia && typeof resolveMediaSource === "function") {
        const sess = await createRichMediaSession(item, type, items.slice(), index, controller);
        if (!sess || controller.signal.aborted || !dialog.open) {
          destroySession(sess);
          return;
        }
        fgSession = sess;
        renderDetails(item, "", sess.runtimeMeta);
        clearLocalizedValue(status);
        status.textContent = "";
        content.append(sess.player.element);
        syncActiveAudioDeckPlaylistUI();
        if (sess.kind === "audio") {
          persistPlaylistNow();
        }
        return;
      }
      if (isDocumentPreview(type) || isRichMedia) {
        const sidecarsPromise = (isRichMedia && typeof resolveSidecars === "function")
          ? Promise.resolve().then(() => resolveSidecars(item, controller.signal)).catch(() => [])
          : (isRichMedia && allowLocalTrackLoad ? Promise.resolve([]) : null);
        activeSidecarsPromise = sidecarsPromise;

        const frame = document.createElement("iframe");
        frame.title = item.name;
        frame.allow = "fullscreen; picture-in-picture";
        frame.allowFullscreen = true;
        const postSidecarsToFrame = () => {
          if (!sidecarsPromise || controller.signal.aborted) return;
          void sidecarsPromise.then((tracks) => {
            if (controller.signal.aborted || !frame.isConnected) return;
            try {
              frame.contentWindow?.postMessage({
                type: "tcd-preview-sidecars",
                id: item.id || "",
                tracks: Array.isArray(tracks) ? tracks : [],
                allowLocalLoad: Boolean(allowLocalTrackLoad)
              }, location.origin);
            } catch {}
          });
        };
        const onFrameFail = () => {
          if (controller.signal.aborted) return;
          clearTimeout(loadTimer);
          loadTimer = 0;
          localizeValue(status, () => translate("无法打开预览，请尝试下载原文件。"));
        };
        loadTimer = setTimeout(onFrameFail, 25000);
        frame.addEventListener("load", () => {
          clearTimeout(loadTimer);
          loadTimer = 0;
          if (controller.signal.aborted) return;
          clearLocalizedValue(status);
          status.textContent = "";
          postSidecarsToFrame();
        });
        frame.addEventListener("error", onFrameFail);
        frame.src = address(item);
        content.append(frame);
        return;
      }
      const tFetch0 = performance.now();
      const blob = await load(item, type, controller.signal);
      const fetchMs = Math.max(0.5, Math.round((performance.now() - tFetch0) * 10) / 10);
      if (controller.signal.aborted || !dialog.open) return;
      url = URL.createObjectURL(blob.slice(0, blob.size, type));
      const viewer = createImageViewer(url, {
        alt: item.name,
        entryId: item.id || "",
        fileSize: blob.size || item.size || 0,
        fetchMs,
        isLocalMode: Boolean(isLocalMode()),
        translate,
        onLoad: ({ width, height }) => {
          if (controller.signal.aborted) return;
          clearLocalizedValue(status);
          status.textContent = "";
          if (width > 0 && height > 0) renderDetails(item, `${width} × ${height}`);
        },
        onError: () => {
          if (controller.signal.aborted) return;
          viewer.destroy();
          activeCleanup = null;
          content.replaceChildren();
          localizeValue(status, () => translate("浏览器无法预览此文件，请下载后打开。"));
        }
      });
      activeCleanup = () => viewer.destroy();
      content.append(viewer.element);
    } catch (error) {
      if (!controller.signal.aborted) {
        clearLocalizedValue(status);
        status.textContent = error.message;
      }
    }
  }

  previous.addEventListener("click", () => show(index - 1));
  next.addEventListener("click", () => show(index + 1));
  dialog.querySelector("[data-preview-close]").addEventListener("click", () => dialog.close());
  openClientBtn?.addEventListener("click", () => {
    const selected = items[index];
    if (!selected || typeof openClient !== "function") return;
    try {
      openClient(selected.item);
    } catch (error) {
      clearLocalizedValue(status);
      status.textContent = error.message;
    }
  });
  openFull.addEventListener("click", () => {
    if (openFull.disabled) return;
    const desktopApp = Boolean(isDesktopApp());
    const selected = items[index];
    if (!selected || (!desktopApp && !selected.type)) return;
    if (!desktopApp) {
      try {
        openTab(selected.item);
      } catch (error) {
        clearLocalizedValue(status);
        status.textContent = error.message;
      }
      return;
    }
    const current = request;
    openFull.disabled = true;
    if (openFullLabel) localizeValue(openFullLabel, () => translate("正在打开…"));
    Promise.resolve(openTab(selected.item))
      .catch((error) => {
        if (dialog.open && current === request) {
          clearLocalizedValue(status);
          status.textContent = error.message;
        }
      })
      .finally(() => {
        if (current === request) {
          openFull.disabled = false;
          if (openFullLabel) localizeValue(openFullLabel, () => translate("用系统应用打开"));
        }
      });
  });
  downloadButton.addEventListener("click", async () => {
    if (downloadButton.disabled) return;
    const selected = items[index];
    const current = request;
    downloadButton.disabled = true;
    try {
      await download(selected.item);
    } catch (error) {
      if (dialog.open && current === request) {
        clearLocalizedValue(status);
        status.textContent = error.message;
      }
    } finally {
      if (current === request) {
        const cur = items[index];
        downloadButton.disabled = Boolean(!isLocalMode() && cur && isClientOnlyFile(cur.item));
      }
    }
  });
  hints?.addEventListener("click", (event) => {
    event.stopPropagation();
    dismissHints(true);
  });
  hints?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      dismissHints(true);
    }
  });
  dialog.addEventListener("cancel", () => recordShortcutUse());
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    if (playlistOpen && playlistAnchorEl && dialog.contains(playlistAnchorEl)) {
      setPlaylistOpen(false);
    }
    const closingVideo = fgSession?.kind === "video";
    if (fgSession && !fgSession.destroyed) {
      const plState = playlist.getState();
      const keepAudioPlaying = fgSession.kind === "audio" && !fgSession.mediaEl.paused && !fgSession.mediaEl.ended;
      const keepProtectedCustomAudio = fgSession.kind === "audio" && plState.mode === "custom" && plState.totalLoaded > 0;
      const keepVideoPip = fgSession.kind === "video" && document.pictureInPictureElement === fgSession.mediaEl;
      if (keepAudioPlaying || keepProtectedCustomAudio || keepVideoPip) {
        parkForegroundSession();
      } else if (fgSession.kind === "audio") {
        // Paused context-mode close: clean up cleanly without leaving mini-player
        playlist.clear();
        clearPersistedPlaylist();
      }
    }
    clearForeground();
    if (closingVideo && !bgSession) {
      resumeSuspendedAudioIfIdle();
    }
    if (playlistOpen) {
      syncPlaylistPopoverHost({ forceTop: true });
    }
  });

  // Global observers & listeners for Top-Layer Playlist Popover
  if (typeof MutationObserver === "function" && document.documentElement) {
    const dlgObserver = new MutationObserver((mutations) => {
      if (!playlistOpen) return;
      let dialogChanged = false;
      for (const m of mutations) {
        if (m.type === "attributes" && m.target?.nodeName === "DIALOG") {
          dialogChanged = true;
          break;
        }
        if (m.type === "childList") {
          for (const n of m.addedNodes) {
            if (n?.nodeName === "DIALOG") { dialogChanged = true; break; }
          }
          if (dialogChanged) break;
          for (const n of m.removedNodes) {
            if (n?.nodeName === "DIALOG") { dialogChanged = true; break; }
          }
          if (dialogChanged) break;
        }
      }
      if (dialogChanged) {
        queueMicrotask(() => syncPlaylistPopoverHost({ forceTop: true }));
      }
    });
    dlgObserver.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["open"]
    });
  }

  document.addEventListener("pointerdown", (event) => {
    if (!playlistOpen || !playlistUi || playlistUi.dragging) return;
    if (playlistUi.root.contains(event.target)) return;
    if (event.target?.closest?.(".tcd-queue-toggle-btn, .tcd-mini-queue-btn")) return;
    setPlaylistOpen(false);
  }, true);

  document.addEventListener("keydown", (event) => {
    if (playlistOpen && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setPlaylistOpen(false);
    }
  }, true);

  window.addEventListener("resize", () => {
    if (playlistOpen) {
      positionPlaylistPopover();
      renderVirtualPlaylistRows(false);
    }
  });

  const flushPersistOnUnload = () => {
    if (persistTimer) persistPlaylistNow();
  };
  window.addEventListener("pagehide", flushPersistOnUnload);
  window.addEventListener("beforeunload", flushPersistOnUnload);

  function navigateByArrow(key) {
    const isPrev = key === "ArrowLeft";
    const navBtn = isPrev ? previous : next;
    const targetIndex = index + (isPrev ? -1 : 1);
    if (targetIndex >= 0 && targetIndex < items.length) {
      show(targetIndex);
      pulseNavButton(navBtn);
      recordShortcutUse();
    }
    if (!navBtn.disabled) navBtn.focus({ preventScroll: true });
    else dialog.focus({ preventScroll: true });
  }

  document.addEventListener("keydown", (event) => {
    if (!dialog.open || event.defaultPrevented || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    const openDialogs = document.querySelectorAll("dialog[open]");
    if (openDialogs.length > 0 && openDialogs[openDialogs.length - 1] !== dialog) return;
    if (event.target?.closest?.("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      navigateByArrow(event.key);
    }
  });

  window.addEventListener("message", (event) => {
    if (!dialog.open || event.origin !== location.origin) return;
    const activeFrame = content.querySelector("iframe");
    if (!activeFrame || event.source !== activeFrame.contentWindow) return;
    if (event.data?.type === "tcd-preview-ready") {
      const current = items[index]?.item;
      if (current && activeSidecarsPromise) {
        const expectedReq = request;
        void activeSidecarsPromise.then((tracks) => {
          if (request !== expectedReq || !activeFrame.isConnected) return;
          try {
            activeFrame.contentWindow?.postMessage({
              type: "tcd-preview-sidecars",
              id: current.id || "",
              tracks: Array.isArray(tracks) ? tracks : [],
              allowLocalLoad: Boolean(allowLocalTrackLoad)
            }, location.origin);
          } catch {}
        });
      }
      return;
    }
    if (event.data?.type === "tcd-preview-meta") {
      const current = items[index]?.item;
      if (current && (!event.data.id || event.data.id === current.id)) {
        renderDetails(current, "", event.data.meta);
      }
      return;
    }
    if (event.data?.type !== "tcd-preview-hotkey") return;
    if (event.data.key === "Escape") {
      recordShortcutUse();
      dialog.close();
    } else if (event.data.key === "ArrowLeft" || event.data.key === "ArrowRight") {
      navigateByArrow(event.data.key);
    }
  });

  // ==========================================================================
  // Public High-Level Playlist & Persistence Controller Methods
  // ==========================================================================

  async function playNextTrack(entry) {
    if (!isPlayableAudioEntry(entry, { isLocalMode: Boolean(isLocalMode()) })) {
      return null;
    }
    const res = playlist.playNext(entry);
    if (!res) return null;
    if (res.startedNew && !fgSession && !bgSession) {
      await loadTrackIntoBackgroundAudio(res.track, { autoPlay: true });
    } else {
      persistPlaylistNow();
    }
    return res;
  }

  async function enqueueTracks(entries, {
    replace = false,
    autoPlay = false,
    sortNatural = false,
    rootFolderId = null,
    folderMap = null
  } = {}) {
    const res = playlist.enqueue(entries, {
      replace,
      sortNatural,
      rootFolderId,
      folderMap
    });
    if (!res.totalCount || (replace && res.addedCount === 0)) {
      return res;
    }
    const curTrack = playlist.getState().currentTrack;
    if (replace && curTrack) {
      if (fgSession?.kind === "audio" && dialog.open) {
        await loadTrackIntoForegroundAudio(curTrack, { autoPlay: true });
      } else {
        await loadTrackIntoBackgroundAudio(curTrack, { autoPlay: true });
      }
    } else if ((autoPlay || res.startedNew) && curTrack && !fgSession && !bgSession) {
      await loadTrackIntoBackgroundAudio(curTrack, { autoPlay: true });
    } else {
      persistPlaylistNow();
    }
    return res;
  }

  function restorePersistedPlaylist() {
    if (fgSession || bgSession || suspendedAudioSession) return false;
    const key = resolvedStorageKey();
    if (!key) return false;
    const raw = readStorage(key, playlistStorageKind);
    if (!raw) return false;
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      removeStorage(key, playlistStorageKind);
      return false;
    }
    if (!playlist.hydrateFromStorage(parsed)) {
      removeStorage(key, playlistStorageKind);
      return false;
    }
    hydratedPausedActive = true;
    syncMiniPlayerUI();
    syncMediaSessionMetadata();
    return true;
  }

  function syncEntriesUpdated(updatedEntries) {
    const res = playlist.syncEntriesUpdated(updatedEntries);
    if (res.updatedCount > 0) {
      const curTrack = playlist.getState().currentTrack;
      if (curTrack && fgSession?.kind === "audio" && fgSession.item.id === curTrack.id && dialog.open) {
        fgSession.item = { ...fgSession.item, name: curTrack.name };
        title.textContent = curTrack.name;
        title.title = curTrack.name;
        renderDetails(fgSession.item, "", fgSession.runtimeMeta);
      }
      if (curTrack && bgSession?.kind === "audio" && bgSession.item.id === curTrack.id) {
        bgSession.item = { ...bgSession.item, name: curTrack.name };
        syncMiniPlayerUI();
      }
      persistPlaylistNow();
    }
    return res;
  }

  async function syncEntriesRemoved(opts) {
    const res = playlist.syncEntriesRemoved(opts);
    if (res.removedCount === 0) return res;
    if (!res.nextTrack && playlist.getState().totalLoaded === 0) {
      clearEntireAudioPlaylist();
      return res;
    }
    if (res.currentRemoved && res.nextTrack) {
      if (fgSession?.kind === "audio" && dialog.open) {
        await loadTrackIntoForegroundAudio(res.nextTrack, { autoPlay: !fgSession.mediaEl.paused });
      } else if (bgSession?.kind === "audio") {
        await loadTrackIntoBackgroundAudio(res.nextTrack, { autoPlay: !bgSession.mediaEl.paused });
      } else if (suspendedAudioSession) {
        destroySuspendedAudioSession();
        hydratedPausedActive = true;
      } else {
        syncMiniPlayerUI();
      }
    }
    persistPlaylistNow();
    return res;
  }

  function syncEntriesMoved(opts) {
    const res = playlist.syncEntriesMoved(opts);
    if (res.updatedCount > 0 || res.removedCount > 0) {
      persistPlaylistNow();
    }
    return res;
  }

  function syncEntriesAdded(addedEntries) {
    const res = playlist.syncEntriesAdded(addedEntries);
    if (res.addedCount > 0) {
      persistPlaylistNow();
    }
    return res;
  }

  function reconcileScopeAndFolderLabels() {
    const res = playlist.reconcileScopeAndFolderLabels();
    if (res.updatedCount > 0 || res.removedCount > 0) {
      persistPlaylistNow();
    }
    return res;
  }

  async function reconcileContextWatermark(nextHeadSeq) {
    const res = await playlist.reconcileContextWatermark(nextHeadSeq);
    if (!res.changed) return res;
    if (!res.nextTrack && playlist.getState().totalLoaded === 0) {
      clearEntireAudioPlaylist();
      return res;
    }
    if (res.currentRemoved && res.nextTrack) {
      if (fgSession?.kind === "audio" && dialog.open) {
        await loadTrackIntoForegroundAudio(res.nextTrack, { autoPlay: !fgSession.mediaEl.paused });
      } else if (bgSession?.kind === "audio") {
        await loadTrackIntoBackgroundAudio(res.nextTrack, { autoPlay: !bgSession.mediaEl.paused });
      } else if (suspendedAudioSession) {
        destroySuspendedAudioSession();
        hydratedPausedActive = true;
      } else {
        syncMiniPlayerUI();
      }
    } else {
      const curTrack = playlist.getState().currentTrack;
      if (curTrack && fgSession?.kind === "audio" && fgSession.item.id === curTrack.id && dialog.open) {
        fgSession.item = { ...fgSession.item, name: curTrack.name };
        title.textContent = curTrack.name;
        title.title = curTrack.name;
      }
      if (curTrack && bgSession?.kind === "audio" && bgSession.item.id === curTrack.id) {
        bgSession.item = { ...bgSession.item, name: curTrack.name };
        syncMiniPlayerUI();
      }
    }
    persistPlaylistNow();
    return res;
  }

  const openPreview = (selected, entries) => {
    items = entries.filter(item => item.kind !== "folder").map(item => ({ item, type: previewType(item) }));
    return show(items.findIndex(({ item }) => item.id === selected.id));
  };
  openPreview.playlist = playlist;
  openPreview.playNextTrack = playNextTrack;
  openPreview.enqueueTracks = enqueueTracks;
  openPreview.togglePlaylistPopover = togglePlaylistPopover;
  openPreview.restorePersistedPlaylist = restorePersistedPlaylist;
  openPreview.syncEntriesUpdated = syncEntriesUpdated;
  openPreview.syncEntriesRemoved = syncEntriesRemoved;
  openPreview.syncEntriesMoved = syncEntriesMoved;
  openPreview.syncEntriesAdded = syncEntriesAdded;
  openPreview.reconcileScopeAndFolderLabels = reconcileScopeAndFolderLabels;
  openPreview.reconcileContextWatermark = reconcileContextWatermark;
  openPreview.stopBackground = destroyBackgroundSession;
  openPreview.stopAll = ({ clearStorage = false } = {}) => {
    setPlaylistOpen(false);
    hydratedPausedActive = false;
    destroySuspendedAudioSession();
    destroyBackgroundSession();
    clearForeground();
    playlist.clear();
    if (clearStorage) {
      clearPersistedPlaylist();
    }
    if (dialog.open) dialog.close();
  };
  return openPreview;
}
