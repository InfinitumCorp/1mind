// Google AI (Gemini API free tier, AI Studio key) as the FIRST model provider.
// Key: GEMINI_API_KEY (or GOOGLE_API_KEY), from an AI Studio project on theinfinitumcorp@gmail.com.
// Never log or print the key. Models are chosen "auto/best" from the live model list, never hard-coded.
// On quota/geo/5xx the model is cooled down and the next ranked Google model is tried; when all
// fail, GoogleUnavailable is thrown so the caller falls through to its existing providers.
const BASE = "https://generativelanguage.googleapis.com/v1beta";
const LIST_TTL = 6 * 3600_000;
const GEO_COOLDOWN = 3600_000;
const STATIC_FALLBACK = { smart: ["gemini-flash-latest", "gemini-flash-lite-latest"], fast: ["gemini-flash-lite-latest", "gemini-flash-latest"] };
const EXCLUDE = /embed|tts|image|nano-banana|lyria|omni|transcribe|robotics|computer-use|antigravity|deep-research|customtools|audio|live|aqa|imagen|veo|vision|learnlm/i;
const DAY = 86_400_000;
const NO_QUOTA = /limit:\s*0|check your plan and billing/i; // free tier has no quota for this model
const MAX_TRIES = 4;

/**
 * Cool-down in ms from a Retry-After header: delay-seconds or an HTTP-date (RFC 9110 10.2.3),
 * capped at an hour; 60s when absent, unparsable or not in the future.
 */
export function retryAfterMs(value, nowMs = Date.now()) {
  const raw = String(value ?? "").trim();
  if (!raw) return 60_000;
  const ms = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - nowMs;
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 3600_000) : 60_000;
}

export class GoogleUnavailable extends Error {
  constructor(message, { geo = false } = {}) {
    super(message);
    this.name = "GoogleUnavailable";
    this.geo = geo;
  }
}

export const googleKey = (env = process.env) => env.GEMINI_API_KEY || env.GOOGLE_API_KEY || "";

