import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exec } from "../src/lib/jobs.js";
import { detect, findComponents, classifyFiles, resolveBin, scriptSteps, plan, buildEnv, withoutSecrets, buildOrder, installStep, buildRepo, buildState, isSideEffect, buildSteps, npmWorkspaceMembers, npmWorkspaceBuild, installHookSideEffect, installHooksWithSideEffects, pnpmWorkspacePatterns } from "../src/lib/builder.js";
import { repoDir } from "../src/lib/github.js";

function tree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "1mind-build-"));
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), body);
  }
  return root;
}

const withVite = () =>
  tree({
    "package.json": "{}",
    "node_modules/vite/package.json": JSON.stringify({ name: "vite", bin: { vite: "bin/vite.js" } }),
    "node_modules/typescript/package.json": JSON.stringify({ name: "typescript", bin: { tsc: "./bin/tsc", tsserver: "./bin/tsserver" } }),
  });

test("app-builder wrapper: vite runs through node, db:migrate is dropped", () => {
  const dir = withVite();
  const { steps, warnings } = scriptSteps("node scripts/with-app-env.mjs vite build && npm run db:migrate", { dir });
  assert.deepEqual(steps, [["node", ["scripts/with-app-env.mjs", "node", "node_modules/vite/bin/vite.js", "build"]]]);
  assert.match(warnings[0], /skipped side-effect step "npm run db:migrate"/);
});

test("bare local binaries run as node <bin.js>; tsc resolves via typescript", () => {
  const dir = withVite();
  assert.deepEqual(scriptSteps("tsc --noEmit && vite build", { dir }).steps, [
    ["node", ["node_modules/typescript/bin/tsc", "--noEmit"]],
    ["node", ["node_modules/vite/bin/vite.js", "build"]],
  ]);
});

test("system commands (bash) pass through; shell syntax falls back to pm run", () => {
  const dir = withVite();
  assert.deepEqual(scriptSteps("bash scripts/build.sh", { dir }).steps, [["bash", ["scripts/build.sh"]]]);
  assert.deepEqual(scriptSteps("vite build || true", { pm: "pnpm", dir }).steps, [["pnpm", ["run", "build"]]]);
  assert.deepEqual(scriptSteps("unknown-tool go", { dir }).steps, [["npm", ["run", "build"]]]);
});

test("resolveBin searches extra roots (hoisted workspace deps)", () => {
  const root = withVite();
  const pkg = path.join(root, "apps", "web");
  fs.mkdirSync(pkg, { recursive: true });
  assert.equal(resolveBin(pkg, "vite", [pkg, root]), "../../node_modules/vite/bin/vite.js");
  assert.equal(resolveBin(pkg, "nope", [pkg, root]), null);
});

test("python is detected from root .py files without a requirements file", () => {
  const t = detect(tree({ "main.py": "print(1)\n", "argus/__init__.py": "" }));
  assert.equal(t.kind, "python");
  assert.match(t.note, /no requirements/);
});

test("multi-component repos are planned per component", () => {
  const dir = tree({
    "README.md": "x",
    "core/Cargo.toml": "[package]",
    "web/wasm/Cargo.toml": "[package]",
    "web/bridge/package.json": "{}",
    "android/gradlew": "",
    "android/build.gradle.kts": 'plugins { id("com.android.application") }',
    "docs/package.json": "{}",
    "node_modules/x/package.json": "{}",
  });
  const p = plan(dir);
  assert.equal(p.mode, "multi");
  const got = Object.fromEntries(p.components.map((c) => [c.path, c.t.kind]));
  assert.deepEqual(got, { android: "gradle", core: "rust", "web/bridge": "node", "web/wasm": "rust" });
  assert.equal(p.components.find((c) => c.path === "android").t.android, true);
  assert.equal(findComponents(dir).some((c) => c.path.startsWith("docs") || c.path.startsWith("node_modules")), false);
});

test("a root manifest wins over subdirectories", () => {
  const p = plan(tree({ "go.mod": "module x", "web/package.json": "{}" }));
  assert.equal(p.mode, "single");
  assert.equal(p.components[0].t.kind, "go");
});

