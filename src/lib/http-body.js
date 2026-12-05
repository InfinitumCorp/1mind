// Request-body helpers for the 1MIND server, split out so they can be tested directly.
// Malformed JSON and oversized bodies are client errors (400/413), not server errors.
import { StringDecoder } from "node:string_decoder";

const MAX_BYTES = 65536;

export function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/**
 * Reads the whole request body as a string; throws a 413 past 64 KiB of raw bytes.
 * Body→string via StringDecoder so a multibyte UTF-8 character split across TCP chunks is
 * reassembled instead of being corrupted into U+FFFD by per-chunk Buffer.toString().
 */
export async function readBody(req) {
  const decoder = new StringDecoder("utf8");
  let bytes = 0;
  const parts = [];
  for await (const chunk of req) {
    bytes += chunk.length; // raw bytes on the wire, not UTF-16 code units
    if (bytes > MAX_BYTES) throw httpError(413, "body too large");
    parts.push(decoder.write(chunk));
  }
  parts.push(decoder.end());
  return parts.join("");
}

/**
 * Parses the request body as JSON; {} when empty or when the body is not a JSON
 * object (null, a number, a string, an array). 400 only when the JSON itself is
 * malformed. Treating non-objects as {} keeps handlers from crashing on them.
 */
export async function readJson(req) {
  const s = await readBody(req);
  if (!s || !s.trim()) return {};
  let value;
  try {
    value = JSON.parse(s);
  } catch {
    throw httpError(400, "request body is not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value;
}
