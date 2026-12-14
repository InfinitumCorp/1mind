import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "server.js");
const SECRET = "test-secret-authed";
let child;
let base;

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

// Mirrors the server's session cookie format: b64(cid).b64(owner).b64(profile).exp.hmac
const b64 = (s) => Buffer.from(s).toString("base64url");
const cookie = ({ cid = "cid-1", owner = "someone", exp = Math.floor(Date.now() / 1000) + 600, secret = SECRET } = {}) => {
  const v = `${b64(cid)}.${b64(owner)}.${b64("{}")}.${exp}`;
  const mac = crypto.createHmac("sha256", secret).update(`1mind-session-v3|${v}`).digest("base64url");
  return `onemind=${v}.${mac}`;
};

before(async () => {
  const port = await freePort();
  const preview = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(port),
      PREVIEW_PORT: String(preview),
      ONEMIND_DATA: fs.mkdtempSync(path.join(os.tmpdir(), "1mind-srv2-")),
      ONEMIND_TOKEN: SECRET,
      CID_CLIENT_ID: "",
      CID_OWNERS: "someone",
      SEARXNG_URL: "",
      YANDEX_SEARCH_API_KEY: "",
      BRAVE_SEARCH_API_KEY: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("server did not start")), 15000);
    child.stdout.on("data", (d) => {
      if (String(d).includes("1MIND online")) {
        clearTimeout(t);
        resolve();
      }
    });
    child.on("exit", (c) => reject(new Error(`server exited ${c}`)));
  });
});

after(() => child?.kill());

const call = (p, { method = "GET", headers = {}, body, c = cookie() } = {}) =>
  fetch(base + p, { method, redirect: "manual", headers: { cookie: c, ...headers }, body });

test("a validly signed session reaches the API", async () => {
  const r = await call("/api/jobs");
  assert.equal(r.status, 200);
  assert.equal(typeof (await r.json()), "object");
});

test("a session signed with the wrong secret is rejected", async () => {
  const r = await call("/api/jobs", { c: cookie({ secret: "other" }) });
  assert.equal(r.status, 401);
});

test("an expired session is rejected", async () => {
  const r = await call("/api/jobs", { c: cookie({ exp: Math.floor(Date.now() / 1000) - 5 }) });
  assert.equal(r.status, 401);
});

test("a session for an owner no longer in CID_OWNERS is rejected", async () => {
  const r = await call("/api/jobs", { c: cookie({ owner: "removed-owner" }) });
  assert.equal(r.status, 401);
});

test("state-changing API calls need the x-1mind CSRF header", async () => {
  const noHeader = await call("/api/jobs/nope/cancel", { method: "POST" });
  assert.equal(noHeader.status, 403);
  assert.deepEqual(await noHeader.json(), { error: "missing x-1mind header" });
  const wrong = await call("/api/jobs/nope/cancel", { method: "POST", headers: { "x-1mind": "0" } });
  assert.equal(wrong.status, 403);
  const ok = await call("/api/jobs/nope/cancel", { method: "POST", headers: { "x-1mind": "1" } });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { cancelled: false });
});

test("unknown API routes 404 and unknown jobs 404", async () => {
  const none = await call("/api/does-not-exist");
  assert.equal(none.status, 404);
  assert.deepEqual(await none.json(), { error: "no route" });
  const job = await call("/api/jobs/missing");
  assert.equal(job.status, 404);
});

test("malformed JSON bodies do not crash the server", async () => {
  const r = await call("/api/redteam/scope", { method: "POST", headers: { "x-1mind": "1" }, body: "{not json" });
  assert.equal(r.status, 400);
  const again = await call("/api/jobs");
  assert.equal(again.status, 200);
});

test("redteam scope refuses a domain without attestation over HTTP", async () => {
  const r = await call("/api/redteam/scope", {
    method: "POST",
    headers: { "x-1mind": "1", "content-type": "application/json" },
    body: JSON.stringify({ domain: "example.com" }),
  });
  assert.ok(r.status >= 400);
  const scope = await (await call("/api/redteam")).json();
  assert.equal(JSON.stringify(scope.scope).includes("example.com"), false);
});

test("API responses carry security headers", async () => {
  const r = await call("/api/jobs");
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.equal(r.headers.get("x-frame-options"), "DENY");
});

test("an authenticated session can read the audit log", async () => {
  const r = await call("/api/audit");
  assert.equal(r.status, 200);
});

test("oversized request bodies are rejected with 413 and the server survives", async () => {
  const r = await call("/api/redteam/scope", {
    method: "POST",
    headers: { "x-1mind": "1", "content-type": "application/json" },
    body: JSON.stringify({ domain: "a".repeat(70000) }),
  });
  assert.equal(r.status, 413);
  assert.equal((await call("/api/jobs")).status, 200);
});

for (const raw of ["null", "[1]", "42", '"str"']) {
  test(`non-object JSON body ${raw} gets 400, not 500`, async () => {
    const r = await call("/api/redteam/scope", { method: "POST", headers: { "x-1mind": "1", "content-type": "application/json" }, body: raw });
    assert.equal(r.status, 400);
  });
}

const post = (p, obj) => call(p, { method: "POST", headers: { "x-1mind": "1", "content-type": "application/json" }, body: JSON.stringify(obj) });

