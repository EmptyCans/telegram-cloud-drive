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

const supportsToastPopover = typeof HTMLElement !== "undefined" && typeof HTMLElement.prototype.showPopover === "function";
const trackedToastStacks = new Set();
let toastTopLayerWired = false;

function resolveTopModalDialog() {
  if (typeof document === "undefined") return null;
  const dialogs = document.querySelectorAll("dialog[open]");
  for (let i = dialogs.length - 1; i >= 0; i -= 1) {
    const dlg = dialogs[i];
    try {
      if (dlg.matches(":modal")) return dlg;
    } catch {
      return dlg;
    }
  }
  return null;
}

/**
 * Keeps non-empty toast stacks promoted to the browser #top-layer and hosted inside
 * the active modal <dialog> (per WHATWG HTML §6.4.4 modal inertness rules) so notifications
 * always render above preview/confirm modals and remain clickable without closing the backdrop.
 */
function syncToastStackHost(stack, { forceTop = false } = {}) {
  if (!stack || typeof document === "undefined" || !document.body) return;
  const hasItems = stack.childElementCount > 0;
  if (!hasItems) {
    if (supportsToastPopover) {
      try {
        if (stack.matches(":popover-open")) stack.hidePopover();
      } catch {}
    }
    if (stack.parentElement !== document.body) {
      document.body.append(stack);
    }
    return;
  }
  const desiredHost = resolveTopModalDialog() || document.body;
  const hostChanged = !stack.isConnected || stack.parentElement !== desiredHost;
  if (hostChanged) {
    desiredHost.append(stack);
  }
  if (supportsToastPopover && (hostChanged || forceTop || !stack.matches(":popover-open"))) {
    try {
      if (stack.matches(":popover-open")) stack.hidePopover();
      stack.showPopover();
    } catch {}
  }
}

function syncAllToastStacks(opts = {}) {
  for (const stack of trackedToastStacks) {
    syncToastStackHost(stack, opts);
  }
}

function wireToastTopLayerObserver() {
  if (toastTopLayerWired || typeof document === "undefined") return;
  toastTopLayerWired = true;
  if (typeof MutationObserver === "function" && document.documentElement) {
    const dialogObserver = new MutationObserver((mutations) => {
      let hasActiveToasts = false;
      for (const s of trackedToastStacks) {
        if (s.childElementCount > 0 || !s.isConnected) {
          hasActiveToasts = true;
          break;
        }
      }
      if (!hasActiveToasts) return;
      let shouldSync = false;
      for (const m of mutations) {
        if (m.type === "attributes" && m.target?.nodeName === "DIALOG") {
          shouldSync = true;
          break;
        }
        if (m.type === "childList") {
          for (const n of m.addedNodes) {
            if (n?.nodeName === "DIALOG") { shouldSync = true; break; }
          }
          if (shouldSync) break;
          for (const n of m.removedNodes) {
            if (n?.nodeName === "DIALOG") { shouldSync = true; break; }
          }
          if (shouldSync) break;
        }
      }
      if (shouldSync) {
        queueMicrotask(() => {
          syncAllToastStacks({ forceTop: true });
          setTimeout(() => syncAllToastStacks({ forceTop: true }), 0);
        });
      }
    });
    dialogObserver.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["open"]
    });
  }
  document.addEventListener("close", (ev) => {
    if (ev.target?.nodeName === "DIALOG") {
      syncAllToastStacks({ forceTop: true });
    }
  }, true);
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
    if (supportsToastPopover) {
      stack.setAttribute("popover", "manual");
    }
    if (translate) localizeValue(stack, () => translate("通知"), "@aria-label");
    else stack.setAttribute("aria-label", "通知");
    for (const evt of ["pointerdown", "mousedown", "click", "dblclick"]) {
      stack.addEventListener(evt, (event) => event.stopPropagation());
    }
    trackedToastStacks.add(stack);
    wireToastTopLayerObserver();
    if (typeof MutationObserver === "function") {
      const childObserver = new MutationObserver(() => {
        syncToastStackHost(stack, { forceTop: stack.childElementCount > 0 });
      });
      childObserver.observe(stack, { childList: true });
    }
    (resolveTopModalDialog() || document.body).append(stack);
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
      syncToastStackHost(stack, { forceTop: true });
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

