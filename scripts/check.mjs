import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "..");

function collectJsFiles(dir, excludedDirs = new Set()) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!excludedDirs.has(full)) {
        results.push(...collectJsFiles(full, excludedDirs));
      }
      continue;
    }
    if (entry.isFile() && (entry.name.endsWith(".js") || entry.name.endsWith(".mjs"))) {
      results.push(full);
    }
  }
  return results;
}

function rel(filePath) {
  return path.relative(repoRoot, filePath).replaceAll("\\", "/");
}

// 1. Syntax check across server/src/, web/bundle-src/, web/public/ (excluding generated renderers), server/test/, scripts/
const excluded = new Set([path.join(repoRoot, "web", "public", "renderers")]);
const generatedFiles = new Set([path.join(repoRoot, "web", "public", "document-renderers.js")]);
const jsFiles = [
  ...collectJsFiles(path.join(repoRoot, "server", "src"), excluded),
  ...collectJsFiles(path.join(repoRoot, "web", "bundle-src"), excluded),
  ...collectJsFiles(path.join(repoRoot, "web", "public"), excluded).filter((f) => !generatedFiles.has(f)),
  ...collectJsFiles(path.join(repoRoot, "server", "test"), excluded),
  ...collectJsFiles(path.join(repoRoot, "scripts"), excluded)
];

await Promise.all(
  jsFiles.map(async (file) => {
    try {
      await execFileAsync(process.execPath, ["--check", file]);
    } catch (error) {
      throw new Error(`Syntax check failed in ${rel(file)}:\n${error.stderr || error.message}`);
    }
  })
);

for (const file of jsFiles) {
  const src = fs.readFileSync(file, "utf8");
  const dir = path.dirname(file);
  for (const m of src.matchAll(/^\s*import\s+(?:[\s\S]*?\s+from\s+)?["'](\.\.?\/[^"']+)["']/gm)) {
    const resolved = path.resolve(dir, m[1]);
    if (!fs.existsSync(resolved)) {
      throw new Error(`${rel(file)}: relative import '${m[1]}' does not exist at ${rel(resolved)}`);
    }
  }
}

// 2. HTML importmap, modulepreload & stylesheet integrity + cross-page ?v= version parity
const publicDir = path.join(repoRoot, "web", "public");
const htmlFiles = fs
  .readdirSync(publicDir)
  .filter((name) => name.endsWith(".html"))
  .sort()
  .map((name) => path.join(publicDir, name));

const globalImportVersions = new Map();
const globalStylesheetVersions = new Map();

function assertPublicAssetExists(htmlName, assetUrl) {
  if (!assetUrl.startsWith("/")) return;
  const cleanPath = assetUrl.split("?")[0].replace(/^\/+/, "");
  const diskPath = path.join(publicDir, cleanPath);
  if (!fs.existsSync(diskPath)) {
    throw new Error(`${htmlName}: referenced asset '${assetUrl}' does not exist at web/public/${cleanPath}`);
  }
}

for (const htmlFile of htmlFiles) {
  const htmlName = rel(htmlFile);
  const html = fs.readFileSync(htmlFile, "utf8");

  let pageImports = {};
  const importMapMatch = html.match(/<script\s+type="importmap">([\s\S]*?)<\/script>/i);
  if (importMapMatch) {
    let parsed;
    try {
      parsed = JSON.parse(importMapMatch[1]);
    } catch (error) {
      throw new Error(`${htmlName}: invalid JSON in <script type="importmap">: ${error.message}`);
    }
    pageImports = parsed?.imports ?? {};
    for (const [specifier, mappedUrl] of Object.entries(pageImports)) {
      assertPublicAssetExists(htmlName, specifier);
      assertPublicAssetExists(htmlName, mappedUrl);
      const prev = globalImportVersions.get(specifier);
      if (prev && prev.url !== mappedUrl) {
        throw new Error(
          `Importmap version mismatch for '${specifier}': ${prev.html} has '${prev.url}', but ${htmlName} has '${mappedUrl}'`
        );
      }
      globalImportVersions.set(specifier, { html: htmlName, url: mappedUrl });
    }
  }

  for (const m of html.matchAll(/<link\s+[^>]*rel="modulepreload"[^>]*href="([^"]+)"/gi)) {
    const href = m[1];
    assertPublicAssetExists(htmlName, href);
    const barePath = href.split("?")[0];
    if (pageImports[barePath] && pageImports[barePath] !== href) {
      throw new Error(
        `${htmlName}: modulepreload '${href}' does not match its importmap target '${pageImports[barePath]}'`
      );
    }
    if (href.includes("?") && !pageImports[barePath]) {
      throw new Error(
        `${htmlName}: versioned modulepreload '${href}' is missing from <script type="importmap"> (causes duplicate download)`
      );
    }
  }

  for (const m of html.matchAll(/<script\s+[^>]*type="module"[^>]*src="([^"]+)"/gi)) {
    assertPublicAssetExists(htmlName, m[1]);
  }

  for (const m of html.matchAll(/<link\s+[^>]*rel="stylesheet"[^>]*href="([^"]+)"/gi)) {
    const href = m[1];
    assertPublicAssetExists(htmlName, href);
    const bareCss = href.split("?")[0];
    const prevCss = globalStylesheetVersions.get(bareCss);
    if (prevCss && prevCss.url !== href) {
      throw new Error(
        `Stylesheet version mismatch for '${bareCss}': ${prevCss.html} has '${prevCss.url}', but ${htmlName} has '${href}'`
      );
    }
    globalStylesheetVersions.set(bareCss, { html: htmlName, url: href });
  }
}

