import { fileIcon } from "./file-icons.js";
import { previewType } from "./media-types.js";
import { formatEntryDate, formatEntryKind, formatEntrySize } from "./entry-format.js";
import { localizeDrive, localizeValue, translate } from "./drive-i18n.js";
import { bindShareMenu } from "./share-menu.js";
import { copyTextSafely, createToastManager, enhanceSelects, syncHeaderHeight } from "./ui-feedback.js";

const $ = id => document.getElementById(id);
localizeDrive();
enhanceSelects();
syncHeaderHeight();
const toasts = createToastManager(translate);
const list = $("public-shares");
const status = $("public-shares-status");
const countBadge = $("public-shares-count");
const more = $("public-shares-more");
let offset = 0;

bindShareMenu(list, $("public-copy-share"), $("public-copy-status"));

function updateCountBadge() {
  if (!countBadge) return;
  countBadge.hidden = offset === 0;
  if (offset > 0) localizeValue(countBadge, () => translate("共 {count} 项", { count: offset }));
}

function renderShare(item) {
  const row = document.createElement("li");
  row.className = "public-share-card";
  const link = document.createElement("a");
  link.className = "inbox-tile";
  link.href = "/s/" + item.share_code;
  link.title = item.name;
  const art = document.createElement("span");
  art.className = "inbox-art";
  art.setAttribute("aria-hidden", "true");
  const icon = document.createElement("span");
  const folder = item.kind === "folder";
  icon.className = folder ? "inbox-icon icon-folder" : "inbox-icon inbox-file-art";
  if (!folder) icon.append(fileIcon(item.name, previewType(item)));
  art.append(icon);

  const info = document.createElement("span");
  info.className = "public-share-info";
  const name = document.createElement("span");
  name.className = "inbox-name";
  name.textContent = item.name;

  const meta = document.createElement("span");
  meta.className = "public-share-meta";
  const kind = document.createElement("span");
  localizeValue(kind, () => translate(folder ? (item.image_host ? "公开图床" : "公开文件夹") : formatEntryKind(item)));
  meta.append(kind);
  if (!folder && Number.isFinite(item.size)) {
    const size = document.createElement("span");
    size.textContent = formatEntrySize(item.size);
    meta.append(size);
  }
  if (item.created_at) {
    const time = document.createElement("time");
    time.dateTime = item.created_at;
    localizeValue(time, () => formatEntryDate(item.created_at));
    meta.append(time);
  }

  info.append(name, meta);
  link.append(art, info);

  const footer = document.createElement("div");
  footer.className = "row public-share-actions";
  const typeBadge = document.createElement("small");
  typeBadge.className = "sharing-badge " + (folder && item.image_host ? "is-image-host" : "is-shared");
  localizeValue(typeBadge, () => translate(folder ? (item.image_host ? "图床" : "公开") : "分享"));

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "public-share-copy";
  localizeValue(copyBtn, () => translate("复制链接"));
  copyBtn.addEventListener("click", () => {
    const url = new URL(link.href, location.origin).href;
    void copyTextSafely(url, (msg) => toasts.show(msg), "已复制公开链接", translate);
  });

  footer.append(typeBadge, copyBtn);
  row.append(link, footer);
  return row;
}

function renderSkeletons(count = 6) {
  return Array.from({ length: count }, () => {
    const row = document.createElement("li");
    row.className = "skeleton-tile";
    row.setAttribute("aria-hidden", "true");
    const art = document.createElement("span");
    art.className = "skeleton-art";
    const line = document.createElement("span");
    line.className = "skeleton-line";
    row.append(art, line);
    return row;
  });
}

function clearSkeletons() {
  for (const item of list.querySelectorAll(".skeleton-tile")) item.remove();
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
    const { entries, hasMore } = await response.json();
    clearSkeletons();
    list.append(...entries.map(renderShare));
    offset += entries.length;
    updateCountBadge();
    status.hidden = offset > 0;
    if (offset === 0) {
      localizeValue(status, () => translate("暂无公开链接。"));
    }
    localizeValue(more, () => translate("加载更多"));
    more.hidden = !hasMore;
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

more.addEventListener("click", loadShares);
void loadShares();
void loadConfig().catch(() => {});
