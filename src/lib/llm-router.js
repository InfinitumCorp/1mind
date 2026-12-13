// Router for one configured provider (kind openai | anthropic): same shape as the Google router,
// complete(body, { tier, signal }) -> { model, response } where response.json() is OpenAI-shaped.
// Same rules as Google: 429/403/404/5xx/timeout cool the model and the next one is tried; when all
// fail GoogleUnavailable is thrown so the caller falls through to the next provider. Keys never logged.
// Redirects are never followed: fetch only strips Authorization on a cross-origin hop, so an x-api-key
// (or a custom header) would otherwise travel to whatever host a 3xx names. A 3xx cools the model.
import { GoogleUnavailable, stripThought } from "./google-ai.js";
import { toAnthropic, fromAnthropic } from "./llm-anthropic.js";

const MAX_TRIES = 4;
const DAY = 86_400_000;
const NO_QUOTA = /limit:\s*0|insufficient[_ ]quota|check your plan and billing|credit balance is too low/i;
const NOT_CHAT = /embed|tts|whisper|image|dall|audio|moderation|rerank|transcribe|vision-preview|speech|imagen|veo|sora/i;
const SMALL = /mini|small|lite|flash|haiku|instant|nano|\b[1-9]b\b|8b/i;

export function createCustomRouter(entry, { env = process.env, fetch: fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 120_000 } = {}) {
  const key = entry.apiKeyEnv ? env[entry.apiKeyEnv] || "" : "";
  if (entry.apiKeyEnv && !key) return null; // provider absent until its key env var is set
  const anthropic = entry.kind === "anthropic";
  const headers = () => ({
    "content-type": "application/json",
    ...(anthropic ? { "anthropic-version": "2023-06-01", ...(key ? { "x-api-key": key } : {}) } : key ? { authorization: `Bearer ${key}` } : {}),
    ...entry.headers,
  });
  const cool = new Map();
  let found; // auto-discovered list { at, ids }

  async function discover(signal) {
    if (found && now() - found.at < 6 * 3600_000) return found.ids;
    let ids = [];
    try {
      const limit = AbortSignal.timeout(15_000);
      const r = await fetchImpl(`${entry.baseUrl}/models`, { headers: headers(), redirect: "manual", signal: signal ? AbortSignal.any([signal, limit]) : limit });
      if (r.ok && !isRedirect(r)) ids = ((await r.json())?.data || []).map((m) => String(m.id || "")).filter((id) => id && !NOT_CHAT.test(id));
    } catch (e) {
      if (signal?.aborted) throw e; // a cancelled run says nothing about the provider's models
    }
    found = { at: ids.length ? now() : now() - 6 * 3600_000 + 60_000, ids };
    return ids;
  }

  async function candidates(tier, signal) {
    const want = tier === "fast" ? entry.fast : entry.smart;
    let list = want;
    if (want === "auto") {
      const ids = await discover(signal);
      list = tier === "fast" ? [...ids.filter((i) => SMALL.test(i)), ...ids.filter((i) => !SMALL.test(i))] : [...ids.filter((i) => !SMALL.test(i)), ...ids.filter((i) => SMALL.test(i))];
    }
    return [...new Set(list || [])].filter((m) => (cool.get(m) || 0) <= now());
  }

  const isRedirect = (res) => res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400);
  const retryAfter = (res) => {
    const v = Number(res.headers?.get?.("retry-after"));
    return Number.isFinite(v) && v > 0 ? Math.min(v, 3600) * 1000 : 60_000;
  };

  async function complete(body, { tier = "smart", signal } = {}) {
    const list = await candidates(tier, signal);
    let last = `no ${entry.name} model available`;
    for (const model of list.slice(0, MAX_TRIES)) {
      let res;
      try {
        res = await fetchImpl(`${entry.baseUrl}/${anthropic ? "messages" : "chat/completions"}`, {
          method: "POST",
          headers: headers(),
          redirect: "manual",
          body: JSON.stringify(anthropic ? toAnthropic(body, model) : { ...body, stream: false, model }),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        if (signal?.aborted) throw e;
        cool.set(model, now() + 60_000);
        last = `${model}: ${e.name === "TimeoutError" ? "timeout" : "network error"}`;
        continue;
      }
      if (isRedirect(res)) {
        // Keys stay with the configured host; a moved endpoint is a config problem, not a retry.
        cool.set(model, now() + 3600_000);
        last = `${model}: redirect refused (HTTP ${res.status || "3xx"}); fix baseUrl`;
        continue;
      }
      if (res.ok) {
        const j = await res.json().catch(() => null);
        if (anthropic ? !Array.isArray(j?.content) : !Array.isArray(j?.choices) || !j.choices.length) {
          // A 200 that is not a chat reply (a captive portal or proxy's HTML page) must not read as an
          // empty answer: cool the model and try the next one / next provider.
          cool.set(model, now() + 60_000);
          last = `${model}: unreadable reply`;
          continue;
        }
        return { model, response: new Response(JSON.stringify(anthropic ? fromAnthropic(j) : j), { headers: { "content-type": "application/json" } }) };
      }
      const text = await res.text().catch(() => "");
      last = `${model}: HTTP ${res.status}`;
      if (res.status === 429) cool.set(model, now() + (NO_QUOTA.test(text) ? DAY : retryAfter(res)));
      else if (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 404) cool.set(model, now() + 3600_000);
      else if (res.status >= 500) cool.set(model, now() + 60_000);
    }
    throw new GoogleUnavailable(`${entry.name} failed: ${last}`);
  }

  async function chat(messages, { tier = "fast", signal, maxTokens = 1200, temperature = 0.2 } = {}) {
    const { response } = await complete({ messages, temperature, max_tokens: maxTokens }, { tier, signal });
    const c = (await response.json().catch(() => null))?.choices?.[0]?.message?.content;
    const out = stripThought(typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text || "").join("") : "");
    if (!out) throw new GoogleUnavailable(`${entry.name} returned an empty answer`);
    return out;
  }

  return { name: entry.name, complete, chat, cooling: () => [...cool].filter(([, t]) => t > now()).map(([m]) => m) };
}