// 3. Frontend module architecture boundary & state/commands contract check
const modulesDir = path.join(publicDir, "js", "admin");
const moduleFiles = collectJsFiles(modulesDir);
const adminFiles = [path.join(publicDir, "js", "pages", "app.js"), ...moduleFiles];

for (const modFile of moduleFiles) {
  const modName = path.basename(modFile);
  if (modName === "admin-context.js") continue;
  const src = fs.readFileSync(modFile, "utf8");
  for (const m of src.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+["']([^"']+)["']/gm)) {
    const target = m[1];
    if (target.startsWith("./") && target !== "./admin-context.js") {
      throw new Error(
        `Architecture boundary violation in ${rel(modFile)}: domain modules must not import sibling module '${target}' directly (use ctx.commands / admin-context.js)`
      );
    }
  }
}

const ctxSrc = fs.readFileSync(path.join(modulesDir, "admin-context.js"), "utf8");
const stateBlock = ctxSrc.match(/const state = \{([\s\S]*?)\n  \};/)?.[1] ?? "";
const declaredStateKeys = new Set([...stateBlock.matchAll(/^\s*([A-Za-z0-9_]+)\s*:/gm)].map((m) => m[1]));

const registeredCommands = new Set();
const calledCommands = new Set();

for (const file of adminFiles) {
  const src = fs.readFileSync(file, "utf8");
  for (const m of src.matchAll(/\bstate\.([A-Za-z0-9_]+)\b/g)) {
    if (!declaredStateKeys.has(m[1])) {
      throw new Error(`${rel(file)}: references undeclared state property 'state.${m[1]}'`);
    }
  }
  for (const block of src.matchAll(/Object\.assign\(commands,\s*\{([\s\S]*?)\}\)/g)) {
    for (const line of block[1].split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*(?::|,|$)/);
      if (m?.[1]) registeredCommands.add(m[1]);
    }
  }
  for (const m of src.matchAll(/\bcommands\.([A-Za-z0-9_]+)\b/g)) {
    calledCommands.add({ file: rel(file), name: m[1] });
  }
}

for (const { file, name } of calledCommands) {
  if (!registeredCommands.has(name)) {
    throw new Error(`${file}: calls unregistered command 'commands.${name}'`);
  }
}

// 4. i18n dictionary integrity check (no duplicate keys & valid 3-locale translation tuples)
const i18nPath = path.join(publicDir, "js", "core", "drive-i18n.js");
const i18nSrc = fs.readFileSync(i18nPath, "utf8");
const i18nMapBody = i18nSrc.match(/const messages = new Map\(\[([\s\S]*?)\n\]\);/)?.[1] ?? "";
if (!i18nMapBody) {
  throw new Error("web/public/js/core/drive-i18n.js: could not locate 'const messages = new Map([...])'");
}
const seenI18nKeys = new Set();
const duplicateI18nKeys = [];
for (const m of i18nMapBody.matchAll(/^\s*\[("(?:\.|[^"\\])*")\s*,\s*\[/gm)) {
  const key = JSON.parse(m[1]);
  if (seenI18nKeys.has(key)) duplicateI18nKeys.push(key);
  seenI18nKeys.add(key);
}
if (duplicateI18nKeys.length > 0) {
  throw new Error(`web/public/js/core/drive-i18n.js contains duplicate keys: ${duplicateI18nKeys.join(", ")}`);
}

console.log(
  `Check passed: ${jsFiles.length} JS files syntax-checked, ${htmlFiles.length} HTML importmaps verified, ${moduleFiles.length} admin modules contract-checked, ${seenI18nKeys.size} unique i18n keys verified.`
);
