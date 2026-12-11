import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "server.js");
const SECRET = "test-secret-paths";
let child;
let port;

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port: p } = s.address();
      s.close(() => resolve(p));
    });
  });

const b64 = (s) => Buffer.from(s).toString("base64url");
const cookie = () => {
  const v = `${b64("cid-1")}.${b64("someone")}.${b64("{}")}.${Math.floor(Date.now() / 1000) + 600}`;
  const mac = crypto.createHmac("sha256", SECRET).update(`1mind-session-v3|${v}`).digest("base64url");
  return `onemind=${v}.${mac}`;
};

// Raw request so the client does not normalize the path before sending.
const raw = (p) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, method: "GET", headers: { cookie: cookie() } }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });

before(async () => {
  port = await freePort();
  const preview = await freePort();
  child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(port),
      PREVIEW_PORT: String(preview),
      ONEMIND_DATA: fs.mkdtempSync(path.join(os.tmpdir(), "1mind-srv3-")),
      ONEMIND_TOKEN: SECRET,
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

test("static: root serves index.html", async () => {
  const r = await raw("/");
  assert.equal(r.status, 200);
  assert.match(r.headers["content-type"], /text\/html/);
});

test("static: path traversal never leaks files outside public/", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(path.dirname(SERVER), "..", "package.json"), "utf8"));
  for (const p of ["/../package.json", "/%2e%2e/package.json", "/..%2fpackage.json", "/%2e%2e%2fpackage.json", "/..\package.json", "/../src/server.js", "/....//package.json"]) {
    const r = await raw(p);
    assert.notEqual(r.status, 200, `${p} must not be served`);
    assert.ok(!r.body.includes(pkg.name + '"') && !r.body.includes("ONEMIND_TOKEN"), `${p} leaked content`);
  }
});

test("static: missing file is 404", async () => {
  const r = await raw("/nope-does-not-exist.html");
  assert.equal(r.status, 404);
});

test("conjure download: rejects traversal and unsafe directory names", async () => {
  for (const d of ["..", "../src", "..%2f..", "%2e%2e", ".hidden", "a/b", "a%2fb", "", "x%20y"]) {
    const r = await raw(`/api/conjure/download?dir=${d}`);
    assert.equal(r.status, 404, `dir=${JSON.stringify(d)} should 404`);
  }
  assert.equal((await raw("/api/conjure/download")).status, 404);
});

test("conjure download: unknown but well-formed name is 404", async () => {
  assert.equal((await raw("/api/conjure/download?dir=does-not-exist")).status, 404);
});
