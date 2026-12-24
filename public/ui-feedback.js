import { localizeValue } from "./drive-i18n.js";

function svgIcon(paths, size = 16) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

export function createAlertIcon(size = 15) {
  return svgIcon(["M12 9v4", "M12 17h.01", "M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"], size);
}

export function createInfoIcon(size = 15) {
  return svgIcon(["M12 16v-4", "M12 8h.01", "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z"], size);
}

export function createCheckIcon(size = 14) {
  return svgIcon(["M20 6 9 17l-5-5"], size);
}

export function createChevronIcon(size = 14) {
  return svgIcon(["M6 9l6 6 6-6"], size);
}

const invalidClearListening = new WeakSet();

/**
 * Marks or clears accessible invalid styling on inputs, textareas, and wrapped selects.
 */
export function setFieldInvalid(field, invalid = true) {
  if (!(field instanceof Element)) return;
  const wrapper = field.closest(".ui-select");
  if (invalid) {
    field.setAttribute("aria-invalid", "true");
    wrapper?.classList.add("is-invalid");
    if (!invalidClearListening.has(field)) {
      invalidClearListening.add(field);
      const clear = () => setFieldInvalid(field, false);
      field.addEventListener("input", clear);
      field.addEventListener("change", clear);
    }
  } else {
    field.removeAttribute("aria-invalid");
    wrapper?.classList.remove("is-invalid");
  }
}

/**
 * Renders an icon-led alert or status message inside a target banner container.
 */
export function setAlertBox(box, message = "", { error = true, toggleHidden = true } = {}) {
  if (!box) return;
  if (!message) {
    box.replaceChildren();
    if (toggleHidden) box.hidden = true;
    else box.setAttribute("role", "status");
    return;
  }
  const icon = document.createElement("span");
  icon.className = "ui-alert-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.append(error ? createAlertIcon(15) : createInfoIcon(15));
  const text = document.createElement("span");
  text.className = "ui-alert-text";
  text.textContent = message;
  box.replaceChildren(icon, text);
  box.setAttribute("role", error ? "alert" : "status");
  if (toggleHidden) box.hidden = false;
}

const TOAST_LEVELS = new Set(["error", "warning", "success", "info"]);
const TOAST_DURATIONS = {
  error: 7000,
  warning: 5500,
  info: 4000,
  success: 3600
};

function resolveToastLevel(options = {}) {
  if (typeof options.level === "string" && TOAST_LEVELS.has(options.level)) return options.level;
  return options.error ? "error" : "success";
}

function toastIconPaths(level) {
  if (level === "error") return ["M12 9v4", "M12 17h.01", "M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"];
  if (level === "warning") return ["M12 8v4", "M12 16h.01", "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z"];
  if (level === "info") return ["M12 16v-4", "M12 8h.01", "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z"];
  return ["M20 6 9 17l-5-5"];
}

/**
 * Returns or lazily creates the fixed corner notification stack container.
 */
export function getToastStack(placement = "bottom-right", translate = null) {
  const isTop = placement === "top-right";
  const selector = isTop ? ".toast-stack.is-top-right" : ".toast-stack.is-bottom-right";
  let stack = document.querySelector(selector);
  if (!stack) {
    stack = document.createElement("div");
    stack.className = "toast-stack " + (isTop ? "is-top-right" : "is-bottom-right");
    stack.setAttribute("role", "region");
    if (translate) localizeValue(stack, () => translate("通知"), "@aria-label");
    else stack.setAttribute("aria-label", "通知");
    document.body.append(stack);
  }
  return stack;
}

/**
 * Plays the toast exit transition before removing the element from the DOM.
 */
export function dismissWithMotion(element) {
  if (!element || !element.isConnected || element.dataset.closing === "1") return;
  element.dataset.closing = "1";
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
    element.remove();
    return;
  }
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(fallback);
    element.remove();
  };
  const fallback = setTimeout(finish, 260);
  element.addEventListener("animationend", (event) => {
    if (event.target === element) finish();
  });
  element.classList.add("is-leaving");
}

