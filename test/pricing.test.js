import test from "node:test";
import assert from "node:assert/strict";
import { emptyUsage, addUsage, estimateCost } from "../src/conjure/pricing.js";

test("addUsage sums known fields and ignores junk", () => {
  const t = emptyUsage();
  addUsage(t, { input_tokens: 10, output_tokens: "5", extra: 99 });
  addUsage(t, { input_tokens: -100, output_tokens: NaN, cache_read_input_tokens: Infinity, cache_creation_input_tokens: null });
  addUsage(t, null);
  addUsage(t, "nope");
  assert.deepEqual(t, { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
});

test("estimateCost prices cache writes at 1.25x input", () => {
  const u = { ...emptyUsage(), cache_creation_input_tokens: 1_000_000 };
  assert.equal(estimateCost("claude-sonnet-5-5", u), 2.5);
});

test("estimateCost tolerates partial or missing usage", () => {
  assert.equal(estimateCost("claude-opus-5-5", { output_tokens: 1_000_000 }), 20);
  assert.equal(estimateCost("claude-opus-5-5", undefined), 0);
  assert.equal(estimateCost("claude-opus-5-5", { input_tokens: -5_000_000 }), 0);
});

test("estimateCost maps dated snapshots and rejects unknown or prototype keys", () => {
  const u = { ...emptyUsage(), input_tokens: 1_000_000 };
  assert.equal(estimateCost("claude-haiku-5-5-20261101", u), 0.1);
  assert.equal(estimateCost("gemini-x", u), null);
  assert.equal(estimateCost("constructor", u), null);
  assert.equal(estimateCost("toString", u), null);
  assert.equal(estimateCost(undefined, u), null);
});
