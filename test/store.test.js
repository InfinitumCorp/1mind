import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DATA } from "../src/config.js";
import { load, save, audit, readAudit } from "../src/lib/store.js";
import { seal } from "../src/lib/inf512.js";

test("save/load round-trips and leaves no temp file", () => {
  save("_t_roundtrip", { a: [1, 2], b: "x" });
  assert.deepEqual(load("_t_roundtrip", null), { a: [1, 2], b: "x" });
  assert.equal(fs.existsSync(path.join(DATA, "_t_roundtrip.json.tmp")), false);
  fs.rmSync(path.join(DATA, "_t_roundtrip.json"));
});

test("a NUL-filled file (crash residue) is quarantined, not trusted", () => {
  const f = path.join(DATA, "_t_crash.json");
  fs.writeFileSync(f, Buffer.alloc(64));
  assert.deepEqual(load("_t_crash", []), []);
  assert.equal(fs.existsSync(f), false);
  const kept = fs.readdirSync(DATA).filter((n) => n.startsWith("_t_crash.json.corrupt-"));
  assert.equal(kept.length, 1);
  for (const n of kept) fs.rmSync(path.join(DATA, n));
});

test("readAudit skips a torn line and keeps the rest", () => {
  const before = readAudit(10000).length;
  audit("test.one");
  fs.appendFileSync(path.join(DATA, "audit.jsonl"), Buffer.alloc(20));
  fs.appendFileSync(path.join(DATA, "audit.jsonl"), "\n");
  audit("test.two");
  const after = readAudit(10000);
  assert.equal(after.length, before + 2);
  assert.equal(after[0].action, "test.two");
});

test("readAudit returns the newest entries from a large log, across read windows", () => {
  const f = path.join(DATA, "audit.jsonl");
  // Long multibyte entries, so a window starts mid-line (and mid-character) and has to widen.
  const line = (i) => JSON.stringify({ action: `bulk.${i}`, note: "é".repeat(1500) }) + "\n";
  fs.appendFileSync(f, Array.from({ length: 300 }, (_, i) => line(i)).join(""));
  const got = readAudit(50);
  assert.equal(got.length, 50);
  assert.deepEqual([got[0].action, got[49].action], ["bulk.299", "bulk.250"]);
  assert.ok(readAudit(100000).length >= 300);
});

test("readAudit returns newest first, honors limit, and audit returns the entry", () => {
  const a = audit("_t.order.one", { n: 1 });
  audit("_t.order.two", { n: 2 });
  assert.equal(a.action, "_t.order.one");
  assert.match(a.ts, /^\d{4}-\d{2}-\d{2}T/);
  const two = readAudit(2);
  assert.equal(two.length, 2);
  assert.equal(two[0].action, "_t.order.two");
  assert.equal(two[1].action, "_t.order.one");
});

test("a sealed store with no master key is left in place, never replaced by the fallback", () => {
  const saved = process.env.INF512_MASTER_KEY;
  delete process.env.INF512_MASTER_KEY;
  const f = path.join(DATA, "_t_nokey.json");
  const sealed = seal(new Uint8Array(crypto.randomBytes(64)), "records", "_t_nokey", '{"keep":true}');
  try {
    fs.writeFileSync(f, sealed);
    assert.throws(() => load("_t_nokey", {}), /_t_nokey\.json is encrypted.*INF512_MASTER_KEY/);
    assert.equal(fs.readFileSync(f, "utf8"), sealed);
    assert.deepEqual(fs.readdirSync(DATA).filter((n) => n.startsWith("_t_nokey.json.corrupt-")), []);
  } finally {
    if (saved !== undefined) process.env.INF512_MASTER_KEY = saved;
    fs.rmSync(f, { force: true });
  }
});

