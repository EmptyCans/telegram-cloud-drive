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

export function createToastManager(translate) {
  let stack = document.querySelector(".toast-stack");
  if (!stack) {
    stack = document.createElement("div");
    stack.className = "toast-stack";
    stack.setAttribute("role", "region");
    localizeValue(stack, () => translate("通知"), "@aria-label");
    document.body.append(stack);
  }

  function show(message, { error = false, duration = error ? 0 : 4200, actionLabel = "", onAction = null } = {}) {
    const toast = document.createElement("div");
    toast.className = "app-toast" + (error ? " is-error" : " is-success");
    toast.setAttribute("role", error ? "alert" : "status");
    toast.setAttribute("aria-live", error ? "assertive" : "polite");

    const iconWrap = document.createElement("span");
    iconWrap.className = "app-toast-icon";
    iconWrap.append(svgIcon(
      error
        ? ["M12 9v4", "M12 17h.01", "M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"]
        : ["M20 6 9 17l-5-5"],
      16
    ));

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
      actionBtn.addEventListener("click", () => onAction());
      controls.append(actionBtn);
    }

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "app-toast-close";
    localizeValue(closeBtn, () => translate("关闭"), "@aria-label");
    closeBtn.append(svgIcon(["M18 6 6 18", "M6 6l12 12"], 14));
    controls.append(closeBtn);

    toast.append(iconWrap, body, controls);
    stack.prepend(toast);
    while (stack.childElementCount > 4) stack.lastElementChild.remove();

    let timer = 0;
    const close = () => {
      clearTimeout(timer);
      toast.remove();
    };
    const schedule = (ms) => {
      clearTimeout(timer);
      if (ms > 0) timer = setTimeout(close, ms);
    };
    closeBtn.addEventListener("click", close);
    toast.addEventListener("pointerenter", () => clearTimeout(timer));
    toast.addEventListener("pointerleave", () => schedule(duration));
    schedule(duration);

    return {
      element: toast,
      close,
      update(nextMessage, nextOpts = {}) {
        text.textContent = nextMessage;
        if (nextOpts.error !== undefined) {
          toast.classList.toggle("is-error", nextOpts.error);
          toast.classList.toggle("is-success", !nextOpts.error);
          toast.setAttribute("role", nextOpts.error ? "alert" : "status");
          iconWrap.replaceChildren(svgIcon(
            nextOpts.error
              ? ["M12 9v4", "M12 17h.01", "M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"]
              : ["M20 6 9 17l-5-5"],
            16
          ));
        }
        if (nextOpts.hideAction && actionBtn) {
          actionBtn.remove();
          actionBtn = null;
        }
        if (nextOpts.duration !== undefined) {
          duration = nextOpts.duration;
          schedule(duration);
        }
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
      warn.textContent = warning;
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
          errorEl.textContent = err;
          errorEl.hidden = false;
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
      errorEl.textContent = msg;
      errorEl.hidden = !msg;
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
