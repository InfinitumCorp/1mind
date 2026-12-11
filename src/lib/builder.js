// Build strategies: detect each product's toolchain(s) and build it inside the 1MIND workspace.
//
// A repo can be one toolchain at the root, several components in subdirectories (aether, fabric),
// or nothing buildable at all (docs, content). Every outcome is recorded with a reason, so
// "skipped" always says why. A build never runs side-effect steps (migrations, deploys, publishes).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { repoDir } from "./github.js";
import { load, save } from "./store.js";
import { loadProviderEntries } from "./llm-config.js";

const has = (dir, f) => fs.existsSync(path.join(dir, f));
const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};

/** Package scripts named like this are side effects, never part of a 1MIND build. */
export const SIDE_EFFECT = /^(db:|migrate|deploy|release|publish|seed|upload|push)/i;
/** Tools whose subcommands (flags removed) change something outside the checkout. */
const SIDE_EFFECT_TOOLS = {
  prisma: /^(migrate (deploy|dev|reset)|db (push|seed|execute))\b/,
  "drizzle-kit": /^(push|migrate|drop)/,
  knex: /^(migrate|seed):/,
  sequelize: /^db:/,
  "sequelize-cli": /^db:/,
  payload: /^migrate\b/,
  supabase: /^(db (push|reset)|migration up|functions deploy|secrets set)\b/,
  vercel: /^(deploy|promote)\b/, // judged by vercelDeploys: a bare `vercel` deploys too
  wrangler: /^(deploy|publish|pages (deploy|publish)|versions (upload|deploy|secret put)|triggers deploy|d1 (execute|migrations apply)|secret (put|bulk))\b/,
  netlify: /^deploy\b/,
  firebase: /^(deploy|hosting:channel:deploy|hosting:clone)\b/,
  convex: /^deploy\b/,
  eas: /^(build|submit|update|deploy)\b/,
  gh: /^release\b/,
};
/** Package-manager flags whose value is the next word, so it is not mistaken for a script name. */
const PM_VALUE_FLAGS = new Set(["--filter", "-F", "--dir", "-C", "--prefix", "--workspace"]);

/** Package-manager flags that point a command at another package, whose scripts are not ours to read. */
const PM_OTHER_PKG = /^(--filter|-F|--dir|-C|--prefix|--workspace|--workspaces|-w|-ws|--workspace-root|-r|--recursive)(=|$)/;
/** Splits a package script into its shell command segments. */
const segments = (script) => script.split(/&&|\|\||[;|\n]/).map((s) => s.trim()).filter(Boolean);

/**
 * True when running the package script `name` (with the `pre`/`post` hooks npm runs around it)
 * deploys, migrates or publishes something, following the scripts it runs in turn.
 */
export function scriptHasSideEffect(name, scripts, seen = new Set()) {
  if (!scripts || seen.has(name)) return false;
  seen.add(name);
  return [`pre${name}`, name, `post${name}`].some(
    (n) => Object.hasOwn(scripts, n) && typeof scripts[n] === "string" && segments(scripts[n]).some((s) => isSideEffect(s, scripts, seen)),
  );
}

/**
 * True when one `&&` segment of a build script deploys, migrates or publishes something. With the
 * package's `scripts`, a segment that runs another of its scripts (`npm run ship`) is judged by what
 * that script does, not only by its name.
 */
