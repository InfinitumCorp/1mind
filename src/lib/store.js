// Tiny JSON-file persistence + append-only audit log. Single process, so writes are serialized per file.
// Writes are fsync'd before the atomic rename: on Windows/NTFS a crash between rename and flush otherwise
// leaves a file of NUL bytes (seen after an unexpected reboot on 2026-11-08).
import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { DATA } from "../config.js";
import { masterKey, looksSealed as sealedText, seal as seal512, open as open512 } from "./inf512.js";

/** Legacy plaintext migrates to inf512-v1 on the next save; readable either way on load. */
export function load(name, fallback) {
  const f = path.join(DATA, name + ".json");
  let text;
  try {
    text = fs.readFileSync(f, "utf8");
  } catch (e) {
    // Only a store that was never written is empty. Returning the fallback for one that is there
    // but unreadable (permissions, I/O error) would let the next save replace it.
    if (e.code === "ENOENT") return structuredClone(fallback);
    throw new Error(`${name}.json could not be read (${e.code}); the file was left untouched`, { cause: e });
  }
  const m = masterKey();
  // A sealed store without its key is not damage. Quarantining it would let the next save put the
  // fallback in its place, and restoring the key would not bring the records back.
  if (!m && sealedText(text)) {
    throw new Error(`${name}.json is encrypted and INF512_MASTER_KEY is not set; restore the key (the file was left untouched)`);
  }
  if (m && text.trim() && !text.trimStart().startsWith("{") && !text.trimStart().startsWith("[")) {
    // Sealed (base64) store: open it. Any other shape falls through to JSON.parse.
    try {
      text = open512(m, "records", name, text);
      markKey(m);
    } catch (e) {
      // Another key is not damage either: leave the file for the right one.
      if (sealedText(text) && keyState(m) === "wrong") throw wrongKey(`${name}.json`);
      console.error(`[store] ${name}.json failed inf512 authentication (${e.message}); treating as lost`);
      quarantine(f, name);
      return structuredClone(fallback);
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    // Keep the damaged file for inspection rather than silently overwriting it on the next save.
    quarantine(f, name);
    return structuredClone(fallback);
  }
}

function quarantine(f, name) {
  const bad = `${f}.corrupt-${Date.now()}`;
  try {
    fs.renameSync(f, bad);
  } catch {}
  console.error(`[store] ${name}.json was unreadable; moved to ${path.basename(bad)} and starting fresh`);
}

// A known value sealed with the installation's key, so another key can be told from a damaged store.
const KEY_CHECK = path.join(DATA, "inf512-keycheck");

/** "ok" | "wrong" | "none" (not written yet, or itself unreadable). */
function keyState(m) {
  let text;
  try {
    text = fs.readFileSync(KEY_CHECK, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return "none";
    throw e;
  }
  if (!sealedText(text)) return "none";
  try {
    open512(m, "records", "_keycheck", text);
    return "ok";
  } catch {
    return "wrong";
  }
}

function markKey(m) {
  if (keyState(m) === "none") writeAtomic(KEY_CHECK, seal512(m, "records", "_keycheck", "1mind"));
}

const wrongKey = (file) => new Error(
  `INF512_MASTER_KEY is not the key this data directory was sealed with; restore it (${file} was left untouched)`);

export function save(name, value) {
  const f = path.join(DATA, name + ".json");
  const m = masterKey();
  if (m && keyState(m) === "wrong") throw wrongKey(`${name}.json`);
  // Whole-file envelope: legacy plaintext files migrate here on their next save.
  const body = m
    ? seal512(m, "records", name, JSON.stringify(value, null, 2))
    : JSON.stringify(value, null, 2);
  writeAtomic(f, body);
  if (m) markKey(m);
}

function writeAtomic(f, body) {
  const tmp = f + ".tmp";
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, body); // writeSync may take only part of it
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, f);
}

const AUDIT = path.join(DATA, "audit.jsonl");

// Optional geo annotation. The default leaves every audit record unchanged.
let annotate = () => null;
export function setAuditAnnotator(fn) {
  annotate = typeof fn === "function" ? fn : () => null;
}

// Who is acting. Follows the async chain, so a job's end is attributed to whoever started it.
const actor = new AsyncLocalStorage();

/** Runs `fn` with every audit record it causes, now or later, marked as this person's (`by`). */
export const actingAs = (cid, fn) => actor.run(cid, fn);

/** Every state-changing action in 1MIND lands here. Each line is sealed individually. */
export function audit(action, detail = {}) {
  const entry = { ts: new Date().toISOString(), action, ...detail };
  const by = actor.getStore();
  if (by) entry.by = by;
  try {
    const geo = annotate(detail);
    if (geo && typeof geo === "object") entry.geo = geo;
  } catch (e) {
    console.error(`[geo] annotation skipped: ${e.message}`);
  }
  const m = masterKey();
  // Per-line envelope bound to the record's timestamp; legacy plaintext lines still read back.
  const body = JSON.stringify(entry);
  const line = m ? `${entry.ts}|${seal512(m, "audit", entry.ts, body)}` : body;
  const fd = fs.openSync(AUDIT, "a");
  try {
    fs.writeFileSync(fd, line + "\n"); // all of it, unlike writeSync
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return entry;
}

/**
 * The newest `limit` audit entries, newest first. Reads from the end of the file: the log only
 * grows, and the console asks for it every few seconds.
 */
export function readAudit(limit = 200) {
  let fd;
  try {
    fd = fs.openSync(AUDIT, "r");
  } catch {
    return [];
  }
  const m = masterKey();
  try {
    const size = fs.fstatSync(fd).size;
    for (let want = Math.max(1, limit) * 400; ; want *= 4) {
      const start = Math.max(0, size - want);
      const buf = Buffer.alloc(size - start);
      const n = fs.readSync(fd, buf, 0, buf.length, start);
      const lines = buf.toString("utf8", 0, n).split("\n");
      if (start > 0) lines.shift(); // probably cut mid-entry
      const out = [];
      for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
        const l = lines[i].replace(/\0/g, "").trim();
        if (!l) continue;
        let rec = l;
        if (m && !l.startsWith("{")) {
          const opened = openSealedLine(m, l);
          if (!opened) continue; // torn or unauthentic line: skip, keep the rest
          rec = opened;
        }
        try {
          out.push(JSON.parse(rec));
        } catch {} // a line torn by a crash; skip it, keep the rest
      }
      if (out.length >= limit || start === 0) return out;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * A sealed audit line is base64(INF5 envelope). Its info id is the entry's `ts`, which only
 * exists inside the ciphertext — but GCM AAD binds the id, so we must know it before opening.
 * To stay O(1) per line without side metadata, sealed lines carry a plaintext prefix:
 *   <ts>|<base64 envelope>
 * Lines written by older 1MIND versions (pure JSON) never reach this path.
 */
function openSealedLine(m, l) {
  const bar = l.indexOf("|");
  if (bar < 0 || !sealedText(l.slice(bar + 1))) return null;
  const ts = l.slice(0, bar);
  try {
    return open512(m, "audit", ts, l.slice(bar + 1));
  } catch {
    console.error(`[store] an audit line failed inf512 authentication; skipping it`);
    return null;
  }
}
