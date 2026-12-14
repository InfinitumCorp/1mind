// GitHub through the authenticated `gh` CLI: the token never touches 1MIND's own storage.
import fs from "node:fs";
import path from "node:path";
import { exec } from "./jobs.js";
import { REPOS_DIR } from "../config.js";
import { productFor, EXCLUDED } from "./products.js";
import { httpError } from "./http-body.js";
import { mirrorGit } from "./child-env.js";

const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
export const validRepo = (n) => typeof n === "string" && REPO_NAME.test(n) && n !== "." && n !== ".." && !EXCLUDED.has(n);

let ownerCache = process.env.ONEMIND_GH_OWNER || null;
export async function owner() {
  if (ownerCache) return ownerCache;
  const r = await ghRun(["api", "user", "--jq", ".login"], false);
  if (r.code !== 0) throw new Error(`cannot reach GitHub: ${(r.stderr || "").trim().split("\n").pop()}`);
  ownerCache = r.stdout.trim();
  return ownerCache;
}

const TRANSIENT = /timeout|timed out|connection reset|EOF|i\/o timeout|no such host|503|502|connection refused/i;

/** Runs gh, retrying transient network failures (TLS/handshake timeouts, resets) with backoff. */
async function ghRun(args, allowFail) {
  let last;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1500 * 2 ** (attempt - 1)));
    const r = await exec("gh", args, { capture: true, quiet: true, allowFail: true, signal: AbortSignal.timeout(30_000) }).catch((e) => ({
      code: 1,
      stderr: e.name === "AbortError" ? "gh timed out after 30s" : e.message,
    }));
    if (r.code === 0 || !TRANSIENT.test(r.stderr || "")) return r;
    last = r;
  }
  return last;
}

async function ghJson(args, { allowFail = false } = {}) {
  const r = await ghRun(args, allowFail);
  if (r.code !== 0 && !allowFail) throw new Error(`gh ${args[0]} failed: ${(r.stderr || "").trim().split("\n").pop()}`);
  if (r.code !== 0) return { error: (r.stderr || "").trim().split("\n").pop() || `exit ${r.code}` };
  try {
    return JSON.parse(r.stdout || "null");
  } catch {
    return { error: "bad JSON from gh" };
  }
}

const apiArgs = (route) => ["api", "-H", "Accept:application/vnd.github+json", route];
export const api = (route) => ghJson(apiArgs(route), { allowFail: true });

/**
 * Every page of a list endpoint as one array; `api` alone stops at the first page. A page that
 * fails makes the whole result `{ error }`, so a partial list is never mistaken for all of it.
 */
export async function apiAll(route, run = ghJson) {
  const pages = await run([...apiArgs(route), "--paginate", "--slurp"], { allowFail: true });
  return Array.isArray(pages) ? pages.flat() : pages;
}

let repoCache = { at: 0, data: null };
export async function listRepos({ fresh = false } = {}) {
  if (!fresh && repoCache.data && Date.now() - repoCache.at < 60_000) return repoCache.data;
  const o = await owner();
  const fields = "name,description,primaryLanguage,updatedAt,pushedAt,url,isPrivate,isArchived,defaultBranchRef,diskUsage,visibility";
  const raw = await ghJson(["repo", "list", o, "--limit", "300", "--json", fields]);
  if (raw?.error) throw new Error(`gh repo list failed: ${raw.error}`);
  const data = raw.filter((r) => !EXCLUDED.has(r.name)).map((r) => ({
    name: r.name,
    description: r.description || "",
    language: r.primaryLanguage?.name || null,
    pushedAt: r.pushedAt,
    updatedAt: r.updatedAt,
    url: r.url,
    private: r.isPrivate,
    archived: r.isArchived,
    visibility: r.visibility,
    defaultBranch: r.defaultBranchRef?.name || "main",
    sizeKb: r.diskUsage,
    ...productFor(r.name),
    local: localState(r.name),
  }));
  repoCache = { at: Date.now(), data };
  return data;
}

export function invalidateRepos() {
  repoCache.at = 0;
}

export function repoDir(name) {
  if (!validRepo(name)) throw new Error("invalid repo name");
  return path.join(REPOS_DIR, name);
}

export function localState(name) {
  const dir = path.join(REPOS_DIR, name);
  if (!fs.existsSync(path.join(dir, ".git"))) return { pulled: false };
  let head = null;
  try {
    const h = fs.readFileSync(path.join(dir, ".git", "HEAD"), "utf8").trim();
    head = h.startsWith("ref:") ? h.slice(5).replace("refs/heads/", "") : h.slice(0, 7);
  } catch {}
  return { pulled: true, branch: head, path: dir };
}