test("a wrong master key leaves sealed stores in place; damage under the right key is still quarantined", () => {
  const saved = process.env.INF512_MASTER_KEY;
  const right = crypto.randomBytes(64).toString("hex");
  const check = path.join(DATA, "inf512-keycheck");
  const f = path.join(DATA, "_t_wrongkey.json");
  const quarantined = () => fs.readdirSync(DATA).filter((n) => n.startsWith("_t_wrongkey.json.corrupt-"));
  const hadCheck = fs.existsSync(check) ? fs.readFileSync(check) : null;
  fs.rmSync(check, { force: true });
  try {
    process.env.INF512_MASTER_KEY = right;
    save("_t_wrongkey", { keep: true });
    const sealed = fs.readFileSync(f, "utf8");

    process.env.INF512_MASTER_KEY = crypto.randomBytes(64).toString("hex");
    assert.throws(() => load("_t_wrongkey", {}), /not the key.*_t_wrongkey\.json was left untouched/);
    assert.throws(() => save("_t_wrongkey", {}), /not the key/);
    assert.equal(fs.readFileSync(f, "utf8"), sealed);
    assert.deepEqual(quarantined(), []);

    process.env.INF512_MASTER_KEY = right;
    assert.deepEqual(load("_t_wrongkey", null), { keep: true });

    // An installation sealed before the check file existed gets it on its first successful load.
    fs.rmSync(check);
    load("_t_wrongkey", null);
    assert.equal(fs.existsSync(check), true);

    const bytes = Buffer.from(sealed, "base64");
    bytes[bytes.length - 1] ^= 1;
    fs.writeFileSync(f, bytes.toString("base64"));
    assert.deepEqual(load("_t_wrongkey", []), []);
    assert.equal(quarantined().length, 1);
  } finally {
    if (saved === undefined) delete process.env.INF512_MASTER_KEY;
    else process.env.INF512_MASTER_KEY = saved;
    for (const n of quarantined()) fs.rmSync(path.join(DATA, n));
    fs.rmSync(f, { force: true });
    fs.rmSync(check, { force: true });
    if (hadCheck) fs.writeFileSync(check, hadCheck);
  }
});

test("a store that exists but cannot be read is an error, never the fallback", () => {
  const f = path.join(DATA, "_t_unreadable.json");
  // A directory in the file's place fails to read on every platform, root included.
  fs.mkdirSync(f);
  try {
    assert.throws(() => load("_t_unreadable", {}), /_t_unreadable\.json could not be read \(EISDIR\)/);
    assert.equal(fs.statSync(f).isDirectory(), true);
    assert.deepEqual(load("_t_never_written", { a: 1 }), { a: 1 });
  } finally {
    fs.rmdirSync(f);
  }
});

test("a store without read permission is not read as empty", { skip: process.platform === "win32" || process.getuid?.() === 0 ? "needs POSIX permissions and a non-root user" : false }, () => {
  save("_t_noperm", { keep: true });
  const f = path.join(DATA, "_t_noperm.json");
  try {
    fs.chmodSync(f, 0o000);
    assert.throws(() => load("_t_noperm", {}), /could not be read \(EACCES\)/);
    fs.chmodSync(f, 0o600);
    assert.deepEqual(load("_t_noperm", null), { keep: true });
  } finally {
    fs.rmSync(f, { force: true });
  }
});

/** Makes fs.writeSync take only half of what it is given, as a nearly full disk can. */
function shortWrites(t) {
  const real = fs.writeSync;
  t.mock.method(fs, "writeSync", (fd, data) => {
    const buf = Buffer.from(data);
    return real(fd, buf, 0, Math.ceil(buf.length / 2));
  });
}

test("a short write does not truncate a saved store", (t) => {
  const value = { records: "x".repeat(4000) };
  shortWrites(t);
  save("_t_short", value);
  t.mock.restoreAll();
  assert.deepEqual(load("_t_short", null), value);
  fs.rmSync(path.join(DATA, "_t_short.json"));
});

test("a short write does not tear an audit entry", (t) => {
  shortWrites(t);
  audit("test.short", { note: "y".repeat(4000) });
  t.mock.restoreAll();
  const [last] = readAudit(1);
  assert.equal(last.action, "test.short");
  assert.equal(last.note.length, 4000);
});
