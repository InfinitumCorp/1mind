import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { ClaudeProvider, MockProvider, DEFAULT_MODEL } from "./conjure/providers.js";
import { GoogleProvider, FailoverProvider } from "./conjure/google-provider.js";
import { googleAI } from "./lib/google-ai.js";
import { customRouters, GOOGLE_PRIORITY, CLAUDE_PRIORITY } from "./lib/llm-registry.js";
import { readSecret, writeSecret } from "./lib/inf512.js";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envFile = path.join(ROOT, ".env");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

export const PORT = Number(process.env.PORT || 4400);
export const PREVIEW_PORT = Number(process.env.PREVIEW_PORT || 4401);
export const DATA = process.env.ONEMIND_DATA ? path.resolve(process.env.ONEMIND_DATA) : path.join(ROOT, "data");
export const WORKSPACE = path.join(ROOT, "workspace");
export const REPOS_DIR = path.join(WORKSPACE, "repos");
export const CONJURED_DIR = path.join(WORKSPACE, "conjured");
for (const d of [DATA, REPOS_DIR, CONJURED_DIR]) fs.mkdirSync(d, { recursive: true });

/** Console access token: env wins, else a persisted random one (inf512-sealed at rest when a master key is set). */
export function accessToken(f = path.join(ROOT, ".1mind-token")) {
  if (process.env.ONEMIND_TOKEN) return process.env.ONEMIND_TOKEN;
  if (fs.existsSync(f)) {
    // An empty file (interrupted write, full disk) is replaced: signing cookies with "" would let anyone forge them.
    const v = readSecret("secret", "onemind-access", fs.readFileSync(f, "utf8"), { who: ".1mind-token" });
    if (v && v.trim()) return v.trim();
  }
  const t = crypto.randomBytes(24).toString("base64url");
  fs.writeFileSync(f, writeSecret("secret", "onemind-access", t) + "\n", { mode: 0o600 });
  return t;
}

export function hasClaude() {
  return Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE);
}

/** Live model available: Claude, the Google free tier, or any LLM added by AI_PROVIDERS_JSON. */
export function hasLiveModel() {
  return hasClaude() || Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) || customRouters().length > 0;
}

/** Reads an integer setting from the environment; undefined when unset. */
export function intEnv(name, min) {
  const v = process.env[name];
  if (v === undefined || v.trim() === "") return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new Error(`${name} must be an integer >= ${min}, got "${v}"`);
  return n;
}

export function makeProvider({ mock } = {}) {
  if (mock) return new MockProvider({});
  const ai = googleAI(); // Google free tier first when GEMINI_API_KEY is set
  const items = [];
  if (ai) items.push({ priority: GOOGLE_PRIORITY, p: new GoogleProvider({ ai }) });
  if (hasClaude()) {
    items.push({ priority: CLAUDE_PRIORITY, p: new ClaudeProvider({
      model: process.env.CONJURE_MODEL || DEFAULT_MODEL,
      fallbacks: process.env.CONJURE_FALLBACKS !== "0",
      timeoutMs: intEnv("CONJURE_TIMEOUT_MS", 1),
      maxRetries: intEnv("CONJURE_MAX_RETRIES", 0) ?? 3,
    }) });
  }
  // Any LLM added by config (AI_PROVIDERS_JSON / AI_PROVIDERS_FILE); stable sort keeps built-ins first on ties.
  for (const c of customRouters()) items.push({ priority: c.priority, p: new GoogleProvider({ ai: c.router, name: c.name }) });
  const chain = items.sort((x, y) => x.priority - y.priority).map((i) => i.p);
  if (!chain.length) return new MockProvider({});
  return chain.length === 1 ? chain[0] : new FailoverProvider(chain);
}
