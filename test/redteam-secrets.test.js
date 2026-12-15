import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { secretsIn, scanSecrets, getFindings, triage } from "../src/lib/redteam.js";
import { repoDir } from "../src/lib/github.js";

// Assembled at run time so this file does not trip a secret scanner itself.
const run = "a1B2c3D4".repeat(6);
const titles = (line) => secretsIn("a.js", line).map((f) => f.title);

test("OpenAI-style keys are found, in each prefix form", () => {
  for (const prefix of ["sk-", "sk-proj-", "sk-svcacct-"]) assert.deepEqual(titles(`k = ${prefix}${run}`), ["OpenAI API key in source"], prefix);
});

test("an Anthropic key is reported once, as Anthropic", () => {
  assert.deepEqual(titles(`k = ${"sk-ant-"}api03-${run}`), ["Anthropic API key in source"]);
});

test("long CSS classes and slugs starting sk- are not keys", () => {
  assert.deepEqual(titles('<div class="sk-spinner-container-large-primary-variant-dark">'), []);
  assert.deepEqual(titles(".sk-chase-dot-before-animation-delay-negative-one {}"), []);
});

test("hits carry the line number and never the value", () => {
  const [f] = secretsIn("cfg.js", `ok\nk = ${"sk-"}${run}`);
  assert.equal(f.location, "cfg.js:2");
  assert.ok(!f.detail.includes(run));
});

test("triage follows a secret that moves, and does not carry over to a different one", async () => {
  const name = `zz-triage-test-${process.pid}`;
  const dir = repoDir(name);
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  const file = path.join(dir, "cfg.js");
  const key = (tail) => `k = ${"sk-"}${tail.repeat(6)}`;
  const ctx = { exec: async () => ({ stdout: "cfg.js\0" }), log: () => {} };
  const scan = async (...lines) => {
    fs.writeFileSync(file, lines.join("\n"));
    await scanSecrets(name, ctx);
    return getFindings().filter((f) => f.target === name).map((f) => [f.location, f.status]).sort();
  };
  try {
    await scan(key("a1B2c3D4"));
    triage(getFindings().find((f) => f.target === name).id, "false-positive");

    assert.deepEqual(await scan("// new line", "// another", key("a1B2c3D4")), [["cfg.js:3", "false-positive"]]);
    // A new secret lands where the triaged one was, which moves down.
    assert.deepEqual(await scan("//", "//", key("z9Y8x7W6"), key("a1B2c3D4")), [["cfg.js:3", "open"], ["cfg.js:4", "false-positive"]]);
    // The triaged one is replaced in place.
    assert.deepEqual(await scan("//", "//", "//", key("q5R6s7T8")), [["cfg.js:4", "open"]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("package-registry, model-hub, forge, OAuth, mail and bot tokens are found", () => {
  const cases = [
    ["npm access token", "npm_" + run.slice(0, 36)],
    ["Hugging Face token", "hf_" + run.slice(0, 34)],
    ["GitLab personal access token", "glpat-" + run.slice(0, 20)],
    ["Google OAuth client secret", "GOCSPX-" + run.slice(0, 28)],
    ["SendGrid API key", "SG." + run.slice(0, 22) + "." + run.slice(0, 43)],
    ["Telegram bot token", "123456789:" + "AA" + run.slice(0, 33)],
  ];
  for (const [name, value] of cases) assert.deepEqual(titles(`v = "${value}"`), [`${name} in source`], name);
});

test("keys on a very long line (minified bundle, one-line JSON) are found, each distinct one once", () => {
  const first = "sk-" + run;
  const second = "sk-" + [...run].reverse().join("");
  const line = `${"var a=1;".repeat(1000)}k="${first}";l="${second}";m="${first}";`;
  const found = secretsIn("dist/app.min.js", `ok\n${line}`);
  assert.deepEqual(found.map((f) => [f.title, f.location]), Array(2).fill(["OpenAI API key in source", "dist/app.min.js:2"]));
  assert.notEqual(found[0].fp, found[1].fp);
});

test("the generic assignment rule still skips very long lines", () => {
  assert.deepEqual(titles(`${"var a=1;".repeat(1000)}password="${run}"`), []);
});

/** A pulled repo holding `files`, scanned with `scan()`. */
async function withRepo(tag, files, run) {
  const name = `zz-${tag}-test-${process.pid}`;
  const dir = repoDir(name);
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  const logs = [];
  const ctx = { exec: async () => ({ stdout: files.join("\0") + "\0" }), log: (l) => logs.push(l) };
  const scan = async () => {
    await scanSecrets(name, ctx);
    return getFindings().filter((f) => f.target === name).map((f) => [f.location, f.status]).sort();
  };
  try {
    await run({ scan, logs, write: (rel, data) => fs.writeFileSync(path.join(dir, rel), data) });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("a file over 1 MB is scanned, not silently skipped", () =>
  withRepo("big", ["bundle.js"], async ({ scan, write }) => {
    write("bundle.js", `${"//filler\n".repeat(150_000)}k = "${"sk-"}${run}"\n`);
    assert.deepEqual(await scan(), [["bundle.js:150001", "open"]]);
  }));

test("UTF-16 text files (as Windows PowerShell writes them) are scanned", () =>
  withRepo("utf16", ["le.ps1", "be.txt"], async ({ scan, write }) => {
    const text = `ok\r\n$key = "${"sk-"}${run}"\r\n`;
    write("le.ps1", Buffer.from(`﻿${text}`, "utf16le"));
    write("be.txt", Buffer.from(`﻿${text}`, "utf16le").swap16());
    assert.deepEqual(await scan(), [["be.txt:2", "open"], ["le.ps1:2", "open"]]);
  }));

test("a file too large to scan is named in the log and keeps its earlier findings", () =>
  withRepo("huge", ["dump.sql"], async ({ scan, write, logs }) => {
    write("dump.sql", `k = "${"sk-"}${run}"\n`);
    assert.deepEqual(await scan(), [["dump.sql:1", "open"]]);
    write("dump.sql", `k = "${"sk-"}${run}"\n${"-- filler\n".repeat(1_100_000)}`);
    assert.deepEqual(await scan(), [["dump.sql:1", "open"]]);
    assert.ok(logs.some((l) => /not scanned.*dump\.sql/.test(l)), logs.join("\n"));
  }));
