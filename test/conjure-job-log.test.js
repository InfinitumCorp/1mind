import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { conjureEvents } from "../src/conjure/job-log.js";
import { conjure } from "../src/conjure/engine.js";

const collect = () => {
  const lines = [];
  return { lines, log: (l, level = "info") => lines.push({ l, level }) };
};

test("a warning event is one warn-level line with the whole message", () => {
  const { lines, log } = collect();
  const long = "x".repeat(500);
  conjureEvents(log)({ type: "warning", phase: "forge", message: `could not restore\nthe earlier files: ${long}` });
  assert.deepEqual(lines, [{ l: `⚠ could not restore the earlier files: ${long}`, level: "warn" }]);
});

test("other events stay info lines; error events are left to the job", () => {
  const { lines, log } = collect();
  const on = conjureEvents(log);
  on({ type: "error", message: "boom" });
  on(null);
  on({ type: "phase", phase: "plan", workspace: "/tmp/w" });
  on({ type: "done", workspace: "/tmp/w", manifest: { verification: { ok: true }, files: ["a"], costUsd: 0 } });
  assert.deepEqual(lines, [
    { l: "[phase] phase=plan", level: "info" },
    { l: "[done] ", level: "info" },
    { l: "verified=true files=1 cost=$0", level: "info" },
  ]);
});

test("a reply cut off mid-stream reaches the job log as a warning", async () => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "conjure-log-"));
  const { lines, log } = collect();
  const provider = {
    name: "fake",
    model: "fake",
    async turn({ onText, phase }) {
      onText?.("partial", phase);
      throw new Error("socket hang up");
    },
  };
  try {
    await assert.rejects(conjure({ intent: "a page", provider, outDir, onEvent: conjureEvents(log) }), /socket hang up/);
    const warn = lines.filter((x) => x.level === "warn");
    assert.equal(warn.length, 1);
    assert.match(warn[0].l, /cut off mid-stream: socket hang up/);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test("streamed text deltas are joined into whole lines", () => {
  const { lines, log } = collect();
  const on = conjureEvents(log);
  for (const text of ["Hel", "lo ", "world\r", "\n\n  indented", " line\nta", "il"]) on({ type: "text", phase: "forge", text });
  assert.deepEqual(lines.map((x) => x.l), ["[forge] Hello world", "[forge]   indented line"]);
  on({ type: "file", path: "a.js", bytes: 1 });
  assert.deepEqual(lines.map((x) => x.l).slice(2), ["[forge] tail", "[file] path=a.js bytes=1"]);
});

test("unfinished text is written out on a phase change and when the run fails", () => {
  const { lines, log } = collect();
  const on = conjureEvents(log);
  on({ type: "text", phase: "plan", text: "planning" });
  on({ type: "text", phase: "forge", text: "forging" });
  on({ type: "error", message: "boom" });
  assert.deepEqual(lines.map((x) => x.l), ["[plan] planning", "[forge] forging"]);
});

test("a long reply without newlines is logged in pieces with nothing lost", () => {
  const { lines, log } = collect();
  const on = conjureEvents(log);
  const long = `${"a".repeat(999)}😀${"b".repeat(1500)}`;
  for (let i = 0; i < long.length; i += 7) on({ type: "text", phase: "forge", text: long.slice(i, i + 7) });
  on({ type: "cancelled" });
  const pieces = lines.map((x) => x.l).filter((l) => l.startsWith("[forge] ")).map((l) => l.slice("[forge] ".length));
  assert.equal(pieces.join(""), long);
  assert.ok(pieces.every((p) => p.length <= 1000 && p.isWellFormed()));
});

test("a passing verification says so with the number of checks", () => {
  const { lines, log } = collect();
  conjureEvents(log)({ type: "verify", report: { ok: true, results: [{ file: "index.html", check: "html", ok: true, detail: "" }] } });
  assert.deepEqual(lines, [{ l: "[verify] passed (1 check)", level: "info" }]);
});

test("a failed verification lists each failed check on one warn line", () => {
  const { lines, log } = collect();
  const results = [
    { file: "index.html", check: "html", ok: true, detail: "" },
    { file: "app.js", check: "js-syntax", ok: false, detail: "app.js:1\nlet = ;\nSyntaxError: nope" },
    { file: "a.css", check: "exists", ok: false },
  ];
  conjureEvents(log)({ type: "verify", report: { ok: false, results } });
  assert.deepEqual(lines, [
    { l: "[verify] failed (2 of 3 checks)", level: "warn" },
    { l: "⚠ app.js [js-syntax]: app.js:1 let = ; SyntaxError: nope", level: "warn" },
    { l: "⚠ a.css [exists]: failed", level: "warn" },
  ]);
});

test("a verification with many failures is capped and counts the rest", () => {
  const { lines, log } = collect();
  const results = Array.from({ length: 25 }, (_, i) => ({ file: `${i}.js`, check: "js-syntax", ok: false, detail: "x".repeat(900) }));
  conjureEvents(log)({ type: "verify", report: { ok: false, results } });
  assert.equal(lines.length, 22);
  assert.ok(lines.every((x) => x.level === "warn" && x.l.length < 600));
  assert.equal(lines.at(-1).l, "⚠ 5 more failed checks not listed");
});