export function createToastManager(translate) {
  function stackForLevel(level) {
    return getToastStack(level === "error" || level === "warning" ? "top-right" : "bottom-right", translate);
  }

  function show(message, options = {}) {
    let level = resolveToastLevel(options);
    let duration = options.duration !== undefined ? options.duration : TOAST_DURATIONS[level];
    const { actionLabel = "", onAction = null } = options;

    const toast = document.createElement("div");
    const iconWrap = document.createElement("span");
    iconWrap.className = "app-toast-icon";

    const body = document.createElement("div");
    body.className = "app-toast-body";
    const text = document.createElement("p");
    text.className = "app-toast-text";
    text.textContent = message;
    body.append(text);

    const controls = document.createElement("div");
    controls.className = "app-toast-controls";
    let actionBtn = null;
    if (actionLabel && onAction) {
      actionBtn = document.createElement("button");
      actionBtn.type = "button";
      actionBtn.className = "app-toast-action";
      actionBtn.textContent = actionLabel;
      actionBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        onAction();
      });
      controls.append(actionBtn);
    }

    toast.append(iconWrap, body);
    if (controls.childElementCount) toast.append(controls);

    function syncPresentation(nextLevel) {
      level = nextLevel;
      const isAlert = level === "error" || level === "warning";
      toast.className = `app-toast is-${level}` + (duration > 0 ? " is-dismissible" : "");
      toast.setAttribute("role", isAlert ? "alert" : "status");
      toast.setAttribute("aria-live", level === "error" ? "assertive" : "polite");
      iconWrap.replaceChildren(svgIcon(toastIconPaths(level), 16));
    }

    function mountToStack(stack) {
      if (stack.classList.contains("is-top-right")) {
        stack.prepend(toast);
        while (stack.childElementCount > 4) stack.lastElementChild.remove();
      } else {
        stack.append(toast);
        while (stack.childElementCount > 4) stack.firstElementChild.remove();
      }
    }

    syncPresentation(level);
    mountToStack(stackForLevel(level));

    let timer = 0;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      dismissWithMotion(toast);
    };
    const schedule = (ms) => {
      clearTimeout(timer);
      if (!closed && ms > 0) timer = setTimeout(close, ms);
    };

    toast.addEventListener("click", (event) => {
      if (event.target.closest("button, a")) return;
      if (duration > 0) close();
    });
    toast.addEventListener("pointerenter", () => clearTimeout(timer));
    toast.addEventListener("pointerleave", () => schedule(duration));
    schedule(duration);

    return {
      element: toast,
      close,
      update(nextMessage, nextOpts = {}) {
        if (closed) return;
        text.textContent = nextMessage;
        let nextLevel = level;
        if (nextOpts.level !== undefined || nextOpts.error !== undefined) {
          nextLevel = resolveToastLevel({
            level: nextOpts.level,
            error: nextOpts.error ?? (level === "error")
          });
        }
        if (nextOpts.duration !== undefined) {
          duration = nextOpts.duration;
        }
        if (nextOpts.hideAction && actionBtn) {
          actionBtn.remove();
          actionBtn = null;
          if (!controls.childElementCount) controls.remove();
        }
        const targetStack = stackForLevel(nextLevel);
        if (toast.parentElement !== targetStack) {
          mountToStack(targetStack);
        }
        syncPresentation(nextLevel);
        schedule(duration);
      }
    };
  }

  return { show };
}

function runDialog(build, fallbackValue = null) {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    const dialog = document.createElement("dialog");
    dialog.className = "ui-modal";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (dialog.open) dialog.close();
      dialog.remove();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
      resolve(value);
    };
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(fallbackValue);
    });
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) finish(fallbackValue);
    });
    build(dialog, finish);
    document.body.append(dialog);
    dialog.showModal();
  });
}

