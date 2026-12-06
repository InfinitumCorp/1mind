import { test } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { createZip } from "../src/conjure/zip.js";

// Parse the central directory and extract entries.
function unzip(buf) {
  const eocd = buf.length - 22;
  assert.equal(buf.readUInt32LE(eocd), 0x06054b50);
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nlen);
    const lnlen = buf.readUInt16LE(off + 26);
    const data = buf.subarray(off + 30 + lnlen, off + 30 + lnlen + csize);
    const raw = method === 8 ? zlib.inflateRawSync(data) : data;
    assert.equal(raw.length, usize);
    assert.equal(zlib.crc32(raw) >>> 0, crc);
    out[name] = { method, text: raw.toString("utf8") };
    p += 46 + nlen;
  }
  return out;
}

test("createZip round-trips entries with correct CRCs", () => {
  const z = unzip(createZip([
    { name: "a/index.html", data: "<p>hello</p>".repeat(50) },
    { name: "a/b.txt", data: "x" },
  ]));
  assert.equal(z["a/index.html"].text, "<p>hello</p>".repeat(50));
  assert.equal(z["a/index.html"].method, 8);
  assert.equal(z["a/b.txt"].text, "x");
  assert.equal(z["a/b.txt"].method, 0); // stored when deflate would not shrink it
});

test("createZip normalizes backslashes and keeps UTF-8 names", () => {
  const z = unzip(createZip([{ name: "dir" + String.fromCharCode(92) + "ünï.txt", data: "ok" }]));
  assert.deepEqual(Object.keys(z), ["dir/ünï.txt"]);
});

test("createZip handles an empty archive", () => {
  const buf = createZip([]);
  assert.equal(buf.length, 22);
  assert.equal(buf.readUInt16LE(10), 0);
});
