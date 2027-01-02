import { bindShareMenu } from "../core/share-menu.js";
import { createMediaPreview } from "../media/media-preview.js";
import { PLAYLIST_LARGE_FOLDER_THRESHOLD, isPlayableAudioEntry } from "../media/media-playlist.js";
import { isClientOnlyFile, previewType } from "../media/media-types.js";
import { observeCovers } from "../media/media-covers.js";
import {
  encodeMediaMetaHeader,
  formatCompactDuration,
  formatEntryMediaSummary,
  getEntryMediaMeta,
  inferCoverMediaType
} from "../media/media-meta.js";
import { fileIcon } from "../core/file-icons.js";
import { bindListActionsSync, createScrollLineBox, entryExtension, formatEntryDate, formatEntryKind, formatEntrySize, populateDisplayName } from "../core/entry-format.js";
import { clearLocalizedValue, language, localizeDrive, localizeValue, translate } from "../core/drive-i18n.js";
import { matchSidecarTracks, splitFileStem } from "../media/media-tracks.js";
import { mountDiagnosticsConsole } from "../core/diagnostics.js";
import { bindViewSwitch } from "../core/view-switch.js";
import { createUploadFeedback, droppedItems, pastedFiles, selectedDirectoryItems, uploadDirectories, uploadFile } from "../core/uploads.js";
import { bindAddDock, bindFilterDrawer, bindSidebarTreeToggle, choiceDialog, copyTextSafely, createContextMenuController, createFloatingActionMenuController, createMoreIcon, createToastManager, enhanceSelects, joinMenuGroups, promptInput, runVisualRefresh, setAlertBox, syncHeaderHeight } from "../core/ui-feedback.js";

const $ = (id) => document.getElementById(id);
localizeDrive();
enhanceSelects();
syncHeaderHeight();
const toasts = createToastManager(translate);
mountDiagnosticsConsole({
  translate,
  localizeValue,
  onNotify: (msg, isErr = false) => toasts.show(msg, { level: isErr ? "error" : "success" })
});
let contextMenu;
const actionMenus = createFloatingActionMenuController({ onBeforeOpen: () => contextMenu?.close(false) });
let folderCode = folderCodeFromPath(location.pathname);
let currentFolderId = "";
let rootFolderCode = folderCode;
let rootFolderName = "";
let isAtSharedRoot = true;
let pendingUploadTarget;
const dropZone = document.querySelector(".inbox-file-list");
const sortSelect = $("inbox-search").elements.sort;
const input = $("inbox-files");
const directoryInput = $("inbox-directory");
const addWrap = $("inbox-add-wrap");
const addTrigger = $("inbox-add-trigger");
function pickInboxUpload(kind, target = undefined) {
  pendingUploadTarget = target;
  const el = kind === "directory" ? directoryInput : input;
  el.click();
}
const addDock = bindAddDock(addWrap, addTrigger, $("inbox-add-menu"), {
  translate,
  onPickFiles: () => pickInboxUpload("files"),
  onPickDirectory: () => pickInboxUpload("directory"),
  onSaveNote: async (file) => (await uploadFiles([file])) > 0
});
bindFilterDrawer($("inbox-filter-toggle"), $("inbox-toolbar-filters"));
const panel = $("inbox-panel");
const chooseDirectory = $("inbox-choose-directory");
const mkdir = $("inbox-mkdir");
const status = $("inbox-status");
const statusBanner = $("inbox-status-banner");
const statusActions = $("inbox-status-actions");
const modeBadge = $("inbox-mode-badge");
const uploadLimit = $("inbox-upload-limit");
const sidebar = $("inbox-sidebar");
const treeToggle = $("inbox-tree-toggle");
const treeClose = $("inbox-tree-close");
const emptyWrap = $("inbox-empty-wrap");
const emptyActions = $("inbox-empty-actions");
const pageSize = 50;
let page = 0;
let visibleEntries = [];
let hasMore = false;
let maxUploadMiB;
let isImageHost = false;
let allowUpload = false;
let listing = 0;
let query = "";
let fileType = "";
let recursive = false;
let isRecursiveResults = false;
let sort = sortSelect.value;
let navigating = false;
let loadingMore = false;
let searchTimer;
let treeSnapshot;
let folderCodeById = new Map();
let inboxFoldersById = new Map();
let sharedRootId = "";
let inboxPlaylistRestored = false;
let inboxFolderEnqueueBusy = false;
let uploadAbort = null;

const setSidebarOpen = bindSidebarTreeToggle({
  layout: panel,
  sidebar,
  toggle: treeToggle,
  closeBtn: treeClose,
  storageKey: "cloud-drive-inbox-tree-collapsed",
  translate
});

function setInboxStatus(message = "", { error = false, level = null, showHome = false, onRetry = null } = {}) {
  clearLocalizedValue(status);
  setAlertBox(status, message, { error, toggleHidden: false });
  statusBanner.classList.toggle("is-error", error);
  statusBanner.hidden = !message;
  statusActions.replaceChildren();
  if (message) {
    if (onRetry) {
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      localizeValue(retryBtn, () => translate("重试"));
      retryBtn.addEventListener("click", () => onRetry());
      statusActions.append(retryBtn);
    }
    if (showHome) {
      const homeLink = document.createElement("a");
      homeLink.href = "/";
      homeLink.className = "action-link-btn";
      localizeValue(homeLink, () => translate("返回首页"));
      statusActions.append(homeLink);
    }
    toasts.show(message, { level: level ?? (error ? "error" : "success") });
  }
}

let covers;
const more = $("inbox-more");
const moreRetry = $("inbox-more-retry");
const moreObserver = new IntersectionObserver(entries => {
  if (!more.hidden && entries.some(entry => entry.isIntersecting)) void loadMore();
}, { rootMargin: "80px" });

function showMore(available) {
  moreObserver.unobserve(more);
  more.hidden = !available;
  if (!available) {
    clearLocalizedValue(more);
    more.textContent = "";
  }
  if (available) moreObserver.observe(more);
}

const viewSwitch = $("inbox-view-switch");
const inboxHeading = $("inbox-entries-heading");
const syncInboxListColumns = bindListActionsSync(
  document.querySelector(".inbox-file-list"),
  inboxHeading,
  $("inbox-entries"),
  () => !$("inbox-entries").classList.contains("entries-grid"),
  ":scope > li > .actions"
);
bindViewSwitch(viewSwitch, "cloud-drive-inbox-view", "grid", (view) => {
  const grid = view === "grid";
  actionMenus.close();
  contextMenu?.close(false);
  $("inbox-entries").classList.toggle("entries-grid", grid);
  if (inboxHeading) inboxHeading.hidden = grid || visibleEntries.length === 0;
  syncInboxListColumns();
});

function folderCodeFromPath(pathname) {
  return pathname.match(/^\/s\/([a-zA-Z0-9_-]{12}|[a-f0-9]{18})$/)?.[1];
}

function folderAddress(code) {
  return "/s/" + code;
}

function folderQuery(fields, target = folderCode) {
  return "/api/inbox/" + target + "?" + new URLSearchParams(fields);
}

