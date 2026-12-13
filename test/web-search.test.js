import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { searchStatus, askSearch, answerChat, buildSearch } from "../src/lib/web-search.js";
import { createSearch } from "../src/search/search.mjs";

const pages = async (url) =>
  url.endsWith("/robots.txt")
    ? new Response("", { status: 404 })
    : new Response(`<title>Repo</title><article>${"The repo builds with pnpm. ".repeat(20)}</article>`, { headers: { "content-type": "text/html" } });
const search = createSearch({
  engines: [{ name: "test", search: async () => [{ title: "Repo docs", url: "https://docs.example/build", snippet: "pnpm" }] }],
  fetch: pages,
  chat: async () => "Build it with pnpm [1].",
});

test("@search answers a query or an @search mention with sources", async () => {
  const r = await askSearch({ query: "how do I build it?" }, search);
  assert.equal(r.answer, "Build it with pnpm [1].");
  assert.equal(r.sources[0].url, "https://docs.example/build");
  assert.equal((await askSearch({ text: "@search how do I build it?" }, search)).query, "how do I build it?");
  await assert.rejects(askSearch({ text: "no mention" }, search), (e) => e.status === 400);
});

test("@search is off until a search engine is configured", async () => {
  assert.deepEqual(searchStatus(null), { connected: false, engines: [], answers: false });
  await assert.rejects(askSearch({ query: "x" }, null), (e) => e.status === 503);
  assert.deepEqual(searchStatus(search), { connected: true, engines: ["test"], answers: true });
});

const listen = (handler) => new Promise((done) => { const s = createServer(handler).listen(0, "127.0.0.1", () => done(s)); });

test("search engine and fallback answer calls never follow a redirect", async () => {
  let leaked = 0;
  const target = await listen((req, res) => { leaked++; res.writeHead(200, { "content-type": "application/json" }).end('{"results":[],"choices":[]}'); });
  const front = await listen((req, res) => res.writeHead(307, { location: `http://127.0.0.1:${target.address().port}/x` }).end());
  const url = `http://127.0.0.1:${front.address().port}`;
  try {
    const search = buildSearch({ SEARXNG_URL: url }, { chat: null });
    await assert.rejects(search.ask("private question"), /unavailable/);
    const chat = answerChat({ AI_BASE_URL: url, AI_API_KEY: "test-key" }, { chat: async () => { throw new Error("down"); } });
    await assert.rejects(chat([{ role: "user", content: "private question" }]), /307/);
    assert.equal(leaked, 0);
  } finally {
    front.close();
    target.close();
  }
});

test("keyed Brave and Yandex calls ask fetch not to follow redirects", async () => {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push([new URL(url).hostname, init.redirect]);
    return new Response("moved", { status: 302, headers: { location: "https://evil.example/" } });
  };
  const search = buildSearch({ YANDEX_SEARCH_API_KEY: "test-y", YANDEX_FOLDER_ID: "f", BRAVE_SEARCH_API_KEY: "test-b" }, { fetch, chat: null });
  await assert.rejects(search.ask("q"), /unavailable/);
  assert.deepEqual(seen, [["searchapi.api.cloud.yandex.net", "manual"], ["api.search.brave.com", "manual"]]);
});
