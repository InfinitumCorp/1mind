// Pluggable provider registry: built-ins (Google 10, Claude 100) plus any LLM from AI_PROVIDERS_JSON /
// AI_PROVIDERS_FILE, ordered by priority (ties keep built-ins first, then config order).
import { createHash } from "node:crypto";
import { createGoogleAI, googleAI, GoogleUnavailable } from "./google-ai.js";
import { loadProviderEntries } from "./llm-config.js";
import { createCustomRouter } from "./llm-router.js";

export const GOOGLE_PRIORITY = 10;
export const CLAUDE_PRIORITY = 100;
let warned = false;
// A router remembers which of its models are cooling down (a 429 with no quota lasts a day), so
// the process keeps one per configured provider instead of building a fresh one for every run.
// Keyed by provider name: an edited entry or rotated key replaces the old router (and drops its
// closure over the old key) instead of piling up; providers no longer configured are evicted.
// Only a SHA-256 fingerprint of the key is kept here, never the key itself.
const shared = new Map();
const fingerprint = (e, key) => createHash("sha256").update(JSON.stringify([e, key ?? ""])).digest("hex");

/** Number of cached provider routers (for tests). */
export function sharedRouterCount() {
  return shared.size;
}

/** Routers for the configured providers, in priority order: [{ name, priority, router }]. */
export function customRouters({ env = process.env, fetch, now, warn = (m) => console.warn(`[ai-providers] ${m}`) } = {}) {
  const { entries, warnings } = loadProviderEntries(env);
  if (!warned || env !== process.env) for (const w of warnings) warn(w);
  warned = true;
  const out = [];
  const cache = env === process.env && !fetch && !now;
  if (cache) {
    const names = new Set(entries.map((e) => e.name));
    for (const name of shared.keys()) if (!names.has(name)) shared.delete(name);
  }
  for (const e of entries) {
    const make = () => e.kind === "gemini"
      ? createGoogleAI({ env: { GEMINI_API_KEY: env[e.apiKeyEnv], ...(e.smart?.[0] ? { GEMINI_SMART_MODEL: e.smart[0] } : {}), ...(e.fast?.[0] ? { GEMINI_FAST_MODEL: e.fast[0] } : {}) }, ...(fetch ? { fetch } : {}), ...(now ? { now } : {}) })
      : createCustomRouter(e, { env, fetch, now });
    let router;
    if (cache) {
      const id = fingerprint(e, e.apiKeyEnv ? env[e.apiKeyEnv] : "");
      const hit = shared.get(e.name);
      if (hit?.id === id) router = hit.router;
      else {
        router = make();
        shared.set(e.name, { id, router });
      }
    } else router = make();
    if (router) out.push({ name: e.name, priority: e.priority, router });
  }
  return out.sort((a, b) => a.priority - b.priority);
}

/** One chat() that tries Google (priority 10) and the custom providers in priority order. null when none. */
export function aiChat(opts = {}) {
  const google = opts.google === undefined ? googleAI() : opts.google;
  const list = [...(google ? [{ priority: GOOGLE_PRIORITY, router: google }] : []), ...customRouters(opts)].sort((a, b) => a.priority - b.priority);
  if (!list.length) return null;
  return {
    async chat(messages, o) {
      let last;
      for (const { router } of list) {
        try {
          return await router.chat(messages, o);
        } catch (e) {
          if (!(e instanceof GoogleUnavailable) || o?.signal?.aborted) throw e;
          last = e;
        }
      }
      throw last;
    },
  };
}