async function request(path, options = {}) {
  const { timeoutMs = 20000, ...fetchOptions } = options;
  const signal = fetchOptions.signal !== undefined
    ? fetchOptions.signal
    : (timeoutMs > 0 && typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined);
  let response;
  try {
    response = await fetch(path, { ...fetchOptions, ...(signal ? { signal } : {}), credentials: "omit" });
  } catch (error) {
    if (error?.name === "TimeoutError") throw Object.assign(new Error(translate("请求超时，请重试。")), { name: "TimeoutError" });
    if (error?.name === "AbortError") throw error;
    throw new Error(translate("网络连接失败，请重试。"));
  }
  if (!response.ok) {
    const { error } = await response.json().catch(() => ({}));
    const fallback = response.status === 429
      ? "请求过于频繁，请稍后重试。"
      : (response.status === 413 ? "文件超过上传限制。" : "请求失败，请稍后重试。");
    throw Object.assign(new Error(translate(error || fallback)), { status: response.status });
  }
  return response;
}

function fileAddress(item) {
  return "/api/share/" + item.folder_file_code + "/download";
}

async function downloadFile(item) {
  const blob = await (await request(fileAddress(item), { timeoutMs: 0 })).blob();
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = item.name;
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
}

function previewAddress(item) {
  return new URL("/s/" + item.folder_file_code, location.origin).href;
}

function openInLocalClient(item) {
  const params = new URLSearchParams({ id: item.id, origin: location.origin });
  if (currentFolderId) params.set("folder", currentFolderId);
  const deepLink = "tcd://open?" + params.toString();
  const anchor = document.createElement("a");
  anchor.href = deepLink;
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  toasts.show(translate("正在唤起本地客户端… 若未弹出，请先启动一次桌面客户端以注册 tcd:// 协议。"), { level: "info" });
}

async function resolveInboxSidecars(item, signal) {
  const type = previewType(item);
  const kind = type?.startsWith("video/") ? "video" : (type?.startsWith("audio/") ? "audio" : "");
  if (!kind) return [];

  const sameLoadedFolder =
    (!item.parent_id || !currentFolderId || item.parent_id === currentFolderId) &&
    page === 0 &&
    !hasMore &&
    !query &&
    !fileType &&
    !isRecursiveResults;

  let candidates = visibleEntries;
  if (!sameLoadedFolder) {
    const { stem } = splitFileStem(item.name);
    if (!stem) return [];
    const targetCode = (item.parent_id && folderCodeById.get(item.parent_id)) || folderCode;
    const resp = await request(folderQuery({ q: stem, sort: "name", offset: "0" }, targetCode), { signal });
    const data = await resp.json().catch(() => null);
    candidates = data?.entries || [];
  }

  const usable = candidates.filter((cand) => cand && cand.folder_file_code && !isClientOnlyFile(cand));
  return matchSidecarTracks(item.name, kind, usable, {
    mediaId: item.id,
    preferredLang: language,
    buildUrl: (cand) => fileAddress(cand)
  }).map((t) => ({ ...t, credentials: "omit" }));
}

function inboxFolderPath(folderId) {
  const chain = [];
  const seen = new Set();
  for (let cur = inboxFoldersById.get(folderId); cur && !seen.has(cur.id); cur = inboxFoldersById.get(cur.parent_id)) {
    seen.add(cur.id);
    chain.unshift(cur);
    if (sharedRootId && cur.id === sharedRootId) break;
  }
  return chain;
}

function resolveInboxFolderLabel(parentId) {
  if (!parentId) return "/";
  const chain = inboxFolderPath(parentId);
  if (!chain.length) return "";
  return "/" + chain.map((f) => f.name).join("/");
}

function isInboxFolderInScope(parentId, scopeRootId) {
  if (!parentId || !scopeRootId) return false;
  if (parentId === scopeRootId) return true;
  const seen = new Set();
  for (let cur = inboxFoldersById.get(parentId); cur && !seen.has(cur.id); cur = inboxFoldersById.get(cur.parent_id)) {
    seen.add(cur.id);
    if (cur.id === scopeRootId) return true;
  }
  return false;
}

const preview = createMediaPreview($("inbox-preview"), {
  load: async (item, _type, signal) => (await request(fileAddress(item), { signal })).blob(),
  download: downloadFile,
  address: (item) => {
    const base = previewAddress(item);
    const mm = encodeMediaMetaHeader(getEntryMediaMeta(item));
    if (!mm) return base;
    const u = new URL(base);
    u.searchParams.set("mm", mm);
    return u.href;
  },
  openTab: item => window.open(previewAddress(item), "_blank", "noopener,noreferrer"),
  openClient: openInLocalClient,
  resolveMediaSource: (item) => {
    const dl = fileAddress(item);
    const ver = String(item.size ?? "");
    const mediaMeta = getEntryMediaMeta(item);
    return {
      src: `${dl}?preview=1${ver ? `&v=${encodeURIComponent(ver)}` : ""}`,
      downloadUrl: dl,
      coverUrl: mediaMeta?.has_thumb ? `${dl}?thumb=1${ver ? `&v=${encodeURIComponent(ver)}` : ""}` : "",
      mediaKey: `share:${item.folder_file_code}`,
      mediaMeta,
      publicAccess: true
    };
  },
  resolveSidecars: resolveInboxSidecars,
  fetchContextPage: async ({ source, offset, limit, signal }) => {
    const typeParam = source.queryAudioOnly ? "audio" : (source.fileType || "");
    const targetCode = source.folderCode || folderCode;
    const resp = await request(folderQuery({
      q: source.query || "",
      type: typeParam,
      sort: source.sort || "created-desc",
      offset: String(offset),
      limit: String(limit),
      tree: "0",
      ...(source.recursive ? { recursive: "1" } : {})
    }, targetCode), { signal });
    return resp.json();
  },
  getViewContext: () => ({
    scope: "inbox",
    parentId: currentFolderId || null,
    folderCode,
    query,
    tag: "",
    fileType,
    sort,
    recursive: isRecursiveResults,
    pageOffset: 0,
    rawPageCount: visibleEntries.length,
    hasMore
  }),
  resolveFolderLabel: resolveInboxFolderLabel,
  isFolderInScope: isInboxFolderInScope,
  onLargeFolderConfirm: ({ loadedCount }) => choiceDialog({
    title: "播放列表",
    message: translate("当前目录已加载 {count} 首音频，是否继续加载剩余全部音频？", { count: loadedCount }),
    choices: [
      { label: translate("继续全部加载"), value: "all", primary: true },
      { label: translate("仅使用已加载曲目"), value: "partial" }
    ]
  }, translate).then((choice) => choice === "all"),
  onPlaylistNotice: (msg, level) => toasts.show(msg, { level: level || "info" }),
  playlistStorageKey: () => `tcd-playlist-inbox:${rootFolderCode || folderCode}`,
  playlistStorageKind: "session",
  allowLocalTrackLoad: false,
  translate
});

function localizedButton(key, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  localizeValue(btn, () => translate(key));
  btn.addEventListener("click", onClick);
  return btn;
}

async function playInboxTrackNext(item) {
  const res = await preview.playNextTrack(item);
  if (!res) return;
  if (res.alreadyCurrent) {
    toasts.show(translate("「{name}」正在播放中", { name: item.name }), { level: "info" });
  } else {
    toasts.show(translate("已设为下一首播放：「{name}」", { name: item.name }), { level: "success" });
  }
}

