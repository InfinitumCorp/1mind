// The job runner: cancelling must stop the whole process tree and be reported as cancelled.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exec, startJob, cancelJob, getJob, listJobs } from "../src/lib/jobs.js";
import { productFor, PRODUCTS, DIVISIONS, EXCLUDED } from "../src/lib/products.js";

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

const waitFor = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timeout");
};

test("job succeeds and records result and log", async () => {
  const job = startJob({ kind: "t", title: "ok" }, async ({ log }) => {
    log("hello\n\nworld");
    return { n: 1 };
  });
  await waitFor(() => getJob(job.id).endedAt);
  const j = getJob(job.id);
  assert.equal(j.status, "ok");
  assert.deepEqual(j.result, { n: 1 });
  assert.deepEqual(j.log.map((x) => x.l), ["hello", "world"]);
  assert.equal(j.controller, undefined);
  assert.ok(listJobs().some((x) => x.id === job.id && x.lines === 2 && !("log" in x)));
});

test("job failure is recorded", async () => {
  const job = startJob({ kind: "t", title: "bad" }, async () => { throw new Error("boom"); });
  await waitFor(() => getJob(job.id).endedAt);
  assert.equal(getJob(job.id).status, "failed");
  assert.equal(getJob(job.id).result.error, "boom");
});

test("cancelJob aborts a running job only", async () => {
  let started = false;
  const job = startJob({ kind: "t", title: "c" }, ({ signal }) => new Promise((_, rej) => {
    started = true;
    signal.addEventListener("abort", () => rej(new Error("aborted")));
  }));
  await waitFor(() => started);
  assert.equal(cancelJob(job.id), true);
  await waitFor(() => getJob(job.id).endedAt);
  assert.equal(getJob(job.id).status, "cancelled");
  assert.equal(cancelJob(job.id), false);
  assert.equal(cancelJob("nope"), false);
  assert.equal(getJob("nope"), null);
});

test("exec captures stdout and rejects on non-zero exit", async () => {
  const r = await exec(process.execPath, ["-e", "console.log('hi')"], { capture: true, quiet: true });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), "hi");
  await assert.rejects(exec(process.execPath, ["-e", "process.exit(3)"], { quiet: true }), /exited with code 3/);
  const ok = await exec(process.execPath, ["-e", "process.exit(3)"], { quiet: true, allowFail: true });
  assert.equal(ok.code, 3);
});

test("exec refuses unsafe args to package-manager shims on Windows", async (t) => {
  if (process.platform !== "win32") return t.skip("windows only");
  await assert.rejects(exec("npm", ["run", "x & calc"]), /unsafe argument/);
});

test("productFor maps known repos and falls back to unassigned", () => {
  assert.equal(productFor("odin").division, "defense");
  assert.deepEqual(productFor("mystery"), { product: "mystery", division: "unassigned" });
  const ids = new Set(DIVISIONS.map((d) => d.id));
  for (const [repo, p] of Object.entries(PRODUCTS)) assert.ok(ids.has(p.division), `${repo} has unknown division`);
  for (const r of EXCLUDED) assert.equal(PRODUCTS[r], undefined);
});

test("job cap evicts finished jobs, never running ones", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const long = startJob({ kind: "t", title: "long" }, () => gate);
  for (let i = 0; i < 305; i++) startJob({ kind: "t", title: "n" + i }, async () => i);
  await waitFor(() => listJobs().filter((j) => j.status === "running").length === 1, 15000);
  assert.ok(getJob(long.id), "running job must survive eviction");
  release();
  await waitFor(() => getJob(long.id).endedAt, 15000);
  startJob({ kind: "t", title: "trigger" }, async () => 1);
  assert.ok(listJobs().length <= 300);
});

test("exec keeps only the tail of a noisy child's stderr", async () => {
  // A build can write megabytes of warnings; only the end of them says why it failed.
  const script = `process.stderr.write("early\\n" + "x".repeat(99) + "\\n");
for (let i = 0; i < 3000; i++) process.stderr.write("w".repeat(99) + "\\n");
process.stderr.write("fatal: the real reason\\n");
process.exitCode = Number(process.argv[1]);`;
  const r = await exec(process.execPath, ["-e", script, "0"], { capture: true, quiet: true });
  assert.ok(r.stderr.length <= 64 * 1024, `kept ${r.stderr.length} characters`);
  assert.ok(r.stderr.endsWith("fatal: the real reason\n"));
  assert.ok(!r.stderr.includes("early"));
  await assert.rejects(exec(process.execPath, ["-e", script, "1"], { quiet: true }), /exited with code 1: .*fatal: the real reason$/);
});

test("exec's failure message stays short when the child ends on a huge line", async () => {
  const script = `process.stderr.write("y".repeat(200000)); process.exitCode = 1;`;
  await assert.rejects(exec(process.execPath, ["-e", script], { quiet: true }), (e) => {
    assert.ok(e.message.length < 2000, `message is ${e.message.length} characters`);
    assert.match(e.message, /exited with code 1: y+/);
    return true;
  });
});

