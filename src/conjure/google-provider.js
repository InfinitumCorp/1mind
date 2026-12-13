// Conjure provider backed by the Google AI router (Gemini free tier), plus a failover wrapper.
// Speaks Anthropic-shaped messages to the engine and OpenAI-compatible chat to Google.
import Anthropic from "@anthropic-ai/sdk";
import { GoogleUnavailable, stripThought } from "../lib/google-ai.js";

let ids = 0;

export function toOpenAI({ system, messages, tools, jsonSchema }) {
  const out = [];
  let sys = system || "";
  if (jsonSchema) sys += `\n\nReply with ONLY a JSON object matching this JSON Schema, no prose, no code fence:\n${JSON.stringify(jsonSchema)}`;
  if (sys) out.push({ role: "system", content: sys });
  for (const m of messages) {
    if (typeof m.content === "string") {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    if (m.role === "assistant") {
      const text = m.content.filter((b) => b.type === "text").map((b) => b.text).join("");
      const calls = m.content.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
      out.push({ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
    } else {
      for (const b of m.content) {
        if (b.type === "tool_result") out.push({ role: "tool", tool_call_id: b.tool_use_id, content: typeof b.content === "string" ? b.content : JSON.stringify(b.content) });
        else if (b.type === "text") out.push({ role: "user", content: b.text });
      }
    }
  }
  const t = tools?.length ? tools.map((x) => ({ type: "function", function: { name: x.name, description: x.description, parameters: x.input_schema } })) : undefined;
  return { messages: out, tools: t };
}

export function fromOpenAI(j) {
  const ch = j?.choices?.[0];
  const msg = ch?.message || {};
  const content = [];
  const text = typeof msg.content === "string" ? stripThought(msg.content) : "";
  if (text) content.push({ type: "text", text });
  for (const c of msg.tool_calls || []) {
    let input = {};
    try {
      input = JSON.parse(c.function?.arguments || "{}");
    } catch {}
    content.push({ type: "tool_use", id: c.id || `call_google_${++ids}`, name: c.function?.name, input });
  }
  const used = content.some((b) => b.type === "tool_use");
  const stop_reason = used ? "tool_use" : ch?.finish_reason === "length" ? "max_tokens" : "end_turn";
  const u = j?.usage || {};
  return { role: "assistant", content, stop_reason, usage: { input_tokens: u.prompt_tokens || 0, output_tokens: u.completion_tokens || 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
}

export class GoogleProvider {
  constructor({ ai, tier = "smart", name = "google" }) {
    this.name = name;
    this.model = "gemini-auto";
    this.ai = ai;
    this.tier = tier;
  }

  async turn({ system, messages, tools, jsonSchema, onText, phase, signal }) {
    const { messages: msgs, tools: oaTools } = toOpenAI({ system, messages, tools, jsonSchema });
    const body = { messages: msgs, max_tokens: 32768, stream: false, ...(oaTools ? { tools: oaTools } : {}), ...(jsonSchema ? { response_format: { type: "json_object" } } : {}) };
    const { model, response } = await this.ai.complete(body, { tier: this.tier, signal });
    this.model = model;
    const j = await response.json().catch(() => null);
    if (!j?.choices?.length) throw new GoogleUnavailable("Google AI returned no choices");
    const msg = fromOpenAI(j);
    const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    if (text) onText?.(text, phase);
    return msg;
  }
}

/**
 * True when another provider is worth trying: a router gave up, or the Claude API is out of
 * quota, overloaded, down or unreachable. A bad request or a cancelled run is not.
 */
export function canFailOver(e) {
  if (e instanceof GoogleUnavailable) return true;
  if (e instanceof Anthropic.APIUserAbortError) return false;
  if (e instanceof Anthropic.APIConnectionError) return true;
  return e instanceof Anthropic.APIError && [401, 402, 403, 429, 500, 502, 503, 504, 529].includes(e.status);
}

/** Tries each provider in order; one that is unavailable falls through to the next. */
export class FailoverProvider {
  constructor(providers) {
    if (!Array.isArray(providers) || providers.length === 0) throw new TypeError("FailoverProvider needs at least one provider");
    this.providers = [...providers];
    this.name = providers[0].name;
    this.model = providers[0].model;
  }

  async turn(args) {
    let lastErr;
    for (const p of this.providers) {
      // A run already cancelled must not open a request (and spend tokens) on any provider.
      if (args?.signal?.aborted) throw lastErr ?? new Anthropic.APIUserAbortError();
      // Track whether this provider already streamed text: if it then fails mid-reply, the next
      // provider would re-emit the whole answer and the user would see it twice, so stop here.
      let emitted = false;
      const onText = args?.onText
        ? (t, ph) => {
            if (t) emitted = true;
            return args.onText(t, ph);
          }
        : undefined;
      try {
        const r = await p.turn(onText ? { ...args, onText } : args);
        this.name = p.name;
        this.model = p.model;
        return r;
      } catch (e) {
        if (!canFailOver(e) || args?.signal?.aborted || emitted) throw e;
        lastErr = e;
      }
    }
    throw lastErr;
  }
}
