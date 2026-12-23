import { language, localizeValue, translate } from "./drive-i18n.js";

const MiB = 1024 * 1024;
const dateFormats = new Map();
export function formatEntryDate(value) {
  if (!dateFormats.has(language)) {
    dateFormats.set(language, new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" }));
  }
  return dateFormats.get(language).format(new Date(value));
}

export function formatEntrySize(bytes) {
  return bytes >= MiB ? (bytes / MiB).toFixed(1) + " MiB" : Math.ceil(bytes / 1024) + " KiB";
}

export function formatEntryKind(item) {
  if (item.kind === "folder") return "文件夹";
  return entryExtension(item.name)?.toUpperCase() ?? "文件";
}

export function entryExtension(name) {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1) : null;
}

export function splitDisplayName(name, isFolder = false) {
  const value = String(name ?? "");
  const dot = !isFolder ? value.lastIndexOf(".") : -1;
  const hasExt = dot > 0 && dot < value.length - 1 && value.length - dot <= 12;
  const stem = hasExt ? value.slice(0, dot) : value;
  const ext = hasExt ? value.slice(dot) : "";
  const stemChars = Array.from(stem);
  const keepTail = hasExt ? 5 : Math.min(8, Math.floor(stemChars.length / 3));
  if ((!hasExt && stemChars.length <= 12) || stemChars.length <= keepTail + 2) {
    return { start: value, end: "" };
  }
  const splitAt = stemChars.length - keepTail;
  return {
    start: stemChars.slice(0, splitAt).join(""),
    end: stemChars.slice(splitAt).join("") + ext
  };
}

export function populateDisplayName(target, name, isFolder = false) {
  const wrap = document.createElement("span");
  wrap.className = "entry-title-text";
  wrap.dataset.fullName = String(name ?? "");
  wrap.dataset.isFolder = isFolder ? "1" : "0";
  const { start, end } = splitDisplayName(name, isFolder);
  const startNode = document.createElement("span");
  startNode.className = "entry-name-start";
  startNode.dataset.rawStart = start;
  startNode.textContent = start;
  wrap.append(startNode);
  if (end) {
    const endNode = document.createElement("span");
    endNode.className = "entry-name-end";
    endNode.textContent = end;
    wrap.append(endNode);
  }
  target.replaceChildren(wrap);
}