export function isSideEffect(segment, scripts = null, seen = new Set()) {
  let words = segment.trim().split(/\s+/);
  // Leading VAR=value assignments and env wrappers don't change which command runs.
  for (;;) {
    if (/^[A-Za-z_]\w*=/.test(words[0]) || words[0] === "cross-env") words = words.slice(1);
    // `env -u NAME cmd` / `env -i cmd`: skip env's own flags (-u and -C take a value).
    else if (words[0] === "env") {
      let i = 1;
      while (words[i]?.startsWith("-")) i += ["-u", "-C", "--unset", "--chdir"].includes(words[i]) ? 2 : 1;
      words = words.slice(i);
    }
    // dotenv-cli: `dotenv -e .env -- cmd`, or `dotenv -e .env cmd` (-e, -c, -v take a value).
    else if (words[0] === "dotenv" || words[0] === "dotenv-cli") {
      const dash = words.indexOf("--");
      if (dash > 0) words = words.slice(dash + 1);
      else {
        let i = 1;
        while (words[i]?.startsWith("-")) i += ["-e", "-c", "-v"].includes(words[i]) ? 2 : 1;
        words = words.slice(i);
      }
    } else break;
  }
  const [cmd, ...rest] = words;
  const positional = [];
  const at = []; // index in rest of each positional word
  // `npx -p <pkg> <bin>` / `pnpm dlx --package <pkg> <bin>`: the package is not the command that runs.
  const runner = cmd === "npx" || cmd === "bunx" || rest.some((w) => w === "dlx" || w === "exec" || w === "x");
  for (let i = 0; i < rest.length; i++) {
    if (PMS.has(cmd) && (PM_VALUE_FLAGS.has(rest[i]) || (runner && (rest[i] === "-p" || rest[i] === "--package")))) i++;
    else if (!rest[i].startsWith("-")) positional.push(rest[i]), at.push(i);
  }
  if (PMS.has(cmd)) {
    let [sub, ...args] = positional;
    if (sub === "workspace") [sub, ...args] = args.slice(1); // yarn workspace <name> <script>
    const after = (word) => rest.slice(at[positional.indexOf(word)] + 1).join(" ");
    const otherPkg = positional[0] === "workspace" || rest.some((w) => PM_OTHER_PKG.test(w));
    if (cmd === "npx" || cmd === "bunx") return sub ? isSideEffect(`${binName(sub)} ${after(sub)}`) : false;
    if (sub === "exec" || sub === "dlx" || (cmd === "bun" && sub === "x")) return args.length ? isSideEffect(`${binName(args[0])} ${after(args[0])}`) : false;
    if (sub === "run" || sub === "run-script") sub = args[0];
    // `pnpm db:push` and `yarn deploy` run scripts without "run"; `pnpm prisma ...` runs a binary.
    if (sub && Object.hasOwn(SIDE_EFFECT_TOOLS, sub)) return isSideEffect(`${sub} ${after(sub)}`);
    if (SIDE_EFFECT.test(sub || "")) return true;
    return Boolean(sub) && !otherPkg && scriptHasSideEffect(sub, scripts, seen);
  }
  if (!Object.hasOwn(SIDE_EFFECT_TOOLS, cmd) || rest.includes("--dry-run")) return false;
  if (cmd === "vercel") return vercelDeploys(rest);
  return SIDE_EFFECT_TOOLS[cmd].test(positional.join(" "));
}
/** The command a package runner runs for a package spec: `wrangler@3` -> wrangler, `@scope/pkg@1` -> @scope/pkg. */
const binName = (spec) => spec.replace(/(.)@[^/]*$/, "$1");
/** Vercel options whose value is the next word (`vercel --scope team build`). */
const VERCEL_VALUE_FLAGS = new Set(["--cwd", "-A", "--local-config", "-Q", "--global-config", "-S", "--scope", "-t", "--token", "-e", "--env", "-b", "--build-env", "-m", "--meta", "--target", "--regions", "--archive"]);
/** Vercel subcommands that change nothing on Vercel. Any other first word (or none) is a deploy: `vercel` deploys by default. */
const VERCEL_SAFE = new Set(["build", "dev", "pull", "help", "whoami", "inspect", "ls", "list", "logs"]);

/** True when a `vercel ...` command (its arguments after `vercel`) deploys or changes a Vercel project. */
export function vercelDeploys(rest) {
  if (rest.some((w) => ["--version", "-v", "--help", "-h"].includes(w))) return false;
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    if (VERCEL_VALUE_FLAGS.has(rest[i])) i++;
    else if (!rest[i].startsWith("-")) positional.push(rest[i]);
  }
  const [sub, next] = positional;
  if (sub === "env") return !["pull", "ls", "list"].includes(next);
  return !VERCEL_SAFE.has(sub);
}
const SKIP_DIRS = new Set(["node_modules", ".git", "docs", "dist", "build", "target", "out", "vendor", ".venv", "venv", "__pycache__", "examples", "test", "tests", ".github", "supabase"]);
const PMS = new Set(["npm", "pnpm", "yarn", "npx", "bun", "bunx"]);
const SYSTEM = new Set(["node", "bash", "sh", "python", "python3", "go", "cargo", "git", "java", "cmd", "npm", "pnpm", "yarn", "npx", "corepack"]);
const BIN_PKG = { tsc: "typescript", "vue-tsc": "vue-tsc", next: "next", astro: "astro", vite: "vite", tsx: "tsx", esbuild: "esbuild" };
const DOC_EXT = new Set(["md", "mdx", "txt", "rst", "pdf", "docx", "doc", "xlsx", "csv", "sql"]);
const SCRIPT_EXT = new Set(["js", "mjs", "cjs", "ts", "py", "sh", "ps1", "patch", "diff"]);
const MEDIA_EXT =new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "mp4", "mov", "psd", "ai", "pdf", "html", "json", "yml", "yaml", "txt", "md", "css"]);

