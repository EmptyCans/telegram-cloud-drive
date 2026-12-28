import { createMediaPreview } from "./media-preview.js";
import { isClientOnlyFile, previewType } from "./media-types.js";
import { clearCoverCache, observeCovers } from "./media-covers.js";
import { fileIcon } from "./file-icons.js";
import { clearLocalizedValue, localizeDrive, localizeValue, translate } from "./drive-i18n.js";
import { formatEntryDate, entryExtension, formatEntryKind, formatEntrySize, populateDisplayName, bindListActionsSync, bindMiddleElidedPaths, createScrollLineBox } from "./entry-format.js";
import { bindViewSwitch } from "./view-switch.js";
import { createUploadFeedback, droppedItems, pastedFiles, selectedDirectoryItems, uploadDirectories, uploadFile } from "./uploads.js";
import { bindImageApiBar, bindWebpToggle, compressImageForUpload, copyLinkText, directImageAddress, formatImageLinks, isHostableImageFile } from "./image-bed.js";
import { bindAddDock, bindFilterDrawer, bindSidebarTreeToggle, choiceDialog, confirmAction, createCloseIcon, createContextMenuController, createMoreIcon, createToastManager, editTagsDialog, enhanceSelects, joinMenuGroups, promptInput, runVisualRefresh, setAlertBox, setFieldInvalid, syncHeaderHeight } from "./ui-feedback.js";

const $ = (id) => document.getElementById(id);
bindFilterDrawer($("admin-filter-toggle"), $("admin-toolbar-filters"));
const searchForm = $("search");
localizeDrive();
enhanceSelects();
syncHeaderHeight();
const toasts = createToastManager(translate);
const MiB = 1024 * 1024;
const pageSize = 50;
let token = sessionStorage.getItem("cloud-drive-token") ?? "";
let config = { title: "云盘", description: "", maxUploadMiB: 20 };
let isLocalClient = false;
let isDesktopApp = false;
const publicOrigin = () => config.cloudOrigin || location.origin;
const isWebRestricted = (item) => !isLocalClient && isClientOnlyFile(item);
const localStreamAddress = (item) => `${config.localStreamOrigin || location.origin}/stream/${encodeURIComponent(item.id)}/${encodeURIComponent(item.name)}`;
const copyLocalStreamAddress = (item) => {
  if (isLocalClient && config.enableWebDAV === false && config.enableWebUI === false) {
    notice(translate("本地流媒体服务已关闭，请先在「客户端设置」中开启本地 WebDAV。"), "info");
    return;
  }
  return copyLinkText(localStreamAddress(item), (msg) => notice(msg), "已复制流媒体地址");
};
const entryDirectImageUrl = (item) => directImageAddress(item, publicOrigin());
const effectiveUploadLimitMiB = (inImageHost = false) =>
  (isLocalClient && !inImageHost ? (config.maxLocalUploadMiB || 2000) : config.maxUploadMiB);
const directoryInput = $("directory-input");
const addDock = bindAddDock($("admin-add-wrap"), $("admin-add-trigger"), $("admin-add-menu"), {
  translate,
  maxUploadMiB: config.maxUploadMiB,
  onPickFiles: () => pickUpload("files"),
  onPickDirectory: () => pickUpload("directory"),
  onSaveNote: async (file) => (await upload([file])) > 0
});
let folders = [];
let folderIndex = new Map();
const expandedFolders = new Set();
let visibleEntries = [];
const selectedBatchMap = new Map();
let batchBusy = false;
let page = 0;
let query = "";
let tag = "";
let fileType = "";
let recursive = false;
let isRecursiveResults = false;
let searchTimer;
let listing = 0;
let uploading = false;
let uploadAbort = null;
let pendingUploadParent;
let moveTargets = null;

let stopCovers;
let draggedItem;
let uploadTarget;
let shareItem;
let linksPage = 0;
let linksListing = 0;
let allLoadedLinks = [];
let tokensListing = 0;
let tokenRecords = [];
let editingTokenId = null;
let refererFolder = null;
let filesLoaded = false;
let activeActionMenu = null;
let recentImageResults = [];
const contextMenu = createContextMenuController({ onBeforeOpen: () => closeActiveActionMenu() });

const setAdminSidebarOpen = bindSidebarTreeToggle({
  layout: $("manager"),
  sidebar: $("admin-sidebar"),
  toggle: $("admin-tree-toggle"),
  closeBtn: $("admin-tree-close"),
  storageKey: "cloud-drive-admin-tree-collapsed",
  translate
});

function restoreActionMenu(entry) {
  if (!entry) return;
  const { details, menu } = entry;
  menu.classList.remove("action-panel-floating");
  menu.style.left = "";
  menu.style.top = "";
  if (activeActionMenu === entry) activeActionMenu = null;
}

function closeActiveActionMenu(restoreFocus = false) {
  if (!activeActionMenu) return;
  const current = activeActionMenu;
  restoreActionMenu(current);
  current.details.open = false;
  if (restoreFocus && current.summary.isConnected) current.summary.focus();
}

function positionFloatingActionMenu(entry) {
  const { details, summary, menu } = entry;
  if (!details.open || !details.isConnected) {
    restoreActionMenu(entry);
    return;
  }
  menu.classList.add("action-panel-floating");
  const summaryRect = summary.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(summaryRect.right - menuRect.width, window.innerWidth - menuRect.width - 8));
  const spaceBelow = window.innerHeight - summaryRect.bottom - 12;
  const spaceAbove = summaryRect.top - 12;
  const top = menuRect.height <= spaceBelow || spaceBelow >= spaceAbove
    ? Math.min(summaryRect.bottom + 6, Math.max(8, window.innerHeight - menuRect.height - 8))
    : Math.max(8, summaryRect.top - menuRect.height - 6);
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

/**
 * Attaches shared floating positioning, Esc/keyboard arrow navigation, and close behavior to row menus.
 */
function attachFloatingActionMenu(details, summary, menu) {
  const actionEntry = { details, summary, menu };
  details.addEventListener("toggle", () => {
    if (details.open) {
      contextMenu.close(false);
      if (activeActionMenu && activeActionMenu !== actionEntry) closeActiveActionMenu();
      activeActionMenu = actionEntry;
      positionFloatingActionMenu(actionEntry);
      queueMicrotask(() => {
        if (details.open) menu.querySelector(":is(button, a):not(:disabled)")?.focus({ preventScroll: true });
      });
    } else {
      restoreActionMenu(actionEntry);
    }
  });
  menu.addEventListener("keydown", (event) => {
    const itemsList = [...menu.querySelectorAll(":is(button, a):not(:disabled)")];
    if (!itemsList.length) return;
    const idx = itemsList.indexOf(document.activeElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      itemsList[(idx + 1) % itemsList.length].focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      itemsList[(idx - 1 + itemsList.length) % itemsList.length].focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      itemsList[0].focus();
    } else if (event.key === "End") {
      event.preventDefault();
      itemsList.at(-1).focus();
    }
  });
  menu.addEventListener("click", () => {
    const stillInMenu = menu.contains(document.activeElement);
    closeActiveActionMenu(stillInMenu);
  });
}

const dropZone = $("drop-zone");
const syncAdminListColumns = bindListActionsSync(
  dropZone,
  $("entries-heading"),
  $("entries"),
  () => !$("entries").classList.contains("entries-grid"),
  ":scope > li > .actions",
  ["复制直链", "下载"]
);
const syncLinkPaths = bindMiddleElidedPaths($("links-list"), ".link-file-path");
const entryDragType = "application/x-cloud-drive-entry";
bindViewSwitch($("entry-view-switch"), "cloud-drive-entry-view", "list", (view) => {
  const grid = view === "grid";
  closeActiveActionMenu();
  contextMenu.close(false);
  $("entries").classList.toggle("entries-grid", grid);
  $("entries-heading").hidden = grid;
  syncAdminListColumns();
});

function notice(message = "", level = false) {
  const isError = level === true || level === "error";
  const inAppShell = !$("manager").hidden || ($("settings-view") && !$("settings-view").hidden);
  if (!inAppShell) {
    setAlertBox($("notice"), message, { error: isError, toggleHidden: false });
    $("notice").classList.toggle("error", Boolean(message && isError));
    return null;
  }
  if (message) {
    const resolvedLevel = typeof level === "string" ? level : (level ? "error" : "success");
    return toasts.show(message, { level: resolvedLevel });
  }
  return null;
}

async function api(path, options = {}, responseType = "json") {
  const headers = new Headers(options.headers);
  if (token) headers.set("Authorization", "Bearer " + token);
  if (options.json !== undefined) {
    headers.set("Content-Type", "application/json");
    options.body = JSON.stringify(options.json);
  }
  const signal = options.signal ?? (responseType === "json" && typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(20000) : undefined);
  let response;
  try {
    response = await fetch(path, { ...options, headers, signal });
  } catch (error) {
    if (error?.name === "TimeoutError") throw Object.assign(new Error(translate("请求超时，请重试。")), { name: "TimeoutError" });
    if (error?.name === "AbortError") throw error;
    throw new Error(translate("网络连接失败，请重试。"));
  }
  if (!response.ok) {
    const { error, code } = await response.json().catch(() => ({}));
    if (response.status === 401) loggedOut();
    const fallback = response.status === 429
      ? "请求过于频繁，请稍后重试。"
      : (response.status === 413 ? "文件超过上传限制。" : "请求失败，请稍后重试。");
    throw Object.assign(new Error(translate(error || fallback)), { code, status: response.status });
  }
  if (response.status === 204) return;
  return responseType === "blob" ? response.blob() : response.json();
}

function action(fn) {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (error) {
      notice(error.message, true);
    }
  };
}

function button(label, onClick) {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  element.addEventListener("click", action(onClick));
  return element;
}

function localizedButton(source, onClick) {
  const element = button("", onClick);
  localizeValue(element, () => translate(source));
  return element;
}

function updateUploadLimitText() {
  const limit = effectiveUploadLimitMiB(isImageHostFolder(currentFolder()));
  localizeValue($("admin-upload-limit"), () => translate("单文件上限 {limit} MiB", { limit }));
}

function applyConfig(value) {
  config = value;
  isLocalClient = Boolean(value.localClient);
  isDesktopApp = Boolean(value.desktopApp);
  const pickPlayerBtn = $("local-pick-player");
  if (pickPlayerBtn) pickPlayerBtn.hidden = !isDesktopApp;
  const title = () => value.title === "云盘" ? translate("云盘") : value.title;
  localizeValue($("title"), title);
  $("description").textContent = value.description;
  $("description").hidden = !value.description;
  localizeValue(document.querySelector("title"), title);
  const localBadge = $("local-mode-badge");
  if (localBadge) {
    localBadge.hidden = !isLocalClient;
    localizeValue(localBadge, () => translate("本地"));
  }
  const localSyncBtn = $("local-sync");
  if (localSyncBtn) localSyncBtn.hidden = !isLocalClient;
  const logoutBtn = $("logout");
  if (logoutBtn) logoutBtn.hidden = isLocalClient;
  const webdavHintEl = document.querySelector("#webdav-bar .webdav-hint");
  if (webdavHintEl && isLocalClient) {
    localizeValue(webdavHintEl, () => translate(
      value.enableWebDAV === false
        ? "本地 WebDAV 已关闭（可在「客户端设置」中开启）"
        : "本地全速挂载（支持 ≤2 GiB 读写与播放器拖动）"
    ));
  }
  updateUploadLimitText();
  addDock.setMaxUploadMiB(config.maxUploadMiB);
}
updateUploadLimitText();

function loggedOut() {
  listing += 1;
  token = "";
  filesLoaded = false;
  sessionStorage.removeItem("cloud-drive-token");
  clearCoverCache();
  folders = [];
  folderIndex.clear();
  expandedFolders.clear();
  selectedBatchMap.clear();
  recentImageResults = [];
  renderImageResults();
  resetFilters();
  stopCovers?.disconnect();
  stopCovers = undefined;
  pendingUploadParent = undefined;
  closeActiveActionMenu();
  contextMenu.close(false);
  addDock.close({ reset: true });
  $("admin-image-config").hidden = true;
  $("admin-image-config-toggle").hidden = true;
  $("admin-image-config-toggle").setAttribute("aria-expanded", "false");
  $("toggle-image-host").hidden = true;
  $("entries").replaceChildren();
  $("folder-tree").replaceChildren();
  const wasActiveSession = !$("manager").hidden || !$("session-loading").hidden;
  if (wasActiveSession) setFieldInvalid($("token"), false);
  $("links-list").replaceChildren();
  $("tokens-list").replaceChildren();
  if ($("tokens-count")) $("tokens-count").textContent = "";
  if ($("tokens-heading")) $("tokens-heading").hidden = true;
  $("token-secret-banner").hidden = true;
  $("token-secret-value").value = "";
  $("admin-image-subpath").value = "";
  $("admin-image-tags").value = "";
  linksListing += 1;
  tokensListing += 1;
  tokenRecords = [];
  editingTokenId = null;
  refererFolder = null;
  $("session-loading").hidden = true;
  $("share-dialog").close();
  $("settings-dialog").close();
  $("token-dialog").close();
  $("referer-dialog").close();
  $("preview-dialog").close();
  setSettingsMode(false);
  $("manager").hidden = $("account-actions").hidden = true;
  $("login").hidden = false;
}

let lastWorkspaceView = "files";

function setSettingsMode(active) {
  const on = Boolean(active && isLocalClient);
  document.body.classList.toggle("is-settings-mode", on);
  if ($("settings-view")) $("settings-view").hidden = !on;
  if (on) {
    $("manager").hidden = true;
    $("account-actions").hidden = true;
  } else if (token) {
    $("manager").hidden = false;
    $("account-actions").hidden = false;
  }
}

function syncWorkspaceNav(view) {
  const tabs = [["manage-files", "files"], ["manage-links", "links"], ["manage-tokens", "tokens"], ["settings", "settings"]];
  for (const [id, name] of tabs) {
    const el = $(id);
    if (!el) continue;
    if (view === name) el.setAttribute("aria-current", "page");
    else el.removeAttribute("aria-current");
  }
}

function parseWorkspaceHash(hash = location.hash) {
  if (isLocalClient && location.search) {
    const qs = new URLSearchParams(location.search);
    const openId = (qs.get("open") || "").trim();
    if (openId) {
      return {
        view: "open",
        folderId: "",
        entryId: openId,
        folder: (qs.get("folder") || "").trim(),
        origin: (qs.get("origin") || "").trim()
      };
    }
  }
  if (hash === "#links") return { view: "links", folderId: "" };
  if (hash === "#tokens") return { view: "tokens", folderId: "" };
  if (hash === "#settings" && isLocalClient) return { view: "settings", folderId: "" };
  const openMatch = /^#open\/([^/?#]+)(?:\?(.*))?$/.exec(hash);
  if (openMatch && isLocalClient) {
    const qs = new URLSearchParams(openMatch[2] || "");
    let entryId = openMatch[1];
    try {
      entryId = decodeURIComponent(entryId);
    } catch {}
    return {
      view: "open",
      folderId: "",
      entryId,
      folder: (qs.get("folder") || "").trim(),
      origin: (qs.get("origin") || "").trim()
    };
  }
  const match = /^#folder\/([^/?#]+)/.exec(hash);
  if (!match) return { view: "files", folderId: "" };
  try {
    return { view: "files", folderId: decodeURIComponent(match[1]) };
  } catch {
    return { view: "files", folderId: match[1] };
  }
}

function folderHash(id) {
  return id ? "#folder/" + encodeURIComponent(id) : "";
}

function cleanWorkspaceSearch() {
  if (!location.search) return "";
  const qs = new URLSearchParams(location.search);
  const hadDeepLink = qs.has("open") || qs.has("folder") || qs.has("origin");
  if (!hadDeepLink) return location.search;
  qs.delete("open");
  qs.delete("folder");
  qs.delete("origin");
  const rest = qs.toString();
  return rest ? "?" + rest : "";
}

function syncWorkspaceLocation(hash, { replace = false } = {}) {
  const nextHash = hash ? (hash.startsWith("#") ? hash : "#" + hash) : "";
  const nextSearch = cleanWorkspaceSearch();
  if (location.search === nextSearch && location.hash === nextHash && (nextHash || !location.href.endsWith("#"))) return;
  const nextUrl = location.pathname + nextSearch + nextHash;
  if (replace) history.replaceState(null, "", nextUrl);
  else history.pushState(null, "", nextUrl);
}

async function loggedIn(optimistic = false) {
  const route = parseWorkspaceHash();
  const view = route.view;
  function revealManager() {
    $("session-loading").hidden = true;
    $("token").value = "";
    $("login").hidden = true;
    $("notice").textContent = "";
    if (view === "settings") {
      setSettingsMode(true);
      syncWorkspaceNav("settings");
      return;
    }
    const displayView = view === "open" ? "files" : view;
    lastWorkspaceView = displayView;
    setSettingsMode(false);
    $("file-view").hidden = displayView !== "files";
    $("links-view").hidden = displayView !== "links";
    $("tokens-view").hidden = displayView !== "tokens";
    syncWorkspaceNav(displayView);
  }
  if (optimistic) {
    $("login").hidden = true;
    const loading = $("session-loading");
    loading.classList.toggle("is-grid", (view === "files" || view === "open") && $("entries").classList.contains("entries-grid"));
    loading.classList.toggle("is-sidebar-collapsed", $("manager").classList.contains("is-sidebar-collapsed"));
    loading.hidden = false;
  }
  try {
    if (view === "links") {
      linksPage = 0;
      await refreshLinks(loadFolderTree());
    } else if (view === "tokens") {
      await refreshTokens(loadFolderTree());
    } else if (view === "settings") {
      await Promise.all([
        refreshLocalSettingsPage(),
        config.configured?.cloud === false ? Promise.resolve() : loadFolderTree().catch(() => {})
      ]);
    } else if (view === "open" && route.entryId) {
      sessionStorage.setItem("cloud-drive-token", token);
      revealManager();
      await handleLocalDeepLink(route.entryId, route.origin, route.folder);
      return;
    } else if (route.folderId) {
      await loadFolderTree();
      const restored = folderPath(route.folderId);
      if (restored.length) {
        folders = restored;
      } else {
        folders = [];
        syncWorkspaceLocation("", { replace: true });
      }
      await refresh();
    } else {
      await refresh(null, loadFolderTree());
    }
    sessionStorage.setItem("cloud-drive-token", token);
    revealManager();
  } catch (error) {
    $("session-loading").hidden = true;
    throw error;
  }
}

function syncSearchScopeUi() {
  const scopeBtn = $("admin-search-scope");
  if (scopeBtn) scopeBtn.setAttribute("aria-pressed", String(recursive));
  const input = searchForm.elements.q;
  if (input) {
    const labelKey = () => !recursive
      ? translate("搜索当前目录")
      : (!currentFolder() ? translate("全盘搜索文件或目录") : translate("搜索当前目录及子目录"));
    localizeValue(input, labelKey, "placeholder");
    localizeValue(input, labelKey, "@aria-label");
  }
}

function resetFilters() {
  clearTimeout(searchTimer);
  query = tag = fileType = "";
  recursive = false;
  page = 0;
  searchForm.elements.q.value = searchForm.elements.tag.value = searchForm.elements.type.value = "";
  syncSearchScopeUi();
}

function currentFolder() {
  return folders.at(-1)?.id ?? "";
}

function folderPath(id) {
  const path = [];
  for (let current = folderIndex.get(id); current; current = folderIndex.get(current.parent_id)) {
    path.unshift(current);
  }
  return path;
}

function isImageHostFolder(id) {
  return folderPath(id).some((folder) => folder.image_host);
}