/**
 * Runs a clone into `dir`. A clone that is cancelled or dies part-way can leave the folder behind,
 * and every later pull would fail on it, so a folder this attempt created is removed again.
 */
export async function cloneInto(dir, clone) {
  const existed = fs.existsSync(dir);
  try {
    await clone();
  } catch (e) {
    // Windows can hold the files for a moment after the process tree is killed.
    if (!existed) await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    throw e;
  }
}

/** Clone or fast-forward a repo into the 1MIND workspace. */
export async function pullRepo(name, { exec: run }) {
  const o = await owner();
  const dir = repoDir(name);
  if (fs.existsSync(path.join(dir, ".git"))) {
    // Workspace clones are 1MIND-managed mirrors; anything dirty is a build byproduct.
    // Stash it (recoverable with `git stash list`) so the fast-forward can proceed.
    const { stdout: dirty } = await mirrorGit(run, dir, ["status", "--porcelain"], { capture: true, quiet: true });
    if (dirty.trim()) {
      await mirrorGit(run, dir, ["stash", "push", "--include-untracked", "-m", "1mind: build byproducts before pull"]);
    }
    await mirrorGit(run, dir, ["fetch", "--prune", "origin"]);
    await mirrorGit(run, dir, ["pull", "--ff-only"]);
  } else {
    await cloneInto(dir, () => run("gh", ["repo", "clone", `${o}/${name}`, dir]));
  }
  const { stdout } = await mirrorGit(run, dir, ["log", "-1", "--format=%h %s (%cr)"], { capture: true });
  invalidateRepos();
  return { head: stdout.trim() };
}

/** Ruleset rules that stop someone force-pushing or pushing straight to a branch. */
const GUARDS = new Set(["non_fast_forward", "pull_request", "update", "required_status_checks", "merge_queue"]);

/**
 * Whether a branch is protected, by classic branch protection or by a ruleset (which the classic
 * endpoint knows nothing about and answers 404 for). Returns { protected, answers }, where
 * `answers` are the raw API results so a caller can tell an outage from a "no".
 */
export async function branchProtection(get, base, branch) {
  const classic = await get(`${base}/branches/${branch}/protection`);
  if (!classic?.error) return { protected: true, answers: [classic] };
  const rules = await get(`${base}/rules/branches/${branch}`);
  const guarded = Array.isArray(rules) && rules.some((r) => GUARDS.has(r?.type));
  return { protected: guarded, answers: guarded ? [rules] : [classic, rules] };
}

/** Live operational picture for one repo: commits, PRs, CI, security alerts, protection. */
export async function repoDetail(name) {
  if (!validRepo(name)) throw httpError(400, "invalid repo name");
  const o = await owner();
  const base = `repos/${o}/${name}`;
  const repos = await listRepos();
  const meta = repos.find((r) => r.name === name);
  const branch = meta?.defaultBranch || "main";
  const [commits, pulls, runs, dependabot, secrets, codescan, protection] = await Promise.all([
    api(`${base}/commits?per_page=8`),
    api(`${base}/pulls?state=open&per_page=20`),
    api(`${base}/actions/runs?per_page=8`),
    apiAll(`${base}/dependabot/alerts?state=open&per_page=100`),
    apiAll(`${base}/secret-scanning/alerts?state=open&per_page=100`),
    apiAll(`${base}/code-scanning/alerts?state=open&per_page=100`),
    branchProtection(api, base, branch),
  ]);
  const arr = (x) => (Array.isArray(x) ? x : []);
  return {
    meta: meta ?? { name, ...productFor(name) },
    commits: arr(commits).map((c) => ({ sha: c.sha.slice(0, 7), msg: c.commit.message.split("\n")[0], author: c.commit.author?.name, date: c.commit.author?.date, url: c.html_url })),
    pulls: arr(pulls).map((p) => ({ number: p.number, title: p.title, user: p.user?.login, draft: p.draft, url: p.html_url, updated: p.updated_at })),
    runs: arr(runs?.workflow_runs).map((r) => ({ id: r.id, name: r.name, status: r.status, conclusion: r.conclusion, branch: r.head_branch, url: r.html_url, date: r.created_at })),
    alerts: {
      dependabot: Array.isArray(dependabot) ? dependabot.length : null,
      secretScanning: Array.isArray(secrets) ? secrets.length : null,
      codeScanning: Array.isArray(codescan) ? codescan.length : null,
    },
    protected: protection.protected,
  };
}