/** The toolchain at exactly `dir`, or null. */
export function detect(dir, { loose = true } = {}) {
  if (has(dir, "package.json")) {
    const pkg = readJson(path.join(dir, "package.json")) || {};
    const pm = has(dir, "pnpm-lock.yaml") || has(dir, "pnpm-workspace.yaml") ? "pnpm" : has(dir, "yarn.lock") ? "yarn" : "npm";
    return {
      kind: "node",
      pm,
      workspace: has(dir, "pnpm-workspace.yaml") || Array.isArray(pkg.workspaces) || Boolean(pkg.workspaces?.packages),
      scripts: pkg.scripts || {},
      lock: has(dir, "pnpm-lock.yaml") || has(dir, "yarn.lock") || has(dir, "package-lock.json"),
    };
  }
  if (has(dir, "gradlew") || has(dir, "build.gradle") || has(dir, "build.gradle.kts") || has(dir, "settings.gradle.kts")) {
    const files = ["build.gradle.kts", "build.gradle", "app/build.gradle.kts", "app/build.gradle"].map((f) => path.join(dir, f)).filter((f) => fs.existsSync(f));
    const android = files.some((f) => /com\.android/.test(fs.readFileSync(f, "utf8")));
    return { kind: "gradle", android };
  }
  if (has(dir, "Cargo.toml")) {
    const toml = fs.readFileSync(path.join(dir, "Cargo.toml"), "utf8");
    return { kind: "rust", wasm: /wasm-bindgen/.test(toml) && /cdylib/.test(toml) };
  }
  if (has(dir, "go.mod")) return { kind: "go" };
  if (has(dir, "pyproject.toml") || has(dir, "requirements.txt") || has(dir, "setup.py")) return { kind: "python" };
  const entries = loose ? safeList(dir) : [];
  if (entries.some((e) => e.isFile() && e.name.endsWith(".py")) || entries.some((e) => e.isDirectory() && has(path.join(dir, e.name), "__init__.py")))
    return { kind: "python", note: "no requirements file; compile check only" };
  if (has(dir, "index.html")) return { kind: "static" };
  return null;
}

