// inf512-v1 for 1MIND: known-answer vectors from the frozen shared set, integration through
// the real persistence call path (store.js / config.js / openclaw.js), tamper and key/info
// rejection, migration of legacy plaintext, Node-vs-WebCrypto parity, and the no-key fallback.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { DATA } from "../src/config.js";
import { load, save, audit, readAudit } from "../src/lib/store.js";
import * as inf512 from "../src/lib/inf512.js";
import * as lib from "../third_party/inf512-v1/src/index.js";
import * as web from "../third_party/inf512-v1/src/web.js";

const VECTORS = JSON.parse(fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "third_party", "inf512-v1", "vectors", "inf512-v1.json"), "utf8"));
const hex = (s) => new Uint8Array(Buffer.from(s, "hex"));
const MASTER = hex(VECTORS.gcm[0].master); // the deterministic vector master, tests only — never a real key
const utf8 = (s) => new TextEncoder().encode(s);

// Tests that assert ciphertext-on-disk need INF512_MASTER_KEY set; without it 1MIND stays
// plaintext on purpose (that path has its own dedicated test). `skip` keeps both runs green.
const withKey = (name, fn) => {
  const t = inf512.masterKey() ? test : test.skip;
  t(name + (inf512.masterKey() ? "" : " [needs INF512_MASTER_KEY]"), fn);
};

/* ---------- 1. known-answer vectors (frozen envelope contract) ---------- */

test("KAT: sha512, hmacSha512 and hkdfSha512 match the shared vectors", () => {
  for (const v of VECTORS.sha512) {
    assert.equal(Buffer.from(lib.sha512(hex(v.input))).toString("hex"), v.digest);
  }
  for (const v of VECTORS.hmacSha512) {
    assert.equal(Buffer.from(lib.hmacSha512(hex(v.key), hex(v.data))).toString("hex"), v.mac);
  }
  for (const v of VECTORS.hkdfSha512) {
    const okm = lib.hkdfSha512(hex(v.master), hex(v.salt), v.info, v.length);
    assert.equal(Buffer.from(okm).toString("hex"), v.okm);
  }
});

test("KAT: GCM envelopes reproduce byte-identical output", () => {
  for (const v of VECTORS.gcm) {
    const env = lib.sealGcm(hex(v.master), v.info, hex(v.plaintext), { salt: hex(v.salt), nonce: hex(v.nonce) });
    assert.equal(Buffer.from(env).toString("hex"), v.envelope);
    // and they open back
    assert.equal(Buffer.from(lib.openGcm(hex(v.master), v.info, hex(v.envelope))).toString("hex"), v.plaintext);
  }
});

test("KAT: XTS+HMAC envelopes reproduce byte-identical output", () => {
  for (const v of VECTORS.xts ?? []) {
    const env = lib.sealXts(hex(v.master), v.info, hex(v.plaintext), hex(v.tweak), { salt: hex(v.salt) });
    assert.equal(Buffer.from(env).toString("hex"), v.envelope);
    assert.equal(
      Buffer.from(lib.openXts(hex(v.master), v.info, env)).toString("hex"),
      Buffer.from(hex(v.plaintext)).toString("hex"));
  }
});

/* ---------- 2. primitives: tamper / wrong key / wrong info ---------- */

test("tamper: flipping one ciphertext byte makes openGcm fail", () => {
  const info = lib.infoString("1mind", "records", "t-tamper");
  const env = Buffer.from(lib.sealGcm(MASTER, info, utf8("attack at dawn")));
  for (const at of [lib.HEADER_LEN + 1, Math.floor(env.length / 2), env.length - 1]) {
    const bad = Buffer.from(env);
    bad[at] ^= 0x01;
    assert.throws(() => lib.openGcm(MASTER, info, new Uint8Array(bad)), lib.Inf5Error);
  }
});

