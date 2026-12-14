// Verifier: deterministic checks run against the conjured workspace.
// Failures are fed back to the model so it can repair its own output.
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Longest line of a syntax-error report that is passed on (to the job log and back to the model).
const MAX_EXCERPT = 300;

/**
 * Cuts long lines: the source excerpt of a minified file is the whole file. Where there is a caret
 * line, it and the source line above it are cut to the same window, around the first caret.
 */
function clipLines(lines) {
  const caret = lines.findIndex((l) => /^\s*\^+\s*$/.test(l));
  const around = caret > 0 ? Math.max(0, lines[caret].indexOf("^") - MAX_EXCERPT / 2) : 0;
  return lines.map((l, i) => {
    const start = caret > 0 && (i === caret || i === caret - 1) ? around : 0;
    const lead = start ? (i === caret ? " " : "…") : "";
    const tail = i !== caret && l.length > start + MAX_EXCERPT ? "…" : "";
    return lead + l.slice(start, start + MAX_EXCERPT) + tail;
  });
}

/**
 * `node --check`, with stderr going to a file: Node exits without flushing a pipe, so on a long
 * source line the output was cut off before the error message.
 */
async function nodeCheck(file, root) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "conjure-err-"));
  try {
    const errFile = path.join(dir, "stderr.txt");
    const handle = await fs.open(errFile, "w");
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--check", file], { stdio: ["ignore", "ignore", handle.fd], env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } });
        child.on("error", reject);
        child.on("close", resolve);
      });
    } finally {
      await handle.close();
    }
    // Keep only the useful part: "file:line", the source excerpt and the error line,
    // with workspace-relative paths and no ANSI colour codes or internal stack frames.
    const lines = (await fs.readFile(errFile, "utf8"))
      .replace(/\x1b\[[0-9;]*m/g, "")
      .split(/\r?\n/)
      .filter((l) => !/^\s+at |^Node\.js v/.test(l) && l.trim() !== "")
      .map((l) => l.split(root + path.sep).join("").split(root).join(""))
      .slice(0, 4);
    return { ok: code === 0, detail: clipLines(lines).join("\n") };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function checkHtml(src) {
  const problems = [];
  if (!/<html[\s>]/i.test(src)) problems.push("missing <html> element");
  if (!/<\/html>\s*$/i.test(src.trim())) problems.push("document does not end with </html>");
  if (!/<title>[^<]+<\/title>/i.test(src)) problems.push("missing or empty <title>");
  if (!/<meta[^>]+viewport/i.test(src)) problems.push("missing viewport meta tag");
  const opens = (src.match(/<script\b/gi) || []).length;
  const closes = (src.match(/<\/script>/gi) || []).length;
  if (opens !== closes) problems.push(`unbalanced <script> tags (${opens} open, ${closes} close)`);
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

/** Relative module imports in a JS file. */
function jsRefs(src) {
  const refs = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(\.{1,2}\/[^"']+)\1/g;
  let m;
  while ((m = re.exec(src))) refs.push(m[2]);
  return refs;
}

/** Local url(...) references in CSS. */
function cssRefs(src) {
  const refs = [];
  const re = /url\(\s*(["']?)([^"')]+)\1\s*\)/gi;
  const live = src.replace(/\/\*[\s\S]*?\*\//g, ""); // a url() that is commented out loads nothing
  let m;
  while ((m = re.exec(live))) refs.push(m[2].trim());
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

function checkCss(src) {
  const problems = [];
  const opens = (src.match(/\/\*/g) || []).length;
  const closes = (src.match(/\*\//g) || []).length;
  if (opens > closes) problems.push("unterminated /* comment");
  const stripped = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, "");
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
      const missing = missingRefs(f, htmlRefs(src), files);
      results.push({ file: f, check: "links", ok: missing.length === 0, detail: missing.length ? `points to missing files: ${missing.join(", ")}` : "" });
      const scripts = extractInlineScripts(src);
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
