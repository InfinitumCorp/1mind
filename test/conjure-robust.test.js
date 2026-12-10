// Regressions: things a real (often non-Claude) model does that used to break a Conjure run.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Workspace, WorkspaceError } from "../src/conjure/workspace.js";
import { verifyWorkspace } from "../src/conjure/verify.js";
import { conjure, parsePlan, ConjureError } from "../src/conjure/engine.js";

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
