// HTTP request-body helpers, extracted from server.js (they were briefly inlined there).
// Keep behavior identical: 64 KiB cap, JSON parse-or-empty-object, status-carrying errors.

/** Reads and returns the request body as a UTF-8 string (max 64 KiB). */
export async function body(req) {
  let s = "";
  for await (const c of req) {
    s += c;
    if (s.length > 65536) throw new Error("body too large");
  }
  return s;
}

/** Reads the request body and parses it as JSON; an empty body parses to {}. */
export async function readJson(req) {
  const s = await body(req);
  return s ? JSON.parse(s) : {};
}

/** An Error carrying an HTTP status, for the route error handler to map. */
export function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}
