import { fileIcon } from "../core/file-icons.js";
import { isClientOnlyFile, previewType } from "../media/media-types.js";
import { observeCovers } from "../media/media-covers.js";
import {
  encodeMediaMetaHeader,
  formatCompactDuration,
  formatEntryMediaSummary,
  getEntryMediaMeta,
  inferCoverMediaType
} from "../media/media-meta.js";
import { createMediaPreview } from "../media/media-preview.js";
import { bindListActionsSync, createScrollLineBox, entryExtension, formatEntryDate, formatEntryKind, formatEntrySize, populateDisplayName } from "../core/entry-format.js";
import { localizeDrive, localizeValue, translate } from "../core/drive-i18n.js";
import { mountDiagnosticsConsole } from "../core/diagnostics.js";
import { bindViewSwitch } from "../core/view-switch.js";
import { copyTextSafely, createContextMenuController, createFloatingActionMenuController, createMoreIcon, createToastManager, enhanceSelects, joinMenuGroups, runVisualRefresh, syncHeaderHeight } from "../core/ui-feedback.js";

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
contextMenu = createContextMenuController({ onBeforeOpen: () => actionMenus.close() });

const zone = $("public-shares-zone");
const heading = $("public-shares-heading");
const list = $("public-shares");
const status = $("public-shares-status");
const countBadge = $("public-shares-count");
const more = $("public-shares-more");
let offset = 0;
let totalShares = 0;
let loadedEntries = [];
let covers = null;

const syncHomeListColumns = bindListActionsSync(
  zone,
  heading,
  list,
  () => !list.classList.contains("entries-grid"),
  ":scope > li > .actions"
);

bindViewSwitch($("public-view-switch"), "cloud-drive-home-view", "grid", (view) => {
  const grid = view === "grid";
  actionMenus.close();
  contextMenu.close(false);
  list.classList.toggle("entries-grid", grid);
  heading.hidden = grid || loadedEntries.length === 0;
  syncHomeListColumns();
});

function shareAddress(item) {
  return new URL("/s/" + item.share_code, location.origin).href;
}

function downloadAddress(item) {
  return "/api/share/" + item.share_code + "/download";
}

async function fetchSharedFile(url, { signal } = {}) {
  const response = await fetch(url, { credentials: "omit", signal });
  if (!response.ok) {
    let message = translate("请求失败（{status}）", { status: response.status });
    try {
      const payload = await response.json();
      if (payload?.error) message = translate(payload.error);
    } catch {}
    throw new Error(message);
  }
  return response;
}

