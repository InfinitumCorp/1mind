// The job runner: cancelling must stop the whole process tree and be reported as cancelled.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exec, startJob, cancelJob, getJob, listJobs, STDERR_TAIL } from "../src/lib/jobs.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 30000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (cond()) return true;
  return false;
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("aborting exec kills grandchildren too, and rejects with AbortError", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "1mind-jobs-"));
  const pidFile = path.join(dir, "pid");
  const parent = path.join(dir, "parent.cjs");
  fs.writeFileSync(
    parent,
    `const { spawn } = require("node:child_process");
const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "inherit" });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
setTimeout(() => {}, 60000);`,
  );
  const ctl = new AbortController();
  const run = exec(process.execPath, [parent], { signal: ctl.signal });
  const failed = assert.rejects(run, { name: "AbortError" });
  assert.ok(await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8")));
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  ctl.abort();
  await failed;
  assert.ok(await until(() => !alive(pid), 10000), "grandchild survived the cancel");
});

test("exec with an already-aborted signal starts nothing", async () => {
  await assert.rejects(exec(process.execPath, ["-e", ""], { signal: AbortSignal.abort() }), { name: "AbortError" });
});

test("a cancelled job is reported cancelled even if its function resolves", async () => {
  const job = startJob({ kind: "t", title: "t" }, async ({ signal }) => {
    await until(() => signal.aborted);
    return { partial: true };
  });
  assert.equal(cancelJob(job.id), true);
  assert.ok(await until(() => getJob(job.id).status !== "running"));
  assert.equal(getJob(job.id).status, "cancelled");
});

test("a running job is never evicted from the list", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const long = startJob({ kind: "long", title: "long" }, () => gate);
  for (let i = 0; i < 305; i++) startJob({ kind: "quick", title: "q" }, () => null);
  await sleep(20);
  startJob({ kind: "quick", title: "q" }, () => null);
  assert.ok(getJob(long.id), "running job was evicted");
  assert.ok(listJobs().length <= 307);
  release();
});

test("exec keeps only the tail of a noisy child's stderr, ending with its last line", async () => {
  const script = `for (let i = 0; i < 2000; i++) process.stderr.write("warning line " + i + " " + "x".repeat(100) + "\\n"); process.stderr.write("the real error\\n"); process.exit(3);`;
  const r = await exec(process.execPath, ["-e", script], { allowFail: true, quiet: true, capture: true });
  assert.equal(r.code, 3);
  assert.ok(r.stderr.length <= STDERR_TAIL, `stderr kept ${r.stderr.length} chars`);
  assert.equal(r.stderr.trim().split("\n").pop(), "the real error");
  await assert.rejects(exec(process.execPath, ["-e", script], { quiet: true, capture: true }), /the real error/);
});

test("exec logs whole lines even when the child's output arrives split mid-line", async () => {
  const script = `process.stdout.write("hello wo"); setTimeout(() => { process.stdout.write("rld\\nsecond"); setTimeout(() => process.stdout.write(" line"), 50); }, 50);`;
  const lines = [];
  await exec(process.execPath, ["-e", script], { quiet: true, log: (l, level = "info") => lines.push([level, String(l)]) });
  assert.deepEqual(lines.map(([, l]) => l.replace(/\n$/, "")), ["hello world", "second line"]);
});

test("lineBuffer holds a partial line until its end and flushes the rest", async () => {
  const { lineBuffer } = await import("../src/lib/jobs.js");
  const got = [];
  const b = lineBuffer((s) => got.push(s));
  b.push("ab");
  b.push("c\nd");
  assert.deepEqual(got, ["abc\n"]);
  b.push("e\r");
  b.push("\nf");
  b.flush();
  assert.deepEqual(got, ["abc\n", "de\r", "\n", "f"]);
  b.push("x".repeat(9000));
  assert.equal(got.at(-1).length, 9000, "an endless line is not held back forever");
});

test("a job log splits on a lone \\r and leaves no stray \\r from a CRLF split across chunks", async () => {
  let done;
  const finished = new Promise((r) => (done = r));
  const job = startJob({ kind: "crlf", title: "crlf" }, (ctx) => {
    ctx.log("10%\r50%\r100%\n");
    ctx.log("first\r");
    ctx.log("\nsecond");
    done();
  });
  await finished;
  assert.deepEqual(getJob(job.id).log.map((e) => e.l), ["10%", "50%", "100%", "first", "second"]);
});