test("repos with nothing to build get a reason", () => {
  assert.equal(classifyFiles(["README.md", "a.md", "b.md", "x.ts"]).kind, "docs");
  assert.equal(classifyFiles(["a.jpg", "b.jpg", "c.pdf", "README.md", "d.yml"]).kind, "content");
  assert.equal(classifyFiles(["a.bin", "b.dat"]).kind, "unknown");
  const p = plan(tree({ "README.md": "x" }), ["README.md"]);
  assert.equal(p.mode, "none");
  assert.match(p.note, /documentation only/);
});

test("buildEnv adds Git Bash to PATH only on Windows", () => {
  assert.deepEqual(buildEnv({ PATH: "/usr/bin" }, "linux"), {});
  const env = buildEnv({ Path: "C:\\Windows" }, "win32");
  if (fs.existsSync("C:\\Program Files\\Git\\bin\\bash.exe")) assert.equal(env.Path, "C:\\Windows;C:\\Program Files\\Git\\bin");
  else assert.deepEqual(env, {});
});

test("loose .py scripts and static pages in subfolders do not make a repo buildable", () => {
  const dir = tree({ "seo/audit.py": "x", "press/index.html": "<p>", "README.md": "x", "notes/a.md": "x", "notes/b.md": "x", "notes/c.md": "x" });
  const p = plan(dir, ["seo/audit.py", "press/index.html", "README.md", "notes/a.md", "notes/b.md", "notes/c.md"]);
  assert.equal(p.mode, "none");
  assert.match(p.note, /only/);
});

test("empty repos and loose-script repos get their own reason", () => {
  assert.equal(classifyFiles([]).kind, "empty");
  const s = classifyFiles(["a.mjs", "b.py", "c.patch", "README.md"]);
  assert.equal(s.kind, "scripts");
  assert.match(s.note, /loose scripts/);
});

test("wasm-bindgen cdylib crates are detected for a wasm build", () => {
  const t = detect(tree({ "Cargo.toml": '[lib]\ncrate-type = ["cdylib"]\n[dependencies]\nwasm-bindgen = "=0.2.100"\n' }));
  assert.deepEqual(t, { kind: "rust", wasm: true });
  assert.equal(detect(tree({ "Cargo.toml": "[package]\nname='x'\n" })).wasm, false);
});

test("build processes do not inherit 1MIND's secrets", async () => {
  const fake = {
    PATH: process.env.PATH ?? process.env.Path,
    ONEMIND_TOKEN: "s1",
    Anthropic_Api_Key: "s2",
    MY_LLM_KEY: "s3",
    NPM_TOKEN: "theirs",
    AI_PROVIDERS_JSON: JSON.stringify([{ name: "x", kind: "openai", baseUrl: "https://x.test/v1", apiKeyEnv: "MY_LLM_KEY", smart: ["m"] }]),
  };
  const off = withoutSecrets(fake);
  assert.deepEqual(Object.keys(off).sort(), ["Anthropic_Api_Key", "MY_LLM_KEY", "ONEMIND_TOKEN"]);
  // And through exec: an undefined override really removes the variable from the child.
  process.env.ONEMIND_TOKEN = "s1";
  try {
    const r = await exec(process.execPath, ["-p", "process.env.ONEMIND_TOKEN === undefined"], { env: withoutSecrets(), capture: true, quiet: true });
    assert.equal(r.stdout.trim(), "true");
  } finally {
    delete process.env.ONEMIND_TOKEN;
  }
});

test("workspace packages build after the workspace packages they depend on", () => {
  const p = (name, dependencies = {}, devDependencies = {}) => ({ path: name, pkg: { name, dependencies, devDependencies } });
  const members = [p("app", { ui: "workspace:*", react: "^19" }), p("docs"), p("ui", {}, { tokens: "workspace:*" }), p("tokens"), { path: "broken", pkg: null }];
  assert.deepEqual(buildOrder(members).map((m) => m.path), ["tokens", "ui", "app", "docs", "broken"]);
});

test("a dependency cycle still builds every package once", () => {
  const p = (name, dep) => ({ path: name, pkg: { name, dependencies: { [dep]: "*" } } });
  assert.deepEqual(buildOrder([p("a", "b"), p("b", "a")]).map((m) => m.path), ["b", "a"]);
});

test("pnpm install is only frozen when there is a lockfile", () => {
  assert.deepEqual(installStep({ pm: "pnpm", lock: true }), ["pnpm", ["install", "--frozen-lockfile"]]);
  assert.deepEqual(installStep({ pm: "pnpm", lock: false }), ["pnpm", ["install", "--no-frozen-lockfile"]]);
});

