import { clearCoverCache } from "../media/media-covers.js";
import {
  isDiagnosticsEnabled,
  openDiagnosticsDrawer,
  setDiagnosticsEnabled,
  subscribeDiagnostics
} from "../core/diagnostics.js";
import { localizeValue, translate } from "../core/drive-i18n.js";
import { formatEntrySize } from "../core/entry-format.js";
import { copyLinkText } from "../core/image-bed.js";
import { confirmAction, setAlertBox, setFieldInvalid } from "../core/ui-feedback.js";

export function initSettingsModule(ctx) {
  const {
    $,
    state,
    commands,
    onLogout,
    clearFormValidation,
    notice,
    applyConfig,
    api,
    loggedOut
  } = ctx;

  let localConfigData = null;
  let localProxyMode = "auto";
  let localSettingsSection = "cloud";
  let localBaselineSnapshot = "";

  function displayListenHost(listen) {
    const raw = String(listen || "127.0.0.1:8788").trim();
    if (raw.startsWith("0.0.0.0:")) return "127.0.0.1:" + raw.slice("0.0.0.0:".length);
    if (raw.startsWith("[::]:")) return "127.0.0.1:" + raw.slice("[::]:".length);
    if (raw.startsWith(":")) return "127.0.0.1" + raw;
    return raw;
  }

  function formatShortConfigPath(path) {
    const raw = String(path || "").trim();
    if (!raw) return "config.toml";
    const parts = raw.split(/[/\\]+/).filter(Boolean);
    return parts.length >= 2 ? parts.slice(-2).join("/") : raw;
  }

  function setLocalInlineStatus(el, text = "", kind = "") {
    if (!el) return;
    el.textContent = text;
    el.hidden = !text;
    el.classList.remove("is-success", "is-error", "is-info");
    if (kind) el.classList.add(`is-${kind}`);
  }

  function setSettingsSection(section, { scrollTop = true } = {}) {
    const valid = ["cloud", "telegram", "network", "services"].includes(section) ? section : "cloud";
    localSettingsSection = valid;
    for (const tab of document.querySelectorAll(".settings-nav-item[data-settings-section]")) {
      const active = tab.dataset.settingsSection === valid;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
    }
    for (const panel of document.querySelectorAll(".settings-panel[data-settings-panel]")) {
      panel.hidden = panel.dataset.settingsPanel !== valid;
    }
    if (scrollTop) {
      const canvas = $("settings-canvas");
      if (canvas) canvas.scrollTop = 0;
    }
  }

  function revealSettingsField(field) {
    const panel = field?.closest?.("[data-settings-panel]")?.dataset.settingsPanel;
    if (panel && panel !== localSettingsSection) setSettingsSection(panel, { scrollTop: false });
    const details = field?.closest?.("details");
    if (details) details.open = true;
  }

  function captureLocalFormSnapshot() {
    const form = $("local-settings-form");
    if (!form) return "";
    const snapshot = { proxy_mode: localProxyMode };
    for (const el of form.elements) {
      if (!el.name || el.hasAttribute("data-drive-language")) continue;
      snapshot[el.name] = el.type === "checkbox" ? el.checked : el.value;
    }
    return JSON.stringify(snapshot);
  }

  function isLocalSettingsDirty() {
    return Boolean(localConfigData && captureLocalFormSnapshot() !== localBaselineSnapshot);
  }

  function updateLocalSettingsDock() {
    const dock = $("settings-save-dock");
    if (!dock || !localConfigData) return;
    const dirty = isLocalSettingsDirty();
    const needsSetup = !localConfigData.configured?.cloud;
    const hasRuntimeErr = Boolean(localConfigData.status?.mtproto_error || localConfigData.status?.external_error);
    dock.hidden = !dirty && !needsSetup && !hasRuntimeErr;
    const resetBtn = $("reset-local-settings");
    if (resetBtn) resetBtn.hidden = !dirty;
    const labelEl = $("settings-save-dock-label");
    if (labelEl) {
      const key = dirty
        ? "有未保存的更改"
        : (needsSetup ? "完成基础配置后保存并应用" : "检测到运行异常，可修改后保存重试");
      localizeValue(labelEl, () => translate(key));
    }
  }

  function syncLocalProxyModeUI(mode) {
    localProxyMode = mode || "auto";
    for (const btn of document.querySelectorAll("#local-proxy-mode [data-proxy-mode]")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.proxyMode === localProxyMode));
    }
    const urlRow = $("local-proxy-url-row");
    if (urlRow) urlRow.hidden = localProxyMode !== "manual";
    const cloudProxyRow = $("local-proxy-cloud-row");
    if (cloudProxyRow) cloudProxyRow.hidden = localProxyMode === "direct";
    const effEl = $("local-proxy-effective");
    if (effEl) {
      localizeValue(effEl, () => {
        if (localProxyMode === "direct") {
          return translate("已设为强制直连，不经过任何代理");
        }
        if (localProxyMode === "manual") {
          return translate("支持 http:// 与 socks5:// 代理地址");
        }
        const eff = localConfigData?.status?.effective_proxy;
        const src = localConfigData?.status?.proxy_source;
        return eff
          ? translate("当前自动生效：{proxy}（{source}）", { proxy: eff, source: src || "auto" })
          : translate("当前未检测到系统或环境变量代理，将直连 Telegram");
      });
    }
  }

  function isLoopbackListenHost(listen) {
    const raw = String(listen || "127.0.0.1:8788").trim().toLowerCase();
    return raw.startsWith("127.") || raw.startsWith("[::1]:") || raw.startsWith("localhost:");
  }

  function syncLocalServerFieldStates() {
    const form = $("local-settings-form");
    if (!form) return;
    const webUIOn = form.elements.namedItem("server_enable_web_ui").checked;
    const webDAVOn = form.elements.namedItem("server_enable_webdav").checked;
    const listenInput = form.elements.namedItem("server_listen");
    listenInput.disabled = !webUIOn && !webDAVOn;
    const webuiPassInput = form.elements.namedItem("server_web_ui_password");
    if (webuiPassInput) webuiPassInput.disabled = !webUIOn;
    const clearWebuiCheck = form.elements.namedItem("server_clear_web_ui_password");
    if (clearWebuiCheck) clearWebuiCheck.disabled = !webUIOn;
    const hintEl = $("local-webui-pass-hint");
    if (hintEl) {
      const hasSaved = Boolean(localConfigData?.server?.has_web_ui_password) && !clearWebuiCheck?.checked;
      const hasNew = Boolean(webuiPassInput?.value);
      const nonLoopback = webUIOn && !isLoopbackListenHost(listenInput.value);
      if (nonLoopback && !hasSaved && !hasNew) {
        localizeValue(hintEl, () => translate("当前监听地址对局域网开放，未设置访问口令时将自动拦截所有非本机 Web UI 访问"));
      } else {
        localizeValue(hintEl, () => translate("监听 0.0.0.0 供手机或平板局域网访问时必须设置口令；未设置口令时将自动拦截非本机连接"));
      }
    }
    const preview = $("local-webdav-preview");
    if (preview) preview.hidden = !webDAVOn;
    const urlEl = $("local-settings-webdav-url");
    if (urlEl) urlEl.textContent = `http://${displayListenHost(listenInput.value || "127.0.0.1:8788")}/dav/`;
  }

  function syncFFmpegStatusHint(data = localConfigData) {
    const hintEl = $("local-ffmpeg-status-hint");
    if (!hintEl) return;
    const configuredFF = data?.desktop?.ffmpeg_path || "";
    const detectedFF = data?.status?.ffmpeg_detected || "";
    const available = Boolean(data?.status?.ffmpeg_available);
    localizeValue(hintEl, () => {
      if (configuredFF) {
        return available
          ? translate("当前使用手动指定的 FFmpeg 路径；用于本地视频封面补齐与进度条关键帧预览")
          : translate("当前手动指定的 FFmpeg 路径不可用，请检查路径或点击「自动探测」");
      }
      if (detectedFF) {
        return translate("默认使用系统自动探测结果；用于本地视频封面补齐与进度条关键帧预览");
      }
      return translate("未检测到系统 FFmpeg（可安装后点击「自动探测」或手动指定路径以开启视频关键帧预览）");
    });
  }

  function populateLocalConfigForm(data) {
    localConfigData = data;
    const form = $("local-settings-form");
    if (!form || !data) return;
    clearFormValidation(form, $("local-settings-error"));

    const cloudReady = Boolean(data.configured?.cloud);
    $("local-onboarding-callout").hidden = cloudReady;
    const backBtn = $("back-from-settings");
    if (backBtn) backBtn.disabled = !cloudReady;
    const cloudSiteSettingsBtn = $("local-open-cloud-site-settings");
    if (cloudSiteSettingsBtn) cloudSiteSettingsBtn.disabled = !cloudReady;

    const fullPath = data.config_path || "";
    $("local-config-path").textContent = formatShortConfigPath(fullPath);
    const copyPathBtn = $("local-copy-config-path");
    if (copyPathBtn) {
      localizeValue(
        copyPathBtn,
        () => (fullPath ? `${fullPath} — ${translate("复制配置文件路径")}` : translate("复制配置文件路径")),
        "title"
      );
    }

    const mtBadge = $("local-status-mtproto");
    const mtState = data.status?.mtproto_state || "unconfigured";
    const mtLabels = {
      ready: "已就绪",
      connecting: "连接中…",
      disabled: "已关闭",
      error: "异常",
      unconfigured: "未配置"
    };
    localizeValue(mtBadge, () => translate(mtLabels[mtState] || "未配置"));
    mtBadge.className = "settings-telemetry-state " + (mtState === "ready" ? "is-ok" : mtState === "connecting" ? "is-warn" : mtState === "error" ? "is-error" : "is-muted");
    if ($("settings-nav-dot-tg")) $("settings-nav-dot-tg").hidden = mtState !== "error";

    const chBadge = $("local-status-channel");
    const bound = Boolean(data.status?.channel_bound);
    localizeValue(chBadge, () => translate(bound ? "已绑定" : "未绑定"));
    chBadge.className = "settings-telemetry-state " + (bound ? "is-ok" : "is-muted");

    const extBadge = $("local-status-external");
    const extOn = Boolean(data.status?.external_listening);
    const extErr = data.status?.external_error || "";
    localizeValue(extBadge, () => (extErr
      ? translate("监听失败")
      : (extOn ? translate("运行中") : translate("已关闭"))));
    extBadge.className = "settings-telemetry-state " + (extErr ? "is-error" : extOn ? "is-ok" : "is-muted");
    if ($("settings-nav-dot-ext")) $("settings-nav-dot-ext").hidden = !extErr;

    const warnings = [];
    if (data.status?.mtproto_error) warnings.push(`MTProto: ${data.status.mtproto_error}`);
    if (extErr) warnings.push(`Server: ${extErr}`);
    const warnEl = $("local-runtime-warning");
    warnEl.textContent = warnings.join("\n");
    warnEl.hidden = warnings.length === 0;

    form.elements.namedItem("cloud_base_url").value = data.cloud?.base_url || "";
    const adminTokenInput = form.elements.namedItem("cloud_admin_token");
    adminTokenInput.value = "";
    adminTokenInput.type = "password";
    localizeValue(
      adminTokenInput,
      () => (data.cloud?.has_admin_token
        ? translate("已配置（{masked}，留空保持不变）", { masked: data.cloud.admin_token_masked || "••••••" })
        : translate("填入云端签发的设备专用凭证（推荐）或 ADMIN_TOKEN")),
      "placeholder"
    );

    form.elements.namedItem("tg_api_id").value = data.telegram?.api_id > 0 ? String(data.telegram.api_id) : "";
    const apiHashInput = form.elements.namedItem("tg_api_hash");
    apiHashInput.value = "";
    apiHashInput.type = "password";
    localizeValue(
      apiHashInput,
      () => (data.telegram?.has_api_hash
        ? translate("已配置（{masked}，留空保持不变）", { masked: data.telegram.api_hash_masked || "••••••" })
        : translate("从 my.telegram.org 获取")),
      "placeholder"
    );

    const botTokenInput = form.elements.namedItem("tg_bot_token");
    botTokenInput.value = "";
    botTokenInput.type = "password";
    localizeValue(
      botTokenInput,
      () => (data.telegram?.has_bot_token
        ? translate("已配置（{masked}，留空保持不变）", { masked: data.telegram.bot_token_masked || "••••••" })
        : translate("建议使用独立 Bot B（与云端 Bot A 分开）")),
      "placeholder"
    );

    form.elements.namedItem("tg_storage_chat_id").value = data.telegram?.storage_chat_id || "";
    form.elements.namedItem("tg_upload_threads").value = String(data.telegram?.upload_threads ?? 4);
    form.elements.namedItem("tg_download_prefetch_mib").value = String(data.telegram?.download_prefetch_mib ?? 4);

    form.elements.namedItem("proxy_url").value = data.proxy?.url || "";
    form.elements.namedItem("proxy_cloud").checked = data.proxy?.proxy_cloud !== false;
    syncLocalProxyModeUI(data.proxy?.mode || "auto");

    form.elements.namedItem("server_enable_web_ui").checked = data.server?.enable_web_ui !== false;
    form.elements.namedItem("server_enable_webdav").checked = data.server?.enable_webdav !== false;
    form.elements.namedItem("server_prefer_cloud_preview").checked = Boolean(data.server?.prefer_cloud_preview);
    form.elements.namedItem("server_media_cache_max_mib").value = String(data.server?.media_cache_max_mib ?? 200);
    const cacheUsageEl = $("local-cache-usage");
    if (cacheUsageEl) {
      const cBytes = Number(data.status?.cache_bytes ?? 0);
      const cFiles = Number(data.status?.cache_files ?? 0);
      localizeValue(cacheUsageEl, () => (cFiles > 0
        ? translate("已缓存 {size}（{count} 项）", { size: formatEntrySize(cBytes), count: cFiles })
        : translate("暂无本地缓存")));
    }
    form.elements.namedItem("server_listen").value = data.server?.listen || "127.0.0.1:8788";
    const webuiPassInput = form.elements.namedItem("server_web_ui_password");
    if (webuiPassInput) {
      webuiPassInput.value = "";
      webuiPassInput.type = "password";
      localizeValue(
        webuiPassInput,
        () => (data.server?.has_web_ui_password
          ? translate("已设置访问口令（留空保持不变）")
          : translate("口令（至少 8 位；本机 127.0.0.1 留空免密）")),
        "placeholder"
      );
    }
    const clearWebuiRow = $("local-webui-clear-row");
    if (clearWebuiRow) clearWebuiRow.hidden = !data.server?.has_web_ui_password;
    const clearWebuiInput = form.elements.namedItem("server_clear_web_ui_password");
    if (clearWebuiInput) clearWebuiInput.checked = false;
    form.elements.namedItem("server_webdav_username").value = data.server?.webdav_username || "";
    const davPassInput = form.elements.namedItem("server_webdav_password");
    davPassInput.value = "";
    davPassInput.type = "password";
    localizeValue(
      davPassInput,
      () => (data.server?.has_webdav_password
        ? translate("已设置密码（留空保持不变）")
        : translate("密码（留空免密）")),
      "placeholder"
    );
    const clearRow = $("local-webdav-clear-row");
    clearRow.hidden = !data.server?.has_webdav_password;
    form.elements.namedItem("server_clear_webdav_password").checked = false;

    form.elements.namedItem("sync_interval_seconds").value = String(data.sync?.interval_seconds ?? 30);
    form.elements.namedItem("sync_page_size").value = String(data.sync?.page_size ?? 500);
    form.elements.namedItem("desktop_close_to_tray").checked = data.desktop?.close_to_tray !== false;
    form.elements.namedItem("desktop_start_minimized").checked = Boolean(data.desktop?.start_minimized);
    const playerInput = form.elements.namedItem("desktop_external_player");
    if (playerInput) playerInput.value = data.desktop?.external_player || "";

    const ffmpegInput = form.elements.namedItem("desktop_ffmpeg_path");
    const configuredFF = data.desktop?.ffmpeg_path || "";
    const detectedFF = data.status?.ffmpeg_detected || "";
    if (ffmpegInput) {
      ffmpegInput.value = configuredFF || detectedFF;
    }
    syncFFmpegStatusHint(data);

    const diagCheck = form.elements.namedItem("desktop_diagnostics_enabled");
    if (diagCheck) {
      diagCheck.checked = Boolean(data.desktop?.diagnostics_enabled);
    }
    const openDiagBtn = $("local-open-diag-console");
    if (openDiagBtn) {
      openDiagBtn.disabled = !Boolean(data.desktop?.diagnostics_enabled || isDiagnosticsEnabled());
    }

    for (const toggleBtn of form.querySelectorAll(".dialog-secret-toggle")) {
      toggleBtn.setAttribute("aria-pressed", "false");
    }
    syncLocalServerFieldStates();
    localBaselineSnapshot = captureLocalFormSnapshot();
    updateLocalSettingsDock();
  }

  async function loadLocalConfig() {
    const data = await api("/api/local/config");
    populateLocalConfigForm(data);
    return data;
  }

  async function refreshLocalSettingsPage() {
    setSettingsSection(localSettingsSection);
    setLocalInlineStatus($("local-test-cloud-result"));
    setLocalInlineStatus($("local-bind-channel-result"));
    clearFormValidation($("local-settings-form"), $("local-settings-error"));
    try {
      await loadLocalConfig();
    } catch (error) {
      setAlertBox($("local-settings-error"), error.message, { error: true });
    }
  }

  async function confirmLeaveLocalSettings() {
    if (!localConfigData?.configured?.cloud && state.config.configured?.cloud === false) {
      notice(translate("请先在「本地客户端」中配置并保存云端地址与管理员密钥。"), "info");
      return false;
    }
    if (!isLocalSettingsDirty()) return true;
    const ok = await confirmAction({
      title: "放弃未保存的更改？",
      message: translate("你有尚未保存的客户端设置更改，离开后这些修改将丢失。"),
      confirmLabel: translate("放弃并返回"),
      danger: true
    }, translate);
    if (!ok) return false;
    populateLocalConfigForm(localConfigData);
    return true;
  }

  async function exitLocalSettings() {
    if (!(await confirmLeaveLocalSettings())) return;
    await commands.navigateWorkspace(state.lastWorkspaceView || "files");
  }

  function collectLocalConfigPayload() {
    const form = $("local-settings-form");
    const errorEl = $("local-settings-error");
    clearFormValidation(form, errorEl);

    const baseURL = form.elements.namedItem("cloud_base_url").value.trim().replace(/\/+$/, "");
    const adminToken = form.elements.namedItem("cloud_admin_token").value.trim();
    const apiIDRaw = form.elements.namedItem("tg_api_id").value.trim();
    const apiID = apiIDRaw === "" ? 0 : Number(apiIDRaw);
    const apiHash = form.elements.namedItem("tg_api_hash").value.trim();
    const botToken = form.elements.namedItem("tg_bot_token").value.trim();
    const chatIDStr = form.elements.namedItem("tg_storage_chat_id").value.trim();
    const proxyURL = form.elements.namedItem("proxy_url").value.trim();
    const listen = form.elements.namedItem("server_listen").value.trim() || "127.0.0.1:8788";
    const interval = Number(form.elements.namedItem("sync_interval_seconds").value);
    const pageSizeVal = Number(form.elements.namedItem("sync_page_size").value);
    const uploadThreads = Number(form.elements.namedItem("tg_upload_threads").value);
    const prefetchMiB = Number(form.elements.namedItem("tg_download_prefetch_mib").value);

    const failField = (field, message) => {
      revealSettingsField(field);
      setFieldInvalid(field, true);
      setAlertBox(errorEl, message, { error: true });
      field.focus();
      return null;
    };

    if (baseURL) {
      let parsedBase = null;
      try {
        parsedBase = new URL(baseURL);
      } catch {}
      if (!parsedBase || (parsedBase.protocol !== "http:" && parsedBase.protocol !== "https:")) {
        return failField(form.elements.namedItem("cloud_base_url"), translate("云端地址须为有效的 http:// 或 https:// URL"));
      }
    } else if (adminToken) {
      return failField(form.elements.namedItem("cloud_base_url"), translate("请填写云端地址（以 http:// 或 https:// 开头）"));
    }
    if (localProxyMode === "manual" && !proxyURL) {
      return failField(form.elements.namedItem("proxy_url"), translate("手动代理模式请填写代理地址（如 http://127.0.0.1:7897 或 socks5://127.0.0.1:1080）"));
    }
    if (!Number.isInteger(interval) || interval < 5 || interval > 3600) {
      return failField(form.elements.namedItem("sync_interval_seconds"), translate("后台同步间隔须为 5–3600 秒的整数"));
    }
    if (!Number.isInteger(pageSizeVal) || pageSizeVal < 50 || pageSizeVal > 1000) {
      return failField(form.elements.namedItem("sync_page_size"), translate("单页同步条数须为 50–1000 的整数"));
    }
    if (!Number.isInteger(uploadThreads) || uploadThreads < 1 || uploadThreads > 8) {
      return failField(form.elements.namedItem("tg_upload_threads"), translate("上传并发线程须为 1–8 的整数"));
    }
    if (!Number.isInteger(prefetchMiB) || prefetchMiB < 1 || prefetchMiB > 32) {
      return failField(form.elements.namedItem("tg_download_prefetch_mib"), translate("下载预读窗口须为 1–32 MiB 的整数"));
    }
    if (apiIDRaw !== "" && (!Number.isInteger(apiID) || apiID <= 0)) {
      return failField(form.elements.namedItem("tg_api_id"), translate("API ID 必须为正整数"));
    }
    if (chatIDStr && !/^-?\d+$/.test(chatIDStr)) {
      return failField(form.elements.namedItem("tg_storage_chat_id"), translate("存储频道 ID 须为数字（例如 -1001234567890）"));
    }

    const cloudPayload = { base_url: baseURL };
    if (adminToken) cloudPayload.admin_token = adminToken;

    const tgPayload = {
      api_id: apiID,
      storage_chat_id: chatIDStr,
      upload_threads: uploadThreads,
      download_prefetch_mib: prefetchMiB
    };
    if (apiHash) tgPayload.api_hash = apiHash;
    if (botToken) tgPayload.bot_token = botToken;

    const mediaCacheMiB = Number(form.elements.namedItem("server_media_cache_max_mib").value);
    if (!Number.isInteger(mediaCacheMiB) || mediaCacheMiB < 0 || mediaCacheMiB > 4096) {
      return failField(form.elements.namedItem("server_media_cache_max_mib"), translate("本地媒体缓存上限须为 0–4096 MiB 的整数"));
    }

    const clearWebuiPass = Boolean(form.elements.namedItem("server_clear_web_ui_password")?.checked);
    const webuiPass = form.elements.namedItem("server_web_ui_password")?.value || "";
    if (!clearWebuiPass && webuiPass && webuiPass.length < 8) {
      return failField(
        form.elements.namedItem("server_web_ui_password"),
        translate("外部 Web UI 访问口令至少 8 个字符（留空保持不变）")
      );
    }

    const serverPayload = {
      listen,
      enable_web_ui: form.elements.namedItem("server_enable_web_ui").checked,
      enable_webdav: form.elements.namedItem("server_enable_webdav").checked,
      clear_web_ui_password: clearWebuiPass,
      prefer_cloud_preview: form.elements.namedItem("server_prefer_cloud_preview").checked,
      media_cache_max_mib: mediaCacheMiB,
      webdav_username: form.elements.namedItem("server_webdav_username").value.trim(),
      clear_webdav_password: form.elements.namedItem("server_clear_webdav_password").checked
    };
    if (!clearWebuiPass && webuiPass) serverPayload.web_ui_password = webuiPass;
    const davPass = form.elements.namedItem("server_webdav_password").value;
    if (davPass) serverPayload.webdav_password = davPass;

    return {
      cloud: cloudPayload,
      telegram: tgPayload,
      proxy: {
        mode: localProxyMode,
        url: localProxyMode === "manual" ? proxyURL : "",
        proxy_cloud: form.elements.namedItem("proxy_cloud").checked
      },
      sync: {
        interval_seconds: interval,
        page_size: Number.isInteger(pageSizeVal) ? pageSizeVal : 500
      },
      server: serverPayload,
      desktop: {
        close_to_tray: form.elements.namedItem("desktop_close_to_tray").checked,
        start_minimized: form.elements.namedItem("desktop_start_minimized").checked,
        external_player: (form.elements.namedItem("desktop_external_player")?.value || "").trim(),
        ffmpeg_path: (form.elements.namedItem("desktop_ffmpeg_path")?.value || "").trim(),
        diagnostics_enabled: Boolean(form.elements.namedItem("desktop_diagnostics_enabled")?.checked)
      }
    };
  }

  async function saveLocalSettings({ showNotice = true } = {}) {
    const payload = collectLocalConfigPayload();
    if (!payload) return null;
    const saveBtn = $("save-local-settings");
    const errorEl = $("local-settings-error");
    if (saveBtn) saveBtn.disabled = true;
    try {
      const saved = await api("/api/local/config", {
        method: "PUT",
        json: payload,
        signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(30000) : undefined
      });
      populateLocalConfigForm(saved);
      const freshCfg = await api("/api/config");
      applyConfig(freshCfg);
      if (saved.configured?.cloud) {
        await commands.loadFolderTree();
        state.filesLoaded = false;
      }
      if (showNotice) {
        if (saved.status?.mtproto_error || saved.status?.external_error) {
          notice(translate("配置已保存，但部分后台服务启动异常，请查看上方状态提示。"), "info");
        } else {
          notice(translate("本地客户端配置已保存并热生效。"));
        }
      }
      return saved;
    } catch (error) {
      setAlertBox(errorEl, error.message, { error: true });
      errorEl?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      return null;
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  function openCloudSiteSettingsDialog() {
    const form = $("settings-form");
    clearFormValidation(form, $("settings-form-error"));
    for (const name of ["title", "description", "maxUploadMiB"]) form.elements.namedItem(name).value = state.config[name];
    const mediaEdgeInput = form.elements.namedItem("mediaEdgeCache");
    if (mediaEdgeInput) mediaEdgeInput.checked = Boolean(state.config.mediaEdgeCache);
    if ($("settings-session-row")) {
      $("settings-session-row").hidden = state.isLocalClient || state.config.cookieAuth === false;
    }
    if ($("settings-diag-row")) {
      $("settings-diag-row").hidden = state.isLocalClient;
    }
    const cloudDiagInput = $("cloud-diagnostics-enabled");
    if (cloudDiagInput) cloudDiagInput.checked = isDiagnosticsEnabled();
    const cloudOpenDiagBtn = $("cloud-open-diag-console");
    if (cloudOpenDiagBtn) cloudOpenDiagBtn.disabled = !isDiagnosticsEnabled();
    $("settings-dialog").showModal();
  }

  $("back-from-settings")?.addEventListener("click", () => void exitLocalSettings());
  $("local-open-cloud-site-settings")?.addEventListener("click", () => {
    if (!localConfigData?.configured?.cloud && state.config.configured?.cloud === false) {
      notice(translate("请先在「本地客户端」中配置并保存云端地址与管理员密钥。"), "info");
      return;
    }
    openCloudSiteSettingsDialog();
  });
  $("settings").addEventListener("click", () => {
    if (state.isLocalClient) {
      if (state.config.canManageLocalConfig === false) {
        notice(translate("出于安全考虑，仅允许在运行客户端的本机修改客户端配置。"), "info");
        return;
      }
      if (!document.body.classList.contains("is-settings-mode")) {
        void commands.navigateWorkspace("settings");
      }
      return;
    }
    openCloudSiteSettingsDialog();
  });

  $("revoke-all-sessions")?.addEventListener("click", async () => {
    const btn = $("revoke-all-sessions");
    if (btn.disabled) return;
    const ok = await confirmAction({
      title: "下线所有已登录设备？",
      message: translate("将立即吊销所有浏览器上已签发的登录会话（包括当前浏览器），操作后需重新输入管理员密钥登录。"),
      confirmLabel: translate("全部下线"),
      danger: true
    }, translate);
    if (!ok) return;
    btn.disabled = true;
    try {
      await api("/api/session/revoke-all", { method: "POST" });
      $("settings-dialog").close();
      loggedOut();
      notice(translate("已吊销全部已登录设备会话，请重新登录。"));
    } catch (error) {
      setAlertBox($("settings-form-error"), error.message, { error: true });
    } finally {
      btn.disabled = false;
    }
  });

  const settingsNavTabs = [...document.querySelectorAll(".settings-nav-item[data-settings-section]")];
  for (const tab of settingsNavTabs) {
    tab.addEventListener("click", () => setSettingsSection(tab.dataset.settingsSection));
    tab.addEventListener("keydown", (event) => {
      const idx = settingsNavTabs.indexOf(tab);
      if (idx < 0) return;
      if (event.key === "ArrowDown" || event.key === "ArrowRight") {
        event.preventDefault();
        const next = settingsNavTabs[(idx + 1) % settingsNavTabs.length];
        setSettingsSection(next.dataset.settingsSection);
        next.focus();
      } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
        event.preventDefault();
        const prev = settingsNavTabs[(idx - 1 + settingsNavTabs.length) % settingsNavTabs.length];
        setSettingsSection(prev.dataset.settingsSection);
        prev.focus();
      } else if (event.key === "Home") {
        event.preventDefault();
        setSettingsSection(settingsNavTabs[0].dataset.settingsSection);
        settingsNavTabs[0].focus();
      } else if (event.key === "End") {
        event.preventDefault();
        const last = settingsNavTabs.at(-1);
        setSettingsSection(last.dataset.settingsSection);
        last.focus();
      }
    });
  }

  $("local-settings-form")?.elements.namedItem("desktop_diagnostics_enabled")?.addEventListener("change", (event) => {
    const openBtn = $("local-open-diag-console");
    if (openBtn) openBtn.disabled = !event.target.checked;
  });
  $("local-open-diag-console")?.addEventListener("click", async () => {
    const btn = $("local-open-diag-console");
    btn.disabled = true;
    try {
      if (!isDiagnosticsEnabled()) {
        await setDiagnosticsEnabled(true, { syncServer: true });
        if (localConfigData?.desktop) localConfigData.desktop.diagnostics_enabled = true;
        const diagCheck = $("local-settings-form")?.elements.namedItem("desktop_diagnostics_enabled");
        if (diagCheck) diagCheck.checked = true;
        localBaselineSnapshot = captureLocalFormSnapshot();
        updateLocalSettingsDock();
      }
      openDiagnosticsDrawer();
    } catch (error) {
      notice(error.message, true);
    } finally {
      btn.disabled = false;
    }
  });
  $("cloud-diagnostics-enabled")?.addEventListener("change", async (event) => {
    const checked = Boolean(event.target.checked);
    await setDiagnosticsEnabled(checked, { syncServer: false });
    const openBtn = $("cloud-open-diag-console");
    if (openBtn) openBtn.disabled = !checked;
    notice(translate(checked ? "已开启开发者诊断模式（Ctrl+Shift+D 呼出控制台）。" : "已关闭开发者诊断模式。"), "info");
  });
  $("cloud-open-diag-console")?.addEventListener("click", () => {
    $("settings-dialog")?.close();
    openDiagnosticsDrawer();
  });
  subscribeDiagnostics(() => {
    const cloudDiagInput = $("cloud-diagnostics-enabled");
    if (cloudDiagInput) cloudDiagInput.checked = isDiagnosticsEnabled();
    const cloudOpenDiagBtn = $("cloud-open-diag-console");
    if (cloudOpenDiagBtn) cloudOpenDiagBtn.disabled = !isDiagnosticsEnabled();
  });

  $("local-copy-config-path")?.addEventListener("click", () => {
    const fullPath = localConfigData?.config_path;
    if (fullPath) void copyLinkText(fullPath, (msg) => notice(msg), "已复制配置文件路径");
  });
  $("local-pick-player")?.addEventListener("click", async () => {
    const btn = $("local-pick-player");
    btn.disabled = true;
    try {
      const res = await api("/api/local/pick-file", {
        method: "POST",
        json: { title: translate("选择外部播放器") },
        signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(120000) : undefined
      });
      if (res?.path) {
        const input = $("local-settings-form")?.elements.namedItem("desktop_external_player");
        if (input) {
          input.value = res.path;
          updateLocalSettingsDock();
        }
      }
    } catch (error) {
      notice(error.message, true);
    } finally {
      btn.disabled = false;
    }
  });
  $("local-pick-ffmpeg")?.addEventListener("click", async () => {
    const btn = $("local-pick-ffmpeg");
    btn.disabled = true;
    try {
      const res = await api("/api/local/pick-file", {
        method: "POST",
        json: { title: translate("选择 FFmpeg 可执行文件") },
        signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(120000) : undefined
      });
      if (res?.path) {
        const input = $("local-settings-form")?.elements.namedItem("desktop_ffmpeg_path");
        if (input) {
          input.value = res.path;
          updateLocalSettingsDock();
        }
      }
    } catch (error) {
      notice(error.message, true);
    } finally {
      btn.disabled = false;
    }
  });
  $("local-detect-ffmpeg")?.addEventListener("click", async () => {
    const btn = $("local-detect-ffmpeg");
    btn.disabled = true;
    try {
      const res = await api("/api/local/detect-ffmpeg", { method: "POST" });
      const detected = res?.detected || "";
      if (localConfigData?.status) {
        localConfigData.status.ffmpeg_detected = detected;
      }
      const input = $("local-settings-form")?.elements.namedItem("desktop_ffmpeg_path");
      if (input) {
        input.value = detected;
        updateLocalSettingsDock();
      }
      if (detected) {
        notice(translate("已自动探测到 FFmpeg：{path}", { path: detected }));
      } else {
        notice(translate("未在系统环境变量或默认目录中探测到 FFmpeg"), "info");
      }
    } catch (error) {
      notice(error.message, true);
    } finally {
      btn.disabled = false;
    }
  });
  $("local-settings-form")?.addEventListener("input", (event) => {
    if (event.target?.hasAttribute?.("data-drive-language")) return;
    updateLocalSettingsDock();
  });
  $("local-settings-form")?.addEventListener("change", (event) => {
    if (event.target?.hasAttribute?.("data-drive-language")) return;
    updateLocalSettingsDock();
  });
  document.addEventListener("keydown", (event) => {
    if (!document.body.classList.contains("is-settings-mode")) return;
    if (document.querySelector("dialog[open]")) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (!$("save-local-settings")?.disabled) void saveLocalSettings({ showNotice: true });
      return;
    }
    if (event.key === "Escape" && !document.querySelector(".ui-select.is-open")) {
      event.preventDefault();
      void exitLocalSettings();
    }
  });
  $("reset-local-settings")?.addEventListener("click", () => {
    if (localConfigData) {
      populateLocalConfigForm(localConfigData);
      setLocalInlineStatus($("local-test-cloud-result"));
      setLocalInlineStatus($("local-bind-channel-result"));
      notice(translate("已还原未保存的更改。"), "info");
    }
  });
  for (const modeBtn of document.querySelectorAll("#local-proxy-mode [data-proxy-mode]")) {
    modeBtn.addEventListener("click", () => {
      syncLocalProxyModeUI(modeBtn.dataset.proxyMode);
      updateLocalSettingsDock();
    });
  }
  for (const toggleBtn of document.querySelectorAll("[data-secret-toggle]")) {
    toggleBtn.addEventListener("click", () => {
      const fieldName = toggleBtn.dataset.secretToggle;
      const input = $("local-settings-form")?.elements.namedItem(fieldName);
      if (!input) return;
      const showing = input.type === "text";
      input.type = showing ? "password" : "text";
      toggleBtn.setAttribute("aria-pressed", String(!showing));
      localizeValue(toggleBtn, () => translate(showing ? "显示密钥" : "隐藏密钥"), "@aria-label");
      localizeValue(toggleBtn, () => translate(showing ? "显示密钥" : "隐藏密钥"), "title");
    });
  }
  $("local-settings-form")?.elements.namedItem("server_enable_web_ui")?.addEventListener("change", syncLocalServerFieldStates);
  $("local-settings-form")?.elements.namedItem("server_enable_webdav")?.addEventListener("change", syncLocalServerFieldStates);
  $("local-settings-form")?.elements.namedItem("server_listen")?.addEventListener("input", syncLocalServerFieldStates);
  $("local-settings-form")?.elements.namedItem("server_web_ui_password")?.addEventListener("input", syncLocalServerFieldStates);
  $("local-settings-form")?.elements.namedItem("server_clear_web_ui_password")?.addEventListener("change", syncLocalServerFieldStates);
  $("local-copy-webdav")?.addEventListener("click", () => {
    const davUrl = $("local-settings-webdav-url")?.textContent;
    if (davUrl) void copyLinkText(davUrl, (msg) => notice(msg), "已复制 WebDAV 地址");
  });
  $("local-test-cloud")?.addEventListener("click", async () => {
    const form = $("local-settings-form");
    const btn = $("local-test-cloud");
    const resultEl = $("local-test-cloud-result");
    const baseURL = form.elements.namedItem("cloud_base_url").value.trim().replace(/\/+$/, "");
    const adminToken = form.elements.namedItem("cloud_admin_token").value.trim();
    btn.disabled = true;
    setLocalInlineStatus(resultEl, translate("正在测试连接…"), "info");
    try {
      const res = await api("/api/local/test-cloud", {
        method: "POST",
        json: { base_url: baseURL, admin_token: adminToken }
      });
      setLocalInlineStatus(
        resultEl,
        translate("连接成功：{title}（云端单文件上限 {limit} MiB）", { title: res.title || "云盘", limit: res.maxUploadMiB || 20 }),
        "success"
      );
    } catch (error) {
      setLocalInlineStatus(resultEl, error.message, "error");
    } finally {
      btn.disabled = false;
    }
  });
  $("local-bind-channel")?.addEventListener("click", async () => {
    const btn = $("local-bind-channel");
    const resultEl = $("local-bind-channel-result");
    btn.disabled = true;
    setLocalInlineStatus(resultEl, translate("正在保存并连接 Telegram，若几秒内未自动完成，请在存储频道发送任意一条消息…"), "info");
    try {
      const saved = await saveLocalSettings({ showNotice: false });
      if (!saved) {
        setLocalInlineStatus(resultEl);
        return;
      }
      const chatID = $("local-settings-form").elements.namedItem("tg_storage_chat_id").value.trim();
      const res = await api("/api/local/bind-channel", {
        method: "POST",
        json: { storage_chat_id: chatID },
        signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(70000) : undefined
      });
      setLocalInlineStatus(
        resultEl,
        translate("频道绑定成功：{title}", { title: res.title || res.chat_id }),
        "success"
      );
      await loadLocalConfig();
      applyConfig(await api("/api/config"));
    } catch (error) {
      setLocalInlineStatus(resultEl, error.message, "error");
    } finally {
      btn.disabled = false;
    }
  });
  $("local-clear-cache")?.addEventListener("click", async () => {
    const btn = $("local-clear-cache");
    btn.disabled = true;
    try {
      await api("/api/local/clear-cache", { method: "POST" });
      clearCoverCache();
      const cacheUsageEl = $("local-cache-usage");
      if (cacheUsageEl) localizeValue(cacheUsageEl, () => translate("暂无本地缓存"));
      notice(translate("已清理本地缩略图与媒体预览缓存。"));
    } catch (error) {
      setAlertBox($("local-settings-error"), error.message, { error: true });
    } finally {
      btn.disabled = false;
    }
  });
  $("local-full-resync")?.addEventListener("click", async () => {
    const btn = $("local-full-resync");
    btn.disabled = true;
    try {
      const res = await api("/api/local/sync?full=1", {
        method: "POST",
        signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(60000) : undefined
      });
      await commands.loadFolderTree();
      await commands.refreshFiles();
      notice(translate("全量重建镜像完成，共同步 {count} 条记录。", { count: res.applied_rows ?? 0 }));
    } catch (error) {
      setAlertBox($("local-settings-error"), error.message, { error: true });
    } finally {
      btn.disabled = false;
    }
  });
  $("local-settings-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    await saveLocalSettings({ showNotice: true });
  });
  $("settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.target;
    const errorEl = $("settings-form-error");
    clearFormValidation(form, errorEl);
    const titleInput = form.elements.namedItem("title");
    const maxInput = form.elements.namedItem("maxUploadMiB");
    const title = titleInput.value.trim();
    const maxUploadMiB = Number(maxInput.value);
    if (!title || !Number.isInteger(maxUploadMiB) || maxUploadMiB < 1 || maxUploadMiB > 20) {
      if (!title) setFieldInvalid(titleInput, true);
      if (!Number.isInteger(maxUploadMiB) || maxUploadMiB < 1 || maxUploadMiB > 20) setFieldInvalid(maxInput, true);
      setAlertBox(errorEl, translate("请填写站点名称，上传限制须为 1–20 MiB"), { error: true });
      (!title ? titleInput : maxInput).focus();
      return;
    }
    const submitBtn = form.querySelector("button.primary");
    if (submitBtn) submitBtn.disabled = true;
    try {
      const payload = {
        title,
        description: form.elements.namedItem("description").value.trim(),
        maxUploadMiB,
        mediaEdgeCache: Boolean(form.elements.namedItem("mediaEdgeCache")?.checked)
      };
      applyConfig(await api("/api/config", { method: "PUT", json: payload }));
      $("settings-dialog").close();
      notice(translate("设置已保存。其他地区可能稍后更新。"));
    } catch (error) {
      setAlertBox(errorEl, error.message, { error: true });
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  onLogout(() => {
    $("settings-dialog").close();
  });

  Object.assign(commands, {
    refreshLocalSettingsPage,
    confirmLeaveLocalSettings,
    exitLocalSettings,
    isLocalSettingsDirty
  });
}
