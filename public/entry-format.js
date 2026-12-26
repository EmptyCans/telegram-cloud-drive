import { language, localizeValue, translate } from "./drive-i18n.js";

const MiB = 1024 * 1024;
const dateFormats = new Map();
export function formatEntryDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  if (!dateFormats.has(language)) {
    dateFormats.set(language, new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" }));
  }
  return dateFormats.get(language).format(date);
}

export function formatEntrySize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 KiB";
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
  const isAdminGrid = !isList && list.classList.contains("entries-grid");
  if (!isList && !isAdminGrid) {
    for (const wrap of wraps) {
      const startNode = wrap.firstElementChild;
      if (startNode?.dataset.rawStart !== undefined && startNode.textContent !== startNode.dataset.rawStart) {
        startNode.textContent = startNode.dataset.rawStart;
      }
    }
    return;
  }
let listMaxWidth = 480;
  if (isList) {
    const headName = heading.firstElementChild;
    if (headName && getComputedStyle(heading).display === "grid") {
      const col2 = headName.getBoundingClientRect().width - 60;
      if (col2 > 40) listMaxWidth = Math.floor(col2);
    } else {
      const firstParent = wraps[0].closest(".entry-title-wrap, .inbox-tile > .inbox-info");
      if (firstParent?.clientWidth > 40) listMaxWidth = firstParent.clientWidth;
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

function measureStableActionsFloor(container, labels) {
  let floor = 116;
  if (!labels?.length || typeof document === "undefined") return floor;
  const ctx = getMeasureContext(container);
  if (!ctx) return floor;
  const style = getComputedStyle(container);
  ctx.font = `500 12.5px ${style.fontFamily || "sans-serif"}`;
  let maxLabel = 0;
  for (const key of labels) {
    maxLabel = Math.max(maxLabel, Math.ceil(ctx.measureText(translate(key)).width));
  }
  return Math.max(floor, maxLabel + 65);
}

export function bindListActionsSync(container, heading, list, isListMode, rowActionsSelector, actionLabels = ["复制链接", "下载"]) {
  if (!container || !heading || !list) return () => {};
  let scheduled = 0;

  function measure() {
    scheduled = 0;
    if (!container.isConnected || container.offsetWidth === 0) return;
    const isList = isListMode();
    if (isList) {
      let maxWidth = measureStableActionsFloor(container, actionLabels);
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
  let activePointerId = null;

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
    if (event.button !== 0 || activePointerId !== null) return;
    const pointerId = event.pointerId;
    const arrow = event.target?.closest?.(".scroll-line-arrow");
    if (arrow && list.contains(arrow)) {
      const line = arrow.closest(".scroll-line-box")?.querySelector(":scope > .scroll-fade-line");
      if (!line || line.clientWidth === 0 || line.scrollWidth <= line.clientWidth + 1) return;
      event.stopPropagation();
      activePointerId = pointerId;
      const row = arrow.closest("li");
      const wasDraggable = row ? row.draggable : false;
      if (row && wasDraggable) row.draggable = false;
      window.getSelection?.()?.removeAllRanges?.();
      const dir = Number(arrow.dataset.dir) || 1;
      const step = Math.max(72, Math.round(line.clientWidth * 0.65));
      let holding = false;
      let rafId = 0;
      let lastTs = 0;
      let captured = false;
      try {
        arrow.setPointerCapture(pointerId);
        captured = true;
      } catch {}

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

      let cleaned = false;
      const onEnd = (endEvent) => {
        if (cleaned) return;
        if (endEvent && endEvent.pointerId !== undefined && endEvent.pointerId !== pointerId) return;
        cleaned = true;
        activePointerId = null;
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        window.removeEventListener("blur", onEnd);
        arrow.removeEventListener("lostpointercapture", onEnd);
        const wasHolding = holding;
        holding = false;
        stopHold();
        if (captured) {
          try { arrow.releasePointerCapture(pointerId); } catch {}
        }
        if (row && wasDraggable) row.draggable = true;
        suppressClickUntil = performance.now() + 120;
        if (!wasHolding && endEvent?.type === "pointerup") {
          const maxScroll = Math.max(0, line.scrollWidth - line.clientWidth);
          line.scrollTo({ left: Math.max(0, Math.min(maxScroll, line.scrollLeft + dir * step)), behavior: "smooth" });
          updateScrollFade(line);
        }
      };

      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
      window.addEventListener("blur", onEnd);
      arrow.addEventListener("lostpointercapture", onEnd);
      return;
    }
    const line = findScrollableLine(event.target);
    if (!line) return;
    activePointerId = pointerId;
    const row = line.closest("li");
    const wasDraggable = row ? row.draggable : false;
    if (row && wasDraggable) row.draggable = false;
    if (event.pointerType === "touch") {
      let touchCleaned = false;
      const restoreTouch = (touchEnd) => {
        if (touchCleaned) return;
        if (touchEnd && touchEnd.pointerId !== undefined && touchEnd.pointerId !== pointerId) return;
        touchCleaned = true;
        activePointerId = null;
        if (row && wasDraggable) row.draggable = true;
        window.removeEventListener("pointerup", restoreTouch);
        window.removeEventListener("pointercancel", restoreTouch);
        window.removeEventListener("blur", restoreTouch);
      };
      window.addEventListener("pointerup", restoreTouch);
      window.addEventListener("pointercancel", restoreTouch);
      window.addEventListener("blur", restoreTouch);
      return;
    }
    window.getSelection?.()?.removeAllRanges?.();
    const startX = event.clientX;
    const startScroll = line.scrollLeft;
    let moved = false;
    let captured = false;

    const onMove = (moveEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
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

    let cleaned = false;
    const onEnd = (endEvent) => {
      if (cleaned) return;
      if (endEvent && endEvent.pointerId !== undefined && endEvent.pointerId !== pointerId) return;
      cleaned = true;
      activePointerId = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      window.removeEventListener("blur", onEnd);
      line.removeEventListener("lostpointercapture", onEnd);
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
    window.addEventListener("blur", onEnd);
    line.addEventListener("lostpointercapture", onEnd);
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
  list.addEventListener("mousedown", (event) => {
    const inScrollBox = event.target?.closest?.(".scroll-line-box, .scroll-fade-line, .scroll-line-arrow");
    if (!inScrollBox) return;
    const row = inScrollBox.closest("li[draggable]");
    if (!row || !row.draggable) return;
    row.draggable = false;
    const restore = () => {
      window.removeEventListener("mouseup", restore, true);
      window.removeEventListener("pointerup", restore, true);
      window.removeEventListener("pointercancel", restore, true);
      window.removeEventListener("blur", restore);
      if (!row.querySelector(".rename-wrap")) row.draggable = true;
    };
    window.addEventListener("mouseup", restore, { capture: true, once: true });
    window.addEventListener("pointerup", restore, { capture: true, once: true });
    window.addEventListener("pointercancel", restore, { capture: true, once: true });
    window.addEventListener("blur", restore, { once: true });
  }, { capture: true });
  if (typeof MutationObserver !== "undefined") {
    const listObserver = new MutationObserver(schedule);
    listObserver.observe(list, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class"]
    });
  }
  if (typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(schedule);
    observer.observe(container);
    observer.observe(heading);
  }
  document.querySelector("[data-drive-language]")?.addEventListener("change", schedule);
  document.fonts?.ready?.then(schedule);
  return schedule;
}
