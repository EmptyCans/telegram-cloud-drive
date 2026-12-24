const menu = document.querySelector(".notification-menu");

document.addEventListener("click", event => {
  if (menu?.open && !menu.contains(event.target)) menu.open = false;
});

document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || !menu?.open || document.querySelector("dialog[open]")) return;
  menu.open = false;
  menu.querySelector("summary")?.focus();
});

for (const clearBtn of document.querySelectorAll("[data-clear-notices]")) {
  clearBtn.addEventListener("click", () => {
    const scope = clearBtn.closest(".notifications");
    if (!scope) return;
    const list = scope.querySelector("#notices");
    if (list) list.replaceChildren();
    const inboxLog = scope.querySelector("#inbox-notices");
    if (inboxLog) inboxLog.replaceChildren();
    const inboxStatus = scope.querySelector("#inbox-status");
    if (inboxStatus) inboxStatus.textContent = "";
    menu.open = false;
  });
}
