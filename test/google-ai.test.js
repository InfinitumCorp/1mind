import { test } from "node:test";
import assert from "node:assert/strict";
import { createGoogleAI, rankModels, stripThought, ThoughtStripper, GoogleUnavailable, retryAfterMs } from "../src/lib/google-ai.js";
import { toOpenAI, fromOpenAI, GoogleProvider } from "../src/conjure/google-provider.js";
import { answerChat } from "../src/lib/web-search.js";

const gen = ["generateContent"];
const LIST = { models: [
  { name: "models/gemini-2.5-pro", supportedGenerationMethods: gen },
  { name: "models/gemini-3.0-pro-preview", supportedGenerationMethods: gen },
  { name: "models/gemini-2.5-flash", supportedGenerationMethods: gen },
  { name: "models/gemini-2.5-flash-lite", supportedGenerationMethods: gen },
  { name: "models/gemini-2.5-flash-preview-tts", supportedGenerationMethods: gen },
  { name: "models/gemini-embedding-001", supportedGenerationMethods: ["embedContent"] },
  { name: "models/gemma-3-4b-it", supportedGenerationMethods: gen },
  { name: "models/gemma-3-27b-it", supportedGenerationMethods: gen },
] };
const json = (b, s = 200, h = {}) => new Response(JSON.stringify(b), { status: s, headers: h });
const ok = (t) => json({ choices: [{ message: { content: t }, finish_reason: "stop" }] });

test("no key = provider absent", () => {
  assert.equal(createGoogleAI({ env: {} }), null);
  assert.ok(createGoogleAI({ env: { GOOGLE_API_KEY: "k" } }));
});

test("model list ranking per tier", () => {
  const r = rankModels(LIST.models);
  assert.deepEqual(r.smart, ["gemini-2.5-flash", "gemini-3.0-pro-preview", "gemini-2.5-pro", "gemma-3-27b-it", "gemini-2.5-flash-lite", "gemma-3-4b-it"]);
  assert.deepEqual(r.fast, ["gemini-2.5-flash-lite", "gemma-3-4b-it", "gemma-3-27b-it", "gemini-2.5-flash"]);
});

test("fails over on 429 to the next ranked model and sends the key as bearer", async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (url.includes("/models")) return json(LIST);
    const m = JSON.parse(init.body).model;
    return m === "gemini-2.5-flash-lite" ? json({ error: { status: "RESOURCE_EXHAUSTED" } }, 429, { "retry-after": "30" }) : ok(`via ${m}`);
  };
  const ai = createGoogleAI({ env: { GEMINI_API_KEY: "k" }, fetch });
  assert.equal(await ai.chat([{ role: "user", content: "hi" }]), "via gemma-3-4b-it");
  assert.deepEqual(ai.cooling(), ["gemini-2.5-flash-lite"]);
  assert.equal(calls.at(-1).init.headers.authorization, "Bearer k");
  assert.equal(calls[0].init.headers["x-goog-api-key"], "k");
  await ai.chat([{ role: "user", content: "again" }]);
  assert.equal(calls.filter((c) => c.url.includes("/models")).length, 1); // list cached
  assert.equal(JSON.parse(calls.at(-1).init.body).model, "gemma-3-4b-it"); // cooled model skipped
});

test("geo-block is a fail-over error and cools Google for an hour", async () => {
  let n = 0;
  const fetch = async (url) => (url.includes("/models") ? json(LIST) : (n++, json({ error: { message: "User location is not supported for the API use." } }, 400)));
  const ai = createGoogleAI({ env: { GEMINI_API_KEY: "k" }, fetch });
  await assert.rejects(ai.chat([{ role: "user", content: "x" }]), (e) => e instanceof GoogleUnavailable && e.geo);
  await assert.rejects(ai.chat([{ role: "user", content: "x" }]), GoogleUnavailable);
  assert.equal(n, 1);
  assert.equal(ai.geoBlocked(), true);
});

test("list failure uses the static fallback", async () => {
  const seen = [];
  const fetch = async (url, init) => (url.includes("/models") ? json({}, 500) : (seen.push(JSON.parse(init.body).model), ok("hi")));
  const ai = createGoogleAI({ env: { GEMINI_API_KEY: "k" }, fetch });
  await ai.chat([{ role: "user", content: "x" }]);
  assert.deepEqual(seen, ["gemini-flash-lite-latest"]);
});

