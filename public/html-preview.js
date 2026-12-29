import { isRenderedDocument, isWorkbookPreview, previewType } from "./media-types.js";
import { localizeDrive, localizeValue, translate } from "./drive-i18n.js";

const statusWrap = document.getElementById("preview-status-wrap");
const status = document.getElementById("status");
const errorActions = document.getElementById("preview-error-actions");
const frame = document.querySelector("iframe");
localizeDrive();
const embedded = window.parent !== window;
if (embedded) {
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      window.parent.postMessage({ type: "tcd-preview-hotkey", key: "Escape" }, location.origin);
      return;
    }
    if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && !event.shiftKey) {
      if (event.target?.closest?.("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
      event.preventDefault();
      window.parent.postMessage({ type: "tcd-preview-hotkey", key: event.key }, location.origin);
    }
  });
}
if (new URLSearchParams(location.search).get("local") === "1") {
  document.addEventListener("contextmenu", (event) => {
    if (!event.defaultPrevented) event.preventDefault();
  });
}
let timedOut = false;
function fetchWithHeaderTimeout(resource, init = {}, headerTimeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("Preview header timeout", "TimeoutError"));
  }, headerTimeoutMs);
  return fetch(resource, { ...init, signal: controller.signal }).finally(() => clearTimeout(timer));
}
document.body.classList.add(embedded ? "embedded-preview" : "preview-standalone");
localizeValue(status, () => translate("正在加载预览…"));

function showStatusContainer(visible) {
  statusWrap.hidden = !visible;
}

function decodePlainText(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder("gb18030", { fatal: true }).decode(bytes);
    } catch {
      return new TextDecoder("utf-8").decode(bytes);
    }
  }
}

function addActionLink(container, href, labelKey, downloadName = null) {
  const link = document.createElement("a");
  link.href = href;
  if (downloadName !== null) link.download = downloadName;
  localizeValue(link, () => translate(labelKey));
  container.append(link);
  return link;
}

const statusIcon = document.getElementById("preview-status-icon");

function downloadFallback(messageKey, url, name) {
  status.classList.add("is-error");
  if (statusIcon) statusIcon.hidden = false;
  localizeValue(status, () => translate(messageKey));
  errorActions.replaceChildren();
  addActionLink(errorActions, url, "下载文件", name);
  if (!embedded) addActionLink(errorActions, "/", "返回首页");
  errorActions.hidden = false;
  showStatusContainer(true);
}

function showPreviewError(error) {
  status.classList.add("is-error");
  if (statusIcon) statusIcon.hidden = false;
  localizeValue(status, () => timedOut && ["TimeoutError", "AbortError"].includes(error?.name)
    ? translate("预览请求超时，请重新打开或下载原文件。")
    : translate(error.message));
  if (!embedded) {
    errorActions.replaceChildren();
    if (error.adminLink) addActionLink(errorActions, "/admin", "管理后台");
    if (error.homeLink) addActionLink(errorActions, "/", "返回首页");
    errorActions.hidden = errorActions.childElementCount === 0;
  }
  showStatusContainer(true);
}

