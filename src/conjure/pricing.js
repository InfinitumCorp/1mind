// Per-million-token list prices (USD) for cost estimates. First-party Claude API
// rates; check current pricing before relying on these for billing.
// Cache writes (5-minute TTL) are billed at 1.25x the input rate.
const PRICES = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.2 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
  "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25 },
};

export function emptyUsage() {
  return { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
}

/** Token counts are non-negative finite numbers; anything else (NaN, negative, Infinity, junk) counts as 0. */
function tokens(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function addUsage(total, u) {
  if (!u || typeof u !== "object") return total;
  for (const k of Object.keys(total)) total[k] = tokens(total[k]) + tokens(u[k]);
  return total;
}

/** Price row for a model id; dated snapshot ids (e.g. "claude-opus-5-5-20261101") use the base model's price. */
function priceFor(model) {
  if (typeof model !== "string") return null;
  if (Object.hasOwn(PRICES, model)) return PRICES[model];
  const base = model.replace(/-\d{8}$/, "");
  return Object.hasOwn(PRICES, base) ? PRICES[base] : null;
}

/** Returns an estimated cost in USD, or null when the model has no known price. */
export function estimateCost(model, usage) {
  const p = priceFor(model);
  if (!p) return null;
  const u = usage && typeof usage === "object" ? usage : {};
  const usd =
    (tokens(u.input_tokens) * p.input +
      tokens(u.output_tokens) * p.output +
      tokens(u.cache_read_input_tokens) * p.cacheRead +
      tokens(u.cache_creation_input_tokens) * p.input * 1.25) /
    1e6;
  return Math.round(usd * 10000) / 10000;
}
