// Regressions: things a real (often non-Claude) model does that used to break a Conjure run.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Workspace, WorkspaceError } from "../src/conjure/workspace.js";
import { verifyWorkspace } from "../src/conjure/verify.js";
import { conjure, refine, parsePlan, ConjureError } from "../src/conjure/engine.js";

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "1mind-conjure-"));
const page = (body) => `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>t</title></head><body>${body}</body></html>`;
const PLAN = { name: "n", summary: "s", kind: "other", files: [{ path: "a.txt", purpose: "p" }], acceptance: [] };

function scripted(planText, calls) {
  let n = 0;
  const turns = [{ content: calls.map(([name, input]) => ({ type: "tool_use", id: `t${++n}`, name, input })), stop_reason: "tool_use" }];
  const say = (text) => ({ content: [{ type: "text", text }], stop_reason: "end_turn" });
  return { name: "scripted", model: "scripted", turn: async ({ jsonSchema }) => (jsonSchema ? say(planText) : turns.shift() ?? say("done")) };
}

test("links built inside scripts or left in comments are not reported missing", async () => {
  const ws = await new Workspace(await tmp()).init();
  await ws.write("index.html", page(`<script>el.innerHTML = '<a href="/item/' + id + '">x</a>';</script><!-- <img src="old.png"> <script>(</script> -->`));
  const report = await verifyWorkspace(ws);
  assert.deepEqual(report.results.filter((r) => !r.ok), []);
});

test(".js files are checked as the deliverable would run them, not as 1MIND's package", async () => {
  const verify = async (files) => {
    const ws = await new Workspace(await tmp()).init();
    for (const [f, body] of Object.entries(files)) await ws.write(f, body);
    return (await verifyWorkspace(ws)).results.filter((r) => !r.ok);
  };
  const cjs = "const fs = require('node:fs');\nif (!fs) return;\n";
  const esm = "import fs from 'node:fs';\nexport default fs;\n";
  assert.deepEqual(await verify({ "a.js": cjs }), []);
  assert.deepEqual(await verify({ "a.js": esm }), []);
  assert.deepEqual(await verify({ "package.json": '{"type":"module"}', "src/a.js": esm }), []);
  assert.equal((await verify({ "package.json": '{"type":"module"}', "a.js": cjs })).length, 1);
  assert.equal((await verify({ "package.json": "{}", "a.js": esm })).length, 1);
  const [broken] = await verify({ "a.js": "const x = (;\n" });
  assert.match(broken.detail, /SyntaxError/);
});

test("a syntax error on a very long line keeps the error message and a short excerpt", async () => {
  const ws = await new Workspace(await tmp()).init();
  const minified = "var a=1;".repeat(20000);
  await ws.write("min.js", `${minified}var b = ;${minified}\n`);
  await ws.write("min.mjs", `${minified}var b = ;\n`);
  await ws.write("str.cjs", `${" ".repeat(1000)}var s = "${"x".repeat(100000)}\n`);
  const failed = (await verifyWorkspace(ws)).results.filter((r) => !r.ok);
  assert.equal(failed.length, 3);
  for (const r of failed) {
    assert.match(r.detail, /SyntaxError: (Unexpected token|Invalid or unexpected token)/, r.file);
    assert.ok(r.detail.length < 1500, `${r.file}: ${r.detail.length} characters`);
  }
  // The excerpt is taken around the caret, which stays under the character it points at.
  const lines = failed.find((r) => r.file === "str.cjs").detail.split("\n");
  const caret = lines.findIndex((l) => /^\s*\^+$/.test(l));
  assert.equal(lines[caret - 1][lines[caret].indexOf("^")], '"');
});

test("a url() inside a CSS comment is not a missing file", async () => {
  const ws = await new Workspace(await tmp()).init();
  await ws.write("a.css", "/* was: url(old.png) */ body { color: red }");
  assert.deepEqual((await verifyWorkspace(ws)).results.filter((r) => !r.ok), []);
});

