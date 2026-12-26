export async function renderWorkbook(blob) {
  const { renderWorkbook: render } = await import("./workbook-preview.js");
  return render(blob);
}

function wordOutline(content, styles) {
  const levels = new Map();
  for (const style of styles) {
    const namedLevel = style.name?.match(/^(?:heading|标题)\s*([1-9])$/i);
    const level = style.paragraphProps?.outlineLevel ?? (namedLevel ? Number(namedLevel[1]) - 1 : null);
    if (style.cssName && Number.isInteger(level) && level >= 0 && level <= 8) levels.set(style.cssName, level);
  }
  const nav = document.createElement("nav");
  nav.className = "word-outline";
  nav.setAttribute("aria-label", "文档目录");
  const title = document.createElement("h2");
  title.textContent = "目录";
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
  const outline = word ? wordOutline(content, headingStyles) : "";
  const outlineNonce = outline ? crypto.randomUUID() : "";
  const template = document.createElement("template");
  template.content.append(content);

  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:${word ? "" : " https:"}; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'${outline ? "; script-src 'nonce-" + outlineNonce + "'" : ""}">
<style>
  ${wordStyles}
  :root {
    color-scheme: light;
    --doc-bg: #faf9f5;
    --doc-sidebar: #f3f1ea;
    --doc-surface: #ffffff;
    --doc-text: #1f1e1b;
    --doc-muted: #6f6c64;
    --doc-border: #e5e2d9;
    --doc-hover: #ece9e0;
    --doc-accent: #9e4829;
    color: var(--doc-text);
    background: var(--doc-bg);
    font: 15.5px/1.7 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      color-scheme: dark;
      --doc-bg: #191917;
      --doc-sidebar: #201f1d;
      --doc-surface: #22211e;
      --doc-text: #eceae3;
      --doc-muted: #9c988e;
      --doc-border: #33312c;
      --doc-hover: #2c2b26;
      --doc-accent: #e69276;
    }
  }
  ${word ? `
  body { margin: 0; }
  .docx-wrapper { background: var(--doc-bg); min-height: 100vh; }
  .docx-wrapper > section.docx { color-scheme: light; color: #1f1e1b; line-height: normal; box-shadow: none !important; border: 1px solid var(--doc-border); }
  .word-reader { display: grid; grid-template-columns: minmax(190px, 244px) minmax(0, 1fr); align-items: start; }
  .word-reader main { min-width: 0; overflow-x: auto; }
  .word-outline { position: sticky; top: 0; max-height: 100vh; overflow: auto; padding: 18px 12px; background: var(--doc-sidebar); border-right: 1px solid var(--doc-border); }
  .word-outline h2 { margin: 0 8px 10px; font-size: 13.5px; font-weight: 600; color: var(--doc-muted); }
  .word-outline ol { margin: 0; padding: 0; list-style: none; }
  .word-outline li { padding-inline-start: calc(var(--heading-depth, 0) * 10px); }
  .word-outline a { display: block; border-radius: 5px; padding: 4px 8px; color: var(--doc-text); font-size: 13px; text-decoration: none; overflow-wrap: anywhere; }
  .word-outline a:hover, .word-outline a:focus-visible { background: var(--doc-hover); }
  [id^="word-heading-"] { display: block; scroll-margin-top: 16px; }
  @media (max-width: 1000px) {
    .word-reader { grid-template-columns: minmax(0, 1fr); }
    .word-outline { position: static; max-height: 26vh; border-right: 0; border-bottom: 1px solid var(--doc-border); }
  }
  ` : `
  body { max-width: 780px; margin: auto; padding: clamp(20px, 5vw, 56px); overflow-wrap: anywhere; }
  h1, h2, h3, h4 { line-height: 1.3; font-weight: 600; letter-spacing: -0.015em; }
  a { color: var(--doc-accent); text-underline-offset: 3px; }
  pre, blockquote { margin-inline: 0; padding: 12px 16px; background: var(--doc-sidebar); border: 1px solid var(--doc-border); border-radius: 6px; }
  blockquote { border-width: 0 0 0 3px; border-radius: 0; background: transparent; color: var(--doc-muted); padding-block: 4px; }
  pre { overflow: auto; overflow-wrap: normal; font-size: 13.5px; }
  code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 0.9em; }
  :not(pre) > code { padding: 2px 5px; border-radius: 4px; background: var(--doc-sidebar); border: 1px solid var(--doc-border); }
  table { display: block; overflow: auto; border-collapse: collapse; }
  td, th { border: 1px solid var(--doc-border); padding: 7px 12px; }
  th { background: var(--doc-sidebar); font-weight: 600; }
  hr { border: 0; border-top: 1px solid var(--doc-border); margin-block: 24px; }
  img { max-width: 100%; height: auto; border-radius: 6px; }
  `}
  .relative-link { text-decoration: underline dotted; }
  .relative-link-note { padding: 8px 12px; border-left: 2px solid var(--doc-border); color: var(--doc-muted); font-size: 13.5px; }
</style>
<body${outline ? ' class="word-reader"' : ""}>
${outline}
<main>
${hasRelativeLinks ? '<p class="relative-link-note">部分链接指向原项目中的其他文件或目录，请从原项目打开。</p>' : ""}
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