function createDialogChrome(titleText, onClose, translate) {
  const head = document.createElement("div");
  head.className = "dialog-head";
  const heading = document.createElement("h2");
  heading.textContent = titleText;
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "dialog-close";
  closeBtn.setAttribute("aria-label", translate("关闭"));
  closeBtn.append(createCloseIcon(14));
  closeBtn.addEventListener("click", onClose);
  head.append(heading, closeBtn);

  const body = document.createElement("div");
  body.className = "dialog-body";

  const foot = document.createElement("div");
  foot.className = "dialog-foot";
  const kbdHint = document.createElement("span");
  kbdHint.className = "dialog-kbd-hint";
  kbdHint.textContent = translate("按 Esc 关闭");
  const footBtns = document.createElement("div");
  footBtns.className = "dialog-foot-btns";
  foot.append(kbdHint, footBtns);

  return { head, heading, body, foot, footBtns };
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
    const { head, body, foot, footBtns } = createDialogChrome(translate(title), () => finish(false), translate);
    const msg = document.createElement("p");
    msg.className = "ui-modal-message";
    msg.textContent = message;
    body.append(msg);

    if (details.length) {
      const list = document.createElement("ul");
      list.className = "ui-modal-list";
      for (const item of details) {
        const li = document.createElement("li");
        li.textContent = item;
        list.append(li);
      }
      body.append(list);
    }

    if (warning) {
      const warn = document.createElement("p");
      warn.className = "ui-modal-warning";
      setAlertBox(warn, warning, { error: true, toggleHidden: false });
      body.append(warn);
    }

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = translate(cancelLabel);
    cancelBtn.addEventListener("click", () => finish(false));

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = danger ? "danger-solid" : "primary";
    confirmBtn.textContent = confirmLabel;
    confirmBtn.addEventListener("click", () => finish(true));

    footBtns.append(cancelBtn, confirmBtn);
    dialog.append(head, body, foot);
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
    const { head, body, foot, footBtns } = createDialogChrome(translate(title), () => finish(null), translate);
    const msg = document.createElement("p");
    msg.className = "ui-modal-message";
    msg.textContent = message;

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
    body.append(msg, actions);

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = translate(cancelLabel);
    cancelBtn.addEventListener("click", () => finish(null));
    footBtns.append(cancelBtn);

    dialog.append(head, body, foot);
    queueMicrotask(() => actions.querySelector("button")?.focus());
  }, null);
}

