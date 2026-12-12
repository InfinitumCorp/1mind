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

export function addUsage(total, u) {
  if (!u) return total;
  for (const k of Object.keys(total)) total[k] += Number(u[k]) || 0;
  return total;
}

// A response can name a dated snapshot ("claude-sonnet-5-5-20261001") of a listed alias.
const priceOf = (model) => (typeof model === "string" ? PRICES[model] ?? PRICES[model.replace(/-\d{8}$/, "")] : undefined);

function rawCost(model, usage) {
  const p = priceOf(model);
  if (!p) return null;
  return (
    ((Number(usage.input_tokens) || 0) * p.input +
      (Number(usage.output_tokens) || 0) * p.output +
      (Number(usage.cache_read_input_tokens) || 0) * p.cacheRead +
      (Number(usage.cache_creation_input_tokens) || 0) * p.input * 1.25) /
    1e6
  );
}

const round = (usd) => Math.round(usd * 10000) / 10000;

/** Returns an estimated cost in USD, or null when the model has no known price. */
export function estimateCost(model, usage) {
  const usd = rawCost(model, usage);
  return usd === null ? null : round(usd);
}

/**
 * Usage and cost for a run whose turns may come from different models (provider failover,
 * server-side refusal fallback). Each turn is priced at the model that answered it.
 */
export class CostTally {
  constructor() {
    this.usage = emptyUsage();
    this.usd = 0;
    this.priced = false;
  }

  add(model, u) {
    if (!u) return this;
    addUsage(this.usage, u);
    const usd = rawCost(model, u);
    if (usd !== null) {
      this.usd += usd;
      this.priced = true;
    }
    return this;
  }

  /** USD for the turns with a known price; null when no turn had one (mock, free tier, custom LLM). */
  get costUsd() {
    return this.priced ? round(this.usd) : null;
  }
}
