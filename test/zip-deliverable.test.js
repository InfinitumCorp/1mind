import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { zipDeliverable } from "../src/conjure/zip.js";

function names(buf) {
  const eocd = buf.length - 22;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    const nlen = buf.readUInt16LE(p + 28);
    out.push(buf.toString("utf8", p + 46, p + 46 + nlen));
    p += 46 + nlen;
  }
  return out;
}

test("zipDeliverable nests files under the folder name and excludes the transcript", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "1mind-zd-"));
  const dir = path.join(base, "my-site");
  fs.mkdirSync(path.join(dir, "css"), { recursive: true });
  fs.writeFileSync(path.join(dir, "index.html"), "<p>hi</p>");
  fs.writeFileSync(path.join(dir, "css", "a.css"), "a{}");
  fs.writeFileSync(path.join(dir, "transcript.jsonl"), "{}\n");
  try {
    const z = await zipDeliverable(dir);
    assert.equal(z.name, "my-site.zip");
    assert.ok(!z.files.includes("transcript.jsonl"));
    assert.deepEqual(names(z.buffer).sort(), ["my-site/css/a.css", "my-site/index.html"]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
