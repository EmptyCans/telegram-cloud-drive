import { clearLocalizedValue, localizeValue } from "./drive-i18n.js";
import {
  isDiagnosticsEnabled,
  recordBrowserTransferEvent,
  recordBrowserUploadBytes
} from "./diagnostics.js";
import { extractClientUploadMedia } from "../media/media-meta.js";
import { dismissWithMotion, getToastStack } from "./ui-feedback.js";

function stampDefaultClipboardName(file, seq = 0) {
  const match = /^image\.(png|jpe?g|webp|gif|bmp)$/i.exec(file.name || "");
  if (!match) return file;
  const now = new Date();
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`;
  const suffix = seq > 0 ? `-${seq + 1}` : "";
  const nextName = `image-${ts}${suffix}.${match[1].toLowerCase()}`;
  try {
    return new File([file], nextName, { type: file.type, lastModified: file.lastModified });
  } catch {
    return file;
  }
}

export function pastedFiles(event) {
  if (event.target.closest?.("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return [];
  return Array.from(event.clipboardData?.files ?? []).map((file, idx) => stampDefaultClipboardName(file, idx));
}

export async function droppedItems(transfer) {
  async function read(entry, path) {
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      return [{ file, path }];
    }
    if (!entry.isDirectory) return [];
    const directory = [...path, entry.name];
    const items = [{ path: directory }];
    const reader = entry.createReader();
    while (true) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) return items;
      for (const child of batch) items.push(...await read(child, directory));
    }
  }

  const rawItems = transfer.items ? Array.from(transfer.items) : [];
  if (!rawItems.length) {
    return Array.from(transfer.files ?? []).map(file => ({ file, path: [] }));
  }
  const fileItems = rawItems.filter(item => item.kind === "file");
  if (!fileItems.length) return [];
  const tasks = fileItems.map((item) => {
    const entry = item.webkitGetAsEntry?.();
    if (entry) return read(entry, []);
    const file = item.getAsFile?.();
    return file ? [{ file, path: [] }] : [];
  });
  return (await Promise.all(tasks)).flat();
}

export function selectedDirectoryItems(files) {
  return Array.from(files, file => ({ file, path: file.webkitRelativePath.split("/").slice(0, -1) }));
}

export function uploadDirectories(parent, createFolder, resolveExisting = null) {
  const directories = new Map();
  return async function ensurePath(path) {
    let target = parent;
    for (const [depth, name] of path.entries()) {
      const key = JSON.stringify(path.slice(0, depth + 1));
      if (!directories.has(key)) {
        try {
          directories.set(key, await createFolder(name, target));
        } catch (error) {
          if (error?.status === 409 && typeof resolveExisting === "function") {
            const existing = await resolveExisting(name, target);
            if (existing) {
              directories.set(key, existing);
              target = existing;
              continue;
            }
          }
          throw error;
        }
      }
      target = directories.get(key);
    }
    return target;
  };
}

function formatTransferBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB"];
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return (unit === 0 ? Math.round(value) : value.toFixed(value >= 100 ? 0 : 1)) + " " + units[unit];
}

export function uploadFile(path, file, headers, update, translate = null, signal = null, options = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error(translate?.("上传已取消。") ?? "上传已取消。"), { aborted: true }));
      return;
    }
    const transferPollUrl = options?.transferPollUrl || "";
    const request = new XMLHttpRequest();
    let pollStopped = false;
    let pollTimer = 0;
    let pollController = null;
    let lastSampleTime = 0;
    let lastSampleBytes = 0;
    let smoothedBps = 0;
    let receivingPercent = 0;
    let receivingLoaded = 0;
    let receivingTotal = Number(file.size || 0);
    let mtprotoPhaseStarted = false;

    const currentPollInterval = () => (typeof document !== "undefined" && document.visibilityState === "hidden" ? 1000 : 250);

    const onVisibilityChange = () => {
      if (pollStopped || !transferPollUrl) return;
      if (document.visibilityState !== "hidden" && pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = 0;
        schedulePoll(60);
      }
    };
    if (transferPollUrl && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    const stopPolling = () => {
      pollStopped = true;
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = 0;
      }
      pollController?.abort();
      pollController = null;
      if (transferPollUrl && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };

    const onAbort = () => {
      stopPolling();
      if (request.readyState > 0) request.abort();
      else {
        cleanup();
        reject(Object.assign(new Error(translate?.("上传已取消。") ?? "上传已取消。"), { aborted: true }));
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => {
      stopPolling();
      signal?.removeEventListener("abort", onAbort);
    };

    const schedulePoll = (delay = currentPollInterval()) => {
      if (!transferPollUrl || pollStopped) return;
      pollTimer = setTimeout(async () => {
        if (pollStopped) return;
        pollController = new AbortController();
        try {
          const resp = await fetch(transferPollUrl, {
            headers,
            credentials: "same-origin",
            cache: "no-store",
            signal: pollController.signal
          });
          if (resp.ok && !pollStopped) {
            const data = await resp.json().catch(() => null);
            const tx = data?.transfer;
            if (!tx || tx.status === "receiving") {
              update({
                phase: "preparing",
                percent: receivingPercent,
                uploaded: receivingLoaded,
                totalBytes: receivingTotal,
                determinate: receivingPercent > 0
              });
            } else if (tx.status === "uploading") {
              mtprotoPhaseStarted = true;
              const totalBytes = Number(tx.size || file.size || 0);
              const uploaded = Math.max(0, Math.min(totalBytes || Infinity, Number(tx.uploaded || 0)));
              const now = performance.now();
              if (lastSampleTime > 0) {
                const dt = (now - lastSampleTime) / 1000;
                if (uploaded > lastSampleBytes && dt > 0.05) {
                  const inst = (uploaded - lastSampleBytes) / dt;
                  smoothedBps = smoothedBps > 0 ? (smoothedBps * 0.65 + inst * 0.35) : inst;
                  lastSampleTime = now;
                  lastSampleBytes = uploaded;
                } else if (uploaded === lastSampleBytes && dt >= 1.5) {
                  smoothedBps = dt >= 3 || smoothedBps < 1024 ? 0 : smoothedBps * 0.35;
                  lastSampleTime = now;
                }
              } else if (uploaded > 0) {
                lastSampleTime = now;
                lastSampleBytes = uploaded;
              }
              const percent = totalBytes > 0 ? Math.min(99, Math.floor((uploaded / totalBytes) * 100)) : 0;
              update({ phase: "uploading", percent, uploaded, totalBytes, speedBps: smoothedBps });
            } else if (tx.status === "registering" || tx.status === "done") {
              mtprotoPhaseStarted = true;
              const totalBytes = Number(tx.size || file.size || 0);
              update({ phase: "saving", percent: 100, uploaded: totalBytes, totalBytes, speedBps: 0 });
            }
          }
        } catch {}
        if (!pollStopped) schedulePoll(currentPollInterval());
      }, delay);
    };

    void (async () => {
      let mediaHeaders = null;
      if (!options?.skipMediaProbe && !headers?.["X-Media-Meta"]) {
        const extracted = await extractClientUploadMedia(file, signal);
        if (extracted?.metaHeader) {
          mediaHeaders = { "X-Media-Meta": extracted.metaHeader };
          if (extracted.thumbBase64) mediaHeaders["X-Media-Thumb"] = extracted.thumbBase64;
        }
      }
      if (signal?.aborted) return;

      const uploadStartedAt = performance.now();
      let prevBrowserUploaded = 0;
      request.open("POST", path);
      if (options?.withCredentials) request.withCredentials = true;
      const mergedHeaders = {
        ...(headers ?? {}),
        ...(mediaHeaders ?? {}),
        ...(isDiagnosticsEnabled() ? { "X-TCD-Debug": "1" } : {})
      };
      for (const [name, value] of Object.entries(mergedHeaders)) {
        if (value) request.setRequestHeader(name, value);
      }
      request.setRequestHeader("Content-Type", file.type || "application/octet-stream");
      if (transferPollUrl) {
        request.upload.addEventListener("progress", (event) => {
          if (!event.lengthComputable || mtprotoPhaseStarted || pollStopped) return;
          receivingLoaded = event.loaded;
          receivingTotal = event.total || Number(file.size || 0);
          receivingPercent = Math.min(99, Math.floor((event.loaded / event.total) * 100));
          update({
            phase: "preparing",
            percent: receivingPercent,
            uploaded: receivingLoaded,
            totalBytes: receivingTotal,
            determinate: true
          });
        });
        update({ phase: "preparing", percent: 0 });
        schedulePoll(120);
      } else {
        request.upload.addEventListener("progress", (event) => {
          if (event.lengthComputable) {
            const delta = event.loaded - prevBrowserUploaded;
            if (delta > 0) {
              prevBrowserUploaded = event.loaded;
              recordBrowserUploadBytes(delta);
            }
            update(Math.min(100, Math.floor(event.loaded / event.total * 100)));
          }
        });
        request.upload.addEventListener("load", () => update(100));
      }
      request.addEventListener("load", () => {
        cleanup();
        const totalDurMs = performance.now() - uploadStartedAt;
        if (!transferPollUrl && isDiagnosticsEnabled()) {
          const rem = Number(file.size || 0) - prevBrowserUploaded;
          if (rem > 0 && request.status >= 200 && request.status < 300) {
            recordBrowserUploadBytes(rem);
          }
          let stHdr = "";
          try { stHdr = request.getResponseHeader("Server-Timing") || ""; } catch {}
          recordBrowserTransferEvent({
            kind: "upload",
            level: request.status >= 400 ? "error" : "info",
            name: file.name || "",
            size: Number(file.size || 0),
            status: request.status,
            durMs: totalDurMs,
            serverTimingHeader: stHdr,
            detail: request.status >= 400 ? (request.response?.error || `HTTP ${request.status}`) : ""
          });
        }
        if (request.status >= 200 && request.status < 300) {
          update(transferPollUrl ? { phase: "saving", percent: 100 } : 100);
          resolve(request.response);
          return;
        }
        const serverError = request.response?.error;
        const message = serverError
          ? (translate ? translate(serverError) : serverError)
          : (translate ? translate("上传失败（{status}）", { status: request.status }) : "上传失败（" + request.status + "）");
        reject(Object.assign(new Error(message), { status: request.status }));
      });
      request.addEventListener("error", () => {
        cleanup();
        if (!transferPollUrl && isDiagnosticsEnabled()) {
          recordBrowserTransferEvent({
            kind: "upload",
            level: "error",
            name: file.name || "",
            size: Number(file.size || 0),
            status: 0,
            durMs: performance.now() - uploadStartedAt,
            detail: "network_error"
          });
        }
        reject(new Error(translate?.("网络连接失败，请重试。") ?? "网络连接失败，请重试。"));
      });
      request.addEventListener("abort", () => {
        cleanup();
        reject(Object.assign(new Error(translate?.("上传已取消。") ?? "上传已取消。"), { aborted: true }));
      });
      request.responseType = "json";
      request.send(file);
    })();
  });
}

function showUploadProgress(panel, file, index, total, translate) {
  const label = panel.querySelector("span");
  const bar = panel.querySelector("progress");
  const name = (index + 1) + "/" + total + " · " + file.name;
  function update(progress) {
    const state = typeof progress === "object" && progress !== null
      ? progress
      : { phase: progress === 100 ? "saving" : "uploading", percent: Number(progress) || 0 };
    const percent = Math.max(0, Math.min(100, Number(state.percent) || 0));
    const overall = total > 0 ? Math.min(100, Math.round(((index + percent / 100) / total) * 100)) : percent;
    bar.hidden = false;
    if (state.phase === "preparing") {
      if (state.determinate) {
        bar.value = overall;
      } else if (total <= 1) {
        bar.removeAttribute("value");
      } else {
        bar.value = Math.min(100, Math.round((index / total) * 100));
      }
      const msgKey = total > 1 ? "正在准备上传（总进度 {overall}%）· {name}" : "正在准备上传 · {name}";
      localizeValue(label, () => translate(msgKey, { name, overall }));
      return;
    }
    bar.value = overall;
    if (state.phase === "saving" || percent === 100) {
      localizeValue(label, () => translate("正在保存（总进度 {overall}%）· {name}", { name, percent: 100, overall }));
      return;
    }
    if (state.totalBytes > 0) {
      const uploadedText = formatTransferBytes(state.uploaded || 0);
      const sizeText = formatTransferBytes(state.totalBytes);
      const detail = state.speedBps > 0
        ? `${uploadedText}/${sizeText} · ${formatTransferBytes(state.speedBps)}/s`
        : `${uploadedText}/${sizeText}`;
      const msgKey = total > 1
        ? "正在上传 {percent}%（{detail} · 总进度 {overall}%）· {name}"
        : "正在上传 {percent}%（{detail}）· {name}";
      localizeValue(label, () => translate(msgKey, { name, percent, detail, overall }));
      return;
    }
    localizeValue(label, () => translate("正在上传 {percent}%（总进度 {overall}%）· {name}", { name, percent, overall }));
  }
  update(0);
  if (panel) panel.hidden = false;
  return update;
}

export function createUploadFeedback(panel, translate, { onCancel = null } = {}) {
  document.querySelector(".upload-toast")?.remove();
  const toast = document.createElement("div");
  toast.className = "upload-toast upload-progress is-info";
  toast.setAttribute("role", "status");
  toast.setAttribute("aria-live", "polite");

  const head = document.createElement("div");
  head.className = "upload-toast-head";
  const label = document.createElement("span");
  const actions = document.createElement("div");
  actions.className = "upload-toast-actions";

  let cancelBtn = null;
  if (onCancel) {
    cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "app-toast-action";
    localizeValue(cancelBtn, () => translate("取消"));
    cancelBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      cancelBtn.disabled = true;
      onCancel();
    });
    actions.append(cancelBtn);
  }

  head.append(label);
  if (actions.childElementCount) head.append(actions);
  const bar = document.createElement("progress");
  bar.max = 100;
  localizeValue(bar, () => translate("文件上传进度"), "@aria-label");
  localizeValue(label, () => translate("正在准备上传…"));
  toast.append(head, bar);
  getToastStack("bottom-right", translate).append(toast);

  let finished = false;

  return {
    progress(file, index, total) {
      const updatePanel = panel ? showUploadProgress(panel, file, index, total, translate) : null;
      const updateToast = showUploadProgress(toast, file, index, total, translate);
      return percent => {
        updatePanel?.(percent);
        updateToast(percent);
      };
    },
    finish(message = "", isError = false) {
      finished = true;
      if (panel) panel.hidden = true;
      bar.hidden = true;
      if (cancelBtn) cancelBtn.hidden = true;
      if (isError && message) {
        clearLocalizedValue(label);
        label.textContent = message;
        toast.classList.remove("is-info");
        toast.classList.add("is-error");
        setTimeout(() => dismissWithMotion(toast), 3600);
        return;
      }
      dismissWithMotion(toast);
    },
    close() {
      if (panel) panel.hidden = true;
      if (!finished) dismissWithMotion(toast);
    }
  };
}
