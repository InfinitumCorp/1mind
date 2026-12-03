// Pluggable provider registry: built-ins (Google 10, Claude 100) plus any LLM from AI_PROVIDERS_JSON /
// AI_PROVIDERS_FILE, ordered by priority (ties keep built-ins first, then config order).
import { createGoogleAI, googleAI, GoogleUnavailable } from "./google-ai.js";
import { loadProviderEntries } from "./llm-config.js";
import { createCustomRouter } from "./llm-router.js";

export const GOOGLE_PRIORITY = 10;
export const CLAUDE_PRIORITY = 100;
let warned = false;

/** Routers for the configured providers, in priority order: [{ name, priority, router }]. */
export function customRouters({ env = process.env, fetch, now, warn = (m) => console.warn(`[ai-providers] ${m}`) } = {}) {
  const { entries, warnings } = loadProviderEntries(env);
  if (!warned || env !== process.env) for (const w of warnings) warn(w);
  warned = true;
  const out = [];
  for (const e of entries) {
    const router = e.kind === "gemini"
      ? createGoogleAI({ env: { GEMINI_API_KEY: env[e.apiKeyEnv], ...(e.smart?.[0] ? { GEMINI_SMART_MODEL: e.smart[0] } : {}), ...(e.fast?.[0] ? { GEMINI_FAST_MODEL: e.fast[0] } : {}) }, ...(fetch ? { fetch } : {}), ...(now ? { now } : {}) })
      : createCustomRouter(e, { env, fetch, now });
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
