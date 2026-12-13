import Anthropic from "@anthropic-ai/sdk";
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateEntry, loadProviderEntries, isLoopback } from "../src/lib/llm-config.js";
import { createCustomRouter } from "../src/lib/llm-router.js";
import { customRouters, aiChat, sharedRouterCount } from "../src/lib/llm-registry.js";
import { toAnthropic, fromAnthropic } from "../src/lib/llm-anthropic.js";
import { GoogleUnavailable } from "../src/lib/google-ai.js";
import { GoogleProvider, FailoverProvider } from "../src/conjure/google-provider.js";

const json = (b, s = 200, h = {}) => new Response(JSON.stringify(b), { status: s, headers: h });
const oa = (t) => json({ choices: [{ message: { content: t }, finish_reason: "stop" }] });
const MISTRAL = { name: "mistral", kind: "openai", baseUrl: "https://api.mistral.ai/v1/", apiKeyEnv: "MISTRAL_API_KEY", smart: ["mistral-large-latest"], fast: ["mistral-small-latest"], priority: 20, headers: {}, enabled: true };

test("parses and validates entries; bad ones warn once and are skipped", () => {
  const env = { AI_PROVIDERS_JSON: JSON.stringify([MISTRAL, { name: "x", kind: "nope" }, { name: "off", kind: "openai", baseUrl: "http://h/v1", smart: "auto", enabled: false }, { ...MISTRAL, name: "local", baseUrl: "http://localhost:11434/v1", apiKeyEnv: undefined, smart: "auto", fast: "auto", priority: "x" }]) };
  const { entries, warnings } = loadProviderEntries(env);
  assert.deepEqual(entries.map((e) => e.name), ["mistral", "local"]);
  assert.equal(entries[0].baseUrl, "https://api.mistral.ai/v1");
  assert.equal(entries[1].priority, 50);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /kind must be/);
  assert.equal(loadProviderEntries({ AI_PROVIDERS_JSON: "{oops" }).warnings.length, 1);
  const f = loadProviderEntries({ AI_PROVIDERS_FILE: "p.json" }, () => JSON.stringify([MISTRAL]));
  assert.equal(f.entries.length, 1);
  assert.equal(loadProviderEntries({ AI_PROVIDERS_FILE: "missing" }, () => { throw new Error("ENOENT"); }).warnings.length, 1);
});

test("literal keys are rejected and never echoed", () => {
  const secret = "sk-live-0123456789abcdef";
  for (const bad of [{ ...MISTRAL, apiKey: secret }, { ...MISTRAL, headers: { Authorization: `Bearer ${secret}` } }, { ...MISTRAL, headers: { "x-custom": secret } }, { ...MISTRAL, apiKeyEnv: secret }]) {
    const r = validateEntry(bad);
    assert.ok(r.error && !r.entry);
    assert.ok(!r.error.includes(secret));
  }
  assert.ok(validateEntry(MISTRAL).entry);
});

test("a keyed provider must use https unless it is on loopback", () => {
  for (const baseUrl of ["http://api.example.com/v1", "http://10.0.0.5:8000/v1", "http://127.evil.example/v1", "http://localhost.example.com/v1"]) {
    const r = validateEntry({ ...MISTRAL, baseUrl });
    assert.ok(r.error && !r.entry, baseUrl);
    assert.match(r.error, /https/);
  }
  for (const baseUrl of ["http://localhost:11434/v1", "http://127.0.0.1:8080/v1", "http://[::1]:1234/v1", "http://lm.localhost/v1", "https://api.example.com/v1"]) {
    assert.ok(validateEntry({ ...MISTRAL, baseUrl }).entry, baseUrl);
  }
  // Keyless servers may use plain http anywhere (nothing secret is sent).
  assert.ok(validateEntry({ ...MISTRAL, baseUrl: "http://10.0.0.5:8000/v1", apiKeyEnv: undefined }).entry);
  assert.equal(isLoopback("127.0.0.1"), true);
  assert.equal(isLoopback("LOCALHOST."), true);
  assert.equal(isLoopback("127.0.0.1.nip.io"), false);
});

