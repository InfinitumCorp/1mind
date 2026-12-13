// @search inside 1MIND: Infinitum Search (synced from InfinitumCorp/infinitum-nexus packages/ai,
// don't edit ../search). A web answer with numbered sources for the signed-in owner.
// Off until SEARXNG_URL, YANDEX_SEARCH_API_KEY + YANDEX_FOLDER_ID or BRAVE_SEARCH_API_KEY is set;
// answers use AI_BASE_URL/AI_API_KEY/AI_MODEL or OMNIROUTE_*.
import { searchFromEnv, chatFromEnv, parseSearchMention } from "../search/search.mjs";
import { aiChat } from "./llm-registry.js";

/**
 * fetch for search.mjs that does not follow redirects unless a call asks to: engine and answer
 * calls carry API keys (Brave's header survives a cross-origin redirect) and the user's question.
 * The page crawler sets its own redirect mode and re-checks every hop, so it is unaffected.
 */
export const keyedFetch = (fetchImpl = globalThis.fetch) => (url, init = {}) => fetchImpl(url, { ...init, redirect: init.redirect ?? "manual" });

/**
 * Answer model: Google free tier first (when GEMINI_API_KEY is set), then the configured
 * AI_BASE_URL / OmniRoute chat. undefined lets searchFromEnv use its own default.
 */
export function answerChat(env = process.env, ai = aiChat(), { fetch } = {}) {
  if (!ai) return undefined;
  let next;
  return async (messages, opts = {}) => {
    try {
      return await ai.chat(messages, { tier: "fast", signal: opts.signal });
    } catch {
      next ??= chatFromEnv(env, { fetch: keyedFetch(fetch) });
      if (!next) throw Object.assign(new Error("Couldn't reach the answer model."), { status: 502 });
      return next(messages, opts);
    }
  };
}

/** Infinitum Search from the environment, with redirect-safe fetch; null when no engine is set. */
export function buildSearch(env = process.env, { fetch, chat = answerChat(env) } = {}) {
  return searchFromEnv(env, { fetch: keyedFetch(fetch), chat });
}

let shared;
let sharedError = "";
function fromEnv() {
  if (shared === undefined) {
    try {
      shared = buildSearch();
    } catch (e) {
      shared = null;
      sharedError = e.message;
    }
  }
  return shared;
}

/** { connected, engines, answers, error? } — never a URL or key. */
export function searchStatus(search = fromEnv()) {
  return { connected: Boolean(search), engines: search?.engines ?? [], answers: Boolean(search?.answers), ...(sharedError ? { error: sharedError } : {}) };
}

/** Answers { query } or { text: "... @search ..." }. Throws { status } errors for the route. */
export async function askSearch(body, search = fromEnv()) {
  const fail = (status, message) => Object.assign(new Error(message), { status });
  if (!search) throw fail(503, "Infinitum Search is not configured: set SEARXNG_URL, YANDEX_SEARCH_API_KEY + YANDEX_FOLDER_ID, or BRAVE_SEARCH_API_KEY.");
  const query = typeof body?.query === "string" ? body.query : parseSearchMention(body?.text)?.query ?? "";
  if (!query.trim() || query.length > 2000) throw fail(400, "Write a question (1 to 2000 characters).");
  return search.ask(query);
}
