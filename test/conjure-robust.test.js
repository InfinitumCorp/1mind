// Regressions: things a real (often non-Claude) model does that used to break a Conjure run.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Workspace, WorkspaceError } from "../src/conjure/workspace.js";
import { verifyWorkspace, caseCollisions } from "../src/conjure/verify.js";
import { conjure, refine, parsePlan, plannedFiles, ConjureError } from "../src/conjure/engine.js";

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

test("planned files are compared in the form the workspace lists them", async () => {
  const ws = new Workspace(await tmp());
  const plan = { files: ["/index.html", "./src/./app.js", "src//app.js", "src\\style.css", "assets/", "nul.txt", "../x.js", "Conjure.json"].map((p) => ({ path: p, purpose: "p" })) };
  assert.deepEqual(plannedFiles(plan, ws), ["index.html", "src/app.js", "src/style.css"]);
});

test("a plan with a leading slash and a folder entry still verifies when the files are written", async () => {
  const plan = { ...PLAN, files: [{ path: "/index.html", purpose: "p" }, { path: "assets/", purpose: "folder" }] };
  const provider = scripted(JSON.stringify(plan), [["write_file", { path: "index.html", contents: page("hi") }], ["finish", { summary: "ok" }]]);
  const out = await conjure({ intent: "a page", provider, outDir: await tmp() });
  assert.equal(out.verification.ok, true, JSON.stringify(out.verification.results.filter((r) => !r.ok)));
  assert.equal(out.verification.repairs, 0);
});

test("an empty model reply is not sent back as an empty assistant turn", async () => {
  const sent = [];
  const turns = [
    { content: [], stop_reason: "end_turn" }, // nothing written yet: repair
    { content: [{ type: "tool_use", id: "t1", name: "write_file", input: { path: "a.txt", contents: "x" } }], stop_reason: "tool_use" },
    { content: [{ type: "tool_use", id: "t2", name: "finish", input: { summary: "ok" } }], stop_reason: "tool_use" },
  ];
  const provider = {
    name: "scripted",
    model: "scripted",
    turn: async ({ jsonSchema, messages }) => {
      if (jsonSchema) return { content: [{ type: "text", text: JSON.stringify(PLAN) }], stop_reason: "end_turn" };
      sent.push(...messages.filter((m) => m.role === "assistant"));
      return turns.shift();
    },
  };
  const r = await conjure({ intent: "x", provider, outDir: await tmp() });
  assert.equal(r.verification.ok, true);
  assert.ok(sent.every((m) => typeof m.content === "string" || m.content.length > 0));
});

test("a <script> written from inside a script or left in a comment does not unbalance the page", async () => {
  const ws = await new Workspace(await tmp()).init();
  await ws.write("index.html", page(`<!-- <script src="old.js"> --><script>document.write('<script src="x.js"><\\/script>');</script>`));
  assert.deepEqual((await verifyWorkspace(ws)).results.filter((r) => !r.ok), []);
  await ws.write("index.html", page(`<script>let a = 1;`));
  const [bad] = (await verifyWorkspace(ws)).results.filter((r) => !r.ok);
  assert.match(bad.detail, /unbalanced <script> tags \(1 open, 0 close\)/);
});

test("an inline module's missing local import is a missing file", async () => {
  const ws = await new Workspace(await tmp()).init();
  await ws.write("app.js", "export const x = 1;\n");
  await ws.write("index.html", page(`<script type="module">import { x } from "./app.js"; import "./gone.js";</script>`));
  const failed = (await verifyWorkspace(ws)).results.filter((r) => !r.ok);
  assert.equal(failed.length, 1);
  assert.match(failed[0].detail, /missing files: \.\/gone\.js$/);
});

test("a /* inside a CSS string is text, not an unterminated comment", async () => {
  const ws = await new Workspace(await tmp()).init();
  await ws.write("a.css", `.q::before { content: "/*"; } .b { background: url(gone.png) } /* real */`);
  const failed = (await verifyWorkspace(ws)).results.filter((r) => !r.ok);
  assert.equal(failed.length, 1, JSON.stringify(failed));
  assert.match(failed[0].detail, /url\(\) points to missing files: gone\.png/);
  await ws.write("a.css", `.q { color: red } /* never closed`);
  const [bad] = (await verifyWorkspace(ws)).results.filter((r) => !r.ok);
  assert.match(bad.detail, /unterminated \/\* comment/);
});

test("an import inside a JS comment is not a missing file; real ones still are", async () => {
  const ws = await new Workspace(await tmp()).init();
  await ws.write("lib.js", "export const x = 1;\n");
  await ws.write(
    "main.js",
    [
      "// import old from './old.js';",
      "/* import { y } from \"./legacy.js\"; */",
      "import { x } from './lib.js';",
      "const url = 'http://example.com/a'; const re = /\\/*import '.\\/r.js'/;",
      "import './gone.js';",
      "export default x + url.length + String(re).length;",
    ].join("\n"),
  );
  const failed = (await verifyWorkspace(ws)).results.filter((r) => !r.ok);
  assert.equal(failed.length, 1, JSON.stringify(failed));
  assert.match(failed[0].detail, /imports missing files: \.\/gone\.js$/);
});

test("a CSS @import of a missing file is reported, with or without url()", async () => {
  const ws = await new Workspace(await tmp()).init();
  await ws.write("theme.css", "body { color: red }");
  await ws.write("a.css", `@import "theme.css"; @import 'gone.css'; @import url("also-gone.css"); @import "https://cdn.example/x.css";`);
  const failed = (await verifyWorkspace(ws)).results.filter((r) => !r.ok);
  assert.equal(failed.length, 1, JSON.stringify(failed));
  assert.match(failed[0].detail, /missing files: (gone\.css, also-gone\.css|also-gone\.css, gone\.css)$/);
});

test("files whose paths differ only in letter case fail verification (they collide when unzipped on Windows/macOS)", async () => {
  assert.deepEqual(caseCollisions(["README.md", "docs/a.md", "Docs/b.md", "readme.md", "src/App.txt", "SRC/app.TXT"]), [
    ["readme.md", "README.md"],
    ["SRC/app.TXT", "src/App.txt"],
  ]);
  // A case-sensitive host (the Linux server) can hold both; stand in for it so the test runs anywhere.
  const root = await tmp();
  const ws = { root, list: async () => ["README.md", "notes/a.txt", "readme.md"], resolve: (f) => path.join(root, f), read: async () => "" };
  const failed = (await verifyWorkspace(ws)).results.filter((r) => !r.ok);
  assert.equal(failed.length, 1, JSON.stringify(failed));
  assert.equal(failed[0].file, "readme.md");
  assert.equal(failed[0].check, "portable-name");
  assert.match(failed[0].detail, /README\.md only in letter case/);
});