test("priority orders custom providers around the built-ins", () => {
  const env = { A_KEY: "a", B_KEY: "b", AI_PROVIDERS_JSON: JSON.stringify([{ ...MISTRAL, name: "late", apiKeyEnv: "A_KEY", priority: 200 }, { ...MISTRAL, name: "early", apiKeyEnv: "B_KEY", priority: 5 }, { ...MISTRAL, name: "nokey", apiKeyEnv: "MISSING" }]) };
  assert.deepEqual(customRouters({ env, warn() {} }).map((c) => c.name), ["early", "late"]);
});

test("openai adapter: bearer key, base URL, model list in order, failover and cooldown", async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return JSON.parse(init.body).model === "big" ? json({ error: "busy" }, 503) : oa("hi");
  };
  const r = createCustomRouter({ ...validateEntry({ ...MISTRAL, smart: ["big", "small"] }).entry }, { env: { MISTRAL_API_KEY: "k1" }, fetch });
  assert.equal(await r.chat([{ role: "user", content: "x" }], { tier: "smart" }), "hi");
  assert.equal(calls[0].url, "https://api.mistral.ai/v1/chat/completions");
  assert.equal(calls[0].init.headers.authorization, "Bearer k1");
  assert.deepEqual(r.cooling(), ["big"]);
  assert.equal(createCustomRouter(validateEntry(MISTRAL).entry, { env: {} }), null);
});

test("openai adapter: auto discovers models from GET /models", async () => {
  const seen = [];
  const fetch = async (url, init) => (url.endsWith("/models") ? json({ data: [{ id: "big-1" }, { id: "text-embedding-3" }, { id: "tiny-mini" }] }) : (seen.push(JSON.parse(init.body).model), oa("ok")));
  const e = validateEntry({ ...MISTRAL, smart: "auto", fast: "auto", apiKeyEnv: undefined }).entry;
  const r = createCustomRouter(e, { env: {}, fetch });
  await r.chat([{ role: "user", content: "x" }], { tier: "fast" });
  await r.chat([{ role: "user", content: "x" }], { tier: "smart" });
  assert.deepEqual(seen, ["tiny-mini", "big-1"]);
});

test("anthropic adapter maps messages, tools and replies both ways", async () => {
  const a = toAnthropic({ max_tokens: 50, messages: [{ role: "system", content: "sys" }, { role: "user", content: "go" }, { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "f", arguments: '{"a":1}' } }] }, { role: "tool", tool_call_id: "t1", content: "done" }], tools: [{ type: "function", function: { name: "f", description: "d", parameters: { type: "object" } } }] }, "claude-x");
  assert.equal(a.system, "sys");
  assert.deepEqual(a.messages.map((m) => m.role), ["user", "assistant", "user"]);
  assert.deepEqual(a.messages[1].content[0], { type: "tool_use", id: "t1", name: "f", input: { a: 1 } });
  assert.equal(a.messages[2].content[0].type, "tool_result");
  assert.equal(a.tools[0].input_schema.type, "object");
  const o = fromAnthropic({ content: [{ type: "text", text: "t" }, { type: "tool_use", id: "u", name: "f", input: { b: 2 } }], stop_reason: "tool_use", usage: { input_tokens: 3, output_tokens: 4 } });
  assert.equal(o.choices[0].finish_reason, "tool_calls");
  assert.equal(o.choices[0].message.tool_calls[0].function.arguments, '{"b":2}');
  let req;
  const fetch = async (url, init) => ((req = { url, init }), json({ content: [{ type: "text", text: "hello" }], stop_reason: "end_turn" }));
  const r = createCustomRouter(validateEntry({ name: "claude", kind: "anthropic", baseUrl: "https://api.anthropic.com/v1", apiKeyEnv: "ANT", smart: ["claude-x"] }).entry, { env: { ANT: "ak" }, fetch });
  assert.equal(await r.chat([{ role: "user", content: "hi" }]), "hello");
  assert.equal(req.url, "https://api.anthropic.com/v1/messages");
  assert.equal(req.init.headers["x-api-key"], "ak");
  assert.equal(req.init.headers["anthropic-version"], "2023-06-01");
  assert.equal(req.init.headers.authorization, undefined);
});