test("a line split across output chunks is logged as one line", async () => {
  // Each pause makes the pieces arrive as separate chunks, stdout and stderr interleaved.
  const script = `const step = (ms, fn) => setTimeout(fn, ms);
process.stdout.write("comp");
step(100, () => process.stderr.write("warn"));
step(200, () => process.stdout.write("iled ok\\r"));
step(300, () => process.stderr.write("ing: old\\n"));
step(400, () => process.stdout.write("\\nno newline at the end"));`;
  const lines = [];
  await exec(process.execPath, ["-e", script], { log: (l, level = "info") => lines.push(`${level} ${l}`), quiet: true });
  assert.deepEqual(lines.filter((l) => l.trim() !== "info").sort(), ["info compiled ok", "info no newline at the end", "stderr warning: old"]);
});

test("a huge line arriving in many chunks is logged once, clipped", async () => {
  const script = `for (let i = 0; i < 50; i++) process.stdout.write("z".repeat(10000)); process.stdout.write("\\nafter\\n");`;
  const lines = [];
  await exec(process.execPath, ["-e", script], { log: (l) => lines.push(l), quiet: true });
  assert.deepEqual(lines, ["z".repeat(2000), "after"]);
});

// A build script can leave a background process behind that still holds the output pipes.
const leftover = (pidFile, { own = false, after = "" } = {}) => `const { spawn } = require("node:child_process");
const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "inherit", detached: ${own} });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
c.unref();
console.log("done");
${after}`;
const pidPath = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "1mind-jobs-")), "pid");

test("a command that leaves a process holding its output still finishes", async (t) => {
  if (process.platform === "win32") return t.skip("process groups are POSIX");
  const pidFile = pidPath();
  const lines = [];
  const started = Date.now();
  const r = await exec(process.execPath, ["-e", leftover(pidFile)], { log: (l) => lines.push(l), capture: true, quiet: true, drainMs: 300 });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), "done");
  assert.ok(Date.now() - started < 10000, "exec waited for the leftover process");
  assert.ok(lines.some((l) => /left a process running/.test(l)));
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.ok(await until(() => !alive(pid), 5000), "leftover process survived");
});

test("a leftover process in its own group cannot hold exec open", async (t) => {
  if (process.platform === "win32") return t.skip("process groups are POSIX");
  const pidFile = pidPath();
  const started = Date.now();
  try {
    await assert.rejects(exec(process.execPath, ["-e", leftover(pidFile, { own: true, after: "process.exitCode = 4;" })], { quiet: true, drainMs: 300 }), /exited with code 4/);
    assert.ok(Date.now() - started < 10000, "exec waited for the leftover process");
  } finally {
    if (fs.existsSync(pidFile)) process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL");
  }
});

test("cancel reaches a leftover process after the command itself has exited", async (t) => {
  if (process.platform === "win32") return t.skip("process groups are POSIX");
  const pidFile = pidPath();
  const ctl = new AbortController();
  const run = exec(process.execPath, ["-e", leftover(pidFile)], { signal: ctl.signal, quiet: true, drainMs: 60000 });
  const failed = assert.rejects(run, { name: "AbortError" });
  assert.ok(await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8")));
  await sleep(500); // the direct child is gone by now
  const started = Date.now();
  ctl.abort();
  await failed;
  assert.ok(Date.now() - started < 10000, "cancel did not stop the leftover process");
});

// A directory where the audit log belongs makes every audit write fail, as a full disk would.
function breakAudit() {
  const file = path.join(process.env.ONEMIND_DATA, "audit.jsonl");
  const saved = `${file}.saved`;
  if (fs.existsSync(file)) fs.renameSync(file, saved);
  fs.mkdirSync(file);
  return () => {
    fs.rmdirSync(file);
    if (fs.existsSync(saved)) fs.renameSync(saved, file);
  };
}

test("a job whose start cannot be audited is refused, not left running forever", async () => {
  let ran = false;
  const restore = breakAudit();
  try {
    assert.throws(() => startJob({ kind: "pull", title: "unaudited", target: "x" }, () => (ran = true)), { code: "EISDIR" });
  } finally {
    restore();
  }
  await sleep(50);
  assert.equal(ran, false);
  assert.equal(listJobs().some((j) => j.title === "unaudited"), false);
});

test("an audit failure when a job ends is logged and does not crash the server", async () => {
  let release;
  const job = startJob({ kind: "test", title: "end unaudited" }, () => new Promise((r) => (release = r)));
  await until(() => release);
  const restore = breakAudit();
  try {
    release("done");
    assert.ok(await until(() => getJob(job.id).log.some((e) => /audit/.test(e.l)), 5000));
  } finally {
    restore();
  }
  assert.equal(getJob(job.id).status, "ok");
});
