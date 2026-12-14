// Boots the real server.js on ephemeral ports and exercises endpoints over HTTP:
// auth gate, CSRF gate, body parsing, error statuses (fixes committed this sweep),
// and a full mock Conjure run -> zip download, which unit tests never covered end-to-end.
import { masterKey, open as openSealed } from "../src/lib/inf512.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { previewPath } from "../src/lib/preview-link.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

const b64 = (s) => Buffer.from(s).toString("base64url");
/** Signed session cookie for CID_OWNERS=cid_ada, exactly what finishSignIn would set. */
function sessionCookie(token) {
  const body = `${b64("cid_ada")}.${b64("cid_ada")}.${b64(JSON.stringify({ name: "Ada" }))}.${Math.floor(Date.now() / 1000) + 3600}`;
  const mac = crypto.createHmac("sha256", token).update(`1mind-session-v3|${body}`).digest("base64url");
  return `onemind=${body}.${mac}`;
}

const BOOT_TIMEOUT_MS = 60000;

async function bootServer(env = {}) {
  const port = await freePort();
  const previewPort = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "1mind-http-test-"));
  const e = {
    ...process.env,
    ONEMIND_TOKEN: "test-token",
    CID_OWNERS: "cid_ada",
    ONEMIND_DATA: dataDir,
    PORT: String(port),
    PREVIEW_PORT: String(previewPort),
    ...env,
  };
  delete e.INFINITUM_GEO_ENABLED;
  const child = spawn(process.execPath, ["src/server.js"], { cwd: ROOT, env: e, stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  await new Promise((resolve, reject) => {
    // Generous, because a loaded machine can take many seconds to boot node. The child is
    // killed on timeout: a leftover server keeps its pipes open and hangs the whole test run.
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`server did not start\n${err}`));
    }, BOOT_TIMEOUT_MS);
    child.stdout.on("data", (d) => {
      if (String(d).includes("1MIND online")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited ${code}\n${err}`));
    });
  });
  const stop = () =>
    new Promise((resolve) => {
      child.on("exit", resolve);
      child.kill("SIGTERM");
    });
  return { port, previewPort: Number(e.PREVIEW_PORT), dataDir, stop };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("a taken preview port degrades the console instead of crashing it", async () => {
  const squatter = net.createServer();
  await new Promise((r) => squatter.listen(0, "127.0.0.1", r));
  const previewPort = squatter.address().port;
  let stop;
  try {
    const booted = await bootServer({ PREVIEW_PORT: String(previewPort) });
    stop = booted.stop;
    const me = await fetch(`http://127.0.0.1:${booted.port}/api/me`, { headers: { cookie: sessionCookie("test-token") } });
    assert.equal(me.status, 200);
  } finally {
    await stop?.();
    squatter.close();
  }
});

test("a taken main port exits with a clear message, not a raw stack", async () => {
  const squatter = net.createServer();
  await new Promise((r) => squatter.listen(0, "127.0.0.1", r));
  const port = squatter.address().port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "1mind-http-test-"));
  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: ROOT,
    env: { ...process.env, ONEMIND_TOKEN: "test-token", ONEMIND_DATA: dataDir, PORT: String(port), PREVIEW_PORT: String(await freePort()) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const timer = setTimeout(() => child.kill("SIGKILL"), BOOT_TIMEOUT_MS);
  const code = await new Promise((resolve) => child.on("exit", (c) => resolve(c)));
  clearTimeout(timer);
  squatter.close();
  assert.equal(code, 1);
  assert.match(out, /cannot listen/);
  assert.match(out, /already running/);
  assert.doesNotMatch(out, /at Server\.listen|at new Server|node:internal/);
});

