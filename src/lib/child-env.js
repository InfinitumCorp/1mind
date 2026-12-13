// What 1MIND's child processes may see and run.
import { loadProviderEntries } from "./llm-config.js";

/** 1MIND's own secrets (session signing key, data-at-rest master key, model and search keys). */
const OWN_SECRETS = ["ONEMIND_TOKEN", "INF512_MASTER_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENCLAW_GATEWAY_TOKEN", "AI_API_KEY", "OMNIROUTE_API_KEY", "CONJURE_PRODUCT_KEY", "BRAVE_SEARCH_API_KEY", "YANDEX_SEARCH_API_KEY"];

/**
 * Env overrides that remove 1MIND's secrets from a child process. A build runs the repo's own
 * scripts and its dependencies' install hooks, none of which need them.
 */
export function withoutSecrets(env = process.env) {
  const names = new Set([...OWN_SECRETS, ...loadProviderEntries(env).entries.map((e) => e.apiKeyEnv).filter(Boolean)]);
  // spawn() leaves out variables whose value is undefined. Match any case: Windows ignores it.
  const upper = new Set([...names].map((n) => n.toUpperCase()));
  return Object.fromEntries(Object.keys(env).filter((k) => upper.has(k.toUpperCase())).map((k) => [k, undefined]));
}

/**
 * A build runs the repo's dependencies, which can write into the checkout's .git, so git calls
 * on a workspace mirror skip hooks and fsmonitor commands.
 */
const MIRROR_GIT_CONFIG = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

/**
 * Runs git on a workspace mirror through `run` (jobs.js exec or ctx.exec). Filters and other
 * commands a planted .git/config can still name get none of 1MIND's secrets.
 */
export function mirrorGit(run, dir, args, opts = {}) {
  return run("git", [...MIRROR_GIT_CONFIG, "-C", dir, ...args], { ...opts, env: { ...opts.env, ...withoutSecrets() } });
}
