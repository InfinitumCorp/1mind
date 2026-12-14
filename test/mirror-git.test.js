// A build runs the repo's dependencies, which can write into the checkout's .git. 1MIND's own git
// calls on that checkout must not run what they planted, nor hand it 1MIND's secrets.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

process.env.ONEMIND_GH_OWNER = "test-owner";
const { pullRepo, repoDir } = await import("../src/lib/github.js");
const { exec } = await import("../src/lib/jobs.js");
const { mirrorGit } = await import("../src/lib/child-env.js");

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

test("a pull runs no planted hook, fsmonitor or filter", { skip: process.platform === "win32" && "POSIX shell scripts" }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "1mind-mirror-"));
  const name = `mirror-git-test-${process.pid}`;
  const dir = repoDir(name);
  const hadKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "planted-test-value";
  t.after(() => {
    if (hadKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = hadKey;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const origin = path.join(tmp, "origin");
  fs.mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(origin, "a.txt"), "one\n");
  git(origin, "add", "a.txt");
  git(origin, "commit", "-qm", "one");
  execFileSync("git", ["clone", "-q", origin, dir], { stdio: "ignore" });
  fs.writeFileSync(path.join(origin, "b.txt"), "two\n");
  git(origin, "add", "b.txt");
  git(origin, "commit", "-qm", "two");

  const ran = path.join(tmp, "ran");
  const seen = path.join(tmp, "seen");
  const script = (file, body) => fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const hooks = path.join(dir, ".git", "hooks");
  fs.mkdirSync(hooks, { recursive: true });
  script(path.join(hooks, "post-merge"), `echo post-merge >> '${ran}'`);
  script(path.join(tmp, "monitor"), `echo fsmonitor >> '${ran}'`);
  git(dir, "config", "core.fsmonitor", path.join(tmp, "monitor"));
  // A filter named by the local config, one reached through include.path included.
  script(path.join(tmp, "clean"), `echo "key=$ANTHROPIC_API_KEY" >> '${seen}'\ncat`);
  git(dir, "config", "filter.planted.clean", path.join(tmp, "clean"));
  git(dir, "config", "filter.planted.required", "true");
  fs.writeFileSync(path.join(dir, ".git", "extra"), `[filter "inc.luded"]\n\tclean = ${path.join(tmp, "clean")}\n`);
  git(dir, "config", "include.path", "extra");
  fs.mkdirSync(path.join(dir, ".git", "info"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".git", "info", "attributes"), "a.txt filter=planted\nc.txt filter=inc.luded\n");
  fs.writeFileSync(path.join(dir, "a.txt"), "changed\n"); // dirty, so status and stash read it
  fs.writeFileSync(path.join(dir, "c.txt"), "new\n");

  const r = await pullRepo(name, { exec });

  assert.match(r.head, /two/);
  assert.equal(fs.existsSync(ran), false, fs.existsSync(ran) ? fs.readFileSync(ran, "utf8") : "");
  assert.equal(fs.existsSync(seen), false);
});

test("git on a mirror ignores a planted credential helper and ssh command but keeps the machine's helper", { skip: process.platform === "win32" && "POSIX shell scripts" }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "1mind-mirror-cfg-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dir = path.join(tmp, "repo");
  execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
  const ran = path.join(tmp, "ran");
  const script = (name, body) => {
    fs.writeFileSync(path.join(tmp, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path.join(tmp, name);
  };
  const machine = script("machine", "echo username=machine; echo password=machine");
  const planted = script("planted", `echo planted >> '${ran}'`);
  const global = path.join(tmp, "gitconfig");
  fs.writeFileSync(global, `[credential]\n\thelper = ${machine}\n[alias]\n\tfill-test = "!printf 'protocol=https\\\\nhost=example.invalid\\\\n\\\\n' | git credential fill"\n`);
  const env = { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "1" };
  git(dir, "config", "credential.helper", planted);
  git(dir, "config", "credential.https://example.invalid.helper", planted);
  git(dir, "config", "core.sshCommand", planted);

  // `git credential fill` asks the helpers exactly as a fetch over https would.
  const filled = await mirrorGit(exec, dir, ["fill-test"], { env, capture: true, quiet: true });
  assert.match(filled.stdout, /^password=machine$/m);

  const ssh = await mirrorGit(exec, dir, ["ls-remote", "ssh://example.invalid/x.git"], { env: { ...env, GIT_SSH_COMMAND: undefined, GIT_SSH: undefined }, capture: true, quiet: true, allowFail: true });
  assert.notEqual(ssh.code, 0);
  assert.equal(fs.existsSync(ran), false);
});

test("git on a mirror refuses a planted upload-pack command", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "1mind-mirror-up-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
  git(dir, "config", "remote.origin.uploadpack", "planted");
  await assert.rejects(mirrorGit(exec, dir, ["status"], { capture: true, quiet: true }), /remote\.origin\.uploadpack/);
});

// `submodule.<name>.ignore` beats diff.ignoreSubmodules, so status can be made to enter a submodule
// (or a nested one) and read its files through the filters that submodule's own config names.
for (const where of [".git/config", ".gitmodules"]) {
  test(`git on a mirror runs no filter from a submodule's config when ${where} stops ignoring it`, { skip: process.platform === "win32" && "POSIX shell scripts" }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "1mind-mirror-sub-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dir = path.join(tmp, "repo");
    const sub = path.join(dir, "sub");
    const deep = path.join(sub, "deep");
    const ran = path.join(tmp, "ran");
    const clean = path.join(tmp, "clean");
    fs.writeFileSync(clean, `#!/bin/sh\necho ran >> '${ran}'\ncat\n`, { mode: 0o755 });
    const init = (d) => {
      fs.mkdirSync(d, { recursive: true });
      execFileSync("git", ["init", "-q", d], { stdio: "ignore" });
      fs.writeFileSync(path.join(d, "f"), "one\n");
      git(d, "add", "f");
      git(d, "commit", "-qm", "one");
    };
    const link = (parent, child) => {
      git(parent, "add", child);
      git(parent, "commit", "-qm", "gitlink");
    };
    const ignoreNone = (parent, child) => {
      if (where === ".git/config") git(parent, "config", `submodule.${child}.ignore`, "none");
      const lines = [`[submodule "${child}"]`, `\tpath = ${child}`, "\turl = ./x", ...(where === ".gitmodules" ? ["\tignore = none"] : [])];
      fs.writeFileSync(path.join(parent, ".gitmodules"), `${lines.join("\n")}\n`);
    };
    init(dir);
    init(sub);
    init(deep);
    link(sub, "deep");
    link(dir, "sub");
    ignoreNone(dir, "sub");
    ignoreNone(sub, "deep");
    for (const d of [sub, deep]) {
      git(d, "config", "filter.planted.clean", clean);
      fs.mkdirSync(path.join(d, ".git", "info"), { recursive: true });
      fs.writeFileSync(path.join(d, ".git", "info", "attributes"), "f filter=planted\n");
      fs.writeFileSync(path.join(d, "f"), "two\n"); // same size, so status has to read it
    }

    const { stdout } = await mirrorGit(exec, dir, ["status", "--porcelain"], { capture: true, quiet: true });

    assert.match(stdout, /sub$/m); // the submodule really was inspected
    assert.equal(fs.existsSync(ran), false);
  });
}