async function enqueueInboxSingleTrack(item) {
  const res = await preview.enqueueTracks([item], { autoPlay: true });
  if (res.addedCount === 0 && res.duplicateCount > 0) {
    toasts.show(translate("「{name}」已在播放列表中", { name: item.name }), { level: "info" });
  } else if (res.addedCount > 0) {
    toasts.show(translate("已加入播放列表：「{name}」", { name: item.name }), { level: "success" });
  }
}

async function enqueueInboxFolderAudio(folder, { replace = false, query: filterQuery = "", recursive: useRecursive = true } = {}) {
  const targetCode = folder?.folder_code;
  if (!targetCode || inboxFolderEnqueueBusy) return;
  inboxFolderEnqueueBusy = true;
  const folderName = folder?.name || "/";
  let loadingToast = null;
  const toastTimer = setTimeout(() => {
    loadingToast = toasts.show(
      translate("正在读取「{name}」中的音频…", { name: folderName }),
      { level: "info", duration: 0 }
    );
  }, 350);
  try {
    const collected = [];
    let offset = 0;
    let promptChecked = false;
    while (true) {
      const resp = await request(folderQuery({
        type: "audio",
        sort: "name-asc",
        offset: String(offset),
        limit: "200",
        tree: "0",
        ...(useRecursive ? { recursive: "1" } : {}),
        ...(filterQuery ? { q: filterQuery } : {})
      }, targetCode));
      const data = await resp.json();
      const batch = Array.isArray(data?.entries) ? data.entries : [];
      collected.push(...batch);
      offset += batch.length;
      if (!data?.hasMore || !batch.length) break;
      if (!promptChecked && collected.length >= PLAYLIST_LARGE_FOLDER_THRESHOLD) {
        promptChecked = true;
        const choice = await choiceDialog({
          title: "播放列表",
          message: translate("当前目录已加载 {count} 首音频，是否继续加载剩余全部音频？", { count: collected.length }),
          choices: [
            { label: translate("继续全部加载"), value: "all", primary: true },
            { label: translate("仅使用已加载曲目"), value: "partial" }
          ]
        }, translate);
        if (choice !== "all") break;
      }
    }
    clearTimeout(toastTimer);
    loadingToast?.close();
    loadingToast = null;

    const res = await preview.enqueueTracks(collected, {
      replace,
      autoPlay: true,
      sortNatural: true,
      rootFolderId: folder.id || null,
      folderMap: inboxFoldersById
    });
    const skipSuffix = res.skippedClientOnly > 0
      ? translate("（已跳过 {skipped} 首客户端大文件）", { skipped: res.skippedClientOnly })
      : "";
    if (res.addedCount === 0 && res.duplicateCount === 0) {
      if (res.skippedClientOnly > 0) {
        toasts.show(translate("该目录下没有可在网页端播放的音频（已跳过 {skipped} 首客户端大文件）", { skipped: res.skippedClientOnly }), { level: "info" });
      } else {
        toasts.show(translate("该目录下没有可播放的音频文件"), { level: "info" });
      }
      return;
    }
    if (!replace && res.addedCount === 0 && res.duplicateCount > 0) {
      toasts.show(translate("所选音频均已在播放列表中"), { level: "info" });
      return;
    }
    const mainText = replace
      ? translate("开始播放「{name}」中的 {count} 首音频", { name: folderName, count: res.totalCount })
      : translate("已将 {count} 首音频加入播放列表", { count: res.addedCount });
    toasts.show(mainText + skipSuffix, { level: res.skippedClientOnly > 0 ? "info" : "success" });
  } catch (error) {
    toasts.show(error.message || translate("请求失败，请稍后重试。"), { level: "error" });
  } finally {
    clearTimeout(toastTimer);
    loadingToast?.close();
    inboxFolderEnqueueBusy = false;
  }
}

