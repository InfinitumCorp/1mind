// Signed, expiring links for the preview origin. That origin has no sign-in (the console's
// cookie is for another host), so the link itself is the permission: it names one deliverable
// and stops working at its expiry. The token is a path segment, so a page's relative links
// (scripts, styles, sub-pages) carry it along.
import crypto from "node:crypto";

const PREFIX = "_p";

const mac = (secret, dir, exp) => crypto.createHmac("sha256", secret).update(`1mind-preview-v1|${exp}|${dir}`).digest("base64url");

/** Path on the preview origin that opens `dir` for `ttlSeconds`. */
export function previewPath(secret, dir, ttlSeconds, now = Date.now()) {
  const exp = Math.floor(now / 1000) + ttlSeconds;
  return `/${PREFIX}/${exp}.${mac(secret, dir, exp)}/${encodeURIComponent(dir)}/`;
}

/** Splits a preview request path into its token and the rest, or null if it carries no token. */
export function splitPreviewPath(pathname) {
  const m = pathname.match(/^\/_p\/(\d{1,12})\.([\w-]{43})\/(.*)$/s);
  return m ? { exp: Number(m[1]), mac: m[2], rest: m[3] } : null;
}

/** True if the token was signed for `dir` and has not expired. */
export function previewAllows(secret, token, dir, now = Date.now()) {
  if (!token || token.exp <= now / 1000) return false;
  const want = Buffer.from(mac(secret, dir, token.exp));
  const got = Buffer.from(token.mac);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
