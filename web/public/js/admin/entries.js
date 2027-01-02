import { createMediaPreview } from "../media/media-preview.js";
import {
  PLAYLIST_LARGE_FOLDER_THRESHOLD,
  isPlayableAudioEntry,
  sortTracksNaturallyByPath
} from "../media/media-playlist.js";
import { isClientOnlyFile, previewType } from "../media/media-types.js";
import { observeCovers } from "../media/media-covers.js";
import {
  encodeMediaMetaHeader,
  formatCompactDuration,
  formatEntryMediaSummary,
  getEntryMediaMeta,
  inferCoverMediaType
} from "../media/media-meta.js";
import { fileIcon } from "../core/file-icons.js";
import { language, localizeValue, translate } from "../core/drive-i18n.js";
import { matchSidecarTracks, splitFileStem } from "../media/media-tracks.js";
import {
  bindListActionsSync,
  createScrollLineBox,
  entryExtension,
  formatEntryDate,
  formatEntryKind,
  formatEntrySize,
  populateDisplayName
} from "../core/entry-format.js";
import { bindViewSwitch } from "../core/view-switch.js";
import { bindImageApiBar, copyLinkText, formatImageLinks } from "../core/image-bed.js";
import {
  bindFilterDrawer,
  bindSidebarTreeToggle,
  choiceDialog,
  confirmAction,
  createCloseIcon,
  createMoreIcon,
  editTagsDialog,
  joinMenuGroups,
  promptInput,
  runVisualRefresh,
  setAlertBox,
  setFieldInvalid
} from "../core/ui-feedback.js";

