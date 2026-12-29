import { language, localizeValue, translate } from "./drive-i18n.js";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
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
  if (bytes >= GiB) return (bytes / GiB).toFixed(2) + " GiB";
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

export function renderHighlightedText(target, text, query = "") {
  const value = String(text ?? "");
  const q = String(query ?? "").trim();
  if (target.dataset.renderedText === value && target.dataset.renderedQuery === q) return;
  target.dataset.renderedText = value;
  target.dataset.renderedQuery = q;
  if (!q) {
    target.textContent = value;
    return;
  }
  const lower = value.toLowerCase();
  const lowerQ = q.toLowerCase();
  const frag = document.createDocumentFragment();
  let pos = 0;
  let found = false;
  while (pos < value.length) {
    const idx = lower.indexOf(lowerQ, pos);
    if (idx === -1) break;
    found = true;
    if (idx > pos) frag.append(value.slice(pos, idx));
    const mark = document.createElement("mark");
    mark.className = "search-hit";
    mark.textContent = value.slice(idx, idx + q.length);
    frag.append(mark);
    pos = idx + q.length;
  }
  if (!found) {
    target.textContent = value;
    return;
  }
  if (pos < value.length) frag.append(value.slice(pos));
  target.replaceChildren(frag);
}

export function populateDisplayName(target, name, isFolder = false, highlight = "") {
  const value = String(name ?? "");
  const hl = String(highlight ?? "").trim();
  const wrap = document.createElement("span");
  wrap.className = "entry-title-text";
  wrap.dataset.fullName = value;
  wrap.dataset.isFolder = isFolder ? "1" : "0";
  wrap.dataset.highlight = hl;
  const { start, end } = splitDisplayName(value, isFolder);
  const startNode = document.createElement("span");
  startNode.className = "entry-name-start";
  startNode.dataset.rawStart = start;
  wrap.append(startNode);
  let endNode = null;
  if (end) {
    endNode = document.createElement("span");
    endNode.className = "entry-name-end";
    endNode.dataset.rawEnd = end;
    endNode.textContent = end;
    wrap.append(endNode);
  }
  if (hl && value.toLowerCase().includes(hl.toLowerCase())) {
    renderHighlightedText(startNode, value, hl);
    if (endNode) endNode.hidden = true;
  } else {
    startNode.textContent = start;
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

function fitPrefix(ctx, text, budget) {
  if (budget <= 0) return "";
  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(chars.slice(0, mid).join("")).width <= budget) lo = mid;
    else hi = mid - 1;
  }
  return chars.slice(0, lo).join("").trimEnd();
}

function fitSuffix(ctx, text, budget) {
  if (budget <= 0) return "";
  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(chars.slice(chars.length - mid).join("")).width <= budget) lo = mid;
    else hi = mid - 1;
  }
  return chars.slice(chars.length - lo).join("").trimStart();
}

export function fitMiddleElidedPath(ctx, fullPath, maxWidth) {
  const value = String(fullPath ?? "");
  if (!value || maxWidth <= 24 || ctx.measureText(value).width <= maxWidth) return value;
  const segments = value.replace(/^\/+/, "").split("/").filter(Boolean);
  if (segments.length >= 3) {
    const outer = "/" + segments[0] + "/…/" + segments[segments.length - 1];
    if (ctx.measureText(outer).width <= maxWidth) {
      let left = 1;
      let right = 1;
      let best = outer;
      let preferRight = true;
      while (left + right < segments.length - 1) {
        const nextL = preferRight ? left : left + 1;
        const nextR = preferRight ? right + 1 : right;
        const candidate = "/" + segments.slice(0, nextL).join("/") + "/…/" + segments.slice(segments.length - nextR).join("/");
        if (ctx.measureText(candidate).width <= maxWidth) {
          left = nextL;
          right = nextR;
          best = candidate;
          preferRight = !preferRight;
          continue;
        }
        const altL = preferRight ? left + 1 : left;
        const altR = preferRight ? right : right + 1;
        const alt = "/" + segments.slice(0, altL).join("/") + "/…/" + segments.slice(segments.length - altR).join("/");
        if (ctx.measureText(alt).width <= maxWidth) {
          left = altL;
          right = altR;
          best = alt;
          continue;
        }
        break;
      }
      return best;
    }
  }
  if (segments.length >= 2) {
    const first = "/" + segments[0];
    const last = segments[segments.length - 1];
    const lastTail = "…/" + last;
    if (ctx.measureText(lastTail).width <= maxWidth * 0.62) {
      const prefix = fitPrefix(ctx, first, maxWidth - ctx.measureText(lastTail).width);
      return (prefix || "/") + lastTail;
    }
    const firstHead = first + "/…";
    if (ctx.measureText(firstHead).width <= maxWidth * 0.48) {
      const suffix = fitSuffix(ctx, last, maxWidth - ctx.measureText(firstHead).width);
      return firstHead + suffix;
    }
    const sep = "…/…";
    const avail = maxWidth - ctx.measureText(sep).width;
    if (avail > 16) {
      const leftBudget = Math.floor(avail * 0.46);
      const rightBudget = avail - leftBudget;
      return (fitPrefix(ctx, first, leftBudget) || "/") + sep + fitSuffix(ctx, last, rightBudget);
    }
  }
  const sep = "…";
  const avail = maxWidth - ctx.measureText(sep).width;
  if (avail <= 8) return sep;
  const leftBudget = Math.floor(avail * 0.46);
  const rightBudget = avail - leftBudget;
  return fitPrefix(ctx, value, leftBudget) + sep + fitSuffix(ctx, value, rightBudget);
}

