import { isClientOnlyFile, previewType } from "../media/media-types.js";
import { localizeValue, translate } from "./drive-i18n.js";
import { copyTextSafely } from "./ui-feedback.js";

const hostableImages = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif"]);
const companionTracks = new Set(["text/vtt", "application/x-subrip", "text/x-ssa", "text/x-lrc"]);
const companionTrackExtMap = new Map([
  ["vtt", "text/vtt"],
  ["srt", "application/x-subrip"],
  ["ass", "text/x-ssa"],
  ["ssa", "text/x-ssa"],
  ["lrc", "text/x-lrc"]
]);
const hostableMedia = new Set([
  ...hostableImages,
  "video/mp4", "video/quicktime", "video/webm", "video/ogg",
  "audio/mpeg", "audio/wav", "audio/mp4", "audio/aac", "audio/ogg", "audio/flac", "audio/webm",
  ...companionTracks
]);
const mimeExtensions = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
  ["image/avif", "avif"],
  ["video/mp4", "mp4"],
  ["video/quicktime", "mov"],
  ["video/webm", "webm"],
  ["video/ogg", "ogv"],
  ["audio/mpeg", "mp3"],
  ["audio/wav", "wav"],
  ["audio/mp4", "m4a"],
  ["audio/aac", "aac"],
  ["audio/ogg", "ogg"],
  ["audio/flac", "flac"],
  ["audio/webm", "weba"],
  ["text/vtt", "vtt"],
  ["application/x-subrip", "srt"],
  ["text/x-ssa", "ass"],
  ["text/x-lrc", "lrc"]
]);
const hostableMediaExtPattern = /\.(jpe?g|png|gif|webp|avif|mp4|m4v|mov|webm|ogv|mp3|wav|m4a|aac|ogg|opus|flac|weba|lrc|srt|vtt|ass|ssa)$/i;
const maxImageDimension = 2560;
const webpStorageKey = "cloud-drive-image-webp";

export function isHostableImageFile(file) {
  if (!file) return false;
  if (hostableImages.has(file.type)) return true;
  return /\.(?:jpe?g|png|gif|webp|avif)$/i.test(file.name ?? "");
}

export function isHostableMediaFile(file) {
  if (!file) return false;
  const name = String(file.name ?? "");
  if (/\.[a-z0-9]{1,8}$/i.test(name)) {
    return hostableMediaExtPattern.test(name);
  }
  return hostableMedia.has(file.type);
}

export function entryImageType(item) {
  if (!item || item.kind === "folder") return null;
  const trackExt = String(item.name ?? "").toLowerCase().match(/\.(lrc|srt|vtt|ass|ssa)$/)?.[1];
  if (trackExt) return companionTrackExtMap.get(trackExt) ?? null;
  if (hostableMedia.has(item.mime)) return item.mime;
  const type = previewType(item);
  return hostableMedia.has(type) ? type : null;
}

export function directImageAddress(item, origin = location.origin) {
  if (isClientOnlyFile(item)) return null;
  const type = entryImageType(item);
  if (!type) return null;
  const code = item?.image_code;
  if (!code) return null;
  const ext = item.name?.match(hostableMediaExtPattern)?.[1]?.toLowerCase()?.replace("jpeg", "jpg") ??
    mimeExtensions.get(type) ?? "png";
  return `${origin}/i/${code}.${ext}`;
}