test("an install whose own hooks deploy runs with --ignore-scripts", () => {
  const deploys = { postinstall: "npm run ship", ship: "wrangler deploy" };
  assert.equal(installHookSideEffect(deploys), "install");
  assert.equal(installHookSideEffect({ prepare: "husky && firebase deploy" }), "prepare");
  assert.equal(installHookSideEffect({ postprepare: "npm publish" }), "prepare");
  assert.equal(installHookSideEffect({ prepublish: "npm run build", build: "vercel deploy --prod" }), "prepublish");
  assert.equal(installHookSideEffect({ postinstall: "patch-package", prepare: "husky" }), null);
  assert.equal(installHookSideEffect(undefined), null);
  assert.deepEqual(installStep({ pm: "npm", lock: true, scripts: deploys }), ["npm", ["ci", "--no-audit", "--no-fund", "--ignore-scripts"]]);
  assert.deepEqual(installStep({ pm: "pnpm", lock: true, scripts: deploys }), ["pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"]]);
  assert.deepEqual(installStep({ pm: "yarn", lock: true, scripts: deploys }), ["yarn", ["install", "--frozen-lockfile", "--ignore-scripts"]]);
  assert.deepEqual(installStep({ pm: "npm", lock: true, scripts: { prepare: "husky" } }), ["npm", ["ci", "--no-audit", "--no-fund"]]);
});

test("a workspace member's install hook that deploys also turns install scripts off", () => {
  assert.deepEqual(pnpmWorkspacePatterns("# ws\npackages:\n  - 'apps/*'\n  - \"packages/**\" # libs\n  - tools\ncatalog:\n  - react\n"), ["apps/*", "packages/**", "tools"]);
  const pnpm = tree({
    "package.json": JSON.stringify({ name: "root", scripts: { prepare: "husky" } }),
    "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n",
    "apps/web/package.json": JSON.stringify({ scripts: { postinstall: "npm run ship", ship: "wrangler deploy" } }),
    "apps/docs/package.json": JSON.stringify({ scripts: { prepare: "husky" } }),
  });
  const t = detect(pnpm);
  assert.deepEqual(installHooksWithSideEffects(pnpm, t), ["apps/web: install"]);
  assert.deepEqual(installStep(t, { ignoreScripts: true }), ["pnpm", ["install", "--no-frozen-lockfile", "--ignore-scripts"]]);
  const npm = tree({
    "package.json": JSON.stringify({ name: "root", workspaces: ["packages/*"] }),
    "package-lock.json": "{}",
    "packages/api/package.json": JSON.stringify({ scripts: { prepare: "prisma migrate deploy" } }),
  });
  assert.deepEqual(installHooksWithSideEffects(npm, detect(npm)), ["packages/api: prepare"]);
  const clean = tree({ "package.json": JSON.stringify({ name: "root", workspaces: ["packages/*"] }), "packages/a/package.json": JSON.stringify({ scripts: { prepare: "tsc" } }) });
  assert.deepEqual(installHooksWithSideEffects(clean, detect(clean)), []);
});

