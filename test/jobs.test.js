// The job runner: cancelling must stop the whole process tree and be reported as cancelled.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exec, startJob, cancelJob, getJob, listJobs } from "../src/lib/jobs.js";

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
