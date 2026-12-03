import { test } from "node:test";
import assert from "node:assert/strict";
import { createGoogleAI, rankModels, GoogleUnavailable } from "../src/lib/google-ai.js";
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
  assert.deepEqual(r.smart, ["gemini-3.0-pro-preview", "gemini-2.5-pro", "gemini-2.5-flash", "gemma-3-27b-it", "gemma-3-4b-it"]);
  assert.deepEqual(r.fast, ["gemini-2.5-flash-lite", "gemini-2.5-flash", "gemma-3-27b-it", "gemma-3-4b-it"]);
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
  assert.equal(await ai.chat([{ role: "user", content: "hi" }]), "via gemini-2.5-flash");
  assert.deepEqual(ai.cooling(), ["gemini-2.5-flash-lite"]);
  assert.equal(calls.at(-1).init.headers.authorization, "Bearer k");
  assert.equal(calls[0].init.headers["x-goog-api-key"], "k");
  await ai.chat([{ role: "user", content: "again" }]);
  assert.equal(calls.filter((c) => c.url.includes("/models")).length, 1); // list cached
  assert.equal(JSON.parse(calls.at(-1).init.body).model, "gemini-2.5-flash"); // cooled model skipped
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
