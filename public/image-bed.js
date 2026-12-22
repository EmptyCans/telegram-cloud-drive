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

let apiDialog;
let apiDialogState = { apiUrl: "", isPublic: true, folderName: "" };

function ensureApiDialog() {
  if (apiDialog) return apiDialog;
  apiDialog = document.createElement("dialog");
  apiDialog.className = "image-api-dialog";
  apiDialog.setAttribute("aria-labelledby", "image-api-dialog-title");

  const header = document.createElement("div");
  header.className = "toolbar";
  const title = document.createElement("h2");
  title.id = "image-api-dialog-title";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  localizeValue(closeBtn, () => translate("关闭"));
  closeBtn.addEventListener("click", () => apiDialog.close());
  header.append(title, closeBtn);

  const note = document.createElement("p");
  note.className = "image-api-dialog-note";

  const urlBlock = document.createElement("div");
  urlBlock.className = "image-api-section";
  const urlLabel = document.createElement("strong");
  localizeValue(urlLabel, () => translate("API 接口地址"));
  const urlRow = document.createElement("div");
  urlRow.className = "row image-api-copy-row";
  const urlInput = document.createElement("input");
  urlInput.type = "text";
  urlInput.readOnly = true;
  urlInput.className = "image-api-url";
  urlInput.addEventListener("click", () => urlInput.select());
  const copyUrlBtn = document.createElement("button");
  copyUrlBtn.type = "button";
  copyUrlBtn.className = "primary";
  localizeValue(copyUrlBtn, () => translate("复制 API"));
  urlRow.append(urlInput, copyUrlBtn);
  urlBlock.append(urlLabel, urlRow);

  const picgoBlock = document.createElement("div");
  picgoBlock.className = "image-api-section";
  const picgoLabel = document.createElement("strong");
  localizeValue(picgoLabel, () => translate("PicGo / ShareX 配置"));
  const picgoGrid = document.createElement("dl");
  picgoGrid.className = "image-api-specs";
  picgoBlock.append(picgoLabel, picgoGrid);

  const curlBlock = document.createElement("div");
  curlBlock.className = "image-api-section";
  const curlHead = document.createElement("div");
  curlHead.className = "row image-results-header";
  const curlLabel = document.createElement("strong");
  localizeValue(curlLabel, () => translate("curl 调用示例"));
  const copyCurlBtn = document.createElement("button");
  copyCurlBtn.type = "button";
  localizeValue(copyCurlBtn, () => translate("复制命令"));
  curlHead.append(curlLabel, copyCurlBtn);
  const curlPre = document.createElement("pre");
  curlPre.className = "image-api-code";
  curlBlock.append(curlHead, curlPre);

  apiDialog.append(header, note, urlBlock, picgoBlock, curlBlock);
  document.body.append(apiDialog);

  apiDialog._update = (notify) => {
    const { apiUrl, isPublic, folderName } = apiDialogState;
    localizeValue(title, () => translate("图床 API") + (folderName ? " · " + folderName : ""));
    localizeValue(note, () => translate(
      isPublic
        ? "此目录为公开图床，调用无需任何密钥，支持表单（file）或二进制流直接上传并返回图片外链。"
        : "此目录为私有图床，仅限本人上传，请在请求头携带 Authorization: Bearer <管理员密钥>。"
    ));
    urlInput.value = apiUrl;
    copyUrlBtn.onclick = () => copyLinkText(apiUrl, notify, "已复制图床 API 地址");

    picgoGrid.replaceChildren();
    const specs = [
      ["API 地址", () => apiUrl],
      ["POST 参数名", () => "file"],
      ["JSON 路径", () => "url"],
      ["自定义请求头", () => isPublic ? translate("无需填写（公开免密钥）") : '{"Authorization": "Bearer <密钥>"}']
    ];
    for (const [dtKey, ddRender] of specs) {
      const dt = document.createElement("dt");
      localizeValue(dt, () => translate(dtKey));
      const dd = document.createElement("dd");
      localizeValue(dd, ddRender);
      picgoGrid.append(dt, dd);
    }

    const curlCmd = isPublic
      ? `curl -X POST "${apiUrl}" \\\n  -F "file=@image.png"`
      : `curl -X POST "${apiUrl}" \\\n  -H "Authorization: Bearer <密钥>" \\\n  -F "file=@image.png"`;
    curlPre.textContent = curlCmd;
    copyCurlBtn.onclick = () => copyLinkText(curlCmd, notify, "已复制 curl 命令");
  };

  return apiDialog;
}

export function showImageApiDialog({ apiUrl, isPublic, folderName = "", notify }) {
  apiDialogState = { apiUrl, isPublic, folderName };
  const dialog = ensureApiDialog();
  dialog._update(notify);
  if (!dialog.open) dialog.showModal();
}

export function bindImageApiBar(container, notify) {
  let state = { apiUrl: "", isPublic: true, folderName: "" };

  const badge = document.createElement("small");
  badge.className = "sharing-badge";

  const input = document.createElement("input");
  input.type = "text";
  input.readOnly = true;
  input.className = "image-api-url";
  localizeValue(input, () => translate("图床 API 地址"), "@aria-label");
  input.addEventListener("click", () => input.select());

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  localizeValue(copyBtn, () => translate("复制 API"));
  copyBtn.addEventListener("click", () => {
    if (state.apiUrl) void copyLinkText(state.apiUrl, notify, "已复制图床 API 地址");
  });

  const guideBtn = document.createElement("button");
  guideBtn.type = "button";
  localizeValue(guideBtn, () => translate("API 说明"));
  guideBtn.addEventListener("click", () => {
    if (state.apiUrl) showImageApiDialog({ ...state, notify });
  });

  container.append(badge, input, copyBtn, guideBtn);

  return function update({ apiUrl, isPublic, folderName = "" }) {
    state = { apiUrl, isPublic, folderName };
    input.value = apiUrl;
    badge.className = "sharing-badge " + (isPublic ? "is-shared" : "is-image-host");
    localizeValue(badge, () => translate(isPublic ? "免密钥 API" : "私有 API · 需密钥"));
  };
}
