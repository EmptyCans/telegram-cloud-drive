import { isClientOnlyFile } from "../media/media-types.js";
import { configureDiagnosticsRuntime, isDiagnosticsEnabled } from "../core/diagnostics.js";
import { clearCoverCache } from "../media/media-covers.js";
import { clearSavedMediaProgress } from "../media/media-controls.js";
import { localizeValue, translate } from "../core/drive-i18n.js";
import { copyLinkText, directImageAddress } from "../core/image-bed.js";
import {
  createContextMenuController,
  createToastManager,
  setAlertBox,
  setFieldInvalid
} from "../core/ui-feedback.js";

export function createAdminContext() {
  const $ = (id) => document.getElementById(id);
  const MiB = 1024 * 1024;
  const pageSize = 50;
  const toasts = createToastManager(translate);

  const state = {
    token: "",
    authenticated: false,
    sessionEpoch: 0,
    rememberSession: false,
    config: { title: "云盘", description: "", maxUploadMiB: 20, cookieAuth: true },
    isLocalClient: false,
    isDesktopApp: false,
    lastWorkspaceView: "files",
    folders: [],
    folderIndex: new Map(),
    expandedFolders: new Set(),
    visibleEntries: [],
    selectedBatchMap: new Map(),
    batchBusy: false,
    page: 0,
    query: "",
    tag: "",
    fileType: "",
    recursive: false,
    isRecursiveResults: false,
    listing: 0,
    uploading: false,
    uploadAbort: null,
    pendingUploadParent: undefined,
    moveTargets: null,
    stopCovers: undefined,
    draggedItem: undefined,
    uploadTarget: undefined,
    refererFolder: null,
    filesLoaded: false,
    activeActionMenu: null,
    recentImageResults: []
  };

  const commands = {};
  const logoutHooks = [];
  const onLogout = (hook) => {
    logoutHooks.push(hook);
  };

  function restoreActionMenu(entry) {
    if (!entry) return;
    const { menu } = entry;
    menu.classList.remove("action-panel-floating");
    menu.style.left = "";
    menu.style.top = "";
    if (state.activeActionMenu === entry) state.activeActionMenu = null;
  }

  function closeActiveActionMenu(restoreFocus = false) {
    if (!state.activeActionMenu) return;
    const current = state.activeActionMenu;
    restoreActionMenu(current);
    current.details.open = false;
    if (restoreFocus && current.summary.isConnected) current.summary.focus();
  }

  function positionFloatingActionMenu(entry = state.activeActionMenu) {
    if (!entry) return;
    const { details, summary, menu } = entry;
    if (!details.open || !details.isConnected) {
      restoreActionMenu(entry);
      return;
    }
    menu.classList.add("action-panel-floating");
    const summaryRect = summary.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(summaryRect.right - menuRect.width, window.innerWidth - menuRect.width - 8));
    const spaceBelow = window.innerHeight - summaryRect.bottom - 12;
    const spaceAbove = summaryRect.top - 12;
    const top = menuRect.height <= spaceBelow || spaceBelow >= spaceAbove
      ? Math.min(summaryRect.bottom + 6, Math.max(8, window.innerHeight - menuRect.height - 8))
      : Math.max(8, summaryRect.top - menuRect.height - 6);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  const contextMenu = createContextMenuController({
    onBeforeOpen: () => closeActiveActionMenu()
  });

  function attachFloatingActionMenu(details, summary, menu) {
    const actionEntry = { details, summary, menu };
    details.addEventListener("toggle", () => {
      if (details.open) {
        contextMenu.close(false);
        if (state.activeActionMenu && state.activeActionMenu !== actionEntry) closeActiveActionMenu();
        state.activeActionMenu = actionEntry;
        positionFloatingActionMenu(actionEntry);
        queueMicrotask(() => {
          if (details.open) menu.querySelector(":is(button, a):not(:disabled)")?.focus({ preventScroll: true });
        });
      } else {
        restoreActionMenu(actionEntry);
      }
    });
    menu.addEventListener("keydown", (event) => {
      const itemsList = [...menu.querySelectorAll(":is(button, a):not(:disabled)")];
      if (!itemsList.length) return;
      const idx = itemsList.indexOf(document.activeElement);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        itemsList[(idx + 1) % itemsList.length].focus();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        itemsList[(idx - 1 + itemsList.length) % itemsList.length].focus();
      } else if (event.key === "Home") {
        event.preventDefault();
        itemsList[0].focus();
      } else if (event.key === "End") {
        event.preventDefault();
        itemsList.at(-1).focus();
      }
    });
    menu.addEventListener("click", () => {
      const stillInMenu = menu.contains(document.activeElement);
      closeActiveActionMenu(stillInMenu);
    });
  }

  function clearFormValidation(form, errorEl) {
    setAlertBox(errorEl, "");
    for (const field of form?.querySelectorAll("[aria-invalid]") ?? []) {
      setFieldInvalid(field, false);
    }
  }

  function notice(message = "", level = false) {
    const isError = level === true || level === "error";
    const inAppShell = !$("manager").hidden || ($("settings-view") && !$("settings-view").hidden);
    if (!inAppShell) {
      setAlertBox($("notice"), message, { error: isError, toggleHidden: false });
      $("notice").classList.toggle("error", Boolean(message && isError));
      return null;
    }
    if (message) {
      const resolvedLevel = typeof level === "string" ? level : (level ? "error" : "success");
      return toasts.show(message, { level: resolvedLevel });
    }
    return null;
  }

  const publicOrigin = () => state.config.cloudOrigin || location.origin;
  const isWebRestricted = (item) => !state.isLocalClient && isClientOnlyFile(item);
  const localStreamAddress = (item) =>
    `${state.config.localStreamOrigin || location.origin}/stream/${encodeURIComponent(item.id)}/${encodeURIComponent(item.name)}`;
  const copyLocalStreamAddress = async (item) => {
    if (state.isLocalClient && state.config.enableWebDAV === false && state.config.enableWebUI === false) {
      notice(translate("本地流媒体服务已关闭，请先在「客户端设置」中开启本地 WebDAV。"), "info");
      return;
    }
    if (state.isLocalClient && state.config.streamTokenRequired) {
      const res = await api("/api/local/stream-url", { method: "POST", json: { id: item.id } });
      if (res?.url) {
        return copyLinkText(res.url, (msg) => notice(msg), "已复制临时流媒体地址（6 小时内有效）");
      }
    }
    return copyLinkText(localStreamAddress(item), (msg) => notice(msg), "已复制流媒体地址");
  };
  const copyCloudStreamAddress = async (item) => {
    const res = await api(`/api/entries/${encodeURIComponent(item.id)}/stream-url`, {
      method: "POST",
      json: { ttl: 3600 }
    });
    if (res?.url) {
      return copyLinkText(res.url, (msg) => notice(msg), "已复制临时流媒体地址（1 小时内有效）");
    }
  };
  const entryDirectImageUrl = (item) => directImageAddress(item, publicOrigin());
  const effectiveUploadLimitMiB = (inImageHost = false) =>
    (state.isLocalClient && !inImageHost ? (state.config.maxLocalUploadMiB || 2000) : state.config.maxUploadMiB);

  function currentFolder() {
    return state.folders.at(-1)?.id ?? "";
  }

  function folderPath(id) {
    const path = [];
    for (let current = state.folderIndex.get(id); current; current = state.folderIndex.get(current.parent_id)) {
      path.unshift(current);
    }
    return path;
  }

  function isImageHostFolder(id) {
    return folderPath(id).some((folder) => folder.image_host);
  }

  function itemPath(item) {
    return "/api/entries/" + item.id;
  }

  function folderHash(id) {
    return id ? "#folder/" + encodeURIComponent(id) : "";
  }

  function parseWorkspaceHash(hash = location.hash) {
    if (state.isLocalClient && location.search) {
      const qs = new URLSearchParams(location.search);
      const openId = (qs.get("open") || "").trim();
      if (openId) {
        return {
          view: "open",
          folderId: "",
          entryId: openId,
          folder: (qs.get("folder") || "").trim(),
          origin: (qs.get("origin") || "").trim()
        };
      }
    }
    if (hash === "#links") return { view: "links", folderId: "" };
    if (hash === "#tokens") return { view: "tokens", folderId: "" };
    if (hash === "#settings" && state.isLocalClient && state.config.canManageLocalConfig !== false) {
      return { view: "settings", folderId: "" };
    }
    const openMatch = /^#open\/([^/?#]+)(?:\?(.*))?$/.exec(hash);
    if (openMatch && state.isLocalClient) {
      const qs = new URLSearchParams(openMatch[2] || "");
      let entryId = openMatch[1];
      try {
        entryId = decodeURIComponent(entryId);
      } catch {}
      return {
        view: "open",
        folderId: "",
        entryId,
        folder: (qs.get("folder") || "").trim(),
        origin: (qs.get("origin") || "").trim()
      };
    }
    const match = /^#folder\/([^/?#]+)/.exec(hash);
    if (!match) return { view: "files", folderId: "" };
    try {
      return { view: "files", folderId: decodeURIComponent(match[1]) };
    } catch {
      return { view: "files", folderId: match[1] };
    }
  }

  function cleanWorkspaceSearch() {
    if (!location.search) return "";
    const qs = new URLSearchParams(location.search);
    const hadDeepLink = qs.has("open") || qs.has("folder") || qs.has("origin");
    if (!hadDeepLink) return location.search;
    qs.delete("open");
    qs.delete("folder");
    qs.delete("origin");
    const rest = qs.toString();
    return rest ? "?" + rest : "";
  }

  function syncWorkspaceLocation(hash, { replace = false } = {}) {
    const nextHash = hash ? (hash.startsWith("#") ? hash : "#" + hash) : "";
    const nextSearch = cleanWorkspaceSearch();
    if (location.search === nextSearch && location.hash === nextHash && (nextHash || !location.href.endsWith("#"))) return;
    const nextUrl = location.pathname + nextSearch + nextHash;
    if (replace) history.replaceState(null, "", nextUrl);
    else history.pushState(null, "", nextUrl);
  }

  function setSettingsMode(active) {
    const on = Boolean(active && state.isLocalClient);
    document.body.classList.toggle("is-settings-mode", on);
    if ($("settings-view")) $("settings-view").hidden = !on;
    if (on) {
      $("manager").hidden = true;
      $("account-actions").hidden = true;
    } else if (state.authenticated) {
      $("manager").hidden = false;
      $("account-actions").hidden = false;
    }
  }

  function syncWorkspaceNav(view) {
    const tabs = [["manage-files", "files"], ["manage-links", "links"], ["manage-tokens", "tokens"], ["settings", "settings"]];
    for (const [id, name] of tabs) {
      const el = $(id);
      if (!el) continue;
      if (view === name) el.setAttribute("aria-current", "page");
      else el.removeAttribute("aria-current");
    }
  }

  function updateUploadLimitText() {
    const limit = effectiveUploadLimitMiB(isImageHostFolder(currentFolder()));
    localizeValue($("admin-upload-limit"), () => translate("单文件上限 {limit} MiB", { limit }));
    commands.setAddDockMaxUploadMiB?.(limit);
  }

  function syncLoginFormMode(value) {
    const loginForm = $("login");
    if (!loginForm) return;
    const isLocal = Boolean(value?.localClient);
    const lanBlocked = Boolean(isLocal && value?.lanPasswordMissing);
    const heading = loginForm.querySelector("h2");
    if (heading) localizeValue(heading, () => translate(isLocal ? "本地访问验证" : "管理员登录"));
    const label = loginForm.querySelector('label[for="token"]');
    if (label) localizeValue(label, () => translate(isLocal ? "访问口令" : "管理员密钥"));
    const tokenInput = $("token");
    if (tokenInput) {
      localizeValue(tokenInput, () => translate(isLocal ? "输入外部 Web UI 访问口令" : "输入管理员密钥"), "placeholder");
      tokenInput.disabled = lanBlocked;
    }
    const hint = $("token-hint");
    if (hint) {
      localizeValue(hint, () => translate(
        isLocal
          ? "口令由本机客户端「设置 → 本地服务与桌面」配置，至少 8 个字符。"
          : "密钥源自部署环境变量 ADMIN_TOKEN，至少 8 个字符。"
      ));
    }
    const rememberBox = $("remember-session");
    if (rememberBox) rememberBox.disabled = lanBlocked;
    const submitBtn = loginForm.querySelector("button.primary");
    if (submitBtn) submitBtn.disabled = lanBlocked;
    const backLink = loginForm.querySelector(".login-back-link");
    if (backLink) backLink.hidden = isLocal;
  }

  function applyConfig(value) {
    state.config = value;
    state.isLocalClient = Boolean(value.localClient);
    state.isDesktopApp = Boolean(value.desktopApp);
    configureDiagnosticsRuntime({
      isLocalClient: state.isLocalClient,
      isDesktopApp: state.isDesktopApp,
      serverEnabled: typeof value.diagnosticsEnabled === "boolean" ? value.diagnosticsEnabled : undefined
    });
    const pickPlayerBtn = $("local-pick-player");
    if (pickPlayerBtn) pickPlayerBtn.hidden = !state.isDesktopApp;
    const pickFFmpegBtn = $("local-pick-ffmpeg");
    if (pickFFmpegBtn) pickFFmpegBtn.hidden = !state.isDesktopApp;
    const title = () => value.title === "云盘" ? translate("云盘") : value.title;
    localizeValue($("title"), title);
    $("description").textContent = value.description;
    $("description").hidden = !value.description;
    localizeValue(document.querySelector("title"), title);
    const localBadge = $("local-mode-badge");
    if (localBadge) {
      localBadge.hidden = !state.isLocalClient;
      localizeValue(localBadge, () => translate("本地"));
    }
    const localSyncBtn = $("local-sync");
    if (localSyncBtn) localSyncBtn.hidden = !state.isLocalClient;
    const settingsBtn = $("settings");
    if (settingsBtn) settingsBtn.hidden = Boolean(state.isLocalClient && value.canManageLocalConfig === false);
    const logoutBtn = $("logout");
    if (logoutBtn) logoutBtn.hidden = Boolean(state.isLocalClient && !value.localPasswordEnabled);
    syncLoginFormMode(value);
    const webdavHintEl = document.querySelector("#webdav-bar .webdav-hint");
    if (webdavHintEl && state.isLocalClient) {
      localizeValue(webdavHintEl, () => translate(
        value.enableWebDAV === false
          ? "本地 WebDAV 已关闭（可在「客户端设置」中开启）"
          : "本地全速挂载（支持 ≤2 GiB 读写与播放器拖动）"
      ));
    }
    updateUploadLimitText();
  }

  async function api(path, options = {}, responseType = "json") {
    const headers = new Headers(options.headers);
    if (state.token) headers.set("Authorization", "Bearer " + state.token);
    if (isDiagnosticsEnabled() && !path.startsWith("/api/local/diag")) {
      headers.set("X-TCD-Debug", "1");
    }
    if (options.json !== undefined) {
      headers.set("Content-Type", "application/json");
      options.body = JSON.stringify(options.json);
    }
    const credentials = options.credentials ?? "same-origin";
    const signal = options.signal ?? (responseType === "json" && typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(20000) : undefined);
    let response;
    try {
      response = await fetch(path, { ...options, credentials, headers, signal });
    } catch (error) {
      if (error?.name === "TimeoutError") throw Object.assign(new Error(translate("请求超时，请重试。")), { name: "TimeoutError" });
      if (error?.name === "AbortError") throw error;
      throw new Error(translate("网络连接失败，请重试。"));
    }
    if (!response.ok) {
      const { error, code } = await response.json().catch(() => ({}));
      if (response.status === 401) {
        if (state.isLocalClient && state.authenticated) {
          if (code === "LOCAL_AUTH_REQUIRED" || code === "LAN_PASSWORD_REQUIRED") {
            loggedOut();
          } else {
            throw Object.assign(
              new Error(translate("云端管理员密钥无效或已失效，请在「客户端设置」中更新密钥。")),
              { code, status: 401 }
            );
          }
        } else if (state.authenticated || path !== "/api/session") {
          loggedOut();
        }
      }
      const fallback = response.status === 429
        ? "请求过于频繁，请稍后重试。"
        : (response.status === 413 ? "文件超过上传限制。" : "请求失败，请稍后重试。");
      throw Object.assign(new Error(translate(error || fallback)), { code, status: response.status });
    }
    if (response.status === 204) return;
    return responseType === "blob" ? response.blob() : response.json();
  }

  function action(fn) {
    return async (...args) => {
      try {
        await fn(...args);
      } catch (error) {
        notice(error.message, true);
      }
    };
  }

  function button(label, onClick) {
    const element = document.createElement("button");
    element.type = "button";
    element.textContent = label;
    element.addEventListener("click", action(onClick));
    return element;
  }

  function localizedButton(source, onClick) {
    const element = button("", onClick);
    localizeValue(element, () => translate(source));
    return element;
  }

  function loggedOut() {
    if (state.isLocalClient && !state.config.localPasswordEnabled) return;
    state.listing += 1;
    state.authenticated = false;
    state.sessionEpoch += 1;
    state.rememberSession = false;
    state.token = "";
    state.filesLoaded = false;
    try {
      sessionStorage.removeItem("cloud-drive-token");
    } catch {}
    clearCoverCache();
    clearSavedMediaProgress();
    state.folders = [];
    state.folderIndex.clear();
    state.expandedFolders.clear();
    state.selectedBatchMap.clear();
    state.recentImageResults = [];
    commands.renderImageResults?.();
    commands.resetFilters?.();
    state.stopCovers?.disconnect();
    state.stopCovers = undefined;
    state.pendingUploadParent = undefined;
    closeActiveActionMenu();
    contextMenu.close(false);
    commands.closeAddDock?.({ reset: true });
    $("admin-image-config").hidden = true;
    $("admin-image-config-toggle").hidden = true;
    $("admin-image-config-toggle").setAttribute("aria-expanded", "false");
    $("toggle-image-host").hidden = true;
    $("entries").replaceChildren();
    $("folder-tree").replaceChildren();
    const wasActiveSession = !$("manager").hidden || !$("session-loading").hidden;
    if (wasActiveSession) setFieldInvalid($("token"), false);
    $("admin-image-subpath").value = "";
    $("admin-image-tags").value = "";
    state.refererFolder = null;
    for (const hook of logoutHooks) hook();
    $("session-loading").hidden = true;
    $("referer-dialog").close();
    $("preview-dialog").close();
    setSettingsMode(false);
    $("manager").hidden = $("account-actions").hidden = true;
    $("login").hidden = false;
  }

  async function loggedIn(optimistic = false) {
    const route = parseWorkspaceHash();
    const view = route.view;
    function revealManager() {
      $("session-loading").hidden = true;
      $("token").value = "";
      $("login").hidden = true;
      $("notice").textContent = "";
      if (view === "settings") {
        setSettingsMode(true);
        syncWorkspaceNav("settings");
        return;
      }
      const displayView = view === "open" ? "files" : view;
      state.lastWorkspaceView = displayView;
      setSettingsMode(false);
      $("file-view").hidden = displayView !== "files";
      $("links-view").hidden = displayView !== "links";
      $("tokens-view").hidden = displayView !== "tokens";
      syncWorkspaceNav(displayView);
    }
    if (optimistic) {
      $("login").hidden = true;
      const loading = $("session-loading");
      loading.classList.toggle("is-grid", (view === "files" || view === "open") && $("entries").classList.contains("entries-grid"));
      loading.classList.toggle("is-sidebar-collapsed", $("manager").classList.contains("is-sidebar-collapsed"));
      loading.hidden = false;
    }
    try {
      if (view === "links") {
        commands.resetLinksPage?.();
        await commands.refreshLinks(commands.loadFolderTree());
      } else if (view === "tokens") {
        await commands.refreshTokens(commands.loadFolderTree());
      } else if (view === "settings") {
        await Promise.all([
          commands.refreshLocalSettingsPage(),
          state.config.configured?.cloud === false ? Promise.resolve() : commands.loadFolderTree().catch(() => {})
        ]);
      } else if (view === "open" && route.entryId) {
        revealManager();
        await commands.handleLocalDeepLink(route.entryId, route.origin, route.folder);
        return;
      } else if (route.folderId) {
        await commands.loadFolderTree();
        const restored = folderPath(route.folderId);
        if (restored.length) {
          state.folders = restored;
        } else {
          state.folders = [];
          syncWorkspaceLocation("", { replace: true });
        }
        await commands.refreshFiles();
      } else {
        await commands.refreshFiles(null, commands.loadFolderTree());
      }
      revealManager();
    } catch (error) {
      $("session-loading").hidden = true;
      if ($("manager").hidden && (!state.isLocalClient || state.config.localPasswordEnabled)) {
        $("login").hidden = false;
      }
      throw error;
    }
  }

  return {
    $,
    MiB,
    pageSize,
    toasts,
    state,
    commands,
    onLogout,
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
    effectiveUploadLimitMiB,
    currentFolder,
    folderPath,
    isImageHostFolder,
    itemPath,
    folderHash,
    parseWorkspaceHash,
    cleanWorkspaceSearch,
    syncWorkspaceLocation,
    setSettingsMode,
    syncWorkspaceNav,
    updateUploadLimitText,
    applyConfig,
    api,
    action,
    button,
    localizedButton,
    loggedOut,
    loggedIn
  };
}