const stable = (id) => !/preview|exp|\d{2}-\d{2}/i.test(id);
const version = (id) => {
  const m = id.match(/(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) : 0;
};
const size = (id) => Number(id.match(/(\d+)b/i)?.[1] || 0);

function family(id) {
  if (/^gemma/i.test(id)) return "gemma";
  if (!/^gemini/i.test(id)) return null;
  if (/^gemini-4-[a-z]+$/i.test(id)) return "g4";
  if (/flash-lite/i.test(id)) return "lite";
  if (/flash/i.test(id)) return "flash";
  if (/pro/i.test(id)) return "pro";
  return null;
}

/** Ranked model ids per tier from a /models response body. */
export function rankModels(list) {
  const fams = { g4: [], pro: [], flash: [], lite: [], gemma: [] };
  for (const m of list || []) {
    const id = String(m.name || m.id || "").replace(/^models\//, "");
    if (!id || EXCLUDE.test(id)) continue;
    if (m.supportedGenerationMethods && !m.supportedGenerationMethods.includes("generateContent")) continue;
    const f = family(id);
    if (f) fams[f].push(id);
  }
  const sort = (a) => a.sort((x, y) => version(y) - version(x) || Number(stable(y)) - Number(stable(x)) || size(y) - size(x) || x.localeCompare(y));
  for (const f of Object.keys(fams)) sort(fams[f]);
  const uniq = (a) => [...new Set(a)];
  const [bigGemma, ...otherGemma] = fams.gemma; // newest, largest first
  // fast prefers the smaller (MoE) Gemma of the newest generation
  const gen = fams.gemma.length ? version(fams.gemma[0]) : 0;
  const newGemma = fams.gemma.filter((g) => version(g) === gen).sort((x, y) => size(x) - size(y));
  return {
    smart: uniq([...fams.g4, ...fams.flash, ...fams.pro, ...(bigGemma ? [bigGemma] : []), ...fams.lite, ...otherGemma]),
    fast: uniq([...fams.lite, ...newGemma, ...fams.gemma, ...fams.flash]),
  };
}

/** Removes a leading <thought>...</thought> / <think>...</think> block (Gemma 4 replies). */
export function stripThought(text) {
  return String(text ?? "").replace(/^\s*<(thought|think)>[\s\S]*?<\/(?:thought|think)>\s*/i, "");
}

/** Streaming version of stripThought(): however the input is chunked, the concatenated
 *  emissions always equal stripThought(whole input). */
export class ThoughtStripper {
  constructor() {
    this.buf = "";
    this.hold = false; // true: whitespace buffered right after </thought> (the regex's trailing \s*)
    this.passed = false; // true: leading thought block ruled out or handled; stream through
  }

  push(chunk) {
    if (this.passed) return chunk;
    this.buf += chunk;
    if (this.hold) {
      // Swallow the whitespace run that directly follows the closing tag; emit from the
      // first non-whitespace character on.
      const i = this.buf.search(/\S/);
      if (i < 0) return "";
      const out = this.buf.slice(i);
      this.#pass();
      return out;
    }
    const lead = this.buf.match(/^\s*/)[0];
    const rest = this.buf.slice(lead.length);
    if (!rest) return ""; // all whitespace so far: may precede a thought block
    if (/^<(?:thought|think)>/i.test(rest)) {
      const m = /^<(?:thought|think)>[\s\S]*?<\/(?:thought|think)>/i.exec(rest);
      if (!m) return ""; // block opened, closing tag not seen yet
      const tail = rest.slice(m[0].length);
      if (/\S/.test(tail)) {
        // The regex consumes whitespace right after the closing tag: emit from the first non-ws.
        const out = tail.slice(tail.search(/\S/));
        this.#pass();
        return out;
      }
      this.hold = true;
      this.buf = tail;
      return "";
    }
    const low = rest.toLowerCase();
    if (low.length <= 9 && ["<thought>", "<think"].some((t) => t.startsWith(low))) {
      return ""; // could still become an opening tag; keep buffering
    }
    // Not a thought block after all: stream everything through unchanged.
    const out = lead + rest;
    this.#pass();
    return out;
  }

  /** End of stream: what remains, exactly as stripThought() leaves it on the whole input. */
  flush() {
    let out = "";
    if (!this.passed) out = this.hold ? "" : stripThought(this.buf);
    this.passed = true;
    this.hold = false;
    this.buf = "";
    return out;
  }

  #pass() {
    this.passed = true;
    this.hold = false;
    this.buf = "";
  }
}

/**
 * The router. null when no key is set (provider absent).
 * `complete(body, { tier, signal })` returns { model, response } for non-streaming and
 * { model, response: Response } with `stream: true` in body (caller reads the SSE body).
 */
export function createGoogleAI({ env = process.env, fetch: fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 120_000 } = {}) {
  const key = googleKey(env);
  if (!key) return null;
  const cool = new Map(); // model -> until
  let hostUntil = 0;
  let cache = null; // { at, ranked }

  async function ranked(signal) {
    if (cache && now() - cache.at < LIST_TTL) return cache.ranked;
    let out;
    try {
      const limit = AbortSignal.timeout(15_000);
      const r = await fetchImpl(`${BASE}/models?pageSize=200`, { headers: { "x-goog-api-key": key }, signal: signal ? AbortSignal.any([signal, limit]) : limit });
      if (!r.ok) {
        const text = await r.text().catch(() => "");
        if (r.status === 400 && /location is not supported/i.test(text)) hostUntil = now() + GEO_COOLDOWN;
        throw new Error(`models ${r.status}`);
      }
      const j = await r.json();
      out = rankModels(j.models);
      if (!out.smart.length && !out.fast.length) throw new Error("no usable models");
    } catch (e) {
      if (signal?.aborted) throw e; // a cancelled run must not leave the fallback list cached
      let fb = null;
      try {
        const a = JSON.parse(env.GEMINI_MODELS_JSON || "null");
        if (Array.isArray(a) && a.length) fb = { smart: a.map(String), fast: a.map(String) };
      } catch {}
      out = fb || STATIC_FALLBACK;
      // Don't cache a failed list for long: retry in ~1 minute.
      cache = { at: now() - LIST_TTL + 60_000, ranked: out };
      return out;
    }
    cache = { at: now(), ranked: out };
    return out;
  }

  async function candidates(tier, signal) {
    const pin = tier === "fast" ? env.GEMINI_FAST_MODEL : env.GEMINI_SMART_MODEL;
    const r = await ranked(signal);
    const list = [...new Set([...(pin ? [pin] : []), ...r[tier === "fast" ? "fast" : "smart"]])];
    return list.filter((m) => (cool.get(m) || 0) <= now());
  }

  const retryAfter = (res) => retryAfterMs(res.headers?.get?.("retry-after"), now());

  async function complete(body, { tier = "smart", signal } = {}) {
    if (hostUntil > now()) throw new GoogleUnavailable("Gemini API is not available from this location", { geo: true });
    const list = await candidates(tier, signal);
    if (hostUntil > now()) throw new GoogleUnavailable("Gemini API is not available from this location", { geo: true });
    let last = "no Google model available (all cooling down)";
    for (const model of list.slice(0, MAX_TRIES)) {
      let res;
      try {
        res = await fetchImpl(`${BASE}/openai/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
          body: JSON.stringify({ ...body, model }),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        if (signal?.aborted) throw e;
        cool.set(model, now() + 60_000);
        last = `${model}: ${e.name === "TimeoutError" ? "timeout" : "network error"}`;
        continue;
      }
      if (res.ok) return { model, response: res };
      const text = await res.text().catch(() => "");
      last = `${model}: HTTP ${res.status}`;
      if (res.status === 400 && /location is not supported/i.test(text)) {
        hostUntil = now() + GEO_COOLDOWN;
        throw new GoogleUnavailable("Gemini API is not available from this location", { geo: true });
      }
      if (res.status === 429 || /RESOURCE_EXHAUSTED/.test(text)) cool.set(model, now() + (NO_QUOTA.test(text) ? DAY : retryAfter(res)));
      else if (res.status === 403 || res.status === 404) cool.set(model, now() + 3600_000);
      else if (res.status >= 500) cool.set(model, now() + 60_000); // 503 "high demand": move on for ~1 min
      // other 4xx (e.g. this model rejects tools): just try the next model
    }
    throw new GoogleUnavailable(`Google AI failed: ${last}`);
  }

  /** Plain text chat for short tasks: (messages, { tier, signal }) => text. */
  async function chat(messages, { tier = "fast", signal, maxTokens = 1200, temperature = 0.2 } = {}) {
    const { response } = await complete({ messages, temperature, max_tokens: maxTokens, stream: false }, { tier, signal });
    const j = await response.json().catch(() => null);
    const c = j?.choices?.[0]?.message?.content;
    const text = stripThought(typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text || "").join("") : "");
    if (!text) throw new GoogleUnavailable("Google AI returned an empty answer");
    return text;
  }

  return { complete, chat, models: ranked, cooling: () => [...cool].filter(([, t]) => t > now()).map(([m]) => m), geoBlocked: () => hostUntil > now() };
}

let shared;
/** Process-wide router from process.env (shared quota, shared cooldowns). */
export function googleAI() {
  if (shared === undefined || (shared === null && googleKey())) shared = createGoogleAI();
  return shared;
}
