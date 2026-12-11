import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { addDomain, removeDomain, getScope, triage, getFindings, scanSecrets, scanSurface } from "../src/lib/redteam.js";
import { repoDir } from "../src/lib/github.js";

test("addDomain normalizes, requires attestation, and dedupes", () => {
  assert.throws(() => addDomain("example.com", { operator: "w" }), /attestation/);
  assert.throws(() => addDomain("not a domain", { attestation: true }), /valid domain/);
  addDomain("HTTPS://Scope-Test.Example.com/path", { operator: "w", attestation: true });
  addDomain("scope-test.example.com", { operator: "w", attestation: true });
  assert.equal(getScope().domains.filter((d) => d.domain === "scope-test.example.com").length, 1);
  removeDomain("scope-test.example.com");
  assert.equal(getScope().domains.some((d) => d.domain === "scope-test.example.com"), false);
});

test("scanSurface refuses out-of-scope domains", async () => {
  await assert.rejects(scanSurface("out-of-scope.example.org", { log() {}, signal: new AbortController().signal }), /not in the authorized scope/);
});

test("triage validates status and finding id", () => {
  assert.throws(() => triage("nope", "bogus"), /bad status/);
  assert.throws(() => triage("nope", "resolved"), /no such finding/);
});

test("scanSecrets finds secrets, masks them, skips placeholders, and keeps triage status", async () => {
  const name = "zz-redteam-fixture";
  const dir = repoDir(name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  // Built at runtime so no secret-shaped literal lives in the repo.
  const awsKey = "AKIA" + "ABCDEFGHIJKLMNOP";
  fs.writeFileSync(path.join(dir, "app.js"), `const k = "${awsKey}";\nconst password = "example-password-value";\nconst api_key = "realLookingValue123456";\n`);
  fs.writeFileSync(path.join(dir, ".env"), "A=1\n");
  fs.writeFileSync(path.join(dir, ".env.example"), "A=1\n");
  fs.writeFileSync(path.join(dir, "cert.pem"), "x");
  const files = ["app.js", ".env", ".env.example", "cert.pem"];
  const exec = async () => ({ stdout: files.join("\0") + "\0" });
  const logs = [];
  try {
    const r = await scanSecrets(name, { exec, log: (m) => logs.push(m) });
    const f = getFindings().filter((x) => x.module === "secrets" && x.target === name);
    assert.equal(r.findings, f.length);
    const titles = f.map((x) => x.title);
    assert.ok(titles.includes("AWS access key ID in source"));
    assert.ok(titles.includes("Environment file committed to git"));
    assert.ok(titles.includes("Key/certificate material committed"));
    assert.ok(titles.includes("Hard-coded credential assignment in source"));
    // placeholder line and .env.example are skipped
    assert.equal(f.filter((x) => x.title.startsWith("Hard-coded")).length, 1);
    assert.equal(f.filter((x) => x.location === ".env.example").length, 0);
    // the raw secret is never stored
    assert.ok(!JSON.stringify(f).includes(awsKey));
    // triage persists across a rescan
    const aws = f.find((x) => x.title.startsWith("AWS"));
    triage(aws.id, "false-positive");
    await scanSecrets(name, { exec, log() {} });
    const again = getFindings().find((x) => x.id === aws.id);
    assert.equal(again.status, "false-positive");
    assert.equal(again.firstSeen, aws.firstSeen);
    // fixing the file drops the finding
    fs.writeFileSync(path.join(dir, "app.js"), "const k = 1;\n");
    await scanSecrets(name, { exec, log() {} });
    assert.equal(getFindings().some((x) => x.id === aws.id), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scanSecrets requires the repo to be pulled", async () => {
  await assert.rejects(scanSecrets("zz-not-pulled", { exec: async () => ({ stdout: "" }), log() {} }), /not pulled/);
});