function renderEntry(item) {
  const row = document.createElement("li");
  row.className = "entry-openable";
  const isFolder = item.kind === "folder";
  const clientOnly = isClientOnlyFile(item);
  const type = previewType(item);
  const href = isFolder ? folderAddress(item.folder_code) : previewAddress(item);

  const tile = document.createElement("span");
  tile.className = "file-tile" + (isFolder ? " folder-tile" : "");
  tile.setAttribute("aria-hidden", "true");
  const mediaMeta = !isFolder ? getEntryMediaMeta(item) : null;
  const coverType = !isFolder ? inferCoverMediaType(item, type) : "";
  if (isFolder) {
    const icon = document.createElement("span");
    icon.className = "icon icon-folder";
    tile.append(icon);
  } else {
    tile.append(fileIcon(item.name, type));
    if (mediaMeta?.thumb_hash) {
      tile.dataset.thumbHash = mediaMeta.thumb_hash;
      if (coverType) tile.dataset.coverType = coverType;
    }
    if (!clientOnly) {
      const dlUrl = fileAddress(item);
      if (type?.startsWith("image/")) {
        tile.dataset.coverType = type;
        tile.dataset.coverSource = dlUrl;
      } else if (coverType.startsWith("video/")) {
        tile.dataset.coverType = coverType;
        if (mediaMeta?.has_thumb) tile.dataset.coverSource = dlUrl + "?thumb=1";
        else if (type?.startsWith("video/")) tile.dataset.coverSource = dlUrl;
      } else if (coverType.startsWith("audio/") && mediaMeta?.has_thumb) {
        tile.dataset.coverType = coverType;
        tile.dataset.coverSource = dlUrl + "?thumb=1";
      }
    }
    if (mediaMeta?.duration > 0) {
      const durBadge = document.createElement("span");
      durBadge.className = "tile-duration-badge";
      durBadge.textContent = formatCompactDuration(mediaMeta.duration);
      tile.append(durBadge);
    }
  }

  const name = document.createElement("div");
  name.className = "entry-name";
  const titleWrap = document.createElement("div");
  titleWrap.className = "entry-title-wrap";
  const open = document.createElement("a");
  open.className = "entry-title";
  open.setAttribute("aria-label", item.name);
  open.title = item.name;
  open.href = href;
  if (isFolder) {
    if (isRecursiveResults) {
      open.target = "_blank";
      open.rel = "noopener noreferrer";
    } else {
      open.dataset.folderLink = "";
    }
  }
  if (isImageHost) open.dataset.noShareMenu = "1";
  populateDisplayName(open, item.name, isFolder, query);
  if (!isFolder) {
    open.addEventListener("click", (event) => {
      if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      preview(item, visibleEntries);
    });
  }
  titleWrap.append(open);
  name.append(titleWrap);
  if (mediaMeta) {
    const durText = mediaMeta.duration > 0 ? formatCompactDuration(mediaMeta.duration) : "";
    const detailText = formatEntryMediaSummary(mediaMeta, { includeDuration: false });
    if (durText || detailText) {
      const mediaSub = document.createElement("div");
      mediaSub.className = "entry-media-sub" + (!detailText ? " is-dur-only" : "");
      if (durText) {
        const durSpan = document.createElement("span");
        durSpan.className = "entry-media-dur";
        durSpan.textContent = durText;
        mediaSub.append(durSpan);
      }
      if (detailText) {
        const detailSpan = document.createElement("span");
        detailSpan.className = "entry-media-detail";
        detailSpan.textContent = detailText;
        mediaSub.append(detailSpan);
      }
      mediaSub.title = [durText, detailText].filter(Boolean).join(" · ");
      name.append(mediaSub);
    }
  }

  const meta = document.createElement("div");
  meta.className = "entry-meta";
  const kind = document.createElement("span");
  kind.className = "entry-kind";
  localizeValue(kind, () => translate(formatEntryKind(item)));
  const statsRow = document.createElement("div");
  statsRow.className = "entry-info-line entry-stats-row scroll-fade-line";
  statsRow.append(kind);
  if (!isFolder && Number.isFinite(item.size)) {
    const size = document.createElement("small");
    size.className = "entry-size";
    size.textContent = formatEntrySize(item.size);
    statsRow.append(size);
  }
  if (item.created_at) {
    const time = document.createElement("time");
    time.dateTime = item.created_at;
    localizeValue(time, () => formatEntryDate(item.created_at));
    statsRow.append(time);
  }
  meta.append(createScrollLineBox(statsRow, "entry-stats-box"));
  name.append(meta);

  const triggerDownload = async () => {
    if (clientOnly) {
      toasts.show(translate("该文件由本地客户端上传，请使用本地客户端下载或打开。"), { level: "info" });
      return;
    }
    if (row.getAttribute("aria-busy") === "true") return;
    row.setAttribute("aria-busy", "true");
    toasts.show(translate("正在准备下载…"), { level: "info", duration: 2200 });
    try {
      await downloadFile(item);
      toasts.show(translate("已交给浏览器下载"), { level: "success" });
    } catch (error) {
      toasts.show(error.message || translate("请求失败，请稍后重试。"), { level: "error" });
    } finally {
      row.removeAttribute("aria-busy");
    }
  };

  const fullUrl = new URL(href, location.origin).href;
  const copyShareUrl = () => copyTextSafely(fullUrl, (msg) => toasts.show(msg), "已复制公开链接", translate);

  const actions = document.createElement("div");
  actions.className = "row actions";
  const badge = document.createElement("span");
  badge.className = "entry-extension" + (isFolder ? " is-folder" : "");
  if (isFolder) {
    badge.textContent = "DIR";
    localizeValue(badge, () => translate("文件夹"), "@title");
  } else {
    const ext = entryExtension(item.name);
    badge.textContent = badge.title = (ext || "FILE").toUpperCase();
  }
  actions.append(badge);

  if (!isFolder && !clientOnly) {
    const dlBtn = localizedButton("下载", () => void triggerDownload());
    dlBtn.className = "grid-primary-action";
    actions.append(dlBtn);
  } else if (!isFolder && clientOnly) {
    const infoBtn = localizedButton("客户端打开", () => preview(item, visibleEntries));
    infoBtn.className = "grid-primary-action";
    actions.append(infoBtn);
  } else if (!isImageHost) {
    const copyBtn = localizedButton("复制链接", () => void copyShareUrl());
    copyBtn.className = "grid-primary-action";
    actions.append(copyBtn);
  }

  const details = document.createElement("details");
  const summary = document.createElement("summary");
  summary.append(createMoreIcon(16));
  localizeValue(summary, () => translate("更多操作"), "@aria-label");
  const menu = document.createElement("div");
  menu.className = "action-panel";
  details.append(summary, menu);

  const playableAudio = !isFolder && !clientOnly && isPlayableAudioEntry(item, { isLocalMode: false });

  if (isFolder) {
    menu.append(
      localizedButton("打开", () => { if (!addTrigger.disabled) void navigateFolder(item.folder_code, "push"); }),
      localizedButton("在新标签页打开", () => window.open(fullUrl, "_blank", "noopener,noreferrer"))
    );
    if (!isImageHost) {
      menu.append(
        localizedButton("播放全部音频", () => void enqueueInboxFolderAudio(item, { replace: true })),
        localizedButton("加入播放列表", () => void enqueueInboxFolderAudio(item, { replace: false })),
        localizedButton("复制链接", () => void copyShareUrl())
      );
    }
  } else if (clientOnly) {
    menu.append(
      localizedButton("查看说明", () => preview(item, visibleEntries)),
      localizedButton("在客户端中打开", () => openInLocalClient(item))
    );
    if (!isImageHost) {
      menu.append(localizedButton("复制链接", () => void copyShareUrl()));
    }
  } else {
    menu.append(localizedButton("预览", () => preview(item, visibleEntries)));
    if (playableAudio) {
      menu.append(
        localizedButton("下一首播放", () => void playInboxTrackNext(item)),
        localizedButton("加入播放列表", () => void enqueueInboxSingleTrack(item))
      );
    }
    menu.append(
      localizedButton("在新标签页打开", () => window.open(fullUrl, "_blank", "noopener,noreferrer")),
      localizedButton("下载", () => void triggerDownload())
    );
    if (!isImageHost) {
      menu.append(localizedButton("复制链接", () => void copyShareUrl()));
    }
  }
  actionMenus.attach(details, summary, menu);
  actions.append(details);

  const nameZone = document.createElement("span");
  nameZone.className = "entry-name-zone";
  nameZone.setAttribute("aria-hidden", "true");

  row.append(nameZone, tile, name, actions);
  row.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if (open.contains(event.target) || actions.contains(event.target) || event.target.closest(".scroll-line-arrow")) return;
    if (!$("inbox-entries").classList.contains("entries-grid") && !event.target.closest(".entry-name-zone, .file-tile, .entry-title-wrap")) return;
    if (isFolder) open.click();
    else preview(item, visibleEntries);
  });
  row.addEventListener("contextmenu", (event) => {
    const primary = isFolder
      ? [
          localizedButton("打开", () => { if (!addTrigger.disabled) void navigateFolder(item.folder_code, "push"); }),
          localizedButton("在新标签页打开", () => window.open(fullUrl, "_blank", "noopener,noreferrer"))
        ]
      : clientOnly
        ? [
            localizedButton("查看说明", () => preview(item, visibleEntries)),
            localizedButton("在客户端中打开", () => openInLocalClient(item))
          ]
        : [
            localizedButton("预览", () => preview(item, visibleEntries)),
            ...(playableAudio
              ? [
                  localizedButton("下一首播放", () => void playInboxTrackNext(item)),
                  localizedButton("加入播放列表", () => void enqueueInboxSingleTrack(item))
                ]
              : []),
            localizedButton("在新标签页打开", () => window.open(fullUrl, "_blank", "noopener,noreferrer")),
            localizedButton("下载", () => void triggerDownload())
          ];
    const playlistGroup = isFolder && !isImageHost
      ? [
          localizedButton("播放全部音频", () => void enqueueInboxFolderAudio(item, { replace: true })),
          localizedButton("加入播放列表", () => void enqueueInboxFolderAudio(item, { replace: false }))
        ]
      : [];
    const secondary = !isImageHost
      ? [localizedButton("复制链接", () => void copyShareUrl())]
      : [];
    contextMenu?.open(event, joinMenuGroups([primary, playlistGroup, secondary]), row);
  });
  return row;
}