test("the running server gates, parses, and reports errors per contract", async () => {
  const { port, stop, dataDir } = await bootServer();
  const api = (p, init) => fetch(`http://127.0.0.1:${port}${p}`, init);
  const headers = { cookie: sessionCookie("test-token") };
  try {
    // Unauthenticated: APIs are 401 JSON, pages redirect to /login, /login renders.
    assert.equal((await api("/api/overview")).status, 401);
    const home = await api("/", { redirect: "manual" });
    assert.equal(home.status, 303);
    assert.equal(home.headers.get("location"), "/login");
    assert.equal((await api("/login")).status, 200);

    // Authenticated reads work.
    const me = await api("/api/me", { headers });
    assert.deepEqual(await me.json(), { cid: "cid_ada", name: "Ada", username: "", email: "" });

    // CSRF: state-changing calls need the x-1mind header even with a valid session.
    assert.equal((await api("/api/redteam/scope", { method: "POST", headers })).status, 403);

    // Client mistakes are client errors.
    const badDomain = await api("/api/redteam/scope", { method: "POST", headers: { ...headers, "content-type": "application/json", "x-1mind": "1" }, body: JSON.stringify({ domain: "not a domain!!", attestation: true }) });
    assert.equal(badDomain.status, 400);
    const noAttest = await api("/api/redteam/scope", { method: "POST", headers: { ...headers, "content-type": "application/json", "x-1mind": "1" }, body: JSON.stringify({ domain: "scope.example.com" }) });
    assert.equal(noAttest.status, 400);
    const malformed = await api("/api/redteam/scope", { method: "POST", headers: { ...headers, "content-type": "application/json", "x-1mind": "1" }, body: "{not json" });
    assert.equal(malformed.status, 400);
    const missingFinding = await api("/api/redteam/findings/nope", { method: "POST", headers: { ...headers, "content-type": "application/json", "x-1mind": "1" }, body: JSON.stringify({ status: "resolved" }) });
    assert.equal(missingFinding.status, 404);
    assert.equal((await api("/api/nosuch", { headers })).status, 404);
    // An op the fleet does not implement is refused rather than reported as a success.
    assert.equal((await api("/api/fleet/deploy-check", { method: "POST", headers: { ...headers, "x-1mind": "1" } })).status, 400);

    // Scope CRUD over HTTP stores and removes a domain.
    const added = await api("/api/redteam/scope", { method: "POST", headers: { ...headers, "content-type": "application/json", "x-1mind": "1" }, body: JSON.stringify({ domain: "https://surface.example.com/path", operator: "ada", attestation: true }) });
    assert.equal(added.status, 200);
    const scoped = (await (await api("/api/redteam", { headers })).json());
    assert.ok(scoped.scope.domains.some((d) => d.domain === "surface.example.com"));
    const removed = await api(`/api/redteam/scope/${encodeURIComponent("surface.example.com")}`, { method: "DELETE", headers: { ...headers, "x-1mind": "1" } });
    assert.equal(removed.status, 200);

    // A scan that could not look at anything fails; "ok, 0 findings" would read as clean.
    const scan = await api("/api/redteam/scan", { method: "POST", headers: { ...headers, "content-type": "application/json", "x-1mind": "1" }, body: JSON.stringify({ module: "secrets", target: "never-pulled-repo" }) });
    assert.equal(scan.status, 202);
    const scanId = (await scan.json()).id;
    let scanned = null;
    for (let i = 0; i < 200 && !scanned; i++) {
      await sleep(50);
      const j = await (await api(`/api/jobs/${scanId}`, { headers })).json();
      if (j.status !== "running") scanned = j;
    }
    assert.equal(scanned?.status, "failed");
    assert.match(scanned.result.error, /not pulled/);

    // The same goes for a fleet surface scan with no domain in scope.
    const nothing = await api("/api/redteam/scan", { method: "POST", headers: { ...headers, "content-type": "application/json", "x-1mind": "1" }, body: JSON.stringify({ module: "surface", target: "*" }) });
    assert.equal(nothing.status, 400);
    assert.match((await nothing.json()).error, /nothing to scan/);

    // A full Conjure run against the offline mock provider, then the zip download.
    const started = await api("/api/conjure", { method: "POST", headers: { ...headers, "content-type": "application/json", "x-1mind": "1" }, body: JSON.stringify({ intent: "counter demo", mock: true }) });
    assert.equal(started.status, 202);
    const job = await started.json();
    assert.equal(job.status, "running");
    let done = null;
    for (let i = 0; i < 400 && !done; i++) {
      await sleep(150);
      const j = await (await api(`/api/jobs/${job.id}`, { headers })).json();
      if (j.status !== "running") done = j;
    }
    assert.ok(done, "conjure job never finished");
    assert.equal(done.status, "ok");
    assert.equal(done.result.ok, true);
    const dir = done.result.dir;

    // Download comes back as real zip bytes with the workspace files inside.
    const dl = await api(`/api/conjure/download?dir=${encodeURIComponent(dir)}`, { headers });
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get("content-type") || "", /application\/zip/);
    const bytes = Buffer.from(await dl.arrayBuffer());
    assert.ok(bytes.length > 100, `zip too small: ${bytes.length}`);
    assert.deepEqual([...bytes.slice(0, 2)], [0x50, 0x4b], "not a zip");

    // Unknown deliverable -> 404; traversal attempt stays confined.
    assert.equal((await api("/api/conjure/download?dir=nope", { headers })).status, 404);
    assert.notEqual((await api("/api/conjure/download?dir=..%2F..%2Fdata", { headers })).status, 500);

    // The manifest recorded the run; refine applies a follow-up change through the same engine.
    const refine = await api("/api/conjure/refine", { method: "POST", headers: { ...headers, "content-type": "application/json", "x-1mind": "1" }, body: JSON.stringify({ dir, change: "add a reset button", mock: true }) });
    assert.equal(refine.status, 202);
    const rJob = await refine.json();
    let rDone = null;
    for (let i = 0; i < 400 && !rDone; i++) {
      await sleep(150);
      const j = await (await api(`/api/jobs/${rJob.id}`, { headers })).json();
      if (j.status !== "running") rDone = j;
    }
    assert.ok(rDone?.status === "ok", `refine job: ${JSON.stringify(rDone?.result)}`);

    // The audit file says who did each thing, a job's end included. The console's view is unchanged.
    const records = fs.readFileSync(path.join(dataDir, "audit.jsonl"), "utf8").trim().split("\n").map((l) => {
      if (l.startsWith("{")) return JSON.parse(l);
      // With INF512_MASTER_KEY set each line is "<ts>|<envelope>"; see src/lib/store.js.
      const bar = l.indexOf("|");
      return JSON.parse(openSealed(masterKey(), "audit", l.slice(0, bar), l.slice(bar + 1)));
    });
    for (const action of ["scope.add", "scope.remove", "job.start", "job.end", "conjure.download"]) {
      const mine = records.filter((r) => r.action === action);
      assert.ok(mine.length && mine.every((r) => r.by === "cid_ada"), action);
    }
    assert.equal(records.find((r) => r.action === "server.start").by, undefined);
    for (const shown of [await (await api("/api/audit", { headers })).json(), (await (await api("/api/overview", { headers })).json()).audit]) {
      assert.ok(shown.length && shown.every((r) => !("by" in r)));
    }

    // Clean up the conjured workspace this test created (it lives in the repo tree).
    fs.rmSync(path.join(ROOT, "workspace", "conjured", dir), { recursive: true, force: true });
  } finally {
    await stop();
  }
});