export function promptInput({
  title,
  label = "",
  ariaLabel = "",
  prefix = "",
  prefixIcon = "",
  value = "",
  placeholder = "",
  hint = "",
  maxLength = 180,
  confirmLabel = "保存",
  cancelLabel = "取消",
  compact = false,
  readOnly = false,
  selectAll = false,
  validate = null
}, translate) {
  return runDialog((dialog, finish) => {
    if (compact || prefix) dialog.classList.add("dialog-compact");
    const form = document.createElement("form");
    form.noValidate = true;
    const { head, body, foot, footBtns } = createDialogChrome(title, () => finish(null), translate);

    const input = document.createElement("input");
    input.type = "text";
    input.value = value;
    input.placeholder = placeholder;
    input.readOnly = readOnly;
    if (!readOnly) input.maxLength = maxLength;

    if (prefix) {
      const group = document.createElement("label");
      group.className = "dialog-prefix-input";
      const prefixEl = document.createElement("span");
      prefixEl.className = "dialog-input-prefix";
      prefixEl.title = prefix;
      if (prefixIcon === "folder") {
        prefixEl.append(svgIcon(["M3 6h7l2 2h9v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"], 14));
      }
      const prefixText = document.createElement("span");
      prefixText.className = "dialog-input-prefix-text";
      prefixText.textContent = prefix;
      prefixEl.append(prefixText);
      input.className = "dialog-prefix-field";
      input.setAttribute("aria-label", ariaLabel || label || title);
      group.append(prefixEl, input);
      body.append(group);
    } else {
      const fieldLabel = document.createElement("label");
      fieldLabel.className = "dialog-field";
      if (label) {
        const fieldCaption = document.createElement("span");
        fieldCaption.className = "dialog-row-label";
        fieldCaption.textContent = label;
        fieldLabel.append(fieldCaption);
      } else {
        input.setAttribute("aria-label", ariaLabel || title);
      }
      fieldLabel.append(input);
      body.append(fieldLabel);
    }

    if (hint) {
      const note = document.createElement("p");
      note.className = "ui-modal-hint";
      note.textContent = hint;
      body.append(note);
    }

    const errorEl = document.createElement("p");
    errorEl.className = "ui-modal-error";
    errorEl.hidden = true;
    body.append(errorEl);

    if (!readOnly) {
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.textContent = translate(cancelLabel);
      cancelBtn.addEventListener("click", () => finish(null));
      footBtns.append(cancelBtn);
    }
    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "primary";
    submitBtn.textContent = confirmLabel;
    footBtns.append(submitBtn);
    form.append(head, body, foot);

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
    const { head, body, foot, footBtns } = createDialogChrome(title, () => finish(null), translate);

    const hint = document.createElement("p");
    hint.className = "dialog-callout";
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

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = translate(cancelLabel);
    cancelBtn.addEventListener("click", () => finish(null));
    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "primary";
    submitBtn.textContent = translate(confirmLabel);
    footBtns.append(cancelBtn, submitBtn);

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (input.value.trim() && !tryAddRaw(input.value)) return;
      finish([...current]);
    });

    renderChips();
    body.append(hint, chips, inputRow, errorEl);
    form.append(head, body, foot);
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

const textNoteMimeTypes = new Map([
  ["md", "text/markdown"],
  ["markdown", "text/markdown"],
  ["json", "application/json"],
  ["csv", "text/csv"],
  ["xml", "application/xml"],
  ["yml", "text/plain"],
  ["yaml", "text/plain"],
  ["log", "text/plain"],
  ["txt", "text/plain"]
]);

function defaultTextNoteName() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}.txt`;
}

function normalizeTextNoteFilename(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed || /[\\/]/.test(trimmed)) return "";
  return /\.[^.\s]+$/.test(trimmed) ? trimmed : `${trimmed}.txt`;
}

function positionAnchoredPanel(panel, anchor) {
  panel.classList.add("action-panel-floating");
  const rect = anchor.getBoundingClientRect();
  const panelRect = panel.getBoundingClientRect();
  const left = Math.max(8, Math.min(rect.right - panelRect.width, window.innerWidth - panelRect.width - 8));
  const spaceBelow = window.innerHeight - rect.bottom - 12;
  const spaceAbove = rect.top - 12;
  const top = panelRect.height <= spaceBelow || spaceBelow >= spaceAbove
    ? Math.min(rect.bottom + 6, Math.max(8, window.innerHeight - panelRect.height - 8))
    : Math.max(8, rect.top - panelRect.height - 6);
  panel.style.left = `${Math.round(left)}px`;
  panel.style.top = `${Math.round(top)}px`;
}

let activeDockClose = null;

/**
 * Binds the unified "+ Add" hover/click speed-dial and transitions seamlessly into an anchored note popover.
 */
export function bindAddDock(
  wrap,
  trigger,
  menu,
  {
    translate,
    maxUploadMiB = 20,
    onPickFiles,
    onPickDirectory,
    onSaveNote
  } = {}
) {
  const noop = {
    openMenu() {},
    openNote() {},
    close() {},
    setBusy() {},
    setMaxUploadMiB() {}
  };
  if (!wrap || !trigger || !menu) return noop;

  let mode = "closed";
  let busy = false;
  let saving = false;
  let currentMaxMiB = Number(maxUploadMiB) || 20;
  let openTimer = 0;
  let closeTimer = 0;
  let openedViaHoverAt = 0;

  const hoverFineQuery = window.matchMedia?.("(hover: hover) and (pointer: fine)");
  const prefersHover = () => Boolean(hoverFineQuery?.matches);

  const notePopover = document.createElement("div");
  notePopover.className = "action-panel note-popover";
  notePopover.hidden = true;
  notePopover.setAttribute("role", "dialog");
  notePopover.setAttribute("aria-modal", "false");
  localizeValue(notePopover, () => translate("文本便签"), "@aria-label");

  const noteForm = document.createElement("form");
  noteForm.className = "note-popover-form";
  noteForm.noValidate = true;

  const noteHead = document.createElement("div");
  noteHead.className = "note-popover-head";
  const noteIcon = svgIcon(
    ["M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z", "M14 2v6h6"],
    15
  );
  noteIcon.classList.add("note-popover-icon");

  const nameInput = document.createElement("input");
  nameInput.className = "note-popover-name";
  nameInput.type = "text";
  nameInput.maxLength = 180;
  localizeValue(nameInput, () => translate("文件名"), "@aria-label");
  localizeValue(nameInput, () => translate("例如：备忘.txt"), "@placeholder");

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "note-popover-close";
  localizeValue(closeBtn, () => translate("关闭"), "@aria-label");
  closeBtn.append(createCloseIcon(14));
  noteHead.append(noteIcon, nameInput, closeBtn);

  const bodyInput = document.createElement("textarea");
  bodyInput.className = "note-popover-body";
  bodyInput.rows = 6;
  localizeValue(bodyInput, () => translate("文本内容"), "@aria-label");
  localizeValue(bodyInput, () => translate("输入或粘贴文字…"), "@placeholder");

  const errorEl = document.createElement("p");
  errorEl.className = "ui-modal-error";
  errorEl.hidden = true;

  const noteFoot = document.createElement("div");
  noteFoot.className = "note-popover-foot";
  const hintEl = document.createElement("span");
  hintEl.className = "note-popover-hint";
  localizeValue(hintEl, () => translate("Ctrl+Enter 保存 · {limit} MiB 内", { limit: currentMaxMiB }));

  const saveBtn = document.createElement("button");
  saveBtn.type = "submit";
  saveBtn.className = "primary note-popover-save";
  localizeValue(saveBtn, () => translate("保存"));
  noteFoot.append(hintEl, saveBtn);

  noteForm.append(noteHead, bodyInput, errorEl, noteFoot);
  notePopover.append(noteForm);
  wrap.append(notePopover);

  function clearTimers() {
    if (openTimer) {
      clearTimeout(openTimer);
      openTimer = 0;
    }
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = 0;
    }
  }

  function menuButtons() {
    return [...menu.querySelectorAll("button[data-add-kind]:not(:disabled):not([hidden])")];
  }

  function clearNoteError() {
    if (!errorEl.hidden) setAlertBox(errorEl, "");
    setFieldInvalid(nameInput, false);
    setFieldInvalid(bodyInput, false);
  }

  function showNoteError(msg, field) {
    setAlertBox(errorEl, msg, { error: true });
    if (field) {
      setFieldInvalid(field, true);
      field.focus();
    }
  }

  function showLayer(panel) {
    if (typeof panel.showPopover === "function") panel.popover = "manual";
    panel.hidden = false;
    try {
      if (typeof panel.showPopover === "function") panel.showPopover();
    } catch {}
    positionAnchoredPanel(panel, trigger);
  }

  function hideLayer(panel) {
    if (panel.hidden) return;
    panel.hidden = true;
    panel.style.left = "";
    panel.style.top = "";
    try {
      if (typeof panel.hidePopover === "function") panel.hidePopover();
    } catch {}
  }

  function bindGlobalListeners() {
    document.addEventListener("pointerdown", onDocPointerDown, true);
    document.addEventListener("keydown", onWindowKeydown, true);
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
  }

  function unbindGlobalListeners() {
    document.removeEventListener("pointerdown", onDocPointerDown, true);
    document.removeEventListener("keydown", onWindowKeydown, true);
    window.removeEventListener("scroll", onScrollOrResize, true);
    window.removeEventListener("resize", onScrollOrResize);
  }

  function syncStateClasses() {
    wrap.classList.toggle("is-menu-open", mode === "menu");
    wrap.classList.toggle("is-note-open", mode === "note");
    trigger.setAttribute("aria-expanded", String(mode !== "closed"));
  }

  function close({ restoreFocus = false, reset = false } = {}) {
    clearTimers();
    if (reset) {
      bodyInput.value = "";
      nameInput.value = "";
    }
    clearNoteError();
    if (mode === "closed") return;
    hideLayer(menu);
    hideLayer(notePopover);
    mode = "closed";
    openedViaHoverAt = 0;
    syncStateClasses();
    unbindGlobalListeners();
    if (activeDockClose === close) activeDockClose = null;
    if (restoreFocus && trigger.isConnected && !trigger.disabled) trigger.focus({ preventScroll: true });
  }

  function onDocPointerDown(event) {
    if (mode === "closed" || saving) return;
    if (wrap.contains(event.target) || menu.contains(event.target) || notePopover.contains(event.target)) return;
    if (mode === "note" && bodyInput.value.trim()) return;
    close({ restoreFocus: false });
  }

  function onWindowKeydown(event) {
    if (mode === "closed") return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!saving) close({ restoreFocus: true });
    }
  }

  function onScrollOrResize(event) {
    if (mode === "closed") return;
    if (mode === "menu") {
      if (event.type === "scroll" && menu.contains(event.target)) return;
      close({ restoreFocus: false });
      return;
    }
    if (event.type === "scroll" && notePopover.contains(event.target)) return;
    if (!trigger.isConnected || wrap.hidden) {
      close({ restoreFocus: false });
      return;
    }
    positionAnchoredPanel(notePopover, trigger);
  }

  function openMenu({ source = "click", focusFirst = false } = {}) {
    if (busy || saving || trigger.disabled || !trigger.isConnected || wrap.hidden) return;
    clearTimers();
    if (activeDockClose && activeDockClose !== close) activeDockClose({ restoreFocus: false });
    hideLayer(notePopover);
    mode = "menu";
    openedViaHoverAt = source === "hover" ? performance.now() : 0;
    showLayer(menu);
    syncStateClasses();
    activeDockClose = close;
    bindGlobalListeners();
    if (focusFirst) {
      queueMicrotask(() => {
        if (mode === "menu") menuButtons()[0]?.focus({ preventScroll: true });
      });
    }
  }

  function openNote({ fileName = "", body = "" } = {}) {
    if (busy || saving || trigger.disabled || !trigger.isConnected || wrap.hidden) return;
    clearTimers();
    if (activeDockClose && activeDockClose !== close) activeDockClose({ restoreFocus: false });
    hideLayer(menu);
    clearNoteError();
    if (fileName) nameInput.value = fileName;
    else if (!bodyInput.value.trim() || !nameInput.value.trim()) nameInput.value = defaultTextNoteName();
    if (body) bodyInput.value = body;
    mode = "note";
    openedViaHoverAt = 0;
    showLayer(notePopover);
    syncStateClasses();
    activeDockClose = close;
    bindGlobalListeners();
    queueMicrotask(() => {
      if (mode === "note") bodyInput.focus({ preventScroll: true });
    });
  }

  function scheduleHoverClose() {
    clearTimers();
    if (mode !== "menu") return;
    closeTimer = setTimeout(() => {
      closeTimer = 0;
      if (mode === "menu" && !menu.contains(document.activeElement)) close({ restoreFocus: false });
    }, 180);
  }

  trigger.addEventListener("pointerenter", (event) => {
    if (event.pointerType !== "mouse" || !prefersHover() || busy || saving || trigger.disabled) return;
    clearTimers();
    if (mode !== "closed") return;
    openTimer = setTimeout(() => {
      openTimer = 0;
      openMenu({ source: "hover" });
    }, 45);
  });

  trigger.addEventListener("pointerleave", (event) => {
    if (event.pointerType !== "mouse" || !prefersHover()) return;
    scheduleHoverClose();
  });

  menu.addEventListener("pointerenter", (event) => {
    if (event.pointerType === "mouse") clearTimers();
  });

  menu.addEventListener("pointerleave", (event) => {
    if (event.pointerType !== "mouse" || !prefersHover()) return;
    scheduleHoverClose();
  });

  trigger.addEventListener("click", (event) => {
    event.stopPropagation();
    clearTimers();
    if (busy || saving || trigger.disabled) return;
    if (mode === "menu") {
      if (openedViaHoverAt && performance.now() - openedViaHoverAt < 260) {
        openedViaHoverAt = 0;
        return;
      }
      close({ restoreFocus: false });
      return;
    }
    if (mode === "note") {
      if (!saving) close({ restoreFocus: false });
      return;
    }
    openMenu({ source: "click" });
  });

  trigger.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      openMenu({ source: "keyboard", focusFirst: true });
    }
  });

  menu.addEventListener("keydown", (event) => {
    const items = menuButtons();
    if (!items.length) return;
    const idx = items.indexOf(document.activeElement);
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      items[(idx + 1) % items.length].focus();
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      items[(idx - 1 + items.length) % items.length].focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0].focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items.at(-1).focus();
    } else if (event.key === "Tab") {
      close({ restoreFocus: false });
    }
  });

  menu.addEventListener("click", (event) => {
    const item = event.target.closest("button[data-add-kind]");
    if (!item || item.disabled) return;
    const kind = item.dataset.addKind;
    if (kind === "note") {
      openNote();
      return;
    }
    close({ restoreFocus: false });
    if (kind === "files") onPickFiles?.();
    else if (kind === "directory") onPickDirectory?.();
  });

  closeBtn.addEventListener("click", () => {
    if (!saving) close({ restoreFocus: true });
  });
  nameInput.addEventListener("input", clearNoteError);
  bodyInput.addEventListener("input", clearNoteError);
  bodyInput.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      if (!saving && !saveBtn.disabled) noteForm.requestSubmit();
    }
  });

  noteForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (saving || busy) return;
    clearNoteError();
    const fileName = normalizeTextNoteFilename(nameInput.value);
    if (!fileName || fileName.length > 180) {
      showNoteError(translate("文件名不能为空，且不能包含 / 或 \\"), nameInput);
      return;
    }
    if (!bodyInput.value.trim()) {
      showNoteError(translate("请输入文本内容"), bodyInput);
      return;
    }
    const ext = fileName.split(".").pop()?.toLowerCase() ?? "txt";
    const type = textNoteMimeTypes.get(ext) ?? "text/plain";
    const file = new File([bodyInput.value], fileName, { type });
    if (file.size > currentMaxMiB * 1024 * 1024) {
      showNoteError(translate("文本大小不能超过 {limit} MiB", { limit: currentMaxMiB }), bodyInput);
      return;
    }
    saving = true;
    saveBtn.disabled = true;
    nameInput.disabled = true;
    bodyInput.disabled = true;
    saveBtn.setAttribute("aria-busy", "true");
    try {
      const saved = await onSaveNote?.(file);
      if (saved) close({ restoreFocus: false, reset: true });
    } finally {
      saving = false;
      saveBtn.disabled = busy;
      nameInput.disabled = busy;
      bodyInput.disabled = busy;
      saveBtn.removeAttribute("aria-busy");
    }
  });

  return {
    openMenu: () => openMenu({ source: "api", focusFirst: true }),
    openNote,
    close,
    setBusy(nextBusy) {
      busy = Boolean(nextBusy);
      trigger.disabled = busy;
      for (const btn of menu.querySelectorAll("button[data-add-kind]")) btn.disabled = busy;
      if (!saving) {
        saveBtn.disabled = busy;
        nameInput.disabled = busy;
        bodyInput.disabled = busy;
      }
      if (busy && mode === "menu") close({ restoreFocus: false });
    },
    setMaxUploadMiB(nextLimit) {
      const parsed = Number(nextLimit);
      if (!Number.isFinite(parsed) || parsed <= 0) return;
      currentMaxMiB = parsed;
      localizeValue(hintEl, () => translate("Ctrl+Enter 保存 · {limit} MiB 内", { limit: currentMaxMiB }));
    }
  };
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

      const spaceBelow = window.innerHeight - rect.bottom - 12;
      const spaceAbove = rect.top - 12;
      const naturalH = menu.scrollHeight || 0;
      const openBelow = naturalH <= spaceBelow || spaceBelow >= spaceAbove;
      const availSpace = Math.max(148, Math.min(460, openBelow ? spaceBelow : spaceAbove));
      menu.style.maxHeight = `${Math.round(availSpace)}px`;

      const menuRect = menu.getBoundingClientRect();
      const preferredLeft = alignRight ? rect.right - menuRect.width : rect.left;
      const left = Math.max(8, Math.min(preferredLeft, window.innerWidth - menuRect.width - 8));
      const top = openBelow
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

/**
 * Coordinates viewport-clamped floating row/card action menus with Escape, arrow, and outside-click close.
 */
export function createFloatingActionMenuController({ onBeforeOpen } = {}) {
  let active = null;

  function restore(entry) {
    if (!entry) return;
    entry.menu.classList.remove("action-panel-floating");
    entry.menu.style.left = "";
    entry.menu.style.top = "";
    if (active === entry) active = null;
  }

  function close(restoreFocus = false) {
    if (!active) return;
    const current = active;
    restore(current);
    current.details.open = false;
    if (restoreFocus && current.summary.isConnected) current.summary.focus();
  }

  function position(entry) {
    const { details, summary, menu } = entry;
    if (!details.open || !details.isConnected) {
      restore(entry);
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

  document.addEventListener("pointerdown", (event) => {
    if (active && !active.details.contains(event.target)) close(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && active) {
      event.preventDefault();
      close(true);
    }
  });
  window.addEventListener("resize", () => { if (active) position(active); });
  window.addEventListener("scroll", () => { if (active) position(active); }, { capture: true, passive: true });

  function attach(details, summary, menu) {
    const entry = { details, summary, menu };
    details.addEventListener("toggle", () => {
      if (details.open) {
        if (active && active !== entry) close(false);
        onBeforeOpen?.();
        active = entry;
        position(entry);
        queueMicrotask(() => {
          if (details.open) menu.querySelector(":is(button, a):not(:disabled)")?.focus({ preventScroll: true });
        });
      } else {
        restore(entry);
      }
    });
    menu.addEventListener("keydown", (event) => {
      const items = [...menu.querySelectorAll(":is(button, a):not(:disabled)")];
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
        items.at(-1).focus();
      }
    });
    menu.addEventListener("click", () => {
      const stillInMenu = menu.contains(document.activeElement);
      close(stillInMenu);
    });
  }

  return { attach, close };
}

export function createMenuSeparator() {
  const hr = document.createElement("hr");
  hr.className = "menu-separator";
  return hr;
}

export function joinMenuGroups(groups) {
  const result = [];
  for (const group of groups) {
    const items = (group ?? []).filter(Boolean);
    if (!items.length) continue;
    if (result.length) result.push(createMenuSeparator());
    result.push(...items);
  }
  return result;
}

export function createContextMenuController({ onBeforeOpen } = {}) {
  let menuEl = null;
  let targetEl = null;
  let previousFocus = null;

  function close(restoreFocus = false) {
    if (menuEl) {
      menuEl.remove();
      menuEl = null;
    }
    if (targetEl) {
      targetEl.classList.remove("is-context-target");
      targetEl = null;
    }
    if (restoreFocus && previousFocus?.isConnected) {
      previousFocus.focus({ preventScroll: true });
    }
    previousFocus = null;
  }

  function open(event, items, highlightTarget = null) {
    if (event.target?.closest?.("input, textarea, select, [contenteditable]")) return;
    const sel = window.getSelection?.();
    if (sel && !sel.isCollapsed && String(sel).trim()) return;
    const nodes = (items ?? []).filter(Boolean);
    if (!nodes.length) return;

    event.preventDefault();
    event.stopPropagation();
    close(false);
    onBeforeOpen?.();

    previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    targetEl = highlightTarget ?? null;
    targetEl?.classList.add("is-context-target");

    const panel = document.createElement("div");
    panel.className = "action-panel action-panel-floating context-menu";
    panel.setAttribute("role", "menu");
    for (const node of nodes) panel.append(node);
    document.body.append(panel);
    menuEl = panel;

    const rect = panel.getBoundingClientRect();
    const pad = 8;
    const keyboard = event.clientX === 0 && event.clientY === 0;
    const anchorRect = keyboard && highlightTarget ? highlightTarget.getBoundingClientRect() : null;
    const x = anchorRect ? anchorRect.left + Math.min(24, anchorRect.width / 2) : event.clientX;
    const y = anchorRect ? anchorRect.bottom : event.clientY;
    const left = x + rect.width + pad <= window.innerWidth
      ? Math.max(pad, x + 2)
      : Math.max(pad, Math.min(x - rect.width - 2, window.innerWidth - rect.width - pad));
    const top = y + rect.height + pad <= window.innerHeight
      ? Math.max(pad, y + 2)
      : Math.max(pad, Math.min(y - rect.height - 2, window.innerHeight - rect.height - pad));
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;

    panel.addEventListener("contextmenu", (e) => e.preventDefault());
    panel.addEventListener("keydown", (e) => {
      const focusable = [...panel.querySelectorAll(":is(button, a):not(:disabled)")];
      if (!focusable.length) return;
      const idx = focusable.indexOf(document.activeElement);
      if (e.key === "ArrowDown") {
        e.preventDefault();
        focusable[(idx + 1) % focusable.length].focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        focusable[(idx - 1 + focusable.length) % focusable.length].focus();
      } else if (e.key === "Home") {
        e.preventDefault();
        focusable[0].focus();
      } else if (e.key === "End") {
        e.preventDefault();
        focusable.at(-1).focus();
      }
    });
    panel.addEventListener("click", (e) => {
      if (e.target.closest("button, a")) {
        queueMicrotask(() => close(false));
      }
    });
    queueMicrotask(() => {
      if (menuEl === panel) panel.querySelector(":is(button, a):not(:disabled)")?.focus({ preventScroll: true });
    });
  }

  document.addEventListener("pointerdown", (event) => {
    if (menuEl && !menuEl.contains(event.target)) close(false);
  });
  document.addEventListener("contextmenu", (event) => {
    if (menuEl && !menuEl.contains(event.target)) close(false);
  }, { capture: true });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && menuEl) {
      event.preventDefault();
      event.stopImmediatePropagation();
      close(true);
    }
  }, { capture: true });
  window.addEventListener("resize", () => { if (menuEl) close(false); });
  window.addEventListener("scroll", (event) => {
    if (menuEl && !menuEl.contains(event.target)) close(false);
  }, { capture: true, passive: true });

  return { open, close };
}

const refreshRevealTimers = new WeakMap();
const refreshDoneTimers = new WeakMap();

export async function runVisualRefresh({
  surfaces = [],
  content = [],
  reveal = [],
  revealBlocks = [],
  task,
  minDuration = 280,
  onSuccess = null
} = {}) {
  const resolveList = (input) => (typeof input === "function" ? input() : input) ?? [];
  const activeSurfaces = resolveList(surfaces).filter((el) => el && el.isConnected && !el.hidden);
  const activeContent = resolveList(content).filter((el) => el && el.isConnected && !el.hidden);

  for (const el of activeSurfaces) {
    const doneTimer = refreshDoneTimers.get(el);
    if (doneTimer) {
      clearTimeout(doneTimer);
      refreshDoneTimers.delete(el);
    }
    el.classList.add("refresh-surface", "is-refreshing");
    el.classList.remove("is-refresh-done");
    el.setAttribute("aria-busy", "true");
  }
  for (const el of activeContent) {
    el.classList.add("is-refreshing-content");
  }

  const started = performance.now();
  let succeeded = false;
  try {
    await task();
    const remaining = minDuration - (performance.now() - started);
    if (remaining > 0) {
      await new Promise((resolve) => setTimeout(resolve, remaining));
    }
    succeeded = true;
  } finally {
    for (const el of activeSurfaces) {
      el.classList.remove("is-refreshing");
      el.removeAttribute("aria-busy");
      if (succeeded) {
        void el.offsetWidth;
        el.classList.add("is-refresh-done");
        const timer = setTimeout(() => {
          el.classList.remove("is-refresh-done");
          refreshDoneTimers.delete(el);
        }, 380);
        refreshDoneTimers.set(el, timer);
      }
    }
    for (const el of activeContent) {
      el.classList.remove("is-refreshing-content");
    }
  }

  if (succeeded) {
    const triggerReveal = (el, cls) => {
      if (!el || !el.isConnected || el.hidden) return;
      const prev = refreshRevealTimers.get(el);
      if (prev) clearTimeout(prev);
      el.classList.remove(cls);
      void el.offsetWidth;
      el.classList.add(cls);
      const timer = setTimeout(() => {
        el.classList.remove(cls);
        refreshRevealTimers.delete(el);
      }, 480);
      refreshRevealTimers.set(el, timer);
    };
    for (const el of resolveList(reveal)) triggerReveal(el, "is-refresh-reveal");
    for (const el of resolveList(revealBlocks)) triggerReveal(el, "is-refresh-reveal-block");
    onSuccess?.();
  }
}
