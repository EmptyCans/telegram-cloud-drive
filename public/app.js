import { localizeDrive } from "./drive-i18n.js";
import { enhanceSelects, syncHeaderHeight } from "./ui-feedback.js";
import { bindAuthForm, createAdminContext } from "./modules/admin-context.js";
import { initLinksModule } from "./modules/links.js";
import { initTokensModule } from "./modules/tokens.js";
import { initSettingsModule } from "./modules/local-settings.js";
import { initTransferQueue } from "./modules/transfer-queue.js";
import { initWorkspaceRouter } from "./modules/deep-link.js";
import { initEntriesModule } from "./modules/entries.js";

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
    const cfg = await api("/api/config");
    applyConfig(cfg);
  } catch {}
  if (state.isLocalClient) {
    state.token = "local";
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
  if (state.token) void action(() => loggedIn(true))();
  else $("login").hidden = false;
}
void bootstrap();
