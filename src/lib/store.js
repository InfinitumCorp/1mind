// Tiny JSON-file persistence + append-only audit log. Single process, so writes are serialized per file.
// Writes are fsync'd before the atomic rename: on Windows/NTFS a crash between rename and flush otherwise
// leaves a file of NUL bytes (seen after an unexpected reboot on 2026-11-08).
import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { DATA } from "../config.js";

export function load(name, fallback) {
  const f = path.join(DATA, name + ".json");
  let text;
  try {
    text = fs.readFileSync(f, "utf8");
  } catch {
    return structuredClone(fallback);
  }
  try {
    return JSON.parse(text);
  } catch {
    // Keep the damaged file for inspection rather than silently overwriting it on the next save.
    const bad = `${f}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(f, bad);
    } catch {}
    console.error(`[store] ${name}.json was unreadable; moved to ${path.basename(bad)} and starting fresh`);
    return structuredClone(fallback);
  }
}

export function save(name, value) {
  const f = path.join(DATA, name + ".json");
  const tmp = f + ".tmp";
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, JSON.stringify(value, null, 2));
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

/** Every state-changing action in 1MIND lands here. */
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
  const fd = fs.openSync(AUDIT, "a");
  try {
    fs.writeSync(fd, JSON.stringify(entry) + "\n");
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
        try {
          out.push(JSON.parse(l));
        } catch {} // a line torn by a crash; skip it, keep the rest
      }
      if (out.length >= limit || start === 0) return out;
    }
  } finally {
    fs.closeSync(fd);
  }
}