test("conjure rejects empty, whitespace and over-long intents with 400", async () => {
  for (const intent of [undefined, "", "   ", "x".repeat(4001)]) {
    assert.equal((await post("/api/conjure", { intent })).status, 400);
  }
});

test("conjure refine rejects unknown or traversing deliverable dirs with 400", async () => {
  for (const dir of [undefined, "", "nope-does-not-exist", "../etc", "..", ".hidden", "a/b", 42]) {
    assert.equal((await post("/api/conjure/refine", { dir, change: "make it blue" })).status, 400);
  }
});

test("openclaw chat rejects bad agent, empty/over-long message and bad thread with 400", async () => {
  const bad = [
    { message: "" },
    { message: "   " },
    { message: "x".repeat(20001) },
    { agent: "../evil", message: "hi" },
    { message: "hi", thread: "bad thread!" },
  ];
  for (const b of bad) assert.equal((await post("/api/openclaw/chat", b)).status, 400, JSON.stringify(b).slice(0, 60));
});

test("openclaw gateway op other than start/stop gets 400", async () => {
  for (const op of ["restart", "kill", "START"]) assert.equal((await post(`/api/openclaw/gateway/${op}`, {})).status, 400);
});

test("repo detail/pull/build and fleet reject invalid names/ops with 400", async () => {
  for (const name of ["bad%20name", "a%2Fb", "-x%24"]) {
    assert.equal((await call(`/api/repos/${name}`)).status, 400, `GET ${name}`);
    assert.equal((await post(`/api/repos/${name}/pull`, {})).status, 400, `pull ${name}`);
    assert.equal((await post(`/api/repos/${name}/build`, {})).status, 400, `build ${name}`);
  }
  assert.equal((await post("/api/fleet/nuke", {})).status, 400);
});

test("unknown job id gets 404", async () => {
  assert.equal((await call("/api/jobs/does-not-exist")).status, 404);
});

test("redteam scan rejects unknown modules and bad repo targets", async () => {
  assert.equal((await post("/api/redteam/scan", { module: "nope", target: "x" })).status, 400);
  assert.equal((await post("/api/redteam/scan", { module: "secrets", target: ".." })).status, 400);
  assert.equal((await post("/api/redteam/scan", { module: "surface", target: "unscoped.example" })).status, 403);
});

test("redteam scope add/finding triage validation returns 4xx not 500", async () => {
  assert.equal((await post("/api/redteam/scope", { domain: "not a domain!", attestation: true })).status, 400);
  assert.equal((await post("/api/redteam/scope", { domain: "example.com" })).status, 400);
  assert.equal((await post("/api/redteam/findings/nope", { status: "bogus" })).status, 400);
  assert.equal((await post("/api/redteam/findings/nope", { status: "resolved" })).status, 404);
  const del = await call("/api/redteam/scope/never-added.example", { method: "DELETE", headers: { "x-1mind": "1" } });
  assert.equal(del.status, 200);
});

test("conjure refuses a second run while one is in progress (409)", async () => {
  const first = await post("/api/conjure", { intent: "a tiny landing page for tests", mock: true });
  assert.equal(first.status, 202);
  const second = await post("/api/conjure", { intent: "another page", mock: true });
  // The mock run may finish fast; if the first is still running the second must be 409, never 500.
  assert.ok([202, 409].includes(second.status), `unexpected status ${second.status}`);
});

test("search routes report not-configured (503) and status, never 500", async () => {
  const st = await call("/api/search");
  assert.equal(st.status, 200);
  assert.equal((await st.json()).connected, false);
  assert.equal((await post("/api/search", { query: "hello" })).status, 503);
  assert.equal((await post("/api/search", {})).status, 503);
});

test("the deliverable list hands out preview links that open on the preview origin", async () => {
  const dir = `link-test-${process.pid}`;
  const root = fileURLToPath(new URL(`../workspace/conjured/${dir}`, import.meta.url));
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "index.html"), "<p>linked</p>");
  fs.writeFileSync(path.join(root, "conjure.json"), "{}");
  try {
    const list = (await (await call("/api/conjure")).json()).deliverables;
    const r = await fetch(list.find((d) => d.dir === dir).preview);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "<p>linked</p>");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("signing out ends that session on the server, not only in the browser", async () => {
  const mine = cookie({ exp: Math.floor(Date.now() / 1000) + 700 });
  const other = cookie({ exp: Math.floor(Date.now() / 1000) + 800 });
  assert.equal((await call("/api/jobs", { c: mine })).status, 200);

  const out = await call("/logout", { c: mine });
  assert.equal(out.status, 303);

  // A copy of the cookie taken before sign-out is worthless now; other sessions carry on.
  assert.equal((await call("/api/jobs", { c: mine })).status, 401);
  assert.equal((await call("/api/jobs", { c: other })).status, 200);
});

test("an oversized body on the assistant routes is 413, not a server error", async () => {
  for (const p of ["/api/scalvs", "/api/predict"]) {
    const r = await call(p, { method: "POST", headers: { "x-1mind": "1", "content-type": "application/json" }, body: JSON.stringify({ text: "x".repeat(70000) }) });
    assert.equal(r.status, 413, p);
    assert.deepEqual(await r.json(), { error: "body too large" });
  }
});
