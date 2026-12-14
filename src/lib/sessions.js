// Sessions that were signed out before they expired. The cookie is a signed value the server does not
// otherwise remember, so without this list a copy of it would keep working after sign-out.
import { load, save } from "./store.js";

const NAME = "revoked-sessions";
let revoked = null; // session mac -> expiry (seconds)

const list = () => (revoked ??= new Map(Object.entries(load(NAME, {}) || {})));

export const isRevoked = (mac) => list().has(mac);

/** Remembers `mac` until the session would have expired anyway. */
export function revokeSession(mac, exp) {
  const all = list();
  all.set(mac, Number(exp));
  const now = Date.now() / 1000;
  for (const [k, until] of all) if (!(until >= now)) all.delete(k);
  save(NAME, Object.fromEntries(all));
}
