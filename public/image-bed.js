import { previewType } from "./media-types.js";
import { formatEntrySize } from "./entry-format.js";
import { localizeValue, translate } from "./drive-i18n.js";

const hostableImages = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif"]);
const mimeExtensions = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
  ["image/avif", "avif"]
]);
const maxImageDimension = 2560;
const webpStorageKey = "cloud-drive-image-webp";

export function isHostableImageFile(file) {
  if (!file) return false;
  if (hostableImages.has(file.type)) return true;
  return /\.(?:jpe?g|png|gif|webp|avif)$/i.test(file.name ?? "");
}

export function entryImageType(item) {
  if (!item || item.kind === "folder") return null;
  const type = hostableImages.has(item.mime) ? item.mime : previewType(item);
  return hostableImages.has(type) ? type : null;
}

export function directImageAddress(item, { shareActive = false } = {}) {
  const type = entryImageType(item);
  if (!type) return null;
  const code = item.image_code || (shareActive ? item.share_code : null) || item.folder_file_code;
  if (!code) return null;
  const ext = mimeExtensions.get(type) ??
    item.name?.match(/\.(jpe?g|png|gif|webp|avif)$/i)?.[1]?.toLowerCase()?.replace("jpeg", "jpg") ?? "png";
  return `${location.origin}/i/${code}.${ext}`;
}

export function formatImageLinks(url, name = "image") {
  const safeAlt = name.replace(/["<>]/g, "");
  const safeMd = name.replace(/[[\]\r\n]/g, "");
  return {
    url,
    markdown: `![${safeMd}](${url})`,
    html: `<img src="${url}" alt="${safeAlt}">`,
    bbcode: `[img]${url}[/img]`
  };
}

export async function copyLinkText(text, notify, labelKey = "已复制图片直链") {
  try {
    await navigator.clipboard.writeText(text);
    notify?.(translate(labelKey));
  } catch {
    prompt(translate("复制图片外链"), text);
  }
}

async function isAnimatedWebp(file) {
  if (file.type !== "image/webp" && !/\.webp$/i.test(file.name)) return false;
  try {
    const bytes = new Uint8Array(await file.slice(0, 64).arrayBuffer());
    const header = String.fromCharCode(...bytes);
    return header.includes("WEBP") && header.includes("ANIM");
  } catch {
    return false;
  }
}

export async function compressImageForUpload(file, enabled = true) {
  if (!enabled || !isHostableImageFile(file)) return file;
  if (file.type === "image/gif" || /\.gif$/i.test(file.name)) return file;
  if (await isAnimatedWebp(file)) return file;
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
    const { width, height } = bitmap;
    if (!width || !height) return file;
    const scale = Math.min(1, maxImageDimension / Math.max(width, height));
    if (scale === 1 && file.type === "image/webp" && file.size <= 350 * 1024) return file;
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/webp", 0.86));
    if (!blob || (scale === 1 && blob.size >= file.size)) return file;
    const base = file.name.replace(/\.[^.]+$/, "") || "image";
    return new File([blob], base + ".webp", {
      type: "image/webp",
      lastModified: file.lastModified
    });
  } catch {
    return file;
  } finally {
    bitmap?.close();
  }
}

export function bindWebpToggle(checkbox) {
  if (!checkbox) return () => false;
  try {
    const saved = localStorage.getItem(webpStorageKey);
    checkbox.checked = saved === null ? true : saved === "1";
  } catch {
    checkbox.checked = true;
  }
  checkbox.addEventListener("change", () => {
    try {
      localStorage.setItem(webpStorageKey, checkbox.checked ? "1" : "0");
    } catch {}
  });
  return () => checkbox.checked;
}

export function createImageResultsPanel(container, notify) {
  const records = [];
  const thumbUrls = new Set();

  function clear() {
    records.length = 0;
    for (const url of thumbUrls) URL.revokeObjectURL(url);
    thumbUrls.clear();
    container.replaceChildren();
    container.hidden = true;
  }

  function render() {
    if (!records.length) {
      clear();
      return;
    }
    container.hidden = false;
    const header = document.createElement("div");
    header.className = "row image-results-header";
    const heading = document.createElement("strong");
    localizeValue(heading, () => translate("图床外链（{count}）", { count: records.length }));
    const headerActions = document.createElement("div");
    headerActions.className = "row image-results-batch";
    if (records.length > 1) {
      const copyAllUrl = document.createElement("button");
      copyAllUrl.type = "button";
      localizeValue(copyAllUrl, () => translate("复制全部直链"));
      copyAllUrl.addEventListener("click", () =>
        copyLinkText(records.map((item) => item.links.url).join("\n"), notify, "已复制全部图片直链")
      );
      const copyAllMd = document.createElement("button");
      copyAllMd.type = "button";
      localizeValue(copyAllMd, () => translate("复制全部 Markdown"));
      copyAllMd.addEventListener("click", () =>
        copyLinkText(records.map((item) => item.links.markdown).join("\n"), notify, "已复制全部 Markdown")
      );
      headerActions.append(copyAllUrl, copyAllMd);
    }
    const close = document.createElement("button");
    close.type = "button";
    localizeValue(close, () => translate("清空"));
    close.addEventListener("click", clear);
    headerActions.append(close);
    header.append(heading, headerActions);

    const list = document.createElement("ul");
    list.className = "image-results-list";
    for (const record of records) {
      const row = document.createElement("li");
      row.className = "image-result-item";
      const thumb = document.createElement("img");
      thumb.className = "image-result-thumb";
      thumb.src = record.previewUrl;
      thumb.alt = record.name;
      thumb.decoding = "async";

      const info = document.createElement("div");
      info.className = "image-result-info";
      const titleRow = document.createElement("div");
      titleRow.className = "row image-result-meta";
      const nameNode = document.createElement("span");
      nameNode.className = "image-result-name";
      nameNode.textContent = record.name;
      const sizeNode = document.createElement("small");
      sizeNode.textContent = formatEntrySize(record.size);
      titleRow.append(nameNode, sizeNode);

      const urlInput = document.createElement("input");
      urlInput.type = "text";
      urlInput.readOnly = true;
      urlInput.value = record.links.url;
      urlInput.className = "image-result-url";
      localizeValue(urlInput, () => translate("图片直链"), "@aria-label");
      urlInput.addEventListener("click", () => urlInput.select());
      info.append(titleRow, urlInput);

      const formats = document.createElement("div");
      formats.className = "row image-format-pills";
      for (const [label, value, toast] of [
        ["直链", record.links.url, "已复制图片直链"],
        ["Markdown", record.links.markdown, "已复制 Markdown 外链"],
        ["HTML", record.links.html, "已复制 HTML 外链"],
        ["BBCode", record.links.bbcode, "已复制 BBCode 外链"]
      ]) {
        const pill = document.createElement("button");
        pill.type = "button";
        if (label === "直链") localizeValue(pill, () => translate("直链"));
        else pill.textContent = label;
        pill.addEventListener("click", () => copyLinkText(value, notify, toast));
        formats.append(pill);
      }

      row.append(thumb, info, formats);
      list.append(row);
    }

    container.replaceChildren(header, list);
  }

  return {
    add(file, payload) {
      if (!payload?.url) return;
      let previewUrl = payload.url;
      if (file instanceof Blob) {
        previewUrl = URL.createObjectURL(file);
        thumbUrls.add(previewUrl);
      }
      records.unshift({
        name: file?.name ?? "image",
        size: file?.size ?? 0,
        previewUrl,
        links: formatImageLinks(payload.url, file?.name ?? "image")
      });
      if (records.length > 20) records.pop();
      render();
    },
    clear
  };
}
