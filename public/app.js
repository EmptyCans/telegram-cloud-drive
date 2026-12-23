import { createMediaPreview } from "./media-preview.js";
import "./notifications.js";
import { previewType } from "./media-types.js";
import { clearCoverCache, observeCovers } from "./media-covers.js";
import { fileIcon } from "./file-icons.js";
import { language, localizeDrive, localizeValue, translate } from "./drive-i18n.js";
import { formatEntryDate, entryExtension, formatEntryKind, formatEntrySize, populateDisplayName, bindNameTooltip, bindListActionsSync, createScrollLineBox } from "./entry-format.js";
import { bindViewSwitch } from "./view-switch.js";
import { createUploadFeedback, droppedItems, pastedFiles, selectedDirectoryItems, uploadDirectories, uploadFile } from "./uploads.js";
import { bindImageApiBar, bindWebpToggle, compressImageForUpload, copyLinkText, directImageAddress, formatImageLinks, isHostableImageFile } from "./image-bed.js";

const $ = (id) => document.getElementById(id);
const uploadForm = $("upload-form");
const uploadNote = $("upload-note");
const sendNote = $("send-note");
const searchForm = $("search");
localizeDrive();
(function ensureViewsHeaderAndSort() {
  const heading = $("entries-heading");
  if (heading && heading.children.length < 6) {
    const col = document.createElement("span");
    col.className = "list-column";
    localizeValue(col, () => translate("访问数"));
    heading.insertBefore(col, heading.lastElementChild);
  }
  const sortSelect = searchForm?.elements?.namedItem("sort");
  if (sortSelect) {
    for (const [value, label] of [["views-desc", "访问数 · 从多到少"], ["views-asc", "访问数 · 从少到多"]]) {
      if (![...sortSelect.options].some((opt) => opt.value === value)) {
        const option = new Option("", value);
        localizeValue(option, () => translate(label));
        sortSelect.add(option);
      }
    }
  }
})();
const MiB = 1024 * 1024;
const pageSize = 50;
let token = sessionStorage.getItem("cloud-drive-token") ?? "";
let config = { title: "云盘", description: "", maxUploadMiB: 20 };
let folders = [];
let folderIndex = new Map();
const expandedFolders = new Set();
let visibleEntries = [];
let batchBusy = false;
let page = 0;
let query = "";
let tag = "";
let fileType = "";
let searchTimer;
let listing = 0;
let uploading = false;

let stopCovers;
let draggedItem;
let uploadTarget;
let shareItem;
let linksPage = 0;
let linksListing = 0;
let tokensListing = 0;
let tokenRecords = [];
let editingTokenId = null;
let refererFolder = null;
let filesLoaded = false;
let activeActionMenu = null;

