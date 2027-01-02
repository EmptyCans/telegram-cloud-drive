import { translate } from "../core/drive-i18n.js";

export function initWorkspaceRouter(ctx) {
  const {
    $,
    toasts,
    state,
    commands,
    contextMenu,
    closeActiveActionMenu,
    notice,
    currentFolder,
    folderPath,
    folderHash,
    parseWorkspaceHash,
    syncWorkspaceLocation,
    setSettingsMode,
    syncWorkspaceNav,
    api,
    action
  } = ctx;

  let desktopEventSource = null;
  let lastHandledLocation = "";
  let restoringSettingsHistory = false;

  const currentLocationKey = () => location.pathname + location.search + location.hash;

  async function ensureCanLeaveSettings() {
    if (!document.body.classList.contains("is-settings-mode")) return true;
    if (typeof commands.confirmLeaveLocalSettings !== "function") return true;
    return commands.confirmLeaveLocalSettings();
  }

  async function openWithSystemApp(item) {
    const controller = new AbortController();
    let pendingToast = null;
    const timer = setTimeout(() => {
      pendingToast = toasts.show(
        translate("正在准备并用系统应用打开「{name}」…", { name: item.name }),
        {
          level: "info",
          duration: 0,
          actionLabel: translate("取消"),
          onAction: () => {
            controller.abort();
            pendingToast?.close();
          }
        }
      );
    }, 320);
    try {
      const res = await api("/api/local/open-entry", {
        method: "POST",
        json: { id: item.id },
        signal: controller.signal
      });
      clearTimeout(timer);
      pendingToast?.close();
      if (res?.mode === "stream" && res.app) {
        if ($("preview-dialog")?.open) $("preview-dialog").close();
        notice(translate("已通过 {app} 流式打开「{name}」", { app: res.app, name: item.name }));
      } else {
        notice(translate("已用系统应用打开「{name}」", { name: item.name }));
      }
    } catch (error) {
      clearTimeout(timer);
      pendingToast?.close();
      if (error?.name === "AbortError") {
        notice(translate("已取消打开「{name}」", { name: item.name }), "info");
        return;
      }
      notice(error.message, true);
    }
  }

  function openPreviewTab(item) {
    if (state.isDesktopApp) return openWithSystemApp(item);
    const address = commands.previewAddress(item);
    const tab = window.open(address, "_blank");
    if (!tab) throw new Error(translate("浏览器拦截了新标签页，请允许弹出窗口后重试。"));
    tab.opener = null;
  }

  function openInLocalClient(item) {
    const params = new URLSearchParams({ id: item.id, origin: location.origin });
    if (item.parent_id) params.set("folder", item.parent_id);
    const deepLink = "tcd://open?" + params.toString();
    const anchor = document.createElement("a");
    anchor.href = deepLink;
    anchor.style.display = "none";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    notice(translate("正在唤起本地客户端… 若未弹出，请先启动一次桌面客户端以注册 tcd:// 协议。"), "info");
  }

  async function handleLocalDeepLink(entryId, origin = "", fallbackFolder = "") {
    if (!state.isLocalClient || !entryId) return;
    if (!(await ensureCanLeaveSettings())) return;
    if (origin && state.config.cloudOrigin) {
      const normOrigin = origin.replace(/\/+$/, "");
      const normCloud = String(state.config.cloudOrigin).replace(/\/+$/, "");
      if (normOrigin && normCloud && normOrigin !== normCloud) {
        notice(translate("当前本地客户端绑定的是 {current}，与网页来源 {source} 不同。", { current: normCloud, source: normOrigin }), "warning");
      }
    }
    for (const dlg of document.querySelectorAll("dialog[open]")) {
      dlg.close();
    }
    setSettingsMode(false);
    state.lastWorkspaceView = "files";
    $("file-view").hidden = false;
    $("links-view").hidden = true;
    $("tokens-view").hidden = true;
    syncWorkspaceNav("files");
    try {
      let { entry } = await api("/api/entries/" + encodeURIComponent(entryId));
      if (fallbackFolder && (entry.parent_id || "") !== fallbackFolder) {
        await api("/api/local/sync", { method: "POST" }).catch(() => {});
        const refreshed = await api("/api/entries/" + encodeURIComponent(entryId)).catch(() => null);
        if (refreshed?.entry) entry = refreshed.entry;
      }
      await commands.loadFolderTree();
      const targetParentId = entry.parent_id || fallbackFolder || "";
      if (targetParentId && !state.folderIndex.has(targetParentId)) {
        await api("/api/local/sync", { method: "POST" }).catch(() => {});
        await commands.loadFolderTree();
      }
      state.folders = targetParentId ? folderPath(targetParentId) : [];
      state.selectedBatchMap.clear();
      commands.resetFilters();
      syncWorkspaceLocation(folderHash(currentFolder()), { replace: true });
      lastHandledLocation = currentLocationKey();
      await commands.refreshFiles(entry.id);
      if (entry.kind === "folder") {
        await commands.openFolder(entry);
        return;
      }
      const matched = state.visibleEntries.find((item) => item.id === entry.id) ?? entry;
      const listForPreview = state.visibleEntries.some((item) => item.id === matched.id) ? state.visibleEntries : [matched];
      void commands.openEntryPreview(matched, listForPreview);
    } catch (error) {
      syncWorkspaceLocation(folderHash(currentFolder()), { replace: true });
      lastHandledLocation = currentLocationKey();
      if (!state.filesLoaded) {
        await commands.loadFolderTree().catch(() => {});
        await commands.refreshFiles().catch(() => {});
      }
      notice(error.message, true);
    }
  }

  window.__tcdHandleDeepLink = (entryId, origin = "", folder = "") => {
    void action(() => handleLocalDeepLink(entryId, origin, folder))();
  };

  function connectDesktopEvents() {
    if (!state.isDesktopApp || desktopEventSource || typeof EventSource !== "function") return;
    const es = new EventSource("/api/local/events");
    desktopEventSource = es;
    es.addEventListener("command", (event) => {
      let cmd;
      try {
        cmd = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!cmd || !cmd.action) return;
      if (cmd.action === "open" && cmd.id) {
        void action(() => handleLocalDeepLink(cmd.id, cmd.origin || "", cmd.folder || ""))();
      } else if (cmd.action === "settings") {
        if (!document.body.classList.contains("is-settings-mode")) {
          void navigateWorkspace("settings");
        }
      } else if (cmd.action === "sync") {
        void commands.refreshFilesWithFeedback();
      }
    });
    es.onerror = () => {};
  }

  async function showWorkspaceView({ fromHistory = false, forceRefresh = false } = {}) {
    const inAppShell = !$("manager").hidden || ($("settings-view") && !$("settings-view").hidden);
    if (!inAppShell) return;
    const locKey = currentLocationKey();
    if (fromHistory) {
      if (restoringSettingsHistory) {
        restoringSettingsHistory = false;
        lastHandledLocation = locKey;
        return;
      }
      if (locKey === lastHandledLocation) return;
    }
    const route = parseWorkspaceHash();
    const view = route.view;
    if (view !== "settings" && document.body.classList.contains("is-settings-mode")) {
      const allowed = await ensureCanLeaveSettings();
      if (!allowed) {
        if (fromHistory) {
          restoringSettingsHistory = true;
          history.pushState(null, "", location.pathname + location.search + "#settings");
          restoringSettingsHistory = false;
          lastHandledLocation = currentLocationKey();
        }
        return;
      }
    }
    lastHandledLocation = locKey;
    closeActiveActionMenu();
    contextMenu.close(false);
    if (view === "open" && route.entryId) {
      await handleLocalDeepLink(route.entryId, route.origin, route.folder);
      return;
    }
    if (view === "settings") {
      setSettingsMode(true);
      syncWorkspaceNav("settings");
      await commands.refreshLocalSettingsPage();
      return;
    }
    state.lastWorkspaceView = view;
    setSettingsMode(false);
    $("file-view").hidden = view !== "files";
    $("links-view").hidden = view !== "links";
    $("tokens-view").hidden = view !== "tokens";
    syncWorkspaceNav(view);
    if (view === "links") {
      commands.resetLinksPage();
      await commands.refreshLinks(commands.loadFolderTree());
    } else if (view === "tokens") {
      await commands.refreshTokens(commands.loadFolderTree());
    } else {
      let folderChanged = false;
      if (fromHistory && route.folderId !== currentFolder()) {
        const restored = route.folderId ? folderPath(route.folderId) : [];
        if (route.folderId && !restored.length) {
          state.folders = [];
          syncWorkspaceLocation("", { replace: true });
          lastHandledLocation = currentLocationKey();
        } else {
          state.folders = restored;
        }
        state.selectedBatchMap.clear();
        commands.resetFilters();
        folderChanged = true;
      }
      if (forceRefresh || folderChanged || !state.filesLoaded) {
        await commands.refreshFiles();
      }
    }
  }

  async function navigateWorkspace(view) {
    if (view !== "settings" && !(await ensureCanLeaveSettings())) return;
    const hash = view === "links" ? "#links" : view === "tokens" ? "#tokens" : view === "settings" ? "#settings" : folderHash(currentFolder());
    syncWorkspaceLocation(hash);
    await action(() => showWorkspaceView())();
  }

  async function goRoot() {
    if (!(await ensureCanLeaveSettings())) return;
    state.folders = [];
    state.selectedBatchMap.clear();
    commands.resetFilters();
    commands.setAdminSidebarOpen(false);
    syncWorkspaceLocation("");
    await showWorkspaceView({ forceRefresh: true });
  }

  $("manage-files").addEventListener("click", () => void navigateWorkspace("files"));
  $("manage-links").addEventListener("click", () => void navigateWorkspace("links"));
  $("manage-tokens").addEventListener("click", () => void navigateWorkspace("tokens"));
  $("back-to-files").addEventListener("click", () => void navigateWorkspace("files"));
  $("back-from-tokens").addEventListener("click", () => void navigateWorkspace("files"));
  window.addEventListener("popstate", action(() => showWorkspaceView({ fromHistory: true })));
  window.addEventListener("hashchange", action(() => showWorkspaceView({ fromHistory: true })));
  document.querySelector(".brand-link")?.addEventListener("click", (event) => {
    if (!state.isLocalClient) return;
    event.preventDefault();
    void goRoot();
  });

  Object.assign(commands, {
    openWithSystemApp,
    openPreviewTab,
    openInLocalClient,
    handleLocalDeepLink,
    connectDesktopEvents,
    showWorkspaceView,
    navigateWorkspace,
    goRoot
  });
}