let measureCtx;
function getMeasureContext(element) {
  if (!measureCtx && typeof document !== "undefined") {
    measureCtx = document.createElement("canvas").getContext("2d");
  }
  if (!measureCtx || !element) return null;
  const style = getComputedStyle(element);
  const font = style.font || `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  if (measureCtx.font !== font) measureCtx.font = font;
  return measureCtx;
}

function fitMiddleTruncatedText(ctx, fullName, rawStart, endText, maxWidth) {
  if (!endText || ctx.measureText(fullName).width <= maxWidth) return rawStart;
  const endWidth = ctx.measureText("…" + endText).width;
  const budget = maxWidth - endWidth;
  if (budget <= 0) return "…";
  const chars = Array.from(rawStart);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const candidate = chars.slice(0, mid).join("");
    if (ctx.measureText(candidate).width <= budget) lo = mid;
    else hi = mid - 1;
  }
  return lo < chars.length ? chars.slice(0, lo).join("").trimEnd() + "…" : rawStart;
}

function syncListDisplayNames(container, heading, list, isList) {
  const wraps = list.querySelectorAll(".entry-title-text");
  if (!wraps.length) return;
  const isAdminGrid = !isList && list.id === "entries";
  if (!isList && !isAdminGrid) {
    for (const wrap of wraps) {
      const startNode = wrap.firstElementChild;
      if (startNode?.dataset.rawStart !== undefined && startNode.textContent !== startNode.dataset.rawStart) {
        startNode.textContent = startNode.dataset.rawStart;
      }
    }
    return;
  }
  let listMaxWidth = 240;
  if (isList) {
    const headName = heading.firstElementChild;
    if (headName && getComputedStyle(heading).display === "grid") {
      const col2 = headName.getBoundingClientRect().width - 60;
      if (col2 > 40) listMaxWidth = Math.min(240, Math.floor(col2));
    } else {
      const firstParent = wraps[0].closest(".entry-title-wrap, .inbox-tile > .inbox-info");
      if (firstParent?.clientWidth > 40) listMaxWidth = Math.min(240, firstParent.clientWidth);
    }
  }
  const sampleButton = wraps[0].closest(".entry-title, .inbox-name") ?? wraps[0];
  const ctx = getMeasureContext(sampleButton);
  if (!ctx) return;
  for (const wrap of wraps) {
    const startNode = wrap.firstElementChild;
    const endNode = startNode?.nextElementSibling;
    const rawStart = startNode?.dataset?.rawStart;
    if (!startNode || rawStart === undefined) continue;
    let maxNameWidth = listMaxWidth;
    if (isAdminGrid) {
      const slot = wrap.closest(".entry-title-wrap");
      const slotWidth = slot ? Math.floor(slot.getBoundingClientRect().width) : 0;
      maxNameWidth = slotWidth > 20 ? slotWidth : 150;
    }
    const nextStart = fitMiddleTruncatedText(ctx, wrap.dataset.fullName ?? "", rawStart, endNode?.textContent ?? "", maxNameWidth);
    if (startNode.textContent !== nextStart) startNode.textContent = nextStart;
  }
}

let sharedTooltip;

function ensureTooltipElement() {
  if (sharedTooltip?.isConnected) return sharedTooltip;
  sharedTooltip = document.createElement("div");
  sharedTooltip.className = "name-tooltip";
  sharedTooltip.setAttribute("role", "tooltip");
  sharedTooltip.hidden = true;
  document.body.append(sharedTooltip);
  return sharedTooltip;
}

export function bindNameTooltip(container) {
  if (!container) return () => {};
  let activeTarget = null;
  let timer = 0;

  function hide() {
    clearTimeout(timer);
    timer = 0;
    activeTarget = null;
    if (sharedTooltip) sharedTooltip.hidden = true;
  }

  function show(target) {
    const text = target?.dataset?.tooltip;
    if (!text || !target.isConnected) {
      hide();
      return;
    }
    const rect = target.getBoundingClientRect();
    if (!rect.width && !rect.height) {
      hide();
      return;
    }
    const tip = ensureTooltipElement();
    tip.textContent = text;
    tip.hidden = false;
    const tipRect = tip.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - tipRect.width - 8));
    let top = rect.top - tipRect.height - 6;
    if (top < 8) top = Math.min(rect.bottom + 6, window.innerHeight - tipRect.height - 8);
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }

  container.addEventListener("pointerover", (event) => {
    if (event.pointerType === "touch") return;
    const target = event.target.closest("[data-tooltip]");
    if (!target || !container.contains(target)) return;
    if (activeTarget === target && sharedTooltip && !sharedTooltip.hidden) return;
    clearTimeout(timer);
    activeTarget = target;
    timer = setTimeout(() => {
      if (activeTarget === target) show(target);
    }, 80);
  });

  container.addEventListener("pointerout", (event) => {
    if (!activeTarget) return;
    const next = event.relatedTarget?.closest?.("[data-tooltip]");
    if (next === activeTarget) return;
    if (!activeTarget.contains(event.relatedTarget)) hide();
  });

  container.addEventListener("focusin", (event) => {
    const target = event.target.closest("[data-tooltip]");
    if (!target || !container.contains(target) || !target.matches(":focus-visible")) return;
    clearTimeout(timer);
    activeTarget = target;
    show(target);
  });

  container.addEventListener("focusout", () => hide());
  container.addEventListener("pointerdown", () => hide());
  container.addEventListener("pointermove", () => {
    if (activeTarget && !activeTarget.isConnected) hide();
  });
  document.addEventListener("scroll", hide, true);
  window.addEventListener("resize", hide);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") hide();
  });
  return hide;
}

function syncGridExtensions(list, isList) {
  const badges = [...list.querySelectorAll(".actions > .entry-extension")];
  if (!badges.length) return;
  for (const badge of badges) badge.hidden = false;
  if (isList) return;
  const hiddenBadges = [];
  for (const badge of badges) {
    const actions = badge.parentElement;
    if (!actions) continue;
    if (badge.scrollWidth > badge.clientWidth || actions.scrollWidth > actions.clientWidth + 1) {
      hiddenBadges.push(badge);
    }
  }
  for (const badge of hiddenBadges) badge.hidden = true;
}

export function createScrollLineBox(line, boxClass) {
  const box = document.createElement("div");
  box.className = "scroll-line-box " + boxClass;
  const makeArrow = (dir, labelKey, path) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `scroll-line-arrow ${dir < 0 ? "is-prev" : "is-next"}`;
    btn.dataset.dir = String(dir);
    localizeValue(btn, () => translate(labelKey), "@aria-label");
    localizeValue(btn, () => translate(labelKey), "@title");
    btn.innerHTML = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
    return btn;
  };
  box.append(
    makeArrow(-1, "向左滚动", "m15 18-6-6 6-6"),
    line,
    makeArrow(1, "向右滚动", "m9 18 6-6-6-6")
  );
  return box;
}

export function updateScrollFade(el) {
  if (!el) return;
  const overflow = el.scrollWidth - el.clientWidth;
  if (overflow <= 1 || el.clientWidth === 0) {
    if (el.hasAttribute("data-fade")) el.removeAttribute("data-fade");
    if (el.hasAttribute("data-scrollable")) el.removeAttribute("data-scrollable");
    return;
  }
  const wasScrollable = el.getAttribute("data-scrollable") === "1";
  if (!wasScrollable) el.setAttribute("data-scrollable", "1");
  const left = el.scrollLeft > 1;
  const right = el.scrollLeft < overflow - 1;
  const fade = left && right ? "both" : left ? "left" : right ? "right" : "";
  if (fade) {
    if (el.getAttribute("data-fade") !== fade) el.setAttribute("data-fade", fade);
  } else if (el.hasAttribute("data-fade")) {
    el.removeAttribute("data-fade");
  }
  if (!wasScrollable) requestAnimationFrame(() => updateScrollFade(el));
}

function syncScrollFades(list) {
  for (const line of list.querySelectorAll(".scroll-fade-line")) {
    updateScrollFade(line);
  }
}

export function bindListActionsSync(container, heading, list, isListMode, rowActionsSelector) {
  if (!container || !heading || !list) return () => {};
  let scheduled = 0;

  function measure() {
    scheduled = 0;
    if (!container.isConnected || container.offsetWidth === 0) return;
    const isList = isListMode();
    if (isList) {
      let maxWidth = 98;
      const headingAction = heading.lastElementChild;
      if (headingAction) {
        maxWidth = Math.max(maxWidth, Math.ceil(headingAction.getBoundingClientRect().width));
      }
      for (const el of list.querySelectorAll(rowActionsSelector)) {
        maxWidth = Math.max(maxWidth, Math.ceil(el.getBoundingClientRect().width));
      }
      container.style.setProperty("--file-list-actions", `${maxWidth}px`);
    }
    syncListDisplayNames(container, heading, list, isList);
    syncGridExtensions(list, isList);
    syncScrollFades(list);
  }

  function schedule() {
    if (scheduled) cancelAnimationFrame(scheduled);
    scheduled = requestAnimationFrame(measure);
  }

  let suppressClickUntil = 0;

  function findScrollableLine(target) {
    for (let el = target?.closest?.(".scroll-fade-line"); el; el = el.parentElement?.closest?.(".scroll-fade-line")) {
      if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1) return el;
    }
    return null;
  }

  list.addEventListener("scroll", (event) => {
    const line = event.target?.closest?.(".scroll-fade-line");
    if (line) updateScrollFade(line);
  }, { capture: true, passive: true });

  list.addEventListener("click", (event) => {
    const arrow = event.target?.closest?.(".scroll-line-arrow");
    if (arrow && list.contains(arrow)) {
      event.stopImmediatePropagation();
      event.preventDefault();
      if (event.detail === 0) {
        const line = arrow.closest(".scroll-line-box")?.querySelector(":scope > .scroll-fade-line");
        if (line && line.scrollWidth > line.clientWidth + 1) {
          const dir = Number(arrow.dataset.dir) || 1;
          const step = Math.max(72, Math.round(line.clientWidth * 0.65));
          const maxScroll = Math.max(0, line.scrollWidth - line.clientWidth);
          line.scrollTo({ left: Math.max(0, Math.min(maxScroll, line.scrollLeft + dir * step)), behavior: "smooth" });
        }
      }
      return;
    }
    if (performance.now() < suppressClickUntil) {
      event.stopImmediatePropagation();
      event.preventDefault();
    }
  }, { capture: true });

  list.addEventListener("dragstart", (event) => {
    if (event.target?.closest?.(".scroll-line-arrow") || findScrollableLine(event.target)) event.preventDefault();
  }, { capture: true });

  list.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const arrow = event.target?.closest?.(".scroll-line-arrow");
    if (arrow && list.contains(arrow)) {
      const line = arrow.closest(".scroll-line-box")?.querySelector(":scope > .scroll-fade-line");
      if (!line || line.clientWidth === 0 || line.scrollWidth <= line.clientWidth + 1) return;
      event.stopPropagation();
      const row = arrow.closest("li");
      const wasDraggable = row ? row.draggable : false;
      if (row && wasDraggable) row.draggable = false;
      window.getSelection?.()?.removeAllRanges?.();
      const dir = Number(arrow.dataset.dir) || 1;
      const step = Math.max(72, Math.round(line.clientWidth * 0.65));
      let holding = false;
      let rafId = 0;
      let lastTs = 0;

      const stopHold = () => {
        clearTimeout(timer);
        timer = 0;
        cancelAnimationFrame(rafId);
        rafId = 0;
      };

      const tick = (ts) => {
        if (!holding) return;
        const dt = lastTs ? Math.min(48, ts - lastTs) : 16;
        lastTs = ts;
        const maxScroll = Math.max(0, line.scrollWidth - line.clientWidth);
        const next = Math.max(0, Math.min(maxScroll, line.scrollLeft + dir * dt * 0.28));
        line.scrollLeft = next;
        updateScrollFade(line);
        if ((dir > 0 && next >= maxScroll - 0.5) || (dir < 0 && next <= 0.5)) {
          stopHold();
          return;
        }
        rafId = requestAnimationFrame(tick);
      };

      let timer = setTimeout(() => {
        holding = true;
        lastTs = 0;
        rafId = requestAnimationFrame(tick);
      }, 180);

      const onUp = (upEvent) => {
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        const wasHolding = holding;
        holding = false;
        stopHold();
        if (row && wasDraggable) row.draggable = true;
        suppressClickUntil = performance.now() + 120;
        if (!wasHolding && upEvent.type === "pointerup") {
          const maxScroll = Math.max(0, line.scrollWidth - line.clientWidth);
          line.scrollTo({ left: Math.max(0, Math.min(maxScroll, line.scrollLeft + dir * step)), behavior: "smooth" });
          updateScrollFade(line);
        }
      };

      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
      return;
    }
    const line = findScrollableLine(event.target);
    if (!line) return;
    const row = line.closest("li");
    const wasDraggable = row ? row.draggable : false;
    if (row && wasDraggable) row.draggable = false;
    if (event.pointerType === "touch") {
      if (row && wasDraggable) {
        const restoreTouch = () => {
          row.draggable = true;
          window.removeEventListener("pointerup", restoreTouch);
          window.removeEventListener("pointercancel", restoreTouch);
        };
        window.addEventListener("pointerup", restoreTouch, { once: true });
        window.addEventListener("pointercancel", restoreTouch, { once: true });
      }
      return;
    }
    window.getSelection?.()?.removeAllRanges?.();
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startScroll = line.scrollLeft;
    let moved = false;
    let captured = false;

    const onMove = (moveEvent) => {
      const dx = moveEvent.clientX - startX;
      if (!moved && Math.abs(dx) <= 4) return;
      if (!moved) {
        moved = true;
        line.classList.add("is-scrolling");
        try {
          line.setPointerCapture(pointerId);
          captured = true;
        } catch {}
      }
      const currentMax = Math.max(0, line.scrollWidth - line.clientWidth);
      line.scrollLeft = Math.max(0, Math.min(currentMax, startScroll - dx));
      updateScrollFade(line);
    };

    const onEnd = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      line.classList.remove("is-scrolling");
      if (captured) {
        try { line.releasePointerCapture(pointerId); } catch {}
      }
      if (row && wasDraggable) row.draggable = true;
      if (moved) suppressClickUntil = performance.now() + 120;
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  });

  list.addEventListener("wheel", (event) => {
    const line = findScrollableLine(event.target);
    if (!line) return;
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (!delta) return;
    const maxScroll = line.scrollWidth - line.clientWidth;
    if ((delta > 0 && line.scrollLeft < maxScroll - 1) || (delta < 0 && line.scrollLeft > 1)) {
      line.scrollLeft += delta;
      updateScrollFade(line);
      event.preventDefault();
    }
  }, { passive: false });
  if (typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(schedule);
    observer.observe(container);
    observer.observe(heading);
  }
  document.querySelector("[data-drive-language]")?.addEventListener("change", schedule);
  document.fonts?.ready?.then(schedule);
  return schedule;
}