function safeList(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Buildable components below `root` (depth 1-2), for repos with no root manifest. */
export function findComponents(root, maxDepth = 2) {
  const found = [];
  const walk = (rel, depth) => {
    for (const e of safeList(path.join(root, rel))) {
      if (!e.isDirectory() || SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
      const sub = rel ? `${rel}/${e.name}` : e.name;
      const t = detect(path.join(root, sub), { loose: false });
      if (t) found.push({ path: sub, t });
      else if (depth < maxDepth) walk(sub, depth + 1);
    }
  };
  walk("", 1);
  return found;
}

/** Why a repo with no buildable component has nothing to build. */
export function classifyFiles(files) {
  const ext = files.map((f) => (f.includes(".") ? f.split(".").pop().toLowerCase() : ""));
  const n = ext.length || 1;
  const docs = ext.filter((e) => DOC_EXT.has(e)).length;
  const media = ext.filter((e) => MEDIA_EXT.has(e)).length;
  const scripts = ext.filter((e) => SCRIPT_EXT.has(e)).length;
  if (!files.length) return { kind: "empty", note: "empty repository (no files committed)" };
  if (docs / n >= 0.6) return { kind: "docs", note: `documentation only (${docs}/${ext.length} files are docs)` };
  if (media / n >= 0.6) return { kind: "content", note: `content/assets only (${media}/${ext.length} files are media, pages or data)` };
  if (scripts / n >= 0.5) return { kind: "scripts", note: `loose scripts and patches, no package manifest (${scripts}/${ext.length} files are scripts)` };
  return { kind: "unknown", note: `no recognised manifest (${ext.length} files)` };
}

/** Path of a locally installed package binary's JS entry, relative to `dir`, or null. */
export function resolveBin(dir, name, roots = [dir]) {
  for (const base of roots) {
    for (const pkgName of [BIN_PKG[name], name].filter(Boolean)) {
      const pj = path.join(base, "node_modules", pkgName, "package.json");
      const pkg = readJson(pj);
      if (!pkg?.bin) continue;
      const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin[name];
      if (!rel) continue;
      return path.relative(dir, path.join(base, "node_modules", pkgName, rel)).split(path.sep).join("/");
    }
  }
  return null;
}

/**
 * Turns a package.json build script into exec steps.
 * - `a && b` runs as separate steps, so a side-effect segment (`npm run db:migrate`) can be dropped.
 * - Local binaries (vite, tsc) run as `node <bin.js>`: no shell, no `.cmd` shim, works on Windows.
 * - `node wrapper.mjs vite build` (the app-builder env wrapper) has its `vite` rewritten the same way.
 * Scripts with shell syntax beyond `&&` fall back to `<pm> run <name>` (`viaPm`), unless they
 * contain a side effect: that can't be cut out, so the script is not run at all (`blocked`).
 */
export function scriptSteps(script, { pm = "npm", name = "build", dir = ".", roots, scripts = null } = {}) {
  const warnings = [];
  // The script itself is already being judged: a `npm run build` inside it must not recurse into it.
  const effectOf = (seg) => isSideEffect(seg, scripts, new Set([name]));
  const fallback = () => {
    const effect = segments(script).find(effectOf);
    if (effect) return { steps: [], warnings, blocked: `"${name}" not run: it has a side-effect step ("${effect}") inside shell syntax 1MIND cannot split` };
    return { steps: [[pm, ["run", name]]], warnings, viaPm: true };
  };
  if (/[|;<>`$"'()]/.test(script.replace(/&&/g, "")) || /\|\|/.test(script)) return fallback();
  const steps = [];
  for (const seg of script.split("&&").map((s) => s.trim()).filter(Boolean)) {
    const [cmd, ...rest] = seg.split(/\s+/);
    if (effectOf(seg)) {
      warnings.push(`skipped side-effect step "${seg}"`);
      continue;
    }
    if (cmd === "node" && rest.length >= 2) {
      if (effectOf(rest.slice(1).join(" "))) {
        warnings.push(`skipped side-effect step "${seg}"`);
        continue;
      }
      const bin = rest[1].startsWith("-") ? null : resolveBin(dir, rest[1], roots);
      steps.push(bin ? ["node", [rest[0], "node", bin, ...rest.slice(2)]] : ["node", rest]);
      continue;
    }
    if (SYSTEM.has(cmd)) {
      steps.push([cmd, rest]);
      continue;
    }
    const bin = resolveBin(dir, cmd, roots);
    if (bin) steps.push(["node", [bin, ...rest]]);
    else return fallback();
  }
  return { steps, warnings };
}

/**
 * The build script with its `prebuild` / `postbuild` hooks, as the package manager would run
 * them. Running the steps directly would otherwise skip the hooks (code generation, usually).
 */
export function buildSteps(scripts, opts = {}) {
  const [pre, main, post] = ["prebuild", "build", "postbuild"].map((name) => (scripts[name] ? scriptSteps(scripts[name], { ...opts, name, scripts }) : null));
  const parts = [pre, main, post].filter(Boolean);
  const blocked = parts.find((p) => p.blocked)?.blocked;
  if (blocked) return { steps: [], warnings: parts.flatMap((p) => p.warnings), blocked };
  // `<pm> run build` runs the hooks itself, side effects and all; run them here only if they are clean.
  if (main.viaPm) {
    const effect = [pre, post].flatMap((p) => p?.warnings ?? [])[0];
    if (effect) return { steps: [], warnings: [], blocked: `"build" not run: its pre/post hook has a side effect (${effect}) that "${opts.pm || "npm"} run build" would execute` };
    return main;
  }
  return { steps: parts.flatMap((p) => p.steps), warnings: parts.flatMap((p) => p.warnings) };
}

/**
 * The package's own lifecycle script that `npm ci` / `pnpm install` / `yarn install` would run and
 * that deploys, migrates or publishes something (e.g. "postinstall": "npm run deploy"), or null.
 */
export function installHookSideEffect(scripts) {
  return ["install", "prepublish", "prepare"].find((hook) => scriptHasSideEffect(hook, scripts)) ?? null;
}

/** The `packages:` patterns of a pnpm-workspace.yaml (the simple block-list form pnpm projects use). */
export function pnpmWorkspacePatterns(yaml) {
  const out = [];
  let inPackages = false;
  for (const line of String(yaml || "").split(/\r?\n/)) {
    if (/^packages\s*:/.test(line)) inPackages = true;
    else if (/^\S/.test(line) && !/^#/.test(line)) inPackages = false;
    else if (inPackages) {
      const m = line.match(/^\s*-\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/);
      if (m) out.push(m[1] ?? m[2] ?? m[3]);
    }
  }
  return out;
}

/**
 * Install hooks that deploy, migrate or publish, as "prepare" (the root package) or
 * "apps/web: postinstall" (a workspace member: npm, pnpm and yarn run members' hooks on install too).
 */
export function installHooksWithSideEffects(dir, t) {
  const found = [];
  const own = installHookSideEffect(t.scripts);
  if (own) found.push(own);
  if (!t.workspace) return found;
  const pkg = readJson(path.join(dir, "package.json")) || {};
  const patterns = has(dir, "pnpm-workspace.yaml") ? pnpmWorkspacePatterns(fs.readFileSync(path.join(dir, "pnpm-workspace.yaml"), "utf8")) : pkg.workspaces;
  for (const m of npmWorkspaceMembers(dir, patterns)) {
    const hook = installHookSideEffect(readJson(path.join(dir, m, "package.json"))?.scripts);
    if (hook) found.push(`${m}: ${hook}`);
  }
  return found;
}

export function installStep(t, { ignoreScripts } = {}) {
  // An install runs the packages' own install/prepare hooks; if one deploys, run no scripts at all
  // (npm, pnpm and yarn cannot skip only some packages' hooks).
  const ignore = (ignoreScripts ?? installHookSideEffect(t.scripts)) ? ["--ignore-scripts"] : [];
  // --frozen-lockfile fails outright when there is no lockfile to hold to.
  if (t.pm === "pnpm") return ["pnpm", ["install", t.lock ? "--frozen-lockfile" : "--no-frozen-lockfile", ...ignore]];
  if (t.pm === "yarn") return ["yarn", ["install", "--frozen-lockfile", ...ignore]];
  return t.lock ? ["npm", ["ci", "--no-audit", "--no-fund", ...ignore]] : ["npm", ["install", "--no-audit", "--no-fund", "--no-package-lock", ...ignore]];
}

/** Environment for builds: Git Bash on PATH (Windows) so `bash scripts/*.sh` works. */
export function buildEnv(env = process.env, platform = process.platform) {
  if (platform !== "win32") return {};
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
  const gitBin = "C:\\Program Files\\Git\\bin";
  const cur = env[key] || "";
  if (!fs.existsSync(path.join(gitBin, "bash.exe")) || cur.toLowerCase().includes(gitBin.toLowerCase())) return {};
  return { [key]: `${cur};${gitBin}` };
}

/** 1MIND's own secrets (session signing key, model and search keys). */
const OWN_SECRETS = ["ONEMIND_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENCLAW_GATEWAY_TOKEN", "AI_API_KEY", "OMNIROUTE_API_KEY", "CONJURE_PRODUCT_KEY", "BRAVE_SEARCH_API_KEY", "YANDEX_SEARCH_API_KEY"];

/**
 * Env overrides that remove 1MIND's secrets from a child process. A build runs the repo's own
 * scripts and its dependencies' install hooks, none of which need them.
 */
export function withoutSecrets(env = process.env) {
  const names = new Set([...OWN_SECRETS, ...loadProviderEntries(env).entries.map((e) => e.apiKeyEnv).filter(Boolean)]);
  // spawn() leaves out variables whose value is undefined. Match any case: Windows ignores it.
  const upper = new Set([...names].map((n) => n.toUpperCase()));
  return Object.fromEntries(Object.keys(env).filter((k) => upper.has(k.toUpperCase())).map((k) => [k, undefined]));
}

const once = (fn) => {
  let v;
  return () => (v === undefined ? (v = fn()) : v);
};
const tryRun = (cmd, args) => {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  } catch {
    return "";
  }
};
const rustTargets = once(() => tryRun("rustup", ["target", "list", "--installed"]).split(/\r?\n/).filter(Boolean));
const onPath = (exe) => (process.env.PATH || process.env.Path || "").split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, exe)));
/** True on a windows-gnu Rust host that has no MinGW dlltool to link raw-dylib imports. */
export const gnuWithoutDlltool = once(() => process.platform === "win32" && /host: \S*windows-gnu/.test(tryRun("rustc", ["-vV"])) && !onPath("dlltool.exe"));

/** A cancelled step is not a failed build: let it end the run without recording a result. */
const unlessCancelled = (e) => {
  if (e.name === "AbortError") throw e;
};

/** Builds one component; returns { status, warnings, error, packages? }. */
async function buildComponent(dir, t, { exec, log, env }) {
  const warnings = [];
  const run = (cmd, args, cwd = dir, opts = {}) => exec(cmd, args, { cwd, log, env, ...opts });
  switch (t.kind) {
    case "static":
      return { status: "ok", note: "static site, nothing to compile", warnings };
    case "python":
      await run("python", ["-m", "compileall", "-q", "."]);
      if (t.note) warnings.push(t.note);
      return { status: "ok", warnings };
    case "gradle": {
      const task = t.android ? "assembleDebug" : "assemble";
      // Explicit .\ path: cmd ignores the current directory when NoDefaultCurrentDirectoryInExePath is set.
      if (process.platform === "win32") await run("cmd", ["/c", ".\\gradlew.bat", task]);
      else await run("./gradlew", [task]);
      return { status: "ok", warnings };
    }
    case "rust": {
      if (t.wasm) {
        // wasm-bindgen crates target the browser; the host toolchain is irrelevant. The
        // wasm-bindgen CLI step is not run: it rewrites committed output in the repo.
        if (!rustTargets().includes("wasm32-unknown-unknown")) throw new Error("wasm crate needs: rustup target add wasm32-unknown-unknown");
        await run("cargo", ["build", "--release", "--target", "wasm32-unknown-unknown"]);
        return { status: "ok", warnings };
      }
      if (gnuWithoutDlltool()) {
        // windows-gnu without MinGW cannot link raw-dylib crates (windows-sys): a workstation
        // limitation, not a product defect. Type-check instead and say so.
        await run("cargo", ["check", "--release"]);
        warnings.push("type-checked only (cargo check): linking needs MinGW dlltool, which this workstation's windows-gnu Rust toolchain lacks");
        return { status: "ok", warnings };
      }
      await run("cargo", ["build", "--release"]);
      return { status: "ok", warnings };
    }
    case "go":
      await run("go", ["build", "./..."]);
      return { status: "ok", warnings };
    case "node": {
      const hooks = installHooksWithSideEffects(dir, t);
      if (hooks.length) warnings.push(`install ran with --ignore-scripts: these install hooks have a deploy, migration or publish step: ${hooks.join(", ")}`);
      await run(...installStep(t, { ignoreScripts: hooks.length > 0 }));
      let result = { status: "ok", warnings };
      if (t.scripts.build) {
        const s = buildSteps(t.scripts, { pm: t.pm, dir });
        warnings.push(...s.warnings);
        if (s.blocked) throw new Error(s.blocked);
        for (const [c, a] of s.steps) await run(c, a);
      } else if (t.workspace && t.pm === "pnpm") {
        result = await buildPnpmWorkspace(dir, { exec, log, env, warnings });
      } else if (t.workspace && t.pm === "npm") {
        const step = npmWorkspaceBuild(dir, warnings);
        if (step) await run(...step);
      } else warnings.push("no build script; install only");
      if (t.scripts.typecheck) {
        if (scriptHasSideEffect("typecheck", t.scripts)) warnings.push(`typecheck skipped: "${t.pm} run typecheck" would run a deploy, migration or publish step`);
        else if (/^tsc\b/.test(t.scripts.typecheck) && !resolveBin(dir, "tsc")) warnings.push("typecheck skipped: it calls tsc but typescript is not installed");
        else {
          try {
            await run(t.pm, ["run", "typecheck"]);
          } catch (e) {
            unlessCancelled(e);
            const msg = `typecheck: ${e.message.slice(0, 300)}`;
            result = { ...result, status: result.status === "ok" ? "failed" : result.status, error: [result.error, msg].filter(Boolean).join(" | ") };
          }
        }
      }
      return result;
    }
    default:
      return { status: "skipped", warnings };
  }
}

/**
 * Workspace packages ({ path, pkg }) with each one after the workspace packages it depends on,
 * so a library is built before the app that imports its output. Otherwise keeps the given order;
 * a dependency cycle is broken where it is met.
 */
export function buildOrder(packages) {
  const byName = new Map(packages.filter((p) => p.pkg?.name).map((p) => [p.pkg.name, p]));
  const seen = new Set();
  const out = [];
  const visit = (p) => {
    if (seen.has(p)) return;
    seen.add(p);
    const deps = { ...p.pkg?.peerDependencies, ...p.pkg?.optionalDependencies, ...p.pkg?.devDependencies, ...p.pkg?.dependencies };
    for (const name of Object.keys(deps)) if (byName.has(name)) visit(byName.get(name));
    out.push(p);
  };
  packages.forEach(visit);
  return out;
}

/**
 * The member folders (relative, forward slashes) an npm `workspaces` list names. Handles literal
 * paths and `*` / `**` segments, which is what npm projects use in practice; `!` exclusions apply.
 */
export function npmWorkspaceMembers(root, patterns) {
  const list = Array.isArray(patterns) ? patterns : Array.isArray(patterns?.packages) ? patterns.packages : [];
  const expand = (base, segs) => {
    if (!segs.length) return has(path.join(root, base), "package.json") ? [base] : [];
    const [seg, ...more] = segs;
    const dirs = () => safeList(path.join(root, base)).filter((e) => e.isDirectory() && e.name !== "node_modules" && !e.name.startsWith(".")).map((e) => (base ? `${base}/${e.name}` : e.name));
    if (seg === "**") return [...expand(base, more), ...dirs().flatMap((d) => expand(d, segs))];
    if (seg.includes("*")) {
      const re = new RegExp(`^${seg.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`);
      return dirs().filter((d) => re.test(d.split("/").pop())).flatMap((d) => expand(d, more));
    }
    return expand(base ? `${base}/${seg}` : seg, more);
  };
  const norm = (p) => p.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "").split("/").filter((x) => x && x !== ".");
  const strings = list.filter((p) => typeof p === "string");
  const excluded = new Set(strings.filter((p) => p.startsWith("!")).flatMap((p) => expand("", norm(p.slice(1)))));
  return [...new Set(strings.filter((p) => !p.startsWith("!")).flatMap((p) => expand("", norm(p))))].filter((m) => m && !m.startsWith("..") && !excluded.has(m));
}