/** Sends a request line verbatim (fetch would normalise it) and resolves the status line. */
function rawRequest(port, target) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => sock.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
    let data = "";
    sock.on("data", (d) => (data += d));
    sock.on("end", () => resolve(data.split("\r\n")[0]));
    sock.on("error", reject);
  });
}

test("an unparseable request target is a 400, not a crash", async () => {
  const { port, stop } = await bootServer();
  try {
    for (const target of ["//", "//[", "http://[", "//:99999999"]) {
      assert.match(await rawRequest(port, target), /^HTTP\/1\.1 400/, target);
    }
    // Still serving afterwards.
    assert.equal((await fetch(`http://127.0.0.1:${port}/login`)).status, 200);
  } finally {
    await stop();
  }
});

test("the preview origin serves deliverables with runnable types and hides the engine's own files", async () => {
  const dir = `preview-test-${process.pid}`;
  const root = path.join(ROOT, "workspace", "conjured", dir);
  fs.mkdirSync(path.join(root, "sub"), { recursive: true });
  fs.writeFileSync(path.join(root, "index.html"), "<p>hi</p>");
  fs.writeFileSync(path.join(root, "app.mjs"), "export default 1;");
  fs.writeFileSync(path.join(root, "transcript.jsonl"), "{}");
  fs.writeFileSync(path.join(root, "conjure.json"), '{"intent":"internal"}');
  fs.writeFileSync(path.join(root, "sub", "index.html"), "<p>sub</p>");
  fs.writeFileSync(path.join(root, "sub", "conjure.json"), "{}");
  const other = `${dir}-other`;
  const otherRoot = path.join(ROOT, "workspace", "conjured", other);
  fs.mkdirSync(otherRoot, { recursive: true });
  fs.writeFileSync(path.join(otherRoot, "index.html"), "<p>other</p>");
  // A file outside the deliverables, reachable only through links planted inside them.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "1mind-outside-"));
  fs.writeFileSync(path.join(outside, "index.html"), "private");
  const linked = `${dir}-linked`;
  const linkedRoot = path.join(ROOT, "workspace", "conjured", linked);
  const links = process.platform !== "win32"; // Windows needs extra rights to create them
  if (links) {
    fs.symlinkSync(path.join(outside, "index.html"), path.join(root, "leak.html"));
    fs.symlinkSync(outside, path.join(root, "leak-dir"));
    fs.symlinkSync(outside, linkedRoot);
  }
  const { previewPort, stop } = await bootServer();
  const raw = (p) => fetch(`http://127.0.0.1:${previewPort}${p}`, { redirect: "manual" });
  // bootServer() signs with ONEMIND_TOKEN=test-token, so the test can mint the console's links.
  const link = previewPath("test-token", dir, 60).slice(0, -(dir.length + 2));
  const get = (p) => raw(link + p);
  try {
    // preview.listen() runs just after the "online" line; wait for it.
    for (let i = 0; i < 100; i++) {
      if (await raw("/").then(() => true, () => false)) break;
      await sleep(50);
    }
    assert.equal((await get(`/${dir}/`)).status, 200);
    assert.equal((await get(`/${dir}/app.mjs`)).headers.get("content-type"), "text/javascript");
    for (const hidden of ["transcript.jsonl", "Transcript.JSONL", "transcript.jsonl.", "sub/../transcript.jsonl", "conjure.json", "Conjure.JSON", "conjure.json.", "sub/../conjure.json", "%63onjure.json"]) {
      assert.equal((await get(`/${dir}/${hidden}`)).status, 404, hidden);
    }
    if (links) {
      for (const p of [`/${dir}/leak.html`, `/${dir}/leak-dir/`, `/${dir}/leak-dir/index.html`]) assert.equal((await get(p)).status, 404, p);
      assert.equal((await raw(previewPath("test-token", linked, 60))).status, 404, "linked deliverable");
    }
    // Only the manifest at the deliverable's root is the engine's; deeper files are the app's.
    assert.equal((await get(`/${dir}/sub/conjure.json`)).status, 200);
    const slash = await get(`/${dir}/sub?x=1`);
    assert.equal(slash.status, 301);
    assert.equal(slash.headers.get("location"), `${link}/${dir}/sub/?x=1`);
    assert.equal((await get(`/${dir}/`)).headers.get("referrer-policy"), "no-referrer");

    // Knowing a folder name is not enough, and a link opens only its own deliverable.
    for (const p of [`/${dir}/`, `/${dir}/app.mjs`, `/${other}/`]) assert.equal((await raw(p)).status, 403, p);
    for (const p of [`/${other}/`, `/${dir}/..%2f${other}/index.html`, `/${dir}/%2e%2e%2f${other}/index.html`]) assert.equal((await get(p)).status, 403, p);
    assert.equal((await raw(previewPath("test-token", dir, -1))).status, 403, "expired");
    assert.equal((await raw(previewPath("wrong-secret", dir, 60))).status, 403, "forged");
    assert.equal((await raw(previewPath("test-token", other, 60))).status, 200);
  } finally {
    await stop();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(otherRoot, { recursive: true, force: true });
    fs.rmSync(linkedRoot, { force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
