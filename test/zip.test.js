// Zip delivery contract for GET /api/conjure/download. zipDeliverable() returns
// { name, buffer, files } and server.js streams .end(zip.buffer) straight to the
// wire, so `buffer` must be a real archive of every workspace file.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import zlib from "node:zlib";

import { Workspace } from "../src/conjure/workspace.js";
import { createZip, zipDeliverable } from "../src/conjure/zip.js";

/** Minimal reader for createZip() archives: local headers carry name + sizes; no data descriptors. */
function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  assert.notStrictEqual(eocd, -1, "no end-of-central-directory record");
  const count = buf.readUInt16LE(eocd + 10); // total entries
  const out = new Map();
  let off = 0;
  for (let k = 0; k < count; k++) {
    assert.strictEqual(buf.readUInt32LE(off), 0x04034b50, "bad local header");
    const method = buf.readUInt16LE(off + 8);
    const csize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.toString("utf8", off + 30, off + 30 + nameLen);
    const start = off + 30 + nameLen + extraLen;
    const raw = buf.subarray(start, start + csize);
    out.set(name, method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw));
    off = start + csize;
  }
  return out;
}

test("zipDeliverable hands the download endpoint a real zip of the whole workspace", async () => {
  const base = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "1mind-zip-")), "demo-app");
  const ws = await new Workspace(base).init();
  await ws.write("index.html", "<!doctype html><title>t</title>\n");
  await ws.write("deep/nested/app.js", "console.log('ok');\n");

  const zip = await zipDeliverable(ws.root);
  assert.equal(zip.name, "demo-app.zip");
  assert.ok(Buffer.isBuffer(zip.buffer), "buffer must be a Buffer (server does res.end(zip.buffer))");
  assert.ok(zip.buffer.length > 4);
  assert.deepEqual([...zip.buffer.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
  assert.deepEqual([...zip.files].sort(), ["deep/nested/app.js", "index.html"]);

  const members = unzip(zip.buffer);
  assert.equal(members.size, 2);
  assert.deepEqual([...members.keys()].sort(), ["demo-app/deep/nested/app.js", "demo-app/index.html"]);
  assert.equal(members.get("demo-app/index.html").toString(), "<!doctype html><title>t</title>\n");
  assert.equal(members.get("demo-app/deep/nested/app.js").toString(), "console.log('ok');\n");
});

test("transcript.jsonl stays out of the shared zip", async () => {
  const base = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "1mind-zip-")), "demo-app");
  const ws = await new Workspace(base).init();
  await ws.write("index.html", "<!doctype html><title>t</title>");
  await fs.writeFile(path.join(base, "transcript.jsonl"), '{"type":"text"}\n', "utf8");

  const zip = await zipDeliverable(ws.root);
  const members = unzip(zip.buffer);
  assert.equal(members.size, 1);
  assert.ok(members.has("demo-app/index.html"));
  assert.ok(![...members.keys()].some((n) => n.includes("transcript.jsonl")));
});

test("createZip stores entries verbatim when deflate would not help (empty file)", () => {
  const buf = createZip([{ name: "empty.txt", data: "" }]);
  const members = unzip(buf);
  assert.equal(members.size, 1);
  assert.equal(members.get("empty.txt").toString(), "");
});