export function confirmAction({
  title,
  message,
  details = [],
  warning = "",
  confirmLabel,
  cancelLabel = "取消",
  danger = false
}, translate) {
  return runDialog((dialog, finish) => {
    const heading = document.createElement("h2");
    heading.textContent = translate(title);
    const body = document.createElement("p");
    body.className = "ui-modal-message";
    body.textContent = message;
    dialog.append(heading, body);

    if (details.length) {
      const list = document.createElement("ul");
      list.className = "ui-modal-list";
      for (const item of details) {
        const li = document.createElement("li");
        li.textContent = item;
        list.append(li);
      }
      dialog.append(list);
    }

    if (warning) {
      const warn = document.createElement("p");
      warn.className = "ui-modal-warning";
      setAlertBox(warn, warning, { error: true, toggleHidden: false });
      dialog.append(warn);
    }

    const actions = document.createElement("div");
    actions.className = "row dialog-actions";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = translate(cancelLabel);
    cancelBtn.addEventListener("click", () => finish(false));

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = danger ? "danger-solid" : "primary";
    confirmBtn.textContent = confirmLabel;
    confirmBtn.addEventListener("click", () => finish(true));

    actions.append(cancelBtn, confirmBtn);
    dialog.append(actions);
    queueMicrotask(() => (danger ? cancelBtn : confirmBtn).focus());
  }, false);
}

export function choiceDialog({
  title,
  message,
  choices = [],
  cancelLabel = "取消"
}, translate) {
  return runDialog((dialog, finish) => {
    const heading = document.createElement("h2");
    heading.textContent = translate(title);
    const body = document.createElement("p");
    body.className = "ui-modal-message";
    body.textContent = message;
    dialog.append(heading, body);

    const actions = document.createElement("div");
    actions.className = "ui-modal-choices";
    for (const choice of choices) {
      const btn = document.createElement("button");
      btn.type = "button";
      if (choice.primary) btn.className = "primary";
      else if (choice.danger) btn.className = "danger-solid";
      btn.textContent = choice.label;
      btn.addEventListener("click", () => finish(choice.value));
      actions.append(btn);
    }
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = translate(cancelLabel);
    cancelBtn.addEventListener("click", () => finish(null));
    actions.append(cancelBtn);
    dialog.append(actions);
    queueMicrotask(() => actions.querySelector("button")?.focus());
  }, null);
}

export function promptInput({
  title,
  label,
  value = "",
  placeholder = "",
  hint = "",
  maxLength = 180,
  confirmLabel = "保存",
  cancelLabel = "取消",
  readOnly = false,
  selectAll = false,
  validate = null
}, translate) {
  return runDialog((dialog, finish) => {
    const form = document.createElement("form");
    form.noValidate = true;
    const heading = document.createElement("h2");
    heading.textContent = title;
    const fieldLabel = document.createElement("label");
    fieldLabel.textContent = label;
    const input = document.createElement("input");
    input.type = "text";
    input.value = value;
    input.placeholder = placeholder;
    input.readOnly = readOnly;
    if (!readOnly) input.maxLength = maxLength;
    fieldLabel.append(input);
    form.append(heading, fieldLabel);

    if (hint) {
      const note = document.createElement("p");
      note.className = "ui-modal-hint";
      note.textContent = hint;
      form.append(note);
    }

    const errorEl = document.createElement("p");
    errorEl.className = "ui-modal-error";
    errorEl.hidden = true;
    form.append(errorEl);

    const actions = document.createElement("div");
    actions.className = "row dialog-actions";
    if (!readOnly) {
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.textContent = translate(cancelLabel);
      cancelBtn.addEventListener("click", () => finish(null));
      actions.append(cancelBtn);
    }
    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "primary";
    submitBtn.textContent = confirmLabel;
    actions.append(submitBtn);
    form.append(actions);

    input.addEventListener("input", () => {
      if (!errorEl.hidden) setAlertBox(errorEl, "");
    });

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (readOnly) {
        finish(input.value);
        return;
      }
      const next = input.value.trim();
      if (validate) {
        const err = validate(next);
        if (err) {
          setAlertBox(errorEl, err, { error: true });
          setFieldInvalid(input, true);
          input.focus();
          return;
        }
      }
      finish(next);
    });

    dialog.append(form);
    queueMicrotask(() => {
      input.focus();
      if (selectAll || readOnly) input.select();
    });
  }, null);
}

