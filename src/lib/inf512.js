// inf512-v1 for 1MIND: 512-bit key material encryption of data at rest.
//
// Thin integration layer over the vendored reference library (third_party/inf512-v1,
// see third_party/UPSTREAM.md). GCM envelopes (base64-wrapped) seal everything 1MIND
// persists: store JSON files, the audit log, and secret files. There is no XTS surface
// here — every persisted artifact is a small record, not a sector-aligned volume.
//
// Master key: INF512_MASTER_KEY from the environment/.env, 64 random bytes as 128 hex
// chars or 44-byte base64. One key per installation. Generate: scripts/gen-master.mjs.
// Without a key nothing changes: values stay plaintext and we log exactly one warning.
import * as F from "../../third_party/inf512-v1/src/index.js";

const PRODUCT = "1mind";
let warnedNoKey = false;

function warnNoKey(context) {
  if (warnedNoKey) return;
  warnedNoKey = true;
  console.warn(`[inf512] ${context}: INF512_MASTER_KEY is not set, storing plaintext. Generate one with: node scripts/gen-master.mjs`);
}

/** 64-byte master from INF512_MASTER_KEY (hex or base64), or null when unset. Throws on a malformed value. */
export function masterKey(env = process.env) {
  const v = (env.INF512_MASTER_KEY || "").trim();
  if (!v) {
    warnNoKey("data at rest");
    return null;
  }
  let raw;
  if (/^[0-9a-fA-F]{128}$/.test(v)) {
    raw = Buffer.from(v, "hex");
  } else {
    // Accept padded/unpadded standard or URL-safe base64.
    let b64 = v.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
    b64 += "=".repeat((4 - (b64.length % 4)) % 4);
    raw = Buffer.from(b64, "base64");
  }
  if (raw.length !== 64) {
    throw new Error(
      `INF512_MASTER_KEY must decode to 64 bytes (128 hex chars or base64), got ${raw.length}. Generate one: node scripts/gen-master.mjs`);
  }
  return new Uint8Array(raw.buffer, raw.byteOffset, raw.length);
}

/** True while a master key is configured (used by tests and health views). */
export const enabled = () => masterKey() !== null;

/** True when `text` carries an INF5 envelope inside base64 (plaintext JSON never does). */
export function looksSealed(text) {
  const t = String(text ?? "").trim();
  if (!t || !/^[\dA-Za-z+/=_-]+$/.test(t)) return false; // JSON/whitespace disqualifies instantly
  try {
    F.parseHeader(new Uint8Array(Buffer.from(t, "base64")));
    return true;
  } catch {
    return false;
  }
}

/**
 * Seal a UTF-8 payload as a base64-wrapped inf512-v1 GCM envelope.
 * purpose: "records" (store files) | "audit" (one log line) | "secret" (token files).
 */
export function seal(master, purpose, id, utf8) {
  const info = F.infoString(PRODUCT, purpose, id);
  return Buffer.from(F.sealGcm(master, info, Buffer.from(utf8, "utf8"))).toString("base64");
}

/** Open a base64-wrapped envelope produced by seal(). Throws Inf5Error on any mismatch. */
export function open(master, purpose, id, sealed) {
  const env = new Uint8Array(Buffer.from(String(sealed).trim(), "base64"));
  return Buffer.from(F.openGcm(master, F.infoString(PRODUCT, purpose, id), env)).toString("utf8");
}

/** Decode-or-open a stored secret file's text; returns plaintext either way, or null when unrecoverable. */
export function readSecret(purpose, id, text, { who = id } = {}) {
  const m = masterKey();
  if (looksSealed(text)) {
    if (!m) {
      warnNoKey(`${who} is encrypted`);
      return null;
    }
    try {
      return open(m, purpose, id, text);
    } catch (e) {
      console.error(`[inf512] ${who}: authentication failed (${e.message}); ignoring stored value`);
      return null;
    }
  }
  return text.trim();
}

/** Write-path twin of readSecret: seals when a key is configured, else passes plaintext through. */
export function writeSecret(purpose, id, value) {
  const m = masterKey();
  return m ? seal(m, purpose, id, value) : value;
}

export { F };
