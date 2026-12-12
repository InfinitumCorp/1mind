// Verifier: deterministic checks run against the conjured workspace.
// Failures are fed back to the model so it can repair its own output.
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

function nodeCheck(file, root) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--check", file], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } });
    let stderr = "";
    // Decode as a stream: a non-ASCII path in the message can be split across two chunks.
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => {
      // Keep only the useful part: "file:line", the source excerpt and the error line,
      // with workspace-relative paths and no ANSI colour codes or internal stack frames.
      const detail = stderr
        .replace(/\x1b\[[0-9;]*m/g, "")
        .split(/\r?\n/)
        .filter((l) => !/^\s+at /.test(l) && l.trim() !== "")
        .map((l) => l.split(root + path.sep).join("").split(root).join(""))
        .slice(0, 4)
        .join("\n");
      resolve({ ok: code === 0, detail });
    });
  });
}

function checkHtml(src) {
  const problems = [];
  if (!/<html[\s>]/i.test(src)) problems.push("missing <html> element");
  if (!/<\/html>\s*$/i.test(src.trim())) problems.push("document does not end with </html>");
  if (!/<title>[^<]+<\/title>/i.test(src)) problems.push("missing or empty <title>");
  if (!/<meta[^>]+viewport/i.test(src)) problems.push("missing viewport meta tag");
  // A script element ends at its first </script>; a "<script" inside it ('<script src=x><\/script>'
  // in a document.write) or inside an HTML comment is text, not another tag.
  const markup = stripComments(src);
  const element = /<script\b[^>]*>[\s\S]*?<\/script\s*>/gi;
  const elements = (markup.match(element) || []).length;
  const rest = markup.replace(element, "");
  const opens = (rest.match(/<script\b/gi) || []).length;
  const closes = (rest.match(/<\/script\s*>/gi) || []).length;
  if (opens || closes) problems.push(`unbalanced <script> tags (${elements + opens} open, ${elements + closes} close)`);
  return problems;
}

const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|$)/i; // http:, data:, mailto:, //cdn, #anchor, empty

/** The document without HTML comments. A "<!--" inside a script is script text, not a comment. */
const stripComments = (src) => src.replace(/(<script\b[^>]*>[\s\S]*?<\/script>)|<!--[\s\S]*?-->/gi, (_, script) => script ?? "");