async function loadPreview() {
  const params = new URLSearchParams(location.search);
  const id = params.get("id");
  const localMode = params.get("local") === "1";
  const code = location.pathname.match(/^\/s\/([a-zA-Z0-9_-]{12}|[a-f0-9]{18})$/)?.[1];
  if (!code && location.hash) throw Object.assign(new Error("分享链接已失效，请索取新的短链接。"), { homeLink: true });
  if (!code && !/^[a-f0-9-]{36}$/.test(id ?? "")) throw Object.assign(new Error("文件地址无效。"), { homeLink: true });
  const publicAccess = Boolean(code);
  let legacyToken = null;
  if (!publicAccess && !localMode) {
    try {
      legacyToken = sessionStorage.getItem("cloud-drive-token");
    } catch {}
  }
  const useCookieAuth = !publicAccess && !localMode && !legacyToken;

  const path = code
    ? "/api/share/" + code + "/download"
    : "/api/entries/" + id + "/download";
  const options = publicAccess
    ? { credentials: "omit" }
    : (localMode || useCookieAuth
      ? { credentials: "same-origin" }
      : { credentials: "same-origin", headers: { Authorization: "Bearer " + legacyToken } });

  if (localMode && !publicAccess) {
    const headResp = await fetchWithHeaderTimeout(path, { ...options, method: "HEAD", priority: "high" });
    if (headResp.status === 401) {
      throw Object.assign(new Error("请登录云盘后重新打开该文件。"), { adminLink: true, homeLink: true });
    }
    if (!headResp.ok) {
      throw Object.assign(new Error("无法打开文件，请重试。"), { homeLink: true });
    }
    const headFilename = headResp.headers.get("Content-Disposition")?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
    const headName = headFilename ? decodeURIComponent(headFilename) : translate("文件");
    document.title = headName;
    const headType = previewType({ name: headName, mime: headResp.headers.get("X-File-Mime") });
    const streamPath = headResp.headers.get("X-Local-Stream") || path;
    const headLen = Number(headResp.headers.get("Content-Length")) || 0;
    if (!headType) {
      downloadFallback("此格式无法在线预览，请返回网盘下载。", streamPath + "?download=1", headName);
      return;
    }
    const headKind = headType.split("/")[0];
    if (headKind === "video" || headKind === "audio") {
      const player = document.createElement(headKind);
      player.className = "shared-media-player";
      player.controls = true;
      player.preload = "metadata";
      player.playsInline = true;
      if (headKind === "video") player.classList.add("shared-video-full");
      player.setAttribute("aria-label", headName);
      player.addEventListener("error", () => {
        player.hidden = true;
        downloadFallback("浏览器无法播放此文件。", streamPath + "?download=1", headName);
      });
      player.src = streamPath;
      showStatusContainer(false);
      document.body.append(player);
      return;
    }
    if (headLen > 20 * 1024 * 1024) {
      downloadFallback("文件超过 20 MiB，请下载后用本地软件打开。", streamPath + "?download=1", headName);
      return;
    }
  }

  const mediaHint = useCookieAuth ? params.get("media") : null;
  if (mediaHint === "video" || mediaHint === "audio") {
    const player = document.createElement(mediaHint);
    player.className = "shared-media-player";
    player.controls = true;
    player.preload = "metadata";
    player.playsInline = true;
    if (mediaHint === "video") player.classList.add("shared-video-full");
    player.setAttribute("aria-label", translate("文件"));
    player.addEventListener("error", async () => {
      player.hidden = true;
      try {
        const probe = await fetch(path, { ...options, method: "HEAD", signal: AbortSignal.timeout(10000) });
        if (probe.status === 401) {
          showPreviewError(Object.assign(new Error("请登录云盘后重新打开该文件。"), { adminLink: true, homeLink: true }));
          return;
        }
        if (!probe.ok) {
          showPreviewError(Object.assign(new Error("无法打开文件，请重试。"), { homeLink: true }));
          return;
        }
        const probeFile = probe.headers.get("Content-Disposition")?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
        const probeName = probeFile ? decodeURIComponent(probeFile) : translate("文件");
        downloadFallback("浏览器无法播放此文件。", path, probeName);
      } catch {
        downloadFallback("浏览器无法播放此文件。", path, translate("文件"));
      }
    });
    player.src = path + "?preview=1";
    showStatusContainer(false);
    document.body.append(player);
    return;
  }

  const response = await fetchWithHeaderTimeout(path, { ...options, priority: "high" });
  if (!response.ok) {
    if (!publicAccess && response.status === 401) {
      throw Object.assign(new Error("请登录云盘后重新打开该文件。"), { adminLink: true, homeLink: true });
    }
    const { error } = await response.json().catch(() => ({}));
    throw Object.assign(new Error(error ?? "无法打开文件，请重试。"), { homeLink: true });
  }
  const filename = response.headers.get("Content-Disposition")?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const name = filename ? decodeURIComponent(filename) : translate("文件");
  document.title = name;
  const type = previewType({ name, mime: response.headers.get("X-File-Mime") });
  if (!type) {
    await response.body?.cancel();
    if (publicAccess || useCookieAuth) {
      downloadFallback("此格式无法在线预览，请返回网盘下载。", path, name);
    } else {
      throw Object.assign(new Error("此格式无法在线预览，请返回网盘下载。"), { homeLink: true });
    }
    return;
  }
  const kind = type.split("/")[0];
  const byteLength = Number(response.headers.get("Content-Length")) || 0;
  if ((publicAccess || useCookieAuth) && (kind === "video" || kind === "audio") && byteLength > 256 * 1024) {
    await response.body?.cancel();
    const player = document.createElement(kind);
    player.className = "shared-media-player";
    player.controls = true;
    player.preload = "metadata";
    player.playsInline = true;
    if (kind === "video") player.classList.add("shared-video-full");
    player.setAttribute("aria-label", name);
    player.addEventListener("error", () => {
      player.hidden = true;
      downloadFallback("浏览器无法播放此文件。", path, name);
    });
    player.src = path + "?preview=1";
    showStatusContainer(false);
    document.body.append(player);
    return;
  }
  const blob = await response.blob();
  if (type === "text/plain") {
    const text = document.createElement("pre");
    text.className = "plain-text-preview";
    text.textContent = decodePlainText(await blob.arrayBuffer());
    document.body.append(text);
    showStatusContainer(false);
    return;
  }
  const createTrackedObjectUrl = () => {
    const objUrl = URL.createObjectURL(blob.slice(0, blob.size, type));
    window.addEventListener("pagehide", () => URL.revokeObjectURL(objUrl), { once: true });
    return objUrl;
  };
  if (isWorkbookPreview(type)) {
    try {
      const { renderWorkbook } = await import("/document-renderers.js");
      document.body.append(await renderWorkbook(blob));
      showStatusContainer(false);
    } catch {
      downloadFallback("无法预览此工作簿。", createTrackedObjectUrl(), name);
    }
    return;
  }
  if (isRenderedDocument(type)) {
    try {
      const { renderDocument } = await import("/document-renderers.js");
      const sandbox = "allow-popups allow-popups-to-escape-sandbox";
      frame.setAttribute("sandbox", type === "text/markdown" ? sandbox : sandbox + " allow-scripts");
      frame.classList.add("rendered-document");
      frame.srcdoc = await renderDocument(blob, type);
      frame.hidden = false;
      showStatusContainer(false);
    } catch {
      downloadFallback("无法预览此文档。", createTrackedObjectUrl(), name);
    }
    return;
  }
  const pdf = type === "application/pdf";
  if (pdf && await blob.slice(0, 5).text() !== "%PDF-") throw Object.assign(new Error("文件内容不是有效的 PDF，请下载后检查。"), { homeLink: true });
  const previewObjectUrl = createTrackedObjectUrl();
  if (kind === "video" || kind === "audio") {
    const player = document.createElement(kind);
    player.className = "shared-media-player";
    player.controls = true;
    player.preload = "auto";
    player.playsInline = true;
    if (kind === "video") player.classList.add("shared-video-full");
    player.setAttribute("aria-label", name);
    player.addEventListener("error", () => {
      player.hidden = true;
      downloadFallback("浏览器无法播放此文件。", previewObjectUrl, name);
    });
    player.src = previewObjectUrl;
    showStatusContainer(false);
    document.body.append(player);
    return;
  }
  if (kind === "image") {
    const image = document.createElement("img");
    image.className = "shared-media-player";
    image.alt = name;
    image.src = previewObjectUrl;
    showStatusContainer(false);
    document.body.append(image);
    return;
  }
  if (pdf && navigator.pdfViewerEnabled === false) {
    downloadFallback("此浏览器未启用 PDF 预览。", previewObjectUrl, name);
    return;
  }
  // Native PDF viewers require a frame without sandbox restrictions. HTML keeps its sandbox.
  if (pdf) frame.removeAttribute("sandbox");
  if (type === "text/html") frame.sandbox.add("allow-pointer-lock");
  frame.src = previewObjectUrl;
  frame.hidden = false;
  showStatusContainer(false);
}

loadPreview().catch(showPreviewError);