export function formatImageLinks(url, name = "image", mime = "") {
  const safeAlt = name.replace(/["<>]/g, "");
  const safeMd = name.replace(/[[\]\r\n]/g, "");
  const trackExt = String(name ?? "").toLowerCase().match(/\.(lrc|srt|vtt|ass|ssa)$/)?.[1];
  const resolvedMime = (trackExt ? companionTrackExtMap.get(trackExt) : "") || mime || previewType({ name, mime: "" }) || "";
  if (resolvedMime.startsWith("audio/")) {
    const audioTag = `<audio controls preload="metadata" src="${url}"></audio>`;
    return {
      url,
      markdown: audioTag,
      html: audioTag,
      bbcode: `[audio]${url}[/audio]`
    };
  }
  if (resolvedMime.startsWith("video/")) {
    const videoTag = `<video controls preload="metadata" playsinline src="${url}"></video>`;
    return {
      url,
      markdown: videoTag,
      html: videoTag,
      bbcode: `[video]${url}[/video]`
    };
  }
  if (companionTracks.has(resolvedMime)) {
    const isLyrics = resolvedMime === "text/x-lrc";
    return {
      url,
      markdown: `[${safeMd}](${url})`,
      html: isLyrics ? url : `<track kind="subtitles" src="${url}" default>`,
      bbcode: `[url=${url}]${safeAlt}[/url]`
    };
  }
  return {
    url,
    markdown: `![${safeMd}](${url})`,
    html: `<img src="${url}" alt="${safeAlt}">`,
    bbcode: `[img]${url}[/img]`
  };
}

export async function copyLinkText(text, notify, labelKey = "已复制图片直链") {
  await copyTextSafely(text, notify, labelKey, translate);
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

let apiDialog;
let apiDialogState = { apiUrl: "", isPublic: true, folderName: "" };

function ensureApiDialog() {
  if (apiDialog) return apiDialog;
  apiDialog = document.createElement("dialog");
  apiDialog.className = "image-api-dialog";
  apiDialog.setAttribute("aria-labelledby", "image-api-dialog-title");

  const header = document.createElement("div");
  header.className = "dialog-head";
  const title = document.createElement("h2");
  title.id = "image-api-dialog-title";
  const closeIconBtn = document.createElement("button");
  closeIconBtn.type = "button";
  closeIconBtn.className = "dialog-close";
  closeIconBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
  localizeValue(closeIconBtn, () => translate("关闭"), "@aria-label");
  closeIconBtn.addEventListener("click", () => apiDialog.close());
  header.append(title, closeIconBtn);

  const body = document.createElement("div");
  body.className = "dialog-body";

  const note = document.createElement("p");
  note.className = "dialog-callout";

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

  const foot = document.createElement("div");
  foot.className = "dialog-foot";
  const kbdHint = document.createElement("span");
  kbdHint.className = "dialog-kbd-hint";
  localizeValue(kbdHint, () => translate("按 Esc 关闭"));
  const footBtns = document.createElement("div");
  footBtns.className = "dialog-foot-btns";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  localizeValue(closeBtn, () => translate("关闭"));
  closeBtn.addEventListener("click", () => apiDialog.close());
  footBtns.append(closeBtn);
  foot.append(kbdHint, footBtns);

  body.append(note, urlBlock, picgoBlock, curlBlock);
  apiDialog.append(header, body, foot);
  apiDialog.addEventListener("click", (event) => {
    if (event.target === apiDialog) apiDialog.close();
  });
  document.body.append(apiDialog);

  apiDialog._update = (notify) => {
    const { apiUrl, folderName } = apiDialogState;
    localizeValue(title, () => translate("图床 API") + (folderName ? " · " + folderName : ""));
    localizeValue(note, () => translate(
      "图床 API 仅限管理员或授权凭证调用（请在「API 凭证」中创建可随时作废/限额的凭证）。支持通过 path 自动创建子目录，通过 tags 自动打标签。"
    ));
    urlInput.value = apiUrl;
    copyUrlBtn.onclick = () => copyLinkText(apiUrl, notify, "已复制图床 API 地址");

    picgoGrid.replaceChildren();
    const specs = [
      ["API 地址", () => apiUrl],
      ["POST 参数名", () => "file"],
      ["JSON 路径", () => "url"],
      ["自定义请求头", () => '{"Authorization": "Bearer <API凭证或管理员密钥>"}']
    ];
    for (const [dtKey, ddRender] of specs) {
      const dt = document.createElement("dt");
      localizeValue(dt, () => translate(dtKey));
      const dd = document.createElement("dd");
      localizeValue(dd, ddRender);
      picgoGrid.append(dt, dd);
    }

    const curlCmd = `curl -X POST "${apiUrl}?path=2026/12&tags=blog,cover" \\\n  -H "Authorization: Bearer <API凭证>" \\\n  -F "file=@image.png"`;
    curlPre.textContent = curlCmd;
    copyCurlBtn.onclick = () => copyLinkText(curlCmd, notify, "已复制 curl 命令");
  };

  return apiDialog;
}

export function showImageApiDialog({ apiUrl, isPublic = false, folderName = "", notify }) {
  apiDialogState = { apiUrl, isPublic, folderName };
  const dialog = ensureApiDialog();
  dialog._update(notify);
  if (!dialog.open) dialog.showModal();
}

export function bindImageApiBar(container, notify) {
  let state = { apiUrl: "", isPublic: false, folderName: "" };

  const badge = document.createElement("small");
  badge.className = "sharing-badge is-image-host";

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

  return function update({ apiUrl, isPublic = false, folderName = "" }) {
    state = { apiUrl, isPublic, folderName };
    input.value = apiUrl;
    badge.className = "sharing-badge is-image-host";
    localizeValue(badge, () => translate("API · 需凭证"));
  };
}