export function initEntriesModule(ctx) {
  const {
    $,
    MiB,
    pageSize,
    toasts,
    state,
    commands,
    contextMenu,
    closeActiveActionMenu,
    positionFloatingActionMenu,
    attachFloatingActionMenu,
    clearFormValidation,
    notice,
    publicOrigin,
    isWebRestricted,
    localStreamAddress,
    copyLocalStreamAddress,
    copyCloudStreamAddress,
    entryDirectImageUrl,
    currentFolder,
    folderPath,
    isImageHostFolder,
    itemPath,
    folderHash,
    parseWorkspaceHash,
    syncWorkspaceLocation,
    updateUploadLimitText,
    api,
    action,
    button,
    localizedButton
  } = ctx;

  bindFilterDrawer($("admin-filter-toggle"), $("admin-toolbar-filters"));
  let batchScopeFolderId = null;
  let currentFolderHasMore = false;
  let lastKnownHeadSeq = 0;
  let playlistRestoredEpoch = -1;
  let folderEnqueueBusy = false;
  const searchForm = $("search");
  let searchTimer;

  const setAdminSidebarOpen = bindSidebarTreeToggle({
    layout: $("manager"),
    sidebar: $("admin-sidebar"),
    toggle: $("admin-tree-toggle"),
    closeBtn: $("admin-tree-close"),
    storageKey: "cloud-drive-admin-tree-collapsed",
    translate
  });

  const dropZone = $("drop-zone");
  const syncAdminListColumns = bindListActionsSync(
    dropZone,
    $("entries-heading"),
    $("entries"),
    () => !$("entries").classList.contains("entries-grid"),
    ":scope > li > .actions",
    ["复制直链", "下载"]
  );
  const entryDragType = "application/x-cloud-drive-entry";

  bindViewSwitch($("entry-view-switch"), "cloud-drive-entry-view", "list", (view) => {
    const grid = view === "grid";
    closeActiveActionMenu();
    contextMenu.close(false);
    $("entries").classList.toggle("entries-grid", grid);
    $("entries-heading").hidden = grid;
    syncAdminListColumns();
  });

  const updateAdminApiBar = bindImageApiBar($("admin-api-bar"), (msg) => notice(msg));

  function syncSearchScopeUi() {
    const scopeBtn = $("admin-search-scope");
    if (scopeBtn) scopeBtn.setAttribute("aria-pressed", String(state.recursive));
    const input = searchForm.elements.q;
    if (input) {
      const labelKey = () => !state.recursive
        ? translate("搜索当前目录")
        : (!currentFolder() ? translate("全盘搜索文件或目录") : translate("搜索当前目录及子目录"));
      localizeValue(input, labelKey, "placeholder");
      localizeValue(input, labelKey, "@aria-label");
    }
  }

  function resetFilters() {
    clearTimeout(searchTimer);
    state.query = "";
    state.tag = "";
    state.fileType = "";
    state.recursive = false;
    state.page = 0;
    searchForm.elements.q.value = searchForm.elements.tag.value = searchForm.elements.type.value = "";
    syncSearchScopeUi();
  }

  function folderImageApiInfo(folder) {
    if (!folder) return null;
    if (!folder.image_host && !isImageHostFolder(folder.parent_id)) return null;
    return {
      apiUrl: `${publicOrigin()}/api/image/${folder.id}`,
      isPublic: Boolean(folder.share_code && !commands.shareExpired(folder)),
      folderName: folder.name
    };
  }

  function patternMatchesHost(pattern, host) {
    if (pattern === host) return true;
    if (!pattern.startsWith("*.")) return false;
    const suffix = pattern.slice(1);
    return host.length > suffix.length && host.endsWith(suffix);
  }

  function patternCovers(parentPattern, childPattern) {
    if (childPattern.startsWith("*.")) {
      if (!parentPattern.startsWith("*.")) return false;
      return childPattern.slice(1).endsWith(parentPattern.slice(1));
    }
    return patternMatchesHost(parentPattern, childPattern);
  }

  function intersectAllowlists(listA, listB) {
    if (listA === null || listA === undefined) return listB ?? null;
    if (listB === null || listB === undefined) return listA;
    return [...new Set([
      ...listA.filter((a) => listB.some((b) => patternCovers(b, a))),
      ...listB.filter((b) => listA.some((a) => patternCovers(a, b)))
    ])];
  }

  function effectiveFolderAllowlist(id, includeSelf = true) {
    const path = folderPath(id);
    const chain = includeSelf ? path : path.slice(0, -1);
    return chain.reduce((acc, folder) => intersectAllowlists(acc, folder.referer_allowlist ?? null), null);
  }

  function formatAllowlistText(list) {
    if (list === null) return translate("未限制（允许所有外嵌与空 Referer）");
    if (!list.length) return translate("已禁止所有外部网站嵌入");
    return list.join(", ");
  }

  function updateRefererPreview() {
    const previewEl = $("referer-effective-preview");
    if (!previewEl || !state.refererFolder) return;
    const inherited = effectiveFolderAllowlist(state.refererFolder.id, false);
    const inherit = $("referer-inherit").checked;
    const raw = $("referer-allowlist-input").value;
    const parsed = raw.split(/[\s,，;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    const effective = inherit ? inherited : intersectAllowlists(inherited, parsed);
    previewEl.classList.remove("is-danger");
    if (!inherit && Array.isArray(effective) && effective.length === 0) {
      previewEl.classList.add("is-danger");
      setAlertBox(previewEl, translate("警告：当前输入与上级白名单无交集，保存后将禁止所有外部网站嵌入（且拒绝空 Referer）。"), { error: true, toggleHidden: false });
      return;
    }
    previewEl.classList.remove("is-danger");
    previewEl.textContent = translate("保存后实际生效白名单：{list}", { list: formatAllowlistText(effective) });
  }

  function editRefererAllowlist(folder) {
    const target = state.folderIndex.get(folder.id) ?? folder;
    state.refererFolder = target;
    clearFormValidation($("referer-form"), $("referer-form-error"));
    const inherited = effectiveFolderAllowlist(target.id, false);
    localizeValue($("referer-dialog-title"), () => translate("防盗链白名单") + " · " + target.name);
    localizeValue($("referer-inherited-info"), () => translate("上级生效白名单：{list}", { list: formatAllowlistText(inherited) }));
    const inheritCheckbox = $("referer-inherit");
    const input = $("referer-allowlist-input");
    const isInheriting = target.referer_allowlist === null || target.referer_allowlist === undefined;
    inheritCheckbox.checked = isInheriting;
    input.value = Array.isArray(target.referer_allowlist)
      ? target.referer_allowlist.join("\n")
      : (Array.isArray(inherited) ? inherited.join("\n") : "");
    input.disabled = isInheriting;
    updateRefererPreview();
    $("referer-dialog").showModal();
  }

  function imageHostBadge(item) {
    if (item.kind !== "folder") return null;
    const direct = Boolean(item.image_host);
    const inherited = !direct && isImageHostFolder(item.parent_id);
    if (!direct && !inherited) return null;
    const badge = document.createElement("small");
    badge.className = "sharing-badge is-image-host" + (inherited ? " is-inherited" : "");
    localizeValue(badge, () => translate(inherited ? "随目录图床" : "图床"));
    return badge;
  }

  function setImageConfigOpen(open) {
    const configPanel = $("admin-image-config");
    const configToggle = $("admin-image-config-toggle");
    const show = Boolean(open) && !configToggle.hidden;
    configPanel.hidden = !show;
    configToggle.setAttribute("aria-expanded", String(show));
  }

  function updateImageHostToolbar() {
    updateUploadLimitText();
    const activeId = currentFolder();
    const toggle = $("toggle-image-host");
    const configToggle = $("admin-image-config-toggle");
    const fileInput = $("file-input");
    const noteTile = document.querySelector('#admin-add-menu [data-add-kind="note"]');
    if (!activeId) {
      toggle.hidden = true;
      configToggle.hidden = true;
      if (fileInput) fileInput.accept = "";
      if (noteTile) noteTile.hidden = false;
      setImageConfigOpen(false);
      return;
    }
    const folder = state.folderIndex.get(activeId);
    const direct = Boolean(folder?.image_host);
    const inherited = !direct && isImageHostFolder(folder?.parent_id);
    const enabled = direct || inherited;
    if (fileInput) fileInput.accept = enabled ? "image/*,audio/*,video/*,.lrc,.srt,.vtt,.ass,.ssa" : "";
    if (noteTile) noteTile.hidden = enabled;
    toggle.hidden = false;
    toggle.disabled = inherited;
    toggle.setAttribute("aria-pressed", String(enabled));
    localizeValue(toggle, () => translate(inherited ? "随上级图床" : direct ? "关闭图床" : "设为图床"));
    configToggle.hidden = !enabled;
    if (!enabled) {
      setImageConfigOpen(false);
      return;
    }
    if (folder) {
      const apiInfo = folderImageApiInfo(folder);
      updateAdminApiBar(apiInfo);
      const effective = effectiveFolderAllowlist(folder.id, true);
      localizeValue($("admin-image-title"), () => translate(direct ? "图床目录" : "随上级图床目录"));
      localizeValue($("admin-image-hint"), () => effective === null
        ? translate("仅管理员与授权凭证可上传；支持自动建子目录、打标签与白名单防盗链")
        : translate("白名单：{list}", { list: formatAllowlistText(effective) }));
    }
  }

  async function openFolder(folder) {
    const path = folderPath(folder.id);
    state.folders = path.length ? path : [folder];
    state.selectedBatchMap.clear();
    resetFilters();
    setAdminSidebarOpen(false);
    syncWorkspaceLocation(folderHash(currentFolder()));
    await commands.showWorkspaceView({ forceRefresh: true });
  }

  function openFolderInNewTab(folder) {
    const url = location.pathname + location.search + folderHash(folder.id);
    window.open(url, "_blank");
  }

  async function createChildFolder(parentFolder = null) {
    const chain = parentFolder ? folderPath(parentFolder.id) : [];
    const pathPrefix = parentFolder
      ? "/" + (chain.length ? chain.map((f) => f.name) : [parentFolder.name]).join("/") + "/"
      : "/";
    const name = await promptInput({
      title: translate("新建目录"),
      ariaLabel: translate("目录名称"),
      prefix: pathPrefix,
      prefixIcon: "folder",
      placeholder: translate("输入新目录名称"),
      confirmLabel: translate("创建"),
      compact: true,
      validate: (val) => val ? "" : translate("目录名称不能为空。")
    }, translate);
    if (name === null) return;
    const parentId = parentFolder ? parentFolder.id : null;
    await api("/api/folders", { method: "POST", json: { name, parent: parentId } });
    if (parentId) state.expandedFolders.add(parentId);
    const affectsCurrent = currentFolder() === (parentId ?? "");
    if (affectsCurrent) resetFilters();
    await loadFolderTree();
    if (affectsCurrent && !$("file-view").hidden) await refresh();
  }

  async function renameFolderDialog(folder) {
    const parentChain = folderPath(folder.parent_id);
    const pathPrefix = parentChain.length ? "/" + parentChain.map((f) => f.name).join("/") + "/" : "/";
    const next = await promptInput({
      title: translate("重命名"),
      ariaLabel: translate("新名称"),
      prefix: pathPrefix,
      prefixIcon: "folder",
      value: folder.name,
      selectAll: true,
      placeholder: translate("输入新目录名称"),
      confirmLabel: translate("保存"),
      compact: true,
      validate: (val) => val ? "" : translate("名称不能为空。")
    }, translate);
    if (next === null || next === folder.name) return;
    await update(folder, { name: next });
  }

  function buildFolderManageGroups(folder, { onRename = null } = {}) {
    const imageGroup = [];
    const shareGroup = [];
    const organizeGroup = [];
    const dangerGroup = [];

    if (folder.image_host || isImageHostFolder(folder.parent_id)) {
      const info = folderImageApiInfo(state.folderIndex.get(folder.id) ?? folder);
      if (info) {
        imageGroup.push(localizedButton("复制 API", () =>
          copyLinkText(info.apiUrl, (msg) => notice(msg), "已复制图床 API 地址")
        ));
      }
      imageGroup.push(localizedButton("防盗链白名单", () => editRefererAllowlist(folder)));
    }
    imageGroup.push(localizedButton(folder.image_host ? "关闭图床" : "开启图床", async () => {
      const next = !folder.image_host;
      if (!next && folder.allow_upload && folder.share_code && !commands.shareExpired(folder)) {
        const ok = await confirmAction({
          title: "确认降级为普通公开目录？",
          message: translate("警告：关闭图床权限后，当前公开链接将允许所有访客向该目录上传文件与新建子目录。"),
          confirmLabel: translate("确认关闭图床"),
          danger: true
        }, translate);
        if (!ok) return;
      }
      await update(folder, { image_host: next });
      notice(translate(next ? "已开启「{name}」的图床权限" : "已关闭「{name}」的图床权限", { name: folder.name }), next ? "success" : "info");
    }));

    if (folder.share_code) {
      if (!commands.shareExpired(folder)) shareGroup.push(localizedButton("复制链接", () => commands.copyShare(folder)));
      shareGroup.push(
        localizedButton("修改有效期", () => commands.editShare(folder)),
        localizedButton("撤销链接", () => commands.revokeShare(folder))
      );
    } else {
      shareGroup.push(localizedButton("公开文件夹", () => commands.editShare(folder)));
    }

    if (onRename) organizeGroup.push(localizedButton("重命名", onRename));
    organizeGroup.push(
      localizedButton("移动到…", () => openMoveDialog([folder])),
      localizedButton("标签", async () => {
        const nextTags = await editTagsDialog({
          title: translate("标签") + " · " + folder.name,
          tags: folder.tags ?? []
        }, translate);
        if (nextTags !== null) await update(folder, { tags: nextTags });
      })
    );

    const delBtn = localizedButton("删除", async () => {
      const ok = await confirmAction({
        title: "确定永久删除？",
        message: translate("删除此目录及所有子项目，并尝试同步删除原始消息？"),
        warning: translate("此操作不可撤销。除云盘目录与索引外，相关公开链接与图床直链也会失效，并尝试清理 Telegram 原始消息。"),
        confirmLabel: translate("永久删除"),
        danger: true
      }, translate);
      if (!ok) return;
      await remove(folder);
    });
    delBtn.className = "danger";
    dangerGroup.push(delBtn);

    return [imageGroup, shareGroup, organizeGroup, dangerGroup];
  }

  function buildEntryContextItems(item, { openPreview = null, onRename = null } = {}) {
    const folder = item.kind === "folder";
    if (folder) {
      const primaryGroup = [
        localizedButton("打开", () => openFolder(item)),
        localizedButton("在新标签页打开", () => openFolderInNewTab(item)),
        localizedButton("新建文件夹", () => createChildFolder(item))
      ];
      const playlistGroup = [
        localizedButton("播放全部音频", () => void enqueueAdminFolderAudio(item, { replace: true })),
        localizedButton("加入播放列表", () => void enqueueAdminFolderAudio(item, { replace: false }))
      ];
      return joinMenuGroups([primaryGroup, playlistGroup, ...buildFolderManageGroups(item, { onRename })]);
    }

    const webRestricted = isWebRestricted(item);
    const playableAudio = !webRestricted && isPlayableAudioEntry(item, { isLocalMode: state.isLocalClient });
    const inImageHost = isImageHostFolder(item.parent_id);
    const directUrl = inImageHost ? entryDirectImageUrl(item) : null;
    const type = previewType(item);
    const primaryGroup = [];
    const imageGroup = [];
    const shareGroup = [];
    const organizeGroup = [];
    const dangerGroup = [];

    if (webRestricted) {
      if (openPreview) primaryGroup.push(localizedButton("查看说明", openPreview));
    } else {
      if (openPreview) primaryGroup.push(localizedButton("预览", openPreview));
      if (playableAudio) {
        primaryGroup.push(
          localizedButton("下一首播放", () => void playAdminTrackNext(item)),
          localizedButton("加入播放列表", () => void enqueueAdminSingleTrack(item))
        );
      }
      if (type) primaryGroup.push(localizedButton("在新标签页查看", () => commands.openPreviewTab(item)));
      primaryGroup.push(localizedButton("下载", () => download(item)));
      if (/^(video|audio)\//.test(type ?? "")) {
        if (state.isLocalClient) {
          primaryGroup.push(localizedButton("复制流地址", () => copyLocalStreamAddress(item)));
        } else {
          primaryGroup.push(localizedButton("复制临时流地址", () => copyCloudStreamAddress(item)));
        }
      }
    }
    if (directUrl) {
      const links = formatImageLinks(directUrl, item.name, item.mime || type);
      imageGroup.push(
        localizedButton("复制直链", () => copyLinkText(directUrl, (msg) => notice(msg))),
        localizedButton("复制 Markdown", () => copyLinkText(links.markdown, (msg) => notice(msg), "已复制 Markdown 外链")),
        localizedButton("复制 HTML", () => copyLinkText(links.html, (msg) => notice(msg), "已复制 HTML 外链")),
        localizedButton("复制 BBCode", () => copyLinkText(links.bbcode, (msg) => notice(msg), "已复制 BBCode 外链")),
        localizedButton(item.image_blocked ? "恢复外链" : "阻断外链", async () => {
          const next = !item.image_blocked;
          if (next) {
            const ok = await confirmAction({
              title: "确定阻断外链？",
              message: translate("阻断后该图片的 /i/ 直链将立即返回 403，外部引用文章中的图片将无法加载（可随时恢复）。"),
              confirmLabel: translate("阻断外链"),
              danger: true
            }, translate);
            if (!ok) return;
          }
          await update(item, { image_blocked: next });
          notice(translate(next ? "已阻断「{name}」的外链访问" : "已恢复「{name}」的外链访问", { name: item.name }), next ? "info" : "success");
        }),
        localizedButton("重置短码", async () => {
          const ok = await confirmAction({
            title: "重置短码",
            message: translate("重置「{name}」的图床短码？旧外链将立即失效并清零访问统计。", { name: item.name }),
            confirmLabel: translate("重置短码"),
            danger: true
          }, translate);
          if (!ok) return;
          const res = await update(item, { reset_image_code: true });
          if (res?.url) await copyLinkText(res.url, (msg) => notice(msg), "已重置图床短码并复制新直链");
        })
      );
    }

    if (item.share_code) {
      if (!commands.shareExpired(item)) shareGroup.push(localizedButton("复制链接", () => commands.copyShare(item)));
      shareGroup.push(
        localizedButton("修改有效期", () => commands.editShare(item)),
        localizedButton("撤销链接", () => commands.revokeShare(item))
      );
    } else {
      shareGroup.push(localizedButton("分享", () => commands.editShare(item)));
    }

    if (onRename) organizeGroup.push(localizedButton("重命名", onRename));
    organizeGroup.push(
      localizedButton("移动到…", () => openMoveDialog([item])),
      localizedButton("标签", async () => {
        const nextTags = await editTagsDialog({
          title: translate("标签") + " · " + item.name,
          tags: item.tags ?? []
        }, translate);
        if (nextTags !== null) await update(item, { tags: nextTags });
      })
    );

    const delBtn = localizedButton("删除", async () => {
      const ok = await confirmAction({
        title: "确定永久删除？",
        message: translate("删除此文件、撤销分享链接，并尝试同步删除原始消息？"),
        warning: translate("此操作不可撤销。除云盘目录与索引外，相关公开链接与图床直链也会失效，并尝试清理 Telegram 原始消息。"),
        confirmLabel: translate("永久删除"),
        danger: true
      }, translate);
      if (!ok) return;
      await remove(item);
    });
    delBtn.className = "danger";
    dangerGroup.push(delBtn);

    return joinMenuGroups([primaryGroup, imageGroup, shareGroup, organizeGroup, dangerGroup]);
  }

  function buildBlankAreaContextItems(folder = null, { fromTree = false } = {}) {
    const targetParent = folder ? folder.id : "";
    const addGroup = [];
    const uploadFilesBtn = localizedButton("上传文件", () => commands.pickUpload("files", targetParent));
    uploadFilesBtn.disabled = state.uploading;
    addGroup.push(uploadFilesBtn);
    if (!$("choose-directory").hidden) {
      const uploadDirBtn = localizedButton("上传文件夹", () => commands.pickUpload("directory", targetParent));
      uploadDirBtn.disabled = state.uploading;
      addGroup.push(uploadDirBtn);
    }
    if ((!fromTree || (!currentFolder() && !$("file-view").hidden)) && !isImageHostFolder(targetParent)) {
      const noteBtn = localizedButton("文本便签", () => commands.openNoteDialog());
      noteBtn.disabled = state.uploading;
      addGroup.push(noteBtn);
    }
    const mkdirBtn = localizedButton("新建文件夹", () => createChildFolder(folder));
    mkdirBtn.disabled = state.uploading;
    addGroup.push(mkdirBtn);

    const targetScope = folder || { id: "", name: "/" };
    const hasFilter = !fromTree && Boolean(state.query || state.tag);
    const scopeOpts = hasFilter
      ? { query: state.query, tag: state.tag, recursive: state.isRecursiveResults }
      : { recursive: true };
    const playlistGroup = [
      localizedButton("播放全部音频", () => void enqueueAdminFolderAudio(targetScope, { replace: true, ...scopeOpts })),
      localizedButton("加入播放列表", () => void enqueueAdminFolderAudio(targetScope, { replace: false, ...scopeOpts }))
    ];

    const navGroup = [];
    if (fromTree && (currentFolder() || $("file-view").hidden)) {
      navGroup.push(localizedButton("返回根目录", () => commands.goRoot()));
    }
    navGroup.push(localizedButton("刷新", () => refreshFilesWithFeedback()));

    if (!folder) return joinMenuGroups([addGroup, playlistGroup, navGroup]);
    return joinMenuGroups([addGroup, playlistGroup, navGroup, ...buildFolderManageGroups(folder, { onRename: () => renameFolderDialog(folder) })]);
  }

  function refreshFilesWithFeedback() {
    const onFiles = !$("file-view").hidden;
    return runVisualRefresh({
      surfaces: onFiles ? [$("drop-zone"), $("admin-sidebar")] : [$("admin-sidebar")],
      content: onFiles ? [$("entries"), $("empty"), $("folder-tree")] : [$("folder-tree")],
      reveal: () => (onFiles ? [$("entries"), $("folder-tree")] : [$("folder-tree")]),
      revealBlocks: () => (onFiles ? [$("empty")] : []),
      task: async () => {
        if (state.isLocalClient) {
          await api("/api/local/sync", { method: "POST" }).catch(() => {});
        }
        return onFiles ? refresh(null, loadFolderTree()) : loadFolderTree();
      },
      onSuccess: () => toasts.show(translate("已刷新"), { level: "info", duration: 1600 })
    });
  }

  function setBranchExpanded(toggle, branch, id, expanded) {
    toggle.setAttribute("aria-expanded", String(expanded));
    branch.hidden = !expanded;
    if (expanded) state.expandedFolders.add(id);
    else state.expandedFolders.delete(id);
  }

  async function loadFolderTree() {
    const { folders: items } = await api("/api/folders");
    if (!state.authenticated) return;
    const previousTrail = [...state.folders];
    state.folderIndex = new Map(items.map((folder) => [folder.id, { ...folder, kind: "folder" }]));
    const survivingId = [...previousTrail].reverse().find((folder) => state.folderIndex.has(folder.id))?.id ?? "";
    state.folders = survivingId ? folderPath(survivingId) : [];
    if (parseWorkspaceHash().view === "files" && state.filesLoaded) {
      syncWorkspaceLocation(folderHash(currentFolder()), { replace: true });
    }
    const children = new Map();
    for (const folder of state.folderIndex.values()) {
      if (!children.has(folder.parent_id)) children.set(folder.parent_id, []);
      children.get(folder.parent_id).push(folder);
    }
    function renderBranch(parent) {
      return (children.get(parent) ?? []).map((folder) => {
        const item = document.createElement("li");
        const row = document.createElement("div");
        row.className = "tree-row";
        row.dataset.uploadParent = folder.id;
        const open = button("", () => openFolder(folder));
        open.className = "tree-folder";
        open.title = folder.name;
        open.dataset.folderId = folder.id;
        const name = document.createElement("span");
        name.className = "tree-folder-name";
        name.textContent = folder.name;
        const icon = document.createElement("span");
        icon.className = "icon icon-folder";
        icon.setAttribute("aria-hidden", "true");
        open.append(icon, name);
        const directImg = Boolean(folder.image_host);
        const inheritedImg = !directImg && isImageHostFolder(folder.parent_id);
        if (directImg || inheritedImg) {
          const imgBadge = document.createElement("small");
          imgBadge.className = "sharing-badge is-image-host" + (inheritedImg ? " is-inherited" : "");
          localizeValue(imgBadge, () => translate(inheritedImg ? "随目录图床" : "图床"), "title");
          open.append(imgBadge);
        }
        const badge = commands.sharingBadge(folder);
        if (badge) {
          localizeValue(badge, () => badge.textContent, "title");
          open.append(badge);
        }
        moveTarget(row, folder.id, folder.name);
        row.addEventListener("contextmenu", (event) => {
          contextMenu.open(event, buildEntryContextItems(folder, { onRename: () => renameFolderDialog(folder) }), row);
        });
        item.append(row);
        if (children.has(folder.id)) {
          const branch = document.createElement("ul");
          branch.className = "folder-tree";
          branch.append(...renderBranch(folder.id));
          const toggle = button("", () => setBranchExpanded(toggle, branch, folder.id, branch.hidden));
          toggle.className = "tree-toggle";
          localizeValue(toggle, () => translate("{name}的子目录", { name: folder.name }), "@aria-label");
          setBranchExpanded(toggle, branch, folder.id, state.expandedFolders.has(folder.id));
          row.append(toggle);
          item.append(branch);
        }
        row.append(open);
        return item;
      });
    }
    $("folder-tree").replaceChildren(...renderBranch(null));
    selectTreeFolder();
    updateImageHostToolbar();
    preview?.reconcileScopeAndFolderLabels?.();
  }

  function selectTreeFolder() {
    const active = currentFolder();
    const openParents = new Set(state.folders.slice(0, -1).map(({ id }) => id));
    for (const entry of $("folder-tree").querySelectorAll(".tree-folder")) {
      if (entry.dataset.folderId === active) entry.setAttribute("aria-current", "location");
      else entry.removeAttribute("aria-current");
      const row = entry.parentElement;
      const toggle = row.querySelector(".tree-toggle");
      if (toggle && openParents.has(entry.dataset.folderId)) {
        setBranchExpanded(toggle, row.nextElementSibling, entry.dataset.folderId, true);
      }
    }
  }

  function moveTarget(element, parent, label, { ignoreClosest = "" } = {}) {
    const canDrop = (event) => state.draggedItem && event.dataTransfer.types.includes(entryDragType) &&
      state.draggedItem.id !== parent && state.draggedItem.parent_id !== parent &&
      (!ignoreClosest || !event.target.closest(ignoreClosest));
    element.addEventListener("dragover", (event) => {
      if (!canDrop(event)) {
        element.classList.remove("move-target");
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      element.classList.add("move-target");
    });
    element.addEventListener("dragleave", (event) => {
      if (!element.contains(event.relatedTarget)) element.classList.remove("move-target");
    });
    element.addEventListener("drop", action(async (event) => {
      if (!canDrop(event)) return;
      event.preventDefault();
      event.stopPropagation();
      element.classList.remove("move-target");
      const item = state.draggedItem;
      if (event.dataTransfer.getData(entryDragType) !== item.id) return;
      await api(itemPath(item), { method: "PATCH", json: { parent } });
      const isMovedFolder = item.kind === "folder" || state.folderIndex.has(item.id);
      if (isMovedFolder) {
        await loadFolderTree();
      } else {
        preview.syncEntriesMoved({ entries: [item], targetParentId: parent ?? null });
      }
      notice(translate("已将「{name}」移到「{folder}」", { name: item.name, folder: label }));
      await refresh();
    }));
  }

  async function update(item, data) {
    const result = await api(itemPath(item), { method: "PATCH", json: data });
    const isFolder = item.kind === "folder" || state.folderIndex.has(item.id);
    if (isFolder && (data.name !== undefined || data.tags !== undefined || data.share !== undefined || data.duration !== undefined || data.allow_upload !== undefined || data.image_host !== undefined || data.referer_allowlist !== undefined || data.parent !== undefined)) {
      await loadFolderTree();
    }
    if (!isFolder && data.parent !== undefined) {
      preview.syncEntriesMoved({ entries: [item], targetParentId: data.parent ?? null });
    } else if (!isFolder && (data.name !== undefined || data.tags !== undefined)) {
      preview.syncEntriesUpdated([{
        ...item,
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.tags !== undefined ? { tags: data.tags } : {})
      }]);
    }
    await refresh();
    return result;
  }

  function renameInline(item, title) {
    if (title.hidden) return;
    const row = title.closest("li");
    const dot = item.name.lastIndexOf(".");
    const suffix = item.kind === "file" && dot > 0 && dot < item.name.length - 1 ? item.name.slice(dot) : "";
    const wrap = document.createElement("div");
    wrap.className = "rename-wrap";
    const editor = document.createElement("div");
    editor.className = "rename-editor";
    const input = document.createElement("input");
    input.type = "text";
    input.className = "rename-input";
    input.value = suffix ? item.name.slice(0, -suffix.length) : item.name;
    input.maxLength = Math.max(1, 180 - suffix.length);
    localizeValue(input, () => translate("新名称"), "@aria-label");
    editor.append(input);
    if (suffix) {
      const extension = document.createElement("span");
      extension.className = "rename-suffix";
      extension.textContent = suffix;
      editor.append(extension);
    }
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "rename-cancel";
    cancelBtn.append(createCloseIcon(13));
    localizeValue(cancelBtn, () => translate("取消"), "@aria-label");
    editor.append(cancelBtn);

    const errorLine = document.createElement("span");
    errorLine.className = "rename-error";
    errorLine.hidden = true;
    wrap.append(editor, errorLine);

    let lastFailedValue = null;

    function close(restoreFocus = false) {
      input.removeEventListener("blur", save);
      wrap.remove();
      title.hidden = false;
      row.draggable = true;
      if (restoreFocus) title.focus();
    }

    editor.addEventListener("mousedown", (event) => {
      if (event.target === input || event.target.closest(".rename-cancel")) return;
      event.preventDefault();
      input.focus();
    });

    cancelBtn.addEventListener("mousedown", (event) => {
      event.preventDefault();
      close(true);
    });

    async function save() {
      if (input.readOnly || !wrap.isConnected) return;
      const base = input.value.trim();
      const candidate = base + suffix;
      if (!base || candidate === item.name || (lastFailedValue !== null && candidate === lastFailedValue)) {
        close(document.activeElement === input);
        return;
      }
      input.readOnly = true;
      try {
        await update(item, { name: candidate });
        close();
      } catch (error) {
        lastFailedValue = candidate;
        setAlertBox(errorLine, error.message, { error: true });
        setFieldInvalid(input, true);
        notice(error.message, true);
      } finally {
        input.readOnly = false;
      }
    }
    input.addEventListener("input", () => {
      lastFailedValue = null;
      setAlertBox(errorLine, "");
      setFieldInvalid(input, false);
    });
    input.addEventListener("blur", save);
    input.addEventListener("keydown", (event) => {
      if (event.isComposing || input.readOnly) return;
      if (event.key === "Enter") {
        event.preventDefault();
        void save();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      }
    });
    title.hidden = true;
    title.after(wrap);
    row.draggable = false;
    input.focus();
    input.select();
  }

  async function download(item) {
    if (isWebRestricted(item)) {
      notice(translate("该文件由本地客户端上传，请使用本地客户端下载或打开。"), true);
      return;
    }
    if (state.isLocalClient) {
      const anchor = document.createElement("a");
      anchor.href = `${location.origin}/stream/${encodeURIComponent(item.id)}/${encodeURIComponent(item.name)}?download=1`;
      anchor.download = item.name;
      anchor.click();
      return;
    }
    if (!state.token) {
      const anchor = document.createElement("a");
      anchor.href = itemPath(item) + "/download";
      anchor.download = item.name;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      return;
    }
    const blob = await api(itemPath(item) + "/download", {}, "blob");
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = item.name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function previewAddress(item) {
    const ver = item.sync_seq ?? item.size ?? "";
    const mm = encodeMediaMetaHeader(getEntryMediaMeta(item));
    const withMetaHint = (rawHref) => {
      if (!mm) return rawHref;
      const u = new URL(rawHref, location.origin);
      u.searchParams.set("mm", mm);
      return u.href;
    };
    if (state.isLocalClient) {
      const url = new URL("/html-preview", location.origin);
      url.searchParams.set("id", item.id);
      url.searchParams.set("local", "1");
      if (item.parent_id) url.searchParams.set("p", item.parent_id);
      if (ver !== "") url.searchParams.set("v", String(ver));
      if (mm) url.searchParams.set("mm", mm);
      return url.href;
    }
    if (item.share_code && !commands.shareExpired(item)) {
      return withMetaHint(commands.shareAddress(item));
    }
    if (item.folder_file_code) {
      return withMetaHint(commands.shareAddress({ share_code: item.folder_file_code }));
    }
    const url = new URL("/html-preview", location.origin);
    url.searchParams.set("id", item.id);
    if (item.parent_id) url.searchParams.set("p", item.parent_id);
    if (mm) url.searchParams.set("mm", mm);
    if (!state.token) {
      const type = previewType(item);
      if (type?.startsWith("video/")) {
        url.searchParams.set("media", "video");
        url.searchParams.set("name", item.name);
        if (ver !== "") url.searchParams.set("v", String(ver));
      } else if (type?.startsWith("audio/")) {
        url.searchParams.set("media", "audio");
        url.searchParams.set("name", item.name);
        if (ver !== "") url.searchParams.set("v", String(ver));
      }
    }
    return url.href;
  }

  async function resolveAdminSidecars(item, signal) {
    const type = previewType(item);
    const kind = type?.startsWith("video/") ? "video" : (type?.startsWith("audio/") ? "audio" : "");
    if (!kind) return [];
    const targetParent = item.parent_id ?? "";
    const fullFolderInMemory =
      targetParent === currentFolder() &&
      state.page === 0 &&
      !currentFolderHasMore &&
      !state.query &&
      !state.tag &&
      !state.fileType &&
      !state.isRecursiveResults;

    let candidates = state.visibleEntries;
    if (!fullFolderInMemory) {
      const { stem } = splitFileStem(item.name);
      if (!stem) return [];
      const params = new URLSearchParams({
        parent: targetParent,
        q: stem,
        sort: "name",
        offset: "0"
      });
      const res = await api("/api/entries?" + params.toString(), { signal });
      candidates = res?.entries || [];
    }

    const usable = candidates.filter((cand) => !isWebRestricted(cand));
    return matchSidecarTracks(item.name, kind, usable, {
      mediaId: item.id,
      preferredLang: language,
      buildUrl: (cand) => itemPath(cand) + "/download"
    }).map((t) => ({ ...t, credentials: "same-origin" }));
  }

  async function resolveAdminMediaSource(item, kind, signal) {
    const ver = String(item.sync_seq ?? item.size ?? "");
    const mediaMeta = getEntryMediaMeta(item);
    const mediaKey = `entry:${item.id}`;
    if (state.isLocalClient) {
      const baseStream = `/stream/${encodeURIComponent(item.id)}/${encodeURIComponent(item.name)}`;
      const vQuery = ver ? `?v=${encodeURIComponent(ver)}` : "";
      return {
        src: baseStream + vQuery,
        downloadUrl: `${baseStream}?download=1`,
        coverUrl: `${itemPath(item)}/preview?thumb=1${ver ? `&v=${encodeURIComponent(ver)}` : ""}`,
        spriteUrl: kind === "video" ? `/api/local/sprites/${encodeURIComponent(item.id)}${vQuery}` : "",
        mediaKey,
        mediaMeta,
        publicAccess: false
      };
    }
    const dl = `${itemPath(item)}/download`;
    if (!state.token) {
      return {
        src: `${dl}?preview=1${ver ? `&v=${encodeURIComponent(ver)}` : ""}`,
        downloadUrl: dl,
        coverUrl: mediaMeta?.has_thumb
          ? `${itemPath(item)}/preview?thumb=1${ver ? `&v=${encodeURIComponent(ver)}` : ""}`
          : "",
        mediaKey,
        mediaMeta,
        publicAccess: false
      };
    }
    const type = previewType(item) || (kind === "video" ? "video/mp4" : "audio/mpeg");
    const blob = await api(dl, { signal }, "blob");
    const objectUrl = URL.createObjectURL(blob.slice(0, blob.size, type));
    return {
      src: objectUrl,
      objectUrl,
      downloadUrl: "",
      coverUrl: mediaMeta?.has_thumb
        ? `${itemPath(item)}/preview?thumb=1${ver ? `&v=${encodeURIComponent(ver)}` : ""}`
        : "",
      mediaKey,
      mediaMeta,
      authHeaders: { Authorization: "Bearer " + state.token },
      inMemoryBlob: blob,
      publicAccess: false
    };
  }

  function resolveAdminFolderLabel(parentId) {
    if (!parentId) return "/";
    const chain = folderPath(parentId);
    return chain.length ? "/" + chain.map((f) => f.name).join("/") : "";
  }

  function isAdminFolderInScope(parentId, scopeRootId) {
    if (!parentId || !scopeRootId) return false;
    return parentId === scopeRootId || folderPath(parentId).some((f) => f.id === scopeRootId);
  }

  const preview = createMediaPreview($("preview-dialog"), {
    load: (item, type, signal) => api(itemPath(item) + (type.startsWith("image/") ? "/preview" : "/download"), { signal }, "blob"),
    download,
    address: previewAddress,
    openTab: (item) => commands.openPreviewTab(item),
    openClient: (item) => commands.openInLocalClient(item),
    resolveMediaSource: resolveAdminMediaSource,
    resolveSidecars: resolveAdminSidecars,
    fetchContextPage: ({ source, offset, limit, signal }) => {
      const typeParam = source.queryAudioOnly ? "audio" : (source.fileType || "");
      const params = new URLSearchParams({
        parent: source.parentId || "",
        q: source.query || "",
        tag: source.tag || "",
        type: typeParam,
        sort: source.sort || "created-desc",
        offset: String(offset),
        limit: String(limit),
        compact: "1"
      });
      if (source.recursive) params.set("recursive", "1");
      return api("/api/entries?" + params.toString(), { signal });
    },
    getViewContext: () => ({
      scope: "admin",
      parentId: currentFolder() || null,
      query: state.query,
      tag: state.tag,
      fileType: state.fileType,
      sort: searchForm.elements.sort.value || "created-desc",
      recursive: state.isRecursiveResults,
      pageOffset: state.page * pageSize,
      rawPageCount: state.visibleEntries.length,
      hasMore: currentFolderHasMore,
      headSeq: lastKnownHeadSeq
    }),
    resolveFolderLabel: resolveAdminFolderLabel,
    isFolderInScope: isAdminFolderInScope,
    onLargeFolderConfirm: ({ loadedCount }) => choiceDialog({
      title: "播放列表",
      message: translate("当前目录已加载 {count} 首音频，是否继续加载剩余全部音频？", { count: loadedCount }),
      choices: [
        { label: translate("继续全部加载"), value: "all", primary: true },
        { label: translate("仅使用已加载曲目"), value: "partial" }
      ]
    }, translate).then((choice) => choice === "all"),
    onPlaylistNotice: (msg, level) => notice(msg, level || "info"),
    playlistStorageKey: "tcd-playlist-admin-v1",
    playlistStorageKind: "local",
    allowLocalTrackLoad: true,
    isLocalMode: () => state.isLocalClient,
    isDesktopApp: () => state.isDesktopApp,
    translate
  });
  ctx.onLogout?.(() => {
    playlistRestoredEpoch = -1;
    preview.stopAll({ clearStorage: true });
  });

  function collectDescendantFolderIds(rootFolderId) {
    const out = [rootFolderId];
    for (const folder of state.folderIndex.values()) {
      if (folder.id !== rootFolderId && folderPath(folder.id).some((f) => f.id === rootFolderId)) {
        out.push(folder.id);
      }
    }
    return out;
  }

  async function playAdminTrackNext(item) {
    const res = await preview.playNextTrack(item);
    if (!res) return;
    if (res.alreadyCurrent) {
      notice(translate("「{name}」正在播放中", { name: item.name }), "info");
    } else {
      notice(translate("已设为下一首播放：「{name}」", { name: item.name }));
    }
  }

  async function enqueueAdminSingleTrack(item) {
    const res = await preview.enqueueTracks([item], { autoPlay: true });
    if (res.addedCount === 0 && res.duplicateCount > 0) {
      notice(translate("「{name}」已在播放列表中", { name: item.name }), "info");
    } else if (res.addedCount > 0) {
      notice(translate("已加入播放列表：「{name}」", { name: item.name }));
    }
  }

  async function fetchAdminFolderAudioEntries(folderId, promptState, { query = "", tag = "", recursive = true } = {}) {
    const collected = [];
    let offset = 0;
    while (true) {
      const params = new URLSearchParams({
        parent: folderId || "",
        type: "audio",
        sort: "name-asc",
        offset: String(offset),
        limit: "200",
        compact: "1"
      });
      if (recursive) params.set("recursive", "1");
      if (query) params.set("q", query);
      if (tag) params.set("tag", tag);
      const res = await api("/api/entries?" + params.toString());
      const batch = Array.isArray(res?.entries) ? res.entries : [];
      collected.push(...batch);
      offset += batch.length;
      promptState.totalFetched += batch.length;
      if (!res?.hasMore || !batch.length) break;

      if (!promptState.prompted && promptState.totalFetched >= PLAYLIST_LARGE_FOLDER_THRESHOLD) {
        promptState.prompted = true;
        const choice = await choiceDialog({
          title: "播放列表",
          message: translate("当前目录已加载 {count} 首音频，是否继续加载剩余全部音频？", { count: promptState.totalFetched }),
          choices: [
            { label: translate("继续全部加载"), value: "all", primary: true },
            { label: translate("仅使用已加载曲目"), value: "partial" }
          ]
        }, translate);
        promptState.keepAll = choice === "all";
        if (!promptState.keepAll) break;
      }
      if (promptState.prompted && !promptState.keepAll) break;
    }
    return sortTracksNaturallyByPath(collected, {
      rootFolderId: folderId || null,
      folderMap: state.folderIndex
    });
  }

  async function enqueueAdminFolderAudio(folder, { replace = false, query = "", tag = "", recursive = true } = {}) {
    if (folderEnqueueBusy) return;
    folderEnqueueBusy = true;
    const folderId = folder?.id || "";
    const folderName = folder?.name || "/";
    let loadingToast = null;
    const toastTimer = setTimeout(() => {
      loadingToast = toasts.show(
        translate("正在读取「{name}」中的音频…", { name: folderName }),
        { level: "info", duration: 0 }
      );
    }, 350);
    try {
      const promptState = { totalFetched: 0, prompted: false, keepAll: true };
      const sortedEntries = await fetchAdminFolderAudioEntries(folderId, promptState, { query, tag, recursive });
      clearTimeout(toastTimer);
      loadingToast?.close();
      loadingToast = null;

      const res = await preview.enqueueTracks(sortedEntries, {
        replace,
        autoPlay: true
      });
      const skipSuffix = res.skippedClientOnly > 0
        ? translate("（已跳过 {skipped} 首客户端大文件）", { skipped: res.skippedClientOnly })
        : "";
      if (res.addedCount === 0 && res.duplicateCount === 0) {
        if (res.skippedClientOnly > 0) {
          notice(translate("该目录下没有可在网页端播放的音频（已跳过 {skipped} 首客户端大文件）", { skipped: res.skippedClientOnly }), "info");
        } else {
          notice(translate("该目录下没有可播放的音频文件"), "info");
        }
        return;
      }
      if (!replace && res.addedCount === 0 && res.duplicateCount > 0) {
        notice(translate("所选音频均已在播放列表中"), "info");
        return;
      }
      const mainText = replace
        ? translate("开始播放「{name}」中的 {count} 首音频", { name: folderName, count: res.totalCount })
        : translate("已将 {count} 首音频加入播放列表", { count: res.addedCount });
      notice(mainText + skipSuffix, res.skippedClientOnly > 0 ? "info" : "success");
    } catch (error) {
      notice(error.message, true);
    } finally {
      clearTimeout(toastTimer);
      loadingToast?.close();
      folderEnqueueBusy = false;
    }
  }

  async function remove(item, refreshAfter = true) {
    const path = itemPath(item);
    const options = { method: "DELETE" };
    const isFolder = item.kind === "folder" || state.folderIndex.has(item.id);
    const removedFolderIds = isFolder ? collectDescendantFolderIds(item.id) : [];
    let result;
    try {
      result = await api(path, options);
    } catch (error) {
      if (error.code !== "LEGACY_DESTINATION") throw error;
      const choice = await choiceDialog({
        title: "部分旧文件未记录原始位置",
        message: translate("部分旧文件未记录原始存储位置。只有这些文件确实存放在当前配置的位置时，才点击确定同步删除。"),
        choices: [
          { label: translate("仅从云盘移除（保留原消息）"), value: "skip", primary: true },
          { label: translate("同时尝试清理当前频道消息"), value: "current", danger: true }
        ]
      }, translate);
      if (!choice) return false;
      result = await api(path + "?legacy=" + choice, options);
    }
    await preview.syncEntriesRemoved(
      isFolder ? { folderIds: removedFolderIds } : { entryIds: [item.id] }
    );
    const { removed, originalConfirmed, originalUnconfirmed } = result;
    let message = translate("已从云盘移除 {count} 项", { count: removed });
    if (originalConfirmed) message += translate("，已确认清除 {count} 条原始消息", { count: originalConfirmed });
    if (originalUnconfirmed) message += translate("，{count} 条原始消息未确认删除，请到原位置检查", { count: originalUnconfirmed });
    notice(message, originalUnconfirmed > 0 ? "warning" : "success");
    if (refreshAfter) {
      const prevActive = currentFolder();
      if (item.kind === "folder" || state.folderIndex.has(item.id)) await loadFolderTree();
      if (currentFolder() !== prevActive) resetFilters();
      await refresh();
    }
    return true;
  }

  function batchChecks() {
    return [...$("entries").querySelectorAll(".batch-check")];
  }

  function updateBatchControls() {
    const checks = batchChecks();
    const pageChecked = checks.filter((check) => check.checked).length;
    const totalSelected = state.selectedBatchMap.size;
    localizeValue($("batch-count"), () => translate("已选 {count} 项", { count: totalSelected }));
    $("batch-all").checked = checks.length > 0 && pageChecked === checks.length;
    $("batch-all").indeterminate = pageChecked > 0 && pageChecked < checks.length;
    $("batch-all").disabled = state.batchBusy || !checks.length;
    $("batch-toggle").disabled = state.batchBusy;
    $("batch-delete").disabled = $("batch-move").disabled = state.batchBusy || !totalSelected;
    $("batch-clear").hidden = totalSelected === 0;
    $("batch-clear").disabled = state.batchBusy;

    const selectedValues = [...state.selectedBatchMap.values()];
    const hasAudioOrFolder = selectedValues.some((item) =>
      item.kind === "folder" || isPlayableAudioEntry(item, { isLocalMode: state.isLocalClient })
    );
    const batchAddPlaylistBtn = $("batch-add-playlist");
    if (batchAddPlaylistBtn) {
      batchAddPlaylistBtn.hidden = !hasAudioOrFolder;
      batchAddPlaylistBtn.disabled = state.batchBusy;
    }

    const selectedImages = selectedValues.filter((item) => Boolean(entryDirectImageUrl(item)));
    $("batch-copy-urls").hidden = $("batch-copy-md").hidden = selectedImages.length === 0;
    $("batch-copy-urls").disabled = $("batch-copy-md").disabled = state.batchBusy;
    for (const check of checks) check.disabled = state.batchBusy;
  }

  function batchItems() {
    const ids = new Set(state.selectedBatchMap.keys());
    return [...state.selectedBatchMap.values()].filter((item) =>
      !folderPath(item.parent_id).some((folder) => ids.has(folder.id))
    );
  }

  async function runBatch(items, label, progressKey, operation) {
    if (state.batchBusy || !items.length) return;
    const session = state.sessionEpoch;
    state.batchBusy = true;
    updateBatchControls();
    let completed = 0;
    let cancelled = false;
    const failures = [];
    const progressToast = toasts.show(
      translate(progressKey, { done: 0, total: items.length }),
      {
        level: "info",
        duration: 0,
        actionLabel: translate("取消"),
        onAction: () => {
          cancelled = true;
          progressToast.update(translate("正在处理…"), { hideAction: true });
        }
      }
    );
    try {
      for (const item of items) {
        if (!state.authenticated || state.sessionEpoch !== session || cancelled) break;
        try {
          if (await operation(item) !== false) completed += 1;
          else failures.push(item.name + " · " + translate("已跳过"));
        } catch (error) {
          failures.push(item.name + " · " + error.message);
        }
        progressToast.update(translate(progressKey, { done: completed, total: items.length }));
      }
      progressToast.close();
      if (!state.authenticated || state.sessionEpoch !== session) return;
      state.selectedBatchMap.clear();
      const summaryLine = cancelled
        ? translate("已取消剩余任务（已完成 {done}/{total} 项）", { done: completed, total: items.length })
        : translate(label, { done: completed, total: items.length });
      const batchLevel = failures.length > 0 && completed === 0
        ? "error"
        : (failures.length > 0 || cancelled ? "warning" : "success");
      notice([summaryLine, ...failures].join("\n"), batchLevel);
      if (completed && items.some((item) => item.kind === "folder" || state.folderIndex.has(item.id))) await loadFolderTree();
      await refresh();
    } finally {
      progressToast.close();
      state.batchBusy = false;
      updateBatchControls();
    }
  }

  function openMoveDialog(items) {
    state.moveTargets = items;
    const blocked = new Set(items.filter((item) => item.kind === "folder").map((item) => item.id));
    const targets = [...state.folderIndex.values()].filter((folder) => !folderPath(folder.id).some((item) => blocked.has(item.id)));
    $("batch-destination").replaceChildren(new Option("/", ""), ...targets.map((folder) =>
      new Option("/" + folderPath(folder.id).map((item) => item.name).join("/"), folder.id)));
    localizeValue($("batch-move-title"), () => items.length === 1 ? translate("移动到…") + " · " + items[0].name : translate("批量移动"));
    $("batch-move-dialog").showModal();
  }

  function renderItem(item, entries) {
    const folder = item.kind === "folder";
    const mtprotoFile = isClientOnlyFile(item);
    const webRestricted = isWebRestricted(item);
    const type = previewType(item);
    const openPreview = () => preview(item, entries);
    const li = document.createElement("li");
    let scrollGestureActive = false;
    const clearScrollGesture = () => {
      window.removeEventListener("mouseup", clearScrollGesture, true);
      window.removeEventListener("pointerup", clearScrollGesture, true);
      window.removeEventListener("pointercancel", clearScrollGesture, true);
      window.removeEventListener("blur", clearScrollGesture);
      scrollGestureActive = false;
      if (!li.querySelector(".rename-wrap")) li.draggable = true;
    };
    const armScrollGesture = (event) => {
      if (!event.target?.closest?.(".scroll-line-box, .scroll-fade-line, .scroll-line-arrow")) return;
      scrollGestureActive = true;
      li.draggable = false;
      window.addEventListener("mouseup", clearScrollGesture, { capture: true, once: true });
      window.addEventListener("pointerup", clearScrollGesture, { capture: true, once: true });
      window.addEventListener("pointercancel", clearScrollGesture, { capture: true, once: true });
      window.addEventListener("blur", clearScrollGesture, { once: true });
    };
    li.addEventListener("mousedown", armScrollGesture, { capture: true });
    li.addEventListener("pointerdown", armScrollGesture, { capture: true });
    const check = document.createElement("input");
    check.type = "checkbox";
    check.className = "batch-check";
    check.value = item.id;
    check.checked = state.selectedBatchMap.has(item.id);
    localizeValue(check, () => translate("选择 {name}", { name: item.name }), "@aria-label");
    check.addEventListener("change", () => {
      if (check.checked) state.selectedBatchMap.set(item.id, item);
      else state.selectedBatchMap.delete(item.id);
      updateBatchControls();
    });
    li.append(check);
    li.addEventListener("click", (event) => {
      if ($("batch-toolbar").hidden || event.target === check || event.target.closest(".actions, .rename-wrap, .scroll-line-arrow")) return;
      event.stopImmediatePropagation();
      event.preventDefault();
      if (!state.batchBusy) check.click();
    }, { capture: true });
    li.dataset.entryId = item.id;
    li.draggable = true;
    li.addEventListener("dragstart", (event) => {
      if (scrollGestureActive || !$("batch-toolbar").hidden) {
        event.preventDefault();
        return;
      }
      state.draggedItem = item;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(entryDragType, item.id);
      li.classList.add("drag-source");
    });
    li.addEventListener("dragend", () => {
      state.draggedItem = undefined;
      li.classList.remove("drag-source");
      document.querySelectorAll(".move-target").forEach((target) => target.classList.remove("move-target"));
    });
    if (folder) {
      li.dataset.uploadParent = item.id;
      moveTarget(li, item.id, item.name);
    }
    const tile = document.createElement("span");
    tile.className = "file-tile" + (folder ? " folder-tile" : "");
    tile.setAttribute("aria-hidden", "true");
    const mediaMeta = !folder ? getEntryMediaMeta(item) : null;
    const coverType = !folder ? inferCoverMediaType(item, type) : "";
    if (!folder) {
      if (mediaMeta?.thumb_hash) {
        tile.dataset.thumbHash = mediaMeta.thumb_hash;
        if (coverType) tile.dataset.coverType = coverType;
      }
      if (state.isLocalClient && (coverType.startsWith("image/") || coverType.startsWith("video/") || coverType.startsWith("audio/"))) {
        tile.dataset.coverType = coverType;
        tile.dataset.coverSource = itemPath(item) + "/preview?thumb=1";
      } else if (!webRestricted) {
        if (type?.startsWith("image/")) {
          tile.dataset.coverType = type;
          tile.dataset.coverSource = itemPath(item) + "/preview";
        } else if (coverType.startsWith("video/")) {
          tile.dataset.coverType = coverType;
          if (mediaMeta?.has_thumb) tile.dataset.coverSource = itemPath(item) + "/preview?thumb=1";
          else if (type?.startsWith("video/")) tile.dataset.coverSource = itemPath(item) + "/download";
        } else if (coverType.startsWith("audio/") && mediaMeta?.has_thumb) {
          tile.dataset.coverType = coverType;
          tile.dataset.coverSource = itemPath(item) + "/preview?thumb=1";
        }
      }
    }
    if (folder) {
      const icon = document.createElement("span");
      icon.className = "icon icon-folder";
      tile.append(icon);
    } else {
      tile.append(fileIcon(item.name, type));
      if (mediaMeta?.duration > 0) {
        const durBadge = document.createElement("span");
        durBadge.className = "tile-duration-badge";
        durBadge.textContent = formatCompactDuration(mediaMeta.duration);
        tile.append(durBadge);
      }
    }
    const name = document.createElement("div");
    name.className = "entry-name";
    const open = button("", folder ? () => (state.isRecursiveResults ? openFolderInNewTab(item) : openFolder(item)) : openPreview);
    open.className = "entry-title";
    open.setAttribute("aria-label", item.name);
    open.title = item.name;
    populateDisplayName(open, item.name, folder, state.query);
    const title = document.createElement("div");
    title.className = "entry-title-wrap";
    title.append(open);
    name.append(title);
    const meta = document.createElement("div");
    meta.className = "entry-meta";
    const badges = document.createElement("div");
    badges.className = "entry-badges scroll-fade-line";
    const statusRow = document.createElement("div");
    statusRow.className = "entry-info-line entry-status-row scroll-fade-line";
    const shareBadge = commands.sharingBadge(item);
    if (shareBadge) statusRow.append(shareBadge);
    const imgBadge = imageHostBadge(item);
    if (imgBadge) statusRow.append(imgBadge);
    if (webRestricted) {
      const clientBadge = document.createElement("small");
      clientBadge.className = "sharing-badge is-inherited";
      localizeValue(clientBadge, () => translate("客户端大文件"));
      statusRow.append(clientBadge);
    } else if (state.isLocalClient && mtprotoFile) {
      const clientBadge = document.createElement("small");
      clientBadge.className = "sharing-badge is-inherited";
      clientBadge.textContent = "MTProto";
      statusRow.append(clientBadge);
    }
    if (mediaMeta) {
      const durText = mediaMeta.duration > 0 ? formatCompactDuration(mediaMeta.duration) : "";
      const detailText = formatEntryMediaSummary(mediaMeta, { includeDuration: false });
      if (durText || detailText) {
        const mediaChip = document.createElement("small");
        mediaChip.className = "entry-media-chip" + (!detailText ? " is-dur-only" : "");
        if (durText) {
          const durSpan = document.createElement("span");
          durSpan.className = "entry-media-dur";
          durSpan.textContent = durText;
          mediaChip.append(durSpan);
        }
        if (detailText) {
          const detailSpan = document.createElement("span");
          detailSpan.className = "entry-media-detail";
          detailSpan.textContent = detailText;
          mediaChip.append(detailSpan);
        }
        mediaChip.title = [durText, detailText].filter(Boolean).join(" · ");
        statusRow.append(mediaChip);
      }
    }
    const tagsRow = document.createElement("div");
    tagsRow.className = "entry-info-line entry-tags-row scroll-fade-line";
    badges.append(createScrollLineBox(statusRow, "entry-status-box"), createScrollLineBox(tagsRow, "entry-tags-box"));
    meta.append(createScrollLineBox(badges, "entry-badges-box"));
    const kind = document.createElement("span");
    kind.className = "entry-kind";
    localizeValue(kind, () => translate(formatEntryKind(item)));
    const statsRow = document.createElement("div");
    statsRow.className = "entry-info-line entry-stats-row scroll-fade-line";
    statsRow.append(kind);
    if (!folder) {
      const size = document.createElement("small");
      size.className = "entry-size";
      size.textContent = formatEntrySize(item.size);
      statsRow.append(size);
    }
    const inImageHost = !folder && isImageHostFolder(item.parent_id);
    const directUrl = inImageHost ? entryDirectImageUrl(item) : null;
    if (inImageHost) statsRow.classList.add("is-image-host-stats");
    if (folder && item.referer_allowlist !== null && item.referer_allowlist !== undefined) {
      const refBadge = document.createElement("small");
      refBadge.className = "sharing-badge is-inherited";
      localizeValue(refBadge, () => translate("白名单"));
      statusRow.append(refBadge);
    }
    if (directUrl) {
      if (item.image_blocked) {
        const blockedBadge = document.createElement("small");
        blockedBadge.className = "sharing-badge is-expired";
        localizeValue(blockedBadge, () => translate("已阻断"));
        statusRow.append(blockedBadge);
      }
      const views = document.createElement("small");
      views.className = "entry-views";
      const viewsLabel = document.createElement("span");
      viewsLabel.className = "entry-views-label";
      localizeValue(viewsLabel, () => translate("访问") + " ");
      const viewsCount = document.createTextNode(String(item.image_views ?? 0));
      views.append(viewsLabel, viewsCount);
      statsRow.append(views);
    }
    if (item.created_at) {
      const date = document.createElement("time");
      date.dateTime = item.created_at;
      localizeValue(date, () => formatEntryDate(item.created_at));
      statsRow.append(date);
    }
    const orderedTags = state.tag
      ? [...item.tags].sort((a, b) => Number(b.toLowerCase() === state.tag.toLowerCase()) - Number(a.toLowerCase() === state.tag.toLowerCase()))
      : item.tags;
    for (const label of orderedTags) {
      const chip = document.createElement("small");
      chip.textContent = label;
      chip.className = "tag" + (state.tag && label.toLowerCase() === state.tag.toLowerCase() ? " is-match" : "");
      tagsRow.append(chip);
    }
    meta.append(createScrollLineBox(statsRow, "entry-stats-box"));
    name.append(meta);
    const actions = document.createElement("div");
    actions.className = "row actions";
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.append(createMoreIcon(16));
    localizeValue(summary, () => translate("更多操作"), "@aria-label");
    const menu = document.createElement("div");
    menu.className = "action-panel";
    details.append(summary, menu);
    if (!folder) {
      const extension = entryExtension(item.name);
      const badge = document.createElement("span");
      badge.className = "entry-extension";
      badge.textContent = badge.title = (extension || "FILE").toUpperCase();
      actions.append(badge);
      if (directUrl) {
        const copyBtn = localizedButton("复制直链", () => copyLinkText(directUrl, (msg) => notice(msg)));
        copyBtn.className = "grid-primary-action";
        actions.append(copyBtn);
      } else if (webRestricted) {
        const detailBtn = localizedButton("客户端打开", openPreview);
        detailBtn.className = "grid-primary-action";
        actions.append(detailBtn);
      } else {
        const dlBtn = localizedButton("下载", () => download(item));
        dlBtn.className = "grid-primary-action";
        actions.append(dlBtn);
      }
      if (!webRestricted) {
        menu.append(localizedButton("预览", openPreview));
        if (isPlayableAudioEntry(item, { isLocalMode: state.isLocalClient })) {
          menu.append(
            localizedButton("下一首播放", () => void playAdminTrackNext(item)),
            localizedButton("加入播放列表", () => void enqueueAdminSingleTrack(item))
          );
        }
      } else {
        menu.append(localizedButton("查看说明", openPreview));
      }
      if (!webRestricted && /^(video|audio)\//.test(type ?? "")) {
        if (state.isLocalClient) {
          menu.append(localizedButton("复制流地址", () => copyLocalStreamAddress(item)));
        } else {
          menu.append(localizedButton("复制临时流地址", () => copyCloudStreamAddress(item)));
        }
      }
      if (directUrl) {
        menu.append(localizedButton("下载", () => download(item)));
        const links = formatImageLinks(directUrl, item.name, item.mime || type);
        menu.append(
          localizedButton("复制 Markdown", () => copyLinkText(links.markdown, (msg) => notice(msg), "已复制 Markdown 外链")),
          localizedButton("复制 HTML", () => copyLinkText(links.html, (msg) => notice(msg), "已复制 HTML 外链")),
          localizedButton("复制 BBCode", () => copyLinkText(links.bbcode, (msg) => notice(msg), "已复制 BBCode 外链")),
          localizedButton(item.image_blocked ? "恢复外链" : "阻断外链", async () => {
            const next = !item.image_blocked;
            if (next) {
              const ok = await confirmAction({
                title: "确定阻断外链？",
                message: translate("阻断后该图片的 /i/ 直链将立即返回 403，外部引用文章中的图片将无法加载（可随时恢复）。"),
                confirmLabel: translate("阻断外链"),
                danger: true
              }, translate);
              if (!ok) return;
            }
            await update(item, { image_blocked: next });
            notice(translate(next ? "已阻断「{name}」的外链访问" : "已恢复「{name}」的外链访问", { name: item.name }), next ? "info" : "success");
          }),
          localizedButton("重置短码", async () => {
            const ok = await confirmAction({
              title: "重置短码",
              message: translate("重置「{name}」的图床短码？旧外链将立即失效并清零访问统计。", { name: item.name }),
              confirmLabel: translate("重置短码"),
              danger: true
            }, translate);
            if (!ok) return;
            const res = await update(item, { reset_image_code: true });
            if (res?.url) await copyLinkText(res.url, (msg) => notice(msg), "已重置图床短码并复制新直链");
          })
        );
      }
    } else {
      const badge = document.createElement("span");
      badge.className = "entry-extension is-folder";
      badge.textContent = "DIR";
      localizeValue(badge, () => translate("文件夹"), "@title");
      actions.append(badge);
      if (state.isRecursiveResults) {
        menu.append(localizedButton("在当前页打开", () => openFolder(item)));
      }
      menu.append(
        localizedButton("播放全部音频", () => void enqueueAdminFolderAudio(item, { replace: true })),
        localizedButton("加入播放列表", () => void enqueueAdminFolderAudio(item, { replace: false }))
      );
      if (item.image_host || isImageHostFolder(item.parent_id)) {
        const info = folderImageApiInfo(state.folderIndex.get(item.id) ?? item);
        if (info) {
          menu.append(localizedButton("复制 API", () =>
            copyLinkText(info.apiUrl, (msg) => notice(msg), "已复制图床 API 地址")
          ));
        }
        menu.append(localizedButton("防盗链白名单", () => editRefererAllowlist(item)));
      }
      menu.append(localizedButton(item.image_host ? "关闭图床" : "开启图床", async () => {
        const next = !item.image_host;
        if (!next && item.allow_upload && item.share_code && !commands.shareExpired(item)) {
          const ok = await confirmAction({
            title: "确认降级为普通公开目录？",
            message: translate("警告：关闭图床权限后，当前公开链接将允许所有访客向该目录上传文件与新建子目录。"),
            confirmLabel: translate("确认关闭图床"),
            danger: true
          }, translate);
          if (!ok) return;
        }
        await update(item, { image_host: next });
        notice(translate(next ? "已开启「{name}」的图床权限" : "已关闭「{name}」的图床权限", { name: item.name }), next ? "success" : "info");
      }));
    }
    if (item.share_code) {
      if (!commands.shareExpired(item)) menu.append(localizedButton("复制链接", () => commands.copyShare(item)));
      menu.append(localizedButton("修改有效期", () => commands.editShare(item)), localizedButton("撤销链接", () => commands.revokeShare(item)));
    } else {
      menu.append(localizedButton(folder ? "公开文件夹" : "分享", () => commands.editShare(item)));
    }
    menu.append(
      localizedButton("重命名", () => renameInline(item, open)),
      localizedButton("移动到…", () => openMoveDialog([item])),
      localizedButton("标签", async () => {
        const nextTags = await editTagsDialog({
          title: translate("标签") + " · " + item.name,
          tags: item.tags
        }, translate);
        if (nextTags !== null) await update(item, { tags: nextTags });
      }),
      localizedButton("删除", async () => {
        const message = folder
          ? translate("删除此目录及所有子项目，并尝试同步删除原始消息？")
          : translate("删除此文件、撤销分享链接，并尝试同步删除原始消息？");
        const ok = await confirmAction({
          title: "确定永久删除？",
          message,
          warning: translate("此操作不可撤销。除云盘目录与索引外，相关公开链接与图床直链也会失效，并尝试清理 Telegram 原始消息。"),
          confirmLabel: translate("永久删除"),
          danger: true
        }, translate);
        if (!ok) return;
        await remove(item);
      })
    );
    const zone = document.createElement("span");
    zone.className = "entry-name-zone";
    zone.setAttribute("aria-hidden", "true");
    menu.lastElementChild.className = "danger";
    attachFloatingActionMenu(details, summary, menu);
    actions.append(details);
    li.append(zone, tile, name, actions);
    li.classList.add("entry-openable");
    li.addEventListener("click", (event) => {
      if (event.target === check || open.hidden || open.contains(event.target) || actions.contains(event.target) || event.target.closest(".rename-wrap, .scroll-line-arrow")) return;
      if (!$("entries").classList.contains("entries-grid") && !event.target.closest(".entry-name-zone, .file-tile, .entry-title-wrap, .entry-badges-box, .entry-badges")) return;
      open.click();
    });
    li.addEventListener("contextmenu", (event) => {
      if (open.hidden || event.target.closest(".rename-wrap")) return;
      contextMenu.open(event, buildEntryContextItems(item, {
        openPreview,
        onRename: () => renameInline(item, open)
      }), li);
    });
    return li;
  }

  async function refresh(focus = null, folderTree = null) {
    const activeFolderId = currentFolder();
    if (batchScopeFolderId !== null && batchScopeFolderId !== activeFolderId) {
      state.selectedBatchMap.clear();
    }
    batchScopeFolderId = activeFolderId;
    const sequence = ++state.listing;
    const useRecursive = Boolean(state.recursive && (state.query || state.tag || state.fileType));
    const params = new URLSearchParams({
      parent: currentFolder(),
      q: state.query,
      tag: state.tag,
      type: state.fileType,
      sort: searchForm.elements.sort.value,
      offset: state.page * pageSize
    });
    if (useRecursive) params.set("recursive", "1");
    if (focus) params.set("focus", focus);
    const [result] = await Promise.all([api("/api/entries?" + params), folderTree]);
    if (sequence !== state.listing) return;
    state.isRecursiveResults = useRecursive;
    state.filesLoaded = true;
    if (focus) state.page = Math.floor(result.offset / pageSize);
    selectTreeFolder();
    updateImageHostToolbar();
    syncSearchScopeUi();
    if (!result.entries.length && state.page > 0) {
      state.page -= 1;
      return refresh();
    }
    const crumbs = $("breadcrumbs");
    const atRoot = state.folders.length === 0;
    crumbs.hidden = atRoot;
    if (atRoot) {
      crumbs.replaceChildren();
    } else {
      const root = button("/", () => commands.goRoot());
      root.className = "breadcrumb-root";
      root.setAttribute("aria-label", "/");
      moveTarget(root, null, "/");
      crumbs.replaceChildren(root);
      const makeSep = () => {
        const sep = document.createElement("span");
        sep.className = "breadcrumb-sep";
        sep.setAttribute("aria-hidden", "true");
        sep.textContent = "/";
        return sep;
      };
      for (const [index, folder] of state.folders.entries()) {
        if (index > 0) crumbs.append(makeSep());
        const crumb = button(folder.name, async () => {
          state.folders = state.folders.slice(0, index + 1);
          state.selectedBatchMap.clear();
          resetFilters();
          syncWorkspaceLocation(folderHash(currentFolder()));
          await refresh();
        });
        crumb.className = "breadcrumb-segment";
        crumb.title = folder.name;
        moveTarget(crumb, folder.id, folder.name);
        crumbs.append(crumb);
      }
    }
    const entries = $("entries");
    state.stopCovers?.disconnect();
    closeActiveActionMenu();
    contextMenu.close(false);
    commands.closeAddDock({ reset: true });
    state.visibleEntries = result.entries;
    const hasViewsColumn = Boolean(currentFolder() && isImageHostFolder(currentFolder())) ||
      state.visibleEntries.some((entry) => entry.kind !== "folder" && isImageHostFolder(entry.parent_id) && Boolean(entryDirectImageUrl(entry)));
    dropZone.classList.toggle("has-image-views", hasViewsColumn);
    entries.replaceChildren(...state.visibleEntries.map((item) => renderItem(item, state.visibleEntries)));
    updateBatchControls();
    syncAdminListColumns();
    const coverHeaders = state.token ? { Authorization: "Bearer " + state.token } : undefined;
    state.stopCovers = observeCovers(entries, coverHeaders, { credentials: "same-origin" });
    if (focus) {
      const row = Array.from(entries.children).find((entry) => entry.dataset.entryId === focus);
      row?.classList.add("entry-located");
      row?.scrollIntoView({ block: "center" });
      row?.querySelector(".entry-title")?.focus({ preventScroll: true });
    }
    const isEmpty = result.entries.length === 0;
    $("empty").hidden = !isEmpty;
    localizeValue($("empty-message"), () => state.query || state.tag || state.fileType ? translate("没有符合条件的项目。") : translate("这个文件夹还没有文件。"));
    const emptyActions = $("empty-actions");
    emptyActions.replaceChildren();
    if (isEmpty) {
      if (state.query || state.tag || state.fileType) {
        emptyActions.append(localizedButton("清除筛选", async () => {
          resetFilters();
          await refresh();
        }));
      } else {
        const uploadBtn = localizedButton("上传文件", () => commands.pickUpload("files"));
        uploadBtn.className = "primary";
        const mkdirBtn = localizedButton("新建文件夹", () => $("new-folder").click());
        emptyActions.append(uploadBtn, mkdirBtn);
        if (!isImageHostFolder(currentFolder())) {
          const noteBtn = localizedButton("文本便签", () => commands.openNoteDialog());
          emptyActions.append(noteBtn);
        }
      }
    }
    currentFolderHasMore = Boolean(result.hasMore);
    if (Number(result.headSeq) > 0) {
      lastKnownHeadSeq = Number(result.headSeq);
      void preview.reconcileContextWatermark(lastKnownHeadSeq);
    }
    $("pagination").hidden = !state.page && !result.hasMore;
    $("previous").disabled = state.page === 0;
    $("next").disabled = !result.hasMore;
    localizeValue($("page"), () => translate("第 {page} 页", { page: state.page + 1 }));
    if (state.authenticated && playlistRestoredEpoch !== state.sessionEpoch) {
      playlistRestoredEpoch = state.sessionEpoch;
      preview.restorePersistedPlaylist();
    }
  }

  $("batch-toggle").addEventListener("click", () => {
    const enabled = $("batch-toolbar").hidden;
    $("batch-toolbar").hidden = !enabled;
    $("entries").classList.toggle("batch-mode", enabled);
    $("batch-toggle").setAttribute("aria-pressed", String(enabled));
    localizeValue($("batch-toggle"), () => enabled ? translate("退出批量") : translate("批量操作"));
    if (!enabled) state.selectedBatchMap.clear();
    for (const check of batchChecks()) check.checked = state.selectedBatchMap.has(check.value);
    updateBatchControls();
    syncAdminListColumns();
  });
  $("batch-all").addEventListener("change", (event) => {
    for (const check of batchChecks()) {
      check.checked = event.target.checked;
      const item = state.visibleEntries.find((e) => e.id === check.value);
      if (check.checked && item) state.selectedBatchMap.set(item.id, item);
      else state.selectedBatchMap.delete(check.value);
    }
    updateBatchControls();
  });
  $("batch-clear")?.addEventListener("click", () => {
    state.selectedBatchMap.clear();
    for (const check of batchChecks()) check.checked = false;
    updateBatchControls();
  });
  $("batch-add-playlist")?.addEventListener("click", action(async () => {
    if (state.batchBusy || folderEnqueueBusy) return;
    const selected = batchItems();
    if (!selected.length) return;
    state.batchBusy = true;
    updateBatchControls();
    let loadingToast = null;
    const hasFolders = selected.some((item) => item.kind === "folder");
    const toastTimer = hasFolders
      ? setTimeout(() => {
          loadingToast = toasts.show(translate("正在扫描所选目录中的音频…"), { level: "info", duration: 0 });
        }, 350)
      : 0;
    try {
      const promptState = { totalFetched: 0, prompted: false, keepAll: true };
      const candidates = [];
      for (const item of selected) {
        if (item.kind === "folder") {
          if (promptState.prompted && !promptState.keepAll) continue;
          const subAudio = await fetchAdminFolderAudioEntries(item.id, promptState);
          candidates.push(...subAudio);
        } else {
          candidates.push(item);
        }
      }
      if (toastTimer) clearTimeout(toastTimer);
      loadingToast?.close();
      loadingToast = null;

      const res = await preview.enqueueTracks(candidates, {
        replace: false,
        autoPlay: true
      });
      if (res.addedCount === 0 && res.duplicateCount > 0) {
        notice(translate("所选音频均已在播放列表中"), "info");
      } else if (res.addedCount === 0 && res.skippedClientOnly > 0) {
        notice(translate("该目录下没有可在网页端播放的音频（已跳过 {skipped} 首客户端大文件）", { skipped: res.skippedClientOnly }), "info");
      } else if (res.addedCount === 0) {
        notice(translate("所选项目中没有可播放的音频文件"), "info");
      } else {
        const skipSuffix = res.skippedClientOnly > 0
          ? translate("（已跳过 {skipped} 首客户端大文件）", { skipped: res.skippedClientOnly })
          : "";
        notice(
          translate("已将 {count} 首音频加入播放列表", { count: res.addedCount }) + skipSuffix,
          res.skippedClientOnly > 0 ? "info" : "success"
        );
      }
    } finally {
      if (toastTimer) clearTimeout(toastTimer);
      loadingToast?.close();
      state.batchBusy = false;
      updateBatchControls();
    }
  }));
  $("batch-copy-urls")?.addEventListener("click", () => {
    const urls = [...state.selectedBatchMap.values()].map(entryDirectImageUrl).filter(Boolean);
    if (!urls.length) return;
    void copyLinkText(urls.join("\n"), (msg) => notice(msg), "已复制全部图片直链");
  });
  $("batch-copy-md")?.addEventListener("click", () => {
    const mds = [...state.selectedBatchMap.values()]
      .map((item) => {
        const url = entryDirectImageUrl(item);
        return url ? formatImageLinks(url, item.name, item.mime || previewType(item)).markdown : null;
      })
      .filter(Boolean);
    if (!mds.length) return;
    void copyLinkText(mds.join("\n"), (msg) => notice(msg), "已复制全部 Markdown");
  });
  $("batch-delete").addEventListener("click", action(async () => {
    const items = batchItems();
    if (!items.length) return;
    const previewNames = items.slice(0, 5).map((item) => item.name);
    if (items.length > 5) previewNames.push(`… (+${items.length - 5})`);
    const ok = await confirmAction({
      title: "确定删除选中项目？",
      message: translate("删除选中的 {count} 项及其子项目，并尝试同步删除原始消息？", { count: items.length }),
      details: previewNames,
      warning: translate("此操作不可撤销。除云盘目录与索引外，相关公开链接与图床直链也会失效，并尝试清理 Telegram 原始消息。"),
      confirmLabel: translate("永久删除 {count} 项", { count: items.length }),
      danger: true
    }, translate);
    if (!ok) return;
    await runBatch(items, "已删除 {done}/{total} 项", "正在删除 {done}/{total} 项…", (item) => remove(item, false));
  }));
  $("batch-move").addEventListener("click", () => {
    const items = batchItems();
    if (items.length) openMoveDialog(items);
  });
  $("batch-move-form").addEventListener("submit", action(async (event) => {
    event.preventDefault();
    const parent = $("batch-destination").value || null;
    $("batch-move-dialog").close();
    const source = state.moveTargets ?? batchItems();
    state.moveTargets = null;
    const items = source.filter((item) => (item.parent_id ?? null) !== parent);
    if (!items.length) return notice(translate("所选项目已在目标目录。"), "warning");
    await runBatch(items, "已移动 {done}/{total} 项", "正在移动 {done}/{total} 项…", async (item) => {
      await api(itemPath(item), { method: "PATCH", json: { parent } });
      if (item.kind !== "folder" && !state.folderIndex.has(item.id)) {
        preview.syncEntriesMoved({ entries: [item], targetParentId: parent });
      }
      return true;
    });
  }));

  $("admin-referer-btn").addEventListener("click", () => {
    const folder = state.folderIndex.get(currentFolder());
    if (folder) editRefererAllowlist(folder);
  });
  $("referer-inherit").addEventListener("change", (event) => {
    const input = $("referer-allowlist-input");
    input.disabled = event.target.checked;
    if (!event.target.checked && !input.value.trim() && state.refererFolder) {
      const inherited = effectiveFolderAllowlist(state.refererFolder.id, false);
      if (Array.isArray(inherited)) input.value = inherited.join("\n");
    }
    updateRefererPreview();
  });
  $("referer-allowlist-input").addEventListener("input", updateRefererPreview);
  $("referer-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!state.refererFolder) return;
    const errorEl = $("referer-form-error");
    clearFormValidation(event.target, errorEl);
    const inherit = $("referer-inherit").checked;
    const raw = $("referer-allowlist-input").value;
    const allowlist = inherit ? null : raw.split(/[\s,，;]+/).map((s) => s.trim()).filter(Boolean);
    $("save-referer").disabled = true;
    try {
      await update(state.refererFolder, { referer_allowlist: allowlist });
      $("referer-dialog").close();
      notice(translate("已保存「{name}」的防盗链白名单", { name: state.refererFolder.name }));
    } catch (error) {
      setAlertBox(errorEl, error.message, { error: true });
      setFieldInvalid($("referer-allowlist-input"), true);
    } finally {
      $("save-referer").disabled = false;
    }
  });

  $("toggle-image-host").addEventListener("click", action(async () => {
    const folder = state.folderIndex.get(currentFolder());
    if (!folder) return;
    const next = !folder.image_host;
    if (!next && folder.allow_upload && folder.share_code && !commands.shareExpired(folder)) {
      const ok = await confirmAction({
        title: "确认降级为普通公开目录？",
        message: translate("警告：关闭图床权限后，当前公开链接将允许所有访客向该目录上传文件与新建子目录。"),
        confirmLabel: translate("确认关闭图床"),
        danger: true
      }, translate);
      if (!ok) return;
    }
    await update(folder, { image_host: next });
    notice(translate(next ? "已开启「{name}」的图床权限" : "已关闭「{name}」的图床权限", { name: folder.name }), next ? "success" : "info");
  }));
  $("admin-image-config-toggle").addEventListener("click", () => {
    setImageConfigOpen($("admin-image-config").hidden);
  });

  const directoryScroll = $("directory-scroll");
  directoryScroll?.addEventListener("click", action(async (event) => {
    if ((event.target === directoryScroll || event.target === $("folder-tree")) && currentFolder()) {
      await commands.goRoot();
    }
  }));
  if (directoryScroll) moveTarget(directoryScroll, null, "/", { ignoreClosest: ".tree-row" });

  document.addEventListener("click", (event) => {
    if (state.activeActionMenu && !state.activeActionMenu.details.contains(event.target)) {
      closeActiveActionMenu();
    }
    for (const menu of document.querySelectorAll(".actions details[open]")) {
      if (!menu.contains(event.target)) menu.open = false;
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (state.activeActionMenu) {
        closeActiveActionMenu(true);
        return;
      }
      for (const menu of document.querySelectorAll(".actions details[open]")) {
        if (menu.contains(document.activeElement)) menu.querySelector("summary").focus();
        menu.open = false;
        return;
      }
      if (!$("manager").hidden && !$("file-view").hidden && !document.querySelector("dialog[open]") && !$("batch-toolbar").hidden) {
        $("batch-toggle").click();
      }
      return;
    }
    if ($("manager").hidden || $("file-view").hidden || document.querySelector("dialog[open]")) return;
    if (event.target.closest("input, textarea, select, [contenteditable]")) return;
    if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      searchForm.elements.q.focus();
    } else if (event.key === "F2") {
      const focused = document.activeElement?.closest?.("#entries .entry-title");
      const row = focused?.closest?.("li[data-entry-id]");
      const item = row ? state.visibleEntries.find((e) => e.id === row.dataset.entryId) : null;
      if (item && focused) {
        event.preventDefault();
        renameInline(item, focused);
      }
    }
  });
  document.addEventListener("scroll", (event) => {
    if (state.activeActionMenu && event.target !== state.activeActionMenu.menu && !state.activeActionMenu.menu.contains(event.target)) {
      closeActiveActionMenu();
    }
  }, true);
  window.addEventListener("blur", () => {
    state.draggedItem = undefined;
    commands.showUploadTarget(undefined);
    document.querySelectorAll(".drag-source").forEach((el) => el.classList.remove("drag-source"));
    document.querySelectorAll(".move-target").forEach((el) => el.classList.remove("move-target"));
  });
  window.addEventListener("resize", () => {
    if (state.activeActionMenu) positionFloatingActionMenu(state.activeActionMenu);
  });

  searchForm.addEventListener("submit", action(async (event) => {
    event.preventDefault();
    clearTimeout(searchTimer);
    const form = new FormData(searchForm);
    state.query = form.get("q").trim();
    state.tag = form.get("tag").trim();
    state.fileType = form.get("type");
    state.page = 0;
    await refresh();
  }));
  function scheduleSearch() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => searchForm.requestSubmit(), 250);
  }
  for (const input of searchForm.querySelectorAll('input[type="search"]')) {
    input.addEventListener("input", (event) => {
      if (!event.isComposing) scheduleSearch();
    });
    input.addEventListener("compositionstart", () => clearTimeout(searchTimer));
    input.addEventListener("compositionend", scheduleSearch);
  }
  $("admin-search-scope")?.addEventListener("click", action(async () => {
    state.recursive = !state.recursive;
    syncSearchScopeUi();
    const qNow = searchForm.elements.q.value.trim();
    const tagNow = searchForm.elements.tag.value.trim();
    const typeNow = searchForm.elements.type.value;
    if (qNow || tagNow || typeNow) {
      clearTimeout(searchTimer);
      state.query = qNow;
      state.tag = tagNow;
      state.fileType = typeNow;
      state.page = 0;
      await refresh();
    } else {
      searchForm.elements.q.focus();
    }
  }));
  $("file-type").addEventListener("change", () => searchForm.requestSubmit());
  searchForm.elements.sort.addEventListener("change", () => searchForm.requestSubmit());
  syncSearchScopeUi();

  $("new-folder").addEventListener("click", action(() =>
    createChildFolder(state.folderIndex.get(currentFolder()) ?? null)
  ));
  $("previous").addEventListener("click", action(async () => {
    state.page -= 1;
    await refresh();
  }));
  $("next").addEventListener("click", action(async () => {
    state.page += 1;
    await refresh();
  }));
  $("file-view")?.addEventListener("contextmenu", (event) => {
    if (event.target.closest("#search, #batch-toolbar, #admin-image-config, #admin-image-results, #entries > li, #entries-heading, #pagination, button, a, input, textarea, select")) return;
    const folder = currentFolder() ? (state.folderIndex.get(currentFolder()) ?? null) : null;
    contextMenu.open(event, buildBlankAreaContextItems(folder));
  });
  $("admin-sidebar")?.addEventListener("contextmenu", (event) => {
    if (event.target.closest(".tree-row, .sidebar-mobile-head, button, a, input, textarea, select")) return;
    contextMenu.open(event, buildBlankAreaContextItems(null, { fromTree: true }));
  });
  $("local-sync")?.addEventListener("click", () => void refreshFilesWithFeedback());

  Object.assign(commands, {
    loadFolderTree,
    refreshFiles: refresh,
    refreshFilesWithFeedback,
    updateEntry: update,
    openFolder,
    resetFilters,
    previewAddress,
    openEntryPreview: (item, list) => preview(item, list),
    getMediaPreview: () => preview,
    syncPlaylistEntriesAdded: (entries) => preview.syncEntriesAdded(entries),
    setAdminSidebarOpen
  });
}
