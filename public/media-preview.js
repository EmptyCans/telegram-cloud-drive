import { isClientOnlyFile, isDocumentPreview, previewType } from "./media-types.js";
import { fileIcon } from "./file-icons.js";
import { formatEntryKind, formatEntrySize } from "./entry-format.js";
import { clearLocalizedValue, localizeValue } from "./drive-i18n.js";
import { createImageViewer } from "./media-controls.js";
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

export function createMediaPreview(dialog, {
  load,
  download,
  address,
  openTab,
  openClient = null,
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
  let loadTimer = 0;
  let hintHideTimer = 0;
  let keyPulseTimer = 0;
  let memoryDismissed = readStorage(HINT_DISMISSED_KEY) === "1";
  let memoryShortcutUses = Number.parseInt(readStorage(HINT_USES_KEY) ?? "0", 10) || 0;
  dialog.tabIndex = -1;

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

  function clear() {
    clearTimeout(loadTimer);
    loadTimer = 0;
    request?.abort();
    activeSidecarsPromise = null;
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
    index = position;
    clear();
    const controller = new AbortController();
    request = controller;
    const { item, type } = items[index];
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
    renderDetails(item);
    counter.textContent = (index + 1) + " / " + items.length;
    previous.disabled = index === 0;
    next.disabled = index === items.length - 1;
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
      if (isDocumentPreview(type) || /^(audio|video)\//.test(type)) {
        const isRichMedia = /^(audio|video)\//.test(type);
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
  dialog.addEventListener("close", () => { if (!dialog.open) clear(); });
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
    if (!dialog.open || event.altKey || event.ctrlKey || event.metaKey) return;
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

  return (selected, entries) => {
    items = entries.filter(item => item.kind !== "folder").map(item => ({ item, type: previewType(item) }));
    return show(items.findIndex(({ item }) => item.id === selected.id));
  };
}
