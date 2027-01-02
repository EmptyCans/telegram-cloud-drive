import { localizeValue, translate } from "../core/drive-i18n.js";
import {
  createUploadFeedback,
  droppedItems,
  pastedFiles,
  selectedDirectoryItems,
  uploadDirectories,
  uploadFile
} from "../core/uploads.js";
import {
  bindWebpToggle,
  compressImageForUpload,
  copyLinkText,
  isHostableImageFile,
  isHostableMediaFile
} from "../core/image-bed.js";
import { bindAddDock } from "../core/ui-feedback.js";

export function initTransferQueue(ctx) {
  const {
    $,
    MiB,
    state,
    commands,
    notice,
    effectiveUploadLimitMiB,
    currentFolder,
    isImageHostFolder,
    api,
    action,
    localizedButton,
    loggedOut
  } = ctx;

  const directoryInput = $("directory-input");
  const shouldCompressWebp = bindWebpToggle($("admin-webp"));
  const addDock = bindAddDock($("admin-add-wrap"), $("admin-add-trigger"), $("admin-add-menu"), {
    translate,
    maxUploadMiB: effectiveUploadLimitMiB(isImageHostFolder(currentFolder())),
    onPickFiles: () => pickUpload("files"),
    onPickDirectory: () => pickUpload("directory"),
    onSaveNote: async (file) => (await upload([file])) > 0
  });

  function renderImageResults() {
    const panel = $("admin-image-results");
    const list = $("admin-image-results-list");
    if (!panel || !list) return;
    panel.hidden = state.recentImageResults.length === 0;
    if (!state.recentImageResults.length) {
      list.replaceChildren();
      return;
    }
    localizeValue($("admin-image-results-title"), () => translate("图床外链（{count}）", { count: state.recentImageResults.length }));
    list.replaceChildren(...state.recentImageResults.map((item) => {
      const li = document.createElement("li");
      li.className = "row image-result-row";
      const name = document.createElement("span");
      name.className = "image-result-name";
      name.textContent = item.name;
      const urlInput = document.createElement("input");
      urlInput.type = "text";
      urlInput.readOnly = true;
      urlInput.value = item.url;
      urlInput.addEventListener("click", () => urlInput.select());
      const copyUrl = localizedButton("复制直链", () => copyLinkText(item.url, (msg) => notice(msg), "已复制图片直链"));
      const copyMd = localizedButton("复制 Markdown", () => copyLinkText(item.markdown, (msg) => notice(msg), "已复制 Markdown 外链"));
      li.append(name, urlInput, copyUrl, copyMd);
      return li;
    }));
  }

  function pickUpload(kind, parent = undefined) {
    state.pendingUploadParent = parent;
    const input = kind === "directory" ? directoryInput : $("file-input");
    input.click();
  }

  function upload(files, parent = currentFolder()) {
    if (files.length) return uploadItems(files.map((file) => ({ file, path: [] })), parent);
  }

  function setUploadBusy(busy) {
    state.uploading = busy;
    addDock.setBusy(busy);
    $("new-folder").disabled = $("choose-directory").disabled = busy;
    $("admin-webp").disabled = $("admin-image-subpath").disabled = $("admin-image-tags").disabled = busy;
  }

  async function uploadItems(items, parent = currentFolder()) {
    if (!state.authenticated) return 0;
    if (state.uploading) {
      notice(translate("正在上传其他文件，请等待当前批次完成。"), "warning");
      return 0;
    }
    const resolvedItems = await items;
    if (!resolvedItems?.length) return 0;
    const inImageHost = isImageHostFolder(parent);
    const subpath = inImageHost && parent === currentFolder() ? $("admin-image-subpath").value.trim() : "";
    const uploadTags = inImageHost && parent === currentFolder() ? $("admin-image-tags").value.trim() : "";
    setUploadBusy(true);
    state.uploadAbort = new AbortController();
    const failures = [];
    const uploadedLinks = [];
    const uploadedEntries = [];
    let completed = 0;
    let created = 0;
    let index = 0;
    const feedback = createUploadFeedback(null, translate, {
      onCancel: () => state.uploadAbort?.abort()
    });
    const findExistingChildFolder = async (name, target) => {
      const wantParent = target || null;
      const matchInIndex = () => {
        for (const folder of state.folderIndex.values()) {
          if ((folder.parent_id ?? null) === wantParent && folder.name === name) return folder.id;
        }
        return null;
      };
      const cached = matchInIndex();
      if (cached) return cached;
      await commands.loadFolderTree();
      return matchInIndex();
    };
    const ensurePath = uploadDirectories(
      parent,
      async (name, target) => {
        const { id } = await api("/api/folders", { method: "POST", json: { name, parent: target || null } });
        created += 1;
        return id;
      },
      findExistingChildFolder
    );
    try {
      const total = resolvedItems.filter((item) => item.file).length;
      for (let { file, path } of resolvedItems) {
        if (state.uploadAbort.signal.aborted) break;
        try {
          if (!file) {
            await ensurePath(path);
            continue;
          }
          if (inImageHost && !isHostableMediaFile(file)) {
            throw new Error(translate("图床目录仅支持上传图片、音视频或配套字幕歌词文件"));
          }
          if (inImageHost && isHostableImageFile(file) && file.size <= 80 * MiB) {
            file = await compressImageForUpload(file, shouldCompressWebp());
          }
          const position = index++;
          const maxLimitMiB = effectiveUploadLimitMiB(inImageHost);
          if (!file.size || file.size > maxLimitMiB * MiB) {
            throw new Error(translate("文件必须大于 0 字节且不超过 {limit} MiB", { limit: maxLimitMiB }));
          }
          const target = await ensurePath(path);
          const params = new URLSearchParams({ parent: target, name: file.name });
          if (!path.length && subpath) params.set("subpath", subpath);
          if (uploadTags) params.set("tags", uploadTags);
          let uploadOpts = { withCredentials: true };
          if (state.isLocalClient) {
            const txId = typeof crypto?.randomUUID === "function"
              ? crypto.randomUUID()
              : `tx-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
            params.set("tx_id", txId);
            uploadOpts = { withCredentials: true, transferPollUrl: "/api/local/transfers?id=" + encodeURIComponent(txId) };
          }
          const updateProgress = feedback.progress(file, position, total);
          const uploadHeaders = state.token ? { Authorization: "Bearer " + state.token } : {};
          const payload = await uploadFile("/api/upload?" + params, file, uploadHeaders, updateProgress, translate, state.uploadAbort.signal, uploadOpts);
          if (payload?.created_folders) created += payload.created_folders;
          if (payload?.id) {
            uploadedEntries.push({
              id: payload.id,
              parent_id: payload.parent_id ?? (target || null),
              kind: "file",
              name: payload.name || file.name,
              mime: payload.mime || file.type || "",
              size: Number.isFinite(payload.size) ? payload.size : file.size,
              storage_mode: payload.storage_mode || (state.isLocalClient && file.size > 20 * MiB ? "mtproto" : "direct"),
              storage_meta: payload.storage_meta || null,
              sync_seq: Number(payload.sync_seq || 1),
              tags: Array.isArray(payload.tags) ? payload.tags : [],
              created_at: payload.created_at || new Date().toISOString()
            });
          }
          if (payload?.url) {
            uploadedLinks.push({
              name: file.name,
              url: payload.url,
              markdown: payload.markdown ?? `![${file.name}](${payload.url})`,
              html: payload.html ?? "",
              bbcode: payload.bbcode ?? ""
            });
          }
          completed += 1;
        } catch (error) {
          if (error.aborted) {
            failures.push(translate("上传已取消。"));
            break;
          }
          if (error.status === 401) {
            if (state.isLocalClient) {
              error = Object.assign(
                new Error(translate("云端管理员密钥无效或已失效，请在「客户端设置」中更新密钥。")),
                { status: 401 }
              );
            } else {
              loggedOut();
            }
          }
          failures.push([...path, ...(file ? [file.name] : [])].join("/") + " · " + error.message);
          if (!state.authenticated) throw error;
        }
      }
      if (uploadedLinks.length) {
        state.recentImageResults = [...uploadedLinks, ...state.recentImageResults].slice(0, 50);
        renderImageResults();
      }
      const summary = [translate("已上传 {done}/{total} 个文件", { done: completed, total })];
      if (created) summary.push(translate("已创建 {count} 个文件夹", { count: created }));
      const uploadLevel = failures.length > 0 && completed === 0 && created === 0
        ? "error"
        : (failures.length > 0 || state.uploadAbort?.signal.aborted ? "warning" : "success");
      notice([...summary, ...failures].join("\n"), uploadLevel);
      feedback.finish();
      try {
        if (created) await commands.loadFolderTree();
        if (uploadedEntries.length) commands.syncPlaylistEntriesAdded?.(uploadedEntries);
        if (completed || created) await commands.refreshFiles();
      } catch (error) {
        notice(error.message, true);
      }
      return completed;
    } catch (error) {
      feedback.finish(error.message, true);
      throw error;
    } finally {
      state.uploadAbort = null;
      feedback.close();
      setUploadBusy(false);
    }
  }

  function showUploadTarget(target) {
    if (state.uploadTarget === target) return;
    state.uploadTarget?.classList.remove("upload-target");
    state.uploadTarget = target;
    state.uploadTarget?.classList.add("upload-target");
  }

  function folderUnderPointer(event) {
    return event.target.closest("[data-upload-parent]");
  }

  $("admin-copy-all-urls")?.addEventListener("click", () => {
    if (!state.recentImageResults.length) return;
    void copyLinkText(state.recentImageResults.map((r) => r.url).join("\n"), (msg) => notice(msg), "已复制全部图片直链");
  });
  $("admin-copy-all-md")?.addEventListener("click", () => {
    if (!state.recentImageResults.length) return;
    void copyLinkText(state.recentImageResults.map((r) => r.markdown).join("\n"), (msg) => notice(msg), "已复制全部 Markdown");
  });
  $("admin-clear-results")?.addEventListener("click", () => {
    state.recentImageResults = [];
    renderImageResults();
  });

  $("choose-directory").hidden = !("webkitdirectory" in directoryInput);
  directoryInput.addEventListener("cancel", () => {
    state.pendingUploadParent = undefined;
  });
  directoryInput.addEventListener("change", action(async () => {
    const target = state.pendingUploadParent;
    state.pendingUploadParent = undefined;
    const items = selectedDirectoryItems(directoryInput.files);
    directoryInput.value = "";
    if (items.length) await uploadItems(items, target);
  }));
  $("file-input").addEventListener("cancel", () => {
    state.pendingUploadParent = undefined;
  });
  $("file-input").addEventListener("change", action(async (event) => {
    const target = state.pendingUploadParent;
    state.pendingUploadParent = undefined;
    const files = Array.from(event.target.files);
    event.target.value = "";
    await upload(files, target);
  }));

  const canAcceptFileUploadGesture = () =>
    !$("manager").hidden && !$("file-view").hidden && !document.querySelector("dialog[open]");

  document.addEventListener("paste", action(async (event) => {
    if (!canAcceptFileUploadGesture()) return;
    const files = pastedFiles(event);
    if (!files.length) return;
    event.preventDefault();
    await upload(files);
  }));

  $("manager").addEventListener("dragover", (event) => {
    if (state.draggedItem || !event.dataTransfer.types.includes("Files")) return;
    if (!canAcceptFileUploadGesture()) {
      showUploadTarget(undefined);
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = state.uploading ? "none" : "copy";
    const target = folderUnderPointer(event) ?? $("drop-zone");
    showUploadTarget(state.uploading ? undefined : target);
  });
  $("manager").addEventListener("dragleave", (event) => {
    if (!$("manager").contains(event.relatedTarget)) showUploadTarget(undefined);
  });
  $("manager").addEventListener("drop", action(async (event) => {
    if (state.draggedItem || !event.dataTransfer.types.includes("Files")) return;
    if (!canAcceptFileUploadGesture()) {
      showUploadTarget(undefined);
      return;
    }
    event.preventDefault();
    showUploadTarget(undefined);
    const parent = folderUnderPointer(event)?.dataset.uploadParent ?? currentFolder();
    if (state.uploading || !state.authenticated) return;
    await uploadItems(droppedItems(event.dataTransfer), parent);
  }));

  Object.assign(commands, {
    pickUpload,
    uploadFiles: upload,
    renderImageResults,
    showUploadTarget,
    openNoteDialog: () => addDock.openNote(),
    setAddDockMaxUploadMiB: (limit) => addDock.setMaxUploadMiB(limit),
    closeAddDock: (opts) => addDock.close(opts)
  });
}
