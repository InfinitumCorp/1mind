// Every long-running operation (pull, build, scan, conjure) is a job with a live log.
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { audit } from "./store.js";

const jobs = new Map();
const MAX_JOBS = 300;
const MAX_LOG = 4000;
const MAX_STDERR = 64 * 1024; // characters of a child's stderr kept for the caller: the end of it
const MAX_LINE = 2000; // characters of one log line
const DRAIN_MS = 5000; // how long a finished command's output may stay open before it is cut off

export function listJobs() {
  return [...jobs.values()].reverse().map(({ log, controller, ...j }) => ({ ...j, lines: log.length }));
}

export function getJob(id) {
  const j = jobs.get(id);
  if (!j) return null;
  const { controller, ...rest } = j;
  return rest;
}

export function cancelJob(id) {
  const j = jobs.get(id);
  if (!j || j.status !== "running") return false;
  j.controller.abort();
  return true;
}

/** Runs fn(ctx) as a job. ctx: { log, signal, exec, job }. Resolves immediately with the job. */
export function startJob({ kind, title, target }, fn) {
  const job = {
    id: crypto.randomBytes(6).toString("hex"),
    kind, title, target: target ?? null,
    status: "running",
    startedAt: new Date().toISOString(),
    endedAt: null,
    result: null,
    log: [],
    controller: new AbortController(),
  };
  // Audited before the job exists: if the record cannot be written this throws, and a job listed
  // as running that never started would block every later pull and build.
  audit("job.start", { job: job.id, kind, title, target });
  jobs.set(job.id, job);
  if (jobs.size > MAX_JOBS) {
    // Evict the oldest finished jobs; never drop one that is still running.
    for (const [id, j] of jobs) {
      if (jobs.size <= MAX_JOBS) break;
      if (j.status !== "running") jobs.delete(id);
    }
  }

  const log = (line, level = "info") => {
    for (const l of String(line).split(/\r?\n/)) {
      if (!l.trim()) continue;
      job.log.push({ t: Date.now(), level, l: l.slice(0, MAX_LINE) });
    }
    if (job.log.length > MAX_LOG) job.log.splice(0, job.log.length - MAX_LOG);
  };
  const ctx = { job, log, signal: job.controller.signal, exec: (cmd, args, opts) => exec(cmd, args, { ...opts, log, signal: job.controller.signal }) };

  Promise.resolve()
    .then(() => fn(ctx))
    .then((result) => {
      // Loops that carry on past a failed item can still resolve after a cancel.
      job.status = job.controller.signal.aborted ? "cancelled" : "ok";
      job.result = result ?? null;
    })
    .catch((err) => {
      job.status = job.controller.signal.aborted ? "cancelled" : "failed";
      job.result = { error: err?.message || String(err) };
      log(err?.message || String(err), "error");
    })
    .finally(() => {
      job.endedAt = new Date().toISOString();
      try {
        audit("job.end", { job: job.id, kind, status: job.status });
      } catch (e) {
        // Nothing awaits this chain: a throw here would be an unhandled rejection, which ends 1MIND.
        console.error(`job ${job.id} end could not be audited: ${e.message}`);
        log(`audit record for the end of this job could not be written: ${e.message}`, "error");
      }
    });
  return job;
}

const SAFE_ARG = /^[\w@:./=,+\-#~^]+$/;
const SHIMS = new Set(["npm", "npx", "pnpm", "yarn", "corepack"]);

/** Running children, so none outlives 1MIND. */
const children = new Set();

/**
 * Kills a child and everything it started. child.kill() alone reaches only the direct child:
 * on Windows that is the cmd.exe running a package-manager shim, and npm keeps going.
 */
function killTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    // taskkill walks down from a live parent; once it has exited the pid may be someone else's.
    if (child.exitCode !== null || child.signalCode !== null) return;
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  } else {
    // The group outlives the direct child for as long as anything it started is still in it.
    try {
      process.kill(-child.pid, "SIGKILL"); // the process group (see `detached` below)
    } catch {
      child.kill("SIGKILL");
    }
  }
}
process.on("exit", () => children.forEach(killTree));

/**
 * Hands a stream's output to `log` one whole line at a time: a chunk can end in the middle of
 * one. An unfinished line is held, no longer than the log would keep, until flush().
 */
function lineLogger(log, level) {
  let pending = "";
  return {
    push(chunk) {
      const lines = chunk.split(/\r\n|\r|\n/);
      lines[0] = pending + lines[0];
      pending = lines.pop().slice(0, MAX_LINE);
      for (const l of lines) log(l.slice(0, MAX_LINE), level);
    },
    flush() {
      if (pending) log(pending, level);
      pending = "";
    },
  };
}

const aborted = () => Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" });

/**
 * Spawn a process, streaming output to the log. On Windows .cmd shims need a shell, so every
 * argument is checked against a conservative pattern before it is passed through.
 */
export function exec(cmd, args = [], { cwd, log = () => {}, signal, env, capture = false, allowFail = false, quiet = false, drainMs = DRAIN_MS } = {}) {
  // Only package-manager .cmd shims need a shell on Windows; git/gh are real executables.
  const win = process.platform === "win32" && SHIMS.has(cmd);
  for (const a of [cmd, ...args]) {
    if (win && !SAFE_ARG.test(a)) return Promise.reject(new Error(`refusing unsafe argument: ${a}`));
  }
  if (signal?.aborted) return Promise.reject(aborted());
  if (!quiet) log(`$ ${[cmd, ...args].join(" ")}`, "cmd");
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: "0" }, shell: win, windowsHide: true, detached: process.platform !== "win32" });
    children.add(child);
    const onAbort = () => killTree(child);
    signal?.addEventListener("abort", onAbort, { once: true });
    let drain;
    const settled = () => {
      clearTimeout(drain);
      children.delete(child);
      signal?.removeEventListener("abort", onAbort);
    };
    let out = "";
    let err = "";
    // Decode as a stream: a multibyte character can be split across two chunks.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    const outLines = lineLogger(log);
    const errLines = lineLogger(log, "stderr");
    child.stdout.on("data", (s) => {
      if (capture) out += s;
      else outLines.push(s);
    });
    child.stderr.on("data", (s) => {
      err = (err + s).slice(-MAX_STDERR);
      if (!capture || !quiet) errLines.push(s);
    });
    child.on("error", (e) => {
      settled();
      reject(e);
    });
    // "close" waits for the output pipes, and a process the command left behind (a server a
    // build script started) holds them open for as long as it runs: the job would never end.
    child.on("exit", () => {
      drain = setTimeout(() => {
        log(`${cmd} finished but left a process running; stopping it`, "error");
        killTree(child);
        // One that moved to its own group survives that; stop listening to it.
        child.stdout.destroy();
        child.stderr.destroy();
      }, drainMs);
    });
    child.on("close", (code) => {
      settled();
      outLines.flush();
      errLines.flush();
      if (signal?.aborted) reject(aborted());
      else if (code === 0 || allowFail) resolve({ code, stdout: out, stderr: err });
      else {
        const why = err.trim().split("\n").slice(-3).map((l) => l.slice(0, 500)).join(" | ");
        reject(new Error(`${cmd} exited with code ${code}${why ? ": " + why : ""}`));
      }
    });
  });
}