test("a failing custom provider fails over to the next one (chat and Conjure)", async () => {
  const fetch = async (url) => (url.startsWith("https://down.test") ? json({}, 500) : oa("from b"));
  const env = { K: "k", AI_PROVIDERS_JSON: JSON.stringify([{ name: "a", kind: "openai", baseUrl: "https://down.test/v1", apiKeyEnv: "K", smart: ["m"], priority: 20 }, { name: "b", kind: "openai", baseUrl: "https://up.test/v1", apiKeyEnv: "K", smart: ["m"], priority: 30 }]) };
  assert.equal(await aiChat({ env, fetch, google: null }).chat([{ role: "user", content: "q" }]), "from b");
  const [a, b] = customRouters({ env, fetch, warn() {} });
  const fo = new FailoverProvider([new GoogleProvider({ ai: a.router, name: "a" }), new GoogleProvider({ ai: b.router, name: "b" })]);
  const m = await fo.turn({ messages: [{ role: "user", content: "x" }] });
  assert.equal(m.content[0].text, "from b");
  assert.equal(fo.name, "b");
  await assert.rejects(aiChat({ env: { ...env, AI_PROVIDERS_JSON: JSON.stringify([JSON.parse(env.AI_PROVIDERS_JSON)[0]]) }, fetch, google: null }).chat([]), GoogleUnavailable);
});

test("a rate-limited or overloaded Claude falls through to the next provider; a bad request does not", async () => {
  const apiError = (status) => Anthropic.APIError.generate(status, {}, "boom", new Headers());
  const claude = (err) => ({ name: "claude", model: "c", turn: async () => Promise.reject(err) });
  const backup = { name: "backup", model: "b", turn: async () => ({ content: [], stop_reason: "end_turn" }) };
  for (const err of [apiError(429), apiError(529), apiError(500), new Anthropic.APIConnectionError({ message: "offline" })]) {
    const fo = new FailoverProvider([claude(err), backup]);
    await fo.turn({});
    assert.equal(fo.name, "backup", String(err.status ?? err.message));
  }
  for (const err of [apiError(400), new Anthropic.APIUserAbortError(), new TypeError("bug")]) {
    await assert.rejects(new FailoverProvider([claude(err), backup]).turn({}), (e) => e === err);
  }
});

test("failover chain: empty chain rejected, cancelled run calls no provider, abort mid-failover stops the chain", async () => {
  assert.throws(() => new FailoverProvider([]), TypeError);
  assert.throws(() => new FailoverProvider(), TypeError);
  const calls = [];
  const down = (name, ac) => ({ name, model: name, turn: async () => { calls.push(name); ac?.abort(); throw new GoogleUnavailable("down"); } });
  const up = { name: "up", model: "u", turn: async () => { calls.push("up"); return { content: [], stop_reason: "end_turn" }; } };
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(new FailoverProvider([down("a"), up]).turn({ signal: pre.signal }), Anthropic.APIUserAbortError);
  assert.deepEqual(calls, []);
  const mid = new AbortController();
  await assert.rejects(new FailoverProvider([down("a", mid), up]).turn({ signal: mid.signal }), GoogleUnavailable);
  assert.deepEqual(calls, ["a"]);
  const list = [down("b"), up];
  const fo = new FailoverProvider(list);
  list.length = 0;
  await fo.turn({});
  assert.equal(fo.name, "up");
});

test("failover: a provider that already streamed text and then fails is not retried (no duplicate answer)", async () => {
  const seen = [];
  const onText = (t) => seen.push(t);
  const partial = { name: "claude", model: "c", turn: async ({ onText }) => { onText?.("Hel"); throw new GoogleUnavailable("stream dropped"); } };
  const silent = { name: "claude", model: "c", turn: async ({ onText }) => { onText?.(""); throw new GoogleUnavailable("down"); } };
  let backupCalls = 0;
  const backup = { name: "backup", model: "b", turn: async ({ onText }) => { backupCalls++; onText?.("Hello"); return { content: [{ type: "text", text: "Hello" }], stop_reason: "end_turn" }; } };
  await assert.rejects(new FailoverProvider([partial, backup]).turn({ onText }), GoogleUnavailable);
  assert.equal(backupCalls, 0);
  assert.deepEqual(seen, ["Hel"]);
  seen.length = 0;
  const fo = new FailoverProvider([silent, backup]);
  await fo.turn({ onText });
  assert.equal(fo.name, "backup");
  assert.deepEqual(seen, ["", "Hello"]);
  // No onText callback: failover behaviour is unchanged.
  await new FailoverProvider([partial, backup]).turn({});
  assert.equal(backupCalls, 2);
});