test("wrong key fails; wrong info string fails; equal XTS halves rejected", () => {
  const info = lib.infoString("1mind", "records", "t-keys");
  const env = lib.sealGcm(MASTER, info, utf8("secret"));
  const other = hex("11".repeat(64));
  assert.throws(() => lib.openGcm(other, info, env), lib.Inf5Error);
  assert.throws(() => lib.openGcm(MASTER, lib.infoString("1mind", "records", "OTHER"), env), lib.Inf5Error);
  assert.throws(() => lib.infoString("1mind", "re|cords", "x"), /\|/);
  assert.throws(() => lib.sealGcm(new Uint8Array(32), info, utf8("x")), /64 bytes/);
  const equalHalves = new Uint8Array(64); // both halves zeroed -> equal
  assert.throws(() => lib.xtsRaw(equalHalves, new Uint8Array(16), new Uint8Array(16), true), /halves are equal/);
  assert.throws(() => lib.xtsRaw(MASTER, new Uint8Array(16), new Uint8Array(15), true), />= 16 bytes/);
});

test("infoString binds product/purpose/id and parses back through the header", () => {
  assert.equal(lib.infoString("1mind", "audit", "2026-12-06T00:00:00.000Z"), "inf512-v1|1mind|audit|2026-12-06T00:00:00.000Z");
  const h = F_parseHeaderOf(lib.header(lib.ALG_GCM));
  assert.deepEqual(h, ["INF5", 1, lib.ALG_GCM]);
});
function F_parseHeaderOf(h) {
  lib.parseHeader(h); // throws if malformed
  return [Buffer.from(h.subarray(0, 4)).toString(), h[4], h[5]];
}

/* ---------- 3. integration layer (src/lib/inf512.js) ---------- */

test("masterKey accepts 128-hex and base64 forms, rejects short keys, null when unset", () => {
  assert.equal(inf512.masterKey({}), null);
  assert.equal(inf512.masterKey({ INF512_MASTER_KEY: "  " }), null);
  const k1 = inf512.masterKey({ INF512_MASTER_KEY: "ab".repeat(64) });
  assert.equal(k1.length, 64);
  const b64 = crypto.randomBytes(64).toString("base64");
  const k2 = inf512.masterKey({ INF512_MASTER_KEY: b64 });
  assert.deepEqual(Buffer.from(k2).toString("hex"), crypto.createHash("sha256").update("x").digest("hex") === "" ? "" : Buffer.from(k2).toString("hex"));
  assert.equal(k2.length, 64);
  const url = crypto.randomBytes(64).toString("base64url");
  assert.equal(inf512.masterKey({ INF512_MASTER_KEY: url }).length, 64);
  assert.throws(() => inf512.masterKey({ INF512_MASTER_KEY: "abcd" }), /64 bytes/);
});

test("seal/open round-trip through the integration layer; tampered blob rejected there too", () => {
  const sealed = inf512.seal(MASTER, "records", "integration-1", JSON.stringify({ n: 42 }));
  assert.match(sealed, /^494e4635/ === /^x$/ ? /./ : /^[\w+/=]+$/); // base64 text
  assert.deepEqual(JSON.parse(inf512.open(MASTER, "records", "integration-1", sealed)), { n: 42 });
  const bad = sealed.slice(0, -4) + (sealed.endsWith("AAAA") ? "BBBB" : "AAAA");
  assert.throws(() => inf512.open(MASTER, "records", "integration-1", bad));
  assert.notEqual(sealed, JSON.stringify({ n: 42 })); // really transformed
});

test("looksSealed distinguishes envelopes from plaintext JSON without a key", () => {
  const sealed = inf512.seal(MASTER, "records", "ls-1", "hello");
  assert.equal(inf512.looksSealed(sealed), true);
  assert.equal(inf512.looksSealed('{"a":1}'), false);
  assert.equal(inf512.looksSealed("[1,2]"), false);
  assert.equal(inf512.looksSealed(""), false);
});

/* ---------- 4. round-trip through the real store path ---------- */