/** Local references in an HTML file: src/href attributes of real markup. */
function htmlRefs(html) {
  // Script bodies build markup from strings ('<a href="/item/' + id); those are not file links.
  const src = stripComments(html).replace(/(<script\b[^>]*>)[\s\S]*?(<\/script>)/gi, "$1$2");
  const refs = [];
  const attr = /<(?:script|link|img|a|source|iframe|audio|video|track|embed|use|image)\b[^>]*?\s(?:src|href|xlink:href)\s*=\s*(["'])(.*?)\1/gi;
  let m;
  while ((m = attr.exec(src))) refs.push(m[2]);
  return refs;
}

/**
 * JS source with its comments blanked out. Strings, template literals and regex literals are
 * kept, so a "//" in a URL string or a "/*" in a regex does not start a comment.
 */
function stripJsComments(src) {
  let out = "";
  let i = 0;
  let prev = ""; // last significant character outside comments, to tell a regex from a division
  const regexAfter = /[(,=:[!&|?{};+\-*%<>~^]/;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      out += " ";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`" || (ch === "/" && (prev === "" || regexAfter.test(prev) || /\b(?:return|typeof|case|do|else|in|of|void|yield|await)$/.test(out.trimEnd())))) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length) {
        const c = src[j];
        if (c === "\\") j += 2;
        else if (ch === "/" && c === "[") (inClass = true), j++;
        else if (ch === "/" && c === "]") (inClass = false), j++;
        else if (c === ch && !inClass) break;
        else if (c === "\n" && ch !== "`") break; // unterminated: stop at the line end
        else j++;
      }
      out += src.slice(i, j + 1);
      i = j + 1;
      prev = ch;
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) prev = ch;
    i++;
  }
  return out;
}

/** Relative module imports in a JS file. An import inside a comment loads nothing. */
function jsRefs(src) {
  const refs = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(\.{1,2}\/[^"']+)\1/g;
  const code = stripJsComments(src);
  let m;
  while ((m = re.exec(code))) refs.push(m[2]);
  return refs;
}

/** Local url(...) and @import "..." references in CSS. */
function cssRefs(src) {
  const refs = [];
  const re = /url\(\s*(["']?)([^"')]+)\1\s*\)/gi;
  const live = scanCss(src).code; // a url() that is commented out loads nothing
  let m;
  while ((m = re.exec(live))) refs.push(m[2].trim());
  const bareImport = /@import\s+(["'])([^"']+)\1/gi; // @import "theme.css"; loads a file without url()
  while ((m = bareImport.exec(live))) refs.push(m[2].trim());
  return refs;
}

/** Returns the refs that point to local files that don't exist. */
function missingRefs(fromFile, refs, files) {
  const missing = [];
  const baseDir = path.posix.dirname(fromFile);
  for (const raw of refs) {
    const ref = raw.trim();
    if (EXTERNAL.test(ref) || ref.includes("${") || ref.includes("{{")) continue;
    let clean = ref.split(/[?#]/)[0];
    try {
      clean = decodeURI(clean);
    } catch {}
    if (!clean) continue;
    const target = path.posix.normalize(clean.startsWith("/") ? clean.slice(1) : path.posix.join(baseDir, clean));
    if (target.startsWith("..")) {
      missing.push(`${ref} (outside the deliverable)`);
      continue;
    }
    const isDir = target.endsWith("/") || target === ".";
    const candidates = isDir ? [path.posix.join(target, "index.html")] : [target];
    if (!candidates.some((c) => files.includes(c))) missing.push(ref);
  }
  return [...new Set(missing)];
}

/**
 * One pass over a stylesheet: `code` is the CSS without comments, `bare` is also without strings,
 * `unterminated` says a comment never ends. A "/*" inside a string (content: "/*") is text.
 */
function scanCss(src) {
  let code = "";
  let bare = "";
  let unterminated = false;
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) {
        unterminated = true;
        break;
      }
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== ch && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      code += src.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    code += ch;
    bare += ch;
    i++;
  }
  return { code, bare, unterminated };
}

function checkCss(src) {
  const problems = [];
  const { bare: stripped, unterminated } = scanCss(src);
  if (unterminated) problems.push("unterminated /* comment");
  let depth = 0;
  for (const ch of stripped) {
    if (ch === "{") depth++;
    else if (ch === "}" && --depth < 0) break;
  }
  if (depth !== 0) problems.push(depth > 0 ? `${depth} unclosed {` : "unexpected }");
  return problems;
}

/** The value of attribute `name` in a tag's attribute text, or null. "data-src" is not "src". */
function attribute(attrs, name) {
  const m = attrs.match(new RegExp(`(?:^|\\s|["'/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]*))`, "i"));
  return m ? (m[1] ?? m[2] ?? m[3]) : null;
}

function extractInlineScripts(src) {
  const scripts = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  const markup = stripComments(src);
  let m;
  while ((m = re.exec(markup))) {
    const attrs = m[1];
    if (attribute(attrs, "src") !== null) continue;
    // Quotes are optional in HTML. Anything but JavaScript (JSON, import maps, templates) is data.
    const type = (attribute(attrs, "type") ?? "").trim().toLowerCase();
    if (type && !["module", "text/javascript", "application/javascript"].includes(type)) continue;
    scripts.push({ module: type === "module", code: m[2] });
  }
  return scripts;
}

/**
 * Syntax-checks one inline script. The temp file lives outside the workspace, so it never counts
 * against the deliverable's file cap and cannot be left behind inside it.
 */
async function checkScript({ code, module }, name) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "conjure-check-"));
  try {
    const file = path.join(dir, `${name}.${module ? "mjs" : "cjs"}`);
    await fs.writeFile(file, code, "utf8");
    return await nodeCheck(file, dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** "module", "commonjs" or null: what the deliverable's nearest package.json says `file` is. */
async function packageType(workspace, files, file) {
  for (let dir = path.posix.dirname(file); ; dir = path.posix.dirname(dir)) {
    const manifest = path.posix.join(dir, "package.json");
    if (files.includes(manifest)) {
      try {
        return JSON.parse(await workspace.read(manifest)).type === "module" ? "module" : "commonjs";
      } catch {
        return null; // the JSON check reports it
      }
    }
    if (dir === ".") return null;
  }
}

/**
 * Syntax-checks a .js file as the deliverable would run it. `node --check` on the file in place
 * would take its module type from whatever package.json is above the workspace (1MIND's own says
 * ES module), so a valid CommonJS script failed. With no package.json to say, either kind passes.
 */
async function checkJs(workspace, files, f) {
  const code = await workspace.read(f);
  const type = await packageType(workspace, files, f);
  const name = path.posix.basename(f, ".js");
  const as = (module) => checkScript({ code, module }, name);
  if (type) return as(type === "module");
  const looksModule = /^\s*(?:import\s*[\w{*"']|export\s)/m.test(code);
  const first = await as(looksModule);
  if (first.ok) return first;
  const second = await as(!looksModule);
  return second.ok ? second : first;
}

/**
 * [file, earlier file] for every file whose path matches an earlier one except for letter case.
 * A Linux host keeps both; Windows and macOS file systems ignore case, so unzipping the
 * deliverable there keeps only one of them. (Folders that differ only in case just merge.)
 */
export function caseCollisions(files) {
  const first = new Map();
  const out = [];
  for (const f of files) {
    const key = f.toLowerCase();
    if (first.has(key)) out.push([f, first.get(key)]);
    else first.set(key, f);
  }
  return out;
}

/**
 * Run all checks. Returns { ok, results: [{file, check, ok, detail}] }.
 * `expected` is the list of files the plan promised.
 */
export async function verifyWorkspace(workspace, expected = []) {
  const files = await workspace.list();
  const results = [];

  for (const f of expected) {
    if (!files.includes(f)) results.push({ file: f, check: "exists", ok: false, detail: "planned file was not written" });
  }
  if (files.length === 0) results.push({ file: "*", check: "exists", ok: false, detail: "no files were written" });
  for (const [f, other] of caseCollisions(files)) {
    results.push({ file: f, check: "portable-name", ok: false, detail: `differs from ${other} only in letter case; on Windows and macOS one overwrites the other when the deliverable is unzipped` });
  }

  for (const f of files) {
    const full = workspace.resolve(f);
    const ext = path.extname(f).toLowerCase();
    if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
      // .mjs and .cjs say what they are; .js depends on the deliverable's package.json.
      const r = ext === ".js" ? await checkJs(workspace, files, f) : await nodeCheck(full, workspace.root);
      results.push({ file: f, check: "js-syntax", ...r });
      const missing = missingRefs(f, jsRefs(await workspace.read(f)), files);
      if (missing.length) results.push({ file: f, check: "imports", ok: false, detail: `imports missing files: ${missing.join(", ")}` });
    } else if (ext === ".css") {
      const src = await workspace.read(f);
      const problems = checkCss(src);
      results.push({ file: f, check: "css", ok: problems.length === 0, detail: problems.join("; ") });
      const missing = missingRefs(f, cssRefs(src), files);
      if (missing.length) results.push({ file: f, check: "links", ok: false, detail: `url() points to missing files: ${missing.join(", ")}` });
    } else if (ext === ".json") {
      let parsed;
      try {
        parsed = JSON.parse(await workspace.read(f));
        results.push({ file: f, check: "json", ok: true, detail: "" });
      } catch (e) {
        results.push({ file: f, check: "json", ok: false, detail: e.message });
      }
      if (parsed && path.posix.basename(f) === "package.json") {
        // Entry points named in package.json must exist.
        const entries = [];
        if (typeof parsed.main === "string") entries.push(parsed.main);
        if (typeof parsed.bin === "string") entries.push(parsed.bin);
        else if (parsed.bin && typeof parsed.bin === "object") entries.push(...Object.values(parsed.bin).filter((v) => typeof v === "string"));
        const missing = missingRefs(f, entries.map((e) => (e.startsWith(".") ? e : `./${e}`)), files);
        results.push({ file: f, check: "entry", ok: missing.length === 0, detail: missing.length ? `main/bin point to missing files: ${missing.join(", ")}` : "" });
      }
    } else if (ext === ".html" || ext === ".htm") {
      const src = await workspace.read(f);
      const problems = checkHtml(src);
      results.push({ file: f, check: "html", ok: problems.length === 0, detail: problems.join("; ") });
      const scripts = extractInlineScripts(src);
      // An inline module's imports resolve against the page, like its src/href attributes.
      const imports = scripts.filter((s) => s.module).flatMap((s) => jsRefs(s.code));
      const missing = missingRefs(f, [...htmlRefs(src), ...imports], files);
      results.push({ file: f, check: "links", ok: missing.length === 0, detail: missing.length ? `points to missing files: ${missing.join(", ")}` : "" });
      for (let i = 0; i < scripts.length; i++) {
        const r = await checkScript(scripts[i], `${path.basename(f)}.${i}`);
        results.push({ file: `${f}#script${i + 1}`, check: "js-syntax", ...r });
      }
    }
  }

  return { ok: results.every((r) => r.ok), results };
}

export function formatFailures(report) {
  return report.results
    .filter((r) => !r.ok)
    .map((r) => `- ${r.file} [${r.check}]: ${r.detail || "failed"}`)
    .join("\n");
}