function renderBreadcrumbs(data) {
  const path = $("inbox-path");
  const current = $("inbox-title").parentElement;
  const byId = new Map((data.folders ?? []).map(item => [item.id, item]));
  const ancestors = [];
  const seen = new Set();
  for (let id = data.parent; !data.root && byId.has(id) && !seen.has(id); id = byId.get(id).parent_id) {
    seen.add(id);
    const item = byId.get(id);
    const crumb = document.createElement("li");
    const link = document.createElement("a");
    link.href = folderAddress(item.folder_code);
    link.dataset.folderLink = "";
    link.textContent = item.name;
    link.title = item.name;
    crumb.append(link);
    ancestors.push(crumb);
    if (id === data.rootId) break;
  }
  ancestors.reverse();
  if (ancestors.length < 3) {
    path.replaceChildren(...ancestors, current);
    return;
  }

  const collapsed = document.createElement("li");
  const menu = document.createElement("details");
  menu.className = "inbox-path-menu";
  const trigger = document.createElement("summary");
  trigger.textContent = "…";
  localizeValue(trigger, () => translate("上级目录"), "@aria-label");
  const links = document.createElement("div");
  links.className = "action-panel";
  links.append(...ancestors.slice(1).map(crumb => crumb.firstElementChild));
  menu.append(trigger, links);
  collapsed.append(menu);
  path.replaceChildren(ancestors[0], collapsed, current);
}

function renderFolderTree(data) {
  const tree = $("inbox-tree");
  const children = new Map();
  const current = data.id;
  const rootId = data.rootId ?? data.folders.find(item => item.parent_id === null)?.id ?? null;
  const byId = new Map(data.folders.map(item => [item.id, item]));
  const ancestors = new Set();
  for (let item = byId.get(current); item && !ancestors.has(item.id); item = byId.get(item.parent_id)) {
    ancestors.add(item.id);
  }
  const snapshot = JSON.stringify([rootId, data.folders]);
  if (snapshot === treeSnapshot) {
    for (const link of tree.querySelectorAll(".tree-folder")) {
      if (link.dataset.folderId === current) link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    }
    for (const toggle of tree.querySelectorAll('.tree-toggle[aria-expanded="false"]')) {
      if (toggle.dataset.folder !== current && ancestors.has(toggle.dataset.folder)) toggle.click();
    }
    return;
  }
  const expanded = new Set([...tree.querySelectorAll('[aria-expanded="true"]')].map(toggle => toggle.dataset.folder));
  for (const item of data.folders) {
    if (!children.has(item.parent_id)) children.set(item.parent_id, []);
    children.get(item.parent_id).push(item);
  }
  const topFolders = rootId !== null ? (children.get(rootId) ?? []) : [];
  function branch(parent, isTop = false) {
    const list = document.createElement("ul");
    list.className = isTop ? "inbox-tree-root" : "folder-tree";
    for (const item of children.get(parent) ?? []) {
      const node = document.createElement("li");
      const row = document.createElement("div");
      row.className = "tree-row";
      node.append(row);
      if (children.has(item.id)) {
        const nested = branch(item.id, false);
        const toggle = document.createElement("button");
        toggle.type = "button";
        toggle.className = "tree-toggle";
        toggle.dataset.folder = item.id;
        localizeValue(toggle, () => translate("{name}的子目录", { name: item.name }), "@aria-label");
        const setExpanded = open => {
          nested.hidden = !open;
          toggle.setAttribute("aria-expanded", String(open));
        };
        setExpanded(tree.childElementCount ? expanded.has(item.id) : (item.id !== current && ancestors.has(item.id)));
        toggle.addEventListener("click", () => setExpanded(nested.hidden));
        row.append(toggle);
        node.append(nested);
      }
      const link = document.createElement("a");
      link.className = "tree-folder";
      link.dataset.folderId = item.id;
      link.dataset.folderLink = "";
      link.href = folderAddress(item.folder_code);
      link.title = item.name;
      if (item.id === current) link.setAttribute("aria-current", "location");
      const icon = document.createElement("span");
      icon.className = "icon icon-folder";
      icon.setAttribute("aria-hidden", "true");
      const name = document.createElement("span");
      name.className = "tree-folder-name";
      name.textContent = item.name;
      link.append(icon, name);
      row.append(link);
      row.addEventListener("contextmenu", (event) => {
        const folderUrl = new URL(folderAddress(item.folder_code), location.origin).href;
        const primary = [
          localizedButton("打开", () => { if (!addTrigger.disabled) void navigateFolder(item.folder_code, "push"); }),
          localizedButton("在新标签页打开", () => window.open(folderUrl, "_blank", "noopener,noreferrer"))
        ];
        const playlistGroup = !isImageHost
          ? [
              localizedButton("播放全部音频", () => void enqueueInboxFolderAudio(item, { replace: true })),
              localizedButton("加入播放列表", () => void enqueueInboxFolderAudio(item, { replace: false }))
            ]
          : [];
        const secondary = !isImageHost
          ? [localizedButton("复制链接", () => void copyTextSafely(folderUrl, (msg) => toasts.show(msg), "已复制公开链接", translate))]
          : [];
        contextMenu?.open(event, joinMenuGroups([primary, playlistGroup, secondary]), row);
      });
      list.append(node);
    }
    return list;
  }
  const hasSubfolders = topFolders.length > 0;
  if (hasSubfolders) tree.replaceChildren(branch(rootId, true));
  else tree.replaceChildren();
  treeSnapshot = snapshot;
  sidebar.hidden = !hasSubfolders;
  if (treeToggle) treeToggle.hidden = !hasSubfolders;
}

function syncInboxScopeUi() {
  const scopeBtn = $("inbox-search-scope");
  if (scopeBtn) scopeBtn.setAttribute("aria-pressed", String(recursive));
  const qInput = $("inbox-query");
  if (qInput) {
    const labelKey = () => translate(recursive ? "搜索当前目录及子目录" : "搜索当前目录");
    localizeValue(qInput, labelKey, "placeholder");
    localizeValue(qInput, labelKey, "@aria-label");
  }
}

