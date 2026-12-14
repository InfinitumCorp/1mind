// A symlink committed to a repo, or planted by a build, must not lead 1MIND to a file outside its tree.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanSecrets, getFindings } from "../src/lib/redteam.js";
import { repoDir } from "../src/lib/github.js";
import { Workspace, WorkspaceError } from "../src/conjure/workspace.js";
import { zipDeliverable } from "../src/conjure/zip.js";

// Windows needs Developer Mode or admin rights to create file symlinks.
const skip = process.platform === "win32" && "file symlinks need extra rights on Windows";
// Assembled at run time so this file does not trip a secret scanner itself.
const KEY = `k = ${"sk-"}${"a1B2c3D4".repeat(6)}`;

function outside() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "1mind-outside-"));
  fs.writeFileSync(path.join(dir, "private.txt"), KEY);
  return dir;
}

test("the secret scan does not read through a symlink", { skip }, async () => {
  const name = `zz-symlink-test-${process.pid}`;
  const dir = repoDir(name);
  const out = outside();
  try {
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(dir, "own.js"), KEY);
    fs.symlinkSync(path.join(out, "private.txt"), path.join(dir, "file-link.js"));
    fs.symlinkSync(out, path.join(dir, "dir-link"));
    const ctx = { exec: async () => ({ stdout: "own.js\0file-link.js\0dir-link/private.txt\0" }), log: () => {} };
    await scanSecrets(name, ctx);
    assert.deepEqual(getFindings().filter((f) => f.target === name).map((f) => f.location), ["own.js:1"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("a deliverable never reads, writes or zips through a symlink", { skip }, async () => {
  const out = outside();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "1mind-ws-"));
  try {
    const ws = new Workspace(dir);
    await ws.write("index.html", "<p>hi</p>");
    fs.symlinkSync(path.join(out, "private.txt"), path.join(dir, "file-link.txt"));
    fs.symlinkSync(out, path.join(dir, "dir-link"));

    assert.deepEqual(await ws.list(), ["index.html"]);
    assert.deepEqual((await zipDeliverable(dir)).files, ["index.html"]);
    for (const p of ["file-link.txt", "dir-link/private.txt"]) {
      await assert.rejects(ws.read(p), WorkspaceError, p);
      await assert.rejects(ws.write(p, "overwritten"), WorkspaceError, p);
    }
    await assert.rejects(ws.write("dir-link/new.txt", "x"), WorkspaceError);
    assert.equal(fs.readFileSync(path.join(out, "private.txt"), "utf8"), KEY);
    assert.deepEqual(fs.readdirSync(out), ["private.txt"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});