async function downloadSharedFile(item) {
  if (isClientOnlyFile(item)) {
    toasts.show(translate("该文件由本地客户端上传，请使用本地客户端下载或打开。"), { level: "info" });
    return;
  }
  try {
    const blob = await (await fetchSharedFile(downloadAddress(item))).blob();
    const url = URL.createObjectURL(blob);
    try {
      const link = document.createElement("a");
      link.href = url;
      link.download = item.name;
      link.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
  } catch (error) {
    toasts.show(error.message || translate("请求失败，请稍后重试。"), { level: "error" });
  }
}

function openInLocalClient(item) {
  const params = new URLSearchParams({ id: item.id, origin: location.origin });
  const deepLink = "tcd://open?" + params.toString();
  const anchor = document.createElement("a");
  anchor.href = deepLink;
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  toasts.show(translate("正在唤起本地客户端… 若未弹出，请先启动一次桌面客户端以注册 tcd:// 协议。"), { level: "info" });
}

const preview = createMediaPreview($("home-preview"), {
  load: async (item, _type, signal) => (await fetchSharedFile(downloadAddress(item), { signal })).blob(),
  download: downloadSharedFile,
  address: (item) => {
    const base = shareAddress(item);
    const mm = encodeMediaMetaHeader(getEntryMediaMeta(item));
    if (!mm) return base;
    const u = new URL(base);
    u.searchParams.set("mm", mm);
    return u.href;
  },
  openTab: (item) => window.open(shareAddress(item), "_blank", "noopener,noreferrer"),
  openClient: openInLocalClient,
  resolveMediaSource: (item) => {
    const dl = downloadAddress(item);
    const ver = String(item.size ?? "");
    const mediaMeta = getEntryMediaMeta(item);
    return {
      src: `${dl}?preview=1${ver ? `&v=${encodeURIComponent(ver)}` : ""}`,
      downloadUrl: dl,
      coverUrl: mediaMeta?.has_thumb ? `${dl}?thumb=1${ver ? `&v=${encodeURIComponent(ver)}` : ""}` : "",
      mediaKey: `share:${item.share_code}`,
      mediaMeta,
      publicAccess: true
    };
  },
  getViewContext: () => ({ scope: "home", hasMore: false }),
  onPlaylistNotice: (msg, level) => toasts.show(msg, { level: level || "info" }),
  translate
});

function localizedButton(key, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  localizeValue(btn, () => translate(key));
  btn.addEventListener("click", onClick);
  return btn;
}

function updateCountBadge() {
  if (!countBadge) return;
  const count = totalShares > 0 ? totalShares : offset;
  countBadge.hidden = count === 0;
  if (count > 0) localizeValue(countBadge, () => translate("共 {count} 项", { count }));
}

function renderShare(item) {
  const folder = item.kind === "folder";
  const clientOnly = isClientOnlyFile(item);
  const type = previewType(item);
  const href = "/s/" + item.share_code;
  const openItem = () => {
    if (folder) location.href = href;
    else preview(item, loadedEntries);
  };

  const li = document.createElement("li");
  li.className = "entry-openable";

  const tile = document.createElement("span");
  tile.className = "file-tile" + (folder ? " folder-tile" : "");
  tile.setAttribute("aria-hidden", "true");
  const mediaMeta = !folder ? getEntryMediaMeta(item) : null;
  const coverType = !folder ? inferCoverMediaType(item, type) : "";
  if (folder) {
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
      const dlUrl = downloadAddress(item);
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
  open.href = href;
  open.setAttribute("aria-label", item.name);
  open.title = item.name;
  populateDisplayName(open, item.name, folder);
  if (!folder) {
    open.addEventListener("click", (event) => {
      if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      preview(item, loadedEntries);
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
  if (!folder && Number.isFinite(item.size)) {
    const size = document.createElement("small");
    size.className = "entry-size";
    size.textContent = formatEntrySize(item.size);
    statsRow.append(size);
  }
  if (item.created_at) {
    const date = document.createElement("time");
    date.dateTime = item.created_at;
    localizeValue(date, () => formatEntryDate(item.created_at));
    statsRow.append(date);
  }
  meta.append(createScrollLineBox(statsRow, "entry-stats-box"));
  name.append(meta);

  const actions = document.createElement("div");
  actions.className = "row actions";
  const badge = document.createElement("span");
  badge.className = "entry-extension" + (folder ? " is-folder" : "");
  if (folder) {
    badge.textContent = "DIR";
    localizeValue(badge, () => translate("文件夹"), "@title");
  } else {
    const ext = entryExtension(item.name);
    badge.textContent = badge.title = (ext || "FILE").toUpperCase();
  }
  actions.append(badge);

  const copyShareUrl = () => copyTextSafely(shareAddress(item), (msg) => toasts.show(msg), "已复制公开链接", translate);

  if (!folder && !clientOnly) {
    const dlBtn = localizedButton("下载", () => void downloadSharedFile(item));
    dlBtn.className = "grid-primary-action";
    actions.append(dlBtn);
  } else if (!folder && clientOnly) {
    const infoBtn = localizedButton("客户端打开", () => preview(item, loadedEntries));
    infoBtn.className = "grid-primary-action";
    actions.append(infoBtn);
  } else {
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

  if (folder) {
    menu.append(
      localizedButton("打开", () => { location.href = href; }),
      localizedButton("在新标签页打开", () => window.open(shareAddress(item), "_blank", "noopener,noreferrer")),
      localizedButton("复制链接", () => void copyShareUrl())
    );
  } else if (clientOnly) {
    menu.append(
      localizedButton("查看说明", () => preview(item, loadedEntries)),
      localizedButton("在客户端中打开", () => openInLocalClient(item)),
      localizedButton("复制链接", () => void copyShareUrl())
    );
  } else {
    menu.append(
      localizedButton("预览", () => preview(item, loadedEntries)),
      localizedButton("在新标签页打开", () => window.open(shareAddress(item), "_blank", "noopener,noreferrer")),
      localizedButton("下载", () => void downloadSharedFile(item)),
      localizedButton("复制链接", () => void copyShareUrl())
    );
  }
  actionMenus.attach(details, summary, menu);
  actions.append(details);

  const zoneEl = document.createElement("span");
  zoneEl.className = "entry-name-zone";
  zoneEl.setAttribute("aria-hidden", "true");

  li.append(zoneEl, tile, name, actions);
  li.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if (open.contains(event.target) || actions.contains(event.target) || event.target.closest(".scroll-line-arrow")) return;
    if (!list.classList.contains("entries-grid") && !event.target.closest(".entry-name-zone, .file-tile, .entry-title-wrap")) return;
    openItem();
  });
  li.addEventListener("contextmenu", (event) => {
    const primary = folder
      ? [
          localizedButton("打开", () => { location.href = href; }),
          localizedButton("在新标签页打开", () => window.open(shareAddress(item), "_blank", "noopener,noreferrer"))
        ]
      : clientOnly
        ? [
            localizedButton("查看说明", () => preview(item, loadedEntries)),
            localizedButton("在客户端中打开", () => openInLocalClient(item))
          ]
        : [
            localizedButton("预览", () => preview(item, loadedEntries)),
            localizedButton("在新标签页打开", () => window.open(shareAddress(item), "_blank", "noopener,noreferrer")),
            localizedButton("下载", () => void downloadSharedFile(item))
          ];
    const secondary = [localizedButton("复制链接", () => void copyShareUrl())];
    contextMenu.open(event, joinMenuGroups([primary, secondary]), li);
  });
  return li;
}

function renderSkeletons(count = 6) {
  return Array.from({ length: count }, () => {
    const row = document.createElement("li");
    row.className = "home-skeleton-item";
    row.setAttribute("aria-hidden", "true");
    row.innerHTML =
      '<div class="home-skel-top"><span class="skel-bar" style="width:42px;height:20px"></span><span class="skel-bar" style="width:52px;height:22px"></span></div>' +
      '<div class="skel-thumb home-skel-tile"></div>' +
      '<div class="home-skel-meta"><span class="skel-bar" style="width:74%"></span><span class="skel-bar is-sub" style="width:48%"></span></div>';
    return row;
  });
}

function clearSkeletons() {
  for (const item of list.querySelectorAll(".home-skeleton-item")) item.remove();
}

async function loadShares() {
  more.disabled = true;
  status.hidden = true;
  if (offset === 0 && !list.childElementCount) {
    list.append(...renderSkeletons());
  }
  try {
    const response = await fetch("/api/public-shares?offset=" + offset, { credentials: "omit" });
    if (!response.ok) throw new Error();
    const { entries, hasMore, total } = await response.json();
    if (Number.isFinite(total)) totalShares = total;
    clearSkeletons();
    const normalized = entries.map((entry) => ({ ...entry, id: entry.id ?? entry.share_code }));
    loadedEntries.push(...normalized);
    const fragment = document.createDocumentFragment();
    for (const item of normalized) fragment.append(renderShare(item));
    if (covers) covers.observe(fragment);
    list.append(fragment);
    offset += entries.length;
    updateCountBadge();
    heading.hidden = list.classList.contains("entries-grid") || loadedEntries.length === 0;
    status.hidden = offset > 0;
    if (offset === 0) {
      localizeValue(status, () => translate("暂无公开链接。"));
    }
    localizeValue(more, () => translate("加载更多"));
    more.hidden = !hasMore;
    if (!covers) covers = observeCovers(list);
    syncHomeListColumns();
  } catch {
    clearSkeletons();
    localizeValue(status, () => translate("请求失败，请稍后重试。"));
    localizeValue(more, () => translate("重试"));
    status.hidden = more.hidden = false;
  } finally {
    more.disabled = false;
  }
}

async function loadConfig() {
  const response = await fetch("/api/config", { credentials: "omit" });
  if (!response.ok) return;
  const { title, description } = await response.json();
  const siteTitle = () => title === "云盘" ? translate("云盘") : title;
  localizeValue($("title"), siteTitle);
  localizeValue(document.querySelector("title"), siteTitle);
  $("description").textContent = description;
  $("description").hidden = !description;
}

async function reloadShares() {
  more.disabled = true;
  try {
    await runVisualRefresh({
      surfaces: [zone],
      content: [list, status],
      reveal: () => [list],
      revealBlocks: () => [status],
      task: async () => {
        const response = await fetch("/api/public-shares?offset=0", { credentials: "omit" });
        if (!response.ok) throw new Error();
        const { entries, hasMore, total } = await response.json();
        if (Number.isFinite(total)) totalShares = total;
        clearSkeletons();
        actionMenus.close();
        contextMenu.close(false);
        covers?.disconnect();
        covers = null;
        const normalized = entries.map((entry) => ({ ...entry, id: entry.id ?? entry.share_code }));
        loadedEntries = normalized;
        offset = entries.length;
        list.replaceChildren(...normalized.map(renderShare));
        updateCountBadge();
        heading.hidden = list.classList.contains("entries-grid") || loadedEntries.length === 0;
        status.hidden = offset > 0;
        if (offset === 0) localizeValue(status, () => translate("暂无公开链接。"));
        localizeValue(more, () => translate("加载更多"));
        more.hidden = !hasMore;
        covers = observeCovers(list);
        syncHomeListColumns();
      },
      onSuccess: () => toasts.show(translate("已刷新"), { level: "info", duration: 1600 })
    });
  } catch {
    toasts.show(translate("请求失败，请稍后重试。"), { level: "error" });
  } finally {
    more.disabled = false;
  }
}

document.querySelector(".public-home")?.addEventListener("contextmenu", (event) => {
  if (event.target.closest(".public-home-heading, #public-shares > li, #public-shares-heading, #public-shares-more, button, a, input, textarea, select")) return;
  contextMenu.open(event, [localizedButton("刷新", () => void reloadShares())]);
});

more.addEventListener("click", loadShares);
void loadShares();
void loadConfig().catch(() => {});
