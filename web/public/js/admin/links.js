import { localizeValue, translate } from "../core/drive-i18n.js";
import { bindMiddleElidedPaths, formatEntryDate } from "../core/entry-format.js";
import { copyLinkText } from "../core/image-bed.js";
import {
  confirmAction,
  createMoreIcon,
  joinMenuGroups,
  runVisualRefresh,
  setAlertBox
} from "../core/ui-feedback.js";

export function initLinksModule(ctx) {
  const {
    $,
    pageSize,
    toasts,
    state,
    commands,
    onLogout,
    contextMenu,
    closeActiveActionMenu,
    attachFloatingActionMenu,
    clearFormValidation,
    notice,
    publicOrigin,
    currentFolder,
    folderPath,
    itemPath,
    folderHash,
    syncWorkspaceLocation,
    api,
    action,
    button,
    localizedButton
  } = ctx;

  const syncLinkPaths = bindMiddleElidedPaths($("links-list"), ".link-file-path");
  let shareItem = null;
  let linksPage = 0;
  let linksListing = 0;
  let allLoadedLinks = [];
  let totalExpiredLinks = 0;
  let linksSearchTimer = 0;

  function shareExpired(item) {
    return !!item.share_expires_at && Date.parse(item.share_expires_at) <= Date.now();
  }

  function sharingBadge(item) {
    const hasLink = Boolean(item.share_code);
    const directlyShared = hasLink && !shareExpired(item);
    const inherited = !directlyShared && folderPath(item.parent_id).some(
      (folder) => folder.share_code && !shareExpired(folder)
    );
    if (!directlyShared && !inherited && !hasLink) return null;
    const badge = document.createElement("small");
    badge.className = "sharing-badge";
    if (directlyShared || inherited) {
      badge.classList.add("is-shared");
      if (inherited) badge.classList.add("is-inherited");
      localizeValue(badge, () => inherited ? translate("随目录公开") : item.kind === "file" ? translate("已分享") : translate("公开"));
    } else {
      badge.classList.add("is-expired");
      localizeValue(badge, () => translate("已过期"));
    }
    return badge;
  }

  function shareStatus(item) {
    if (!item.share_expires_at) return translate("永久有效");
    return translate(shareExpired(item) ? "已过期" : "到期时间") + " · " + formatEntryDate(item.share_expires_at);
  }

  function shareAddress(item) {
    return publicOrigin() + "/s/" + item.share_code;
  }

  async function copyShare(item) {
    if (shareExpired(item)) return editShare(item);
    const link = shareAddress(item);
    await copyLinkText(link, (msg) => notice(msg), "已复制公开链接");
  }

  function syncShareDialogDescription(item = shareItem) {
    if (!item) return;
    const inbox = item.kind === "folder";
    localizeValue($("share-description"), () => {
      const access = !inbox
        ? translate("持有链接的人可以读取此文件。")
        : $("share-image-host").checked
          ? translate("持有链接的人可以在网页浏览和下载图床图片，不可上传或提取外链。")
          : $("share-allow-upload")?.checked
            ? translate("持有链接的人可以浏览、下载及上传此文件夹及其子文件夹内的文件。")
            : translate("持有链接的人仅可浏览和下载此文件夹内的文件（只读分享）。");
      return item.share_code ? access + " " + shareStatus(item) : access;
    });
  }

  function editShare(item) {
    shareItem = item;
    clearFormValidation($("share-form"), $("share-form-error"));
    const inbox = item.kind === "folder";
    localizeValue($("share-title"), () => translate(inbox ? "公开文件夹" : "分享") + " · " + item.name);
    const duration = $("share-duration");
    duration.options[0].hidden = !item.share_code || shareExpired(item);
    duration.value = duration.options[0].hidden ? (inbox ? "604800" : "permanent") : "keep";
    $("share-image-host-row").hidden = !inbox;
    $("share-image-host").checked = Boolean(item.image_host);
    if ($("share-allow-upload-row")) $("share-allow-upload-row").hidden = !inbox;
    if ($("share-allow-upload")) {
      $("share-allow-upload").checked = Boolean(inbox && !item.image_host && item.allow_upload);
      $("share-allow-upload").disabled = Boolean(item.image_host);
    }
    syncShareDialogDescription(item);
    $("share-dialog").showModal();
  }

  async function revokeShare(item) {
    const confirmed = await confirmAction({
      title: "确定撤销链接？",
      message: translate("撤销「{name}」的公开链接？", { name: item.name }),
      confirmLabel: translate("撤销链接"),
      danger: true
    }, translate);
    if (!confirmed) return;
    await commands.updateEntry(item, { share: false });
    if (location.hash === "#links") await refreshLinks();
    notice(translate("已撤销「{name}」的链接", { name: item.name }), "info");
  }

  async function jumpToShareItem(item) {
    if (item.kind === "folder") return commands.openFolder(item);
    state.folders = folderPath(item.parent_id);
    commands.resetFilters();
    syncWorkspaceLocation(folderHash(currentFolder()));
    await commands.showWorkspaceView();
    await commands.refreshFiles(item.id);
  }

  function refreshLinksWithFeedback() {
    const heading = document.querySelector("#links-view .links-heading");
    return runVisualRefresh({
      surfaces: [heading, $("admin-sidebar")],
      content: [$("links-list"), $("links-empty"), $("folder-tree")],
      reveal: () => [$("links-list"), $("folder-tree")],
      revealBlocks: () => [$("links-empty")],
      task: () => refreshLinks(commands.loadFolderTree()),
      onSuccess: () => toasts.show(translate("已刷新"), { level: "info", duration: 1600 })
    });
  }

  function buildLinkContextItems(item) {
    const expired = shareExpired(item);
    const primaryGroup = [];
    if (!expired) {
      primaryGroup.push(
        localizedButton("复制链接", () => copyShare(item)),
        localizedButton("打开分享", () => window.open(shareAddress(item), "_blank", "noopener,noreferrer"))
      );
      if (item.kind === "folder" && item.image_host) {
        primaryGroup.push(localizedButton("复制 API", () =>
          copyLinkText(`${publicOrigin()}/api/image/${item.id}`, (msg) => notice(msg), "已复制图床 API 地址")
        ));
      }
    }
    primaryGroup.push(localizedButton("在文件中定位", () => jumpToShareItem(item)));

    const manageGroup = [localizedButton("修改有效期", () => editShare(item))];
    const revokeBtn = localizedButton("撤销链接", () => revokeShare(item));
    revokeBtn.className = "danger";
    return joinMenuGroups([primaryGroup, manageGroup, [revokeBtn]]);
  }

  function buildLinksBlankContextItems() {
    const mainGroup = [localizedButton("刷新", () => refreshLinksWithFeedback())];
    const hasFilter = Boolean(($("links-search")?.value ?? "").trim() || ($("links-status-filter")?.value ?? "all") !== "all");
    if (hasFilter) {
      mainGroup.push(localizedButton("清除筛选", () => {
        clearTimeout(linksSearchTimer);
        if ($("links-search")) $("links-search").value = "";
        if ($("links-status-filter")) $("links-status-filter").value = "all";
        linksPage = 0;
        void action(() => refreshLinks())();
      }));
    }
    const expiredCount = totalExpiredLinks || allLoadedLinks.filter((item) => shareExpired(item)).length;
    const dangerGroup = [];
    if (expiredCount > 0) {
      const purgeBtn = localizedButton("清理已过期", () => purgeExpiredLinks());
      purgeBtn.className = "danger";
      purgeBtn.disabled = Boolean($("links-purge-expired")?.disabled);
      dangerGroup.push(purgeBtn);
    }
    const navGroup = [localizedButton("返回文件", () => commands.navigateWorkspace("files"))];
    return joinMenuGroups([mainGroup, navGroup, dangerGroup]);
  }

  function renderFilteredLinks() {
    closeActiveActionMenu();
    contextMenu.close(false);
    const q = ($("links-search")?.value ?? "").trim().toLowerCase();
    const expiredCount = totalExpiredLinks || allLoadedLinks.filter((item) => shareExpired(item)).length;
    const purgeBtn = $("links-purge-expired");
    if (purgeBtn) {
      purgeBtn.hidden = expiredCount === 0;
      localizeValue(purgeBtn, () => translate("清理已过期") + (expiredCount ? ` (${expiredCount})` : ""));
    }

    $("links-list").replaceChildren(...allLoadedLinks.map((item) => {
      const row = document.createElement("li");
      const text = document.createElement("div");
      const fullPath = "/" + [...folderPath(item.parent_id).map(({ name }) => name), item.name].join("/");
      const name = button(fullPath, () => jumpToShareItem(item));
      name.className = "link-file-path";
      name.dataset.fullPath = fullPath;
      name.dataset.highlight = q;
      localizeValue(name, () => translate("定位到 {path}", { path: fullPath }), "title");
      const status = document.createElement("small");
      localizeValue(status, () => translate(
        item.kind === "folder"
          ? (item.image_host ? "公开图床" : (item.allow_upload ? "公开文件夹（可上传）" : "公开文件夹"))
          : "文件分享"
      ) + " · " + shareStatus(item));
      text.append(name, status);
      const actions = document.createElement("div");
      actions.className = "row actions links-actions";
      if (!shareExpired(item)) {
        actions.append(localizedButton("复制链接", () => copyShare(item)));
      }
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.append(createMoreIcon(16));
      localizeValue(summary, () => translate("更多操作"), "@aria-label");
      const menu = document.createElement("div");
      menu.className = "action-panel";
      if (!shareExpired(item)) {
        const open = document.createElement("a");
        open.href = shareAddress(item);
        open.target = "_blank";
        open.rel = "noopener noreferrer";
        localizeValue(open, () => translate("打开分享"));
        menu.append(open);
        if (item.kind === "folder" && item.image_host) {
          menu.append(localizedButton("复制 API", () =>
            copyLinkText(`${publicOrigin()}/api/image/${item.id}`, (msg) => notice(msg), "已复制图床 API 地址")
          ));
        }
      }
      const revokeBtn = localizedButton("撤销", () => revokeShare(item));
      revokeBtn.className = "danger";
      menu.append(localizedButton("修改有效期", () => editShare(item)), revokeBtn);
      details.append(summary, menu);
      attachFloatingActionMenu(details, summary, menu);
      actions.append(details);
      row.append(text, actions);
      row.addEventListener("contextmenu", (event) => {
        contextMenu.open(event, buildLinkContextItems(item), row);
      });
      return row;
    }));
    $("links-empty").hidden = allLoadedLinks.length > 0;
    syncLinkPaths();
  }

  async function refreshLinks(folderTree = null) {
    const sequence = ++linksListing;
    const q = ($("links-search")?.value ?? "").trim();
    const statusFilter = $("links-status-filter")?.value ?? "all";
    const params = new URLSearchParams({ offset: String(linksPage * pageSize) });
    if (q) params.set("q", q);
    if (statusFilter && statusFilter !== "all") params.set("status", statusFilter);
    const [{ links, hasMore, expiredCount }] = await Promise.all([
      api("/api/links?" + params.toString()),
      folderTree
    ]);
    if (sequence !== linksListing) return;
    if (!links.length && linksPage > 0) {
      linksPage -= 1;
      return refreshLinks();
    }
    allLoadedLinks = links;
    totalExpiredLinks = Number.isFinite(expiredCount) ? expiredCount : links.filter((item) => shareExpired(item)).length;
    renderFilteredLinks();
    $("links-pagination").hidden = !linksPage && !hasMore;
    $("links-previous").disabled = linksPage === 0;
    $("links-next").disabled = !hasMore;
    localizeValue($("links-page"), () => translate("第 {page} 页", { page: linksPage + 1 }));
  }

  async function purgeExpiredLinks() {
    const purgeBtn = $("links-purge-expired");
    if (purgeBtn?.disabled) return;
    const expiredCount = totalExpiredLinks || allLoadedLinks.filter((item) => shareExpired(item)).length;
    if (!expiredCount) return;
    const ok = await confirmAction({
      title: "清理已过期",
      message: translate("确定清理 {count} 条已过期链接？", { count: expiredCount }),
      confirmLabel: translate("清理已过期"),
      danger: true
    }, translate);
    if (!ok) return;
    if (purgeBtn) purgeBtn.disabled = true;
    let cleared = 0;
    try {
      const res = await api("/api/links?expired=1", { method: "DELETE" });
      cleared = Number(res?.cleared ?? 0);
    } finally {
      if (purgeBtn) purgeBtn.disabled = false;
    }
    notice(translate("已清理 {count} 条过期链接", { count: cleared }), "info");
    await refreshLinks(commands.loadFolderTree());
  }

  $("links-search")?.addEventListener("input", (event) => {
    if (event.isComposing) return;
    clearTimeout(linksSearchTimer);
    linksSearchTimer = setTimeout(() => {
      linksPage = 0;
      void action(() => refreshLinks())();
    }, 220);
  });
  $("links-search")?.addEventListener("compositionend", () => {
    clearTimeout(linksSearchTimer);
    linksSearchTimer = setTimeout(() => {
      linksPage = 0;
      void action(() => refreshLinks())();
    }, 220);
  });
  $("links-status-filter")?.addEventListener("change", () => {
    clearTimeout(linksSearchTimer);
    linksPage = 0;
    void action(() => refreshLinks())();
  });
  $("links-purge-expired")?.addEventListener("click", action(purgeExpiredLinks));
  $("links-view")?.addEventListener("contextmenu", (event) => {
    if (event.target.closest("#links-filter-bar, #links-list > li, .links-heading, #links-pagination, button, a, input, textarea, select")) return;
    contextMenu.open(event, buildLinksBlankContextItems());
  });
  $("share-image-host").addEventListener("change", () => {
    if ($("share-allow-upload")) {
      if ($("share-image-host").checked) {
        $("share-allow-upload").checked = false;
        $("share-allow-upload").disabled = true;
      } else {
        $("share-allow-upload").disabled = false;
      }
    }
    if (shareItem?.kind === "folder") syncShareDialogDescription();
  });
  $("share-allow-upload")?.addEventListener("change", () => {
    if (shareItem?.kind === "folder") syncShareDialogDescription();
  });
  $("links-previous").addEventListener("click", action(async () => {
    linksPage -= 1;
    await refreshLinks();
  }));
  $("links-next").addEventListener("click", action(async () => {
    linksPage += 1;
    await refreshLinks();
  }));
  $("share-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const item = shareItem;
    const errorEl = $("share-form-error");
    clearFormValidation(event.target, errorEl);
    const nextImageHost = item.kind === "folder" ? $("share-image-host").checked : undefined;
    const nextAllowUpload = item.kind === "folder" ? (!nextImageHost && Boolean($("share-allow-upload")?.checked)) : undefined;
    if (item.kind === "folder" && item.image_host && !nextImageHost && nextAllowUpload && item.share_code && !shareExpired(item)) {
      const ok = await confirmAction({
        title: "确认开启访客上传？",
        message: translate("警告：关闭图床权限并开启访客上传后，持有公开链接的访客将可向该目录上传文件与新建子目录。"),
        confirmLabel: translate("确认保存"),
        danger: true
      }, translate);
      if (!ok) return;
    }
    const value = $("share-duration").value;
    const changes = { share: true };
    if (value !== "keep") changes.duration = value === "permanent" ? null : Number(value);
    if (item.kind === "folder") {
      changes.image_host = nextImageHost;
      changes.allow_upload = nextAllowUpload;
    }
    $("save-share").disabled = true;
    try {
      const link = await commands.updateEntry(item, changes);
      $("share-dialog").close();
      if (location.hash === "#links") await refreshLinks();
      await copyShare({ ...item, ...link });
    } catch (error) {
      setAlertBox(errorEl, error.message, { error: true });
    } finally {
      $("save-share").disabled = false;
    }
  });

  onLogout(() => {
    linksListing += 1;
    shareItem = null;
    allLoadedLinks = [];
    $("links-list").replaceChildren();
    $("share-dialog").close();
  });

  Object.assign(commands, {
    shareExpired,
    sharingBadge,
    shareAddress,
    copyShare,
    editShare,
    revokeShare,
    refreshLinks,
    refreshLinksWithFeedback,
    resetLinksPage: () => {
      linksPage = 0;
    }
  });
}