test("cancelling a build does not record the product as failed", async () => {
  const name = "cancel-probe-repo";
  const dir = repoDir(name);
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  fs.writeFileSync(path.join(dir, "go.mod"), "module x\n");
  try {
    const cancelled = async (cmd) => {
      if (cmd === "git") return { stdout: "abc1234\n" };
      throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
    };
    await assert.rejects(buildRepo(name, { exec: cancelled, log: () => {} }), { name: "AbortError" });
    assert.equal(buildState()[name], undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("deploys, migrations and publishes are recognised however they are spelled", () => {
  for (const s of [
    "npm run db:migrate", "npm run -s db:push", "pnpm db:migrate", "yarn deploy", "npm publish", "pnpm --filter web run deploy",
    "yarn workspace api migrate", "prisma migrate deploy", "npx prisma db push --accept-data-loss", "pnpm exec prisma migrate deploy",
    "pnpm prisma migrate deploy", "drizzle-kit push", "DATABASE_URL=x drizzle-kit migrate", "cross-env CI=1 wrangler deploy",
    "wrangler pages deploy dist", "supabase db push", "vercel --prod", "firebase deploy --only hosting", "convex deploy", "eas submit -p ios",
    "wrangler versions upload", "wrangler versions deploy", "wrangler triggers deploy", "wrangler secret bulk .dev.vars",
    "firebase hosting:channel:deploy preview", "npx eas deploy --prod",
    "env CI=1 wrangler deploy", "env -u TOKEN prisma migrate deploy", "dotenv -e .env.production -- vercel --prod", "dotenv -e .env drizzle-kit push",
    "npx dotenv -- wrangler deploy",
  ]) assert.equal(isSideEffect(s), true, s);
  for (const s of [
    "prisma generate", "npx prisma generate", "drizzle-kit generate", "wrangler deploy --dry-run --outdir dist", "wrangler types", "vercel build",
    "vite build", "next build", "npm run build", "pnpm --filter deploy-tool build", "pnpm -r run build", "yarn build", "tsc -p publish.json",
    "node scripts/seed-icons.mjs", "supabase gen types typescript", "constructor x", "npm install", "wrangler versions view x", "firebase emulators:exec x", "env CI=1 vite build", "dotenv -- next build",
  ]) assert.equal(isSideEffect(s), false, s);
});

test("package runners: pinned versions, -p/--package and bun are seen through", () => {
  for (const s of [
    "npx wrangler@3 deploy", "npx vercel@latest --prod", "npx prisma@5.22.0 migrate deploy", "npx -y supabase@1 db push",
    "npx -p vercel vercel", "npx -p wrangler@3 wrangler deploy", "npx --package @prisma/cli@5 prisma migrate deploy",
    "pnpm dlx wrangler@latest deploy", "pnpm dlx --package vercel@33 vercel --prod", "yarn dlx -p drizzle-kit drizzle-kit push",
    "bunx wrangler deploy", "bunx vercel@latest", "bun x prisma migrate deploy", "bun run deploy", "bun run db:push",
  ]) assert.equal(isSideEffect(s), true, s);
  for (const s of [
    "npx wrangler@3 types", "npx -p vercel vercel build", "npx prisma@5 generate", "pnpm dlx --package wrangler wrangler types",
    "bunx vercel build", "bun x prisma generate", "bun run build", "npx @biomejs/biome@1 check .",
  ]) assert.equal(isSideEffect(s), false, s);
});

test("vercel deploys by default: only its read-only and local subcommands pass", () => {
  for (const s of [
    "vercel", "vercel --prebuilt", "vercel ./dist --yes", "npx vercel --prebuilt --token x", "vercel --scope team", "vercel redeploy abc",
    "vercel rollback", "vercel remove old --yes", "vercel alias set a b", "vercel env add FOO production", "pnpm vercel", "vercel --prod",
  ]) assert.equal(isSideEffect(s), true, s);
  for (const s of [
    "vercel build", "vercel build --prod", "vercel --scope team build", "vercel -t x pull --yes", "vercel env pull .env.local", "vercel dev",
    "vercel --version", "npx vercel whoami", "vercel inspect url",
  ]) assert.equal(isSideEffect(s), false, s);
});

test("a build script's migration and deploy steps are dropped, the rest still runs", () => {
  const dir = withVite();
  const { steps, warnings } = scriptSteps("prisma migrate deploy && vite build && wrangler deploy && node scripts/env.mjs drizzle-kit push", { dir });
  assert.deepEqual(steps, [["node", ["node_modules/vite/bin/vite.js", "build"]]]);
  assert.equal(warnings.length, 3);
});

test("a side effect inside shell syntax that cannot be split stops the script from running", () => {
  for (const script of ["vite build; prisma migrate deploy", 'vite build && wrangler deploy --message "ship"', "(cd web && wrangler deploy)", "vite build || npm run deploy"]) {
    const { steps, blocked } = scriptSteps(script, { dir: withVite() });
    assert.deepEqual(steps, [], script);
    assert.match(blocked, /side-effect step/, script);
  }
  const clean = scriptSteps('vite build; echo "done"', { dir: withVite() });
  assert.deepEqual(clean.steps, [["npm", ["run", "build"]]]);
  assert.equal(clean.blocked, undefined);
});

test("prebuild and postbuild run around the build, without their deploys", () => {
  const dir = withVite();
  const r = buildSteps({ prebuild: "node scripts/gen.mjs", build: "vite build", postbuild: "node scripts/copy.mjs && wrangler deploy" }, { dir });
  assert.deepEqual(r.steps, [["node", ["scripts/gen.mjs"]], ["node", ["node_modules/vite/bin/vite.js", "build"]], ["node", ["scripts/copy.mjs"]]]);
  assert.equal(r.warnings.length, 1);
  // Through `npm run build` the hooks run by themselves: not listed twice, and a deploy in one blocks it.
  assert.deepEqual(buildSteps({ prebuild: "node scripts/gen.mjs", build: "vite build; echo ok" }, { dir }).steps, [["npm", ["run", "build"]]]);
  const blocked = buildSteps({ build: "vite build; echo ok", postbuild: "wrangler deploy" }, { dir });
  assert.deepEqual(blocked.steps, []);
  assert.match(blocked.blocked, /pre\/post hook/);
});

test("a build step that runs another package script is judged by what that script does", () => {
  const dir = withVite();
  const scripts = { build: "vite build && npm run ship", ship: "wrangler deploy", gen: "node scripts/gen.mjs", loop: "npm run loop2", loop2: "pnpm loop && vite build" };
  const r = buildSteps(scripts, { dir });
  assert.deepEqual(r.steps, [["node", ["node_modules/vite/bin/vite.js", "build"]]]);
  assert.match(r.warnings[0], /skipped side-effect step "npm run ship"/);
  // Nested twice, through a pre hook, and inside shell syntax that falls back to `npm run build`.
  assert.equal(isSideEffect("yarn release-all", { "release-all": "npm run ship" }), true);
  assert.equal(isSideEffect("npm run tidy", { pretidy: "prisma migrate deploy", tidy: "echo" }), true);
  assert.match(buildSteps({ build: "vite build; npm run ship", ship: "firebase deploy" }, { dir }).blocked, /side-effect step/);
  // Clean scripts, cycles, and scripts of other packages still run.
  assert.equal(isSideEffect("npm run gen", scripts), false);
  assert.equal(isSideEffect("npm run loop", scripts), false);
  assert.equal(isSideEffect("pnpm --filter web run ship", scripts), false);
  assert.deepEqual(buildSteps({ build: "npm run gen && vite build", gen: "node scripts/gen.mjs" }, { dir }).steps, [
    ["npm", ["run", "gen"]],
    ["node", ["node_modules/vite/bin/vite.js", "build"]],
  ]);
});

test("an npm workspace build leaves out members whose build deploys", () => {
  const pkg = (scripts) => JSON.stringify({ scripts });
  const root = tree({
    "package.json": JSON.stringify({ workspaces: ["packages/*", "apps/**", "!packages/skip"] }),
    "packages/lib/package.json": pkg({ build: "tsc" }),
    "packages/site/package.json": pkg({ build: "vite build && npm run ship", ship: "wrangler deploy" }),
    "packages/skip/package.json": pkg({ build: "tsc" }),
    "packages/notes/README.md": "no package here",
    "apps/web/admin/package.json": pkg({ build: "next build" }),
    "apps/web/node_modules/x/package.json": "{}",
  });
  assert.deepEqual(npmWorkspaceMembers(root, ["packages/*", "apps/**", "!packages/skip"]).sort(), ["apps/web/admin", "packages/lib", "packages/site"]);
  assert.deepEqual(npmWorkspaceMembers(root, { packages: ["./packages/lib/"] }), ["packages/lib"]);
  const warnings = [];
  assert.deepEqual(npmWorkspaceBuild(root, warnings), ["npm", ["run", "build", "--if-present", "--workspace=packages/lib", "--workspace=apps/web/admin"]]);
  assert.match(warnings[0], /^packages\/site: build not run/);
  // All clean: the usual whole-workspace build. Nothing clean: no step.
  const clean = tree({ "package.json": JSON.stringify({ workspaces: ["a"] }), "a/package.json": pkg({ build: "tsc" }) });
  assert.deepEqual(npmWorkspaceBuild(clean), ["npm", ["run", "build", "--workspaces", "--if-present"]]);
  const none = tree({ "package.json": JSON.stringify({ workspaces: ["a"] }), "a/package.json": pkg({ build: "npm publish" }) });
  assert.equal(npmWorkspaceBuild(none, []), null);
});