test("pinned model goes first", async () => {
  const seen = [];
  const fetch = async (url, init) => (url.includes("/models") ? json(LIST) : (seen.push(JSON.parse(init.body).model), ok("hi")));
  const ai = createGoogleAI({ env: { GEMINI_API_KEY: "k", GEMINI_FAST_MODEL: "gemini-pinned" }, fetch });
  await ai.chat([{ role: "user", content: "x" }]);
  assert.equal(seen[0], "gemini-pinned");
});

test("Conjure adapter converts tool use both ways", async () => {
  const o = toOpenAI({ system: "s", messages: [{ role: "user", content: "go" }, { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "write_file", input: { path: "a" } }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "wrote a" }] }], tools: [{ name: "write_file", description: "d", input_schema: { type: "object" } }] });
  assert.deepEqual(o.messages.map((m) => m.role), ["system", "user", "assistant", "tool"]);
  assert.equal(o.messages[2].tool_calls[0].function.arguments, '{"path":"a"}');
  assert.equal(o.tools[0].function.name, "write_file");
  const m = fromOpenAI({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ id: "", function: { name: "finish", arguments: '{"summary":"x"}' } }] } }], usage: { prompt_tokens: 3, completion_tokens: 4 } });
  assert.equal(m.stop_reason, "tool_use");
  assert.deepEqual(m.content[0].input, { summary: "x" });
  assert.equal(m.usage.output_tokens, 4);
  const p = new GoogleProvider({ ai: { complete: async () => ({ model: "gm", response: json({ choices: [{ message: { content: "hello" }, finish_reason: "stop" }] }) }) } });
  const r = await p.turn({ system: "s", messages: [{ role: "user", content: "x" }] });
  assert.equal(r.content[0].text, "hello");
  assert.equal(p.model, "gm");
});

test("@search answers use Google first, then fall back", async () => {
  assert.equal(answerChat({}, null), undefined);
  const down = { chat: async () => { throw new GoogleUnavailable("x"); } };
  await assert.rejects(answerChat({}, down)([{ role: "user", content: "q" }]), (e) => e.status === 502);
  const up = { chat: async () => "google answer" };
  assert.equal(await answerChat({}, up)([]), "google answer");
});

const LIVE = ["gemini-4-hydrogen", "gemini-4-neon", "gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-flash-latest", "gemini-flash-lite-latest", "gemini-pro-latest", "gemini-3.1-pro-preview", "gemma-4-31b-it", "gemma-4-26b-a4b-it"];
const BAD = ["gemini-3-tts", "gemini-3-pro-image", "nano-banana-pro", "lyria-3", "gemini-omni-flash", "gemini-3-transcribe", "gemini-robotics-er-2", "gemini-3-computer-use", "gemini-antigravity-flash", "deep-research-pro", "gemini-3-pro-customtools", "gemini-embedding-2", "gemini-3-flash-live", "gemini-3-flash-audio"];

test("filter drops non-chat models and Gemini 4 element names rank first", () => {
  const r = rankModels([...BAD, ...LIVE].map((name) => ({ name: `models/${name}` })));
  for (const b of BAD) assert.ok(!r.smart.includes(b) && !r.fast.includes(b), b);
  assert.deepEqual(r.smart, ["gemini-4-hydrogen", "gemini-4-neon", "gemini-3.8-flash", "gemini-flash-latest", "gemini-3.1-pro-preview", "gemini-pro-latest", "gemma-4-31b-it", "gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemma-4-26b-a4b-it"]);
  assert.deepEqual(r.fast, ["gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemma-4-26b-a4b-it", "gemma-4-31b-it", "gemini-3.8-flash", "gemini-flash-latest"]);
});

test("zero-quota 429 cools the model for 24 hours", async () => {
  let t = 1_000_000;
  const fetch = async (url, init) => {
    if (url.includes("/models")) return json({ models: [{ name: "models/gemini-pro-latest" }, { name: "models/gemma-4-31b-it" }] });
    return JSON.parse(init.body).model === "gemini-pro-latest" ? json({ error: { status: "RESOURCE_EXHAUSTED", message: "Quota exceeded, limit: 0. Check your plan and billing details." } }, 429) : ok("g");
  };
  const ai = createGoogleAI({ env: { GEMINI_API_KEY: "k" }, fetch, now: () => t });
  assert.equal(await ai.chat([{ role: "user", content: "x" }], { tier: "smart" }), "g");
  assert.deepEqual(ai.cooling(), ["gemini-pro-latest"]);
  t += 23 * 3600_000;
  assert.deepEqual(ai.cooling(), ["gemini-pro-latest"]);
  t += 2 * 3600_000;
  assert.deepEqual(ai.cooling(), []);
});

