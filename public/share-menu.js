import { localizeValue, translate } from "./drive-i18n.js";
import { copyTextSafely } from "./ui-feedback.js";

export function bindShareMenu(panel, copyShare, statusOrNotify) {
  let shareLink;

  function closeShareMenu(restoreFocus = false) {
    const link = shareLink;
    shareLink = null;
    copyShare.hidden = true;
    if (restoreFocus && link?.isConnected) link.focus({ preventScroll: true });
  }

  panel.addEventListener("contextmenu", event => {
    if (event.defaultPrevented) return;
    if (event.target.closest(":is(#public-shares, #inbox-entries) > li, .tree-row")) return;
    const link = event.target.closest("a[data-folder-link]");
    if (!link || link.dataset.noShareMenu === "1") return;
    event.preventDefault();
    shareLink = link;
    copyShare.hidden = false;
    const { left, bottom } = link.getBoundingClientRect();
    const keyboard = event.clientX === 0 && event.clientY === 0;
    const x = keyboard ? left : event.clientX;
    const y = keyboard ? bottom : event.clientY;
    const margin = 8;
    copyShare.style.left = Math.max(margin, Math.min(x, document.documentElement.clientWidth - copyShare.offsetWidth - margin)) + "px";
    copyShare.style.top = Math.max(margin, Math.min(y, document.documentElement.clientHeight - copyShare.offsetHeight - margin)) + "px";
    copyShare.focus({ preventScroll: true });
  });

  copyShare.addEventListener("click", async () => {
    const url = shareLink?.href;
    closeShareMenu(true);
    if (!url) return;
    const onCopied = typeof statusOrNotify === "function"
      ? statusOrNotify
      : (statusOrNotify ? () => localizeValue(statusOrNotify, () => translate("已复制公开链接")) : null);
    await copyTextSafely(url, onCopied, "已复制公开链接", translate);
  });
  copyShare.addEventListener("blur", () => closeShareMenu());
  copyShare.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    closeShareMenu(true);
  });
  document.addEventListener("pointerdown", event => {
    if (shareLink && !copyShare.contains(event.target)) closeShareMenu();
  });
  window.addEventListener("scroll", () => { if (shareLink) closeShareMenu(); }, { capture: true, passive: true });
  window.addEventListener("resize", () => { if (shareLink) closeShareMenu(); });

  return closeShareMenu;
}
