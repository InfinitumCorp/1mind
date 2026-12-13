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