test("503 high demand fails over and cools about a minute", async () => {
  let t = 5_000_000;
  const seen = [];
  const fetch = async (url, init) => {
    if (url.includes("/models")) return json({ models: [{ name: "models/gemini-3.8-flash" }, { name: "models/gemma-4-31b-it" }] });
    const m = JSON.parse(init.body).model;
    seen.push(m);
    return m === "gemini-3.8-flash" ? json({ error: { message: "This model is currently experiencing high demand." } }, 503) : ok("fine");
  };
  const ai = createGoogleAI({ env: { GEMINI_API_KEY: "k" }, fetch, now: () => t });
  assert.equal(await ai.chat([{ role: "user", content: "x" }], { tier: "smart" }), "fine");
  assert.deepEqual(seen, ["gemini-3.8-flash", "gemma-4-31b-it"]);
  t += 61_000;
  assert.deepEqual(ai.cooling(), []);
});

test("Gemma thought blocks are stripped (plain, chat and streaming)", async () => {
  assert.equal(stripThought("<thought>plan it</thought> Answer"), "Answer");
  assert.equal(stripThought("<think>x y</think>Answer <thought>keep</thought>"), "Answer <thought>keep</thought>");
  assert.equal(stripThought("No thought here"), "No thought here");
  const fetch = async (url) => (url.includes("/models") ? json({ models: [{ name: "models/gemma-4-31b-it" }] }) : ok("<thought>hmm</thought>Hello"));
  const ai = createGoogleAI({ env: { GEMINI_API_KEY: "k" }, fetch });
  assert.equal(await ai.chat([{ role: "user", content: "x" }]), "Hello");
  const p = new GoogleProvider({ ai: { complete: async () => ({ model: "gm", response: ok("<thought>a</thought>Hi") }) } });
  assert.equal((await p.turn({ messages: [{ role: "user", content: "x" }] })).content[0].text, "Hi");
  const st = new ThoughtStripper();
  let out = "";
  for (const c of ["<tho", "ught>pla", "n</thou", "ght>Hel", "lo ", "world"]) out += st.push(c);
  assert.equal(out + st.flush(), "Hello world");
  const plain = new ThoughtStripper();
  assert.equal(plain.push("Hi ") + plain.push("there") + plain.flush(), "Hi there");
});

test("toOpenAI drops an assistant turn with neither text nor tool calls", () => {
  const o = toOpenAI({ messages: [{ role: "user", content: "go" }, { role: "assistant", content: [] }, { role: "user", content: "again" }] });
  assert.deepEqual(o.messages.map((m) => m.role), ["user", "user"]);
});

test("Retry-After as an HTTP-date cools the model until that time, not a flat minute", async () => {
  let t = Date.parse("2026-12-12T10:00:00Z");
  const until = new Date(t + 20 * 60_000).toUTCString();
  assert.equal(retryAfterMs(until, t), 20 * 60_000);
  assert.equal(retryAfterMs("30", t), 30_000);
  assert.equal(retryAfterMs("1.5", t), 1500);
  assert.equal(retryAfterMs(new Date(t - 1000).toUTCString(), t), 60_000); // already past
  assert.equal(retryAfterMs("soon", t), 60_000);
  assert.equal(retryAfterMs(null, t), 60_000);
  assert.equal(retryAfterMs("99999", t), 3600_000); // capped at an hour
  const fetch = async (url, init) => {
    if (url.includes("/models")) return json(LIST);
    const m = JSON.parse(init.body).model;
    return m === "gemini-2.5-flash-lite" ? json({ error: { status: "RESOURCE_EXHAUSTED" } }, 429, { "retry-after": until }) : ok(`via ${m}`);
  };
  const ai = createGoogleAI({ env: { GEMINI_API_KEY: "k" }, fetch, now: () => t });
  await ai.chat([{ role: "user", content: "hi" }]);
  t += 10 * 60_000;
  assert.deepEqual(ai.cooling(), ["gemini-2.5-flash-lite"]);
});
