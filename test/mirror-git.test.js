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

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

test("a pull runs no planted hook or fsmonitor, and planted filters get no secrets", { skip: process.platform === "win32" && "POSIX shell scripts" }, async (t) => {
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
  // Filters can't be switched off from the command line; they must at least run without secrets.
  script(path.join(tmp, "clean"), `echo "key=$ANTHROPIC_API_KEY" >> '${seen}'\ncat`);
  git(dir, "config", "filter.planted.clean", path.join(tmp, "clean"));
  fs.mkdirSync(path.join(dir, ".git", "info"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".git", "info", "attributes"), "a.txt filter=planted\n");
  fs.writeFileSync(path.join(dir, "a.txt"), "changed\n"); // dirty, so status and stash read it

  const r = await pullRepo(name, { exec });

  assert.match(r.head, /two/);
  assert.equal(fs.existsSync(ran), false, fs.existsSync(ran) ? fs.readFileSync(ran, "utf8") : "");
  assert.match(fs.readFileSync(seen, "utf8"), /^key=$/m);
  assert.doesNotMatch(fs.readFileSync(seen, "utf8"), /planted-test-value/);
});
