import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCitations, createCrawler, isPublicUrl } from "../src/search/search.mjs";

test("isPublicUrl refuses private names written with a trailing dot", () => {
  assert.equal(isPublicUrl("http://localhost./"), false);
  assert.equal(isPublicUrl("http://metadata.google.internal./computeMetadata/v1/"), false);
  assert.equal(isPublicUrl("http://printer.local../"), false);
  assert.equal(isPublicUrl("https://example.com./page"), true);
});

test("robots.txt redirects are re-checked: a public site cannot send the crawler to a private address", async () => {
  const asked = [];
  // Behaves like real fetch: with redirect "follow" it follows the Location itself.
  const fetch = async (url, init) => {
    asked.push(url);
    if (url === "https://evil.example/robots.txt") {
      const metadata = "http://169.254.169.254/latest/meta-data/";
      if (init.redirect !== "manual") return fetch(metadata, init);
      return new Response(null, { status: 302, headers: { location: metadata } });
    }
    if (url.startsWith("http://169.254.169.254/")) return new Response("secret", { headers: { "content-type": "text/plain" } });
    if (url === "https://evil.example/page") return new Response("<title>Page</title><p>hello there</p>", { headers: { "content-type": "text/html" } });
    throw new Error(`unexpected fetch ${url}`);
  };
  const page = await createCrawler({ fetch })("https://evil.example/page");
  assert.equal(page?.title, "Page");
  assert.deepEqual(asked, ["https://evil.example/robots.txt", "https://evil.example/page"]);
});

test("robots.txt redirects to a public host are still followed and obeyed", async () => {
  const fetch = async (url) => {
    if (url === "https://a.example/robots.txt") return new Response(null, { status: 301, headers: { location: "https://b.example/robots.txt" } });
    if (url === "https://b.example/robots.txt") return new Response("User-agent: *\nDisallow: /secret\n", { headers: { "content-type": "text/plain" } });
    return new Response("<title>Open</title>", { headers: { "content-type": "text/html" } });
  };
  const crawl = createCrawler({ fetch });
  assert.equal(await crawl("https://a.example/secret/x"), null);
  assert.equal((await crawl("https://a.example/open"))?.title, "Open");
});

test("robots.txt is cached for at most 24 hours, so a long-running server sees a site's new rules", async () => {
  let robots = "User-agent: *\nDisallow:\n";
  let robotsFetches = 0;
  const fetch = async (url) => {
    if (url === "https://c.example/robots.txt") {
      robotsFetches++;
      return new Response(robots, { headers: { "content-type": "text/plain" } });
    }
    return new Response("<title>Doc</title>", { headers: { "content-type": "text/html" } });
  };
  let clock = 1_000_000;
  const crawl = createCrawler({ fetch, now: () => clock });
  assert.equal((await crawl("https://c.example/doc"))?.title, "Doc");
  robots = "User-agent: *\nDisallow: /\n";
  clock += 60 * 60 * 1000; // an hour later: still the cached copy
  assert.equal((await crawl("https://c.example/doc"))?.title, "Doc");
  assert.equal(robotsFetches, 1);
  clock += 24 * 60 * 60 * 1000; // a day later: fetched again, and the new rule is obeyed
  assert.equal(await crawl("https://c.example/doc"), null);
  assert.equal(robotsFetches, 2);
});

test("an unreachable robots.txt (5xx or network error) means disallow, and is asked again later", async () => {
  let status = 503;
  let fail = false;
  const pages = [];
  const fetch = async (url) => {
    if (url.endsWith("/robots.txt")) {
      if (fail) throw new TypeError("fetch failed");
      return new Response("", { status, headers: { "content-type": "text/plain" } });
    }
    pages.push(url);
    return new Response("<title>Doc</title>", { headers: { "content-type": "text/html" } });
  };
  let clock = 0;
  const crawl = createCrawler({ fetch, now: () => clock });
  assert.equal(await crawl("https://d.example/doc"), null); // 503
  fail = true;
  assert.equal(await crawl("https://f.example/doc"), null); // network error
  assert.deepEqual(pages, []);
  status = 404; // a missing robots.txt allows everything
  fail = false;
  clock += 11 * 60 * 1000;
  assert.equal((await crawl("https://d.example/doc"))?.title, "Doc");
});

test("a page that declares windows-1251 only in <meta charset> is decoded with it", async () => {
  const { pageCharset } = await import("../src/search/search.mjs");
  const cp1251 = { П: 0xcf, р: 0xf0, и: 0xe8, в: 0xe2, е: 0xe5, т: 0xf2 };
  const bytes = (s) => Uint8Array.from([...s], (c) => cp1251[c] ?? c.charCodeAt(0));
  const html = bytes('<html><head><meta charset="windows-1251"><title>Привет</title></head><body><p>Привет</p></body></html>');
  const fetch = async (url) => {
    if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
    return new Response(html, { headers: { "content-type": "text/html" } });
  };
  const page = await createCrawler({ fetch })("https://ru.example/news");
  assert.equal(page?.title, "Привет");
  // The header wins over <meta>; a BOM wins over both.
  assert.equal(pageCharset(html, "text/html; charset=utf-8"), "utf-8");
  assert.equal(pageCharset(Uint8Array.from([0xef, 0xbb, 0xbf, ...html]), "text/html; charset=windows-1251"), "utf-8");
  assert.equal(pageCharset(bytes('<meta http-equiv="Content-Type" content="text/html; charset=koi8-r">'), "text/html"), "koi8-r");
});

test("extractText keeps a meta description that contains the other kind of quote", async () => {
  const { extractText } = await import("../src/search/search.mjs");
  assert.equal(extractText(`<meta name="description" content="It's fast and it's free">`).description, "It's fast and it's free");
  assert.equal(extractText(`<meta content='Say "hi" today' name='description'>`).description, 'Say "hi" today');
  assert.equal(extractText(`<meta name="description" content="">`).description, "");
});

test("checkCitations reads grouped citations [1, 2] and [1-3], dropping numbers past the source count", () => {
  assert.deepEqual(checkCitations("Fast [1, 2]. Cheap [2-4]. Wrong [3, 9].", 4), {
    text: "Fast [1][2]. Cheap [2][3][4]. Wrong [3].",
    used: [1, 2, 3, 4],
  });
  assert.deepEqual(checkCitations("Range [1–2] and single [5] of 3.", 3), { text: "Range [1][2] and single  of 3.", used: [1, 2] });
  // Not citations: an interval with 0, a reversed range.
  assert.deepEqual(checkCitations("p is in [0, 1]; odd [3-1].", 5), { text: "p is in [0, 1]; odd [3-1].", used: [] });
});

test("checkCitations does not count a citation cut off by the answer length limit", () => {
  const out = checkCitations(`${"a".repeat(11_998)} [2]`, 3); // the cut falls inside "[2]"
  assert.deepEqual(out.used, []);
  assert.ok(!/\[\d*$/.test(out.text));
});
