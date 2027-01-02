import { isClientOnlyFile, isRenderedDocument, isWorkbookPreview, previewType } from "../media/media-types.js";
import { configureDiagnosticsRuntime, isDiagnosticsEnabled, parseServerTimingHeader } from "../core/diagnostics.js";
import { language, localizeDrive, localizeValue, translate } from "../core/drive-i18n.js";
import { createAudioPlayer, createImageViewer, createVideoPlayer } from "../media/media-controls.js";
import { decodeMediaMetaHeader, mergeMediaMeta } from "../media/media-meta.js";
import { matchSidecarTracks, splitFileStem } from "../media/media-tracks.js";

const statusWrap = document.getElementById("preview-status-wrap");
const status = document.getElementById("status");
const errorActions = document.getElementById("preview-error-actions");
const frame = document.querySelector("iframe");
localizeDrive();
const embedded = window.parent !== window;
let activeMediaInstance = null;
let pendingSidecarContext = null;

if (embedded) {
  window.addEventListener("message", (event) => {
    if (event.origin !== location.origin || event.source !== window.parent) return;
    if (event.data?.type === "tcd-preview-sidecars") {
      pendingSidecarContext = {
        id: event.data.id || "",
        tracks: Array.isArray(event.data.tracks) ? event.data.tracks : [],
        allowLocalLoad: typeof event.data.allowLocalLoad === "boolean" ? event.data.allowLocalLoad : undefined
      };
      activeMediaInstance?.setSidecarContext?.(pendingSidecarContext);
    }
  });
}

function emitParentReady() {
  if (embedded) {
    try {
      window.parent.postMessage({ type: "tcd-preview-ready" }, location.origin);
    } catch {}
  }
}

function emitParentHotkey(key) {
  if (embedded) {
    window.parent.postMessage({ type: "tcd-preview-hotkey", key }, location.origin);
  }
}

function emitParentMediaMeta(id, meta) {
  if (embedded && meta) {
    window.parent.postMessage({ type: "tcd-preview-meta", id: id || "", meta }, location.origin);
  }
}

