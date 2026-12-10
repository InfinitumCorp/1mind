import { test } from "node:test";
import assert from "node:assert/strict";
import { secretsIn } from "../src/lib/redteam.js";

// Assembled at run time so this file does not trip a secret scanner itself.
const run = "a1B2c3D4".repeat(6);
const titles = (line) => secretsIn("a.js", line).map((f) => f.title);

test("OpenAI-style keys are found, in each prefix form", () => {
  for (const prefix of ["sk-", "sk-proj-", "sk-svcacct-"]) assert.deepEqual(titles(`k = ${prefix}${run}`), ["OpenAI API key in source"], prefix);
});

test("an Anthropic key is reported once, as Anthropic", () => {
  assert.deepEqual(titles(`k = ${"sk-ant-"}api03-${run}`), ["Anthropic API key in source"]);
});

test("long CSS classes and slugs starting sk- are not keys", () => {
  assert.deepEqual(titles('<div class="sk-spinner-container-large-primary-variant-dark">'), []);
  assert.deepEqual(titles(".sk-chase-dot-before-animation-delay-negative-one {}"), []);
});

test("hits carry the line number and never the value", () => {
  const [f] = secretsIn("cfg.js", `ok\nk = ${"sk-"}${run}`);
  assert.equal(f.location, "cfg.js:2");
  assert.ok(!f.detail.includes(run));
});