function hasSafeMatchInText(displayText, fullText, query) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return true;
  if (displayText === fullText) return true;
  const fullLower = String(fullText ?? "").toLowerCase();
  const dispLower = String(displayText ?? "").toLowerCase();
  const fullIdx = fullLower.indexOf(q);
  if (fullIdx === -1) return true;
  const dispIdx = dispLower.indexOf(q);
  if (dispIdx === -1) return false;
  if (fullIdx > 0) {
    const leftWindow = displayText.slice(Math.max(0, dispIdx - 2), dispIdx);
    if (!leftWindow || leftWindow.includes("…")) return false;
  }
  if (fullIdx + q.length < fullText.length) {
    const rightStart = dispIdx + q.length;
    const rightWindow = displayText.slice(rightStart, rightStart + 2);
    if (!rightWindow || rightWindow.includes("…")) return false;
  }
  return true;
}

export function fitMatchPreservingText(ctx, text, query, maxWidth) {
  const value = String(text ?? "");
  const q = String(query ?? "").trim();
  if (!value || !q || maxWidth <= 24 || ctx.measureText(value).width <= maxWidth) return value;
  const lower = value.toLowerCase();
  const idx = lower.indexOf(q.toLowerCase());
  if (idx === -1) return value;
  const matchText = value.slice(idx, idx + q.length);
  const before = value.slice(0, idx);
  const after = value.slice(idx + q.length);
  const ell = "…";
  const ellW = ctx.measureText(ell).width;
  const matchW = ctx.measureText(matchText).width;
  if (matchW >= maxWidth) {
    return fitPrefix(ctx, matchText, Math.max(0, maxWidth - ellW)) + ell;
  }

  // Build left & right safety buffer around the matched keyword (up to ~44px / 3-6 chars per side)
  const rawRem = maxWidth - matchW;
  const maxCtxPerSide = Math.min(44, Math.max(16, Math.floor(rawRem * 0.22)));
  let leftCtx = before ? fitSuffix(ctx, before, maxCtxPerSide) : "";
  let rightCtx = after ? fitPrefix(ctx, after, maxCtxPerSide) : "";
  let core = leftCtx + matchText + rightCtx;
  if (ctx.measureText(core).width > maxWidth) {
    const sideBudget = Math.max(0, Math.floor((maxWidth - matchW - 2 * ellW) / 2));
    leftCtx = before && sideBudget > 0 ? fitSuffix(ctx, before, sideBudget) : "";
    rightCtx = after && sideBudget > 0 ? fitPrefix(ctx, after, sideBudget) : "";
    core = leftCtx + matchText + rightCtx;
    if (ctx.measureText(core).width > maxWidth) {
      leftCtx = "";
      rightCtx = "";
      core = matchText;
    }
  }

  const beforeRest = leftCtx ? before.slice(0, before.length - leftCtx.length) : before;
  const afterRest = rightCtx ? after.slice(rightCtx.length) : after;
  const coreW = ctx.measureText(core).width;
  const rem = maxWidth - coreW;
  const beforeRestW = beforeRest ? ctx.measureText(beforeRest).width : 0;
  const afterRestW = afterRest ? ctx.measureText(afterRest).width : 0;
  const minStartW = beforeRest ? Math.min(beforeRestW, 38) : 0;
  const minEndW = afterRest ? Math.min(afterRestW, 30) : 0;

  if (!beforeRest && !afterRest) return value;

  if (!beforeRest) {
    if (rem >= afterRestW) return value;
    if (rem >= minEndW + ellW) return core + ell + fitSuffix(ctx, afterRest, rem - ellW);
    return rem >= ellW ? core + ell : core;
  }
  if (!afterRest) {
    if (rem >= beforeRestW) return value;
    if (rem >= minStartW + ellW) return fitPrefix(ctx, beforeRest, rem - ellW) + ell + core;
    return rem >= ellW ? ell + core : core;
  }

  // Priority: Match + Safety Buffer (P1) > Start (P2) > End (P3)
  if (beforeRestW <= rem) {
    const tailRem = rem - beforeRestW;
    if (tailRem >= afterRestW) return value;
    if (tailRem >= minEndW + ellW) {
      return beforeRest + core + ell + fitSuffix(ctx, afterRest, tailRem - ellW);
    }
    return tailRem >= ellW ? beforeRest + core + ell : beforeRest + core;
  }

  if (rem >= minStartW + ellW + afterRestW) {
    return fitPrefix(ctx, beforeRest, rem - ellW - afterRestW) + ell + core + afterRest;
  }
  if (rem >= minStartW + minEndW + 2 * ellW) {
    const avail = rem - 2 * ellW;
    let startBudget = Math.min(beforeRestW, Math.max(minStartW, Math.floor(avail * 0.58)));
    let endBudget = Math.min(afterRestW, avail - startBudget);
    if (endBudget < minEndW) {
      endBudget = minEndW;
      startBudget = Math.max(minStartW, avail - endBudget);
    }
    return fitPrefix(ctx, beforeRest, startBudget) + ell + core + ell + fitSuffix(ctx, afterRest, endBudget);
  }
  if (rem >= minStartW + ellW) {
    const canTrailEll = rem - 2 * ellW >= minStartW;
    const startPart = fitPrefix(ctx, beforeRest, rem - (canTrailEll ? 2 * ellW : ellW));
    return startPart + ell + core + (canTrailEll ? ell : "");
  }
  if (rem >= 2 * ellW) return ell + core + ell;
  return rem >= ellW ? ell + core : core;
}

