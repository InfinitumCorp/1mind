// Tests for the request-body helpers server.js uses: malformed JSON and oversized
// bodies must surface as client errors (4xx) so clients see their own mistake,
// not a 500 from the server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { httpError, readBody, readJson } from "../src/lib/http-body.js";

const streamOf = (...chunks) => {
  const s = new PassThrough();
  for (const c of chunks) s.write(c);
  s.end();
  return s;
};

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

test("httpError tags errors with a status without changing the message", () => {
  const e = httpError(409, "conflict");
  assert.ok(e instanceof Error);
  assert.equal(e.message, "conflict");
  assert.equal(e.status, 409);
});