export function editTagsDialog({
  title,
  tags = [],
  maxCount = 8,
  maxLength = 24,
  confirmLabel = "保存标签",
  cancelLabel = "取消"
}, translate) {
  return runDialog((dialog, finish) => {
    const current = [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))].slice(0, maxCount);
    const form = document.createElement("form");
    form.noValidate = true;
    const heading = document.createElement("h2");
    heading.textContent = title;

    const hint = document.createElement("p");
    hint.className = "ui-modal-hint";
    const counter = document.createElement("span");
    counter.className = "ui-tag-counter";

    const chips = document.createElement("div");
    chips.className = "ui-tag-chips";

    const errorEl = document.createElement("p");
    errorEl.className = "ui-modal-error";
    errorEl.hidden = true;

    const inputRow = document.createElement("div");
    inputRow.className = "row ui-tag-input-row";
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = translate("输入标签后按回车或点击添加");
    input.setAttribute("aria-label", translate("标签"));
    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.textContent = translate("添加");
    inputRow.append(input, addBtn);

    function showError(msg) {
      setAlertBox(errorEl, msg, { error: true });
      setFieldInvalid(input, Boolean(msg));
    }

    function renderChips() {
      counter.textContent = `${current.length}/${maxCount}`;
      hint.textContent = translate("最多设置 {max} 个标签，每个不超过 {len} 个字符。", { max: maxCount, len: maxLength }) + " ";
      hint.append(counter);
      chips.replaceChildren(...current.map((tag, index) => {
        const chip = document.createElement("span");
        chip.className = "ui-tag-chip";
        const label = document.createElement("span");
        label.textContent = tag;
        const remove = document.createElement("button");
        remove.type = "button";
        remove.setAttribute("aria-label", translate("删除"));
        remove.append(createCloseIcon(12));
        remove.addEventListener("click", () => {
          current.splice(index, 1);
          showError("");
          renderChips();
        });
        chip.append(label, remove);
        return chip;
      }));
      chips.hidden = current.length === 0;
    }

    function tryAddRaw(raw) {
      const parts = raw.split(/[,，]/).map((p) => p.trim()).filter(Boolean);
      if (!parts.length) return true;
      for (const part of parts) {
        if (part.length > maxLength) {
          showError(translate("单个标签不能超过 {len} 个字符。", { len: maxLength }));
          return false;
        }
        if (current.includes(part)) continue;
        if (current.length >= maxCount) {
          showError(translate("最多只能设置 {max} 个标签。", { max: maxCount }));
          return false;
        }
        current.push(part);
      }
      input.value = "";
      showError("");
      renderChips();
      return true;
    }

    addBtn.addEventListener("click", () => {
      tryAddRaw(input.value);
      input.focus();
    });
    input.addEventListener("input", () => {
      if (!errorEl.hidden) showError("");
    });
    input.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "Enter" || event.key === ",") {
        if (input.value.trim()) {
          event.preventDefault();
          tryAddRaw(input.value);
        }
      }
    });

    const actions = document.createElement("div");
    actions.className = "row dialog-actions";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = translate(cancelLabel);
    cancelBtn.addEventListener("click", () => finish(null));
    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "primary";
    submitBtn.textContent = translate(confirmLabel);
    actions.append(cancelBtn, submitBtn);

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (input.value.trim() && !tryAddRaw(input.value)) return;
      finish([...current]);
    });

    renderChips();
    form.append(heading, hint, chips, inputRow, errorEl, actions);
    dialog.append(form);
    queueMicrotask(() => input.focus());
  }, null);
}

export async function copyTextSafely(text, notify, labelKey, translate) {
  try {
    await navigator.clipboard.writeText(text);
    notify?.(translate(labelKey));
  } catch {
    await promptInput({
      title: translate("手动复制链接"),
      label: translate("当前环境无法自动写入剪贴板，请复制下方内容："),
      value: text,
      readOnly: true,
      selectAll: true,
      confirmLabel: translate("完成")
    }, translate);
  }
}

/**
 * Toggles an expandable inline drawer panel cleanly with ARIA state.
 */
export function bindNoteDrawer(toggle, panel, textarea) {
  if (!toggle || !panel) return () => {};
  const setOpen = (open) => {
    panel.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    if (open && textarea) queueMicrotask(() => textarea.focus());
  };
  toggle.addEventListener("click", () => setOpen(panel.hidden));
  return setOpen;
}

/**
 * Toggles a mobile secondary filter container via class state while leaving desktop visible.
 */
export function bindFilterDrawer(toggle, container) {
  if (!toggle || !container) return () => {};
  const setOpen = (open) => {
    container.classList.toggle("is-filter-open", open);
    toggle.setAttribute("aria-expanded", String(open));
  };
  toggle.addEventListener("click", () => setOpen(!container.classList.contains("is-filter-open")));
  return setOpen;
}

