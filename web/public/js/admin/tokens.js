import { localizeValue, translate } from "../core/drive-i18n.js";
import { formatEntryDate, formatEntrySize } from "../core/entry-format.js";
import { copyLinkText } from "../core/image-bed.js";
import {
  confirmAction,
  createMoreIcon,
  joinMenuGroups,
  runVisualRefresh,
  setAlertBox,
  setFieldInvalid
} from "../core/ui-feedback.js";

export function initTokensModule(ctx) {
  const {
    $,
    MiB,
    toasts,
    state,
    commands,
    onLogout,
    contextMenu,
    closeActiveActionMenu,
    attachFloatingActionMenu,
    clearFormValidation,
    notice,
    folderPath,
    isImageHostFolder,
    api,
    localizedButton
  } = ctx;

  let tokensListing = 0;
  let tokenRecords = [];
  let editingTokenId = null;

  function showTokenSecret(secret, headingKey) {
    localizeValue($("token-secret-title"), () => translate(headingKey));
    $("token-secret-value").value = secret;
    const banner = $("token-secret-banner");
    banner.hidden = false;
    banner.scrollIntoView({ behavior: "smooth", block: "nearest" });
    $("copy-token-secret").focus({ preventScroll: true });
  }

  function populateTokenFolderOptions(scope, selectedId = "", deletedName = "") {
    const select = $("token-form").elements.namedItem("default_folder_id");
    const candidates = [...state.folderIndex.values()].filter((folder) =>
      scope === "image" ? (folder.image_host || isImageHostFolder(folder.id)) : true
    );
    const options = [
      new Option(translate("不绑定默认目录（调用时按路径或目录 ID 指定）"), ""),
      ...candidates.map((folder) => new Option("/" + folderPath(folder.id).map((item) => item.name).join("/"), folder.id))
    ];
    if (selectedId && !candidates.some((folder) => folder.id === selectedId)) {
      const label = (deletedName || selectedId) + translate("（原目录已失效）");
      options.splice(1, 0, new Option(label, selectedId));
    }
    select.replaceChildren(...options);
    select.value = selectedId || "";
  }

  function openTokenDialog(record = null) {
    editingTokenId = record?.id ?? null;
    const form = $("token-form");
    clearFormValidation(form, $("token-form-error"));
    localizeValue($("token-dialog-title"), () => translate(record ? "编辑 API 凭证" : "新建 API 凭证"));
    form.elements.namedItem("name").value = record?.name ?? "";
    const clientAccess = Boolean(record?.client_access);
    const clientField = form.elements.namedItem("client_access");
    if (clientField) clientField.checked = clientAccess;
    const scope = record?.scope ?? (clientAccess ? "none" : "image");
    const scopeSelect = form.elements.namedItem("scope");
    const webdavSelect = form.elements.namedItem("webdav_access");
    scopeSelect.value = scope;
    webdavSelect.value = record?.webdav_access ?? "none";
    scopeSelect.dispatchEvent(new Event("change"));
    webdavSelect.dispatchEvent(new Event("change"));
    populateTokenFolderOptions(scope, record?.default_folder_id ?? "", record?.default_folder_name ?? "");
    const folderSelect = form.elements.namedItem("default_folder_id");
    folderSelect.dispatchEvent(new Event("change"));
    form.elements.namedItem("daily_max_count").value = record?.daily_max_count ?? "";
    form.elements.namedItem("daily_max_mib").value = record?.daily_max_bytes
      ? Math.max(1, Math.round(record.daily_max_bytes / MiB))
      : "";
    $("token-dialog").showModal();
  }

  async function rotateToken(item) {
    const ok = await confirmAction({
      title: "替换密钥",
      message: translate("替换「{name}」的密钥？旧密钥将立即失效。", { name: item.name }),
      confirmLabel: translate("替换密钥"),
      danger: true
    }, translate);
    if (!ok) return;
    const { token: newSecret } = await api(`/api/tokens/${item.id}/rotate`, { method: "POST" });
    showTokenSecret(newSecret, "已替换凭证密钥（仅展示一次，旧密钥已失效）");
    await refreshTokens();
  }

  async function toggleTokenStatus(item) {
    const nextStatus = item.status === "active" ? "revoked" : "active";
    if (nextStatus === "revoked") {
      const ok = await confirmAction({
        title: "确定作废凭证？",
        message: translate("作废后使用该凭证的客户端（如 PicGo / Rclone）将立即被拒绝访问（可随时重新启用）。"),
        confirmLabel: translate("作废"),
        danger: true
      }, translate);
      if (!ok) return;
    }
    await api(`/api/tokens/${item.id}`, { method: "PATCH", json: { status: nextStatus } });
    await refreshTokens();
    notice(translate(nextStatus === "revoked" ? "已作废凭证「{name}」" : "已启用凭证「{name}」", { name: item.name }), nextStatus === "revoked" ? "info" : "success");
  }

  async function deleteToken(item) {
    const ok = await confirmAction({
      title: "确定永久删除？",
      message: translate("永久删除凭证「{name}」及其统计记录？", { name: item.name }),
      confirmLabel: translate("永久删除"),
      danger: true
    }, translate);
    if (!ok) return;
    await api(`/api/tokens/${item.id}`, { method: "DELETE" });
    await refreshTokens();
  }

  function refreshTokensWithFeedback() {
    const heading = $("tokens-heading");
    const ledgerSurface = (heading && !heading.hidden && heading.offsetParent ? heading : null)
      ?? document.querySelector("#tokens-view .tokens-ledger");
    return runVisualRefresh({
      surfaces: [ledgerSurface, $("admin-sidebar")],
      content: [$("tokens-list"), $("tokens-empty"), $("folder-tree")],
      reveal: () => [$("tokens-list"), $("folder-tree")],
      revealBlocks: () => [$("tokens-empty")],
      task: () => refreshTokens(commands.loadFolderTree()),
      onSuccess: () => toasts.show(translate("已刷新"), { level: "info", duration: 1600 })
    });
  }

  function buildTokenContextItems(item) {
    const primaryGroup = [localizedButton("编辑", () => openTokenDialog(item))];
    if (item.default_folder_id && item.default_folder_valid && state.folderIndex.has(item.default_folder_id)) {
      primaryGroup.push(localizedButton("打开绑定目录", () => commands.openFolder(state.folderIndex.get(item.default_folder_id))));
    }
    const lifecycleGroup = [
      localizedButton("替换密钥", () => rotateToken(item)),
      localizedButton(item.status === "active" ? "作废" : "启用", () => toggleTokenStatus(item))
    ];
    const deleteBtn = localizedButton("删除", () => deleteToken(item));
    deleteBtn.className = "danger";
    return joinMenuGroups([primaryGroup, lifecycleGroup, [deleteBtn]]);
  }

  function buildTokensBlankContextItems() {
    const davUrl = $("webdav-endpoint-url")?.textContent || `${location.origin}/dav`;
    const primaryGroup = [
      localizedButton("新建凭证", () => openTokenDialog(null)),
      localizedButton("复制 WebDAV 地址", () => copyLinkText(davUrl, (msg) => notice(msg), "已复制 WebDAV 地址"))
    ];
    const navGroup = [
      localizedButton("刷新", () => refreshTokensWithFeedback()),
      localizedButton("返回文件", () => commands.navigateWorkspace("files"))
    ];
    return joinMenuGroups([primaryGroup, navGroup]);
  }

  async function refreshTokens(folderTree = null) {
    const sequence = ++tokensListing;
    const endpointEl = $("webdav-endpoint-url");
    if (endpointEl) {
      endpointEl.textContent = state.isLocalClient
        ? (state.config.localWebdavUrl || `${location.origin}/dav/`)
        : `${location.origin}/dav`;
    }
    const hintEl = document.querySelector("#webdav-bar .webdav-hint");
    if (hintEl && state.isLocalClient) {
      localizeValue(hintEl, () => translate(
        state.config.enableWebDAV === false
          ? "本地 WebDAV 已关闭（可在「客户端设置」中开启）"
          : "本地全速挂载（支持 ≤2 GiB 读写与播放器拖动）"
      ));
    }
    let tokens;
    let todayUtc;
    try {
      [{ tokens, today_utc: todayUtc }] = await Promise.all([
        api("/api/tokens"),
        folderTree
      ]);
    } catch (error) {
      if (sequence !== tokensListing) return;
      if (error?.code === "ROOT_ADMIN_REQUIRED") {
        closeActiveActionMenu();
        contextMenu.close(false);
        tokenRecords = [];
        $("tokens-list").replaceChildren();
        if ($("tokens-count")) $("tokens-count").textContent = "";
        if ($("tokens-heading")) $("tokens-heading").hidden = true;
        $("create-token").hidden = true;
        if ($("tokens-empty-create")) $("tokens-empty-create").hidden = true;
        const emptyTitle = document.querySelector("#tokens-empty .tokens-empty-title");
        const emptyDesc = document.querySelector("#tokens-empty .tokens-empty-desc");
        if (emptyTitle) localizeValue(emptyTitle, () => translate("当前使用设备专用凭证连接"));
        if (emptyDesc) {
          localizeValue(emptyDesc, () => translate("出于安全隔离，设备专用凭证无法查看、签发或作废其他凭证；如需管理凭证，请使用主管理员密钥登录云端网页后台操作。"));
        }
        $("tokens-empty").hidden = false;
        return;
      }
      throw error;
    }
    if (sequence !== tokensListing) return;
    $("create-token").hidden = false;
    if ($("tokens-empty-create")) $("tokens-empty-create").hidden = false;
    const emptyTitle = document.querySelector("#tokens-empty .tokens-empty-title");
    const emptyDesc = document.querySelector("#tokens-empty .tokens-empty-desc");
    if (emptyTitle) localizeValue(emptyTitle, () => translate("暂无 API 凭证"));
    if (emptyDesc) {
      localizeValue(emptyDesc, () => translate("创建分权凭证后可用于桌面客户端连接、PicGo/ShareX 自动上传，或配合上方端点挂载 WebDAV。"));
    }
    closeActiveActionMenu();
    contextMenu.close(false);
    tokenRecords = tokens;
    void tokenRecords;
    const countEl = $("tokens-count");
    if (countEl) localizeValue(countEl, () => translate("共 {count} 项", { count: tokens.length }));
    const headingEl = $("tokens-heading");
    if (headingEl) headingEl.hidden = tokens.length === 0;
    $("tokens-list").replaceChildren(...tokens.map((item) => {
      const row = document.createElement("li");
      row.className = "token-row" + (item.status === "active" ? "" : " is-revoked");

      const identity = document.createElement("div");
      identity.className = "token-col-identity";
      const head = document.createElement("div");
      head.className = "token-title-line";
      const title = document.createElement("strong");
      title.className = "token-name";
      title.textContent = item.name;
      const prefix = document.createElement("code");
      prefix.className = "token-prefix-code";
      prefix.textContent = item.token_prefix + "…";
      const statusChip = document.createElement("span");
      statusChip.className = "token-status-dot " + (item.status === "active" ? "is-active" : "is-revoked");
      localizeValue(statusChip, () => translate(item.status === "active" ? "启用中" : "已作废"));
      head.append(title, prefix, statusChip);

      const caps = document.createElement("div");
      caps.className = "token-caps";
      if (item.client_access) {
        const clientChip = document.createElement("span");
        clientChip.className = "token-cap-chip is-client";
        localizeValue(clientChip, () => translate("桌面 / CLI 客户端"));
        caps.append(clientChip);
      }
      if (item.scope !== "none" || (!item.client_access && (!item.webdav_access || item.webdav_access === "none"))) {
        const scopeChip = document.createElement("span");
        scopeChip.className = "token-cap-chip";
        localizeValue(scopeChip, () => translate(
          item.scope === "all" ? "全网盘" : item.scope === "none" ? "关闭上传 API" : "仅图床"
        ));
        caps.append(scopeChip);
      }
      if (item.webdav_access && item.webdav_access !== "none") {
        const davChip = document.createElement("span");
        davChip.className = "token-cap-chip";
        localizeValue(davChip, () => translate(item.webdav_access === "readwrite" ? "WebDAV 读写" : "WebDAV 只读"));
        caps.append(davChip);
      }
      identity.append(head, caps);

      const dirCol = document.createElement("div");
      dirCol.className = "token-col-dir";
      const dirIcon = document.createElement("span");
      dirIcon.className = "icon icon-folder";
      dirIcon.setAttribute("aria-hidden", "true");
      const dirSpan = document.createElement("span");
      dirSpan.className = "token-dir-text" + (item.default_folder_id && !item.default_folder_valid ? " is-invalid" : "");
      localizeValue(dirSpan, () => {
        if (!item.default_folder_id) return translate("不限目录");
        return item.default_folder_valid
          ? "/" + folderPath(item.default_folder_id).map((f) => f.name).join("/")
          : `${item.default_folder_name || item.default_folder_id}${translate("（原目录已失效）")}`;
      });
      dirCol.append(dirIcon, dirSpan);

      const usageCol = document.createElement("div");
      usageCol.className = "token-col-usage";
      const dailySpan = document.createElement("span");
      dailySpan.className = "token-usage-primary";
      localizeValue(dailySpan, () => {
        const unlimited = translate("不限");
        const dailyCountText = item.daily_max_count !== null
          ? `${item.daily_upload_count}/${item.daily_max_count}`
          : `${item.daily_upload_count}/${unlimited}`;
        const dailyBytesText = item.daily_max_bytes !== null
          ? `${formatEntrySize(item.daily_bytes)}/${formatEntrySize(item.daily_max_bytes)}`
          : `${formatEntrySize(item.daily_bytes)}/${unlimited}`;
        return translate("今日({date})：{count} 次 · {bytes}", { date: todayUtc, count: dailyCountText, bytes: dailyBytesText });
      });
      const totalSpan = document.createElement("span");
      totalSpan.className = "token-usage-secondary";
      localizeValue(totalSpan, () => {
        const lastUsedText = item.last_used_at ? formatEntryDate(item.last_used_at) : translate("尚未使用");
        return translate("累计：{count} 次 · {bytes} · 最近：{last}", {
          count: item.upload_count,
          bytes: formatEntrySize(item.total_bytes),
          last: lastUsedText
        });
      });
      usageCol.append(dailySpan);
      if (item.daily_max_count !== null || item.daily_max_bytes !== null) {
        const countRatio = item.daily_max_count ? item.daily_upload_count / item.daily_max_count : 0;
        const bytesRatio = item.daily_max_bytes ? item.daily_bytes / item.daily_max_bytes : 0;
        const pct = Math.min(100, Math.round(Math.max(countRatio, bytesRatio) * 100));
        const meter = document.createElement("div");
        meter.className = "token-quota-meter";
        meter.setAttribute("aria-hidden", "true");
        const fill = document.createElement("span");
        fill.className = "token-quota-fill" + (pct >= 90 ? " is-high" : "");
        fill.style.width = `${pct}%`;
        meter.append(fill);
        usageCol.append(meter);
      }
      usageCol.append(totalSpan);

      const actions = document.createElement("div");
      actions.className = "row actions links-actions token-col-actions";
      actions.append(localizedButton("编辑", () => openTokenDialog(item)));
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.append(createMoreIcon(16));
      localizeValue(summary, () => translate("更多操作"), "@aria-label");
      const menu = document.createElement("div");
      menu.className = "action-panel";
      const rotateBtn = localizedButton("替换密钥", () => rotateToken(item));
      const toggleBtn = localizedButton(item.status === "active" ? "作废" : "启用", () => toggleTokenStatus(item));
      const deleteBtn = localizedButton("删除", () => deleteToken(item));
      deleteBtn.className = "danger";
      menu.append(rotateBtn, toggleBtn, deleteBtn);
      details.append(summary, menu);
      attachFloatingActionMenu(details, summary, menu);
      actions.append(details);
      row.append(identity, dirCol, usageCol, actions);
      row.addEventListener("contextmenu", (event) => {
        contextMenu.open(event, buildTokenContextItems(item), row);
      });
      return row;
    }));
    $("tokens-empty").hidden = tokens.length > 0;
  }

  $("tokens-view")?.addEventListener("contextmenu", (event) => {
    if (event.target.closest("#token-secret-banner, #tokens-list > li, #tokens-heading, code, button, a, input, textarea, select")) return;
    contextMenu.open(event, buildTokensBlankContextItems());
  });
  $("create-token").addEventListener("click", () => openTokenDialog(null));
  $("tokens-empty-create")?.addEventListener("click", () => openTokenDialog(null));
  $("copy-webdav-url")?.addEventListener("click", () => {
    const davUrl = $("webdav-endpoint-url")?.textContent || `${location.origin}/dav`;
    void copyLinkText(davUrl, (msg) => notice(msg), "已复制 WebDAV 地址");
  });
  $("copy-token-secret").addEventListener("click", () => {
    const secret = $("token-secret-value").value;
    if (secret) void copyLinkText(secret, (msg) => notice(msg), "已复制凭证密钥");
  });
  $("close-token-secret").addEventListener("click", async () => {
    const ok = await confirmAction({
      title: "确定关闭密钥横幅？",
      message: translate("关闭后系统将无法再次显示明文密钥；如未复制保存，之后只能点击「替换密钥」重新生成。"),
      confirmLabel: translate("我已保存，关闭"),
      danger: true
    }, translate);
    if (!ok) return;
    $("token-secret-banner").hidden = true;
    $("token-secret-value").value = "";
  });
  $("token-form").elements.namedItem("scope").addEventListener("change", (event) => {
    populateTokenFolderOptions(event.target.value, $("token-form").elements.namedItem("default_folder_id").value);
  });
  $("token-form").elements.namedItem("client_access")?.addEventListener("change", (event) => {
    if (editingTokenId) return;
    const scopeField = $("token-form").elements.namedItem("scope");
    const webdavField = $("token-form").elements.namedItem("webdav_access");
    if (event.target.checked && scopeField.value === "image" && webdavField.value === "none") {
      scopeField.value = "none";
      scopeField.dispatchEvent(new Event("change"));
    } else if (!event.target.checked && scopeField.value === "none" && webdavField.value === "none") {
      scopeField.value = "image";
      scopeField.dispatchEvent(new Event("change"));
    }
  });
  $("token-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.target;
    const nameField = form.elements.namedItem("name");
    const clientField = form.elements.namedItem("client_access");
    const scopeField = form.elements.namedItem("scope");
    const webdavField = form.elements.namedItem("webdav_access");
    const countField = form.elements.namedItem("daily_max_count");
    const mibField = form.elements.namedItem("daily_max_mib");
    const errorEl = $("token-form-error");
    clearFormValidation(form, errorEl);

    const tokenName = nameField.value.trim();
    if (!tokenName) {
      setFieldInvalid(nameField, true);
      setAlertBox(errorEl, translate("请输入凭证名称"), { error: true });
      nameField.focus();
      return;
    }
    const clientAccess = Boolean(clientField?.checked);
    const scope = scopeField.value;
    const webdav = webdavField.value;
    if (!clientAccess && scope === "none" && webdav === "none") {
      setFieldInvalid(scopeField, true);
      setFieldInvalid(webdavField, true);
      setAlertBox(errorEl, translate("请至少启用一项客户端同步、上传 API 或 WebDAV 权限。"), { error: true });
      return;
    }
    const countRaw = countField.value.trim();
    if (countRaw) {
      const countNum = Number(countRaw);
      if (!Number.isInteger(countNum) || countNum < 1 || countNum > 1000000) {
        setFieldInvalid(countField, true);
        setAlertBox(errorEl, translate("每日上传次数上限须为 1–1000000 的整数或留空"), { error: true });
        countField.focus();
        return;
      }
    }
    const mibRaw = mibField.value.trim();
    if (mibRaw) {
      const mibNum = Number(mibRaw);
      if (!Number.isFinite(mibNum) || mibNum < 1 || mibNum > 1048576) {
        setFieldInvalid(mibField, true);
        setAlertBox(errorEl, translate("每日上传流量上限无效"), { error: true });
        mibField.focus();
        return;
      }
    }
    const payload = {
      name: tokenName,
      client_access: clientAccess,
      scope,
      webdav_access: webdav,
      default_folder_id: form.elements.namedItem("default_folder_id").value || null,
      daily_max_count: countRaw ? Number(countRaw) : null,
      daily_max_bytes: mibRaw ? Math.round(Number(mibRaw) * MiB) : null
    };
    $("save-token").disabled = true;
    try {
      if (editingTokenId) {
        await api(`/api/tokens/${editingTokenId}`, { method: "PATCH", json: payload });
        notice(translate("已更新凭证「{name}」", { name: payload.name }));
      } else {
        const created = await api("/api/tokens", { method: "POST", json: payload });
        showTokenSecret(created.token, "已生成新凭证密钥（仅展示一次，请立即复制保存）");
      }
      $("token-dialog").close();
      await refreshTokens();
    } catch (error) {
      setAlertBox(errorEl, error.message, { error: true });
      if (error.message.includes("默认目录")) setFieldInvalid(form.elements.namedItem("default_folder_id"), true);
    } finally {
      $("save-token").disabled = false;
    }
  });

  onLogout(() => {
    tokensListing += 1;
    tokenRecords = [];
    editingTokenId = null;
    $("tokens-list").replaceChildren();
    if ($("tokens-count")) $("tokens-count").textContent = "";
    if ($("tokens-heading")) $("tokens-heading").hidden = true;
    $("token-secret-banner").hidden = true;
    $("token-secret-value").value = "";
    $("token-dialog").close();
  });

  Object.assign(commands, {
    openTokenDialog,
    refreshTokens,
    refreshTokensWithFeedback
  });
}