export function bindAuthForm(ctx) {
  const { $, state, api, notice, loggedIn, loggedOut } = ctx;

  $("toggle-token-visibility")?.addEventListener("click", () => {
    const input = $("token");
    const btn = $("toggle-token-visibility");
    const showing = input.type === "text";
    input.type = showing ? "password" : "text";
    btn.setAttribute("aria-pressed", String(!showing));
    localizeValue(btn, () => translate(showing ? "显示密钥" : "隐藏密钥"), "@aria-label");
    localizeValue(btn, () => translate(showing ? "显示密钥" : "隐藏密钥"), "title");
  });

  $("login").addEventListener("submit", async (event) => {
    event.preventDefault();
    const loginButton = event.submitter ?? $("login").querySelector("button:not(.password-toggle)");
    if (loginButton.disabled) return;
    const tokenInput = $("token");
    const secret = tokenInput.value.trim();
    const remember = Boolean($("remember-session")?.checked);
    if (!secret) {
      setFieldInvalid(tokenInput, true);
      notice(translate(state.isLocalClient ? "请输入外部 Web UI 访问口令" : "请输入管理员密钥"), true);
      tokenInput.focus();
      return;
    }
    if (secret.length < 8) {
      setFieldInvalid(tokenInput, true);
      notice(translate(state.isLocalClient ? "访问口令至少 8 个字符。" : "管理员密钥至少 8 个字符。"), true);
      tokenInput.focus();
      return;
    }
    setFieldInvalid(tokenInput, false);
    notice();
    loginButton.disabled = true;
    try {
      if (state.config.cookieAuth !== false) {
        await api("/api/session", {
          method: "POST",
          json: { token: secret, remember }
        });
        state.token = "";
        if (state.isLocalClient) {
          const freshCfg = await api("/api/config");
          ctx.applyConfig(freshCfg);
        }
      } else {
        state.token = secret;
      }
      state.authenticated = true;
      state.rememberSession = remember;
      state.sessionEpoch += 1;
      await loggedIn();
    } catch (error) {
      state.authenticated = false;
      state.token = "";
      setFieldInvalid(tokenInput, true);
      notice(error.message, true);
      tokenInput.focus();
    } finally {
      loginButton.disabled = false;
    }
  });

  $("logout").addEventListener("click", async () => {
    try {
      await fetch("/api/session", { method: "DELETE", credentials: "same-origin" });
    } catch {}
    loggedOut();
    notice();
  });
}
