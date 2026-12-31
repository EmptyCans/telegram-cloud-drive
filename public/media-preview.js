import { isClientOnlyFile, isDocumentPreview, previewType } from "./media-types.js";
import { fileIcon } from "./file-icons.js";
import { formatEntryKind, formatEntrySize } from "./entry-format.js";
import { clearLocalizedValue, localizeValue } from "./drive-i18n.js";
import {
  createAudioPlayer,
  createImageViewer,
  createVideoPlayer,
  formatMediaDuration
} from "./media-controls.js";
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

function readStorage(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function writeStorage(key, value) {
  try { localStorage.setItem(key, value); } catch {}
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

export function createMediaPreview(dialog, {
  load,
  download,
  address,
  openTab,
  openClient = null,
  resolveMediaSource = null,
  resolveSidecars = null,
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
  let bgPark = null;
  let miniUi = null;
  let isRestoringBg = false;
  let bgSwitchController = null;
  let loadTimer = 0;
  let hintHideTimer = 0;
  let keyPulseTimer = 0;
  let memoryDismissed = readStorage(HINT_DISMISSED_KEY) === "1";
  let memoryShortcutUses = Number.parseInt(readStorage(HINT_USES_KEY) ?? "0", 10) || 0;
  dialog.tabIndex = -1;

  function ensureBgPark() {
    if (bgPark && bgPark.isConnected) return bgPark;
    bgPark = document.createElement("div");
    bgPark.className = "tcd-bg-media-park";
    bgPark.setAttribute("aria-hidden", "true");
    document.body.append(bgPark);
    return bgPark;
  }

  function findAdjacentAudioIndex(playlist, fromIndex, step) {
    if (!Array.isArray(playlist) || !playlist.length) return -1;
    const localMode = Boolean(isLocalMode());
    for (let i = fromIndex + step; i >= 0 && i < playlist.length; i += step) {
      const entry = playlist[i];
      if (!entry?.type?.startsWith("audio/")) continue;
      if (!localMode && isClientOnlyFile(entry.item)) continue;
      return i;
    }
    return -1;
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
    if (!bgSession || typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    try {
      const meta = bgSession.runtimeMeta;
      const trackTitle = meta?.title || bgSession.item?.name || "";
      const artist = meta?.artist || "";
      const album = meta?.album || "";
      const coverSrc = bgSession.coverSrc || bgSession.player?.getCoverSrc?.() || "";
      if (typeof MediaMetadata === "function") {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: trackTitle,
          artist,
          album,
          ...(coverSrc && !coverSrc.startsWith("data:") ? { artwork: [{ src: coverSrc }] } : {})
        });
      }
      navigator.mediaSession.setActionHandler("play", () => {
        if (bgSession?.mediaEl?.paused) bgSession.player?.togglePlay?.();
      });
      navigator.mediaSession.setActionHandler("pause", () => {
        if (bgSession && !bgSession.mediaEl?.paused) bgSession.player?.togglePlay?.();
      });
      const prevIdx = bgSession.kind === "audio"
        ? findAdjacentAudioIndex(bgSession.playlist, bgSession.playlistIndex, -1)
        : -1;
      const nextIdx = bgSession.kind === "audio"
        ? findAdjacentAudioIndex(bgSession.playlist, bgSession.playlistIndex, 1)
        : -1;
      try {
        navigator.mediaSession.setActionHandler("previoustrack", prevIdx >= 0 ? () => void switchBackgroundAudioTrack(-1) : null);
        navigator.mediaSession.setActionHandler("nexttrack", nextIdx >= 0 ? () => void switchBackgroundAudioTrack(1) : null);
      } catch {}
    } catch {}
  }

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
        onClick();
      });
      return btn;
    };

    const prevBtn = mkBtn(
      "tcd-mini-btn",
      "上一首",
      makeMiniSvg(["M19 20 9 12l10-8v16Z", "M5 19V5"], 14.5),
      () => void switchBackgroundAudioTrack(-1)
    );
    const playBtn = mkBtn(
      "tcd-mini-play",
      "暂停",
      makeMiniSolidPause(15),
      () => bgSession?.player?.togglePlay?.()
    );
    const nextBtn = mkBtn(
      "tcd-mini-btn",
      "下一首",
      makeMiniSvg(["m5 4 10 8-10 8V4Z", "M19 5v14"], 14.5),
      () => void switchBackgroundAudioTrack(1)
    );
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
      () => destroyBackgroundSession()
    );

    controls.append(prevBtn, playBtn, nextBtn, expandBtn, closeBtn);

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

  function syncMiniPlayerCover() {
    if (!bgSession || !miniUi) return;
    const coverSrc = bgSession.coverSrc || bgSession.player?.getCoverSrc?.() || "";
    const coverKey = `${bgSession.kind}:${coverSrc}`;
    if (miniUi.lastCoverKey === coverKey) return;
    miniUi.lastCoverKey = coverKey;
    miniUi.cover.classList.toggle("has-img", Boolean(coverSrc));
    if (coverSrc) {
      const img = document.createElement("img");
      img.alt = "";
      img.decoding = "async";
      img.src = coverSrc;
      miniUi.cover.replaceChildren(img);
    } else if (bgSession.kind === "video") {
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

  function syncMiniPlayerUI() {
    if (!bgSession) {
      hideMiniPlayer();
      return;
    }
    const ui = ensureMiniPlayer();
    const { item, kind, mediaEl, runtimeMeta, playlist, playlistIndex } = bgSession;
    const paused = !mediaEl || mediaEl.paused || mediaEl.ended;
    ui.root.hidden = false;
    ui.root.classList.toggle("is-playing", !paused);
    ui.root.classList.toggle("is-video", kind === "video");

    const displayTitle = runtimeMeta?.title || item.name || "";
    if (ui.titleEl.textContent !== displayTitle) {
      ui.titleEl.textContent = displayTitle;
      ui.titleEl.title = displayTitle;
    }
    syncMiniPlayerCover();

    const dur = Number.isFinite(mediaEl?.duration) && mediaEl.duration > 0
      ? mediaEl.duration
      : (runtimeMeta?.duration > 0 ? runtimeMeta.duration : NaN);
    const cur = mediaEl?.currentTime || 0;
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
      const prevIdx = findAdjacentAudioIndex(playlist, playlistIndex, -1);
      const nextIdx = findAdjacentAudioIndex(playlist, playlistIndex, 1);
      const hasMultipleAudio = prevIdx >= 0 || nextIdx >= 0;
      ui.prevBtn.hidden = !hasMultipleAudio;
      ui.nextBtn.hidden = !hasMultipleAudio;
      ui.prevBtn.disabled = prevIdx < 0;
      ui.nextBtn.disabled = nextIdx < 0;
    } else {
      ui.prevBtn.hidden = true;
      ui.nextBtn.hidden = true;
    }
  }

  function destroyBackgroundSession() {
    bgSwitchController?.abort();
    bgSwitchController = null;
    if (!bgSession) {
      hideMiniPlayer();
      return;
    }
    const prev = bgSession;
    bgSession = null;
    clearMediaSessionMetadata();
    hideMiniPlayer();
    destroySession(prev);
  }

  function parkForegroundSession() {
    if (!fgSession || fgSession.destroyed) return;
    if (bgSession && bgSession !== fgSession) {
      destroyBackgroundSession();
    }
    const sess = fgSession;
    fgSession = null;
    sess.playlist = items.slice();
    sess.playlistIndex = index;
    ensureBgPark().append(sess.player.element);
    bgSession = sess;
    syncMiniPlayerUI();
    syncMediaSessionMetadata();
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
    if (!bgSession || bgSession.destroyed) return;
    bgSwitchController?.abort();
    bgSwitchController = null;
    isRestoringBg = true;
    try {
      const sess = bgSession;
      bgSession = null;
      clearMediaSessionMetadata();
      hideMiniPlayer();

      clearForeground();
      if (Array.isArray(sess.playlist) && sess.playlist.length > 0) {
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

  async function createRichMediaSession(item, type, playlistSnapshot, playlistPosition, controller, { autoPlay = false } = {}) {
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
          syncMiniPlayerCover();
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
        if (sess.destroyed) return;
        if (fgSession === sess) {
          fgSession = null;
          destroySession(sess);
          content.replaceChildren();
          localizeValue(status, () => translate("浏览器无法预览此文件，请下载后打开。"));
        } else if (bgSession === sess) {
          destroyBackgroundSession();
        }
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
          coverUrl: resolved?.coverUrl || "",
          inMemoryBlob: resolved?.inMemoryBlob || null,
          downloadUrl: resolved?.downloadUrl || ""
        });

    sess.player = player;
    sess.mediaEl = kind === "video" ? player.video : player.audio;
    sess.coverSrc = player.getCoverSrc?.() || "";

    const onMediaTick = () => {
      if (bgSession === sess) syncMiniPlayerUI();
    };
    const onMediaEnded = () => {
      if (bgSession !== sess) return;
      if (sess.kind === "audio" && !sess.mediaEl.loop) {
        const nextAudioIdx = findAdjacentAudioIndex(sess.playlist, sess.playlistIndex, 1);
        if (nextAudioIdx >= 0) {
          void switchBackgroundAudioTrack(1);
          return;
        }
      }
      syncMiniPlayerUI();
    };
    for (const evt of ["play", "pause", "timeupdate", "durationchange", "loadedmetadata"]) {
      sess.mediaEl.addEventListener(evt, onMediaTick);
    }
    sess.mediaEl.addEventListener("ended", onMediaEnded);
    sess.unbindMediaEvents = () => {
      for (const evt of ["play", "pause", "timeupdate", "durationchange", "loadedmetadata"]) {
        sess.mediaEl.removeEventListener(evt, onMediaTick);
      }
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

  async function switchBackgroundAudioTrack(step) {
    if (!bgSession || bgSession.kind !== "audio") return;
    const targetIdx = findAdjacentAudioIndex(bgSession.playlist, bgSession.playlistIndex, step);
    if (targetIdx < 0) return;
    const playlistSnapshot = bgSession.playlist;
    const nextEntry = playlistSnapshot[targetIdx];
    if (!nextEntry) return;

    bgSwitchController?.abort();
    const controller = new AbortController();
    bgSwitchController = controller;
    try {
      const nextSess = await createRichMediaSession(
        nextEntry.item,
        nextEntry.type,
        playlistSnapshot,
        targetIdx,
        controller,
        { autoPlay: true }
      );
      if (!nextSess || controller.signal.aborted) {
        destroySession(nextSess);
        return;
      }
      const oldSess = bgSession;
      ensureBgPark().append(nextSess.player.element);
      bgSession = nextSess;
      destroySession(oldSess);
      syncMiniPlayerUI();
      syncMediaSessionMetadata();
    } catch {
      // Keep existing state clean if aborted or failed
    } finally {
      if (bgSwitchController === controller) bgSwitchController = null;
    }
  }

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

  async function show(position) {
    if (position < 0 || position >= items.length) return;
    const target = items[position];
    if (bgSession && !bgSession.destroyed && bgSession.item.id === target.item.id) {
      bgSession.playlist = items.slice();
      bgSession.playlistIndex = position;
      await restoreBackgroundToDialog();
      return;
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
      if (isRichMedia && bgSession) {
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
    if (fgSession && !fgSession.destroyed) {
      const keepAudio = fgSession.kind === "audio" && !fgSession.mediaEl.paused && !fgSession.mediaEl.ended;
      const keepVideoPip = fgSession.kind === "video" && document.pictureInPictureElement === fgSession.mediaEl;
      if (keepAudio || keepVideoPip) {
        parkForegroundSession();
      }
    }
    clearForeground();
  });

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

  const openPreview = (selected, entries) => {
    items = entries.filter(item => item.kind !== "folder").map(item => ({ item, type: previewType(item) }));
    return show(items.findIndex(({ item }) => item.id === selected.id));
  };
  openPreview.stopBackground = destroyBackgroundSession;
  openPreview.stopAll = () => {
    destroyBackgroundSession();
    clearForeground();
    if (dialog.open) dialog.close();
  };
  return openPreview;
}