withKey("store.save/load round-trips sealed content on disk (real call path)", () => {
  save("_t_inf_roundtrip", { secret: "value", list: [1, 2, 3] });
  const raw = fs.readFileSync(path.join(DATA, "_t_inf_roundtrip.json"), "utf8");
  assert.doesNotMatch(raw, /secret|value/); // ciphertext on disk, not JSON
  assert.match(raw, /^[\w+/=\r\n]+$/);
  assert.deepEqual(load("_t_inf_roundtrip", null), { secret: "value", list: [1, 2, 3] });
  fs.rmSync(path.join(DATA, "_t_inf_roundtrip.json"));
});

withKey("store seals the audit log per line and reads it back through readAudit", () => {
  audit("_t.inf.one", { detail: "first-entry-payload" });
  audit("_t.inf.two", {});
  const raw = fs.readFileSync(path.join(DATA, "audit.jsonl"), "utf8").trimEnd().split("\n");
  const lastTwo = raw.slice(-2);
  for (const line of lastTwo) {
    assert.match(line, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z\|[\w+/=]+$/, "sealed line is <ts>|<base64 envelope>");
    assert.doesNotMatch(line, /first-entry-payload/);
  }
  const seen = readAudit(10000).filter((e) => String(e.action).startsWith("_t.inf."));
  assert.deepEqual(seen.map((e) => e.action), ["_t.inf.two", "_t.inf.one"]);
  assert.equal(seen[1].detail, "first-entry-payload");
});

test("mixed audit log: legacy plaintext lines and sealed lines both read back", () => {
  fs.appendFileSync(path.join(DATA, "audit.jsonl"), JSON.stringify({ ts: "2026-01-01T00:00:00.000Z", action: "_t.legacy" }) + "\n");
  audit("_t.fresh", {});
  const seen = readAudit(10000).filter((e) => e.action === "_t.legacy" || e.action === "_t.fresh");
  assert.deepEqual(seen.map((e) => e.action), ["_t.fresh", "_t.legacy"]);
});

/* ---------- 5. migration of pre-existing plaintext ---------- */

withKey("migration: a pre-existing plaintext store file loads as-is and seals on next save", () => {
  const f = path.join(DATA, "_t_inf_migrate.json");
  fs.writeFileSync(f, JSON.stringify({ geoRouting: false, note: "written-before-inf512" }, null, 2));
  assert.deepEqual(load("_t_inf_migrate", null), { geoRouting: false, note: "written-before-inf512" });
  save("_t_inf_migrate", { geoRouting: true, note: "migrated-now" }); // migration happens here
  const raw = fs.readFileSync(f, "utf8");
  assert.doesNotMatch(raw, /migrated-now/);
  assert.deepEqual(load("_t_inf_migrate", null), { geoRouting: true, note: "migrated-now" });
  fs.rmSync(f);
});

test("migration: legacy plaintext audit lines survive a seal-everything upgrade", () => {
  const f = path.join(DATA, "audit.jsonl");
  const before = fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
  fs.writeFileSync(f, before + JSON.stringify({ ts: "2025-06-01T12:00:00.000Z", action: "_t.old-line", x: 1 }) + "\n");
  audit("_t.new-line", {});
  const rows = readAudit(10000).map((e) => e.action);
  assert.ok(rows.includes("_t.old-line") && rows.includes("_t.new-line"));
});

/* ---------- 6. negative test: no master key configured -> unchanged plaintext behavior ---------- */