/**
 * Coordinates desktop sidebar collapse (persisted) and mobile drawer toggling via one button.
 */
export function bindSidebarTreeToggle({ layout, sidebar, toggle, closeBtn = null, storageKey = "", translate }) {
  if (!layout || !sidebar || !toggle) return () => {};
  const mobileMq = typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 760px)") : null;
  let desktopCollapsed = false;
  if (storageKey) {
    try {
      desktopCollapsed = localStorage.getItem(storageKey) === "1";
    } catch {}
  }

  function applyDesktop() {
    layout.classList.toggle("is-sidebar-collapsed", desktopCollapsed);
  }

  function syncState() {
    const isMobile = Boolean(mobileMq?.matches);
    const isOpen = isMobile ? sidebar.classList.contains("is-mobile-open") : !desktopCollapsed;
    toggle.setAttribute("aria-expanded", String(isOpen));
    const labelKey = isOpen ? "收起目录树" : "展开目录树";
    localizeValue(toggle, () => translate(labelKey), "@aria-label");
    localizeValue(toggle, () => translate(labelKey), "title");
  }

  function setMobileOpen(open) {
    sidebar.classList.toggle("is-mobile-open", Boolean(open));
    syncState();
  }

  applyDesktop();
  syncState();

  toggle.addEventListener("click", () => {
    if (mobileMq?.matches) {
      setMobileOpen(!sidebar.classList.contains("is-mobile-open"));
      return;
    }
    desktopCollapsed = !desktopCollapsed;
    if (storageKey) {
      try {
        localStorage.setItem(storageKey, desktopCollapsed ? "1" : "0");
      } catch {}
    }
    applyDesktop();
    syncState();
  });

  closeBtn?.addEventListener("click", () => setMobileOpen(false));
  mobileMq?.addEventListener?.("change", () => {
    if (!mobileMq.matches) sidebar.classList.remove("is-mobile-open");
    syncState();
  });

  return setMobileOpen;
}

/**
 * Creates a uniform-stroke close SVG icon (replaces text glyphs).
 */
export function createCloseIcon(size = 13) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M18 6 6 18M6 6l12 12");
  svg.append(path);
  return svg;
}

/**
 * Creates a uniform horizontal overflow dots SVG icon (replaces text glyphs).
 */
export function createMoreIcon(size = 16) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "currentColor");
  svg.setAttribute("aria-hidden", "true");
  for (const cx of [5, 12, 19]) {
    const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    dot.setAttribute("cx", String(cx));
    dot.setAttribute("cy", "12");
    dot.setAttribute("r", "1.75");
    svg.append(dot);
  }
  return svg;
}

const enhancedSelects = new WeakMap();
let activeSelectMenu = null;

function closeOpenSelect(restoreFocus = false) {
  activeSelectMenu?.close(restoreFocus);
}

/**
 * Enhances native <select> elements into Mineral Ledger custom listbox dropdowns
 * while keeping form values, MutationObserver updates, and change events 100% synced.
 */
