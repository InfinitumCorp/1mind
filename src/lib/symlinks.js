// Checkouts and deliverables are untrusted trees: a symlink committed to a repo, or planted by a
// build, can point at any file 1MIND can read (.env, the session token).
import fs from "node:fs";
import path from "node:path";

/**
 * True when anything on the way from `root` down to `target` is a symlink (or a Windows junction).
 * `root` itself may be one: the operator chose it. A path that does not exist has none.
 */
export function throughSymlink(root, target) {
  let at = path.resolve(root);
  for (const part of path.relative(at, path.resolve(target)).split(path.sep)) {
    if (!part) continue;
    at = path.join(at, part);
    try {
      if (fs.lstatSync(at).isSymbolicLink()) return true;
    } catch {
      return false; // nothing there, so the read that follows fails by itself
    }
  }
  return false;
}