function folderImageApiInfo(folder) {
  if (!folder) return null;
  if (!folder.image_host && !isImageHostFolder(folder.parent_id)) return null;
  return {
    apiUrl: `${publicOrigin()}/api/image/${folder.id}`,
    isPublic: Boolean(folder.share_code && !shareExpired(folder)),
    folderName: folder.name
  };
}

const shouldCompressWebp = bindWebpToggle($("admin-webp"));
const updateAdminApiBar = bindImageApiBar($("admin-api-bar"), (msg) => notice(msg));

function patternMatchesHost(pattern, host) {
  if (pattern === host) return true;
  if (!pattern.startsWith("*.")) return false;
  const suffix = pattern.slice(1);
  return host.length > suffix.length && host.endsWith(suffix);
}

function patternCovers(parentPattern, childPattern) {
  if (childPattern.startsWith("*.")) {
    if (!parentPattern.startsWith("*.")) return false;
    return childPattern.slice(1).endsWith(parentPattern.slice(1));
  }
  return patternMatchesHost(parentPattern, childPattern);
}

function intersectAllowlists(listA, listB) {
  if (listA === null || listA === undefined) return listB ?? null;
  if (listB === null || listB === undefined) return listA;
  return [...new Set([
    ...listA.filter((a) => listB.some((b) => patternCovers(b, a))),
    ...listB.filter((b) => listA.some((a) => patternCovers(a, b)))
  ])];
}

function effectiveFolderAllowlist(id, includeSelf = true) {
  const path = folderPath(id);
  const chain = includeSelf ? path : path.slice(0, -1);
  return chain.reduce((acc, folder) => intersectAllowlists(acc, folder.referer_allowlist ?? null), null);
}

function formatAllowlistText(list) {
  if (list === null) return translate("未限制（允许所有外嵌与空 Referer）");
  if (!list.length) return translate("已禁止所有外部网站嵌入");
  return list.join(", ");
}

