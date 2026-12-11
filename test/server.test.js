import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "server.js");
let child;
let base;

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

before(async () => {
  const port = await freePort();
  const preview = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(port),
      PREVIEW_PORT: String(preview),
      ONEMIND_DATA: fs.mkdtempSync(path.join(os.tmpdir(), "1mind-srv-")),
      ONEMIND_TOKEN: "test-secret",
      CID_CLIENT_ID: "",
      CID_OWNERS: "someone",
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

const get = (p, opts = {}) => fetch(base + p, { redirect: "manual", ...opts });

test("unauthenticated API calls get 401, pages redirect to /login", async () => {
  const api = await get("/api/overview");
  assert.equal(api.status, 401);
  assert.deepEqual(await api.json(), { error: "unauthenticated" });
  const page = await get("/");
  assert.equal(page.status, 303);
  assert.equal(page.headers.get("location"), "/login");
});

test("/login is public, carries security headers, and only allows GET", async () => {
  const r = await get("/login");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-frame-options"), "DENY");
  assert.match(r.headers.get("content-security-policy"), /default-src 'self'/);
  assert.match(await r.text(), /SIGN IN WITH CUMULUS ID/);
  assert.equal((await get("/login", { method: "POST" })).status, 405);
});

test("sign-in start redirects to the Cumulus ID issuer and sets a pending cookie", async () => {
  const r = await get("/auth/cid/start");
  assert.equal(r.status, 302);
  assert.match(r.headers.get("location"), /^https?:\/\//);
  assert.ok(r.headers.get("set-cookie"));
});

test("sign-in callback without a pending state fails with 401", async () => {
  const r = await get("/auth/cid/callback?code=x&state=y");
  assert.equal(r.status, 401);
});

test("forged or malformed session cookies are rejected", async () => {
  for (const cookie of ["onemind=", "onemind=a.b.9999999999.bad", "onemind=junk"]) {
    const r = await get("/api/overview", { headers: { cookie } });
    assert.equal(r.status, 401, cookie);
  }
});

test("logout clears the cookie and redirects to /login", async () => {
  const r = await get("/logout");
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/login");
  assert.match(r.headers.get("set-cookie"), /Max-Age=0/);
});

test("POST without auth never reaches the CSRF or route layer", async () => {
  const r = await get("/api/sync", { method: "POST" });
  assert.equal(r.status, 401);
});
