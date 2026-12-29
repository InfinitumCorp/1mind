import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "server.js");
const SECRET = "test-secret-ontology-restart";
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const b64 = (s) => Buffer.from(s).toString("base64url");
const cookie = () => {
  const v = `${b64("cid-r")}.${b64("someone")}.${b64("{}")}.${Math.floor(Date.now() / 1000) + 600}`;
  return `onemind=${v}.${crypto.createHmac("sha256", SECRET).update(`1mind-session-v3|${v}`).digest("base64url")}`;
};

async function start(dataDir) {
  const port = await freePort();
  const preview = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(port), PREVIEW_PORT: String(preview), ONEMIND_DATA: dataDir, ONEMIND_TOKEN: SECRET, CID_CLIENT_ID: "", CID_OWNERS: "someone", SEARXNG_URL: "", YANDEX_SEARCH_API_KEY: "", BRAVE_SEARCH_API_KEY: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("server did not start")), 15000);
    child.stdout.on("data", (d) => { if (String(d).includes("1MIND online")) { clearTimeout(t); resolve(); } });
    child.on("exit", (c) => reject(new Error(`server exited ${c}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  const api = async (p, body) => {
    const r = await fetch(base + p, { method: body === undefined ? "GET" : "POST", headers: { cookie: cookie(), "x-1mind": "1" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const stop = () => new Promise((resolve) => { child.once("exit", resolve); child.kill(); });
  return { api, stop };
}

test("state written before a restart is served unchanged after it, and the audit chain still verifies", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "1mind-ont-restart-"));
  let s = await start(dataDir);
  try {
    assert.equal((await s.api("/api/ontology/objects/Mind", { object: { id: "mr", name: "Restart Mind", status: "active" } })).status, 200);
    const run = await s.api("/api/ontology/actions/set_goal", { params: { mindId: "mr", goalId: "gr1", title: "Survive restart" } });
    assert.ok(run.status < 400, JSON.stringify(run.body));
    const before = await s.api("/api/ontology/audit");
    assert.equal(before.status, 200);
    await s.stop();

    s = await start(dataDir);
    const goal = await s.api("/api/ontology/objects/Goal/gr1");
    assert.equal(goal.status, 200, JSON.stringify(goal.body));
    const after = await s.api("/api/ontology/audit");
    assert.equal(after.status, 200);
    assert.deepEqual(after.body, before.body);
  } finally {
    await s.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a tampered persisted audit chain is refused with a non-2xx and never silently reseeded over", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "1mind-ont-tamper-"));
  let s = await start(dataDir);
  try {
    await s.api("/api/ontology/objects/Mind", { object: { id: "mt", name: "T", status: "active" } });
    await s.api("/api/ontology/actions/set_goal", { params: { mindId: "mt", goalId: "gt", title: "x" } });
    await s.stop();
    const f = path.join(dataDir, "ontology.json");
    const doc = JSON.parse(fs.readFileSync(f, "utf8"));
    assert.ok(doc.actions.audit.entries.length >= 1);
    doc.actions.audit.entries[0].action = "tampered";
    const tampered = JSON.stringify(doc);
    fs.writeFileSync(f, tampered);

    s = await start(dataDir);
    const r = await s.api("/api/ontology/types");
    assert.ok(r.status >= 400, `tampered store must not load, got ${r.status}`);
    assert.equal(fs.readFileSync(f, "utf8"), tampered, "tampered file must be left untouched for forensics");
  } finally {
    await s.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