async function loadFolder(target = folderCode, offsetPage = 0, historyMode, filters = { query, fileType, sort, recursive }, includeTree = offsetPage === 0) {
  const sequence = ++listing;
  showMore(false);
  moreRetry.hidden = true;
  if (offsetPage === 0) setInboxStatus("");
  const timeout = AbortSignal.timeout(15000);
  let data;
  const useRecursive = Boolean(filters.recursive && (filters.query || filters.fileType));
  try {
    const response = await request(folderQuery({
      offset: offsetPage * pageSize, q: filters.query, sort: filters.sort, type: filters.fileType,
      ...(useRecursive ? { recursive: "1" } : {}),
      ...(includeTree ? {} : { tree: "0" })
    }, target), { signal: timeout });
    data = await response.json();
  } catch (error) {
    if (sequence !== listing) return;
    if (hasMore && error.status !== 404) {
      if (offsetPage > 0) moreRetry.hidden = false;
      else showMore(true);
    }
    if (timeout.aborted) throw new Error(translate("文件夹加载超时，请重试。"));
    throw error;
  }
  if (sequence !== listing) return;
  isRecursiveResults = useRecursive;
  const grid = $("inbox-entries");
  if (offsetPage > 0) {
    const rows = document.createDocumentFragment();
    const existing = new Set(visibleEntries.map(item => item.id));
    const added = data.entries.filter(item => !existing.has(item.id));
    visibleEntries.push(...added);
    for (const item of added) rows.append(renderEntry(item));
    covers.observe(rows);
    grid.append(rows);
    syncInboxListColumns();
    page = offsetPage;
    hasMore = data.hasMore;
    showMore(hasMore);
    return;
  }
  if (historyMode === "push") history.pushState(null, "", folderAddress(target));
  const prevRecursive = Boolean(recursive && (query || fileType));
  if (folderCode !== target || page !== offsetPage || query !== filters.query || fileType !== filters.fileType || sort !== filters.sort || prevRecursive !== useRecursive) {
    panel.querySelector(".file-scroll").scrollTop = 0;
  }
  ({ query, fileType, sort } = filters);
  recursive = Boolean(filters.recursive);
  if (historyMode) {
    $("inbox-query").value = query;
    $("inbox-type").value = fileType;
    sortSelect.value = sort;
  }
  syncInboxScopeUi();
  folderCode = target;
  currentFolderId = data.id ?? "";
  isAtSharedRoot = Boolean(data.root);
  if (data.root) {
    rootFolderCode = target;
    rootFolderName = data.name ?? "";
  } else if (data.folders && data.rootId) {
    const rootEntry = data.folders.find((item) => item.id === data.rootId);
    if (rootEntry?.folder_code) rootFolderCode = rootEntry.folder_code;
    if (rootEntry?.name) rootFolderName = rootEntry.name;
  }
  page = offsetPage;
  if (data.maxUploadMiB !== undefined) {
    maxUploadMiB = data.maxUploadMiB;
    addDock.setMaxUploadMiB(maxUploadMiB);
    uploadLimit.hidden = false;
    localizeValue(uploadLimit, () => translate("单文件上限 {limit} MiB", { limit: maxUploadMiB }));
  }
  if (data.imageHost !== undefined) isImageHost = Boolean(data.imageHost);
  if (data.allowUpload !== undefined) allowUpload = Boolean(data.allowUpload) && !isImageHost;
  else if (isImageHost) allowUpload = false;
  const readOnly = isImageHost || !allowUpload;
  if (data.siteTitle) {
    const brandHeading = document.querySelector(".brand-title, .brand h1");
    if (brandHeading) localizeValue(brandHeading, () => data.siteTitle === "云盘" ? translate("云盘") : data.siteTitle);
  }
  document.title = data.name;
  $("inbox-title").textContent = data.name;
  $("inbox-title").title = data.name;
  modeBadge.hidden = !readOnly;
  modeBadge.classList.toggle("is-image-host", isImageHost);
  if (readOnly) {
    localizeValue(modeBadge, () => translate(isImageHost ? "公开图床" : "只读"));
  }
  mkdir.hidden = readOnly;
  $("inbox-entries").classList.toggle("is-image-host", isImageHost);
  if (data.folders) {
    inboxFoldersById = new Map(
      data.folders
        .filter((f) => f?.id)
        .map((f) => [f.id, f])
    );
    if (data.rootId) sharedRootId = data.rootId;
    else if (data.root && data.id) sharedRootId = data.id;
    folderCodeById = new Map(
      data.folders
        .filter((f) => f?.id && f?.folder_code)
        .map((f) => [f.id, f.folder_code])
    );
    renderBreadcrumbs(data);
    renderFolderTree(data);
  }
  visibleEntries = data.entries;
  actionMenus.close();
  contextMenu?.close(false);
  covers?.disconnect();
  grid.replaceChildren(...visibleEntries.map(renderEntry));
  if (inboxHeading) inboxHeading.hidden = grid.classList.contains("entries-grid") || visibleEntries.length === 0;
  syncInboxListColumns();
  covers = observeCovers(grid);
  const empty = data.entries.length === 0;
  emptyWrap.hidden = !empty;
  localizeValue($("inbox-empty"), () => translate(
    query || fileType
      ? "没有找到匹配的文件或文件夹。"
      : (isImageHost ? "这个图床还没有图片。" : "这个文件夹还没有文件。")
  ));
  emptyActions.replaceChildren();
  if (empty) {
    if (query || fileType) {
      const resetBtn = document.createElement("button");
      resetBtn.type = "button";
      localizeValue(resetBtn, () => translate("清除筛选"));
      resetBtn.addEventListener("click", () => {
        $("inbox-query").value = "";
        $("inbox-type").value = "";
        recursive = false;
        syncInboxScopeUi();
        applyFilters();
      });
      emptyActions.append(resetBtn);
    } else if (!readOnly) {
      const uploadBtn = document.createElement("button");
      uploadBtn.type = "button";
      uploadBtn.className = "primary";
      localizeValue(uploadBtn, () => translate("上传文件"));
      uploadBtn.addEventListener("click", () => pickInboxUpload("files"));
      const mkdirBtn = document.createElement("button");
      mkdirBtn.type = "button";
      localizeValue(mkdirBtn, () => translate("新建文件夹"));
      mkdirBtn.addEventListener("click", () => mkdir.click());
      const noteBtn = document.createElement("button");
      noteBtn.type = "button";
      localizeValue(noteBtn, () => translate("文本便签"));
      noteBtn.addEventListener("click", () => addDock.openNote());
      emptyActions.append(uploadBtn, mkdirBtn, noteBtn);
    }
  }
  hasMore = data.hasMore;
  showMore(hasMore);
  addDock.close({ reset: true });
  addWrap.hidden = readOnly;
  $("inbox-search").hidden = false;
  setSidebarOpen(false);
}

async function navigateFolder(target, historyMode) {
  clearTimeout(searchTimer);
  navigating = true;
  const loading = $("inbox-folder-loading");
  loading.hidden = false;
  const expected = listing + 1;
  try {
    await loadFolder(target, 0, historyMode, { query: "", fileType: "", sort, recursive: false });
  } catch (error) {
    if (historyMode === "pop") history.replaceState(null, "", folderAddress(folderCode));
    folderError(error);
  } finally {
    if (expected === listing) {
      navigating = false;
      loading.hidden = true;
    }
  }
}