test("real broken links and broken inline scripts are still caught", async () => {
  const ws = await new Workspace(await tmp()).init();
  await ws.write("index.html", page(`<img src="gone.png"><script src="gone.js"></script><script>const s = "<!--"; (</script>`));
  const failed = (await verifyWorkspace(ws)).results.filter((r) => !r.ok);
  assert.match(failed.find((r) => r.check === "links").detail, /gone\.png, gone\.js/);
  assert.ok(failed.some((r) => r.check === "js-syntax"));
});

test("verifying a workspace at the file cap works and leaves no temp files in it", async () => {
  const ws = await new Workspace(await tmp()).init();
  await ws.write("index.html", page("<script>1</script>"));
  for (let i = 0; i < 59; i++) await ws.write(`f${i}.txt`, "x");
  assert.equal((await verifyWorkspace(ws)).ok, true);
  assert.equal((await ws.list()).length, 60);
});

test("a path the filesystem rejects is a tool error for the model, not a failed run", async () => {
  const r = await conjure({
    intent: "i",
    outDir: await tmp(),
    provider: scripted(JSON.stringify(PLAN), [
      ["write_file", { path: "a.txt", contents: "1" }],
      ["write_file", { path: "a.txt/b", contents: "2" }],
      ["finish", { summary: "s" }],
    ]),
  });
  assert.equal(r.verification.ok, true);
  assert.deepEqual(r.files, ["a.txt"]);
});

test("reserved files cannot be written under another letter case or with trailing dots", async () => {
  const r = await conjure({
    intent: "i",
    outDir: await tmp(),
    provider: scripted(JSON.stringify(PLAN), [
      ["write_file", { path: "a.txt", contents: "1" }],
      ["write_file", { path: "Transcript.jsonl", contents: "junk" }],
      ["write_file", { path: "CONJURE.JSON", contents: "junk" }],
      ["write_file", { path: "conjure.json.", contents: "junk" }],
      ["finish", { summary: "s" }],
    ]),
  });
  assert.deepEqual(r.files, ["a.txt"]);
});

test("a colon in a path is refused (NTFS alternate data streams)", async () => {
  const ws = await new Workspace(await tmp()).init();
  await assert.rejects(ws.write("conjure.json::$DATA", "x"), WorkspaceError);
});

test("parsePlan accepts a fenced reply and fills what a loose model leaves out", () => {
  assert.equal(parsePlan("```json\n" + JSON.stringify(PLAN) + "\n```").name, "n");
  const loose = parsePlan('{"files":[{"path":"a.txt"},{"purpose":"no path"},null]}');
  assert.equal(loose.name, "conjured");
  assert.deepEqual(loose.files, [{ path: "a.txt" }]);
});

test("parsePlan rejects unusable replies with a ConjureError", () => {
  for (const bad of ["nope", "null", '{"name":"n"}', "[]"]) assert.throws(() => parsePlan(bad), ConjureError, bad);
});

test("a refine that fails or is cancelled part-way leaves the deliverable as it was", async () => {
  const made = await conjure({ intent: "i", outDir: await tmp(), provider: scripted(JSON.stringify(PLAN), [["write_file", { path: "a.txt", contents: "1" }], ["finish", { summary: "s" }]]) });
  const ws = new Workspace(made.workspace);
  const manifest = await ws.read("conjure.json");

  for (const cancel of [false, true]) {
    const stop = new AbortController();
    let turn = 0;
    const provider = {
      name: "dies",
      model: "dies",
      turn: async () => {
        if (turn++ === 0) {
          const call = (id, p, contents) => ({ type: "tool_use", id, name: "write_file", input: { path: p, contents } });
          return { stop_reason: "tool_use", content: [call("1", "a.txt", "half-done"), call("2", "new/deep/b.txt", "x")] };
        }
        if (cancel) stop.abort();
        throw new Error("model went away");
      },
    };
    await assert.rejects(refine({ dir: made.workspace, change: "c", provider, signal: stop.signal }), cancel ? /cancelled/ : /went away/);
    assert.equal(await ws.read("a.txt"), "1");
    assert.equal(await ws.read("conjure.json"), manifest);
    assert.deepEqual(await ws.list(), ["a.txt", "conjure.json", "transcript.jsonl"]);
    await assert.rejects(fs.stat(path.join(made.workspace, "new")), { code: "ENOENT" });
  }
});