function restoreActionMenu(entry) {
  if (!entry) return;
  const { details, menu } = entry;
  menu.classList.remove("action-panel-floating");
  menu.style.left = "";
  menu.style.top = "";
  if (details.isConnected && menu.parentElement !== details) details.append(menu);
  else if (!details.isConnected) menu.remove();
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
  if (menu.parentElement !== document.body) document.body.append(menu);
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
const shouldCompressWebp = bindWebpToggle($("admin-webp"));
const updateAdminApiBar = bindImageApiBar($("admin-api-bar"), (msg) => notice(msg));
const hideAdminTooltip = bindNameTooltip($("entries"));
const syncAdminListColumns = bindListActionsSync(
  $("drop-zone"),
  $("entries-heading"),
  $("entries"),
  () => !$("entries").classList.contains("entries-grid"),
  ":scope > li > .actions"
);
const entryDragType = "application/x-cloud-drive-entry";
bindViewSwitch($("entry-view-switch"), "cloud-drive-entry-view", "list", (view) => {
  const grid = view === "grid";
  closeActiveActionMenu();
  $("entries").classList.toggle("entries-grid", grid);
  $("entries-heading").hidden = grid;
  hideAdminTooltip();
  syncAdminListColumns();
});

function notice(message = "", error = false, item = null) {
  if ($("manager").hidden) {
    $("notice").textContent = message;
    $("notice").classList.toggle("error", error);
    return null;
  }
  const list = $("notices");
  const entry = item ?? document.createElement("li");
  entry.className = error ? "notice error" : "notice";
  entry.textContent = message;
  if (!item) {
    list.prepend(entry);
    if (list.childElementCount > 30) list.lastElementChild.remove();
    list.scrollTop = 0;
  }
  return entry;
}

async function api(path, options = {}, responseType = "json") {
  const headers = new Headers(options.headers);
  if (token) headers.set("Authorization", "Bearer " + token);
  if (options.json !== undefined) {
    headers.set("Content-Type", "application/json");
    options.body = JSON.stringify(options.json);
  }
  const response = await fetch(path, { ...options, headers });
  if (!response.ok) {
    const { error, code } = await response.json().catch(() => ({}));
    if (response.status === 401) loggedOut();
    throw Object.assign(new Error(language === "zh" && error ? error : translate("请求失败，请稍后重试。")), { code });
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

function applyConfig(value) {
  config = value;
  const title = () => value.title === "云盘" ? translate("云盘") : value.title;
  localizeValue($("title"), title);
  $("description").textContent = value.description;
  $("description").hidden = !value.description;
  localizeValue(document.querySelector("title"), title);
}

function loggedOut() {
  listing += 1;
  token = "";
  filesLoaded = false;
  sessionStorage.removeItem("cloud-drive-token");
  clearCoverCache();
  folders = [];
  folderIndex.clear();
  expandedFolders.clear();
  setBranchExpanded($("root-toggle"), $("folder-tree"), "", true);
  resetFilters();
  stopCovers?.disconnect();
  stopCovers = undefined;
  closeActiveActionMenu();
  hideAdminTooltip();
  $("admin-image-bar").hidden = true;
  $("toggle-image-host").hidden = true;
  $("entries").replaceChildren();
  $("folder-tree").replaceChildren();
  $("notices").replaceChildren();
  $("links-list").replaceChildren();
  $("tokens-list").replaceChildren();
  $("token-secret-banner").hidden = true;
  $("token-secret-value").value = "";
  $("admin-image-subpath").value = "";
  $("admin-image-tags").value = "";
  linksListing += 1;
  tokensListing += 1;
  tokenRecords = [];
  editingTokenId = null;
  refererFolder = null;
  $("share-dialog").close();
  $("settings-dialog").close();
  $("token-dialog").close();
  $("referer-dialog").close();
  $("preview-dialog").close();
  $("manager").hidden = $("account-actions").hidden = true;
  $("login").hidden = false;
}

async function loggedIn(optimistic = false) {
  const view = location.hash === "#links" ? "links" : location.hash === "#tokens" ? "tokens" : "files";
  function revealManager() {
    $("token").value = "";
    $("login").hidden = true;
    $("notice").textContent = "";
    $("file-view").hidden = view !== "files";
    $("links-view").hidden = view !== "links";
    $("tokens-view").hidden = view !== "tokens";
    $("manager").hidden = $("account-actions").hidden = false;
  }
  if (optimistic) revealManager();
  if (view === "links") {
    linksPage = 0;
    await Promise.all([loadFolderTree(), refreshLinks()]);
  } else if (view === "tokens") {
    await Promise.all([loadFolderTree(), refreshTokens()]);
  } else {
    await refresh(null, loadFolderTree());
  }
  sessionStorage.setItem("cloud-drive-token", token);
  if (!optimistic) revealManager();
}

function resetFilters() {
  clearTimeout(searchTimer);
  query = tag = fileType = "";
  page = 0;
  const sort = searchForm.elements.sort.value;
  searchForm.reset();
  searchForm.elements.sort.value = sort;
}

async function goRoot() {
  if (location.hash === "#links" || location.hash === "#tokens") location.hash = "";
  folders = [];
  resetFilters();
  await refresh();
}

function currentFolder() {
  return folders.at(-1)?.id ?? "";
}

function folderPath(id) {
  const path = [];
  for (let folder = folderIndex.get(id); folder; folder = folderIndex.get(folder.parent_id)) {
    path.push(folder);
  }
  return path.reverse();
}

function isImageHostFolder(id) {
  if (!id) return false;
  return folderPath(id).some((folder) => Boolean(folder.image_host));
}

function isFolderPublic(id) {
  if (!id) return false;
  return folderPath(id).some((folder) => Boolean(folder.share_code && !shareExpired(folder)));
}

function folderImageApiInfo(folder) {
  if (!folder) return null;
  return { apiUrl: `${location.origin}/api/image/${folder.id}`, isPublic: false, folderName: folder.name };
}

function patternMatchesHost(pattern, hostname) {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1);
    return hostname.endsWith(suffix) && hostname.length > suffix.length;
  }
  return hostname === pattern;
}

function patternCovers(parentPattern, childPattern) {
  if (parentPattern === childPattern) return true;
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

function editRefererAllowlist(folder) {
  const target = folderIndex.get(folder.id) ?? folder;
  refererFolder = target;
  const inherited = effectiveFolderAllowlist(target.id, false);
  localizeValue($("referer-dialog-title"), () => translate("防盗链白名单") + " · " + target.name);
  localizeValue($("referer-inherited-info"), () => translate("上级生效白名单：{list}", { list: formatAllowlistText(inherited) }));
  const inheritCheckbox = $("referer-inherit");
  const input = $("referer-allowlist-input");
  inheritCheckbox.checked = target.referer_allowlist === null || target.referer_allowlist === undefined;
  input.value = Array.isArray(target.referer_allowlist) ? target.referer_allowlist.join("\n") : "";
  input.disabled = inheritCheckbox.checked;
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

function updateImageHostToolbar() {
  const activeId = currentFolder();
  const toggle = $("toggle-image-host");
  const bar = $("admin-image-bar");
  if (!activeId || query || tag) {
    toggle.hidden = true;
    bar.hidden = true;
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
  bar.hidden = !enabled;
  if (!enabled) adminImageResults.clear();
  if (enabled && folder) {
    const apiInfo = folderImageApiInfo(folder);
    updateAdminApiBar(apiInfo);
    const effective = effectiveFolderAllowlist(folder.id, true);
    localizeValue($("admin-image-title"), () => translate(direct ? "图床目录" : "随上级图床目录"));
    localizeValue($("admin-image-hint"), () => effective === null
      ? translate("仅管理员与授权凭证可上传；支持自动建子目录、打标签与白名单防盗链")
      : translate("白名单：{list}", { list: formatAllowlistText(effective) }));
  }
}

async function openFolder(folder) {
  if (location.hash === "#links" || location.hash === "#tokens") location.hash = "";
  const path = folderPath(folder.id);
  folders = path.length ? path : [folder];
  setBranchExpanded($("root-toggle"), $("folder-tree"), "", true);
  resetFilters();
  await refresh();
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
  folderIndex = new Map(items.map((folder) => [folder.id, folder]));
  folders = folderPath(currentFolder());
  const children = new Map();
  for (const folder of items) {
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
      const badge = sharingBadge(folder);
      localizeValue(badge, () => badge.textContent, "title");
      open.append(icon, name);
      if (folder.image_host) {
        const imgBadge = document.createElement("small");
        imgBadge.className = "sharing-badge is-image-host";
        localizeValue(imgBadge, () => translate("图床"), "title");
        open.append(imgBadge);
      }
      open.append(badge);
      moveTarget(row, folder.id, folder.name);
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
}

function selectTreeFolder() {
  const active = currentFolder();
  if (active) $("go-root").removeAttribute("aria-current");
  else $("go-root").setAttribute("aria-current", "location");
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

function moveTarget(element, parent, label) {
  const canDrop = (event) => draggedItem && event.dataTransfer.types.includes(entryDragType) &&
    draggedItem.id !== parent && draggedItem.parent_id !== parent;
  element.addEventListener("dragover", (event) => {
    if (!canDrop(event)) return;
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
    if (item.kind === "folder") await loadFolderTree();
    notice(translate("已将「{name}」移到「{folder}」", { name: item.name, folder: label }));
    await refresh();
  }));
}

async function update(item, data) {
  const result = await api(itemPath(item), { method: "PATCH", json: data });
  if (item.kind === "folder" && (data.name !== undefined || data.share !== undefined || data.image_host !== undefined || data.referer_allowlist !== undefined)) {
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
  const editor = document.createElement("div");
  editor.className = "rename-editor";
  const input = document.createElement("input");
  input.type = "text";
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

  function close(restoreFocus = false) {
    input.removeEventListener("blur", save);
    editor.remove();
    title.hidden = false;
    row.draggable = true;
    if (restoreFocus) title.focus();
  }

  const save = action(async () => {
    if (input.readOnly || !editor.isConnected) return;
    const base = input.value.trim();
    if (!base || base + suffix === item.name) {
      close(document.activeElement === input);
      return;
    }
    input.readOnly = true;
    try {
      await update(item, { name: base + suffix });
      close();
    } finally {
      input.readOnly = false;
    }
  });
  input.addEventListener("blur", save);
  input.addEventListener("keydown", (event) => {
    if (event.isComposing || input.readOnly) return;
    if (event.key === "Enter") {
      event.preventDefault();
      void save();
    } else if (event.key === "Escape") {
      event.preventDefault();
      close(true);
    }
  });
  title.hidden = true;
  title.after(editor);
  row.draggable = false;
  input.focus();
  input.select();
}

async function download(item) {
  const blob = await api(itemPath(item) + "/download", {}, "blob");
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = item.name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function previewAddress(item) {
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

function openPreviewTab(item) {
  const address = previewAddress(item);
  const tab = window.open("about:blank", "_blank");
  if (!tab) throw new Error(translate("浏览器拦截了新标签页，请允许弹出窗口后重试。"));
  tab.opener = null;
  if (new URL(address).pathname === "/html-preview") tab.sessionStorage.setItem("cloud-drive-token", token);
  tab.location.replace(address);
}

const preview = createMediaPreview($("preview-dialog"), {
  load: (item, type, signal) => api(itemPath(item) + (type.startsWith("image/") ? "/preview" : "/download"), { signal }, "blob"),
  download,
  address: previewAddress,
  openTab: openPreviewTab,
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
  const badge = document.createElement("small");
  badge.className = "sharing-badge";
  if (directlyShared || inherited) {
    badge.classList.add("is-shared");
    if (inherited) badge.classList.add("is-inherited");
    localizeValue(badge, () => inherited ? translate("随目录公开") : item.kind === "file" ? translate("已分享") : translate("公开"));
  } else if (hasLink) {
    badge.classList.add("is-expired");
    localizeValue(badge, () => translate("已过期"));
  } else {
    localizeValue(badge, () => translate("未分享"));
  }
  return badge;
}

function shareStatus(item) {
  if (!item.share_expires_at) return translate("永久有效");
  return translate(shareExpired(item) ? "已过期" : "到期时间") + " · " + formatEntryDate(item.share_expires_at);
}

function shareAddress(item) {
  return location.origin + "/s/" + item.share_code;
}

async function copyShare(item) {
  if (shareExpired(item)) return editShare(item);
  const link = shareAddress(item);
  try {
    await navigator.clipboard.writeText(link);
    notice(translate("已复制公开链接"));
  } catch {
    prompt(translate("复制公开链接"), link);
  }
}

function editShare(item) {
  shareItem = item;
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
  if (!confirm(translate("撤销「{name}」的公开链接？", { name: item.name }))) return;
  await update(item, { share: false });
  if (location.hash === "#links") await refreshLinks();
  notice(translate("已撤销「{name}」的链接", { name: item.name }));
}

async function jumpToShareItem(item) {
  if (item.kind === "folder") return openFolder(item);
  folders = folderPath(item.parent_id);
  resetFilters();
  location.hash = "";
  await showWorkspaceView();
  await refresh(item.id);
}

async function refreshLinks() {
  const sequence = ++linksListing;
  const { links, hasMore } = await api("/api/links?offset=" + linksPage * pageSize);
  if (sequence !== linksListing) return;
  if (!links.length && linksPage > 0) {
    linksPage -= 1;
    return refreshLinks();
  }
  $("links-list").replaceChildren(...links.map((item) => {
    const row = document.createElement("li");
    const text = document.createElement("div");
    const fullPath = "/" + [...folderPath(item.parent_id).map(({ name }) => name), item.name].join("/");
    const name = button(fullPath, () => jumpToShareItem(item));
    name.className = "link-file-path";
    localizeValue(name, () => translate("定位到 {path}", { path: fullPath }), "title");
    const status = document.createElement("small");
    localizeValue(status, () => translate(
      item.kind === "folder" ? (item.image_host ? "公开图床" : "公开文件夹") : "文件分享"
    ) + " · " + shareStatus(item));
    text.append(name, status);
    const actions = document.createElement("div");
    actions.className = "row links-actions";
    if (!shareExpired(item)) {
      const open = document.createElement("a");
      open.href = shareAddress(item);
      open.target = "_blank";
      open.rel = "noopener noreferrer";
      localizeValue(open, () => translate("打开分享"));
      actions.append(open, localizedButton("复制链接", () => copyShare(item)));
      if (item.kind === "folder" && item.image_host) {
        actions.append(localizedButton("复制 API", () =>
          copyLinkText(`${location.origin}/api/image/${item.id}`, (msg) => notice(msg), "已复制图床 API 地址")
        ));
      }
    }
    actions.append(localizedButton("修改有效期", () => editShare(item)), localizedButton("撤销", () => revokeShare(item)));
    row.append(text, actions);
    return row;
  }));
  $("links-empty").hidden = links.length > 0;
  $("links-pagination").hidden = !linksPage && !hasMore;
  $("links-previous").disabled = linksPage === 0;
  $("links-next").disabled = !hasMore;
  localizeValue($("links-page"), () => translate("第 {page} 页", { page: linksPage + 1 }));
}

function showTokenSecret(secret, headingKey) {
  localizeValue($("token-secret-title"), () => translate(headingKey));
  $("token-secret-value").value = secret;
  $("token-secret-banner").hidden = false;
}

function populateTokenFolderOptions(scope, selectedId = "") {
  const select = $("token-form").elements.namedItem("default_folder_id");
  const candidates = [...folderIndex.values()].filter((folder) =>
    scope === "image" ? (folder.image_host || isImageHostFolder(folder.id)) : true
  );
  select.replaceChildren(
    new Option(translate("不绑定默认目录（调用时按路径或目录 ID 指定）"), ""),
    ...candidates.map((folder) => new Option("/" + folderPath(folder.id).map((item) => item.name).join("/"), folder.id))
  );
  select.value = selectedId || "";
}

function openTokenDialog(record = null) {
  editingTokenId = record?.id ?? null;
  const form = $("token-form");
  localizeValue($("token-dialog-title"), () => translate(record ? "编辑 API 凭证" : "新建 API 凭证"));
  form.elements.namedItem("name").value = record?.name ?? "";
  const scope = record?.scope ?? "image";
  form.elements.namedItem("scope").value = scope;
  form.elements.namedItem("webdav_access").value = record?.webdav_access ?? "none";
  populateTokenFolderOptions(scope, record?.default_folder_id ?? "");
  form.elements.namedItem("daily_max_count").value = record?.daily_max_count ?? "";
  form.elements.namedItem("daily_max_mib").value = record?.daily_max_bytes
    ? Math.max(1, Math.round(record.daily_max_bytes / MiB))
    : "";
  $("token-dialog").showModal();
}

async function refreshTokens() {
  const sequence = ++tokensListing;
  localizeValue($("webdav-endpoint-info"), () => translate("WebDAV 挂载地址：{url}（用户名任意如 drive，密码填凭证密钥或管理员密钥；绑定默认目录时仅可访问该目录）", {
    url: `${location.origin}/dav`
  }));
  const { tokens, today_utc: todayUtc } = await api("/api/tokens");
  if (sequence !== tokensListing) return;
  tokenRecords = tokens;
  $("tokens-list").replaceChildren(...tokens.map((item) => {
    const row = document.createElement("li");
    const info = document.createElement("div");
    const head = document.createElement("div");
    head.className = "row";
    const title = document.createElement("strong");
    title.textContent = item.name;
    const prefix = document.createElement("code");
    prefix.className = "token-prefix-code";
    prefix.textContent = item.token_prefix + "…";
    const statusBadge = document.createElement("small");
    statusBadge.className = "sharing-badge " + (item.status === "active" ? "is-shared" : "is-expired");
    localizeValue(statusBadge, () => translate(item.status === "active" ? "启用中" : "已作废"));
    const scopeBadge = document.createElement("small");
    scopeBadge.className = "sharing-badge is-image-host";
    localizeValue(scopeBadge, () => translate(
      item.scope === "all" ? "全网盘" : item.scope === "none" ? "关闭上传 API" : "仅图床"
    ));
    head.append(title, prefix, statusBadge, scopeBadge);
    if (item.webdav_access && item.webdav_access !== "none") {
      const davBadge = document.createElement("small");
      davBadge.className = "sharing-badge is-inherited";
      localizeValue(davBadge, () => translate(item.webdav_access === "readwrite" ? "WebDAV 读写" : "WebDAV 只读"));
      head.append(davBadge);
    }

    const folderText = item.default_folder_id
      ? (item.default_folder_valid
        ? "/" + folderPath(item.default_folder_id).map((f) => f.name).join("/")
        : `${item.default_folder_name || item.default_folder_id}（已失效）`)
      : translate("不限目录");
    const dailyCountText = item.daily_max_count !== null
      ? `${item.daily_upload_count}/${item.daily_max_count}`
      : `${item.daily_upload_count}/不限`;
    const dailyBytesText = item.daily_max_bytes !== null
      ? `${formatEntrySize(item.daily_bytes)}/${formatEntrySize(item.daily_max_bytes)}`
      : `${formatEntrySize(item.daily_bytes)}/不限`;
    const lastUsedText = item.last_used_at ? formatEntryDate(item.last_used_at) : translate("尚未使用");

    const meta = document.createElement("div");
    meta.className = "token-meta";
    const dirSpan = document.createElement("span");
    dirSpan.textContent = translate("默认目录：{dir}", { dir: folderText });
    const dailySpan = document.createElement("span");
    dailySpan.textContent = translate("今日({date})：{count} 次 · {bytes}", { date: todayUtc, count: dailyCountText, bytes: dailyBytesText });
    const totalSpan = document.createElement("span");
    totalSpan.textContent = translate("累计：{count} 次 · {bytes} · 最近：{last}", {
      count: item.upload_count,
      bytes: formatEntrySize(item.total_bytes),
      last: lastUsedText
    });
    meta.append(dirSpan, dailySpan, totalSpan);
    info.append(head, meta);

    const actions = document.createElement("div");
    actions.className = "row links-actions";
    actions.append(
      localizedButton("编辑", () => openTokenDialog(item)),
      localizedButton("替换密钥", async () => {
        if (!confirm(translate("替换「{name}」的密钥？旧密钥将立即失效。", { name: item.name }))) return;
        const { token: newSecret } = await api(`/api/tokens/${item.id}/rotate`, { method: "POST" });
        showTokenSecret(newSecret, "已替换凭证密钥（仅展示一次，旧密钥已失效）");
        await refreshTokens();
      }),
      localizedButton(item.status === "active" ? "作废" : "启用", async () => {
        const nextStatus = item.status === "active" ? "revoked" : "active";
        await api(`/api/tokens/${item.id}`, { method: "PATCH", json: { status: nextStatus } });
        await refreshTokens();
        notice(translate(nextStatus === "revoked" ? "已作废凭证「{name}」" : "已启用凭证「{name}」", { name: item.name }));
      }),
      localizedButton("删除", async () => {
        if (!confirm(translate("永久删除凭证「{name}」及其统计记录？", { name: item.name }))) return;
        await api(`/api/tokens/${item.id}`, { method: "DELETE" });
        await refreshTokens();
      })
    );
    actions.lastElementChild.className = "danger";
    row.append(info, actions);
    return row;
  }));
  $("tokens-empty").hidden = tokens.length > 0;
}

async function showWorkspaceView() {
  if ($("manager").hidden) return;
  const view = location.hash === "#links" ? "links" : location.hash === "#tokens" ? "tokens" : "files";
  $("file-view").hidden = view !== "files";
  $("links-view").hidden = view !== "links";
  $("tokens-view").hidden = view !== "tokens";
  if (view === "links") {
    linksPage = 0;
    await Promise.all([loadFolderTree(), refreshLinks()]);
  } else if (view === "tokens") {
    await Promise.all([loadFolderTree(), refreshTokens()]);
  } else if (!filesLoaded) {
    await refresh();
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
    const same = confirm(translate("部分旧文件未记录原始存储位置。只有这些文件确实存放在当前配置的位置时，才点击确定同步删除。"));
    if (!same && !confirm(translate("从云盘移除这些旧文件，保留它们的原始消息？"))) return false;
    result = await api(path + "?legacy=" + (same ? "current" : "skip"), options);
  }
  const { removed, originalConfirmed, originalUnconfirmed } = result;
  let message = translate("已从云盘移除 {count} 项", { count: removed });
  if (originalConfirmed) message += translate("，已确认清除 {count} 条原始消息", { count: originalConfirmed });
  if (originalUnconfirmed) message += translate("，{count} 条原始消息未确认删除，请到原位置检查", { count: originalUnconfirmed });
  notice(message, originalUnconfirmed > 0);
  if (refreshAfter) {
    if (item.kind === "folder") await loadFolderTree();
    await refresh();
  }
  return true;
}

function batchChecks() {
  return [...$("entries").querySelectorAll(".batch-check")];
}

function updateBatchControls() {
  const checks = batchChecks();
  const count = checks.filter(check => check.checked).length;
  localizeValue($("batch-count"), () => translate("已选 {count} 项", { count }));
  $("batch-all").checked = count > 0 && count === checks.length;
  $("batch-all").indeterminate = count > 0 && count < checks.length;
  $("batch-all").disabled = batchBusy || !checks.length;
  $("batch-toggle").disabled = batchBusy;
  $("batch-delete").disabled = $("batch-move").disabled = batchBusy || !count;
  for (const check of checks) check.disabled = batchBusy;
}

function batchItems() {
  const ids = new Set(batchChecks().filter(check => check.checked).map(check => check.value));
  return visibleEntries.filter(item => ids.has(item.id) &&
    !folderPath(item.parent_id).some(folder => ids.has(folder.id)));
}

async function runBatch(items, label, operation) {
  if (batchBusy || !items.length) return;
  const session = token;
  batchBusy = true;
  updateBatchControls();
  let completed = 0;
  const failures = [];
  try {
    for (const item of items) {
      if (!token || token !== session) break;
      try {
        if (await operation(item) !== false) completed += 1;
        else failures.push(item.name + " · " + translate("已跳过"));
      } catch (error) {
        failures.push(item.name + " · " + error.message);
      }
    }
    if (!token || token !== session) return;
    notice([translate(label, { done: completed, total: items.length }), ...failures].join("\n"), failures.length > 0);
    if (completed && items.some(item => item.kind === "folder")) await loadFolderTree();
    await refresh();
  } finally {
    batchBusy = false;
    updateBatchControls();
  }
}

function renderItem(item, entries) {
  const folder = item.kind === "folder";
  const type = previewType(item);
  const openPreview = () => preview(item, entries);
  const li = document.createElement("li");
  const check = document.createElement("input");
  check.type = "checkbox";
  check.className = "batch-check";
  check.value = item.id;
  localizeValue(check, () => translate("选择 {name}", { name: item.name }), "@aria-label");
  check.addEventListener("change", updateBatchControls);
  li.append(check);
  li.addEventListener("click", event => {
    if ($("batch-toolbar").hidden || event.target === check || event.target.closest(".actions, .rename-editor, .scroll-line-arrow")) return;
    event.stopImmediatePropagation();
    event.preventDefault();
    if (!batchBusy) check.click();
  }, { capture: true });
  li.dataset.entryId = item.id;
  li.draggable = true;
  li.addEventListener("dragstart", (event) => {
    if (!$("batch-toolbar").hidden) {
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
  if (!folder && (type?.startsWith("image/") || type?.startsWith("video/"))) {
    tile.dataset.coverType = type;
    tile.dataset.coverSource = itemPath(item) + (type.startsWith("image/") ? "/preview" : "/download");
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
  const open = button("", folder ? () => openFolder(item) : openPreview);
  open.className = "entry-title";
  open.setAttribute("aria-label", item.name);
  open.dataset.tooltip = item.name;
  populateDisplayName(open, item.name, folder);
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
  statusRow.append(sharingBadge(item));
  const imgBadge = imageHostBadge(item);
  if (imgBadge) statusRow.append(imgBadge);
  const tagsRow = document.createElement("div");
  tagsRow.className = "entry-info-line entry-tags-row scroll-fade-line";
  badges.append(createScrollLineBox(statusRow, "entry-status-box"), createScrollLineBox(tagsRow, "entry-tags-box"));
  meta.append(createScrollLineBox(badges, "entry-badges-box"));
  const kind = document.createElement("span");
  kind.className = "entry-kind";
  localizeValue(kind, () => translate(formatEntryKind(item)));
  meta.append(kind);
  const statsRow = document.createElement("div");
  statsRow.className = "entry-info-line entry-stats-row scroll-fade-line";
  if (!folder) {
    const size = document.createElement("small");
    size.className = "entry-size";
    size.textContent = formatEntrySize(item.size);
    statsRow.append(size);
  }
  const dateRow = document.createElement("div");
  dateRow.className = "entry-info-line entry-date-row scroll-fade-line";
  if (item.created_at) {
    const date = document.createElement("time");
    date.dateTime = item.created_at;
    localizeValue(date, () => formatEntryDate(item.created_at));
    dateRow.append(date);
  }
  const directUrl = !folder && isImageHostFolder(item.parent_id) ? directImageAddress(item) : null;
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
  for (const label of item.tags) {
    const chip = document.createElement("small");
    chip.textContent = label;
    chip.className = "tag";
    tagsRow.append(chip);
  }
  meta.append(createScrollLineBox(statsRow, "entry-stats-box"), createScrollLineBox(dateRow, "entry-date-box"));
  name.append(meta);
  const actions = document.createElement("div");
  actions.className = "row actions";
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = "•••";
  localizeValue(summary, () => translate("更多操作"), "@aria-label");
  const menu = document.createElement("div");
  menu.className = "action-panel";
  details.append(summary, menu);
  if (!folder) {
    const extension = entryExtension(item.name);
    if (extension) {
      const badge = document.createElement("span");
      badge.className = "entry-extension";
      badge.textContent = badge.title = extension.toUpperCase();
      actions.append(badge);
    }
    if (directUrl) {
      actions.append(localizedButton("复制直链", () => copyLinkText(directUrl, (msg) => notice(msg))));
    }
    actions.append(localizedButton("下载", () => download(item)));
    menu.append(localizedButton("预览", openPreview));
    if (directUrl) {
      const links = formatImageLinks(directUrl, item.name);
      menu.append(
        localizedButton("复制 Markdown", () => copyLinkText(links.markdown, (msg) => notice(msg), "已复制 Markdown 外链")),
        localizedButton("复制 HTML", () => copyLinkText(links.html, (msg) => notice(msg), "已复制 HTML 外链")),
        localizedButton("复制 BBCode", () => copyLinkText(links.bbcode, (msg) => notice(msg), "已复制 BBCode 外链")),
        localizedButton(item.image_blocked ? "恢复外链" : "阻断外链", async () => {
          const next = !item.image_blocked;
          await update(item, { image_blocked: next });
          notice(translate(next ? "已阻断「{name}」的外链访问" : "已恢复「{name}」的外链访问", { name: item.name }));
        }),
        localizedButton("重置短码", async () => {
          if (!confirm(translate("重置「{name}」的图床短码？旧外链将立即失效并清零访问统计。", { name: item.name }))) return;
          const res = await update(item, { reset_image_code: true });
          if (res?.url) await copyLinkText(res.url, (msg) => notice(msg), "已重置图床短码并复制新直链");
        })
      );
    }
  } else {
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
      await update(item, { image_host: next });
      notice(translate(next ? "已开启「{name}」的图床权限" : "已关闭「{name}」的图床权限", { name: item.name }));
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
    localizedButton("标签", async () => {
      const value = prompt(translate("用逗号分隔标签"), item.tags.join(", "));
      if (value !== null) await update(item, { tags: value.split(/[,，]/).map((part) => part.trim()).filter(Boolean) });
    }),
    localizedButton("删除", async () => {
      const message = folder
        ? translate("删除此目录及所有子项目，并尝试同步删除原始消息？")
        : translate("删除此文件、撤销分享链接，并尝试同步删除原始消息？");
      if (!confirm(message)) return;
      await remove(item);
    })
  );
  const zone = document.createElement("span");
  zone.className = "entry-name-zone";
  zone.setAttribute("aria-hidden", "true");
  menu.lastElementChild.className = "danger";
  const actionEntry = { details, summary, menu };
  details.addEventListener("toggle", () => {
    if (details.open) {
      if (activeActionMenu && activeActionMenu !== actionEntry) closeActiveActionMenu();
      activeActionMenu = actionEntry;
      positionFloatingActionMenu(actionEntry);
    } else {
      restoreActionMenu(actionEntry);
    }
  });
  menu.addEventListener("click", () => { closeActiveActionMenu(); });
  actions.append(details);
  li.append(zone, tile, name, actions);
  li.classList.add("entry-openable");
  li.addEventListener("click", (event) => {
    if (event.target === check || open.hidden || open.contains(event.target) || actions.contains(event.target) || event.target.closest(".rename-editor, .scroll-line-arrow")) return;
    if (!$("entries").classList.contains("entries-grid") && !event.target.closest(".entry-name-zone, .file-tile, .entry-title-wrap, .entry-badges-box, .entry-badges")) return;
    open.click();
  });
  return li;
}

async function refresh(focus = null, folderTree = null) {
  const sequence = ++listing;
  const params = new URLSearchParams({
    parent: currentFolder(), q: query, tag, type: fileType, sort: searchForm.elements.sort.value, offset: page * pageSize
  });
  if (focus) params.set("focus", focus);
  const [result] = await Promise.all([api("/api/entries?" + params), folderTree]);
  if (sequence !== listing) return;
  filesLoaded = true;
  if (focus) page = Math.floor(result.offset / pageSize);
  selectTreeFolder();
  updateImageHostToolbar();
  if (!result.entries.length && page > 0) {
    page -= 1;
    return refresh();
  }
  const crumbs = $("breadcrumbs");
  const root = localizedButton("根目录", goRoot);
  moveTarget(root, null, translate("根目录"));
  crumbs.replaceChildren(root);
  for (const [index, folder] of folders.entries()) {
    const crumb = button(folder.name, async () => {
      folders = folders.slice(0, index + 1);
      resetFilters();
      await refresh();
    });
    moveTarget(crumb, folder.id, folder.name);
    crumbs.append(" / ", crumb);
  }
  if (query || tag) {
    const label = document.createTextNode("");
    localizeValue(label, () => " / " + translate("全局搜索"), "data");
    crumbs.append(label);
  }
  crumbs.scrollLeft = crumbs.scrollWidth;
  const entries = $("entries");
  stopCovers?.disconnect();
  closeActiveActionMenu();
  hideAdminTooltip();
  visibleEntries = result.entries;
  entries.replaceChildren(...visibleEntries.map(item => renderItem(item, visibleEntries)));
  updateBatchControls();
  syncAdminListColumns();
  stopCovers = observeCovers(entries, { Authorization: "Bearer " + token });
  if (focus) {
    const row = Array.from(entries.children).find((entry) => entry.dataset.entryId === focus);
    row?.classList.add("entry-located");
    row?.scrollIntoView({ block: "nearest" });
    row?.querySelector(".entry-title").focus({ preventScroll: true });
  }
  $("empty").hidden = result.entries.length > 0;
  localizeValue($("empty-message"), () => query || tag || fileType ? translate("没有符合条件的项目。") : translate("这个文件夹还没有文件。"));
  $("pagination").hidden = !page && !result.hasMore;
  $("previous").disabled = page === 0;
  $("next").disabled = !result.hasMore;
  localizeValue($("page"), () => translate("第 {page} 页", { page: page + 1 }));
}

function upload(files) {
  if (files.length) return uploadItems(files.map(file => ({ file, path: [] })));
}

function updateSendNote() {
  sendNote.disabled = uploading || !uploadNote.value.trim();
}

function setUploadBusy(busy) {
  uploading = busy;
  $("choose-files").disabled = $("choose-directory").disabled = busy;
  $("admin-pick-images").disabled = $("admin-image-input").disabled = $("admin-webp").disabled = busy;
  $("admin-image-subpath").disabled = $("admin-image-tags").disabled = busy;
  uploadNote.readOnly = busy;
  updateSendNote();
}

async function uploadItems(items, parent = currentFolder()) {
  if (!token) return;
  if (uploading) {
    notice(translate("正在上传其他文件，请等待当前批次完成。"));
    return;
  }
  const inImageHost = isImageHostFolder(parent);
  const subpath = inImageHost && parent === currentFolder() ? $("admin-image-subpath").value.trim() : "";
  const uploadTags = inImageHost && parent === currentFolder() ? $("admin-image-tags").value.trim() : "";
  setUploadBusy(true);
  const failures = [];
  let completed = 0;
  let created = 0;
  let index = 0;
  const feedback = createUploadFeedback($("upload-progress"), translate);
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
      try {
        if (!file) {
          await ensurePath(path);
          continue;
        }
        if (inImageHost && isHostableImageFile(file) && file.size <= 80 * MiB) {
          file = await compressImageForUpload(file, shouldCompressWebp());
        }
        const position = index++;
        if (!file.size || file.size > config.maxUploadMiB * MiB) {
          throw new Error(translate("文件必须大于 0 字节且不超过 {limit} MiB", { limit: config.maxUploadMiB }));
        }
        const target = await ensurePath(path);
        const params = new URLSearchParams({ parent: target, name: file.name });
        if (!path.length && subpath) params.set("subpath", subpath);
        if (uploadTags) params.set("tags", uploadTags);
        const updateProgress = feedback.progress(file, position, total);
        const payload = await uploadFile("/api/upload?" + params, file, { Authorization: "Bearer " + token }, updateProgress, language === "zh" ? null : translate);
        if (payload?.created_folders) created += payload.created_folders;
        completed += 1;
      } catch (error) {
        if (error.status === 401) loggedOut();
        failures.push([...path, ...(file ? [file.name] : [])].join("/") + " · " + error.message);
        if (!token) throw error;
      }
    }
    const summary = [translate("已上传 {done}/{total} 个文件", { done: completed, total })];
    if (created) summary.push(translate("已创建 {count} 个文件夹", { count: created }));
    notice([...summary, ...failures].join("\n"), failures.length > 0);
    feedback.finish([...summary, ...failures.slice(0, 1)].join("\n"), failures.length > 0);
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
    feedback.close();
    setUploadBusy(false);
  }
}

uploadNote.addEventListener("input", updateSendNote);
uploadForm.addEventListener("submit", action(async event => {
  event.preventDefault();
  if (sendNote.disabled) return;
  const timestamp = new Date().toISOString().replaceAll(":", "-");
  const file = new File([uploadNote.value], timestamp + ".txt", { type: "text/plain" });
  if (await upload([file])) {
    uploadNote.value = "";
    updateSendNote();
  }
}));

$("batch-toggle").addEventListener("click", () => {
  const enabled = $("batch-toolbar").hidden;
  $("batch-toolbar").hidden = !enabled;
  $("entries").classList.toggle("batch-mode", enabled);
  $("batch-toggle").setAttribute("aria-pressed", String(enabled));
  localizeValue($("batch-toggle"), () => enabled ? translate("退出批量") : translate("批量操作"));
  for (const check of batchChecks()) check.checked = false;
  updateBatchControls();
  syncAdminListColumns();
});
$("batch-all").addEventListener("change", event => {
  for (const check of batchChecks()) check.checked = event.target.checked;
  updateBatchControls();
});
$("batch-delete").addEventListener("click", action(async () => {
  const items = batchItems();
  if (!items.length || !confirm(translate("删除选中的 {count} 项及其子项目，并尝试同步删除原始消息？", { count: items.length }))) return;
  await runBatch(items, "已删除 {done}/{total} 项", item => remove(item, false));
}));
$("batch-move").addEventListener("click", () => {
  const blocked = new Set(batchItems().filter(item => item.kind === "folder").map(item => item.id));
  const targets = [...folderIndex.values()].filter(folder => !folderPath(folder.id).some(item => blocked.has(item.id)));
  $("batch-destination").replaceChildren(new Option(translate("根目录"), ""), ...targets.map(folder =>
    new Option("/" + folderPath(folder.id).map(item => item.name).join("/"), folder.id)));
  $("batch-move-dialog").showModal();
});
$("batch-move-form").addEventListener("submit", action(async event => {
  event.preventDefault();
  const parent = $("batch-destination").value || null;
  $("batch-move-dialog").close();
  const items = batchItems().filter(item => (item.parent_id ?? null) !== parent);
  if (!items.length) return notice(translate("所选项目已在目标目录。"));
  await runBatch(items, "已移动 {done}/{total} 项", item => api(itemPath(item), { method: "PATCH", json: { parent } }));
}));

document.addEventListener("paste", action(async (event) => {
  if ($("manager").hidden || $("file-view").hidden || document.querySelector("dialog[open]")) return;
  const files = pastedFiles(event);
  if (!files.length) return;
  event.preventDefault();
  await upload(files);
}));

$("login").addEventListener("submit", action(async (event) => {
  event.preventDefault();
  const loginButton = event.submitter ?? $("login").querySelector("button");
  if (loginButton.disabled) return;
  token = $("token").value.trim();
  notice();
  loginButton.disabled = true;
  try {
    await loggedIn();
  } finally {
    loginButton.disabled = false;
  }
}));
$("logout").addEventListener("click", () => { loggedOut(); notice(); });
$("manage-links").addEventListener("click", () => { location.hash = "links"; });
$("manage-tokens").addEventListener("click", () => { location.hash = "tokens"; });
$("back-to-files").addEventListener("click", () => { location.hash = ""; });
$("back-from-tokens").addEventListener("click", () => { location.hash = ""; });
window.addEventListener("hashchange", action(showWorkspaceView));
$("create-token").addEventListener("click", () => openTokenDialog(null));
$("copy-token-secret").addEventListener("click", () => {
  const secret = $("token-secret-value").value;
  if (secret) void copyLinkText(secret, (msg) => notice(msg), "已复制凭证密钥");
});
$("close-token-secret").addEventListener("click", () => {
  $("token-secret-banner").hidden = true;
  $("token-secret-value").value = "";
});
$("token-form").elements.namedItem("scope").addEventListener("change", (event) => {
  populateTokenFolderOptions(event.target.value, $("token-form").elements.namedItem("default_folder_id").value);
});
$("token-form").addEventListener("submit", action(async (event) => {
  event.preventDefault();
  const form = event.target;
  const countRaw = form.elements.namedItem("daily_max_count").value.trim();
  const mibRaw = form.elements.namedItem("daily_max_mib").value.trim();
  const payload = {
    name: form.elements.namedItem("name").value.trim(),
    scope: form.elements.namedItem("scope").value,
    webdav_access: form.elements.namedItem("webdav_access").value,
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
  } finally {
    $("save-token").disabled = false;
  }
}));
$("admin-referer-btn").addEventListener("click", () => {
  const folder = folderIndex.get(currentFolder());
  if (folder) editRefererAllowlist(folder);
});
$("referer-inherit").addEventListener("change", (event) => {
  $("referer-allowlist-input").disabled = event.target.checked;
});
$("referer-form").addEventListener("submit", action(async (event) => {
  event.preventDefault();
  if (!refererFolder) return;
  const inherit = $("referer-inherit").checked;
  const raw = $("referer-allowlist-input").value;
  const allowlist = inherit ? null : raw.split(/[\s,，;]+/).map((s) => s.trim()).filter(Boolean);
  $("save-referer").disabled = true;
  try {
    await update(refererFolder, { referer_allowlist: allowlist });
    $("referer-dialog").close();
    notice(translate("已保存「{name}」的防盗链白名单", { name: refererFolder.name }));
  } finally {
    $("save-referer").disabled = false;
  }
}));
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
$("share-form").addEventListener("submit", action(async (event) => {
  event.preventDefault();
  const item = shareItem;
  const value = $("share-duration").value;
  const changes = { share: true };
  if (value !== "keep") changes.duration = value === "permanent" ? null : Number(value);
  if (item.kind === "folder") changes.image_host = $("share-image-host").checked;
  $("save-share").disabled = true;
  try {
    const link = await update(item, changes);
    $("share-dialog").close();
    if (location.hash === "#links") await refreshLinks();
    await copyShare({ ...item, ...link });
  } finally {
    $("save-share").disabled = false;
  }
}));
$("toggle-image-host").addEventListener("click", action(async () => {
  const folder = folderIndex.get(currentFolder());
  if (!folder) return;
  const next = !folder.image_host;
  await update(folder, { image_host: next });
  notice(translate(next ? "已开启「{name}」的图床权限" : "已关闭「{name}」的图床权限", { name: folder.name }));
}));
$("admin-pick-images").addEventListener("click", () => $("admin-image-input").click());
$("admin-image-bar").addEventListener("click", (event) => {
  if (event.target.closest("button, label, input, .image-api-bar, .admin-image-extras")) return;
  if (!$("admin-pick-images").disabled) $("admin-image-input").click();
});
$("admin-image-input").addEventListener("change", action(async (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  await upload(files);
}));
$("go-root").addEventListener("click", action(goRoot));
$("root-toggle").addEventListener("click", () => {
  const branch = $("folder-tree");
  setBranchExpanded($("root-toggle"), branch, "", branch.hidden);
});
moveTarget($("go-root").parentElement, null, translate("根目录"));
document.addEventListener("click", (event) => {
  if (activeActionMenu && !activeActionMenu.details.contains(event.target) && !activeActionMenu.menu.contains(event.target)) {
    closeActiveActionMenu();
  }
  for (const menu of document.querySelectorAll(".actions details[open]")) {
    if (!menu.contains(event.target)) menu.open = false;
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (activeActionMenu) closeActiveActionMenu(true);
  for (const menu of document.querySelectorAll(".actions details[open]")) {
    if (menu.contains(document.activeElement)) menu.querySelector("summary").focus();
    menu.open = false;
  }
});
document.addEventListener("scroll", (event) => {
  if (activeActionMenu && event.target !== activeActionMenu.menu && !activeActionMenu.menu.contains(event.target)) {
    closeActiveActionMenu();
  }
}, true);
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
$("file-type").addEventListener("change", () => searchForm.requestSubmit());
searchForm.elements.sort.addEventListener("change", () => searchForm.requestSubmit());
$("new-folder").addEventListener("click", action(async () => {
  const name = prompt(translate("目录名称"));
  if (name === null) return;
  await api("/api/folders", { method: "POST", json: { name, parent: currentFolder() || null } });
  resetFilters();
  await loadFolderTree();
  await refresh();
}));
$("previous").addEventListener("click", action(async () => { page -= 1; await refresh(); }));
$("next").addEventListener("click", action(async () => { page += 1; await refresh(); }));
const uploadOptions = $("upload-options");
function openUploadPicker(input) {
  uploadOptions.open = false;
  uploadOptions.querySelector("summary").focus();
  input.click();
}
$("choose-files").addEventListener("click", () => openUploadPicker($("file-input")));
const directoryInput = $("directory-input");
$("choose-directory").hidden = !("webkitdirectory" in directoryInput);
$("choose-directory").addEventListener("click", () => openUploadPicker(directoryInput));
directoryInput.addEventListener("change", action(async () => {
  const items = selectedDirectoryItems(directoryInput.files);
  directoryInput.value = "";
  if (items.length) await uploadItems(items);
}));
$("file-input").addEventListener("change", action(async (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  await upload(files);
}));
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
  const target = folderUnderPointer(event) ?? event.target.closest("#upload-form") ?? $("drop-zone");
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
$("settings").addEventListener("click", () => {
  const form = $("settings-form");
  for (const name of ["title", "description", "maxUploadMiB"]) form.elements.namedItem(name).value = config[name];
  $("settings-dialog").showModal();
});
$("open-help").addEventListener("click", () => $("help-dialog").showModal());
$("settings-form").addEventListener("submit", action(async (event) => {
  event.preventDefault();
  const form = new FormData(event.target);
  const settings = Object.fromEntries(form);
  settings.maxUploadMiB = Number(settings.maxUploadMiB);
  applyConfig(await api("/api/config", { method: "PUT", json: settings }));
  $("settings-dialog").close();
  notice(translate("设置已保存。其他地区可能稍后更新。"));
}));
for (const close of document.querySelectorAll("[data-close]")) {
  close.addEventListener("click", () => close.closest("dialog").close());
}
api("/api/config").then(applyConfig).catch((error) => notice(error.message, true));
if (token) action(() => loggedIn(true))();
else $("login").hidden = false;