panel.addEventListener("click", event => {
  const link = event.target.closest("a[data-folder-link]");
  if (!link || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  if (addTrigger.disabled) return;
  const target = folderCodeFromPath(new URL(link.href).pathname);
  if (target && target !== folderCode) void navigateFolder(target, "push");
});
window.addEventListener("popstate", () => {
  closeShareMenu();
  contextMenu?.close(false);
  const target = folderCodeFromPath(location.pathname);
  if (target) void navigateFolder(target, "pop");
});

const closeShareMenu = bindShareMenu(panel, $("inbox-copy-share"), (msg) => toasts.show(msg));
contextMenu = createContextMenuController({
  onBeforeOpen: () => {
    actionMenus.close();
    closeShareMenu();
  }
});

function folderError(error) {
  const is404 = error.status === 404;
  setInboxStatus(error.message, {
    error: true,
    showHome: is404,
    onRetry: is404 ? null : () => { void loadFolder().catch(folderError); }
  });
  if (is404) {
    addDock.close({ reset: true });
    sidebar.hidden = true;
    if (treeToggle) treeToggle.hidden = true;
    mkdir.hidden = true;
    addWrap.hidden = true;
    $("inbox-search").hidden = true;
    covers?.disconnect();
    hasMore = false;
    showMore(false);
    moreRetry.hidden = true;
    $("inbox-entries").replaceChildren();
    emptyWrap.hidden = true;
  }
}

async function createFolder(name, target = folderCode) {
  const response = await request(folderQuery({ action: "mkdir" }, target), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name })
  });
  return (await response.json()).folder_code;
}

function setUploadBusy(busy) {
  input.disabled = directoryInput.disabled = chooseDirectory.disabled = mkdir.disabled = busy;
  addDock.setBusy(busy);
}

function canAcceptUploads() {
  return allowUpload && !isImageHost && !addWrap.hidden && !addTrigger.disabled && !navigating;
}

async function uploadItems(items, targetCode = folderCode) {
  if (!canAcceptUploads()) return 0;
  const resolvedItems = await items;
  if (!resolvedItems?.length) return 0;
  const uploadFolder = targetCode || folderCode;
  setUploadBusy(true);
  uploadAbort = new AbortController();
  const feedback = createUploadFeedback(null, translate, {
    onCancel: () => uploadAbort?.abort()
  });
  setInboxStatus("");
  let completed = 0;
  let index = 0;
  let created = 0;
  const failures = [];
  const resolveExistingInboxFolder = async (name, target) => {
    try {
      const resp = await request(folderQuery({}, target || folderCode));
      const info = await resp.json();
      const parentId = info.id;
      const match = (info.folders ?? []).find((f) => f.parent_id === parentId && f.name === name);
      return match?.folder_code ?? null;
    } catch {
      return null;
    }
  };
  const ensurePath = uploadDirectories(
    uploadFolder,
    async (name, target) => {
      const code = await createFolder(name, target);
      created += 1;
      return code;
    },
    resolveExistingInboxFolder
  );
  try {
    const total = resolvedItems.filter(item => item.file).length;
    for (let { file, path } of resolvedItems) {
      if (uploadAbort.signal.aborted) break;
      try {
        if (!file) {
          await ensurePath(path);
          continue;
        }
        const position = index++;
        if (!file.size || file.size > maxUploadMiB * 1024 * 1024) {
          throw new Error(translate("文件必须大于 0 字节且不超过 {limit} MiB", { limit: maxUploadMiB }));
        }
        const target = await ensurePath(path);
        const update = feedback.progress(file, position, total);
        await uploadFile(folderQuery({ name: file.name }, target), file, {}, update, translate, uploadAbort.signal);
        completed += 1;
      } catch (error) {
        if (error.aborted) {
          failures.push(translate("上传已取消。"));
          break;
        }
        failures.push([...path, ...(file ? [file.name] : [])].join("/") + " · " + error.message);
        if (error.status === 404) {
          if (folderCode === uploadFolder && !navigating) folderError(error);
          break;
        }
      }
    }
    const summary = [translate("已上传 {done}/{total} 个文件", { done: completed, total })];
    if (created) summary.push(translate("已创建 {count} 个文件夹", { count: created }));
    const message = [...summary, ...failures].join("\n");
    const uploadLevel = failures.length > 0 && completed === 0 && created === 0
      ? "error"
      : (failures.length > 0 || uploadAbort?.signal.aborted ? "warning" : "success");
    setInboxStatus(message, { error: uploadLevel === "error", level: uploadLevel });
    feedback.finish();
    if ((completed || created) && !addWrap.hidden && !navigating) await loadFolder().catch(folderError);
  } catch (error) {
    feedback.finish(error.message, true);
    folderError(error);
  } finally {
    uploadAbort = null;
    input.value = directoryInput.value = "";
    feedback.close();
    setUploadBusy(false);
  }
  return completed;
}

function uploadFiles(files, targetCode = folderCode) {
  if (!files.length) return Promise.resolve(0);
  return uploadItems(files.map(file => ({ file, path: [] })), targetCode);
}

async function createInboxFolder(targetCode = folderCode, titleName = $("inbox-title")?.textContent?.trim()) {
  if (navigating || !targetCode) return;
  const pathPrefix = titleName ? "/" + titleName + "/" : "/";
  const name = await promptInput({
    title: translate("新建文件夹"),
    ariaLabel: translate("文件夹名称"),
    prefix: pathPrefix,
    prefixIcon: "folder",
    placeholder: translate("输入新文件夹名称"),
    confirmLabel: translate("创建"),
    compact: true,
    validate: (val) => val ? "" : translate("目录名称不能为空。")
  }, translate);
  if (!name) return;
  setUploadBusy(true);
  try {
    await createFolder(name, targetCode);
    setInboxStatus(translate("已创建文件夹「{name}」", { name }));
    await loadFolder();
  } catch (error) {
    folderError(error);
  } finally {
    setUploadBusy(false);
  }
}

function refreshInboxWithFeedback() {
  return runVisualRefresh({
    surfaces: [dropZone, sidebar],
    content: [$("inbox-entries"), emptyWrap, $("inbox-tree")],
    reveal: () => [$("inbox-entries"), $("inbox-tree").querySelector(".inbox-tree-root")],
    revealBlocks: () => [emptyWrap],
    task: () => loadFolder(),
    onSuccess: () => toasts.show(translate("已刷新"), { level: "info", duration: 1600 })
  }).catch(folderError);
}

function buildBlankAreaContextItems({ fromTree = false } = {}) {
  const targetCode = fromTree ? rootFolderCode : folderCode;
  if (!targetCode) return [];
  const addGroup = [];
  if (canAcceptUploads()) {
    const uploadTarget = fromTree ? rootFolderCode : undefined;
    addGroup.push(localizedButton("上传文件", () => pickInboxUpload("files", uploadTarget)));
    if (!chooseDirectory.hidden) {
      addGroup.push(localizedButton("上传文件夹", () => pickInboxUpload("directory", uploadTarget)));
    }
    if (!fromTree || isAtSharedRoot) {
      addGroup.push(localizedButton("文本便签", () => addDock.openNote()));
    }
    addGroup.push(localizedButton("新建文件夹", () =>
      void createInboxFolder(targetCode, fromTree ? rootFolderName : $("inbox-title")?.textContent?.trim())
    ));
  }
  const playlistGroup = !isImageHost
    ? (() => {
        const targetFolder = {
          id: fromTree ? (sharedRootId || null) : (currentFolderId || null),
          folder_code: targetCode,
          name: fromTree ? (rootFolderName || "/") : ($("inbox-title")?.textContent?.trim() || "/")
        };
        const scopeOpts = !fromTree && query
          ? { query, recursive: isRecursiveResults }
          : { recursive: true };
        return [
          localizedButton("播放全部音频", () => void enqueueInboxFolderAudio(targetFolder, { replace: true, ...scopeOpts })),
          localizedButton("加入播放列表", () => void enqueueInboxFolderAudio(targetFolder, { replace: false, ...scopeOpts }))
        ];
      })()
    : [];
  const navGroup = [];
  if (fromTree && !isAtSharedRoot && rootFolderCode) {
    navGroup.push(localizedButton("返回根目录", () => {
      if (!addTrigger.disabled) void navigateFolder(rootFolderCode, "push");
    }));
  }
  navGroup.push(localizedButton("刷新", () => void refreshInboxWithFeedback()));
  const shareGroup = !isImageHost
    ? [localizedButton("复制链接", () => {
        const url = new URL(folderAddress(targetCode), location.origin).href;
        void copyTextSafely(url, (msg) => toasts.show(msg), "已复制公开链接", translate);
      })]
    : [];
  return joinMenuGroups([addGroup, playlistGroup, navGroup, shareGroup]);
}