export function bindMiddleElidedPaths(list, selector) {
  if (!list) return () => {};
  let scheduled = 0;

  function measure() {
    scheduled = 0;
    if (!list.isConnected || list.offsetWidth === 0) return;
    const nodes = list.querySelectorAll(selector);
    if (!nodes.length) return;
    const ctx = getMeasureContext(nodes[0]);
    if (!ctx) return;
    for (const node of nodes) {
      const fullPath = node.dataset.fullPath;
      if (!fullPath) continue;
      const box = node.parentElement;
      const maxWidth = box ? Math.floor(box.clientWidth) - 2 : 0;
      if (maxWidth <= 24) continue;
      const hl = (node.dataset.highlight ?? "").trim();
      const budget = hl ? Math.max(24, maxWidth - 6) : maxWidth;
      let nextText = fitMiddleElidedPath(ctx, fullPath, budget);
      if (hl && fullPath.toLowerCase().includes(hl.toLowerCase()) && !hasSafeMatchInText(nextText, fullPath, hl)) {
        nextText = fitMatchPreservingText(ctx, fullPath, hl, budget);
      }
      renderHighlightedText(node, nextText, hl);
    }
  }

  function schedule() {
    if (scheduled) return;
    scheduled = requestAnimationFrame(measure);
  }

  if (typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(schedule);
    observer.observe(list);
  }
  document.fonts?.ready?.then(schedule);
  return schedule;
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
    const fullName = wrap.dataset.fullName ?? "";
    const rawEnd = endNode?.dataset?.rawEnd ?? endNode?.textContent ?? "";
    const hl = (wrap.dataset.highlight ?? "").trim();
    let maxNameWidth = listMaxWidth;
    if (isAdminGrid) {
      const slot = wrap.closest(".entry-title-wrap");
      const slotWidth = slot ? Math.floor(slot.getBoundingClientRect().width) : 0;
      maxNameWidth = slotWidth > 20 ? slotWidth : 150;
    }
    const hasMatch = Boolean(hl && fullName.toLowerCase().includes(hl.toLowerCase()));
    const budget = hasMatch ? Math.max(24, maxNameWidth - 6) : maxNameWidth;
    const defaultStart = fitMiddleTruncatedText(ctx, fullName, rawStart, rawEnd, budget);
    if (hasMatch) {
      let displayText = defaultStart + rawEnd;
      if (!hasSafeMatchInText(displayText, fullName, hl)) {
        displayText = fitMatchPreservingText(ctx, fullName, hl, budget);
      }
      if (endNode) endNode.hidden = true;
      renderHighlightedText(startNode, displayText, hl);
    } else {
      if (endNode) {
        endNode.hidden = false;
        if (endNode.textContent !== rawEnd) endNode.textContent = rawEnd;
      }
      renderHighlightedText(startNode, defaultStart, "");
    }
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
    if (scheduled) return;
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
    const isCoverOnlyMutation = (record) => {
      const el = record.target?.nodeType === 1 ? record.target : record.target?.parentElement;
      return Boolean(el?.closest?.("[data-cover-type], .media-cover"));
    };
    const listObserver = new MutationObserver((records) => {
      if (records.some((record) => !isCoverOnlyMutation(record))) {
        schedule();
      }
    });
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
