import { localizeDrive, localizeValue, translate } from "../core/drive-i18n.js";
import { mountDiagnosticsConsole } from "../core/diagnostics.js";
import { enhanceSelects, syncHeaderHeight } from "../core/ui-feedback.js";
import { bindAuthForm, createAdminContext } from "../admin/admin-context.js";
import { initLinksModule } from "../admin/links.js";
import { initTokensModule } from "../admin/tokens.js";
import { initSettingsModule } from "../admin/local-settings.js";
import { initTransferQueue } from "../admin/transfer-queue.js";
import { initWorkspaceRouter } from "../admin/deep-link.js";
import { initEntriesModule } from "../admin/entries.js";

localizeDrive();
enhanceSelects();
syncHeaderHeight();

const ctx = createAdminContext();
const {
  $,
  state,
  commands,
  syncWorkspaceLocation,
  setSettingsMode,
  syncWorkspaceNav,
  updateUploadLimitText,
  applyConfig,
  api,
  action,
  loggedIn
} = ctx;

initLinksModule(ctx);
initTokensModule(ctx);
initSettingsModule(ctx);
initTransferQueue(ctx);
initWorkspaceRouter(ctx);
initEntriesModule(ctx);
bindAuthForm(ctx);
updateUploadLimitText();
mountDiagnosticsConsole({
  translate,
  localizeValue,
  onNotify: (msg, isErr = false) => ctx.notice(msg, isErr)
});

$("open-help").addEventListener("click", () => $("help-dialog").showModal());
$("help-dialog").addEventListener("click", (event) => {
  if (event.target === $("help-dialog")) $("help-dialog").close();
});
for (const close of document.querySelectorAll("[data-close]")) {
  close.addEventListener("click", () => close.closest("dialog").close());
}
document.addEventListener("contextmenu", (event) => {
  if (!state.isLocalClient || event.defaultPrevented) return;
  event.preventDefault();
});

async function bootstrap() {
  try {
    sessionStorage.removeItem("cloud-drive-token");
  } catch {}
  const [cfgResult, sessionResult] = await Promise.allSettled([
    api("/api/config"),
    fetch("/api/session", {
      credentials: "same-origin",
      signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(15000) : undefined
    })
  ]);
  if (cfgResult.status === "fulfilled" && cfgResult.value) {
    applyConfig(cfgResult.value);
  }
  const sessionResp = sessionResult.status === "fulfilled" ? sessionResult.value : null;
  if (state.isLocalClient) {
    if (!sessionResp?.ok) {
      $("session-loading").hidden = true;
      $("login").hidden = false;
      const errPayload = sessionResp ? await sessionResp.json().catch(() => ({})) : {};
      if (errPayload?.code === "LAN_PASSWORD_REQUIRED" || state.config.lanPasswordMissing) {
        ctx.notice(translate("检测到局域网非本机访问：请先在运行客户端的电脑上打开「设置 → 本地服务与桌面」设置外部 Web UI 访问口令。"), true);
      }
      return;
    }
    state.authenticated = true;
    state.sessionEpoch += 1;
    if (state.config.configured?.cloud === false) {
      syncWorkspaceLocation("#settings", { replace: true });
      $("session-loading").hidden = true;
      $("login").hidden = true;
      setSettingsMode(true);
      syncWorkspaceNav("settings");
      commands.connectDesktopEvents();
      void commands.refreshLocalSettingsPage();
      return;
    }
    await action(() => loggedIn(true))();
    commands.connectDesktopEvents();
    return;
  }
  if (sessionResp?.ok) {
    state.authenticated = true;
    state.sessionEpoch += 1;
    void action(() => loggedIn(true))();
    return;
  }
  if (sessionResp && sessionResp.status >= 500) {
    const payload = await sessionResp.json().catch(() => ({}));
    ctx.notice(payload?.error || "服务暂不可用，请稍后重试。", true);
  }
  $("session-loading").hidden = true;
  $("login").hidden = false;
}
void bootstrap();