document.addEventListener("click", event => {
  const pathMenu = $("inbox-path").querySelector("details[open]");
  if (pathMenu && (!pathMenu.contains(event.target) || event.target.closest("a"))) pathMenu.open = false;
});
$("inbox-path").addEventListener("keydown", event => {
  const menu = event.target.closest(".inbox-path-menu[open]");
  if (!menu || event.key !== "Escape") return;
  menu.open = false;
  menu.querySelector("summary").focus();
});
input.addEventListener("cancel", () => { pendingUploadTarget = undefined; });
input.addEventListener("change", () => {
  const target = pendingUploadTarget;
  pendingUploadTarget = undefined;
  void uploadFiles(Array.from(input.files), target);
});
chooseDirectory.hidden = !("webkitdirectory" in directoryInput);
directoryInput.addEventListener("cancel", () => { pendingUploadTarget = undefined; });
directoryInput.addEventListener("change", () => {
  const target = pendingUploadTarget;
  pendingUploadTarget = undefined;
  const items = selectedDirectoryItems(directoryInput.files);
  if (items.length) void uploadItems(items, target);
});
mkdir.addEventListener("click", () => void createInboxFolder());
panel.querySelector(".inbox-panel")?.addEventListener("contextmenu", (event) => {
  if (event.target.closest("#inbox-search, #inbox-status-banner, #inbox-entries > li, #inbox-entries-heading, #inbox-more-retry, button, a, input, textarea, select")) return;
  contextMenu?.open(event, buildBlankAreaContextItems());
});
sidebar?.addEventListener("contextmenu", (event) => {
  if (event.target.closest(".tree-row, .sidebar-mobile-head, button, a, input, textarea, select")) return;
  contextMenu?.open(event, buildBlankAreaContextItems({ fromTree: true }));
});
document.addEventListener("paste", (event) => {
  if (!canAcceptUploads() || document.querySelector("dialog[open]")) return;
  const files = pastedFiles(event);
  if (!files.length) return;
  event.preventDefault();
  void uploadFiles(files);
});

function isFileDrag(event) {
  return event.dataTransfer?.types.includes("Files");
}

window.addEventListener("dragover", (event) => {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  const ready = canAcceptUploads() && !document.querySelector("dialog[open]");
  event.dataTransfer.dropEffect = ready ? "copy" : "none";
  dropZone?.classList.toggle("upload-target", ready);
});
window.addEventListener("dragleave", (event) => {
  if (!event.relatedTarget) {
    dropZone?.classList.remove("upload-target");
  }
});
window.addEventListener("drop", (event) => {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  dropZone?.classList.remove("upload-target");
  if (canAcceptUploads() && !document.querySelector("dialog[open]")) {
    void uploadItems(droppedItems(event.dataTransfer));
  }
});

function applyFilters() {
  clearTimeout(searchTimer);
  if ($("inbox-search").hidden || navigating) return;
  loadFolder(folderCode, 0, undefined, {
    query: $("inbox-query").value.trim(), fileType: $("inbox-type").value, sort: sortSelect.value, recursive
  }, !treeSnapshot).catch(folderError);
}

$("inbox-search-scope")?.addEventListener("click", () => {
  if ($("inbox-search").hidden || navigating) return;
  recursive = !recursive;
  syncInboxScopeUi();
  if ($("inbox-query").value.trim() || $("inbox-type").value) {
    applyFilters();
  } else {
    $("inbox-query").focus();
  }
});
syncInboxScopeUi();

$("inbox-search").addEventListener("submit", event => {
  event.preventDefault();
  applyFilters();
});
function scheduleSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(applyFilters, 250);
}
$("inbox-query").addEventListener("input", event => {
  if (!event.isComposing) scheduleSearch();
});
$("inbox-query").addEventListener("compositionstart", () => clearTimeout(searchTimer));
$("inbox-query").addEventListener("compositionend", scheduleSearch);
$("inbox-type").addEventListener("change", applyFilters);
sortSelect.addEventListener("change", applyFilters);

async function loadMore() {
  if (!hasMore || loadingMore) return;
  loadingMore = true;
  localizeValue(more, () => translate("正在加载更多…"));
  try {
    await loadFolder(folderCode, page + 1);
  } catch (error) {
    clearLocalizedValue(more);
    more.textContent = "";
    if (error.status === 404) {
      folderError(error);
    } else {
      setInboxStatus(error.message, {
        error: true,
        onRetry: () => { void loadMore(); }
      });
    }
  } finally {
    loadingMore = false;
  }
}
moreRetry.addEventListener("click", loadMore);

const startLoading = $("inbox-loading");
const startError = $("inbox-start-error");
const startMessage = $("inbox-start-message");
const retry = $("inbox-retry");

function syncStartLoading() {
  if (!startLoading) return;
  startLoading.classList.toggle("is-grid", $("inbox-entries").classList.contains("entries-grid"));
  startLoading.classList.toggle("is-sidebar-collapsed", panel.classList.contains("is-sidebar-collapsed"));
}

async function openSharedFolder() {
  startError.hidden = true;
  if (startLoading) {
    syncStartLoading();
    startLoading.hidden = false;
  }
  try {
    await loadFolder();
    if (startLoading) startLoading.hidden = true;
    panel.hidden = false;
    syncInboxListColumns();
    if (!inboxPlaylistRestored) {
      inboxPlaylistRestored = true;
      preview.restorePersistedPlaylist();
    }
  } catch (error) {
    if (startLoading) startLoading.hidden = true;
    startMessage.textContent = error.message;
    retry.hidden = error.status === 404;
    startError.hidden = false;
  }
}

async function loadBrandConfig() {
  try {
    const response = await fetch("/api/config", { credentials: "omit" });
    if (!response.ok) return;
    const { title } = await response.json();
    const brandHeading = document.querySelector(".brand-title, .brand h1");
    if (brandHeading && title) localizeValue(brandHeading, () => title === "云盘" ? translate("云盘") : title);
  } catch {}
}

syncStartLoading();
void loadBrandConfig();
retry.addEventListener("click", openSharedFolder);
if (folderCode) {
  void openSharedFolder();
} else {
  if (startLoading) startLoading.hidden = true;
  localizeValue(startMessage, () => translate("公开文件夹链接已失效，请索取新的短链接。"));
  retry.hidden = true;
  startError.hidden = false;
}
