// Every long-running operation (pull, build, scan, conjure) is a job with a live log.
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { audit } from "./store.js";

const jobs = new Map();
const MAX_JOBS = 300;
const MAX_LOG = 4000;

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
  jobs.set(job.id, job);
  if (jobs.size > MAX_JOBS) {
    // Drop the oldest finished job; a running one must stay visible and cancellable.
    const old = [...jobs.values()].find((j) => j.status !== "running");
    if (old) jobs.delete(old.id);
  }
  audit("job.start", { job: job.id, kind, title, target });

  const log = (line, level = "info") => {
    // A lone \r ends a line too (progress output redraws with it), and a CRLF that arrives
    // split across two chunks must not leave a stray \r on the first line.
    for (const l of String(line).split(/\r\n|\r|\n/)) {
      if (!l.trim()) continue;
      job.log.push({ t: Date.now(), level, l: l.slice(0, 2000) });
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
      audit("job.end", { job: job.id, kind, status: job.status });
    });
  return job;
}

/** stderr kept per child: callers only read its last lines, and a noisy build can print megabytes. */
export const STDERR_TAIL = 64 * 1024;

const SAFE_ARG = /^[\w@:./=,+\-#~^]+$/;
const SHIMS = new Set(["npm", "npx", "pnpm", "yarn", "corepack"]);

/** Running children, so none outlives 1MIND. */
const children = new Set();

/**
 * Kills a child and everything it started. child.kill() alone reaches only the direct child:
 * on Windows that is the cmd.exe running a package-manager shim, and npm keeps going.
 */
function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL"); // the process group (see `detached` below)
    } catch {
      child.kill("SIGKILL");
    }
  }
}
process.on("exit", () => children.forEach(killTree));

/** Longest unfinished line held back; past this it is logged as it stands. */
const MAX_PENDING = 8 * 1024;

/**
 * Hands `emit` whole lines only. A child's output arrives in pipe-sized chunks that can end
 * mid-line, and logging each chunk as it came split one line into two log entries.
 */
export function lineBuffer(emit) {
  let pending = "";
  return {
    push(s) {
      pending += s;
      const cut = Math.max(pending.lastIndexOf("\n"), pending.lastIndexOf("\r"));
      if (cut >= 0) {
        emit(pending.slice(0, cut + 1));
        pending = pending.slice(cut + 1);
      }
      if (pending.length > MAX_PENDING) {
        emit(pending);
        pending = "";
      }
    },
    flush() {
      if (pending) emit(pending);
      pending = "";
    },
  };
}

const aborted = () => Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" });

/**
 * Spawn a process, streaming output to the log. On Windows .cmd shims need a shell, so every
 * argument is checked against a conservative pattern before it is passed through.
 */
export function exec(cmd, args = [], { cwd, log = () => {}, signal, env, capture = false, allowFail = false, quiet = false } = {}) {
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
    const settled = () => {
      children.delete(child);
      signal?.removeEventListener("abort", onAbort);
    };
    let out = "";
    let err = "";
    const outLines = lineBuffer(log);
    const errLines = lineBuffer((l) => log(l, "stderr"));
    // Decode as a stream: a multibyte character can be split across two chunks.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (s) => {
      if (capture) out += s;
      else outLines.push(s);
    });
    child.stderr.on("data", (s) => {
      err += s;
      if (err.length > STDERR_TAIL) err = err.slice(-STDERR_TAIL);
      if (!capture || !quiet) errLines.push(s);
    });
    child.on("error", (e) => {
      settled();
      reject(e);
    });
    child.on("close", (code) => {
      outLines.flush();
      errLines.flush();
      settled();
      if (signal?.aborted) reject(aborted());
      else if (code === 0 || allowFail) resolve({ code, stdout: out, stderr: err });
      else reject(new Error(`${cmd} exited with code ${code}${err ? ": " + err.trim().split("\n").slice(-3).join(" | ") : ""}`));
    });
  });
}
