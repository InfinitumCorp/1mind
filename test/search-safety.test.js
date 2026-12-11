import { test } from "node:test";
import assert from "node:assert/strict";
import { createCrawler, isPublicUrl } from "../src/search/search.mjs";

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