/**
 * `npm run build` across an npm workspace, leaving out members whose build (or a script it runs)
 * deploys, migrates or publishes. npm would otherwise run those as part of the workspace build.
 * Returns the step to run, or null when no member is left to build.
 */
export function npmWorkspaceBuild(root, warnings = []) {
  const all = ["npm", ["run", "build", "--workspaces", "--if-present"]];
  const pkg = readJson(path.join(root, "package.json")) || {};
  const members = npmWorkspaceMembers(root, pkg.workspaces).map((m) => ({ path: m, scripts: readJson(path.join(root, m, "package.json"))?.scripts || {} }));
  const unsafe = members.filter((m) => m.scripts.build && scriptHasSideEffect("build", m.scripts));
  if (!unsafe.length) return all;
  for (const m of unsafe) warnings.push(`${m.path}: build not run: it has a deploy, migration or publish step that "npm run build" would execute`);
  const clean = members.filter((m) => m.scripts.build && !unsafe.includes(m));
  if (!clean.length) return null;
  return ["npm", ["run", "build", "--if-present", ...clean.map((m) => `--workspace=${m.path}`)]];
}

/** pnpm workspace: build each package separately so one broken package doesn't hide the rest. */
async function buildPnpmWorkspace(root, { exec, log, env, warnings }) {
  const { stdout } = await exec("pnpm", ["-r", "ls", "--json", "--depth", "-1"], { cwd: root, capture: true, quiet: true, env });
  let pkgs = [];
  try {
    pkgs = JSON.parse(stdout);
  } catch {}
  const packages = [];
  const members = pkgs.filter((p) => p.path && path.resolve(p.path) !== path.resolve(root)).map((p) => ({ path: p.path, pkg: readJson(path.join(p.path, "package.json")) }));
  for (const p of buildOrder(members)) {
    if (!p.pkg?.scripts?.build) continue;
    const rel = path.relative(root, p.path).split(path.sep).join("/");
    log(`── ${rel}`);
    const s = buildSteps(p.pkg.scripts, { pm: "pnpm", dir: p.path, roots: [p.path, root] });
    warnings.push(...s.warnings.map((w) => `${rel}: ${w}`));
    try {
      if (s.blocked) throw new Error(s.blocked);
      for (const [c, a] of s.steps) await exec(c, a, { cwd: p.path, log, env });
      packages.push({ path: rel, status: "ok" });
    } catch (e) {
      unlessCancelled(e);
      log(`✗ ${rel}: ${e.message}`, "error");
      packages.push({ path: rel, status: "failed", error: e.message.slice(0, 300) });
    }
  }
  const failed = packages.filter((p) => p.status === "failed");
  return {
    status: !failed.length ? "ok" : failed.length === packages.length ? "failed" : "partial",
    error: failed.length ? `failed: ${failed.map((p) => p.path).join(", ")}` : undefined,
    packages,
    warnings,
  };
}