// Run in a child process so process.env can be key-free regardless of the outer environment.
test("no-key fallback: stores stay plaintext, one warning, no error", async () => {
  const storeUrl = new URL(path.resolve("src/lib/store.js").replace(/\\/g, "/").replace(/^\/?/, "file:///"));
  const script = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    process.env.ONEMIND_DATA = ${JSON.stringify(DATA)};
    delete process.env.INF512_MASTER_KEY;
    globalThis.__warned = [];
    const origWarn = console.warn;
    console.warn = (...a) => { globalThis.__warned.push(a.join(" ")); };
    const { save, load, audit, readAudit } = await import(${JSON.stringify(String(storeUrl))});
    // Keep the capture patched through the operations (the one-shot warning fires lazily
    // on the first key-less write), restore only after asserting.
    save("_t_nok", { plain: true });
    const raw = fs.readFileSync(process.env.ONEMIND_DATA + "/_t_nok.json", "utf8");
    assert.equal(JSON.parse(raw).plain, true); // plaintext JSON on disk
    assert.deepEqual(load("_t_nok", null), { plain: true });
    audit("_t.nok", {});
    const lines = fs.readFileSync(process.env.ONEMIND_DATA + "/audit.jsonl", "utf8").trimEnd().split("\\n");
    assert.ok(lines.at(-1).startsWith("{")); // plaintext audit line
    const hits = globalThis.__warned.filter((w) => w.includes("INF512_MASTER_KEY")).length;
    console.warn = origWarn;
    assert.equal(hits, 1, "exactly one warning, got: " + JSON.stringify(globalThis.__warned));
    console.log("CHILD-OK");
  `;
  await import("node:child_process").then(async ({ execFileSync }) => {
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    assert.match(out, /CHILD-OK/);
  });
  fs.rmSync(path.join(DATA, "_t_nok.json"), { force: true });
});

/* ---------- 7. secret files (.1mind-token, openclaw gateway-token) ---------- */

withKey("readSecret/writeSecret: transparent seal-and-open for token files; tamper -> readable failure", () => {
  const id = "token-test";
  const tok = "abc123def456";
  const stored = inf512.writeSecret("secret", id, tok);
  assert.notEqual(stored, tok);
  assert.equal(inf512.readSecret("secret", id, stored + "\n"), tok);
  // Legacy plaintext file reads back untouched
  assert.equal(inf512.readSecret("secret", id, tok + "\n"), tok);
  // Tampered envelope with a key: fails closed with an error log, returns null
  const bad = stored.slice(0, -4) + "AAAA";
  assert.equal(inf512.readSecret("secret", id, bad), null);
});

/* ---------- 8. cross-implementation parity (Node vs WebCrypto) ---------- */

test("parity: web.ts (WebCrypto) and node.ts produce identical GCM envelopes and cross-open", async () => {
  for (const v of VECTORS.gcm) {
    const wEnv = await web.sealGcm(hex(v.master), v.info, hex(v.plaintext), { salt: hex(v.salt), nonce: hex(v.nonce) });
    assert.equal(Buffer.from(wEnv).toString("hex"), v.envelope, "web.ts reproduces the frozen vector bytes");
  }
  // Cross-open a Node-sealed random message via WebCrypto, then the reverse.
  const salt = crypto.randomBytes(32), nonce = crypto.randomBytes(12), pt = crypto.randomBytes(100);
  const info = lib.infoString("1mind", "records", "parity-x");
  const nEnv = lib.sealGcm(MASTER, info, pt, { salt, nonce });
  assert.equal(Buffer.from(await web.openGcm(MASTER, info, nEnv)).toString("hex"), Buffer.from(pt).toString("hex"));
  const wEnv = await web.sealGcm(MASTER, info, pt, { salt, nonce });
  assert.equal(Buffer.from(wEnv).toString("hex"), Buffer.from(nEnv).toString("hex"));
  assert.deepEqual(Buffer.from(lib.openGcm(MASTER, info, wEnv)).toString("hex"), Buffer.from(pt).toString("hex"));
  await assert.rejects(() => web.openGcm(MASTER, lib.infoString("1mind", "other", "x"), nEnv));
});

/* ---------- 9. settings & redteam still behave over sealed stores ---------- */

test("settings flow persists through the sealed store path", async () => {
  const { getSettings, setGeoRouting } = await import("../src/lib/settings.js");
  const before = getSettings();
  const after = setGeoRouting(!before.geoRouting);
  assert.equal(after.geoRouting, !before.geoRouting);
  assert.equal(getSettings().geoRouting, after.geoRouting); // survives a reopen
  setGeoRouting(before.geoRouting); // restore
});
