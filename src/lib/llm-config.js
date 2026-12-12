// Parse and validate AI_PROVIDERS_JSON / AI_PROVIDERS_FILE: extra LLM providers added by config alone.
// Keys are read from the env var named in apiKeyEnv; a literal key anywhere in an entry rejects it.
import { readFileSync } from "node:fs";

export const KINDS = ["openai", "anthropic", "gemini"];
export const DEFAULT_PRIORITY = 50; // Google is 10 and Claude 100 by default
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_FIELDS = /^(api[-_]?key|key|token|secret|password|bearer|authorization)$/i;
const SECRET_HEADERS = /^(authorization|x-api-key|api-key|x-goog-api-key|proxy-authorization)$/i;
const LOOKS_LIKE_KEY = /\b(sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|gsk_[A-Za-z0-9]{10,}|xai-[A-Za-z0-9]{10,}|Bearer\s+\S{8,})/;

/** localhost, *.localhost, 127.0.0.0/8 and ::1. */
export function isLoopback(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}

/** Returns { entry } or { error } for one raw entry. Never echoes a secret in the error. */
export function validateEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "entry is not an object" };
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!/^[a-z0-9][a-z0-9._-]{0,39}$/i.test(name)) return { error: "name is missing or invalid" };
  const tag = `provider "${name}"`;
  for (const k of Object.keys(raw)) if (SECRET_FIELDS.test(k)) return { error: `${tag}: embeds a key field "${k}"; use apiKeyEnv` };
  for (const k of Object.keys(raw.headers || {})) if (SECRET_HEADERS.test(k)) return { error: `${tag}: header "${k}" would embed a key; use apiKeyEnv` };
  if (LOOKS_LIKE_KEY.test(JSON.stringify(raw))) return { error: `${tag}: contains what looks like a literal key; use apiKeyEnv` };
  if (!KINDS.includes(raw.kind)) return { error: `${tag}: kind must be one of ${KINDS.join(", ")}` };
  if (raw.apiKeyEnv != null && !(typeof raw.apiKeyEnv === "string" && ENV_NAME.test(raw.apiKeyEnv))) return { error: `${tag}: apiKeyEnv must be an environment variable name` };
  if (raw.kind !== "gemini" && !raw.baseUrl) return { error: `${tag}: baseUrl is required` };
  if (raw.kind === "gemini" && !raw.apiKeyEnv) return { error: `${tag}: apiKeyEnv is required` };
  let baseUrl = "";
  if (raw.baseUrl) {
    try {
      const u = new URL(raw.baseUrl);
      if (!/^https?:$/.test(u.protocol) || u.username || u.password) throw new Error("bad");
      baseUrl = u.href.replace(/\/+$/, "");
    } catch {
      return { error: `${tag}: baseUrl is not a valid http(s) URL` };
    }
    // A key sent over plain http is readable by anyone on the path; only loopback may skip TLS.
    if (raw.apiKeyEnv && baseUrl.startsWith("http:") && !isLoopback(new URL(baseUrl).hostname)) return { error: `${tag}: baseUrl must use https when apiKeyEnv is set (plain http is only allowed for localhost)` };
  }
  const tier = (v) => (v === "auto" ? "auto" : Array.isArray(v) ? v.filter((x) => typeof x === "string" && x) : null);
  const smart = tier(raw.smart);
  const fast = tier(raw.fast);
  if (raw.kind !== "gemini" && !(smart?.length || fast?.length || smart === "auto" || fast === "auto")) return { error: `${tag}: smart/fast need a model list or "auto"` };
  const headers = {};
  for (const [k, v] of Object.entries(raw.headers || {})) if (typeof v === "string") headers[k] = v;
  const priority = Number.isFinite(Number(raw.priority)) && raw.priority !== null && raw.priority !== "" ? Number(raw.priority) : DEFAULT_PRIORITY;
  return { entry: { name, kind: raw.kind, baseUrl, apiKeyEnv: raw.apiKeyEnv || "", smart: smart ?? fast, fast: fast ?? smart, priority, headers, enabled: raw.enabled !== false } };
}

/** { entries, warnings } from the env. A bad entry yields one warning and is skipped. */
export function loadProviderEntries(env = process.env, read = (f) => readFileSync(f, "utf8")) {
  const warnings = [];
  const raws = [];
  const take = (text, src) => {
    try {
      const a = JSON.parse(text);
      if (!Array.isArray(a)) throw new Error("not a JSON array");
      raws.push(...a);
    } catch (e) {
      warnings.push(`${src} ignored: ${e.message}`);
    }
  };
  if (env.AI_PROVIDERS_JSON?.trim()) take(env.AI_PROVIDERS_JSON, "AI_PROVIDERS_JSON");
  if (env.AI_PROVIDERS_FILE?.trim()) {
    let text;
    try {
      text = read(env.AI_PROVIDERS_FILE.trim());
    } catch {
      warnings.push("AI_PROVIDERS_FILE could not be read");
    }
    if (text !== undefined) take(text, "AI_PROVIDERS_FILE");
  }
  const entries = [];
  const seen = new Set();
  for (const raw of raws) {
    const { entry, error } = validateEntry(raw);
    if (error) warnings.push(error);
    else if (!entry.enabled) continue;
    else if (seen.has(entry.name.toLowerCase())) warnings.push(`provider "${entry.name}": duplicate name skipped`);
    else (seen.add(entry.name.toLowerCase()), entries.push(entry));
  }
  return { entries, warnings };
}
