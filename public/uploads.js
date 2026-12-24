import { clearLocalizedValue, localizeValue } from "./drive-i18n.js";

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

export function uploadFile(path, file, headers, update, translate = null, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error(translate?.("上传已取消。") ?? "上传已取消。"), { aborted: true }));
      return;
    }
    const request = new XMLHttpRequest();
    const onAbort = () => request.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => signal?.removeEventListener("abort", onAbort);

    request.open("POST", path);
    for (const [name, value] of Object.entries(headers)) request.setRequestHeader(name, value);
    request.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    request.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) update(Math.min(100, Math.floor(event.loaded / event.total * 100)));
    });
    request.upload.addEventListener("load", () => update(100));
    request.addEventListener("load", () => {
      cleanup();
      if (request.status >= 200 && request.status < 300) {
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
  function update(percent) {
    const overall = total > 0 ? Math.min(100, Math.round(((index + percent / 100) / total) * 100)) : percent;
    bar.hidden = false;
    bar.value = overall;
    const message = percent === 100
      ? "正在保存（总进度 {overall}%）· {name}"
      : "正在上传 {percent}%（总进度 {overall}%）· {name}";
    localizeValue(label, () => translate(message, { name, percent, overall }));
  }
  update(0);
  panel.hidden = false;
  return update;
}

export function createUploadFeedback(panel, translate, { onCancel = null } = {}) {
  document.querySelector(".upload-toast")?.remove();
  const toast = document.createElement("div");
  toast.className = "upload-toast upload-progress";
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
    cancelBtn.className = "upload-toast-btn";
    localizeValue(cancelBtn, () => translate("取消"));
    cancelBtn.addEventListener("click", () => {
      cancelBtn.disabled = true;
      onCancel();
    });
    actions.append(cancelBtn);
  }

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "upload-toast-btn";
  closeBtn.hidden = true;
  localizeValue(closeBtn, () => translate("关闭"));
  closeBtn.addEventListener("click", () => toast.remove());
  actions.append(closeBtn);

  head.append(label, actions);
  const bar = document.createElement("progress");
  bar.max = 100;
  localizeValue(bar, () => translate("文件上传进度"), "@aria-label");
  localizeValue(label, () => translate("正在准备上传…"));
  toast.append(head, bar);
  document.body.append(toast);

  let finished = false;
  let dismissTimer = 0;

  return {
    progress(file, index, total) {
      const updatePanel = showUploadProgress(panel, file, index, total, translate);
      const updateToast = showUploadProgress(toast, file, index, total, translate);
      return percent => {
        updatePanel(percent);
        updateToast(percent);
      };
    },
    finish(message, error = false) {
      finished = true;
      panel.hidden = bar.hidden = true;
      if (cancelBtn) cancelBtn.hidden = true;
      closeBtn.hidden = false;
      toast.classList.toggle("upload-toast-error", error);
      toast.setAttribute("role", error ? "alert" : "status");
      clearLocalizedValue(label);
      label.textContent = message;
      clearTimeout(dismissTimer);
      if (!error) dismissTimer = setTimeout(() => toast.remove(), 4500);
    },
    close() {
      panel.hidden = true;
      if (!finished) toast.remove();
    }
  };
}
