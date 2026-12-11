// Tests for the request-body helpers server.js uses: malformed JSON and oversized
// bodies must surface as client errors (4xx) so clients see their own mistake,
// not a 500 from the server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Readable } from "node:stream";
import { httpError, readBody, readJson } from "../src/lib/http-body.js";

const streamOf = (...chunks) => {
  const s = new PassThrough();
  for (const c of chunks) s.write(c);
  s.end();
  return s;
};
// One Buffer per byte: the worst case for a multibyte character straddling TCP chunks.
const byteStream = (value) => Readable.from(Array.from(Buffer.from(value), (b) => Buffer.from([b])));

test("readJson parses a JSON body", async () => {
  assert.deepEqual(await readJson(streamOf('{"a":1,"b":[2]}')), { a: 1, b: [2] });
});

test("readJson tolerates chunked writes", async () => {
  assert.deepEqual(await readJson(streamOf('{"a":', "1}")), { a: 1 });
});

test("an empty body reads as {}", async () => {
  assert.deepEqual(await readJson(streamOf("")), {});
});

test("malformed JSON is a 400 client error, not a 500", async () => {
  await assert.rejects(readJson(streamOf("{nope")), (e) => e.status === 400);
});

test("a body past 64 KiB is rejected with 413 even if it arrives in pieces", async () => {
  const big = "x".repeat(40_000);
  await assert.rejects(readBody(streamOf(big, big)), (e) => e.status === 413);
});

test("a body just under the limit goes through", async () => {
  const ok = "y".repeat(65_536); // limit is >65536, so exactly 64 KiB passes
  assert.equal(await readBody(streamOf(ok)), ok);
});

test("readJson propagates the 413 for an oversized body", async () => {
  await assert.rejects(readJson(streamOf("z".repeat(70_000))), (e) => e.status === 413);
});

test("a multibyte character split across chunks is reassembled, not corrupted", async () => {
  // "Аня" is Cyrillic: every character is 2 UTF-8 bytes.
  assert.deepEqual(await readJson(byteStream('{"name":"Аня"}')), { name: "Аня" });
});

test("non-ASCII text in one chunk is preserved", async () => {
  assert.deepEqual(await readJson(streamOf('{"название":"привет"}')), { название: "привет" });
});

test("the 64 KiB limit counts raw bytes, not UTF-16 units", async () => {
  const threeByte = "界".repeat(30_000); // 90,000 bytes but only 30,000 code units
  await assert.rejects(readBody(streamOf(threeByte)), (e) => e.status === 413);
});

test("a non-object JSON body reads as {} so handlers don't crash on it", async () => {
  for (const body of ["null", "42", "true", '"hi"', "[1,2]"]) {
    assert.deepEqual(await readJson(streamOf(body)), {}, `body: ${body}`);
  }
});

test("a whitespace-only body reads as {}", async () => {
  assert.deepEqual(await readJson(streamOf("   \n ")), {});
});

test("httpError tags errors with a status without changing the message", () => {
  const e = httpError(409, "conflict");
  assert.ok(e instanceof Error);
  assert.equal(e.message, "conflict");
  assert.equal(e.status, 409);
});

test("a key that would break String() on a field is a 400, at any depth", async () => {
  for (const body of ['{"intent":{"toString":1}}', '{"message":[{"toString":null,"valueOf":null}]}', '{"valueOf":1}']) {
    await assert.rejects(readJson(streamOf(body)), (e) => e.status === 400, `body: ${body}`);
  }
  assert.deepEqual(await readJson(streamOf('{"intent":"toString"}')), { intent: "toString" });
});