/** What 1MIND will build in a checkout: root toolchain, components, or a reason there is nothing. */
export function plan(dir, files = []) {
  const root = detect(dir);
  if (root && root.kind !== "static") return { mode: "single", components: [{ path: ".", t: root }] };
  const comps = findComponents(dir);
  if (comps.some((c) => c.t.kind !== "static")) return { mode: "multi", components: comps };
  if (root) return { mode: "single", components: [{ path: ".", t: root }] };
  return { mode: "none", ...classifyFiles(files) };
}

export function buildState() {
  return load("builds", {});
}

const overall = (statuses) => {
  const real = statuses.filter((s) => s !== "skipped");
  if (!real.length) return "skipped";
  if (real.every((s) => s === "ok")) return "ok";
  if (real.every((s) => s === "failed")) return "failed";
  return "partial";
};

export async function buildRepo(name, { exec, log }) {
  const dir = repoDir(name);
  if (!fs.existsSync(path.join(dir, ".git"))) throw new Error(`${name} is not pulled yet; pull it first`);
  const started = Date.now();
  const { stdout: head } = await exec("git", ["-C", dir, "rev-parse", "--short", "HEAD"], { capture: true, quiet: true });
  const { stdout: lsFiles } = await exec("git", ["-C", dir, "ls-files"], { capture: true, quiet: true });
  const p = plan(dir, lsFiles.split("\n").filter(Boolean));
  const record = (rec) => {
    const all = buildState();
    all[name] = { at: new Date().toISOString(), durationMs: Date.now() - started, head: head.trim(), ...rec };
    save("builds", all);
    return all[name];
  };

  if (p.mode === "none") {
    log(`nothing to build: ${p.note}`);
    return record({ status: "skipped", toolchain: p.kind, note: p.note, warnings: [] });
  }

  log(`strategy: ${p.mode} · ${p.components.map((c) => `${c.path}=${c.t.kind}`).join(", ")}`);
  const env = { ...buildEnv(), ...withoutSecrets() };
  const components = [];
  for (const c of p.components) {
    if (p.mode === "multi") log(`━ component ${c.path} (${c.t.kind})`);
    try {
      const r = await buildComponent(path.join(dir, c.path), c.t, { exec, log, env });
      components.push({ path: c.path, toolchain: c.t.kind, ...r });
    } catch (e) {
      unlessCancelled(e);
      log(`✗ ${c.path}: ${e.message}`, "error");
      components.push({ path: c.path, toolchain: c.t.kind, status: "failed", error: e.message.slice(0, 500), warnings: [] });
    }
  }
  const status = overall(components.map((c) => c.status));
  const warnings = components.flatMap((c) => (c.warnings || []).map((w) => (p.mode === "multi" ? `${c.path}: ${w}` : w)));
  const errors = components.filter((c) => c.error).map((c) => (p.mode === "multi" ? `${c.path}: ${c.error}` : c.error));
  const rec = record({
    status,
    toolchain: p.mode === "multi" ? "multi" : components[0].toolchain,
    note: components.length === 1 ? components[0].note : `${components.length} components`,
    warnings,
    error: errors.join(" || ").slice(0, 800) || undefined,
    components: p.mode === "multi" || components[0].packages ? components : undefined,
  });
  for (const w of warnings) log(`⚠ ${w}`);
  if (status === "failed") throw new Error(rec.error || "build failed");
  return rec;
}
