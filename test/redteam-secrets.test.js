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

test("each distinct secret on one line is its own finding", () => {
  const a = `AKIA${"A".repeat(16)}`;
  const b = `AKIA${"B".repeat(16)}`;
  const found = secretsIn("keys.txt", `KEYS=${a},${b},${a}`);
  assert.equal(found.length, 2);
  assert.notEqual(found[0].fp, found[1].fp);
  assert.ok(found.every((f) => f.location === "keys.txt:1" && !f.detail.includes(a) && !f.detail.includes(b)));
});

test("an encrypted PKCS#8 private key is a private key block", () => {
  assert.deepEqual(titles(`${"-----BEGIN "}ENCRYPTED PRIVATE KEY-----`), ["Private key block in source"]);
});

test("a credential on a line that says 'latest' is still reported; test placeholders are not", () => {
  const value = "Zq8".repeat(6);
  assert.deepEqual(titles(`api_key = "${value}" // latest rotation`), ["Hard-coded credential assignment in source"]);
  assert.deepEqual(titles(`password: "${value}", // attestation`), ["Hard-coded credential assignment in source"]);
  assert.deepEqual(titles(`api_key = "test_${value}"`), []);
  assert.deepEqual(titles(`api_key = "${value}" // for TEST only`), []);
});