if (embedded) {
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      emitParentHotkey("Escape");
      return;
    }
    if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && !event.shiftKey) {
      if (event.target?.closest?.("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
      event.preventDefault();
      emitParentHotkey(event.key);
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

function setBodyMediaClass(kind = "") {
  document.body.classList.remove("is-video-preview", "is-audio-preview", "is-image-preview");
  if (kind) document.body.classList.add(`is-${kind}-preview`);
}

function withQueryParams(rawUrl, extra = {}) {
  const u = new URL(rawUrl, location.origin);
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, String(v));
  }
  return u.origin === location.origin ? u.pathname + u.search + u.hash : u.href;
}

function cleanEtagVersion(headers, fallback = "") {
  const raw = (headers?.get?.("ETag") || "").replace(/^(?:W\/)?["']|["']$/g, "").trim();
  return raw || fallback;
}

function mountRichMedia(kind, src, {
  name,
  entryId = "",
  fileSize = 0,
  isLocalMode = false,
  mediaKey = "",
  mediaMeta = null,
  coverUrl = "",
  spriteUrl = "",
  authHeaders = null,
  publicAccess = false,
  inMemoryBlob = null,
  downloadUrl,
  onFail
}) {
  setBodyMediaClass(kind);
  if (mediaMeta) emitParentMediaMeta(entryId, mediaMeta);
  const handleLoadedMeta = (runtime) => {
    const merged = mergeMediaMeta(runtime, mediaMeta);
    if (merged) emitParentMediaMeta(entryId, merged);
  };
  let instance = null;
  const handleFail = () => {
    if (activeMediaInstance === instance) activeMediaInstance = null;
    instance?.destroy();
    instance?.element?.remove();
    setBodyMediaClass("");
    onFail();
  };
  if (kind === "video") {
    instance = createVideoPlayer(src, {
      name,
      entryId,
      fileSize,
      isLocalMode,
      mediaKey,
      mediaMeta,
      posterUrl: coverUrl,
      spriteUrl,
      authHeaders,
      publicAccess,
      allowLocalTrackLoad: !publicAccess,
      translate,
      embedded,
      onMetadata: handleLoadedMeta,
      onHotkey: emitParentHotkey,
      onError: handleFail
    });
  } else {
    instance = createAudioPlayer(src, {
      name,
      entryId,
      fileSize,
      isLocalMode,
      mediaKey,
      mediaMeta,
      coverUrl,
      authHeaders,
      publicAccess,
      allowLocalTrackLoad: !publicAccess,
      inMemoryBlob,
      downloadUrl,
      translate,
      embedded,
      onMetadata: handleLoadedMeta,
      onHotkey: emitParentHotkey,
      onError: handleFail
    });
  }
  activeMediaInstance = instance;
  if (pendingSidecarContext && (!pendingSidecarContext.id || !entryId || pendingSidecarContext.id === entryId)) {
    instance.setSidecarContext?.(pendingSidecarContext);
  }
  emitParentReady();
  if (!embedded && !publicAccess && entryId && name) {
    void discoverStandaloneAdminSidecars(kind, entryId, name, isLocalMode, authHeaders, instance);
  }
  showStatusContainer(false);
  document.body.append(instance.element);
  return instance;
}

async function discoverStandaloneAdminSidecars(kind, entryId, fileName, isLocalMode, authHeaders, targetInstance) {
  try {
    const { stem } = splitFileStem(fileName);
    if (!stem) return;
    const parentId = new URLSearchParams(location.search).get("p") || "";
    const qs = new URLSearchParams({ parent: parentId, q: stem, sort: "name", offset: "0" });
    const resp = await fetch("/api/entries?" + qs.toString(), {
      credentials: "same-origin",
      ...(authHeaders ? { headers: authHeaders } : {})
    });
    if (!resp.ok || activeMediaInstance !== targetInstance) return;
    const payload = await resp.json().catch(() => null);
    const candidates = (payload?.entries || []).filter((it) => isLocalMode || !isClientOnlyFile(it));
    const tracks = matchSidecarTracks(fileName, kind, candidates, {
      mediaId: entryId,
      preferredLang: language,
      buildUrl: (it) => `/api/entries/${encodeURIComponent(it.id)}/download`
    }).map((t) => ({ ...t, credentials: "same-origin" }));
    if (tracks.length > 0 && activeMediaInstance === targetInstance) {
      targetInstance.setSidecarTracks?.(tracks);
    }
  } catch {}
}

function downloadFallback(messageKey, url, name) {
  setBodyMediaClass("");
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
  const hintedVer = (params.get("v") || "").trim();
  const hintedMeta = decodeMediaMetaHeader(params.get("mm") || "");
  const localMode = params.get("local") === "1";
  if (localMode) {
    configureDiagnosticsRuntime({ isLocalClient: true });
  }
  const code = location.pathname.match(/^\/s\/([a-zA-Z0-9_-]{12}|[a-f0-9]{18})$/)?.[1];
  const mediaKey = code ? `share:${code}` : (id ? `entry:${id}` : "");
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
  const baseHeaders = {
    ...( !publicAccess && !localMode && !useCookieAuth ? { Authorization: "Bearer " + legacyToken } : {}),
    ...(isDiagnosticsEnabled() ? { "X-TCD-Debug": "1" } : {})
  };
  const options = publicAccess
    ? { credentials: "omit", ...(Object.keys(baseHeaders).length ? { headers: baseHeaders } : {}) }
    : { credentials: "same-origin", ...(Object.keys(baseHeaders).length ? { headers: baseHeaders } : {}) };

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
    const streamVer = cleanEtagVersion(headResp.headers, hintedVer);
    const streamSrc = streamVer ? withQueryParams(streamPath, { v: streamVer }) : streamPath;
    const streamDl = withQueryParams(streamPath, { download: "1" });
    const headLen = Number(headResp.headers.get("Content-Length")) || 0;
    if (!headType) {
      downloadFallback("此格式无法在线预览，请返回网盘下载。", streamDl, headName);
      return;
    }
    const headKind = headType.split("/")[0];
    if (headKind === "video" || headKind === "audio") {
      const headerMeta = decodeMediaMetaHeader(headResp.headers.get("X-Media-Meta") || "");
      const mediaMeta = mergeMediaMeta(headerMeta, hintedMeta);
      const coverUrl = withQueryParams("/api/entries/" + id + "/preview", { thumb: "1", v: streamVer });
      const spriteUrl = headKind === "video"
        ? withQueryParams("/api/local/sprites/" + encodeURIComponent(id), { v: streamVer })
        : "";
      mountRichMedia(headKind, streamSrc, {
        name: headName,
        entryId: id,
        fileSize: headLen,
        isLocalMode: true,
        mediaKey,
        mediaMeta,
        coverUrl,
        spriteUrl,
        downloadUrl: streamDl,
        onFail: () => downloadFallback("浏览器无法播放此文件。", streamDl, headName)
      });
      return;
    }
    if (headLen > 20 * 1024 * 1024) {
      downloadFallback("文件超过 20 MiB，请下载后用本地软件打开。", streamDl, headName);
      return;
    }
  }

  const mediaHint = useCookieAuth ? params.get("media") : null;
  if (mediaHint === "video" || mediaHint === "audio") {
    const hintedName = (params.get("name") || "").trim() || translate("文件");
    if (params.get("name")) document.title = hintedName;
    const hintedSrc = withQueryParams(path, { preview: "1", v: hintedVer });
    const hintedCover = hintedMeta?.has_thumb
      ? withQueryParams("/api/entries/" + id + "/preview", { thumb: "1", v: hintedVer })
      : "";
    mountRichMedia(mediaHint, hintedSrc, {
      name: hintedName,
      entryId: id,
      mediaKey,
      mediaMeta: hintedMeta,
      coverUrl: hintedCover,
      downloadUrl: path,
      onFail: async () => {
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
          const probeName = probeFile ? decodeURIComponent(probeFile) : hintedName;
          downloadFallback("浏览器无法播放此文件。", path, probeName);
        } catch {
          downloadFallback("浏览器无法播放此文件。", path, hintedName);
        }
      }
    });
    return;
  }

  const tFetch0 = performance.now();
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
  const respMediaMeta = mergeMediaMeta(
    decodeMediaMetaHeader(response.headers.get("X-Media-Meta") || ""),
    hintedMeta
  );
  const byteLength = Number(response.headers.get("Content-Length")) || 0;
  if ((publicAccess || useCookieAuth) && (kind === "video" || kind === "audio") && byteLength > 256 * 1024) {
    const streamVer = cleanEtagVersion(response.headers, String(byteLength));
    await response.body?.cancel();
    const coverBase = publicAccess ? path : ("/api/entries/" + id + "/preview");
    const coverUrl = respMediaMeta?.has_thumb ? withQueryParams(coverBase, { thumb: "1", v: streamVer }) : "";
    mountRichMedia(kind, withQueryParams(path, { preview: "1", v: streamVer }), {
      name,
      entryId: id,
      fileSize: byteLength,
      mediaKey,
      mediaMeta: respMediaMeta,
      coverUrl,
      publicAccess,
      downloadUrl: path,
      onFail: () => downloadFallback("浏览器无法播放此文件。", path, name)
    });
    return;
  }
  const blob = await response.blob();
  const blobFetchMs = Math.max(0.5, Math.round((performance.now() - tFetch0) * 10) / 10);
  const respServerPhases = isDiagnosticsEnabled()
    ? parseServerTimingHeader(response.headers.get("Server-Timing") || "")
    : [];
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
    const coverBase = publicAccess ? path : ("/api/entries/" + id + "/preview");
    const coverUrl = respMediaMeta?.has_thumb ? withQueryParams(coverBase, { thumb: "1", v: hintedVer }) : "";
    mountRichMedia(kind, previewObjectUrl, {
      name,
      entryId: id,
      fileSize: blob.size,
      isLocalMode: localMode,
      mediaKey,
      mediaMeta: respMediaMeta,
      coverUrl,
      authHeaders: options.headers || null,
      publicAccess,
      inMemoryBlob: blob,
      downloadUrl: previewObjectUrl,
      onFail: () => downloadFallback("浏览器无法播放此文件。", previewObjectUrl, name)
    });
    return;
  }
  if (kind === "image") {
    setBodyMediaClass("image");
    const viewer = createImageViewer(previewObjectUrl, {
      alt: name,
      entryId: id || "",
      fileSize: blob.size || byteLength || 0,
      fetchMs: blobFetchMs,
      serverPhases: respServerPhases,
      isLocalMode: localMode,
      translate,
      standalone: true,
      onError: () => {
        viewer.destroy();
        viewer.element.remove();
        downloadFallback("浏览器无法预览此文件，请下载后打开。", previewObjectUrl, name);
      }
    });
    showStatusContainer(false);
    document.body.append(viewer.element);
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