export function enhanceSelects(root = document) {
  const selects = root instanceof HTMLSelectElement ? [root] : [...root.querySelectorAll("select")];
  for (const select of selects) {
    if (enhancedSelects.has(select)) continue;

    const wrapper = document.createElement("span");
    wrapper.className = "ui-select";
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "ui-select-trigger";
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");

    const label = document.createElement("span");
    label.className = "ui-select-label";
    const chevron = document.createElement("span");
    chevron.className = "ui-select-chevron";
    chevron.setAttribute("aria-hidden", "true");
    chevron.append(createChevronIcon(14));
    trigger.append(label, chevron);

    select.parentNode?.insertBefore(wrapper, select);
    wrapper.append(trigger, select);
    select.classList.add("ui-select-native");
    select.tabIndex = -1;
    select.setAttribute("aria-hidden", "true");

    let menu = null;

    function syncTrigger() {
      const visibleOptions = [...select.options].filter((opt) => !opt.hidden);
      const current = select.selectedOptions[0] && !select.selectedOptions[0].hidden
        ? select.selectedOptions[0]
        : visibleOptions[0] ?? null;
      label.textContent = current?.textContent?.trim() ?? "";
      trigger.disabled = select.disabled;
      wrapper.hidden = select.hidden;
      wrapper.classList.toggle("is-disabled", select.disabled);
      wrapper.classList.toggle("is-invalid", select.getAttribute("aria-invalid") === "true");
      const ariaLabel = select.getAttribute("aria-label");
      if (ariaLabel) trigger.setAttribute("aria-label", ariaLabel);
      const title = select.getAttribute("title");
      if (title) trigger.setAttribute("title", title);
      else trigger.removeAttribute("title");
      if (menu) renderOptions();
    }

    function positionMenu() {
      if (!menu) return;
      const rect = trigger.getBoundingClientRect();
      const alignRight = Boolean(trigger.closest(".header-actions"));
      const minW = alignRight ? Math.max(rect.width, 128) : Math.max(rect.width, 152);
      const maxW = Math.min(380, window.innerWidth - 16);
      menu.style.minWidth = `${Math.round(Math.min(minW, maxW))}px`;
      menu.style.maxWidth = `${Math.round(maxW)}px`;

      const menuRect = menu.getBoundingClientRect();
      const preferredLeft = alignRight ? rect.right - menuRect.width : rect.left;
      const left = Math.max(8, Math.min(preferredLeft, window.innerWidth - menuRect.width - 8));
      const spaceBelow = window.innerHeight - rect.bottom - 10;
      const spaceAbove = rect.top - 10;
      const top = menuRect.height <= spaceBelow || spaceBelow >= spaceAbove
        ? Math.min(rect.bottom + 6, Math.max(8, window.innerHeight - menuRect.height - 8))
        : Math.max(8, rect.top - menuRect.height - 6);
      menu.style.left = `${Math.round(left)}px`;
      menu.style.top = `${Math.round(top)}px`;
    }

    function renderOptions() {
      if (!menu) return;
      const visible = [...select.options].filter((opt) => !opt.hidden);
      menu.replaceChildren(...visible.map((opt) => {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "ui-select-option";
        item.setAttribute("role", "option");
        item.dataset.value = opt.value;
        const selected = opt.value === select.value && (!opt.disabled || select.selectedOptions[0] === opt);
        item.setAttribute("aria-selected", String(selected));
        item.classList.toggle("is-selected", selected);
        if (opt.disabled) {
          item.disabled = true;
          item.setAttribute("aria-disabled", "true");
        }
        const optText = document.createElement("span");
        optText.className = "ui-select-option-label";
        optText.textContent = opt.textContent.trim();
        const check = document.createElement("span");
        check.className = "ui-select-option-check";
        check.setAttribute("aria-hidden", "true");
        if (selected) check.append(createCheckIcon(14));
        item.append(optText, check);
        item.addEventListener("click", () => {
          if (opt.disabled) return;
          const changed = select.value !== opt.value;
          closeMenu(true);
          if (changed) {
            select.value = opt.value;
            select.dispatchEvent(new Event("input", { bubbles: true }));
            select.dispatchEvent(new Event("change", { bubbles: true }));
          }
        });
        return item;
      }));
    }

    function enabledOptions() {
      return menu ? [...menu.querySelectorAll(".ui-select-option:not(:disabled)")] : [];
    }

    function onDocPointerDown(event) {
      if (!wrapper.contains(event.target) && !menu?.contains(event.target)) {
        closeMenu(false);
      }
    }

    function onWindowScroll(event) {
      if (event.target instanceof Node && menu?.contains(event.target)) return;
      closeMenu(false);
    }

    function onWindowResize() {
      closeMenu(false);
    }

    function closeMenu(restoreFocus = false) {
      if (!menu) return;
      const currentMenu = menu;
      menu = null;
      document.removeEventListener("pointerdown", onDocPointerDown, true);
      window.removeEventListener("scroll", onWindowScroll, true);
      window.removeEventListener("resize", onWindowResize);
      hostDialog?.removeEventListener("close", onDialogClose);
      try {
        if (typeof currentMenu.hidePopover === "function" && currentMenu.matches(":popover-open")) {
          currentMenu.hidePopover();
        }
      } catch {}
      currentMenu.remove();
      wrapper.classList.remove("is-open");
      trigger.setAttribute("aria-expanded", "false");
      if (activeSelectMenu?.trigger === trigger) activeSelectMenu = null;
      if (restoreFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
    }

    const hostDialog = trigger.closest("dialog");
    function onDialogClose() {
      closeMenu(false);
    }

    function openMenu(focusTarget = "selected") {
      if (trigger.disabled || !trigger.isConnected) return;
      if (menu) {
        closeMenu(true);
        return;
      }
      closeOpenSelect(false);
      menu = document.createElement("div");
      menu.className = "ui-select-menu";
      if (trigger.closest(".header-actions")) menu.classList.add("is-compact");
      menu.setAttribute("role", "listbox");
      const labelText = trigger.getAttribute("aria-label") || label.textContent;
      if (labelText) menu.setAttribute("aria-label", labelText);
      if (typeof menu.showPopover === "function") menu.popover = "manual";

      renderOptions();
      (hostDialog || document.body).append(menu);
      try {
        if (typeof menu.showPopover === "function") menu.showPopover();
      } catch {}

      wrapper.classList.add("is-open");
      trigger.setAttribute("aria-expanded", "true");
      activeSelectMenu = { trigger, close: closeMenu };
      positionMenu();

      menu.addEventListener("keydown", (event) => {
        const items = enabledOptions();
        if (!items.length) return;
        const idx = items.indexOf(document.activeElement);
        if (event.key === "ArrowDown") {
          event.preventDefault();
          items[(idx + 1) % items.length].focus();
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          items[(idx - 1 + items.length) % items.length].focus();
        } else if (event.key === "Home") {
          event.preventDefault();
          items[0].focus();
        } else if (event.key === "End") {
          event.preventDefault();
          items[items.length - 1].focus();
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeMenu(true);
        } else if (event.key === "Tab") {
          closeMenu(false);
        } else if (event.key === "Enter" || event.key === " ") {
          if (document.activeElement instanceof HTMLButtonElement && menu.contains(document.activeElement)) {
            event.preventDefault();
            document.activeElement.click();
          }
        }
      });

      document.addEventListener("pointerdown", onDocPointerDown, true);
      window.addEventListener("scroll", onWindowScroll, true);
      window.addEventListener("resize", onWindowResize);
      hostDialog?.addEventListener("close", onDialogClose);

      queueMicrotask(() => {
        if (!menu) return;
        const items = enabledOptions();
        const chosen = items.find((item) => item.classList.contains("is-selected")) ?? items[0];
        const targetItem = focusTarget === "last" ? items[items.length - 1] : (focusTarget === "first" ? items[0] : chosen);
        targetItem?.focus({ preventScroll: true });
        targetItem?.scrollIntoView({ block: "nearest" });
      });
    }

    trigger.addEventListener("click", () => {
      if (menu) closeMenu(true);
      else openMenu("selected");
    });
    trigger.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openMenu("selected");
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        openMenu("last");
      }
    });
    select.addEventListener("focus", () => {
      if (document.activeElement === select) trigger.focus({ preventScroll: true });
    });
    select.addEventListener("change", syncTrigger);
    select.addEventListener("input", syncTrigger);

    for (const prop of ["value", "selectedIndex"]) {
      const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, prop);
      if (desc?.get && desc?.set) {
        Object.defineProperty(select, prop, {
          configurable: true,
          get() {
            return desc.get.call(this);
          },
          set(val) {
            desc.set.call(this, val);
            syncTrigger();
          }
        });
      }
    }

    const observer = new MutationObserver(syncTrigger);
    observer.observe(select, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["disabled", "hidden", "aria-label", "title", "aria-invalid", "selected", "label"]
    });

    syncTrigger();
    enhancedSelects.set(select, { wrapper, trigger, sync: syncTrigger });
  }
}

/**
 * Tracks sticky header height in --header-height so first-screen content fills 100dvh above the fold.
 */
export function syncHeaderHeight() {
  const header = document.querySelector("header.site-header");
  if (!header) return;
  const apply = () => {
    const height = Math.ceil(header.getBoundingClientRect().height);
    if (height > 0) document.documentElement.style.setProperty("--header-height", `${height}px`);
  };
  apply();
  if (typeof ResizeObserver === "function") {
    new ResizeObserver(apply).observe(header);
  }
}
