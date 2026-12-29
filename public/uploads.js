import { clearLocalizedValue, localizeValue } from "./drive-i18n.js";
import { dismissWithMotion, getToastStack } from "./ui-feedback.js";

export function pastedFiles(event) {
  if (event.target.closest?.("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return [];
  return Array.from(event.clipboardData?.files ?? []);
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

  const items = Array.from(transfer.items).filter(item => item.kind === "file");
  const files = Array.from(transfer.files);
  if (!items.length) return files.map(file => ({ file, path: [] }));
  const tasks = items.map((item, index) => {
    const entry = item.webkitGetAsEntry?.();
    if (entry) return read(entry, []);
    const file = item.getAsFile() ?? files[index];
    return file ? [{ file, path: [] }] : [];
  });
  return (await Promise.all(tasks)).flat();
}

export function selectedDirectoryItems(files) {
  return Array.from(files, file => ({ file, path: file.webkitRelativePath.split("/").slice(0, -1) }));
}

export function uploadDirectories(parent, createFolder) {
  const directories = new Map();
  return async function ensurePath(path) {
    let target = parent;
    for (const [depth, name] of path.entries()) {
      const key = JSON.stringify(path.slice(0, depth + 1));
      if (!directories.has(key)) directories.set(key, await createFolder(name, target));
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

    const stopPolling = () => {
      pollStopped = true;
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = 0;
      }
      pollController?.abort();
      pollController = null;
    };

    const onAbort = () => {
      stopPolling();
      request.abort();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => {
      stopPolling();
      signal?.removeEventListener("abort", onAbort);
    };

    const schedulePoll = (delay = 250) => {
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
              update({ phase: "preparing", percent: 0 });
            } else if (tx.status === "uploading") {
              const totalBytes = Number(tx.size || file.size || 0);
              const uploaded = Math.max(0, Math.min(totalBytes || Infinity, Number(tx.uploaded || 0)));
              const now = performance.now();
              if (lastSampleTime > 0 && uploaded > lastSampleBytes) {
                const dt = (now - lastSampleTime) / 1000;
                if (dt > 0.05) {
                  const inst = (uploaded - lastSampleBytes) / dt;
                  smoothedBps = smoothedBps > 0 ? (smoothedBps * 0.65 + inst * 0.35) : inst;
                  lastSampleTime = now;
                  lastSampleBytes = uploaded;
                }
              } else if (lastSampleTime === 0 && uploaded > 0) {
                lastSampleTime = now;
                lastSampleBytes = uploaded;
              }
              const percent = totalBytes > 0 ? Math.min(99, Math.floor((uploaded / totalBytes) * 100)) : 0;
              update({ phase: "uploading", percent, uploaded, totalBytes, speedBps: smoothedBps });
            } else if (tx.status === "registering" || tx.status === "done") {
              const totalBytes = Number(tx.size || file.size || 0);
              update({ phase: "saving", percent: 100, uploaded: totalBytes, totalBytes, speedBps: 0 });
            }
          }
        } catch {}
        if (!pollStopped) schedulePoll(250);
      }, delay);
    };

    request.open("POST", path);
    if (options?.withCredentials) request.withCredentials = true;
    for (const [name, value] of Object.entries(headers ?? {})) {
      if (value) request.setRequestHeader(name, value);
    }
    request.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    if (transferPollUrl) {
      update({ phase: "preparing", percent: 0 });
      schedulePoll(120);
    } else {
      request.upload.addEventListener("progress", (event) => {
        if (event.lengthComputable) update(Math.min(100, Math.floor(event.loaded / event.total * 100)));
      });
      request.upload.addEventListener("load", () => update(100));
    }
    request.addEventListener("load", () => {
      cleanup();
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
      reject(new Error(translate?.("网络连接失败，请重试。") ?? "网络连接失败，请重试。"));
    });
    request.addEventListener("abort", () => {
      cleanup();
      reject(Object.assign(new Error(translate?.("上传已取消。") ?? "上传已取消。"), { aborted: true }));
    });
    request.responseType = "json";
    request.send(file);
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
      if (total <= 1) bar.removeAttribute("value");
      else bar.value = Math.min(100, Math.round((index / total) * 100));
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
    finish() {
      finished = true;
      if (panel) panel.hidden = true;
      bar.hidden = true;
      dismissWithMotion(toast);
    },
    close() {
      if (panel) panel.hidden = true;
      if (!finished) dismissWithMotion(toast);
    }
  };
}
