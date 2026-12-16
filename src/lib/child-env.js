// What 1MIND's child processes may see and run.
import fs from "node:fs";
import path from "node:path";
import { loadProviderEntries } from "./llm-config.js";

/** 1MIND's own secrets (session signing key, data-at-rest master key, model and search keys). */
const OWN_SECRETS = ["ONEMIND_TOKEN", "INF512_MASTER_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENCLAW_GATEWAY_TOKEN", "AI_API_KEY", "OMNIROUTE_API_KEY", "CONJURE_PRODUCT_KEY", "BRAVE_SEARCH_API_KEY", "YANDEX_SEARCH_API_KEY"];

/** GitHub tokens `gh` reads. Git on a mirror may need them (gh is its credential helper). */
export const GITHUB_TOKENS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];

/**
 * Env overrides that remove 1MIND's secrets from a child process. A build runs the repo's own
 * scripts and its dependencies' install hooks, none of which need them. `keep` names exceptions.
 */
export function withoutSecrets(env = process.env, { keep = [] } = {}) {
  const names = new Set([...OWN_SECRETS, ...GITHUB_TOKENS, ...loadProviderEntries(env).entries.map((e) => e.apiKeyEnv).filter(Boolean)]);
  for (const k of keep) names.delete(k);
  // spawn() leaves out variables whose value is undefined. Match any case: Windows ignores it.
  const upper = new Set([...names].map((n) => n.toUpperCase()));
  return Object.fromEntries(Object.keys(env).filter((k) => upper.has(k.toUpperCase())).map((k) => [k, undefined]));
}

/**
 * A build runs the repo's dependencies, which can write into the checkout's .git, so git calls
 * on a workspace mirror skip the hooks and commands planted there.
 */
const MIRROR_GIT_CONFIG = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "protocol.ext.allow=never", "gc.auto=0", "maintenance.auto=false",
  "fetch.recurseSubmodules=false", "submodule.recurse=false", "diff.ignoreSubmodules=all"].flatMap((c) => ["-c", c]);

const HELPER = /^credential\.(.*\.)?helper$/s;

/** `-c` overrides that switch off the commands a checkout's own config names. */
async function plantedOverrides(run, dir, opts) {
  // Listing config runs nothing. Records are "scope\0key\nvalue\0".
  const { stdout } = await run("git", ["-C", dir, "config", "--list", "--includes", "--show-scope", "-z"], { ...opts, capture: true, quiet: true, allowFail: false });
  const parts = stdout.split("\0");
  const trusted = [];
  const local = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const nl = parts[i + 1].indexOf("\n");
    const entry = nl < 0 ? [parts[i + 1], "true"] : [parts[i + 1].slice(0, nl), parts[i + 1].slice(nl + 1)];
    if (parts[i] === "local" || parts[i] === "worktree") local.push(entry);
    else if (parts[i] === "system" || parts[i] === "global") trusted.push(entry);
  }
  const set = new Map();
  let resetHelpers = false;
  for (const [key] of local) {
    const filter = /^(filter\..*)\.(clean|smudge|process|required)$/s.exec(key);
    if (filter) {
      for (const v of ["clean", "smudge", "process"]) set.set(`${filter[1]}.${v}`, "");
      set.set(`${filter[1]}.required`, "false");
    } else if (HELPER.test(key)) resetHelpers = true;
    else if (key === "core.sshcommand") set.set(key, "ssh");
    else if (key === "core.askpass") set.set(key, "");
    else if (key === "core.alternaterefscommand") set.set(key, "true");
    else if (/^gpg\.(.*\.)?program$/s.test(key)) set.set(key, "false");
    // git keeps the first value of these, so no override can replace them.
    else if (key === "core.gitproxy" || /^remote\..*\.uploadpack$/s.test(key)) throw new Error(`refusing to run git: ${dir}/.git/config sets ${key}; remove it`);
  }
  const overrides = [...set];
  // An empty helper clears the list, the machine's own helpers included, so those are added back.
  if (resetHelpers) overrides.push(["credential.helper", ""], ...trusted.filter(([key]) => HELPER.test(key)));
  // `-c` splits at the first "=".
  const bad = overrides.find(([key]) => key.includes("="));
  if (bad) throw new Error(`refusing to run git: cannot override ${bad[0]} set in ${dir}/.git/config; remove it`);
  return overrides.flatMap(([key, value]) => ["-c", `${key}=${value}`]);
}

/**
 * The same for every checked-out submodule, nested ones included. `submodule.<name>.ignore` can
 * make git look inside one, and the git it starts there reads that config but inherits our `-c`.
 */
async function submoduleOverrides(run, dir, opts, inherited) {
  // Lists the index only. Entries are "mode object stage\tpath\0".
  const { stdout } = await run("git", [...MIRROR_GIT_CONFIG, ...inherited, "-C", dir, "ls-files", "--stage", "-z"], { ...opts, capture: true, quiet: true, allowFail: false });
  const paths = new Set(stdout.split("\0").filter((e) => e.startsWith("160000 ")).map((e) => e.slice(e.indexOf("\t") + 1)));
  const found = [];
  for (const p of paths) {
    const sub = path.join(dir, p);
    // Without its own .git, git would not enter it (and `-C` would answer for the parent).
    if (!fs.existsSync(path.join(sub, ".git"))) continue;
    const own = await plantedOverrides(run, sub, opts);
    found.push(...own, ...(await submoduleOverrides(run, sub, opts, [...inherited, ...own])));
  }
  return found;
}

/**
 * Runs git on a workspace mirror through `run` (jobs.js exec or ctx.exec). Whatever it still
 * starts gets none of 1MIND's secrets; GitHub tokens stay, for fetching private repos.
 */
export async function mirrorGit(run, dir, args, opts = {}) {
  const safe = { ...opts, env: { ...opts.env, ...withoutSecrets(process.env, { keep: GITHUB_TOKENS }) } };
  const own = await plantedOverrides(run, dir, safe);
  const subs = await submoduleOverrides(run, dir, safe, own);
  return run("git", [...MIRROR_GIT_CONFIG, ...own, ...subs, "-C", dir, ...args], safe);
}
