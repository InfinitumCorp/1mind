// Sandboxed workspace: every path the model supplies is untrusted and is
// confined to the workspace root before any read or write.
import fs from "node:fs/promises";
import path from "node:path";

const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 60;
// Conjure's own metadata files. They are written by the engine (the forge loop is blocked from
// touching them), so they never count against the user file cap: filling the workspace to MAX_FILES
// with real deliverables must not make the manifest write fail.
const RESERVED = new Set(["conjure.json", "transcript.jsonl"]);
// Windows opens these as devices in any folder and with any extension ("nul.txt" discards what is
// written, "con.js" is the console), and drops a trailing dot or space from a name.
const WIN_DEVICE = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\..*)?$/i;

export class Workspace {
  constructor(root) {
    this.root = path.resolve(root);
  }

  async init() {
    await fs.mkdir(this.root, { recursive: true });
    return this;
  }

  resolve(relPath) {
    if (typeof relPath !== "string" || relPath.trim() === "") {
      throw new WorkspaceError("path must be a non-empty string");
    }
    // Reject Windows separators on every host so a model path cannot hide as a literal filename.
    if (relPath.includes("\\")) throw new WorkspaceError(`path escapes the workspace: ${relPath}`);
    // On NTFS "name:stream" writes into the file "name", sidestepping checks on the name.
    if (relPath.includes(":")) throw new WorkspaceError(`path must not contain ":": ${relPath}`);
    // Characters Windows refuses in a file name: a deliverable written on Linux with one of
    // these can't be unzipped on Windows (and on a Windows host the write fails as a raw fs error).
    if (/[<>"|?*\x00-\x1f]/.test(relPath)) {
      throw new WorkspaceError(`path is not a valid file name on Windows: ${JSON.stringify(relPath)}`);
    }
    // Checked on every host: deliverables are zipped and opened on Windows too.
    for (const seg of relPath.split("/")) {
      if (seg === "" || seg === "." || seg === "..") continue;
      if (WIN_DEVICE.test(seg) || /[. ]$/.test(seg)) {
        throw new WorkspaceError(`path is not a valid file name on Windows: ${relPath}`);
      }
    }
    const target = path.resolve(this.root, relPath);
    const rel = path.relative(this.root, target);
    if (rel === "" || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
      throw new WorkspaceError(`path escapes the workspace: ${relPath}`);
    }
    return target;
  }

  async write(relPath, contents) {
    if (typeof contents !== "string") throw new WorkspaceError("contents must be a string");
    if (Buffer.byteLength(contents) > MAX_FILE_BYTES) {
      throw new WorkspaceError(`file too large (max ${MAX_FILE_BYTES} bytes)`);
    }
    const target = this.resolve(relPath);
    const existing = await this.list();
    const rel = this.rel(target);
    // Only Conjure's own root manifest is exempt: the forge loop is blocked from writing it, so
    // exempting the exact root name cannot be used by the model to dodge the file cap.
    const reserved = RESERVED.has(rel);
    if (!existing.includes(rel) && !reserved && existing.length >= MAX_FILES) {
      throw new WorkspaceError(`too many files (max ${MAX_FILES})`);
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, "utf8");
    return rel;
  }

  async read(relPath) {
    return fs.readFile(this.resolve(relPath), "utf8");
  }

  /** Every file's bytes except those in `skip`, for restore(). */
  async snapshot(skip = new Set()) {
    const files = new Map();
    for (const f of await this.list()) if (!skip.has(f)) files.set(f, await fs.readFile(path.join(this.root, f)));
    return files;
  }

  /** Puts the workspace back to a snapshot(): rewrites what changed, deletes what was added. */
  async restore(files, skip = new Set()) {
    // Delete first: a new folder may sit where a file has to come back.
    for (const f of await this.list()) {
      if (skip.has(f) || files.has(f)) continue;
      await fs.rm(path.join(this.root, f), { force: true });
      for (let d = path.dirname(path.join(this.root, f)); d !== this.root; d = path.dirname(d)) {
        try {
          await fs.rmdir(d); // only succeeds when empty
        } catch {
          break;
        }
      }
    }
    for (const [f, data] of files) {
      const full = path.join(this.root, f);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, data);
    }
  }

  async list() {
    const out = [];
    const walk = async (dir) => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) await walk(full);
        else out.push(this.rel(full));
      }
    };
    await walk(this.root);
    return out.sort();
  }

  rel(full) {
    return path.relative(this.root, full).split(path.sep).join("/");
  }
}

export class WorkspaceError extends Error {}
