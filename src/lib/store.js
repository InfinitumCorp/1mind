// Tiny JSON-file persistence + append-only audit log. Single process, so writes are serialized per file.
// Writes are fsync'd before the atomic rename: on Windows/NTFS a crash between rename and flush otherwise
// leaves a file of NUL bytes (seen after an unexpected reboot on 2026-11-08).
import fs from "node:fs";
import path from "node:path";
import { DATA } from "../config.js";
import { masterKey, looksSealed as sealedText, seal as seal512, open as open512 } from "./inf512.js";

/** Legacy plaintext migrates to inf512-v1 on the next save; readable either way on load. */
export function load(name, fallback) {
  const f = path.join(DATA, name + ".json");
  let text;
  try {
    text = fs.readFileSync(f, "utf8");
  } catch {
    return structuredClone(fallback);
  }
  const m = masterKey();
  if (m && text.trim() && !text.trimStart().startsWith("{") && !text.trimStart().startsWith("[")) {
    // Sealed (base64) store: open it. Any other shape falls through to JSON.parse.
    try {
      text = open512(m, "records", name, text);
    } catch (e) {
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

export function save(name, value) {
  const f = path.join(DATA, name + ".json");
  const m = masterKey();
  // Whole-file envelope: legacy plaintext files migrate here on their next save.
  const body = m
    ? seal512(m, "records", name, JSON.stringify(value, null, 2))
    : JSON.stringify(value, null, 2);
  const tmp = f + ".tmp";
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, body);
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

/** Every state-changing action in 1MIND lands here. Each line is sealed individually. */
export function audit(action, detail = {}) {
  const entry = { ts: new Date().toISOString(), action, ...detail };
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
    fs.writeSync(fd, line + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return entry;
}

export function readAudit(limit = 200) {
  let text;
  try {
    text = fs.readFileSync(AUDIT, "utf8");
  } catch {
    return [];
  }
  const m = masterKey();
  const out = [];
  for (const line of text.split("\n")) {
    const l = line.replace(/\0/g, "").trim();
    if (!l) continue;
    let rec = l;
    if (m && !l.startsWith("{")) {
      // Sealed line: derive its id from the envelope itself by trying the stored ts.
      const opened = openSealedLine(m, l);
      if (!opened) continue; // torn or unauthentic line: skip, keep the rest
      rec = opened;
    }
    try {
      out.push(JSON.parse(rec));
    } catch {} // a line torn by a crash; skip it, keep the rest
  }
  return out.slice(-limit).reverse();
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
