// Request-body helpers for the 1MIND server, split out so they can be tested directly.
// Malformed JSON and oversized bodies are client errors (400/413), not server errors.
export function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/** Reads the whole request body as a string; throws a 413 past 64 KiB. */
export async function readBody(req) {
  let s = "";
  for await (const c of req) {
    s += c;
    if (s.length > 65536) throw httpError(413, "body too large");
  }
  return s;
}

/** Parses the request body as JSON; {} when empty, 400 on malformed JSON. */
export async function readJson(req) {
  const s = await readBody(req);
  if (!s) return {};
  try {
    return JSON.parse(s);
  } catch {
    throw httpError(400, "request body is not valid JSON");
  }
}