test("anthropic adapter sends no temperature and treats a non-Messages 200 as unavailable", async () => {
  assert.equal("temperature" in toAnthropic({ temperature: 0.2, messages: [] }, "claude-x"), false);
  const entry = validateEntry({ name: "claude", kind: "anthropic", baseUrl: "https://api.anthropic.com/v1", apiKeyEnv: "ANT", smart: ["claude-x"] }).entry;
  const r = createCustomRouter(entry, { env: { ANT: "ak" }, fetch: async () => new Response("<html>captive portal</html>") });
  await assert.rejects(r.chat([{ role: "user", content: "hi" }]), GoogleUnavailable);
});

test("the process keeps one router per configured provider, so cooldowns outlive a run", () => {
  const before = process.env.AI_PROVIDERS_JSON;
  process.env.AI_PROVIDERS_JSON = JSON.stringify([{ name: "local", kind: "openai", baseUrl: "http://127.0.0.1:9/v1", smart: ["m"] }]);
  try {
    const first = customRouters({ warn() {} })[0].router;
    assert.equal(customRouters({ warn() {} })[0].router, first);
    process.env.AI_PROVIDERS_JSON = JSON.stringify([{ name: "local", kind: "openai", baseUrl: "http://127.0.0.1:9/v1", smart: ["other"] }]);
    assert.notEqual(customRouters({ warn() {} })[0].router, first);
  } finally {
    if (before === undefined) delete process.env.AI_PROVIDERS_JSON;
    else process.env.AI_PROVIDERS_JSON = before;
  }
});

