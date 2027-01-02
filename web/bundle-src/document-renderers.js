const docStrings = {
  zh: {
    htmlLang: "zh-CN",
    outlineAria: "文档目录",
    outlineTitle: "目录",
    relativeLinkNote: "部分链接指向原项目中的其他文件或目录，请从原项目打开。"
  },
  en: {
    htmlLang: "en",
    outlineAria: "Document outline",
    outlineTitle: "Contents",
    relativeLinkNote: "Some relative links point to other files or folders in the original project."
  },
  ko: {
    htmlLang: "ko",
    outlineAria: "문서 목차",
    outlineTitle: "목차",
    relativeLinkNote: "일부 상대 링크는 원본 프로젝트의 다른 파일이나 폴더를 가리킵니다."
  },
  ja: {
    htmlLang: "ja",
    outlineAria: "文書の目次",
    outlineTitle: "目次",
    relativeLinkNote: "一部の相対リンクは元のプロジェクト内の別ファイルやフォルダーを参照しています。"
  }
};

function currentDocStrings() {
  let lang = "zh";
  try {
    const saved = localStorage.getItem("inbox-language");
    if (saved && Object.hasOwn(docStrings, saved)) {
      lang = saved;
    } else if (typeof document !== "undefined") {
      const docLang = (document.documentElement.lang || "").toLowerCase().split("-")[0];
      if (Object.hasOwn(docStrings, docLang)) lang = docLang;
    }
  } catch {}
  return docStrings[lang] ?? docStrings.zh;
}

function safeRandomUuid() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function renderWorkbook(blob) {
  const { renderWorkbook: render } = await import("./workbook-preview.js");
  return render(blob);
}

function wordOutline(content, styles, strings) {
  const levels = new Map();
  for (const style of styles) {
    const namedLevel = style.name?.match(/^(?:heading|标题)\s*([1-9])$/i);
    const level = style.paragraphProps?.outlineLevel ?? (namedLevel ? Number(namedLevel[1]) - 1 : null);
    if (style.cssName && Number.isInteger(level) && level >= 0 && level <= 8) levels.set(style.cssName, level);
  }
  const nav = document.createElement("nav");
  nav.className = "word-outline";
  nav.setAttribute("aria-label", strings.outlineAria);
  const title = document.createElement("h2");
  title.textContent = strings.outlineTitle;
  const list = document.createElement("ol");
  nav.append(title, list);

  for (const paragraph of content.querySelectorAll("section.docx article p")) {
    const level = Array.from(paragraph.classList).map((name) => levels.get(name)).find(Number.isInteger);
    const text = paragraph.textContent.trim().replace(/\s+/g, " ");
    if (level === undefined || !text) continue;
    let id = "word-heading-" + (list.childElementCount + 1);
    while (content.getElementById(id)) id += "-";
    const anchor = document.createElement("span");
    anchor.id = id;
    paragraph.before(anchor);
    const item = document.createElement("li");
    item.style.setProperty("--heading-depth", Math.min(level, 4));
    const link = document.createElement("a");
    link.href = "#" + id;
    link.textContent = text;
    item.append(link);
    list.append(item);
  }
  return list.childElementCount ? nav.outerHTML : "";
}