function updateRefererPreview() {
  const previewEl = $("referer-effective-preview");
  if (!previewEl || !refererFolder) return;
  const inherited = effectiveFolderAllowlist(refererFolder.id, false);
  const inherit = $("referer-inherit").checked;
  const raw = $("referer-allowlist-input").value;
  const parsed = raw.split(/[\s,，;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const effective = inherit ? inherited : intersectAllowlists(inherited, parsed);
  previewEl.classList.remove("is-danger");
  if (!inherit && Array.isArray(effective) && effective.length === 0) {
    previewEl.classList.add("is-danger");
    setAlertBox(previewEl, translate("警告：当前输入与上级白名单无交集，保存后将禁止所有外部网站嵌入（且拒绝空 Referer）。"), { error: true, toggleHidden: false });
    return;
  }
  previewEl.classList.remove("is-danger");
  previewEl.textContent = translate("保存后实际生效白名单：{list}", { list: formatAllowlistText(effective) });
}

function clearFormValidation(form, errorEl) {
  setAlertBox(errorEl, "");
  for (const field of form?.querySelectorAll("[aria-invalid]") ?? []) {
    setFieldInvalid(field, false);
  }
}

function editRefererAllowlist(folder) {
  const target = folderIndex.get(folder.id) ?? folder;
  refererFolder = target;
  clearFormValidation($("referer-form"), $("referer-form-error"));
  const inherited = effectiveFolderAllowlist(target.id, false);
  localizeValue($("referer-dialog-title"), () => translate("防盗链白名单") + " · " + target.name);
  localizeValue($("referer-inherited-info"), () => translate("上级生效白名单：{list}", { list: formatAllowlistText(inherited) }));
  const inheritCheckbox = $("referer-inherit");
  const input = $("referer-allowlist-input");
  const isInheriting = target.referer_allowlist === null || target.referer_allowlist === undefined;
  inheritCheckbox.checked = isInheriting;
  input.value = Array.isArray(target.referer_allowlist)
    ? target.referer_allowlist.join("\n")
    : (Array.isArray(inherited) ? inherited.join("\n") : "");
  input.disabled = isInheriting;
  updateRefererPreview();
  $("referer-dialog").showModal();
}

function imageHostBadge(item) {
  if (item.kind !== "folder") return null;
  const direct = Boolean(item.image_host);
  const inherited = !direct && isImageHostFolder(item.parent_id);
  if (!direct && !inherited) return null;
  const badge = document.createElement("small");
  badge.className = "sharing-badge is-image-host" + (inherited ? " is-inherited" : "");
  localizeValue(badge, () => translate(inherited ? "随目录图床" : "图床"));
  return badge;
}

function setImageConfigOpen(open) {
  const configPanel = $("admin-image-config");
  const configToggle = $("admin-image-config-toggle");
  const show = Boolean(open) && !configToggle.hidden;
  configPanel.hidden = !show;
  configToggle.setAttribute("aria-expanded", String(show));
}

function updateImageHostToolbar() {
  updateUploadLimitText();
  const activeId = currentFolder();
  const toggle = $("toggle-image-host");
  const configToggle = $("admin-image-config-toggle");
  if (!activeId) {
    toggle.hidden = true;
    configToggle.hidden = true;
    setImageConfigOpen(false);
    return;
  }
  const folder = folderIndex.get(activeId);
  const direct = Boolean(folder?.image_host);
  const inherited = !direct && isImageHostFolder(folder?.parent_id);
  const enabled = direct || inherited;
  toggle.hidden = false;
  toggle.disabled = inherited;
  toggle.setAttribute("aria-pressed", String(enabled));
  localizeValue(toggle, () => translate(inherited ? "随上级图床" : direct ? "关闭图床" : "设为图床"));
  configToggle.hidden = !enabled;
  if (!enabled) {
    setImageConfigOpen(false);
    return;
  }
  if (folder) {
    const apiInfo = folderImageApiInfo(folder);
    updateAdminApiBar(apiInfo);
    const effective = effectiveFolderAllowlist(folder.id, true);
    localizeValue($("admin-image-title"), () => translate(direct ? "图床目录" : "随上级图床目录"));
    localizeValue($("admin-image-hint"), () => effective === null
      ? translate("仅管理员与授权凭证可上传；支持自动建子目录、打标签与白名单防盗链")
      : translate("白名单：{list}", { list: formatAllowlistText(effective) }));
  }
}

function renderImageResults() {
  const panel = $("admin-image-results");
  const list = $("admin-image-results-list");
  if (!panel || !list) return;
  panel.hidden = recentImageResults.length === 0;
  if (!recentImageResults.length) {
    list.replaceChildren();
    return;
  }
  localizeValue($("admin-image-results-title"), () => translate("图床外链（{count}）", { count: recentImageResults.length }));
  list.replaceChildren(...recentImageResults.map((item) => {
    const li = document.createElement("li");
    li.className = "row image-result-row";
    const name = document.createElement("span");
    name.className = "image-result-name";
    name.textContent = item.name;
    const urlInput = document.createElement("input");
    urlInput.type = "text";
    urlInput.readOnly = true;
    urlInput.value = item.url;
    urlInput.addEventListener("click", () => urlInput.select());
    const copyUrl = localizedButton("复制直链", () => copyLinkText(item.url, (msg) => notice(msg), "已复制图片直链"));
    const copyMd = localizedButton("复制 Markdown", () => copyLinkText(item.markdown, (msg) => notice(msg), "已复制 Markdown 外链"));
    li.append(name, urlInput, copyUrl, copyMd);
    return li;
  }));
}

$("admin-copy-all-urls")?.addEventListener("click", () => {
  if (!recentImageResults.length) return;
  void copyLinkText(recentImageResults.map((r) => r.url).join("\n"), (msg) => notice(msg), "已复制全部图片直链");
});
$("admin-copy-all-md")?.addEventListener("click", () => {
  if (!recentImageResults.length) return;
  void copyLinkText(recentImageResults.map((r) => r.markdown).join("\n"), (msg) => notice(msg), "已复制全部 Markdown");
});
$("admin-clear-results")?.addEventListener("click", () => {
  recentImageResults = [];
  renderImageResults();
});

async function openFolder(folder) {
  const path = folderPath(folder.id);
  folders = path.length ? path : [folder];
  resetFilters();
  setAdminSidebarOpen(false);
  syncWorkspaceLocation(folderHash(currentFolder()));
  await showWorkspaceView({ forceRefresh: true });
}

function openFolderInNewTab(folder) {
  const url = location.pathname + location.search + folderHash(folder.id);
  window.open(url, "_blank");
}

async function createChildFolder(parentFolder = null) {
  const chain = parentFolder ? folderPath(parentFolder.id) : [];
  const pathPrefix = parentFolder
    ? "/" + (chain.length ? chain.map((f) => f.name) : [parentFolder.name]).join("/") + "/"
    : "/";
  const name = await promptInput({
    title: translate("新建目录"),
    ariaLabel: translate("目录名称"),
    prefix: pathPrefix,
    prefixIcon: "folder",
    placeholder: translate("输入新目录名称"),
    confirmLabel: translate("创建"),
    compact: true,
    validate: (val) => val ? "" : translate("目录名称不能为空。")
  }, translate);
  if (name === null) return;
  const parentId = parentFolder ? parentFolder.id : null;
  await api("/api/folders", { method: "POST", json: { name, parent: parentId } });
  if (parentId) expandedFolders.add(parentId);
  const affectsCurrent = currentFolder() === (parentId ?? "");
  if (affectsCurrent) resetFilters();
  await loadFolderTree();
  if (affectsCurrent && !$("file-view").hidden) await refresh();
}

async function renameFolderDialog(folder) {
  const parentChain = folderPath(folder.parent_id);
  const pathPrefix = parentChain.length ? "/" + parentChain.map((f) => f.name).join("/") + "/" : "/";
  const next = await promptInput({
    title: translate("重命名"),
    ariaLabel: translate("新名称"),
    prefix: pathPrefix,
    prefixIcon: "folder",
    value: folder.name,
    selectAll: true,
    placeholder: translate("输入新目录名称"),
    confirmLabel: translate("保存"),
    compact: true,
    validate: (val) => val ? "" : translate("名称不能为空。")
  }, translate);
  if (next === null || next === folder.name) return;
  await update(folder, { name: next });
}

function buildFolderManageGroups(folder, { onRename = null } = {}) {
  const imageGroup = [];
  const shareGroup = [];
  const organizeGroup = [];
  const dangerGroup = [];

  if (folder.image_host || isImageHostFolder(folder.parent_id)) {
    const info = folderImageApiInfo(folderIndex.get(folder.id) ?? folder);
    if (info) {
      imageGroup.push(localizedButton("复制 API", () =>
        copyLinkText(info.apiUrl, (msg) => notice(msg), "已复制图床 API 地址")
      ));
    }
    imageGroup.push(localizedButton("防盗链白名单", () => editRefererAllowlist(folder)));
  }
  imageGroup.push(localizedButton(folder.image_host ? "关闭图床" : "开启图床", async () => {
    const next = !folder.image_host;
    if (!next && folder.share_code && !shareExpired(folder)) {
      const ok = await confirmAction({
        title: "确认降级为普通公开目录？",
        message: translate("警告：关闭图床权限后，当前公开链接将允许所有访客向该目录上传文件与新建子目录。"),
        confirmLabel: translate("确认关闭图床"),
        danger: true
      }, translate);
      if (!ok) return;
    }
    await update(folder, { image_host: next });
    notice(translate(next ? "已开启「{name}」的图床权限" : "已关闭「{name}」的图床权限", { name: folder.name }), next ? "success" : "info");
  }));

  if (folder.share_code) {
    if (!shareExpired(folder)) shareGroup.push(localizedButton("复制链接", () => copyShare(folder)));
    shareGroup.push(
      localizedButton("修改有效期", () => editShare(folder)),
      localizedButton("撤销链接", () => revokeShare(folder))
    );
  } else {
    shareGroup.push(localizedButton("公开文件夹", () => editShare(folder)));
  }

  if (onRename) organizeGroup.push(localizedButton("重命名", onRename));
  organizeGroup.push(
    localizedButton("移动到…", () => openMoveDialog([folder])),
    localizedButton("标签", async () => {
      const nextTags = await editTagsDialog({
        title: translate("标签") + " · " + folder.name,
        tags: folder.tags ?? []
      }, translate);
      if (nextTags !== null) await update(folder, { tags: nextTags });
    })
  );

  const delBtn = localizedButton("删除", async () => {
    const ok = await confirmAction({
      title: "确定永久删除？",
      message: translate("删除此目录及所有子项目，并尝试同步删除原始消息？"),
      warning: translate("此操作不可撤销。除云盘目录与索引外，相关公开链接与图床直链也会失效，并尝试清理 Telegram 原始消息。"),
      confirmLabel: translate("永久删除"),
      danger: true
    }, translate);
    if (!ok) return;
    await remove(folder);
  });
  delBtn.className = "danger";
  dangerGroup.push(delBtn);

  return [imageGroup, shareGroup, organizeGroup, dangerGroup];
}

function buildEntryContextItems(item, { openPreview = null, onRename = null } = {}) {
  const folder = item.kind === "folder";
  if (folder) {
    const primaryGroup = [
      localizedButton("打开", () => openFolder(item)),
      localizedButton("在新标签页打开", () => openFolderInNewTab(item)),
      localizedButton("新建文件夹", () => createChildFolder(item))
    ];
    return joinMenuGroups([primaryGroup, ...buildFolderManageGroups(item, { onRename })]);
  }

  const webRestricted = isWebRestricted(item);
  const inImageHost = isImageHostFolder(item.parent_id);
  const directUrl = inImageHost ? entryDirectImageUrl(item) : null;
  const type = previewType(item);
  const primaryGroup = [];
  const imageGroup = [];
  const shareGroup = [];
  const organizeGroup = [];
  const dangerGroup = [];

  if (webRestricted) {
    if (openPreview) primaryGroup.push(localizedButton("查看说明", openPreview));
  } else {
    if (openPreview) primaryGroup.push(localizedButton("预览", openPreview));
    if (type) primaryGroup.push(localizedButton("在新标签页查看", () => openPreviewTab(item)));
    primaryGroup.push(localizedButton("下载", () => download(item)));
    if (isLocalClient && /^(video|audio)\//.test(type ?? "")) {
      primaryGroup.push(localizedButton("复制流地址", () => copyLocalStreamAddress(item)));
    }
  }
  if (directUrl) {
    const links = formatImageLinks(directUrl, item.name);
    imageGroup.push(
      localizedButton("复制直链", () => copyLinkText(directUrl, (msg) => notice(msg))),
      localizedButton("复制 Markdown", () => copyLinkText(links.markdown, (msg) => notice(msg), "已复制 Markdown 外链")),
      localizedButton("复制 HTML", () => copyLinkText(links.html, (msg) => notice(msg), "已复制 HTML 外链")),
      localizedButton("复制 BBCode", () => copyLinkText(links.bbcode, (msg) => notice(msg), "已复制 BBCode 外链")),
      localizedButton(item.image_blocked ? "恢复外链" : "阻断外链", async () => {
        const next = !item.image_blocked;
        if (next) {
          const ok = await confirmAction({
            title: "确定阻断外链？",
            message: translate("阻断后该图片的 /i/ 直链将立即返回 403，外部引用文章中的图片将无法加载（可随时恢复）。"),
            confirmLabel: translate("阻断外链"),
            danger: true
          }, translate);
          if (!ok) return;
        }
        await update(item, { image_blocked: next });
        notice(translate(next ? "已阻断「{name}」的外链访问" : "已恢复「{name}」的外链访问", { name: item.name }), next ? "info" : "success");
      }),
      localizedButton("重置短码", async () => {
        const ok = await confirmAction({
          title: "重置短码",
          message: translate("重置「{name}」的图床短码？旧外链将立即失效并清零访问统计。", { name: item.name }),
          confirmLabel: translate("重置短码"),
          danger: true
        }, translate);
        if (!ok) return;
        const res = await update(item, { reset_image_code: true });
        if (res?.url) await copyLinkText(res.url, (msg) => notice(msg), "已重置图床短码并复制新直链");
      })
    );
  }

  if (item.share_code) {
    if (!shareExpired(item)) shareGroup.push(localizedButton("复制链接", () => copyShare(item)));
    shareGroup.push(
      localizedButton("修改有效期", () => editShare(item)),
      localizedButton("撤销链接", () => revokeShare(item))
    );
  } else {
    shareGroup.push(localizedButton("分享", () => editShare(item)));
  }

  if (onRename) organizeGroup.push(localizedButton("重命名", onRename));
  organizeGroup.push(
    localizedButton("移动到…", () => openMoveDialog([item])),
    localizedButton("标签", async () => {
      const nextTags = await editTagsDialog({
        title: translate("标签") + " · " + item.name,
        tags: item.tags ?? []
      }, translate);
      if (nextTags !== null) await update(item, { tags: nextTags });
    })
  );

  const delBtn = localizedButton("删除", async () => {
    const ok = await confirmAction({
      title: "确定永久删除？",
      message: translate("删除此文件、撤销分享链接，并尝试同步删除原始消息？"),
      warning: translate("此操作不可撤销。除云盘目录与索引外，相关公开链接与图床直链也会失效，并尝试清理 Telegram 原始消息。"),
      confirmLabel: translate("永久删除"),
      danger: true
    }, translate);
    if (!ok) return;
    await remove(item);
  });
  delBtn.className = "danger";
  dangerGroup.push(delBtn);

  return joinMenuGroups([primaryGroup, imageGroup, shareGroup, organizeGroup, dangerGroup]);
}

function buildBlankAreaContextItems(folder = null, { fromTree = false } = {}) {
  const targetParent = folder ? folder.id : "";
  const addGroup = [];
  const uploadFilesBtn = localizedButton("上传文件", () => pickUpload("files", targetParent));
  uploadFilesBtn.disabled = uploading;
  addGroup.push(uploadFilesBtn);
  if (!$("choose-directory").hidden) {
    const uploadDirBtn = localizedButton("上传文件夹", () => pickUpload("directory", targetParent));
    uploadDirBtn.disabled = uploading;
    addGroup.push(uploadDirBtn);
  }
  if (!fromTree || (!currentFolder() && !$("file-view").hidden)) {
    const noteBtn = localizedButton("文本便签", () => addDock.openNote());
    noteBtn.disabled = uploading;
    addGroup.push(noteBtn);
  }
  const mkdirBtn = localizedButton("新建文件夹", () => createChildFolder(folder));
  mkdirBtn.disabled = uploading;
  addGroup.push(mkdirBtn);

  const navGroup = [];
  if (fromTree && (currentFolder() || $("file-view").hidden)) {
    navGroup.push(localizedButton("返回根目录", () => goRoot()));
  }
  navGroup.push(localizedButton("刷新", () => refreshFilesWithFeedback()));

  if (!folder) return joinMenuGroups([addGroup, navGroup]);
  return joinMenuGroups([addGroup, navGroup, ...buildFolderManageGroups(folder, { onRename: () => renameFolderDialog(folder) })]);
}

function refreshFilesWithFeedback() {
  const onFiles = !$("file-view").hidden;
  return runVisualRefresh({
    surfaces: onFiles ? [$("drop-zone"), $("admin-sidebar")] : [$("admin-sidebar")],
    content: onFiles ? [$("entries"), $("empty"), $("folder-tree")] : [$("folder-tree")],
    reveal: () => (onFiles ? [$("entries"), $("folder-tree")] : [$("folder-tree")]),
    revealBlocks: () => (onFiles ? [$("empty")] : []),
    task: async () => {
      if (isLocalClient) {
        await api("/api/local/sync", { method: "POST" }).catch(() => {});
      }
      return onFiles ? refresh(null, loadFolderTree()) : loadFolderTree();
    },
    onSuccess: () => toasts.show(translate("已刷新"), { level: "info", duration: 1600 })
  });
}

function refreshLinksWithFeedback() {
  const heading = document.querySelector("#links-view .links-heading");
  return runVisualRefresh({
    surfaces: [heading, $("admin-sidebar")],
    content: [$("links-list"), $("links-empty"), $("folder-tree")],
    reveal: () => [$("links-list"), $("folder-tree")],
    revealBlocks: () => [$("links-empty")],
    task: () => refreshLinks(loadFolderTree()),
    onSuccess: () => toasts.show(translate("已刷新"), { level: "info", duration: 1600 })
  });
}

function refreshTokensWithFeedback() {
  const heading = $("tokens-heading");
  const ledgerSurface = (heading && !heading.hidden && heading.offsetParent ? heading : null)
    ?? document.querySelector("#tokens-view .tokens-ledger");
  return runVisualRefresh({
    surfaces: [ledgerSurface, $("admin-sidebar")],
    content: [$("tokens-list"), $("tokens-empty"), $("folder-tree")],
    reveal: () => [$("tokens-list"), $("folder-tree")],
    revealBlocks: () => [$("tokens-empty")],
    task: () => refreshTokens(loadFolderTree()),
    onSuccess: () => toasts.show(translate("已刷新"), { level: "info", duration: 1600 })
  });
}

function setBranchExpanded(toggle, branch, id, expanded) {
  toggle.setAttribute("aria-expanded", String(expanded));
  branch.hidden = !expanded;
  if (expanded) expandedFolders.add(id);
  else expandedFolders.delete(id);
}

async function loadFolderTree() {
  const { folders: items } = await api("/api/folders");
  if (!token) return;
  const previousTrail = [...folders];
  folderIndex = new Map(items.map((folder) => [folder.id, { ...folder, kind: "folder" }]));
  const survivingId = [...previousTrail].reverse().find((folder) => folderIndex.has(folder.id))?.id ?? "";
  folders = survivingId ? folderPath(survivingId) : [];
  if (parseWorkspaceHash().view === "files" && filesLoaded) {
    syncWorkspaceLocation(folderHash(currentFolder()), { replace: true });
  }
  const children = new Map();
  for (const folder of folderIndex.values()) {
    if (!children.has(folder.parent_id)) children.set(folder.parent_id, []);
    children.get(folder.parent_id).push(folder);
  }
  function renderBranch(parent) {
    return (children.get(parent) ?? []).map((folder) => {
      const item = document.createElement("li");
      const row = document.createElement("div");
      row.className = "tree-row";
      row.dataset.uploadParent = folder.id;
      const open = button("", () => openFolder(folder));
      open.className = "tree-folder";
      open.title = folder.name;
      open.dataset.folderId = folder.id;
      const name = document.createElement("span");
      name.className = "tree-folder-name";
      name.textContent = folder.name;
      const icon = document.createElement("span");
      icon.className = "icon icon-folder";
      icon.setAttribute("aria-hidden", "true");
      open.append(icon, name);
      const directImg = Boolean(folder.image_host);
      const inheritedImg = !directImg && isImageHostFolder(folder.parent_id);
      if (directImg || inheritedImg) {
        const imgBadge = document.createElement("small");
        imgBadge.className = "sharing-badge is-image-host" + (inheritedImg ? " is-inherited" : "");
        localizeValue(imgBadge, () => translate(inheritedImg ? "随目录图床" : "图床"), "title");
        open.append(imgBadge);
      }
      const badge = sharingBadge(folder);
      if (badge) {
        localizeValue(badge, () => badge.textContent, "title");
        open.append(badge);
      }
      moveTarget(row, folder.id, folder.name);
      row.addEventListener("contextmenu", (event) => {
        contextMenu.open(event, buildEntryContextItems(folder, { onRename: () => renameFolderDialog(folder) }), row);
      });
      item.append(row);
      if (children.has(folder.id)) {
        const branch = document.createElement("ul");
        branch.className = "folder-tree";
        branch.append(...renderBranch(folder.id));
        const toggle = button("", () => setBranchExpanded(toggle, branch, folder.id, branch.hidden));
        toggle.className = "tree-toggle";
        localizeValue(toggle, () => translate("{name}的子目录", { name: folder.name }), "@aria-label");
        setBranchExpanded(toggle, branch, folder.id, expandedFolders.has(folder.id));
        row.append(toggle);
        item.append(branch);
      }
      row.append(open);
      return item;
    });
  }
  $("folder-tree").replaceChildren(...renderBranch(null));
  selectTreeFolder();
  updateImageHostToolbar();
}

function selectTreeFolder() {
  const active = currentFolder();
  const openParents = new Set(folders.slice(0, -1).map(({ id }) => id));
  for (const entry of $("folder-tree").querySelectorAll(".tree-folder")) {
    if (entry.dataset.folderId === active) entry.setAttribute("aria-current", "location");
    else entry.removeAttribute("aria-current");
    const row = entry.parentElement;
    const toggle = row.querySelector(".tree-toggle");
    if (toggle && openParents.has(entry.dataset.folderId)) {
      setBranchExpanded(toggle, row.nextElementSibling, entry.dataset.folderId, true);
    }
  }
}

function itemPath(item) {
  return "/api/entries/" + item.id;
}

function moveTarget(element, parent, label, { ignoreClosest = "" } = {}) {
  const canDrop = (event) => draggedItem && event.dataTransfer.types.includes(entryDragType) &&
    draggedItem.id !== parent && draggedItem.parent_id !== parent &&
    (!ignoreClosest || !event.target.closest(ignoreClosest));
  element.addEventListener("dragover", (event) => {
    if (!canDrop(event)) {
      element.classList.remove("move-target");
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    element.classList.add("move-target");
  });
  element.addEventListener("dragleave", (event) => {
    if (!element.contains(event.relatedTarget)) element.classList.remove("move-target");
  });
  element.addEventListener("drop", action(async (event) => {
    if (!canDrop(event)) return;
    event.preventDefault();
    event.stopPropagation();
    element.classList.remove("move-target");
    const item = draggedItem;
    if (event.dataTransfer.getData(entryDragType) !== item.id) return;
    await api(itemPath(item), { method: "PATCH", json: { parent } });
    if (item.kind === "folder" || folderIndex.has(item.id)) await loadFolderTree();
    notice(translate("已将「{name}」移到「{folder}」", { name: item.name, folder: label }));
    await refresh();
  }));
}

async function update(item, data) {
  const result = await api(itemPath(item), { method: "PATCH", json: data });
  const isFolder = item.kind === "folder" || folderIndex.has(item.id);
  if (isFolder && (data.name !== undefined || data.tags !== undefined || data.share !== undefined || data.duration !== undefined || data.image_host !== undefined || data.referer_allowlist !== undefined || data.parent !== undefined)) {
    await loadFolderTree();
  }
  await refresh();
  return result;
}

function renameInline(item, title) {
  if (title.hidden) return;
  const row = title.closest("li");
  const dot = item.name.lastIndexOf(".");
  const suffix = item.kind === "file" && dot > 0 && dot < item.name.length - 1 ? item.name.slice(dot) : "";
  const wrap = document.createElement("div");
  wrap.className = "rename-wrap";
  const editor = document.createElement("div");
  editor.className = "rename-editor";
  const input = document.createElement("input");
  input.type = "text";
  input.className = "rename-input";
  input.value = suffix ? item.name.slice(0, -suffix.length) : item.name;
  input.maxLength = 180 - suffix.length;
  localizeValue(input, () => translate("新名称"), "@aria-label");
  editor.append(input);
  if (suffix) {
    const extension = document.createElement("span");
    extension.className = "rename-suffix";
    extension.textContent = suffix;
    editor.append(extension);
  }
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "rename-cancel";
  cancelBtn.append(createCloseIcon(13));
  localizeValue(cancelBtn, () => translate("取消"), "@aria-label");
  editor.append(cancelBtn);

  const errorLine = document.createElement("span");
  errorLine.className = "rename-error";
  errorLine.hidden = true;
  wrap.append(editor, errorLine);

  let lastFailedValue = null;

  function close(restoreFocus = false) {
    input.removeEventListener("blur", save);
    wrap.remove();
    title.hidden = false;
    row.draggable = true;
    if (restoreFocus) title.focus();
  }

  editor.addEventListener("mousedown", (event) => {
    if (event.target === input || event.target.closest(".rename-cancel")) return;
    event.preventDefault();
    input.focus();
  });

  cancelBtn.addEventListener("mousedown", (event) => {
    event.preventDefault();
    close(true);
  });

  async function save() {
    if (input.readOnly || !wrap.isConnected) return;
    const base = input.value.trim();
    const candidate = base + suffix;
    if (!base || candidate === item.name || (lastFailedValue !== null && candidate === lastFailedValue)) {
      close(document.activeElement === input);
      return;
    }
    input.readOnly = true;
    try {
      await update(item, { name: candidate });
      close();
    } catch (error) {
      lastFailedValue = candidate;
      setAlertBox(errorLine, error.message, { error: true });
      setFieldInvalid(input, true);
      notice(error.message, true);
    } finally {
      input.readOnly = false;
    }
  }
  input.addEventListener("input", () => {
    lastFailedValue = null;
    setAlertBox(errorLine, "");
    setFieldInvalid(input, false);
  });
  input.addEventListener("blur", save);
  input.addEventListener("keydown", (event) => {
    if (event.isComposing || input.readOnly) return;
    if (event.key === "Enter") {
      event.preventDefault();
      void save();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
  });
  title.hidden = true;
  title.after(wrap);
  row.draggable = false;
  input.focus();
  input.select();
}

async function download(item) {
  if (isWebRestricted(item)) {
    notice("该文件由本地客户端上传，请使用本地客户端下载或打开。", true);
    return;
  }
  if (isLocalClient) {
    const anchor = document.createElement("a");
    anchor.href = localStreamAddress(item) + "?download=1";
    anchor.download = item.name;
    anchor.click();
    return;
  }
  const blob = await api(itemPath(item) + "/download", {}, "blob");
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = item.name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function previewAddress(item) {
  if (isLocalClient) {
    const url = new URL("/html-preview", location.origin);
    url.searchParams.set("id", item.id);
    url.searchParams.set("local", "1");
    return url.href;
  }
  if (item.share_code && !shareExpired(item)) {
    return shareAddress(item);
  }
  if (item.folder_file_code) {
    return shareAddress({ share_code: item.folder_file_code });
  }
  const url = new URL("/html-preview", location.origin);
  url.searchParams.set("id", item.id);
  return url.href;
}

async function openWithSystemApp(item) {
  const controller = new AbortController();
  let pendingToast = null;
  const timer = setTimeout(() => {
    pendingToast = toasts.show(
      translate("正在准备并用系统应用打开「{name}」…", { name: item.name }),
      {
        level: "info",
        duration: 0,
        actionLabel: translate("取消"),
        onAction: () => {
          controller.abort();
          pendingToast?.close();
        }
      }
    );
  }, 320);
  try {
    const res = await api("/api/local/open-entry", {
      method: "POST",
      json: { id: item.id },
      signal: controller.signal
    });
    clearTimeout(timer);
    pendingToast?.close();
    if (res?.mode === "stream" && res.app) {
      if ($("preview-dialog")?.open) $("preview-dialog").close();
      notice(translate("已通过 {app} 流式打开「{name}」", { app: res.app, name: item.name }));
    } else {
      notice(translate("已用系统应用打开「{name}」", { name: item.name }));
    }
  } catch (error) {
    clearTimeout(timer);
    pendingToast?.close();
    if (error?.name === "AbortError") {
      notice(translate("已取消打开「{name}」", { name: item.name }), "info");
      return;
    }
    notice(error.message, true);
  }
}

function openPreviewTab(item) {
  if (isDesktopApp) return openWithSystemApp(item);
  const address = previewAddress(item);
  const tab = window.open("about:blank", "_blank");
  if (!tab) throw new Error(translate("浏览器拦截了新标签页，请允许弹出窗口后重试。"));
  tab.opener = null;
  if (!isLocalClient && new URL(address).pathname === "/html-preview") tab.sessionStorage.setItem("cloud-drive-token", token);
  tab.location.replace(address);
}

function openInLocalClient(item) {
  const params = new URLSearchParams({ id: item.id, origin: location.origin });
  if (item.parent_id) params.set("folder", item.parent_id);
  const deepLink = "tcd://open?" + params.toString();
  const anchor = document.createElement("a");
  anchor.href = deepLink;
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  notice(translate("正在唤起本地客户端… 若未弹出，请先启动一次桌面客户端以注册 tcd:// 协议。"), "info");
}

async function handleLocalDeepLink(entryId, origin = "", fallbackFolder = "") {
  if (!isLocalClient || !entryId) return;
  if (origin && config.cloudOrigin) {
    const normOrigin = origin.replace(/\/+$/, "");
    const normCloud = String(config.cloudOrigin).replace(/\/+$/, "");
    if (normOrigin && normCloud && normOrigin !== normCloud) {
      notice(translate("当前本地客户端绑定的是 {current}，与网页来源 {source} 不同。", { current: normCloud, source: normOrigin }), "warning");
    }
  }
  for (const dlg of document.querySelectorAll("dialog[open]")) {
    dlg.close();
  }
  setSettingsMode(false);
  lastWorkspaceView = "files";
  $("file-view").hidden = false;
  $("links-view").hidden = true;
  $("tokens-view").hidden = true;
  syncWorkspaceNav("files");
  try {
    let { entry } = await api("/api/entries/" + encodeURIComponent(entryId));
    if (fallbackFolder && (entry.parent_id || "") !== fallbackFolder) {
      await api("/api/local/sync", { method: "POST" }).catch(() => {});
      const refreshed = await api("/api/entries/" + encodeURIComponent(entryId)).catch(() => null);
      if (refreshed?.entry) entry = refreshed.entry;
    }
    await loadFolderTree();
    const targetParentId = entry.parent_id || fallbackFolder || "";
    if (targetParentId && !folderIndex.has(targetParentId)) {
      await api("/api/local/sync", { method: "POST" }).catch(() => {});
      await loadFolderTree();
    }
    folders = targetParentId ? folderPath(targetParentId) : [];
    resetFilters();
    syncWorkspaceLocation(folderHash(currentFolder()), { replace: true });
    await refresh(entry.id);
    if (entry.kind === "folder") {
      await openFolder(entry);
      return;
    }
    const matched = visibleEntries.find((item) => item.id === entry.id) ?? entry;
    const listForPreview = visibleEntries.some((item) => item.id === matched.id) ? visibleEntries : [matched];
    void preview(matched, listForPreview);
  } catch (error) {
    syncWorkspaceLocation(folderHash(currentFolder()), { replace: true });
    if (!filesLoaded) {
      await loadFolderTree().catch(() => {});
      await refresh().catch(() => {});
    }
    notice(error.message, true);
  }
}

window.__tcdHandleDeepLink = (entryId, origin = "", folder = "") => {
  void action(() => handleLocalDeepLink(entryId, origin, folder))();
};

let desktopEventSource = null;
function connectDesktopEvents() {
  if (!isDesktopApp || desktopEventSource || typeof EventSource !== "function") return;
  const es = new EventSource("/api/local/events");
  desktopEventSource = es;
  es.addEventListener("command", (event) => {
    let cmd;
    try {
      cmd = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!cmd || !cmd.action) return;
    if (cmd.action === "open" && cmd.id) {
      void action(() => handleLocalDeepLink(cmd.id, cmd.origin || "", cmd.folder || ""))();
    } else if (cmd.action === "settings") {
      if (!document.body.classList.contains("is-settings-mode")) {
        navigateWorkspace("settings");
      }
    } else if (cmd.action === "sync") {
      void refreshFilesWithFeedback();
    }
  });
  es.onerror = () => {};
}

const preview = createMediaPreview($("preview-dialog"), {
  load: (item, type, signal) => api(itemPath(item) + (type.startsWith("image/") ? "/preview" : "/download"), { signal }, "blob"),
  download,
  address: previewAddress,
  openTab: openPreviewTab,
  openClient: openInLocalClient,
  isLocalMode: () => isLocalClient,
  isDesktopApp: () => isDesktopApp,
  translate
});

function shareExpired(item) {
  return !!item.share_expires_at && Date.parse(item.share_expires_at) <= Date.now();
}

function sharingBadge(item) {
  const hasLink = Boolean(item.share_code);
  const directlyShared = hasLink && !shareExpired(item);
  const inherited = !directlyShared && folderPath(item.parent_id).some(
    (folder) => folder.share_code && !shareExpired(folder)
  );
  if (!directlyShared && !inherited && !hasLink) return null;
  const badge = document.createElement("small");
  badge.className = "sharing-badge";
  if (directlyShared || inherited) {
    badge.classList.add("is-shared");
    if (inherited) badge.classList.add("is-inherited");
    localizeValue(badge, () => inherited ? translate("随目录公开") : item.kind === "file" ? translate("已分享") : translate("公开"));
  } else {
    badge.classList.add("is-expired");
    localizeValue(badge, () => translate("已过期"));
  }
  return badge;
}

function shareStatus(item) {
  if (!item.share_expires_at) return translate("永久有效");
  return translate(shareExpired(item) ? "已过期" : "到期时间") + " · " + formatEntryDate(item.share_expires_at);
}

function shareAddress(item) {
  return publicOrigin() + "/s/" + item.share_code;
}

async function copyShare(item) {
  if (shareExpired(item)) return editShare(item);
  const link = shareAddress(item);
  await copyLinkText(link, (msg) => notice(msg), "已复制公开链接");
}

function editShare(item) {
  shareItem = item;
  clearFormValidation($("share-form"), $("share-form-error"));
  const inbox = item.kind === "folder";
  localizeValue($("share-title"), () => translate(inbox ? "公开文件夹" : "分享") + " · " + item.name);
  const access = () => !inbox
    ? translate("持有链接的人可以读取此文件。")
    : (item.image_host || $("share-image-host").checked)
      ? translate("持有链接的人可以在网页浏览和下载图床图片，不可上传或提取外链。")
      : translate("持有链接的人可以浏览、下载及上传此文件夹及其子文件夹内的文件。");
  localizeValue($("share-description"), () => item.share_code ? access() + " " + shareStatus(item) : access());
  const duration = $("share-duration");
  duration.options[0].hidden = !item.share_code || shareExpired(item);
  duration.value = duration.options[0].hidden ? (inbox ? "604800" : "permanent") : "keep";
  $("share-image-host-row").hidden = !inbox;
  $("share-image-host").checked = Boolean(item.image_host);
  $("share-dialog").showModal();
}

async function revokeShare(item) {
  const confirmed = await confirmAction({
    title: "确定撤销链接？",
    message: translate("撤销「{name}」的公开链接？", { name: item.name }),
    confirmLabel: translate("撤销链接"),
    danger: true
  }, translate);
  if (!confirmed) return;
  await update(item, { share: false });
  if (location.hash === "#links") await refreshLinks();
  notice(translate("已撤销「{name}」的链接", { name: item.name }), "info");
}

async function jumpToShareItem(item) {
  if (item.kind === "folder") return openFolder(item);
  folders = folderPath(item.parent_id);
  resetFilters();
  syncWorkspaceLocation(folderHash(currentFolder()));
  await showWorkspaceView();
  await refresh(item.id);
}

function buildLinkContextItems(item) {
  const expired = shareExpired(item);
  const primaryGroup = [];
  if (!expired) {
    primaryGroup.push(
      localizedButton("复制链接", () => copyShare(item)),
      localizedButton("打开分享", () => window.open(shareAddress(item), "_blank", "noopener,noreferrer"))
    );
    if (item.kind === "folder" && item.image_host) {
      primaryGroup.push(localizedButton("复制 API", () =>
        copyLinkText(`${publicOrigin()}/api/image/${item.id}`, (msg) => notice(msg), "已复制图床 API 地址")
      ));
    }
  }
  primaryGroup.push(localizedButton("在文件中定位", () => jumpToShareItem(item)));

  const manageGroup = [localizedButton("修改有效期", () => editShare(item))];
  const revokeBtn = localizedButton("撤销链接", () => revokeShare(item));
  revokeBtn.className = "danger";
  return joinMenuGroups([primaryGroup, manageGroup, [revokeBtn]]);
}

function buildLinksBlankContextItems() {
  const mainGroup = [localizedButton("刷新", () => refreshLinksWithFeedback())];
  const hasFilter = Boolean(($("links-search")?.value ?? "").trim() || ($("links-status-filter")?.value ?? "all") !== "all");
  if (hasFilter) {
    mainGroup.push(localizedButton("清除筛选", () => {
      if ($("links-search")) $("links-search").value = "";
      if ($("links-status-filter")) $("links-status-filter").value = "all";
      renderFilteredLinks();
    }));
  }
  const expiredCount = allLoadedLinks.filter((item) => shareExpired(item)).length;
  const dangerGroup = [];
  if (expiredCount > 0) {
    const purgeBtn = localizedButton("清理已过期", () => purgeExpiredLinks());
    purgeBtn.className = "danger";
    purgeBtn.disabled = Boolean($("links-purge-expired")?.disabled);
    dangerGroup.push(purgeBtn);
  }
  const navGroup = [localizedButton("返回文件", () => navigateWorkspace("files"))];
  return joinMenuGroups([mainGroup, navGroup, dangerGroup]);
}

function renderFilteredLinks() {
  closeActiveActionMenu();
  contextMenu.close(false);
  const q = ($("links-search")?.value ?? "").trim().toLowerCase();
  const statusFilter = $("links-status-filter")?.value ?? "all";
  const expiredCount = allLoadedLinks.filter((item) => shareExpired(item)).length;
  const purgeBtn = $("links-purge-expired");
  if (purgeBtn) {
    purgeBtn.hidden = expiredCount === 0;
    localizeValue(purgeBtn, () => translate("清理已过期") + (expiredCount ? ` (${expiredCount})` : ""));
  }
  const filtered = allLoadedLinks.filter((item) => {
    const expired = shareExpired(item);
    if (statusFilter === "active" && expired) return false;
    if (statusFilter === "expired" && !expired) return false;
    if (statusFilter === "image" && !(item.kind === "folder" && item.image_host)) return false;
    if (q) {
      const fullPath = "/" + [...folderPath(item.parent_id).map(({ name }) => name), item.name].join("/");
      if (!fullPath.toLowerCase().includes(q)) return false;
    }
    return true;
  });

  $("links-list").replaceChildren(...filtered.map((item) => {
    const row = document.createElement("li");
    const text = document.createElement("div");
    const fullPath = "/" + [...folderPath(item.parent_id).map(({ name }) => name), item.name].join("/");
    const name = button(fullPath, () => jumpToShareItem(item));
    name.className = "link-file-path";
    name.dataset.fullPath = fullPath;
    name.dataset.highlight = q;
    localizeValue(name, () => translate("定位到 {path}", { path: fullPath }), "title");
    const status = document.createElement("small");
    localizeValue(status, () => translate(
      item.kind === "folder" ? (item.image_host ? "公开图床" : "公开文件夹") : "文件分享"
    ) + " · " + shareStatus(item));
    text.append(name, status);
    const actions = document.createElement("div");
    actions.className = "row actions links-actions";
    if (!shareExpired(item)) {
      actions.append(localizedButton("复制链接", () => copyShare(item)));
    }
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.append(createMoreIcon(16));
    localizeValue(summary, () => translate("更多操作"), "@aria-label");
    const menu = document.createElement("div");
    menu.className = "action-panel";
    if (!shareExpired(item)) {
      const open = document.createElement("a");
      open.href = shareAddress(item);
      open.target = "_blank";
      open.rel = "noopener noreferrer";
      localizeValue(open, () => translate("打开分享"));
      menu.append(open);
      if (item.kind === "folder" && item.image_host) {
        menu.append(localizedButton("复制 API", () =>
          copyLinkText(`${publicOrigin()}/api/image/${item.id}`, (msg) => notice(msg), "已复制图床 API 地址")
        ));
      }
    }
    const revokeBtn = localizedButton("撤销", () => revokeShare(item));
    revokeBtn.className = "danger";
    menu.append(localizedButton("修改有效期", () => editShare(item)), revokeBtn);
    details.append(summary, menu);
    attachFloatingActionMenu(details, summary, menu);
    actions.append(details);
    row.append(text, actions);
    row.addEventListener("contextmenu", (event) => {
      contextMenu.open(event, buildLinkContextItems(item), row);
    });
    return row;
  }));
  $("links-empty").hidden = filtered.length > 0;
  syncLinkPaths();
}

async function refreshLinks(folderTree = null) {
  const sequence = ++linksListing;
  const [{ links, hasMore }] = await Promise.all([
    api("/api/links?offset=" + linksPage * pageSize),
    folderTree
  ]);
  if (sequence !== linksListing) return;
  if (!links.length && linksPage > 0) {
    linksPage -= 1;
    return refreshLinks();
  }
  allLoadedLinks = links;
  renderFilteredLinks();
  $("links-pagination").hidden = !linksPage && !hasMore;
  $("links-previous").disabled = linksPage === 0;
  $("links-next").disabled = !hasMore;
  localizeValue($("links-page"), () => translate("第 {page} 页", { page: linksPage + 1 }));
}

async function purgeExpiredLinks() {
  const purgeBtn = $("links-purge-expired");
  if (purgeBtn?.disabled) return;
  const expired = allLoadedLinks.filter((item) => shareExpired(item));
  if (!expired.length) return;
  const ok = await confirmAction({
    title: "清理已过期",
    message: translate("确定清理 {count} 条已过期链接？", { count: expired.length }),
    confirmLabel: translate("清理已过期"),
    danger: true
  }, translate);
  if (!ok) return;
  if (purgeBtn) purgeBtn.disabled = true;
  let cleared = 0;
  try {
    for (const item of expired) {
      await api(itemPath(item), { method: "PATCH", json: { share: false } });
      cleared += 1;
    }
  } finally {
    if (purgeBtn) purgeBtn.disabled = false;
  }
  notice(translate("已清理 {count} 条过期链接", { count: cleared }), "info");
  await refreshLinks(loadFolderTree());
}

$("links-search")?.addEventListener("input", renderFilteredLinks);
$("links-status-filter")?.addEventListener("change", renderFilteredLinks);
$("links-purge-expired")?.addEventListener("click", action(purgeExpiredLinks));
$("links-view")?.addEventListener("contextmenu", (event) => {
  if (event.target.closest("#links-filter-bar, #links-list > li, .links-heading, #links-pagination, button, a, input, textarea, select")) return;
  contextMenu.open(event, buildLinksBlankContextItems());
});

function showTokenSecret(secret, headingKey) {
  localizeValue($("token-secret-title"), () => translate(headingKey));
  $("token-secret-value").value = secret;
  const banner = $("token-secret-banner");
  banner.hidden = false;
  banner.scrollIntoView({ behavior: "smooth", block: "nearest" });
  $("copy-token-secret").focus({ preventScroll: true });
}

function populateTokenFolderOptions(scope, selectedId = "", deletedName = "") {
  const select = $("token-form").elements.namedItem("default_folder_id");
  const candidates = [...folderIndex.values()].filter((folder) =>
    scope === "image" ? (folder.image_host || isImageHostFolder(folder.id)) : true
  );
  const options = [
    new Option(translate("不绑定默认目录（调用时按路径或目录 ID 指定）"), ""),
    ...candidates.map((folder) => new Option("/" + folderPath(folder.id).map((item) => item.name).join("/"), folder.id))
  ];
  if (selectedId && !candidates.some((folder) => folder.id === selectedId)) {
    const label = (deletedName || selectedId) + translate("（原目录已失效）");
    options.splice(1, 0, new Option(label, selectedId));
  }
  select.replaceChildren(...options);
  select.value = selectedId || "";
}

function openTokenDialog(record = null) {
  editingTokenId = record?.id ?? null;
  const form = $("token-form");
  clearFormValidation(form, $("token-form-error"));
  localizeValue($("token-dialog-title"), () => translate(record ? "编辑 API 凭证" : "新建 API 凭证"));
  form.elements.namedItem("name").value = record?.name ?? "";
  const scope = record?.scope ?? "image";
  form.elements.namedItem("scope").value = scope;
  form.elements.namedItem("webdav_access").value = record?.webdav_access ?? "none";
  populateTokenFolderOptions(scope, record?.default_folder_id ?? "", record?.default_folder_name ?? "");
  form.elements.namedItem("daily_max_count").value = record?.daily_max_count ?? "";
  form.elements.namedItem("daily_max_mib").value = record?.daily_max_bytes
    ? Math.max(1, Math.round(record.daily_max_bytes / MiB))
    : "";
  $("token-dialog").showModal();
}

async function rotateToken(item) {
  const ok = await confirmAction({
    title: "替换密钥",
    message: translate("替换「{name}」的密钥？旧密钥将立即失效。", { name: item.name }),
    confirmLabel: translate("替换密钥"),
    danger: true
  }, translate);
  if (!ok) return;
  const { token: newSecret } = await api(`/api/tokens/${item.id}/rotate`, { method: "POST" });
  showTokenSecret(newSecret, "已替换凭证密钥（仅展示一次，旧密钥已失效）");
  await refreshTokens();
}

async function toggleTokenStatus(item) {
  const nextStatus = item.status === "active" ? "revoked" : "active";
  if (nextStatus === "revoked") {
    const ok = await confirmAction({
      title: "确定作废凭证？",
      message: translate("作废后使用该凭证的客户端（如 PicGo / Rclone）将立即被拒绝访问（可随时重新启用）。"),
      confirmLabel: translate("作废"),
      danger: true
    }, translate);
    if (!ok) return;
  }
  await api(`/api/tokens/${item.id}`, { method: "PATCH", json: { status: nextStatus } });
  await refreshTokens();
  notice(translate(nextStatus === "revoked" ? "已作废凭证「{name}」" : "已启用凭证「{name}」", { name: item.name }), nextStatus === "revoked" ? "info" : "success");
}

async function deleteToken(item) {
  const ok = await confirmAction({
    title: "确定永久删除？",
    message: translate("永久删除凭证「{name}」及其统计记录？", { name: item.name }),
    confirmLabel: translate("永久删除"),
    danger: true
  }, translate);
  if (!ok) return;
  await api(`/api/tokens/${item.id}`, { method: "DELETE" });
  await refreshTokens();
}

function buildTokenContextItems(item) {
  const primaryGroup = [localizedButton("编辑", () => openTokenDialog(item))];
  if (item.default_folder_id && item.default_folder_valid && folderIndex.has(item.default_folder_id)) {
    primaryGroup.push(localizedButton("打开绑定目录", () => openFolder(folderIndex.get(item.default_folder_id))));
  }
  const lifecycleGroup = [
    localizedButton("替换密钥", () => rotateToken(item)),
    localizedButton(item.status === "active" ? "作废" : "启用", () => toggleTokenStatus(item))
  ];
  const deleteBtn = localizedButton("删除", () => deleteToken(item));
  deleteBtn.className = "danger";
  return joinMenuGroups([primaryGroup, lifecycleGroup, [deleteBtn]]);
}

function buildTokensBlankContextItems() {
  const davUrl = $("webdav-endpoint-url")?.textContent || `${location.origin}/dav`;
  const primaryGroup = [
    localizedButton("新建凭证", () => openTokenDialog(null)),
    localizedButton("复制 WebDAV 地址", () => copyLinkText(davUrl, (msg) => notice(msg), "已复制 WebDAV 地址"))
  ];
  const navGroup = [
    localizedButton("刷新", () => refreshTokensWithFeedback()),
    localizedButton("返回文件", () => navigateWorkspace("files"))
  ];
  return joinMenuGroups([primaryGroup, navGroup]);
}

async function refreshTokens(folderTree = null) {
  const sequence = ++tokensListing;
  const endpointEl = $("webdav-endpoint-url");
  if (endpointEl) endpointEl.textContent = isLocalClient ? (config.localWebdavUrl || `${location.origin}/dav/`) : `${location.origin}/dav`;
  const hintEl = document.querySelector("#webdav-bar .webdav-hint");
  if (hintEl && isLocalClient) {
    localizeValue(hintEl, () => translate(
      config.enableWebDAV === false
        ? "本地 WebDAV 已关闭（可在「客户端设置」中开启）"
        : "本地全速挂载（支持 ≤2 GiB 读写与播放器拖动）"
    ));
  }
  const [{ tokens, today_utc: todayUtc }] = await Promise.all([
    api("/api/tokens"),
    folderTree
  ]);
  if (sequence !== tokensListing) return;
  closeActiveActionMenu();
  contextMenu.close(false);
  tokenRecords = tokens;
  const countEl = $("tokens-count");
  if (countEl) localizeValue(countEl, () => translate("共 {count} 项", { count: tokens.length }));
  const headingEl = $("tokens-heading");
  if (headingEl) headingEl.hidden = tokens.length === 0;
  $("tokens-list").replaceChildren(...tokens.map((item) => {
    const row = document.createElement("li");
    row.className = "token-row" + (item.status === "active" ? "" : " is-revoked");

    const identity = document.createElement("div");
    identity.className = "token-col-identity";
    const head = document.createElement("div");
    head.className = "token-title-line";
    const title = document.createElement("strong");
    title.className = "token-name";
    title.textContent = item.name;
    const prefix = document.createElement("code");
    prefix.className = "token-prefix-code";
    prefix.textContent = item.token_prefix + "…";
    const statusChip = document.createElement("span");
    statusChip.className = "token-status-dot " + (item.status === "active" ? "is-active" : "is-revoked");
    localizeValue(statusChip, () => translate(item.status === "active" ? "启用中" : "已作废"));
    head.append(title, prefix, statusChip);

    const caps = document.createElement("div");
    caps.className = "token-caps";
    const scopeChip = document.createElement("span");
    scopeChip.className = "token-cap-chip";
    localizeValue(scopeChip, () => translate(
      item.scope === "all" ? "全网盘" : item.scope === "none" ? "关闭上传 API" : "仅图床"
    ));
    caps.append(scopeChip);
    if (item.webdav_access && item.webdav_access !== "none") {
      const davChip = document.createElement("span");
      davChip.className = "token-cap-chip";
      localizeValue(davChip, () => translate(item.webdav_access === "readwrite" ? "WebDAV 读写" : "WebDAV 只读"));
      caps.append(davChip);
    }
    identity.append(head, caps);

    const dirCol = document.createElement("div");
    dirCol.className = "token-col-dir";
    const dirIcon = document.createElement("span");
    dirIcon.className = "icon icon-folder";
    dirIcon.setAttribute("aria-hidden", "true");
    const dirSpan = document.createElement("span");
    dirSpan.className = "token-dir-text" + (item.default_folder_id && !item.default_folder_valid ? " is-invalid" : "");
    localizeValue(dirSpan, () => {
      if (!item.default_folder_id) return translate("不限目录");
      return item.default_folder_valid
        ? "/" + folderPath(item.default_folder_id).map((f) => f.name).join("/")
        : `${item.default_folder_name || item.default_folder_id}${translate("（原目录已失效）")}`;
    });
    dirCol.append(dirIcon, dirSpan);

    const usageCol = document.createElement("div");
    usageCol.className = "token-col-usage";
    const dailySpan = document.createElement("span");
    dailySpan.className = "token-usage-primary";
    localizeValue(dailySpan, () => {
      const unlimited = translate("不限");
      const dailyCountText = item.daily_max_count !== null
        ? `${item.daily_upload_count}/${item.daily_max_count}`
        : `${item.daily_upload_count}/${unlimited}`;
      const dailyBytesText = item.daily_max_bytes !== null
        ? `${formatEntrySize(item.daily_bytes)}/${formatEntrySize(item.daily_max_bytes)}`
        : `${formatEntrySize(item.daily_bytes)}/${unlimited}`;
      return translate("今日({date})：{count} 次 · {bytes}", { date: todayUtc, count: dailyCountText, bytes: dailyBytesText });
    });
    const totalSpan = document.createElement("span");
    totalSpan.className = "token-usage-secondary";
    localizeValue(totalSpan, () => {
      const lastUsedText = item.last_used_at ? formatEntryDate(item.last_used_at) : translate("尚未使用");
      return translate("累计：{count} 次 · {bytes} · 最近：{last}", {
        count: item.upload_count,
        bytes: formatEntrySize(item.total_bytes),
        last: lastUsedText
      });
    });
    usageCol.append(dailySpan);
    if (item.daily_max_count !== null || item.daily_max_bytes !== null) {
      const countRatio = item.daily_max_count ? item.daily_upload_count / item.daily_max_count : 0;
      const bytesRatio = item.daily_max_bytes ? item.daily_bytes / item.daily_max_bytes : 0;
      const pct = Math.min(100, Math.round(Math.max(countRatio, bytesRatio) * 100));
      const meter = document.createElement("div");
      meter.className = "token-quota-meter";
      meter.setAttribute("aria-hidden", "true");
      const fill = document.createElement("span");
      fill.className = "token-quota-fill" + (pct >= 90 ? " is-high" : "");
      fill.style.width = `${pct}%`;
      meter.append(fill);
      usageCol.append(meter);
    }
    usageCol.append(totalSpan);

    const actions = document.createElement("div");
    actions.className = "row actions links-actions token-col-actions";
    actions.append(localizedButton("编辑", () => openTokenDialog(item)));
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.append(createMoreIcon(16));
    localizeValue(summary, () => translate("更多操作"), "@aria-label");
    const menu = document.createElement("div");
    menu.className = "action-panel";
    const rotateBtn = localizedButton("替换密钥", () => rotateToken(item));
    const toggleBtn = localizedButton(item.status === "active" ? "作废" : "启用", () => toggleTokenStatus(item));
    const deleteBtn = localizedButton("删除", () => deleteToken(item));
    deleteBtn.className = "danger";
    menu.append(rotateBtn, toggleBtn, deleteBtn);
    details.append(summary, menu);
    attachFloatingActionMenu(details, summary, menu);
    actions.append(details);
    row.append(identity, dirCol, usageCol, actions);
    row.addEventListener("contextmenu", (event) => {
      contextMenu.open(event, buildTokenContextItems(item), row);
    });
    return row;
  }));
  $("tokens-empty").hidden = tokens.length > 0;
}

$("tokens-view")?.addEventListener("contextmenu", (event) => {
  if (event.target.closest("#token-secret-banner, #tokens-list > li, #tokens-heading, code, button, a, input, textarea, select")) return;
  contextMenu.open(event, buildTokensBlankContextItems());
});

async function showWorkspaceView({ fromHistory = false, forceRefresh = false } = {}) {
  const inAppShell = !$("manager").hidden || ($("settings-view") && !$("settings-view").hidden);
  if (!inAppShell) return;
  closeActiveActionMenu();
  contextMenu.close(false);
  const route = parseWorkspaceHash();
  const view = route.view;
  if (view === "open" && route.entryId) {
    await handleLocalDeepLink(route.entryId, route.origin, route.folder);
    return;
  }
  if (view === "settings") {
    setSettingsMode(true);
    syncWorkspaceNav("settings");
    await refreshLocalSettingsPage();
    return;
  }
  lastWorkspaceView = view;
  setSettingsMode(false);
  $("file-view").hidden = view !== "files";
  $("links-view").hidden = view !== "links";
  $("tokens-view").hidden = view !== "tokens";
  syncWorkspaceNav(view);
  if (view === "links") {
    linksPage = 0;
    await refreshLinks(loadFolderTree());
  } else if (view === "tokens") {
    await refreshTokens(loadFolderTree());
  } else {
    let folderChanged = false;
    if (fromHistory && route.folderId !== currentFolder()) {
      const restored = route.folderId ? folderPath(route.folderId) : [];
      if (route.folderId && !restored.length) {
        folders = [];
        syncWorkspaceLocation("", { replace: true });
      } else {
        folders = restored;
      }
      resetFilters();
      folderChanged = true;
    }
    if (forceRefresh || folderChanged || !filesLoaded) {
      await refresh();
    }
  }
}

async function remove(item, refreshAfter = true) {
  const path = itemPath(item);
  const options = { method: "DELETE" };
  let result;
  try {
    result = await api(path, options);
  } catch (error) {
    if (error.code !== "LEGACY_DESTINATION") throw error;
    const choice = await choiceDialog({
      title: "部分旧文件未记录原始位置",
      message: translate("部分旧文件未记录原始存储位置。只有这些文件确实存放在当前配置的位置时，才点击确定同步删除。"),
      choices: [
        { label: translate("仅从云盘移除（保留原消息）"), value: "skip", primary: true },
        { label: translate("同时尝试清理当前频道消息"), value: "current", danger: true }
      ]
    }, translate);
    if (!choice) return false;
    result = await api(path + "?legacy=" + choice, options);
  }
  const { removed, originalConfirmed, originalUnconfirmed } = result;
  let message = translate("已从云盘移除 {count} 项", { count: removed });
  if (originalConfirmed) message += translate("，已确认清除 {count} 条原始消息", { count: originalConfirmed });
  if (originalUnconfirmed) message += translate("，{count} 条原始消息未确认删除，请到原位置检查", { count: originalUnconfirmed });
  notice(message, originalUnconfirmed > 0 ? "warning" : "success");
  if (refreshAfter) {
    const prevActive = currentFolder();
    if (item.kind === "folder" || folderIndex.has(item.id)) await loadFolderTree();
    if (currentFolder() !== prevActive) resetFilters();
    await refresh();
  }
  return true;
}

function batchChecks() {
  return [...$("entries").querySelectorAll(".batch-check")];
}

function updateBatchControls() {
  const checks = batchChecks();
  const pageChecked = checks.filter(check => check.checked).length;
  const totalSelected = selectedBatchMap.size;
  localizeValue($("batch-count"), () => translate("已选 {count} 项", { count: totalSelected }));
  $("batch-all").checked = checks.length > 0 && pageChecked === checks.length;
  $("batch-all").indeterminate = pageChecked > 0 && pageChecked < checks.length;
  $("batch-all").disabled = batchBusy || !checks.length;
  $("batch-toggle").disabled = batchBusy;
  $("batch-delete").disabled = $("batch-move").disabled = batchBusy || !totalSelected;
  $("batch-clear").hidden = totalSelected === 0;
  $("batch-clear").disabled = batchBusy;

  const selectedImages = [...selectedBatchMap.values()].filter((item) => Boolean(entryDirectImageUrl(item)));
  $("batch-copy-urls").hidden = $("batch-copy-md").hidden = selectedImages.length === 0;
  $("batch-copy-urls").disabled = $("batch-copy-md").disabled = batchBusy;
  for (const check of checks) check.disabled = batchBusy;
}

function batchItems() {
  const ids = new Set(selectedBatchMap.keys());
  return [...selectedBatchMap.values()].filter(item =>
    !folderPath(item.parent_id).some(folder => ids.has(folder.id))
  );
}

async function runBatch(items, label, progressKey, operation) {
  if (batchBusy || !items.length) return;
  const session = token;
  batchBusy = true;
  updateBatchControls();
  let completed = 0;
  let cancelled = false;
  const failures = [];
  const progressToast = toasts.show(
    translate(progressKey, { done: 0, total: items.length }),
    {
      level: "info",
      duration: 0,
      actionLabel: translate("取消"),
      onAction: () => {
        cancelled = true;
        progressToast.update(translate("正在处理…"), { hideAction: true });
      }
    }
  );
  try {
    for (const item of items) {
      if (!token || token !== session || cancelled) break;
      try {
        if (await operation(item) !== false) completed += 1;
        else failures.push(item.name + " · " + translate("已跳过"));
      } catch (error) {
        failures.push(item.name + " · " + error.message);
      }
      progressToast.update(translate(progressKey, { done: completed, total: items.length }));
    }
    progressToast.close();
    if (!token || token !== session) return;
    selectedBatchMap.clear();
    const summaryLine = cancelled
      ? translate("已取消剩余任务（已完成 {done}/{total} 项）", { done: completed, total: items.length })
      : translate(label, { done: completed, total: items.length });
    const batchLevel = failures.length > 0 && completed === 0
      ? "error"
      : (failures.length > 0 || cancelled ? "warning" : "success");
    notice([summaryLine, ...failures].join("\n"), batchLevel);
    if (completed && items.some(item => item.kind === "folder" || folderIndex.has(item.id))) await loadFolderTree();
    await refresh();
  } finally {
    progressToast.close();
    batchBusy = false;
    updateBatchControls();
  }
}

function openMoveDialog(items) {
  moveTargets = items;
  const blocked = new Set(items.filter(item => item.kind === "folder").map(item => item.id));
  const targets = [...folderIndex.values()].filter(folder => !folderPath(folder.id).some(item => blocked.has(item.id)));
  $("batch-destination").replaceChildren(new Option("/", ""), ...targets.map(folder =>
    new Option("/" + folderPath(folder.id).map(item => item.name).join("/"), folder.id)));
  localizeValue($("batch-move-title"), () => items.length === 1 ? translate("移动到…") + " · " + items[0].name : translate("批量移动"));
  $("batch-move-dialog").showModal();
}

function renderItem(item, entries) {
  const folder = item.kind === "folder";
  const mtprotoFile = isClientOnlyFile(item);
  const webRestricted = isWebRestricted(item);
  const type = previewType(item);
  const openPreview = () => preview(item, entries);
  const li = document.createElement("li");
  let scrollGestureActive = false;
  const clearScrollGesture = () => {
    window.removeEventListener("mouseup", clearScrollGesture, true);
    window.removeEventListener("pointerup", clearScrollGesture, true);
    window.removeEventListener("pointercancel", clearScrollGesture, true);
    window.removeEventListener("blur", clearScrollGesture);
    scrollGestureActive = false;
    if (!li.querySelector(".rename-wrap")) li.draggable = true;
  };
  const armScrollGesture = (event) => {
    if (!event.target?.closest?.(".scroll-line-box, .scroll-fade-line, .scroll-line-arrow")) return;
    scrollGestureActive = true;
    li.draggable = false;
    window.addEventListener("mouseup", clearScrollGesture, { capture: true, once: true });
    window.addEventListener("pointerup", clearScrollGesture, { capture: true, once: true });
    window.addEventListener("pointercancel", clearScrollGesture, { capture: true, once: true });
    window.addEventListener("blur", clearScrollGesture, { once: true });
  };
  li.addEventListener("mousedown", armScrollGesture, { capture: true });
  li.addEventListener("pointerdown", armScrollGesture, { capture: true });
  const check = document.createElement("input");
  check.type = "checkbox";
  check.className = "batch-check";
  check.value = item.id;
  check.checked = selectedBatchMap.has(item.id);
  localizeValue(check, () => translate("选择 {name}", { name: item.name }), "@aria-label");
  check.addEventListener("change", () => {
    if (check.checked) selectedBatchMap.set(item.id, item);
    else selectedBatchMap.delete(item.id);
    updateBatchControls();
  });
  li.append(check);
  li.addEventListener("click", event => {
    if ($("batch-toolbar").hidden || event.target === check || event.target.closest(".actions, .rename-wrap, .scroll-line-arrow")) return;
    event.stopImmediatePropagation();
    event.preventDefault();
    if (!batchBusy) check.click();
  }, { capture: true });
  li.dataset.entryId = item.id;
  li.draggable = true;
  li.addEventListener("dragstart", (event) => {
    if (scrollGestureActive || !$("batch-toolbar").hidden) {
      event.preventDefault();
      return;
    }
    draggedItem = item;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(entryDragType, item.id);
    li.classList.add("drag-source");
  });
  li.addEventListener("dragend", () => {
    draggedItem = undefined;
    li.classList.remove("drag-source");
    document.querySelectorAll(".move-target").forEach((target) => target.classList.remove("move-target"));
  });
  if (folder) {
    li.dataset.uploadParent = item.id;
    moveTarget(li, item.id, item.name);
  }
  const tile = document.createElement("span");
  tile.className = "file-tile" + (folder ? " folder-tile" : "");
  tile.setAttribute("aria-hidden", "true");
  if (!folder && !webRestricted && !(isLocalClient && Number(item.size ?? 0) > 20 * MiB && type?.startsWith("video/")) && (type?.startsWith("image/") || type?.startsWith("video/"))) {
    tile.dataset.coverType = type;
    if (isLocalClient && type.startsWith("image/")) {
      tile.dataset.coverSource = itemPath(item) + "/preview?thumb=1";
    } else {
      tile.dataset.coverSource = itemPath(item) + (type.startsWith("image/") ? "/preview" : "/download");
    }
  }
  if (folder) {
    const icon = document.createElement("span");
    icon.className = "icon icon-folder";
    tile.append(icon);
  } else {
    tile.append(fileIcon(item.name, type));
  }
  const name = document.createElement("div");
  name.className = "entry-name";
  const open = button("", folder ? () => (isRecursiveResults ? openFolderInNewTab(item) : openFolder(item)) : openPreview);
  open.className = "entry-title";
  open.setAttribute("aria-label", item.name);
  open.title = item.name;
  populateDisplayName(open, item.name, folder, query);
  const title = document.createElement("div");
  title.className = "entry-title-wrap";
  title.append(open);
  name.append(title);
  const meta = document.createElement("div");
  meta.className = "entry-meta";
  const badges = document.createElement("div");
  badges.className = "entry-badges scroll-fade-line";
  const statusRow = document.createElement("div");
  statusRow.className = "entry-info-line entry-status-row scroll-fade-line";
  const shareBadge = sharingBadge(item);
  if (shareBadge) statusRow.append(shareBadge);
  const imgBadge = imageHostBadge(item);
  if (imgBadge) statusRow.append(imgBadge);
  if (webRestricted) {
    const clientBadge = document.createElement("small");
    clientBadge.className = "sharing-badge is-inherited";
    localizeValue(clientBadge, () => translate("客户端大文件"));
    statusRow.append(clientBadge);
  } else if (isLocalClient && mtprotoFile) {
    const clientBadge = document.createElement("small");
    clientBadge.className = "sharing-badge is-inherited";
    clientBadge.textContent = "MTProto";
    statusRow.append(clientBadge);
  }
  const tagsRow = document.createElement("div");
  tagsRow.className = "entry-info-line entry-tags-row scroll-fade-line";
  badges.append(createScrollLineBox(statusRow, "entry-status-box"), createScrollLineBox(tagsRow, "entry-tags-box"));
  meta.append(createScrollLineBox(badges, "entry-badges-box"));
  const kind = document.createElement("span");
  kind.className = "entry-kind";
  localizeValue(kind, () => translate(formatEntryKind(item)));
  const statsRow = document.createElement("div");
  statsRow.className = "entry-info-line entry-stats-row scroll-fade-line";
  statsRow.append(kind);
  if (!folder) {
    const size = document.createElement("small");
    size.className = "entry-size";
    size.textContent = formatEntrySize(item.size);
    statsRow.append(size);
  }
  const inImageHost = !folder && isImageHostFolder(item.parent_id);
  const directUrl = inImageHost ? entryDirectImageUrl(item) : null;
  if (inImageHost) statsRow.classList.add("is-image-host-stats");
  if (folder && item.referer_allowlist !== null && item.referer_allowlist !== undefined) {
    const refBadge = document.createElement("small");
    refBadge.className = "sharing-badge is-inherited";
    localizeValue(refBadge, () => translate("白名单"));
    statusRow.append(refBadge);
  }
  if (directUrl) {
    if (item.image_blocked) {
      const blockedBadge = document.createElement("small");
      blockedBadge.className = "sharing-badge is-expired";
      localizeValue(blockedBadge, () => translate("已阻断"));
      statusRow.append(blockedBadge);
    }
    const views = document.createElement("small");
    views.className = "entry-views";
    const viewsLabel = document.createElement("span");
    viewsLabel.className = "entry-views-label";
    localizeValue(viewsLabel, () => translate("访问") + " ");
    const viewsCount = document.createTextNode(String(item.image_views ?? 0));
    views.append(viewsLabel, viewsCount);
    statsRow.append(views);
  }
  if (item.created_at) {
    const date = document.createElement("time");
    date.dateTime = item.created_at;
    localizeValue(date, () => formatEntryDate(item.created_at));
    statsRow.append(date);
  }
  const orderedTags = tag
    ? [...item.tags].sort((a, b) => Number(b.toLowerCase() === tag.toLowerCase()) - Number(a.toLowerCase() === tag.toLowerCase()))
    : item.tags;
  for (const label of orderedTags) {
    const chip = document.createElement("small");
    chip.textContent = label;
    chip.className = "tag" + (tag && label.toLowerCase() === tag.toLowerCase() ? " is-match" : "");
    tagsRow.append(chip);
  }
  meta.append(createScrollLineBox(statsRow, "entry-stats-box"));
  name.append(meta);
  const actions = document.createElement("div");
  actions.className = "row actions";
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  summary.append(createMoreIcon(16));
  localizeValue(summary, () => translate("更多操作"), "@aria-label");
  const menu = document.createElement("div");
  menu.className = "action-panel";
  details.append(summary, menu);
  if (!folder) {
    const extension = entryExtension(item.name);
    const badge = document.createElement("span");
    badge.className = "entry-extension";
    badge.textContent = badge.title = (extension || "FILE").toUpperCase();
    actions.append(badge);
    if (directUrl) {
      const copyBtn = localizedButton("复制直链", () => copyLinkText(directUrl, (msg) => notice(msg)));
      copyBtn.className = "grid-primary-action";
      actions.append(copyBtn);
    } else if (webRestricted) {
      const detailBtn = localizedButton("客户端打开", openPreview);
      detailBtn.className = "grid-primary-action";
      actions.append(detailBtn);
    } else {
      const dlBtn = localizedButton("下载", () => download(item));
      dlBtn.className = "grid-primary-action";
      actions.append(dlBtn);
    }
    if (!webRestricted) menu.append(localizedButton("预览", openPreview));
    else menu.append(localizedButton("查看说明", openPreview));
    if (isLocalClient && !webRestricted && /^(video|audio)\//.test(type ?? "")) {
      menu.append(localizedButton("复制流地址", () => copyLocalStreamAddress(item)));
    }
    if (directUrl) {
      menu.append(localizedButton("下载", () => download(item)));
      const links = formatImageLinks(directUrl, item.name);
      menu.append(
        localizedButton("复制 Markdown", () => copyLinkText(links.markdown, (msg) => notice(msg), "已复制 Markdown 外链")),
        localizedButton("复制 HTML", () => copyLinkText(links.html, (msg) => notice(msg), "已复制 HTML 外链")),
        localizedButton("复制 BBCode", () => copyLinkText(links.bbcode, (msg) => notice(msg), "已复制 BBCode 外链")),
        localizedButton(item.image_blocked ? "恢复外链" : "阻断外链", async () => {
          const next = !item.image_blocked;
          if (next) {
            const ok = await confirmAction({
              title: "确定阻断外链？",
              message: translate("阻断后该图片的 /i/ 直链将立即返回 403，外部引用文章中的图片将无法加载（可随时恢复）。"),
              confirmLabel: translate("阻断外链"),
              danger: true
            }, translate);
            if (!ok) return;
          }
          await update(item, { image_blocked: next });
          notice(translate(next ? "已阻断「{name}」的外链访问" : "已恢复「{name}」的外链访问", { name: item.name }), next ? "info" : "success");
        }),
        localizedButton("重置短码", async () => {
          const ok = await confirmAction({
            title: "重置短码",
            message: translate("重置「{name}」的图床短码？旧外链将立即失效并清零访问统计。", { name: item.name }),
            confirmLabel: translate("重置短码"),
            danger: true
          }, translate);
          if (!ok) return;
          const res = await update(item, { reset_image_code: true });
          if (res?.url) await copyLinkText(res.url, (msg) => notice(msg), "已重置图床短码并复制新直链");
        })
      );
    }
  } else {
    const badge = document.createElement("span");
    badge.className = "entry-extension is-folder";
    badge.textContent = "DIR";
    localizeValue(badge, () => translate("文件夹"), "@title");
    actions.append(badge);
    if (isRecursiveResults) {
      menu.append(localizedButton("在当前页打开", () => openFolder(item)));
    }
    if (item.image_host || isImageHostFolder(item.parent_id)) {
      const info = folderImageApiInfo(folderIndex.get(item.id) ?? item);
      if (info) {
        menu.append(localizedButton("复制 API", () =>
          copyLinkText(info.apiUrl, (msg) => notice(msg), "已复制图床 API 地址")
        ));
      }
      menu.append(localizedButton("防盗链白名单", () => editRefererAllowlist(item)));
    }
    menu.append(localizedButton(item.image_host ? "关闭图床" : "开启图床", async () => {
      const next = !item.image_host;
      if (!next && item.share_code && !shareExpired(item)) {
        const ok = await confirmAction({
          title: "确认降级为普通公开目录？",
          message: translate("警告：关闭图床权限后，当前公开链接将允许所有访客向该目录上传文件与新建子目录。"),
          confirmLabel: translate("确认关闭图床"),
          danger: true
        }, translate);
        if (!ok) return;
      }
      await update(item, { image_host: next });
      notice(translate(next ? "已开启「{name}」的图床权限" : "已关闭「{name}」的图床权限", { name: item.name }), next ? "success" : "info");
    }));
  }
  if (item.share_code) {
    if (!shareExpired(item)) menu.append(localizedButton("复制链接", () => copyShare(item)));
    menu.append(localizedButton("修改有效期", () => editShare(item)), localizedButton("撤销链接", () => revokeShare(item)));
  } else {
    menu.append(localizedButton(folder ? "公开文件夹" : "分享", () => editShare(item)));
  }
  menu.append(
    localizedButton("重命名", () => renameInline(item, open)),
    localizedButton("移动到…", () => openMoveDialog([item])),
    localizedButton("标签", async () => {
      const nextTags = await editTagsDialog({
        title: translate("标签") + " · " + item.name,
        tags: item.tags
      }, translate);
      if (nextTags !== null) await update(item, { tags: nextTags });
    }),
    localizedButton("删除", async () => {
      const message = folder
        ? translate("删除此目录及所有子项目，并尝试同步删除原始消息？")
        : translate("删除此文件、撤销分享链接，并尝试同步删除原始消息？");
      const ok = await confirmAction({
        title: "确定永久删除？",
        message,
        warning: translate("此操作不可撤销。除云盘目录与索引外，相关公开链接与图床直链也会失效，并尝试清理 Telegram 原始消息。"),
        confirmLabel: translate("永久删除"),
        danger: true
      }, translate);
      if (!ok) return;
      await remove(item);
    })
  );
  const zone = document.createElement("span");
  zone.className = "entry-name-zone";
  zone.setAttribute("aria-hidden", "true");
  menu.lastElementChild.className = "danger";
  attachFloatingActionMenu(details, summary, menu);
  actions.append(details);
  li.append(zone, tile, name, actions);
  li.classList.add("entry-openable");
  li.addEventListener("click", (event) => {
    if (event.target === check || open.hidden || open.contains(event.target) || actions.contains(event.target) || event.target.closest(".rename-wrap, .scroll-line-arrow")) return;
    if (!$("entries").classList.contains("entries-grid") && !event.target.closest(".entry-name-zone, .file-tile, .entry-title-wrap, .entry-badges-box, .entry-badges")) return;
    open.click();
  });
  li.addEventListener("contextmenu", (event) => {
    if (open.hidden || event.target.closest(".rename-wrap")) return;
    contextMenu.open(event, buildEntryContextItems(item, {
      openPreview,
      onRename: () => renameInline(item, open)
    }), li);
  });
  return li;
}

async function refresh(focus = null, folderTree = null) {
  const sequence = ++listing;
  const useRecursive = Boolean(recursive && (query || tag || fileType));
  const params = new URLSearchParams({
    parent: currentFolder(), q: query, tag, type: fileType, sort: searchForm.elements.sort.value, offset: page * pageSize
  });
  if (useRecursive) params.set("recursive", "1");
  if (focus) params.set("focus", focus);
  const [result] = await Promise.all([api("/api/entries?" + params), folderTree]);
  if (sequence !== listing) return;
  isRecursiveResults = useRecursive;
  filesLoaded = true;
  if (focus) page = Math.floor(result.offset / pageSize);
  selectTreeFolder();
  updateImageHostToolbar();
  syncSearchScopeUi();
  if (!result.entries.length && page > 0) {
    page -= 1;
    return refresh();
  }
  const crumbs = $("breadcrumbs");
  const atRoot = folders.length === 0;
  crumbs.hidden = atRoot;
  if (atRoot) {
    crumbs.replaceChildren();
  } else {
    const root = button("/", goRoot);
    root.className = "breadcrumb-root";
    root.setAttribute("aria-label", "/");
    moveTarget(root, null, "/");
    crumbs.replaceChildren(root);
    const makeSep = () => {
      const sep = document.createElement("span");
      sep.className = "breadcrumb-sep";
      sep.setAttribute("aria-hidden", "true");
      sep.textContent = "/";
      return sep;
    };
    for (const [index, folder] of folders.entries()) {
      if (index > 0) crumbs.append(makeSep());
      const crumb = button(folder.name, async () => {
        folders = folders.slice(0, index + 1);
        resetFilters();
        syncWorkspaceLocation(folderHash(currentFolder()));
        await refresh();
      });
      crumb.className = "breadcrumb-segment";
      crumb.title = folder.name;
      moveTarget(crumb, folder.id, folder.name);
      crumbs.append(crumb);
    }
  }
  const entries = $("entries");
  stopCovers?.disconnect();
  closeActiveActionMenu();
  contextMenu.close(false);
  addDock.close({ reset: true });
  visibleEntries = result.entries;
  const hasViewsColumn = Boolean(currentFolder() && isImageHostFolder(currentFolder())) ||
    visibleEntries.some((entry) => entry.kind !== "folder" && isImageHostFolder(entry.parent_id) && Boolean(entryDirectImageUrl(entry)));
  dropZone.classList.toggle("has-image-views", hasViewsColumn);
  entries.replaceChildren(...visibleEntries.map(item => renderItem(item, visibleEntries)));
  updateBatchControls();
  syncAdminListColumns();
  stopCovers = observeCovers(entries, { Authorization: "Bearer " + token });
  if (focus) {
    const row = Array.from(entries.children).find((entry) => entry.dataset.entryId === focus);
    row?.classList.add("entry-located");
    row?.scrollIntoView({ block: "center" });
    row?.querySelector(".entry-title")?.focus({ preventScroll: true });
  }
  const isEmpty = result.entries.length === 0;
  $("empty").hidden = !isEmpty;
  localizeValue($("empty-message"), () => query || tag || fileType ? translate("没有符合条件的项目。") : translate("这个文件夹还没有文件。"));
  const emptyActions = $("empty-actions");
  emptyActions.replaceChildren();
  if (isEmpty) {
    if (query || tag || fileType) {
      emptyActions.append(localizedButton("清除筛选", async () => {
        resetFilters();
        await refresh();
      }));
    } else {
      const uploadBtn = localizedButton("上传文件", () => pickUpload("files"));
      uploadBtn.className = "primary";
      const mkdirBtn = localizedButton("新建文件夹", () => $("new-folder").click());
      const noteBtn = localizedButton("文本便签", () => addDock.openNote());
      emptyActions.append(uploadBtn, mkdirBtn, noteBtn);
    }
  }
  $("pagination").hidden = !page && !result.hasMore;
  $("previous").disabled = page === 0;
  $("next").disabled = !result.hasMore;
  localizeValue($("page"), () => translate("第 {page} 页", { page: page + 1 }));
}

function pickUpload(kind, parent = undefined) {
  pendingUploadParent = parent;
  const input = kind === "directory" ? directoryInput : $("file-input");
  input.click();
}

function upload(files, parent = currentFolder()) {
  if (files.length) return uploadItems(files.map(file => ({ file, path: [] })), parent);
}

function setUploadBusy(busy) {
  uploading = busy;
  addDock.setBusy(busy);
  $("new-folder").disabled = $("choose-directory").disabled = busy;
  $("admin-webp").disabled = $("admin-image-subpath").disabled = $("admin-image-tags").disabled = busy;
}

async function uploadItems(items, parent = currentFolder()) {
  if (!token) return;
  if (uploading) {
    notice(translate("正在上传其他文件，请等待当前批次完成。"), "warning");
    return;
  }
  const inImageHost = isImageHostFolder(parent);
  const subpath = inImageHost && parent === currentFolder() ? $("admin-image-subpath").value.trim() : "";
  const uploadTags = inImageHost && parent === currentFolder() ? $("admin-image-tags").value.trim() : "";
  setUploadBusy(true);
  uploadAbort = new AbortController();
  const failures = [];
  const uploadedLinks = [];
  let completed = 0;
  let created = 0;
  let index = 0;
  const feedback = createUploadFeedback(null, translate, {
    onCancel: () => uploadAbort?.abort()
  });
  const ensurePath = uploadDirectories(parent, async (name, target) => {
    const { id } = await api("/api/folders", { method: "POST", json: { name, parent: target || null } });
    created += 1;
    return id;
  });
  try {
    items = await items;
    if (!items.length) return;
    const total = items.filter(item => item.file).length;
    for (let { file, path } of items) {
      if (uploadAbort.signal.aborted) break;
      try {
        if (!file) {
          await ensurePath(path);
          continue;
        }
        if (inImageHost && isHostableImageFile(file) && file.size <= 80 * MiB) {
          file = await compressImageForUpload(file, shouldCompressWebp());
        }
        const position = index++;
        const maxLimitMiB = effectiveUploadLimitMiB(inImageHost);
        if (!file.size || file.size > maxLimitMiB * MiB) {
          throw new Error(translate("文件必须大于 0 字节且不超过 {limit} MiB", { limit: maxLimitMiB }));
        }
        const target = await ensurePath(path);
        const params = new URLSearchParams({ parent: target, name: file.name });
        if (!path.length && subpath) params.set("subpath", subpath);
        if (uploadTags) params.set("tags", uploadTags);
        let uploadOpts;
        if (isLocalClient) {
          const txId = typeof crypto?.randomUUID === "function"
            ? crypto.randomUUID()
            : `tx-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
          params.set("tx_id", txId);
          uploadOpts = { transferPollUrl: "/api/local/transfers?id=" + encodeURIComponent(txId) };
        }
        const updateProgress = feedback.progress(file, position, total);
        const payload = await uploadFile("/api/upload?" + params, file, { Authorization: "Bearer " + token }, updateProgress, translate, uploadAbort.signal, uploadOpts);
        if (payload?.created_folders) created += payload.created_folders;
        if (payload?.url) {
          uploadedLinks.push({
            name: file.name,
            url: payload.url,
            markdown: payload.markdown ?? `![${file.name}](${payload.url})`,
            html: payload.html ?? "",
            bbcode: payload.bbcode ?? ""
          });
        }
        completed += 1;
      } catch (error) {
        if (error.aborted) {
          failures.push(translate("上传已取消。"));
          break;
        }
        if (error.status === 401) loggedOut();
        failures.push([...path, ...(file ? [file.name] : [])].join("/") + " · " + error.message);
        if (!token) throw error;
      }
    }
    if (uploadedLinks.length) {
      recentImageResults = [...uploadedLinks, ...recentImageResults].slice(0, 50);
      renderImageResults();
    }
    const summary = [translate("已上传 {done}/{total} 个文件", { done: completed, total })];
    if (created) summary.push(translate("已创建 {count} 个文件夹", { count: created }));
    const uploadLevel = failures.length > 0 && completed === 0 && created === 0
      ? "error"
      : (failures.length > 0 || uploadAbort?.signal.aborted ? "warning" : "success");
    notice([...summary, ...failures].join("\n"), uploadLevel);
    feedback.finish();
    try {
      if (created) await loadFolderTree();
      if (completed || created) await refresh();
    } catch (error) {
      notice(error.message, true);
    }
    return completed;
  } catch (error) {
    feedback.finish(error.message, true);
    throw error;
  } finally {
    uploadAbort = null;
    feedback.close();
    setUploadBusy(false);
  }
}

$("batch-toggle").addEventListener("click", () => {
  const enabled = $("batch-toolbar").hidden;
  $("batch-toolbar").hidden = !enabled;
  $("entries").classList.toggle("batch-mode", enabled);
  $("batch-toggle").setAttribute("aria-pressed", String(enabled));
  localizeValue($("batch-toggle"), () => enabled ? translate("退出批量") : translate("批量操作"));
  if (!enabled) selectedBatchMap.clear();
  for (const check of batchChecks()) check.checked = selectedBatchMap.has(check.value);
  updateBatchControls();
  syncAdminListColumns();
});
$("batch-all").addEventListener("change", event => {
  for (const check of batchChecks()) {
    check.checked = event.target.checked;
    const item = visibleEntries.find((e) => e.id === check.value);
    if (check.checked && item) selectedBatchMap.set(item.id, item);
    else selectedBatchMap.delete(check.value);
  }
  updateBatchControls();
});
$("batch-clear")?.addEventListener("click", () => {
  selectedBatchMap.clear();
  for (const check of batchChecks()) check.checked = false;
  updateBatchControls();
});
$("batch-copy-urls")?.addEventListener("click", () => {
  const urls = [...selectedBatchMap.values()].map(entryDirectImageUrl).filter(Boolean);
  if (!urls.length) return;
  void copyLinkText(urls.join("\n"), (msg) => notice(msg), "已复制全部图片直链");
});
$("batch-copy-md")?.addEventListener("click", () => {
  const mds = [...selectedBatchMap.values()]
    .map((item) => {
      const url = entryDirectImageUrl(item);
      return url ? formatImageLinks(url, item.name).markdown : null;
    })
    .filter(Boolean);
  if (!mds.length) return;
  void copyLinkText(mds.join("\n"), (msg) => notice(msg), "已复制全部 Markdown");
});
$("batch-delete").addEventListener("click", action(async () => {
  const items = batchItems();
  if (!items.length) return;
  const previewNames = items.slice(0, 5).map((item) => item.name);
  if (items.length > 5) previewNames.push(`… (+${items.length - 5})`);
  const ok = await confirmAction({
    title: "确定删除选中项目？",
    message: translate("删除选中的 {count} 项及其子项目，并尝试同步删除原始消息？", { count: items.length }),
    details: previewNames,
    warning: translate("此操作不可撤销。除云盘目录与索引外，相关公开链接与图床直链也会失效，并尝试清理 Telegram 原始消息。"),
    confirmLabel: translate("永久删除 {count} 项", { count: items.length }),
    danger: true
  }, translate);
  if (!ok) return;
  await runBatch(items, "已删除 {done}/{total} 项", "正在删除 {done}/{total} 项…", item => remove(item, false));
}));
$("batch-move").addEventListener("click", () => {
  const items = batchItems();
  if (items.length) openMoveDialog(items);
});
$("batch-move-form").addEventListener("submit", action(async event => {
  event.preventDefault();
  const parent = $("batch-destination").value || null;
  $("batch-move-dialog").close();
  const source = moveTargets ?? batchItems();
  moveTargets = null;
  const items = source.filter(item => (item.parent_id ?? null) !== parent);
  if (!items.length) return notice(translate("所选项目已在目标目录。"), "warning");
  await runBatch(items, "已移动 {done}/{total} 项", "正在移动 {done}/{total} 项…", item => api(itemPath(item), { method: "PATCH", json: { parent } }));
}));

document.addEventListener("paste", action(async (event) => {
  if ($("manager").hidden || $("file-view").hidden || document.querySelector("dialog[open]")) return;
  const files = pastedFiles(event);
  if (!files.length) return;
  event.preventDefault();
  await upload(files);
}));

$("toggle-token-visibility")?.addEventListener("click", () => {
  const input = $("token");
  const btn = $("toggle-token-visibility");
  const showing = input.type === "text";
  input.type = showing ? "password" : "text";
  btn.setAttribute("aria-pressed", String(!showing));
  localizeValue(btn, () => translate(showing ? "显示密钥" : "隐藏密钥"), "@aria-label");
  localizeValue(btn, () => translate(showing ? "显示密钥" : "隐藏密钥"), "title");
});

$("login").addEventListener("submit", async (event) => {
  event.preventDefault();
  const loginButton = event.submitter ?? $("login").querySelector("button:not(.password-toggle)");
  if (loginButton.disabled) return;
  const tokenInput = $("token");
  token = tokenInput.value.trim();
  if (!token) {
    setFieldInvalid(tokenInput, true);
    notice(translate("请输入管理员密钥"), true);
    tokenInput.focus();
    return;
  }
  if (token.length < 8) {
    setFieldInvalid(tokenInput, true);
    notice(translate("管理员密钥至少 8 个字符。"), true);
    tokenInput.focus();
    return;
  }
  setFieldInvalid(tokenInput, false);
  notice();
  loginButton.disabled = true;
  try {
    await loggedIn();
  } catch (error) {
    setFieldInvalid(tokenInput, true);
    notice(error.message, true);
    tokenInput.focus();
  } finally {
    loginButton.disabled = false;
  }
});
function navigateWorkspace(view) {
  const hash = view === "links" ? "#links" : view === "tokens" ? "#tokens" : view === "settings" ? "#settings" : folderHash(currentFolder());
  syncWorkspaceLocation(hash);
  void action(() => showWorkspaceView())();
}
$("logout").addEventListener("click", () => { loggedOut(); notice(); });
$("manage-files").addEventListener("click", () => navigateWorkspace("files"));
$("manage-links").addEventListener("click", () => navigateWorkspace("links"));
$("manage-tokens").addEventListener("click", () => navigateWorkspace("tokens"));
$("back-to-files").addEventListener("click", () => navigateWorkspace("files"));
$("back-from-tokens").addEventListener("click", () => navigateWorkspace("files"));
$("back-from-settings")?.addEventListener("click", () => void exitLocalSettings());
window.addEventListener("popstate", action(() => showWorkspaceView({ fromHistory: true })));
window.addEventListener("hashchange", action(() => showWorkspaceView({ fromHistory: true })));
$("create-token").addEventListener("click", () => openTokenDialog(null));
$("tokens-empty-create")?.addEventListener("click", () => openTokenDialog(null));
$("copy-webdav-url")?.addEventListener("click", () => {
  const davUrl = $("webdav-endpoint-url")?.textContent || `${location.origin}/dav`;
  void copyLinkText(davUrl, (msg) => notice(msg), "已复制 WebDAV 地址");
});
$("copy-token-secret").addEventListener("click", () => {
  const secret = $("token-secret-value").value;
  if (secret) void copyLinkText(secret, (msg) => notice(msg), "已复制凭证密钥");
});
$("close-token-secret").addEventListener("click", async () => {
  const ok = await confirmAction({
    title: "确定关闭密钥横幅？",
    message: translate("关闭后系统将无法再次显示明文密钥；如未复制保存，之后只能点击「替换密钥」重新生成。"),
    confirmLabel: translate("我已保存，关闭"),
    danger: true
  }, translate);
  if (!ok) return;
  $("token-secret-banner").hidden = true;
  $("token-secret-value").value = "";
});
$("token-form").elements.namedItem("scope").addEventListener("change", (event) => {
  populateTokenFolderOptions(event.target.value, $("token-form").elements.namedItem("default_folder_id").value);
});
$("token-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  const nameField = form.elements.namedItem("name");
  const scopeField = form.elements.namedItem("scope");
  const webdavField = form.elements.namedItem("webdav_access");
  const countField = form.elements.namedItem("daily_max_count");
  const mibField = form.elements.namedItem("daily_max_mib");
  const errorEl = $("token-form-error");
  clearFormValidation(form, errorEl);

  const tokenName = nameField.value.trim();
  if (!tokenName) {
    setFieldInvalid(nameField, true);
    setAlertBox(errorEl, translate("请输入凭证名称"), { error: true });
    nameField.focus();
    return;
  }
  const scope = scopeField.value;
  const webdav = webdavField.value;
  if (scope === "none" && webdav === "none") {
    setFieldInvalid(scopeField, true);
    setFieldInvalid(webdavField, true);
    setAlertBox(errorEl, translate("请至少启用一项上传 API 或 WebDAV 权限。"), { error: true });
    return;
  }
  const countRaw = countField.value.trim();
  if (countRaw) {
    const countNum = Number(countRaw);
    if (!Number.isInteger(countNum) || countNum < 1 || countNum > 1000000) {
      setFieldInvalid(countField, true);
      setAlertBox(errorEl, translate("每日上传次数上限须为 1–1000000 的整数或留空"), { error: true });
      countField.focus();
      return;
    }
  }
  const mibRaw = mibField.value.trim();
  if (mibRaw) {
    const mibNum = Number(mibRaw);
    if (!Number.isFinite(mibNum) || mibNum < 1 || mibNum > 1048576) {
      setFieldInvalid(mibField, true);
      setAlertBox(errorEl, translate("每日上传流量上限无效"), { error: true });
      mibField.focus();
      return;
    }
  }
  const payload = {
    name: tokenName,
    scope,
    webdav_access: webdav,
    default_folder_id: form.elements.namedItem("default_folder_id").value || null,
    daily_max_count: countRaw ? Number(countRaw) : null,
    daily_max_bytes: mibRaw ? Math.round(Number(mibRaw) * MiB) : null
  };
  $("save-token").disabled = true;
  try {
    if (editingTokenId) {
      await api(`/api/tokens/${editingTokenId}`, { method: "PATCH", json: payload });
      notice(translate("已更新凭证「{name}」", { name: payload.name }));
    } else {
      const created = await api("/api/tokens", { method: "POST", json: payload });
      showTokenSecret(created.token, "已生成新凭证密钥（仅展示一次，请立即复制保存）");
    }
    $("token-dialog").close();
    await refreshTokens();
  } catch (error) {
    setAlertBox(errorEl, error.message, { error: true });
    if (error.message.includes("默认目录")) setFieldInvalid(form.elements.namedItem("default_folder_id"), true);
  } finally {
    $("save-token").disabled = false;
  }
});
$("admin-referer-btn").addEventListener("click", () => {
  const folder = folderIndex.get(currentFolder());
  if (folder) editRefererAllowlist(folder);
});
$("referer-inherit").addEventListener("change", (event) => {
  const input = $("referer-allowlist-input");
  input.disabled = event.target.checked;
  if (!event.target.checked && !input.value.trim() && refererFolder) {
    const inherited = effectiveFolderAllowlist(refererFolder.id, false);
    if (Array.isArray(inherited)) input.value = inherited.join("\n");
  }
  updateRefererPreview();
});
$("referer-allowlist-input").addEventListener("input", updateRefererPreview);
$("referer-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!refererFolder) return;
  const errorEl = $("referer-form-error");
  clearFormValidation(event.target, errorEl);
  const inherit = $("referer-inherit").checked;
  const raw = $("referer-allowlist-input").value;
  const allowlist = inherit ? null : raw.split(/[\s,，;]+/).map((s) => s.trim()).filter(Boolean);
  $("save-referer").disabled = true;
  try {
    await update(refererFolder, { referer_allowlist: allowlist });
    $("referer-dialog").close();
    notice(translate("已保存「{name}」的防盗链白名单", { name: refererFolder.name }));
  } catch (error) {
    setAlertBox(errorEl, error.message, { error: true });
    setFieldInvalid($("referer-allowlist-input"), true);
  } finally {
    $("save-referer").disabled = false;
  }
});
$("share-image-host").addEventListener("change", () => {
  if (shareItem?.kind === "folder") {
    localizeValue($("share-description"), () => {
      const access = $("share-image-host").checked
        ? translate("持有链接的人可以在网页浏览和下载图床图片，不可上传或提取外链。")
        : translate("持有链接的人可以浏览、下载及上传此文件夹及其子文件夹内的文件。");
      return shareItem.share_code ? access + " " + shareStatus(shareItem) : access;
    });
  }
});
$("links-previous").addEventListener("click", action(async () => { linksPage -= 1; await refreshLinks(); }));
$("links-next").addEventListener("click", action(async () => { linksPage += 1; await refreshLinks(); }));
$("share-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const item = shareItem;
  const errorEl = $("share-form-error");
  clearFormValidation(event.target, errorEl);
  const nextImageHost = item.kind === "folder" ? $("share-image-host").checked : undefined;
  if (item.kind === "folder" && item.image_host && !nextImageHost && item.share_code && !shareExpired(item)) {
    const ok = await confirmAction({
      title: "确认降级为普通公开目录？",
      message: translate("警告：关闭图床权限后，当前公开链接将允许所有访客向该目录上传文件与新建子目录。"),
      confirmLabel: translate("确认关闭图床"),
      danger: true
    }, translate);
    if (!ok) return;
  }
  const value = $("share-duration").value;
  const changes = { share: true };
  if (value !== "keep") changes.duration = value === "permanent" ? null : Number(value);
  if (item.kind === "folder") changes.image_host = nextImageHost;
  $("save-share").disabled = true;
  try {
    const link = await update(item, changes);
    $("share-dialog").close();
    if (location.hash === "#links") await refreshLinks();
    await copyShare({ ...item, ...link });
  } catch (error) {
    setAlertBox(errorEl, error.message, { error: true });
  } finally {
    $("save-share").disabled = false;
  }
});
$("toggle-image-host").addEventListener("click", action(async () => {
  const folder = folderIndex.get(currentFolder());
  if (!folder) return;
  const next = !folder.image_host;
  if (!next && folder.share_code && !shareExpired(folder)) {
    const ok = await confirmAction({
      title: "确认降级为普通公开目录？",
      message: translate("警告：关闭图床权限后，当前公开链接将允许所有访客向该目录上传文件与新建子目录。"),
      confirmLabel: translate("确认关闭图床"),
      danger: true
    }, translate);
    if (!ok) return;
  }
  await update(folder, { image_host: next });
  notice(translate(next ? "已开启「{name}」的图床权限" : "已关闭「{name}」的图床权限", { name: folder.name }), next ? "success" : "info");
}));
$("admin-image-config-toggle").addEventListener("click", () => {
  setImageConfigOpen($("admin-image-config").hidden);
});
const directoryScroll = $("directory-scroll");
directoryScroll?.addEventListener("click", action(async (event) => {
  if ((event.target === directoryScroll || event.target === $("folder-tree")) && currentFolder()) {
    await goRoot();
  }
}));
if (directoryScroll) moveTarget(directoryScroll, null, "/", { ignoreClosest: ".tree-row" });
document.addEventListener("click", (event) => {
  if (activeActionMenu && !activeActionMenu.details.contains(event.target)) {
    closeActiveActionMenu();
  }
  for (const menu of document.querySelectorAll(".actions details[open]")) {
    if (!menu.contains(event.target)) menu.open = false;
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (activeActionMenu) {
      closeActiveActionMenu(true);
      return;
    }
    for (const menu of document.querySelectorAll(".actions details[open]")) {
      if (menu.contains(document.activeElement)) menu.querySelector("summary").focus();
      menu.open = false;
      return;
    }
    if (!$("manager").hidden && !$("file-view").hidden && !document.querySelector("dialog[open]") && !$("batch-toolbar").hidden) {
      $("batch-toggle").click();
    }
    return;
  }
  if ($("manager").hidden || $("file-view").hidden || document.querySelector("dialog[open]")) return;
  if (event.target.closest("input, textarea, select, [contenteditable]")) return;
  if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    searchForm.elements.q.focus();
  } else if (event.key === "F2") {
    const focused = document.activeElement?.closest?.("#entries .entry-title");
    const row = focused?.closest?.("li[data-entry-id]");
    const item = row ? visibleEntries.find((e) => e.id === row.dataset.entryId) : null;
    if (item && focused) {
      event.preventDefault();
      renameInline(item, focused);
    }
  }
});
document.addEventListener("scroll", (event) => {
  if (activeActionMenu && event.target !== activeActionMenu.menu && !activeActionMenu.menu.contains(event.target)) {
    closeActiveActionMenu();
  }
}, true);
window.addEventListener("blur", () => {
  draggedItem = undefined;
  showUploadTarget(undefined);
  document.querySelectorAll(".drag-source").forEach((el) => el.classList.remove("drag-source"));
  document.querySelectorAll(".move-target").forEach((el) => el.classList.remove("move-target"));
});
window.addEventListener("resize", () => {
  if (activeActionMenu) positionFloatingActionMenu(activeActionMenu);
});
searchForm.addEventListener("submit", action(async (event) => {
  event.preventDefault();
  clearTimeout(searchTimer);
  const form = new FormData(searchForm);
  query = form.get("q").trim();
  tag = form.get("tag").trim();
  fileType = form.get("type");
  page = 0;
  await refresh();
}));
function scheduleSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => searchForm.requestSubmit(), 250);
}
for (const input of searchForm.querySelectorAll('input[type="search"]')) {
  input.addEventListener("input", event => {
    if (!event.isComposing) scheduleSearch();
  });
  input.addEventListener("compositionstart", () => clearTimeout(searchTimer));
  input.addEventListener("compositionend", scheduleSearch);
}
$("admin-search-scope")?.addEventListener("click", action(async () => {
  recursive = !recursive;
  syncSearchScopeUi();
  const qNow = searchForm.elements.q.value.trim();
  const tagNow = searchForm.elements.tag.value.trim();
  const typeNow = searchForm.elements.type.value;
  if (qNow || tagNow || typeNow) {
    clearTimeout(searchTimer);
    query = qNow;
    tag = tagNow;
    fileType = typeNow;
    page = 0;
    await refresh();
  } else {
    searchForm.elements.q.focus();
  }
}));
$("file-type").addEventListener("change", () => searchForm.requestSubmit());
searchForm.elements.sort.addEventListener("change", () => searchForm.requestSubmit());
syncSearchScopeUi();
$("new-folder").addEventListener("click", action(() =>
  createChildFolder(folderIndex.get(currentFolder()) ?? null)
));
$("previous").addEventListener("click", action(async () => { page -= 1; await refresh(); }));
$("next").addEventListener("click", action(async () => { page += 1; await refresh(); }));
$("choose-directory").hidden = !("webkitdirectory" in directoryInput);
directoryInput.addEventListener("cancel", () => { pendingUploadParent = undefined; });
directoryInput.addEventListener("change", action(async () => {
  const target = pendingUploadParent;
  pendingUploadParent = undefined;
  const items = selectedDirectoryItems(directoryInput.files);
  directoryInput.value = "";
  if (items.length) await uploadItems(items, target);
}));
$("file-input").addEventListener("cancel", () => { pendingUploadParent = undefined; });
$("file-input").addEventListener("change", action(async (event) => {
  const target = pendingUploadParent;
  pendingUploadParent = undefined;
  const files = Array.from(event.target.files);
  event.target.value = "";
  await upload(files, target);
}));
$("file-view")?.addEventListener("contextmenu", (event) => {
  if (event.target.closest("#search, #batch-toolbar, #admin-image-config, #admin-image-results, #entries > li, #entries-heading, #pagination, button, a, input, textarea, select")) return;
  const folder = currentFolder() ? (folderIndex.get(currentFolder()) ?? null) : null;
  contextMenu.open(event, buildBlankAreaContextItems(folder));
});
$("admin-sidebar")?.addEventListener("contextmenu", (event) => {
  if (event.target.closest(".tree-row, .sidebar-mobile-head, button, a, input, textarea, select")) return;
  contextMenu.open(event, buildBlankAreaContextItems(null, { fromTree: true }));
});
function showUploadTarget(target) {
  if (uploadTarget === target) return;
  uploadTarget?.classList.remove("upload-target");
  uploadTarget = target;
  uploadTarget?.classList.add("upload-target");
}

function folderUnderPointer(event) {
  return event.target.closest("[data-upload-parent]");
}

$("manager").addEventListener("dragover", (event) => {
  if (draggedItem || !event.dataTransfer.types.includes("Files")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = uploading ? "none" : "copy";
  const target = folderUnderPointer(event) ?? $("drop-zone");
  showUploadTarget(uploading ? undefined : target);
});
$("manager").addEventListener("dragleave", (event) => {
  if (!$("manager").contains(event.relatedTarget)) showUploadTarget(undefined);
});
$("manager").addEventListener("drop", action(async (event) => {
  if (draggedItem || !event.dataTransfer.types.includes("Files")) return;
  event.preventDefault();
  showUploadTarget(undefined);
  const parent = folderUnderPointer(event)?.dataset.uploadParent ?? currentFolder();
  if (uploading || !token) return;
  await uploadItems(droppedItems(event.dataTransfer), parent);
}));
let localConfigData = null;
let localProxyMode = "auto";
let localSettingsSection = "cloud";
let localBaselineSnapshot = "";

function displayListenHost(listen) {
  const raw = String(listen || "127.0.0.1:8788").trim();
  if (raw.startsWith("0.0.0.0:")) return "127.0.0.1:" + raw.slice("0.0.0.0:".length);
  if (raw.startsWith("[::]:")) return "127.0.0.1:" + raw.slice("[::]:".length);
  if (raw.startsWith(":")) return "127.0.0.1" + raw;
  return raw;
}

function formatShortConfigPath(path) {
  const raw = String(path || "").trim();
  if (!raw) return "config.toml";
  const parts = raw.split(/[/\\]+/).filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join("/") : raw;
}

function setLocalInlineStatus(el, text = "", kind = "") {
  if (!el) return;
  el.textContent = text;
  el.hidden = !text;
  el.classList.remove("is-success", "is-error", "is-info");
  if (kind) el.classList.add(`is-${kind}`);
}

function setSettingsSection(section, { scrollTop = true } = {}) {
  const valid = ["cloud", "telegram", "network", "services"].includes(section) ? section : "cloud";
  localSettingsSection = valid;
  for (const tab of document.querySelectorAll(".settings-nav-item[data-settings-section]")) {
    const active = tab.dataset.settingsSection === valid;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
  }
  for (const panel of document.querySelectorAll(".settings-panel[data-settings-panel]")) {
    panel.hidden = panel.dataset.settingsPanel !== valid;
  }
  if (scrollTop) {
    const canvas = $("settings-canvas");
    if (canvas) canvas.scrollTop = 0;
  }
}

function revealSettingsField(field) {
  const panel = field?.closest?.("[data-settings-panel]")?.dataset.settingsPanel;
  if (panel && panel !== localSettingsSection) setSettingsSection(panel, { scrollTop: false });
  const details = field?.closest?.("details");
  if (details) details.open = true;
}

function captureLocalFormSnapshot() {
  const form = $("local-settings-form");
  if (!form) return "";
  const state = { proxy_mode: localProxyMode };
  for (const el of form.elements) {
    if (!el.name || el.hasAttribute("data-drive-language")) continue;
    state[el.name] = el.type === "checkbox" ? el.checked : el.value;
  }
  return JSON.stringify(state);
}

function isLocalSettingsDirty() {
  return Boolean(localConfigData && captureLocalFormSnapshot() !== localBaselineSnapshot);
}

function updateLocalSettingsDock() {
  const dock = $("settings-save-dock");
  if (!dock || !localConfigData) return;
  const dirty = isLocalSettingsDirty();
  const needsSetup = !localConfigData.configured?.cloud;
  const hasRuntimeErr = Boolean(localConfigData.status?.mtproto_error || localConfigData.status?.external_error);
  dock.hidden = !dirty && !needsSetup && !hasRuntimeErr;
  const resetBtn = $("reset-local-settings");
  if (resetBtn) resetBtn.hidden = !dirty;
  const labelEl = $("settings-save-dock-label");
  if (labelEl) {
    const key = dirty
      ? "有未保存的更改"
      : (needsSetup ? "完成基础配置后保存并应用" : "检测到运行异常，可修改后保存重试");
    localizeValue(labelEl, () => translate(key));
  }
}

function syncLocalProxyModeUI(mode) {
  localProxyMode = mode || "auto";
  for (const btn of document.querySelectorAll("#local-proxy-mode [data-proxy-mode]")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.proxyMode === localProxyMode));
  }
  const urlRow = $("local-proxy-url-row");
  if (urlRow) urlRow.hidden = localProxyMode !== "manual";
  const cloudProxyRow = $("local-proxy-cloud-row");
  if (cloudProxyRow) cloudProxyRow.hidden = localProxyMode === "direct";
  const effEl = $("local-proxy-effective");
  if (effEl) {
    if (localProxyMode === "direct") {
      effEl.textContent = translate("已设为强制直连，不经过任何代理");
    } else if (localProxyMode === "manual") {
      effEl.textContent = translate("支持 http:// 与 socks5:// 代理地址");
    } else {
      const eff = localConfigData?.status?.effective_proxy;
      const src = localConfigData?.status?.proxy_source;
      effEl.textContent = eff
        ? translate("当前自动生效：{proxy}（{source}）", { proxy: eff, source: src || "auto" })
        : translate("当前未检测到系统或环境变量代理，将直连 Telegram");
    }
  }
}

function syncLocalServerFieldStates() {
  const form = $("local-settings-form");
  if (!form) return;
  const webUIOn = form.elements.namedItem("server_enable_web_ui").checked;
  const webDAVOn = form.elements.namedItem("server_enable_webdav").checked;
  const listenInput = form.elements.namedItem("server_listen");
  listenInput.disabled = !webUIOn && !webDAVOn;
  const preview = $("local-webdav-preview");
  if (preview) preview.hidden = !webDAVOn;
  const urlEl = $("local-settings-webdav-url");
  if (urlEl) urlEl.textContent = `http://${displayListenHost(listenInput.value || "127.0.0.1:8788")}/dav/`;
}

function populateLocalConfigForm(data) {
  localConfigData = data;
  const form = $("local-settings-form");
  if (!form || !data) return;
  clearFormValidation(form, $("local-settings-error"));

  const cloudReady = Boolean(data.configured?.cloud);
  $("local-onboarding-callout").hidden = cloudReady;
  const backBtn = $("back-from-settings");
  if (backBtn) backBtn.disabled = !cloudReady;

  const fullPath = data.config_path || "";
  $("local-config-path").textContent = formatShortConfigPath(fullPath);
  const copyPathBtn = $("local-copy-config-path");
  if (copyPathBtn) copyPathBtn.title = fullPath ? `${fullPath} — ${translate("复制配置文件路径")}` : translate("复制配置文件路径");

  const mtBadge = $("local-status-mtproto");
  const mtState = data.status?.mtproto_state || "unconfigured";
  const mtLabels = {
    ready: "已就绪",
    connecting: "连接中…",
    disabled: "已关闭",
    error: "异常",
    unconfigured: "未配置"
  };
  mtBadge.textContent = translate(mtLabels[mtState] || "未配置");
  mtBadge.className = "settings-telemetry-state " + (mtState === "ready" ? "is-ok" : mtState === "connecting" ? "is-warn" : mtState === "error" ? "is-error" : "is-muted");
  if ($("settings-nav-dot-tg")) $("settings-nav-dot-tg").hidden = mtState !== "error";

  const chBadge = $("local-status-channel");
  const bound = Boolean(data.status?.channel_bound);
  chBadge.textContent = translate(bound ? "已绑定" : "未绑定");
  chBadge.className = "settings-telemetry-state " + (bound ? "is-ok" : "is-muted");

  const extBadge = $("local-status-external");
  const extOn = Boolean(data.status?.external_listening);
  const extErr = data.status?.external_error || "";
  extBadge.textContent = extErr
    ? translate("监听失败")
    : (extOn ? translate("运行中") : translate("已关闭"));
  extBadge.className = "settings-telemetry-state " + (extErr ? "is-error" : extOn ? "is-ok" : "is-muted");
  if ($("settings-nav-dot-ext")) $("settings-nav-dot-ext").hidden = !extErr;

  const warnings = [];
  if (data.status?.mtproto_error) warnings.push(`MTProto: ${data.status.mtproto_error}`);
  if (extErr) warnings.push(`Server: ${extErr}`);
  const warnEl = $("local-runtime-warning");
  warnEl.textContent = warnings.join("\n");
  warnEl.hidden = warnings.length === 0;

  form.elements.namedItem("cloud_base_url").value = data.cloud?.base_url || "";
  const adminTokenInput = form.elements.namedItem("cloud_admin_token");
  adminTokenInput.value = "";
  adminTokenInput.type = "password";
  adminTokenInput.placeholder = data.cloud?.has_admin_token
    ? translate("已配置（{masked}，留空保持不变）", { masked: data.cloud.admin_token_masked || "••••••" })
    : translate("与云端 ADMIN_TOKEN 一致");

  form.elements.namedItem("tg_api_id").value = data.telegram?.api_id > 0 ? String(data.telegram.api_id) : "";
  const apiHashInput = form.elements.namedItem("tg_api_hash");
  apiHashInput.value = "";
  apiHashInput.type = "password";
  apiHashInput.placeholder = data.telegram?.has_api_hash
    ? translate("已配置（{masked}，留空保持不变）", { masked: data.telegram.api_hash_masked || "••••••" })
    : translate("从 my.telegram.org 获取");

  const botTokenInput = form.elements.namedItem("tg_bot_token");
  botTokenInput.value = "";
  botTokenInput.type = "password";
  botTokenInput.placeholder = data.telegram?.has_bot_token
    ? translate("已配置（{masked}，留空保持不变）", { masked: data.telegram.bot_token_masked || "••••••" })
    : translate("建议使用独立 Bot B（与云端 Bot A 分开）");

  form.elements.namedItem("tg_storage_chat_id").value = data.telegram?.storage_chat_id || "";
  form.elements.namedItem("tg_upload_threads").value = String(data.telegram?.upload_threads ?? 4);
  form.elements.namedItem("tg_download_prefetch_mib").value = String(data.telegram?.download_prefetch_mib ?? 4);

  form.elements.namedItem("proxy_url").value = data.proxy?.url || "";
  form.elements.namedItem("proxy_cloud").checked = data.proxy?.proxy_cloud !== false;
  syncLocalProxyModeUI(data.proxy?.mode || "auto");

  form.elements.namedItem("server_enable_web_ui").checked = data.server?.enable_web_ui !== false;
  form.elements.namedItem("server_enable_webdav").checked = data.server?.enable_webdav !== false;
  form.elements.namedItem("server_prefer_cloud_preview").checked = Boolean(data.server?.prefer_cloud_preview);
  form.elements.namedItem("server_media_cache_max_mib").value = String(data.server?.media_cache_max_mib ?? 200);
  const cacheUsageEl = $("local-cache-usage");
  if (cacheUsageEl) {
    const cBytes = Number(data.status?.cache_bytes ?? 0);
    const cFiles = Number(data.status?.cache_files ?? 0);
    cacheUsageEl.textContent = cFiles > 0
      ? translate("已缓存 {size}（{count} 项）", { size: formatEntrySize(cBytes), count: cFiles })
      : translate("暂无本地缓存");
  }
  form.elements.namedItem("server_listen").value = data.server?.listen || "127.0.0.1:8788";
  form.elements.namedItem("server_webdav_username").value = data.server?.webdav_username || "";
  const davPassInput = form.elements.namedItem("server_webdav_password");
  davPassInput.value = "";
  davPassInput.type = "password";
  davPassInput.placeholder = data.server?.has_webdav_password
    ? translate("已设置密码（留空保持不变）")
    : translate("密码（留空免密）");
  const clearRow = $("local-webdav-clear-row");
  clearRow.hidden = !data.server?.has_webdav_password;
  form.elements.namedItem("server_clear_webdav_password").checked = false;

  form.elements.namedItem("sync_interval_seconds").value = String(data.sync?.interval_seconds ?? 30);
  form.elements.namedItem("sync_page_size").value = String(data.sync?.page_size ?? 500);
  form.elements.namedItem("desktop_close_to_tray").checked = data.desktop?.close_to_tray !== false;
  form.elements.namedItem("desktop_start_minimized").checked = Boolean(data.desktop?.start_minimized);
  const playerInput = form.elements.namedItem("desktop_external_player");
  if (playerInput) playerInput.value = data.desktop?.external_player || "";

  for (const toggleBtn of form.querySelectorAll(".dialog-secret-toggle")) {
    toggleBtn.setAttribute("aria-pressed", "false");
  }
  syncLocalServerFieldStates();
  localBaselineSnapshot = captureLocalFormSnapshot();
  updateLocalSettingsDock();
}

async function loadLocalConfig() {
  const data = await api("/api/local/config");
  populateLocalConfigForm(data);
  return data;
}

async function refreshLocalSettingsPage() {
  setSettingsSection(localSettingsSection);
  setLocalInlineStatus($("local-test-cloud-result"));
  setLocalInlineStatus($("local-bind-channel-result"));
  clearFormValidation($("local-settings-form"), $("local-settings-error"));
  try {
    await loadLocalConfig();
  } catch (error) {
    setAlertBox($("local-settings-error"), error.message, { error: true });
  }
}

async function exitLocalSettings() {
  if (!localConfigData?.configured?.cloud && config.configured?.cloud === false) return;
  if (isLocalSettingsDirty()) {
    const ok = await confirmAction({
      title: "放弃未保存的更改？",
      message: translate("你有尚未保存的客户端设置更改，离开后这些修改将丢失。"),
      confirmLabel: translate("放弃并返回"),
      danger: true
    }, translate);
    if (!ok) return;
    populateLocalConfigForm(localConfigData);
  }
  navigateWorkspace(lastWorkspaceView || "files");
}

function collectLocalConfigPayload() {
  const form = $("local-settings-form");
  const errorEl = $("local-settings-error");
  clearFormValidation(form, errorEl);

  const baseURL = form.elements.namedItem("cloud_base_url").value.trim().replace(/\/+$/, "");
  const adminToken = form.elements.namedItem("cloud_admin_token").value.trim();
  const apiIDRaw = form.elements.namedItem("tg_api_id").value.trim();
  const apiID = apiIDRaw === "" ? 0 : Number(apiIDRaw);
  const apiHash = form.elements.namedItem("tg_api_hash").value.trim();
  const botToken = form.elements.namedItem("tg_bot_token").value.trim();
  const chatIDStr = form.elements.namedItem("tg_storage_chat_id").value.trim();
  const proxyURL = form.elements.namedItem("proxy_url").value.trim();
  const listen = form.elements.namedItem("server_listen").value.trim() || "127.0.0.1:8788";
  const interval = Number(form.elements.namedItem("sync_interval_seconds").value);
  const pageSize = Number(form.elements.namedItem("sync_page_size").value);
  const uploadThreads = Number(form.elements.namedItem("tg_upload_threads").value);
  const prefetchMiB = Number(form.elements.namedItem("tg_download_prefetch_mib").value);

  const failField = (field, message) => {
    revealSettingsField(field);
    setFieldInvalid(field, true);
    setAlertBox(errorEl, message, { error: true });
    field.focus();
    return null;
  };

  if (localProxyMode === "manual" && !proxyURL) {
    return failField(form.elements.namedItem("proxy_url"), translate("手动代理模式请填写代理地址（如 http://127.0.0.1:7897 或 socks5://127.0.0.1:1080）"));
  }
  if (!Number.isInteger(interval) || interval < 5 || interval > 3600) {
    return failField(form.elements.namedItem("sync_interval_seconds"), translate("后台同步间隔须为 5–3600 秒的整数"));
  }
  if (apiIDRaw !== "" && (!Number.isInteger(apiID) || apiID < 0)) {
    return failField(form.elements.namedItem("tg_api_id"), translate("API ID 必须为正整数"));
  }
  if (chatIDStr && !/^-?\d+$/.test(chatIDStr)) {
    return failField(form.elements.namedItem("tg_storage_chat_id"), translate("存储频道 ID 须为数字（例如 -1001234567890）"));
  }

  const cloudPayload = { base_url: baseURL };
  if (adminToken) cloudPayload.admin_token = adminToken;

  const tgPayload = {
    api_id: apiID,
    storage_chat_id: chatIDStr,
    upload_threads: Number.isInteger(uploadThreads) ? uploadThreads : 4,
    download_prefetch_mib: Number.isInteger(prefetchMiB) ? prefetchMiB : 4
  };
  if (apiHash) tgPayload.api_hash = apiHash;
  if (botToken) tgPayload.bot_token = botToken;

  const mediaCacheMiB = Number(form.elements.namedItem("server_media_cache_max_mib").value);
  if (!Number.isInteger(mediaCacheMiB) || mediaCacheMiB < 0 || mediaCacheMiB > 4096) {
    return failField(form.elements.namedItem("server_media_cache_max_mib"), translate("本地媒体缓存上限须为 0–4096 MiB 的整数"));
  }

  const serverPayload = {
    listen,
    enable_web_ui: form.elements.namedItem("server_enable_web_ui").checked,
    enable_webdav: form.elements.namedItem("server_enable_webdav").checked,
    prefer_cloud_preview: form.elements.namedItem("server_prefer_cloud_preview").checked,
    media_cache_max_mib: mediaCacheMiB,
    webdav_username: form.elements.namedItem("server_webdav_username").value.trim(),
    clear_webdav_password: form.elements.namedItem("server_clear_webdav_password").checked
  };
  const davPass = form.elements.namedItem("server_webdav_password").value;
  if (davPass) serverPayload.webdav_password = davPass;

  return {
    cloud: cloudPayload,
    telegram: tgPayload,
    proxy: {
      mode: localProxyMode,
      url: localProxyMode === "manual" ? proxyURL : "",
      proxy_cloud: form.elements.namedItem("proxy_cloud").checked
    },
    sync: {
      interval_seconds: interval,
      page_size: Number.isInteger(pageSize) ? pageSize : 500
    },
    server: serverPayload,
    desktop: {
      close_to_tray: form.elements.namedItem("desktop_close_to_tray").checked,
      start_minimized: form.elements.namedItem("desktop_start_minimized").checked,
      external_player: (form.elements.namedItem("desktop_external_player")?.value || "").trim()
    }
  };
}

async function saveLocalSettings({ showNotice = true } = {}) {
  const payload = collectLocalConfigPayload();
  if (!payload) return null;
  const saveBtn = $("save-local-settings");
  const errorEl = $("local-settings-error");
  if (saveBtn) saveBtn.disabled = true;
  try {
    const saved = await api("/api/local/config", {
      method: "PUT",
      json: payload,
      signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(30000) : undefined
    });
    populateLocalConfigForm(saved);
    const freshCfg = await api("/api/config");
    applyConfig(freshCfg);
    if (saved.configured?.cloud) {
      await loadFolderTree();
      filesLoaded = false;
    }
    if (showNotice) {
      if (saved.status?.mtproto_error || saved.status?.external_error) {
        notice(translate("配置已保存，但部分后台服务启动异常，请查看上方状态提示。"), "info");
      } else {
        notice(translate("本地客户端配置已保存并热生效。"));
      }
    }
    return saved;
  } catch (error) {
    setAlertBox(errorEl, error.message, { error: true });
    errorEl?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    return null;
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

$("settings").addEventListener("click", () => {
  if (isLocalClient) {
    if (!document.body.classList.contains("is-settings-mode")) {
      navigateWorkspace("settings");
    }
    return;
  }
  const form = $("settings-form");
  clearFormValidation(form, $("settings-form-error"));
  for (const name of ["title", "description", "maxUploadMiB"]) form.elements.namedItem(name).value = config[name];
  $("settings-dialog").showModal();
});
const settingsNavTabs = [...document.querySelectorAll(".settings-nav-item[data-settings-section]")];
for (const tab of settingsNavTabs) {
  tab.addEventListener("click", () => setSettingsSection(tab.dataset.settingsSection));
  tab.addEventListener("keydown", (event) => {
    const idx = settingsNavTabs.indexOf(tab);
    if (idx < 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      event.preventDefault();
      const next = settingsNavTabs[(idx + 1) % settingsNavTabs.length];
      setSettingsSection(next.dataset.settingsSection);
      next.focus();
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      event.preventDefault();
      const prev = settingsNavTabs[(idx - 1 + settingsNavTabs.length) % settingsNavTabs.length];
      setSettingsSection(prev.dataset.settingsSection);
      prev.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      setSettingsSection(settingsNavTabs[0].dataset.settingsSection);
      settingsNavTabs[0].focus();
    } else if (event.key === "End") {
      event.preventDefault();
      const last = settingsNavTabs.at(-1);
      setSettingsSection(last.dataset.settingsSection);
      last.focus();
    }
  });
}
$("local-copy-config-path")?.addEventListener("click", () => {
  const fullPath = localConfigData?.config_path;
  if (fullPath) void copyLinkText(fullPath, (msg) => notice(msg), "已复制配置文件路径");
});
$("local-pick-player")?.addEventListener("click", async () => {
  const btn = $("local-pick-player");
  btn.disabled = true;
  try {
    const res = await api("/api/local/pick-file", {
      method: "POST",
      json: { title: translate("选择外部播放器") },
      signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(120000) : undefined
    });
    if (res?.path) {
      const input = $("local-settings-form")?.elements.namedItem("desktop_external_player");
      if (input) {
        input.value = res.path;
        updateLocalSettingsDock();
      }
    }
  } catch (error) {
    notice(error.message, true);
  } finally {
    btn.disabled = false;
  }
});
$("local-settings-form")?.addEventListener("input", (event) => {
  if (event.target?.hasAttribute?.("data-drive-language")) return;
  updateLocalSettingsDock();
});
$("local-settings-form")?.addEventListener("change", (event) => {
  if (event.target?.hasAttribute?.("data-drive-language")) return;
  updateLocalSettingsDock();
});
document.addEventListener("keydown", (event) => {
  if (!document.body.classList.contains("is-settings-mode")) return;
  if (document.querySelector("dialog[open]")) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
    event.preventDefault();
    if (!$("save-local-settings")?.disabled) void saveLocalSettings({ showNotice: true });
    return;
  }
  if (event.key === "Escape" && !document.querySelector(".ui-select.is-open")) {
    event.preventDefault();
    void exitLocalSettings();
  }
});
$("reset-local-settings")?.addEventListener("click", () => {
  if (localConfigData) {
    populateLocalConfigForm(localConfigData);
    setLocalInlineStatus($("local-test-cloud-result"));
    setLocalInlineStatus($("local-bind-channel-result"));
    notice(translate("已还原未保存的更改。"), "info");
  }
});
for (const modeBtn of document.querySelectorAll("#local-proxy-mode [data-proxy-mode]")) {
  modeBtn.addEventListener("click", () => {
    syncLocalProxyModeUI(modeBtn.dataset.proxyMode);
    updateLocalSettingsDock();
  });
}
for (const toggleBtn of document.querySelectorAll("[data-secret-toggle]")) {
  toggleBtn.addEventListener("click", () => {
    const fieldName = toggleBtn.dataset.secretToggle;
    const input = $("local-settings-form")?.elements.namedItem(fieldName);
    if (!input) return;
    const showing = input.type === "text";
    input.type = showing ? "password" : "text";
    toggleBtn.setAttribute("aria-pressed", String(!showing));
    localizeValue(toggleBtn, () => translate(showing ? "显示密钥" : "隐藏密钥"), "@aria-label");
    localizeValue(toggleBtn, () => translate(showing ? "显示密钥" : "隐藏密钥"), "title");
  });
}
$("local-settings-form")?.elements.namedItem("server_enable_web_ui")?.addEventListener("change", syncLocalServerFieldStates);
$("local-settings-form")?.elements.namedItem("server_enable_webdav")?.addEventListener("change", syncLocalServerFieldStates);
$("local-settings-form")?.elements.namedItem("server_listen")?.addEventListener("input", syncLocalServerFieldStates);
$("local-copy-webdav")?.addEventListener("click", () => {
  const davUrl = $("local-settings-webdav-url")?.textContent;
  if (davUrl) void copyLinkText(davUrl, (msg) => notice(msg), "已复制 WebDAV 地址");
});
$("local-test-cloud")?.addEventListener("click", async () => {
  const form = $("local-settings-form");
  const btn = $("local-test-cloud");
  const resultEl = $("local-test-cloud-result");
  const baseURL = form.elements.namedItem("cloud_base_url").value.trim().replace(/\/+$/, "");
  const adminToken = form.elements.namedItem("cloud_admin_token").value.trim();
  btn.disabled = true;
  setLocalInlineStatus(resultEl, translate("正在测试连接…"), "info");
  try {
    const res = await api("/api/local/test-cloud", {
      method: "POST",
      json: { base_url: baseURL, admin_token: adminToken }
    });
    setLocalInlineStatus(
      resultEl,
      translate("连接成功：{title}（云端单文件上限 {limit} MiB）", { title: res.title || "云盘", limit: res.maxUploadMiB || 20 }),
      "success"
    );
  } catch (error) {
    setLocalInlineStatus(resultEl, error.message, "error");
  } finally {
    btn.disabled = false;
  }
});
$("local-bind-channel")?.addEventListener("click", async () => {
  const btn = $("local-bind-channel");
  const resultEl = $("local-bind-channel-result");
  btn.disabled = true;
  setLocalInlineStatus(resultEl, translate("正在保存并连接 Telegram，若几秒内未自动完成，请在存储频道发送任意一条消息…"), "info");
  try {
    const saved = await saveLocalSettings({ showNotice: false });
    if (!saved) {
      setLocalInlineStatus(resultEl);
      return;
    }
    const chatID = $("local-settings-form").elements.namedItem("tg_storage_chat_id").value.trim();
    const res = await api("/api/local/bind-channel", {
      method: "POST",
      json: { storage_chat_id: chatID },
      signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(70000) : undefined
    });
    setLocalInlineStatus(
      resultEl,
      translate("频道绑定成功：{title}", { title: res.title || res.chat_id }),
      "success"
    );
    await loadLocalConfig();
    applyConfig(await api("/api/config"));
  } catch (error) {
    setLocalInlineStatus(resultEl, error.message, "error");
  } finally {
    btn.disabled = false;
  }
});
$("local-clear-cache")?.addEventListener("click", async () => {
  const btn = $("local-clear-cache");
  btn.disabled = true;
  try {
    await api("/api/local/clear-cache", { method: "POST" });
    clearCoverCache();
    const cacheUsageEl = $("local-cache-usage");
    if (cacheUsageEl) cacheUsageEl.textContent = translate("暂无本地缓存");
    notice(translate("已清理本地缩略图与媒体预览缓存。"));
  } catch (error) {
    setAlertBox($("local-settings-error"), error.message, { error: true });
  } finally {
    btn.disabled = false;
  }
});
$("local-full-resync")?.addEventListener("click", async () => {
  const btn = $("local-full-resync");
  btn.disabled = true;
  try {
    const res = await api("/api/local/sync?full=1", {
      method: "POST",
      signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(60000) : undefined
    });
    await loadFolderTree();
    await refresh();
    notice(translate("全量重建镜像完成，共同步 {count} 条记录。", { count: res.applied_rows ?? 0 }));
  } catch (error) {
    setAlertBox($("local-settings-error"), error.message, { error: true });
  } finally {
    btn.disabled = false;
  }
});
$("local-settings-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  await saveLocalSettings({ showNotice: true });
});
$("open-help").addEventListener("click", () => $("help-dialog").showModal());
$("help-dialog").addEventListener("click", (event) => {
  if (event.target === $("help-dialog")) $("help-dialog").close();
});
$("settings-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  const errorEl = $("settings-form-error");
  clearFormValidation(form, errorEl);
  const titleInput = form.elements.namedItem("title");
  const maxInput = form.elements.namedItem("maxUploadMiB");
  const title = titleInput.value.trim();
  const maxUploadMiB = Number(maxInput.value);
  if (!title || !Number.isInteger(maxUploadMiB) || maxUploadMiB < 1 || maxUploadMiB > 20) {
    if (!title) setFieldInvalid(titleInput, true);
    if (!Number.isInteger(maxUploadMiB) || maxUploadMiB < 1 || maxUploadMiB > 20) setFieldInvalid(maxInput, true);
    setAlertBox(errorEl, translate("请填写站点名称，上传限制须为 1–20 MiB"), { error: true });
    (!title ? titleInput : maxInput).focus();
    return;
  }
  const submitBtn = form.querySelector("button.primary");
  if (submitBtn) submitBtn.disabled = true;
  try {
    const payload = {
      title,
      description: form.elements.namedItem("description").value.trim(),
      maxUploadMiB
    };
    applyConfig(await api("/api/config", { method: "PUT", json: payload }));
    $("settings-dialog").close();
    notice(translate("设置已保存。其他地区可能稍后更新。"));
  } catch (error) {
    setAlertBox(errorEl, error.message, { error: true });
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});
for (const close of document.querySelectorAll("[data-close]")) {
  close.addEventListener("click", () => close.closest("dialog").close());
}
async function goRoot() {
  folders = [];
  resetFilters();
  setAdminSidebarOpen(false);
  syncWorkspaceLocation("");
  await showWorkspaceView({ forceRefresh: true });
}

$("local-sync")?.addEventListener("click", () => void refreshFilesWithFeedback());
document.querySelector(".brand-link")?.addEventListener("click", (event) => {
  if (!isLocalClient) return;
  event.preventDefault();
  void goRoot();
});
document.addEventListener("contextmenu", (event) => {
  if (!isLocalClient || event.defaultPrevented) return;
  event.preventDefault();
});

async function bootstrap() {
  try {
    const cfg = await api("/api/config");
    applyConfig(cfg);
  } catch {}
  if (isLocalClient) {
    token = "local";
    if (config.configured?.cloud === false) {
      syncWorkspaceLocation("#settings", { replace: true });
      $("session-loading").hidden = true;
      $("login").hidden = true;
      setSettingsMode(true);
      syncWorkspaceNav("settings");
      connectDesktopEvents();
      void refreshLocalSettingsPage();
      return;
    }
    await action(() => loggedIn(true))();
    connectDesktopEvents();
    return;
  }
  if (token) void action(() => loggedIn(true))();
  else $("login").hidden = false;
}
void bootstrap();