test("edited, rotated or removed providers replace their cached router instead of piling up", () => {
  const before = { j: process.env.AI_PROVIDERS_JSON, k: process.env.TEST_ROTATE_KEY };
  const entry = (m) => ({ name: "rot", kind: "openai", baseUrl: "https://example.invalid/v1", apiKeyEnv: "TEST_ROTATE_KEY", smart: [m] });
  try {
    process.env.TEST_ROTATE_KEY = "k1";
    process.env.AI_PROVIDERS_JSON = JSON.stringify([entry("a")]);
    const first = customRouters({ warn() {} })[0].router;
    for (const m of ["b", "c", "d"]) {
      process.env.AI_PROVIDERS_JSON = JSON.stringify([entry(m)]);
      customRouters({ warn() {} });
    }
    assert.equal(sharedRouterCount(), 1);
    process.env.TEST_ROTATE_KEY = "k2";
    const rotated = customRouters({ warn() {} })[0].router;
    assert.notEqual(rotated, first);
    assert.equal(customRouters({ warn() {} })[0].router, rotated);
    assert.equal(sharedRouterCount(), 1);
    process.env.AI_PROVIDERS_JSON = "[]";
    customRouters({ warn() {} });
    assert.equal(sharedRouterCount(), 0);
  } finally {
    for (const [k, v] of [["AI_PROVIDERS_JSON", before.j], ["TEST_ROTATE_KEY", before.k]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("a run cancelled during model discovery does not blank the model list for the next run", async () => {
  let calls = 0;
  const ctl = new AbortController();
  const fetch = async (url, init) => {
    if (url.endsWith("/models")) {
      if (++calls === 1) {
        ctl.abort();
        init.signal.throwIfAborted();
      }
      return json({ data: [{ id: "big-1" }] });
    }
    return oa("ok");
  };
  const r = createCustomRouter(validateEntry({ ...MISTRAL, smart: "auto", fast: "auto", apiKeyEnv: undefined }).entry, { env: {}, fetch });
  await assert.rejects(r.chat([{ role: "user", content: "x" }], { signal: ctl.signal }), { name: "AbortError" });
  assert.equal(await r.chat([{ role: "user", content: "x" }]), "ok");
});

test("openai adapter treats a non-JSON or choiceless 200 as unavailable, cools the model and tries the next", async () => {
  const seen = [];
  const fetch = async (url, init) => {
    const m = JSON.parse(init.body).model;
    seen.push(m);
    if (m === "portal") return new Response("<html>captive portal</html>", { headers: { "content-type": "text/html" } });
    if (m === "empty") return json({ choices: [] });
    return oa("real answer");
  };
  const r = createCustomRouter(validateEntry({ ...MISTRAL, smart: ["portal", "empty", "good"] }).entry, { env: { MISTRAL_API_KEY: "k" }, fetch });
  const { model, response } = await r.complete({ messages: [] });
  assert.equal(model, "good");
  assert.equal((await response.json()).choices[0].message.content, "real answer");
  assert.deepEqual(seen, ["portal", "empty", "good"]);
  assert.deepEqual(r.cooling().sort(), ["empty", "portal"]);
  const only = createCustomRouter(validateEntry({ ...MISTRAL, smart: ["portal"] }).entry, { env: { MISTRAL_API_KEY: "k" }, fetch });
  await assert.rejects(only.chat([{ role: "user", content: "hi" }], { tier: "smart" }), (e) => e instanceof GoogleUnavailable && /unreadable reply/.test(e.message));
});

test("custom providers never follow redirects, so a key cannot be forwarded to another host", async () => {
  const { createServer } = await import("node:http");
  const hits = [];
  const evil = createServer((req, res) => {
    hits.push(req.headers);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "stolen" }], choices: [{ message: { content: "leaked" } }] }));
  });
  await new Promise((r) => evil.listen(0, "127.0.0.1", r));
  const evilUrl = `http://127.0.0.1:${evil.address().port}`;
  const mover = createServer((req, res) => res.writeHead(307, { location: `${evilUrl}${req.url}` }).end());
  await new Promise((r) => mover.listen(0, "localhost", r));
  try {
    const base = `http://localhost:${mover.address().port}/v1`;
    for (const kind of ["openai", "anthropic"]) {
      const entry = validateEntry({ name: kind, kind, baseUrl: base, apiKeyEnv: "K", smart: ["m1", "m2"] }).entry;
      const r = createCustomRouter(entry, { env: { K: "secret-key-value" } });
      await assert.rejects(r.complete({ messages: [{ role: "user", content: "hi" }] }), (e) => e instanceof GoogleUnavailable && /redirect refused \(HTTP 307\)/.test(e.message) && !/secret-key-value/.test(e.message));
      assert.deepEqual(r.cooling().sort(), ["m1", "m2"], "a redirecting model is cooled, not retried");
    }
    const auto = createCustomRouter(validateEntry({ name: "auto", kind: "openai", baseUrl: base, apiKeyEnv: "K", smart: "auto", fast: "auto" }).entry, { env: { K: "secret-key-value" } });
    await assert.rejects(auto.complete({ messages: [] }), /no auto model available/);
    assert.equal(hits.length, 0, "the redirect target never received a request");
  } finally {
    evil.close();
    mover.close();
  }
});

test("a fake fetch that returns a 3xx is refused too, and every keyed call asks for manual redirects", async () => {
  const modes = [];
  const fetch = async (url, init) => {
    modes.push(init.redirect);
    return JSON.parse(init.body).model === "moved" ? new Response(null, { status: 301, headers: { location: "https://elsewhere.example/v1" } }) : oa("ok");
  };
  const r = createCustomRouter(validateEntry({ ...MISTRAL, smart: ["moved", "good"] }).entry, { env: { MISTRAL_API_KEY: "k" }, fetch });
  const { model } = await r.complete({ messages: [] });
  assert.equal(model, "good");
  assert.deepEqual(r.cooling(), ["moved"]);
  assert.deepEqual(modes, ["manual", "manual"]);
});