export async function renderDocument(blob, type) {
  const word = type !== "text/markdown";
  const { default: DOMPurify } = await import("dompurify");
  let html;
  let wordStyles = "";
  let headingStyles = [];
  if (word) {
    const [{ renderAsync }, buffer] = await Promise.all([
      import("docx-preview"),
      blob.arrayBuffer()
    ]);
    const detached = document.implementation.createHTMLDocument();
    const pages = detached.createElement("div");
    const styles = detached.createElement("div");
    const parsed = await renderAsync(buffer, pages, styles, {
      useBase64URL: true,
      renderAltChunks: false,
      ignoreLastRenderedPageBreak: false
    });
    headingStyles = parsed.stylesPart?.styles ?? [];
    html = pages.innerHTML;
    wordStyles = styles.textContent.replaceAll("<", "\\3c ");
  } else {
    const [{ marked }, text] = await Promise.all([
      import("marked"),
      blob.text()
    ]);
    html = await marked.parse(text);
  }
  const content = DOMPurify.sanitize(html, {
    USE_PROFILES: word ? { html: true, svg: true } : { html: true },
    FORBID_TAGS: ["style", "form", "input", "button"],
    FORBID_ATTR: word ? ["target"] : ["style", "target"],
    RETURN_DOM_FRAGMENT: true
  });
  let hasRelativeLinks = false;
  for (const link of content.querySelectorAll("a[href]")) {
    const href = link.getAttribute("href").trim();
    if (/^https?:\/\//i.test(href)) {
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    } else if (href && !href.startsWith("#") && !/^[a-z][a-z\d+.-]*:/i.test(href)) {
      link.removeAttribute("href");
      link.title = href;
      link.classList.add("relative-link");
      hasRelativeLinks = true;
    }
  }
  const strings = currentDocStrings();
  const outline = word ? wordOutline(content, headingStyles, strings) : "";
  const outlineNonce = outline ? safeRandomUuid() : "";
  const template = document.createElement("template");
  template.content.append(content);

  return `<!doctype html>
<html lang="${strings.htmlLang}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:${word ? "" : " https:"}; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'${outline ? "; script-src 'nonce-" + outlineNonce + "'" : ""}">
<style>
  ${wordStyles}
  :root { color-scheme: light dark; color: CanvasText; background: Canvas; font: 16px/1.65 system-ui, sans-serif; }
  ${word ? `
  body { margin: 0; }
  .docx-wrapper { background: Canvas; min-height: 100vh; }
  .docx-wrapper > section.docx { color-scheme: light; color: #161616; line-height: normal; }
  .word-reader { display: grid; grid-template-columns: minmax(180px, 250px) minmax(0, 1fr); align-items: start; }
  .word-reader main { min-width: 0; overflow-x: auto; }
  .word-outline { position: sticky; top: 0; max-height: 100vh; overflow: auto; padding: 18px 12px; border-right: 1px solid color-mix(in srgb, CanvasText 18%, Canvas); }
  .word-outline h2 { margin: 0 8px 10px; font-size: 15px; }
  .word-outline ol { margin: 0; padding: 0; list-style: none; }
  .word-outline li { padding-inline-start: calc(var(--heading-depth, 0) * 10px); }
  .word-outline a { display: block; border-radius: 6px; padding: 4px 8px; color: CanvasText; font-size: 13px; text-decoration: none; overflow-wrap: anywhere; }
  .word-outline a:hover, .word-outline a:focus-visible { background: color-mix(in srgb, CanvasText 10%, Canvas); }
  [id^="word-heading-"] { display: block; scroll-margin-top: 16px; }
  @media (max-width: 1000px) {
    .word-reader { grid-template-columns: minmax(0, 1fr); }
    .word-outline { position: static; max-height: 26vh; border-right: 0; border-bottom: 1px solid color-mix(in srgb, CanvasText 18%, Canvas); }
  }
  ` : `
  body { max-width: 850px; margin: auto; padding: clamp(16px, 5vw, 56px); overflow-wrap: anywhere; }
  h1, h2, h3, h4 { line-height: 1.25; }
  pre, blockquote { margin-inline: 0; padding: 12px 16px; background: color-mix(in srgb, CanvasText 8%, Canvas); border-radius: 6px; }
  pre { overflow: auto; overflow-wrap: normal; }
  code { font-family: ui-monospace, monospace; }
  table { display: block; overflow: auto; border-collapse: collapse; }
  td, th { border: 1px solid GrayText; padding: 6px 10px; }
  img { max-width: 100%; height: auto; }
  `}
  .relative-link { text-decoration: underline dotted; }
  .relative-link-note { padding: 8px 12px; border-left: 3px solid GrayText; font-size: 14px; }
</style>
<body${outline ? ' class="word-reader"' : ""}>
${outline}
<main>
${hasRelativeLinks ? `<p class="relative-link-note">${strings.relativeLinkNote}</p>` : ""}
${template.innerHTML}
</main>
${outline ? `<script nonce="${outlineNonce}">
  document.querySelector(".word-outline").addEventListener("click", (event) => {
    const link = event.target.closest("a[href]");
    if (!link) return;
    event.preventDefault();
    document.getElementById(link.getAttribute("href").slice(1))?.scrollIntoView({ block: "start" });
  });
</script>` : ""}
</body>
</html>`;
}