test("script type is read with or without quotes, and data-src is not src", async () => {
  const check = async (body) => {
    const ws = await new Workspace(await tmp()).init();
    await ws.write("index.html", page(body));
    return (await verifyWorkspace(ws)).results.filter((r) => !r.ok);
  };
  assert.deepEqual(await check('<script type=module>import "https://example.com/x.js"; await 1;</script>'), []);
  assert.deepEqual(await check('<script type=application/ld+json>{"a": 1}</script><script type="importmap">{"imports":{}}</script>'), []);
  assert.equal((await check('<script data-src="x">(</script>')).length, 1);
  assert.equal((await check('<script data-type="x">(</script>')).length, 1);
  assert.equal((await check('<script type="application/javascript">(</script>')).length, 1);
});

test("running out of turns after a fix records the files as they are, not the earlier failure", async () => {
  const outDir = await tmp();
  const use = (id, name, input) => ({ content: [{ type: "tool_use", id, name, input }], stop_reason: "tool_use" });
  const turns = [
    use("t1", "finish", { summary: "early" }), // a.txt is missing: fails
    use("t2", "write_file", { path: "a.txt", contents: "x" }),
  ];
  const provider = { name: "scripted", model: "scripted", turn: async ({ jsonSchema }) => (jsonSchema ? { content: [{ type: "text", text: JSON.stringify(PLAN) }], stop_reason: "end_turn" } : turns.shift()) };
  const r = await conjure({ intent: "x", provider, outDir, maxTurns: 2 });
  assert.equal(r.verification.ok, true);
});

test("a file broken after a passing finish in the same turn is not delivered as verified", async () => {
  const outDir = await tmp();
  const plan = { ...PLAN, files: [{ path: "a.json", purpose: "p" }] };
  const provider = scripted(JSON.stringify(plan), [
    ["write_file", { path: "a.json", contents: "{}" }],
    ["finish", { summary: "s" }],
    ["write_file", { path: "a.json", contents: "{ nope" }],
  ]);
  const r = await conjure({ intent: "x", provider, outDir });
  assert.equal(r.verification.ok, false);
});

test("a reply cut off mid-stream is reported as a warning before the error", async () => {
  const events = [];
  const provider = {
    name: "flaky",
    model: "flaky",
    turn: async ({ jsonSchema, onText, phase }) => {
      if (jsonSchema) return { content: [{ type: "text", text: JSON.stringify(PLAN) }], stop_reason: "end_turn" };
      onText?.("Writing the fi", phase);
      throw new Error("connection reset");
    },
  };
  await assert.rejects(conjure({ intent: "x", provider, outDir: await tmp(), onEvent: (e) => events.push(e) }), /connection reset/);
  const warning = events.find((e) => e.type === "warning");
  assert.ok(warning, "expected a warning event");
  assert.equal(warning.phase, "forge");
  assert.match(warning.message, /cut off mid-stream: connection reset/);
  const types = events.map((e) => e.type);
  assert.ok(types.indexOf("warning") < types.indexOf("error"));
});

test("a failure before any text streams does not claim the reply was cut off", async () => {
  const events = [];
  const provider = {
    name: "down",
    model: "down",
    turn: async ({ jsonSchema }) => {
      if (jsonSchema) return { content: [{ type: "text", text: JSON.stringify(PLAN) }], stop_reason: "end_turn" };
      throw new Error("service unavailable");
    },
  };
  await assert.rejects(conjure({ intent: "x", provider, outDir: await tmp(), onEvent: (e) => events.push(e) }), /service unavailable/);
  assert.equal(events.filter((e) => e.type === "warning").length, 0);
  assert.equal(events.at(-1).type, "error");
});
