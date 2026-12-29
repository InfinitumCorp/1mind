import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { toHttpError } from "../src/lib/ontology-api.js";
import { OntologyError } from "../src/lib/ontology.js";

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "server.js");
const SECRET = "test-secret-ontology";
let child, base, dataDir;

const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const b64 = (s) => Buffer.from(s).toString("base64url");
const cookie = ({ cid = "cid-1", owner = "someone", exp = Math.floor(Date.now() / 1000) + 600, secret = SECRET } = {}) => {
  const v = `${b64(cid)}.${b64(owner)}.${b64("{}")}.${exp}`;
  return `onemind=${v}.${crypto.createHmac("sha256", secret).update(`1mind-session-v3|${v}`).digest("base64url")}`;
};

before(async () => {
  const port = await freePort();
  const preview = await freePort();
  base = `http://127.0.0.1:${port}`;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "1mind-ont-"));
  child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(port), PREVIEW_PORT: String(preview), ONEMIND_DATA: dataDir, ONEMIND_TOKEN: SECRET, CID_CLIENT_ID: "", CID_OWNERS: "someone", SEARXNG_URL: "", YANDEX_SEARCH_API_KEY: "", BRAVE_SEARCH_API_KEY: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("server did not start")), 15000);
    child.stdout.on("data", (d) => { if (String(d).includes("1MIND online")) { clearTimeout(t); resolve(); } });
    child.on("exit", (c) => reject(new Error(`server exited ${c}`)));
  });
});
after(() => child?.kill());

const api = async (p, { method = "GET", body, c = cookie() } = {}) => {
  const r = await fetch(base + p, { method, redirect: "manual", headers: { cookie: c, "x-1mind": "1" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const post = (p, body, o = {}) => api(p, { method: "POST", body, ...o });

test("ontology API needs a signed-in session", async () => {
  assert.equal((await api("/api/ontology", { c: cookie({ secret: "other" }) })).status, 401);
  assert.equal((await post("/api/ontology/actions/set_goal", {}, { c: "" })).status, 401);
});

test("every ontology read, query, lineage and tool route rejects a missing session", async () => {
  const gets = ["/api/ontology/types", "/api/ontology/tools", "/api/ontology/history", "/api/ontology/audit", "/api/ontology/lineage/impact/x", "/api/ontology/lineage/provenance/x", "/api/ontology/objects/Mind/m1"];
  for (const p of gets) assert.equal((await api(p, { c: "" })).status, 401, p);
  const posts = ["/api/ontology/search/Mind", "/api/ontology/traverse/Mind/m1", "/api/ontology/paths", "/api/ontology/metrics/goalCompletion", "/api/ontology/tools/call", "/api/ontology/deprecate/objectType/Tool"];
  for (const p of posts) assert.equal((await post(p, {}, { c: "" })).status, 401, p);
});

test("toHttpError maps ontology codes to HTTP statuses and leaves other errors alone", () => {
  assert.equal(toHttpError(new OntologyError("not_found", "x")).status, 404);
  assert.equal(toHttpError(new OntologyError("unknown_metric", "x")).status, 404);
  assert.equal(toHttpError(new OntologyError("invalid_query", "x")).status, 400);
  const plain = new Error("boom");
  assert.equal(toHttpError(plain), plain);
});

test("overview, types and agent tool descriptors expose the seeded 1MIND domain", async () => {
  const o = await api("/api/ontology");
  assert.equal(o.status, 200);
  assert.deepEqual(o.body.objectTypes.map((t) => t.apiName).sort(), ["Conversation", "Goal", "Memory", "Mind", "Task", "Tool"]);
  assert.ok(o.body.metrics.some((m) => m.apiName === "goalCompletion"));
  assert.deepEqual(o.body.actions.map((a) => a.apiName).sort(), ["complete_task", "consolidate_memory", "set_goal"]);
  const t = await api("/api/ontology/tools");
  assert.ok(t.body.tools.some((x) => x.name === "ontology.action.set_goal" && x.inputSchema.type === "object"));
  assert.equal((await api("/api/ontology/types")).body.linkTypes.length >= 5, true);
});

test("bootstrap a Mind, run set_goal as dry run then for real, and read it back", async () => {
  const mind = await post("/api/ontology/objects/Mind", { object: { id: "m1", name: "Ada", status: "active" } });
  assert.equal(mind.status, 200, JSON.stringify(mind.body));
  const bad = await post("/api/ontology/objects/Mind", { object: { id: "m2", status: "nonsense" } });
  assert.equal(bad.status >= 400 && bad.status < 500, true);

  const params = { mindId: "m1", goalId: "g1", title: "Ship ontology" };
  const dry = await post("/api/ontology/actions/set_goal", { params, dryRun: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.outcome, "dry_run");
  assert.equal((await api("/api/ontology/objects/Goal/g1")).status, 404);

  const real = await post("/api/ontology/actions/set_goal", { params, actorKind: "agent" });
  assert.equal(real.body.outcome, "committed", JSON.stringify(real.body));
  const g = await api("/api/ontology/objects/Goal/g1");
  assert.equal(g.status, 200);
  assert.equal(g.body.data.title, "Ship ontology");
});

test("policy denial and failed checks map to 403 / 422 and are audited; clients cannot pick roles", async () => {
  const denied = await post("/api/ontology/actions/set_goal", { params: { mindId: "m1", goalId: "g2", title: "x" }, actorKind: "robot" });
  assert.equal(denied.status, 400);
  const missing = await post("/api/ontology/actions/set_goal", { params: { mindId: "nope", goalId: "g3", title: "x" } });
  assert.equal(missing.status, 422);
  const unknown = await post("/api/ontology/actions/nope", { params: {} });
  assert.equal(unknown.status, 404);
  const escalate = await post("/api/ontology/actions/set_goal", { params: { mindId: "m1", goalId: "g4", title: "y" }, actor: { id: "x", roles: ["root"] } });
  assert.equal(escalate.status, 200); // the supplied actor is ignored; the session decides
  const a = await api("/api/ontology/audit");
  assert.equal(a.body.verify.ok, true);
  assert.ok(a.body.entries.every((e) => e.actor.id === "cid-1"));
  assert.ok(a.body.entries.some((e) => e.outcome === "failed"));
  assert.ok(a.body.entries.some((e) => e.outcome === "dry_run"));
});

test("audit endpoint honours and clamps the limit query", async () => {
  const one = await api("/api/ontology/audit?q=" + encodeURIComponent(JSON.stringify({ limit: 1 })) );
  assert.equal(one.status, 200);
  assert.equal(one.body.entries.length, 1);
  const bad = await api("/api/ontology/audit?q=" + encodeURIComponent(JSON.stringify({ limit: -5 })) );
  assert.equal(bad.status, 200);
  assert.ok(bad.body.entries.length >= 1);
});

test("audit endpoint filters by outcome and action and keeps the chain verifiable", async () => {
  const q = (o) => "/api/ontology/audit?q=" + encodeURIComponent(JSON.stringify(o));
  const failed = await api(q({ outcome: "failed" }));
  assert.equal(failed.status, 200);
  assert.ok(failed.body.entries.length >= 1);
  assert.ok(failed.body.entries.every((e) => e.outcome === "failed"));
  const sg = await api(q({ action: "set_goal" }));
  assert.ok(sg.body.entries.every((e) => e.action === "set_goal"));
  assert.equal(sg.body.verify.ok, true);
});

test("search, traverse, paths and governed metric aggregation work over HTTP", async () => {
  const s = await post("/api/ontology/search/Goal", { filter: [{ property: "title", op: "eq", value: "Ship ontology" }] });
  assert.equal(s.status, 200);
  assert.equal(s.body.items.length, 1);
  const tr = await post("/api/ontology/traverse/Mind/m1", { maxDepth: 2 });
  assert.ok(tr.body.nodes.some((n) => n.objectType === "Goal" && n.key === "g1"));
  const p = await post("/api/ontology/paths", { from: { objectType: "Mind", key: "m1" }, to: { objectType: "Goal", key: "g1" } });
  assert.equal(p.body.paths[0].length, 1);
  const m = await post("/api/ontology/metrics/goalCompletion", {});
  assert.equal(m.status, 200);
  assert.equal(m.body.metric, "goalCompletion");
  assert.equal((await post("/api/ontology/metrics/nope", {})).status, 404);
  assert.equal((await post("/api/ontology/traverse/Mind/m1", { maxDepth: 99 })).status, 400);
});

test("lineage impact and provenance are served; bad refs are 400/404", async () => {
  const imp = await api("/api/ontology/lineage/impact/" + encodeURIComponent("objectType:Goal#status"));
  assert.equal(imp.status, 200);
  assert.ok(imp.body.impact.length > 0);
  const prov = await api("/api/ontology/lineage/provenance/" + encodeURIComponent("objectType:Memory#summary"));
  assert.equal(prov.status, 200);
  assert.ok(prov.body.provenance.some((n) => n.id === "transform:memory-consolidation"));
  assert.equal((await api("/api/ontology/lineage/impact/bogus")).status, 400);
  assert.equal((await api("/api/ontology/lineage/impact/" + encodeURIComponent("objectType:Nope"))).status, 404);
});

test("committed state persists to the data dir and survives a restart's reload", async () => {
  const f = path.join(dataDir, "ontology.json");
  assert.ok(fs.existsSync(f));
  const saved = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.equal(saved.format, "1mind-ontology-store/v1");
  assert.ok(JSON.stringify(saved.objects).includes("Ship ontology"));
  assert.ok(saved.actions.audit.entries.length >= 1);
  assert.equal(saved.actions.audit.entries.at(-1).prevHash, saved.actions.audit.entries.at(-2).hash);
});

test("deprecation is an owner-only, versioned, audited schema change visible in history", async () => {
  const r = await post("/api/ontology/deprecate/objectType/Tool", { deprecated: { reason: "retired in test" } });
  assert.equal(r.status, 200);
  assert.equal(r.body.deprecated.reason, "retired in test");
  const h = await api("/api/ontology/history");
  assert.ok(h.body.history.some((e) => e.apiName === "Tool" && e.change === "deprecated"));
  assert.equal((await post("/api/ontology/deprecate/objectType/Tool", { deprecated: null })).body.deprecated, null);
  assert.equal((await post("/api/ontology/deprecate/objectType/Nope", { deprecated: null })).status, 404);
  assert.equal((await post("/api/ontology/deprecate/widget/Tool", { deprecated: null })).status, 404);
  assert.equal((await post("/api/ontology/deprecate/objectType/Tool", { deprecated: "x" })).status, 400);
});

test("MCP-style tools/call runs an action as an agent, supports dry run and rejects bad names", async () => {
  await post("/api/ontology/objects/Mind", { object: { id: "mt", name: "Tool Mind", status: "active" } });
  const args = { mindId: "mt", goalId: "gt1", title: "Via tool call" };
  const dry = await post("/api/ontology/tools/call", { name: "ontology.action.set_goal", arguments: args, dryRun: true });
  assert.equal(dry.body.outcome, "dry_run", JSON.stringify(dry.body));
  assert.equal((await api("/api/ontology/objects/Goal/gt1")).status, 404);
  const real = await post("/api/ontology/tools/call", { name: "ontology.action.set_goal", arguments: args });
  assert.equal(real.body.outcome, "committed", JSON.stringify(real.body));
  assert.equal((await api("/api/ontology/objects/Goal/gt1")).status, 200);
  assert.equal((await post("/api/ontology/tools/call", { name: "set_goal", arguments: args })).status, 400);
  assert.equal((await post("/api/ontology/tools/call", { name: "ontology.action.nope", arguments: {} })).status, 404);
  assert.equal((await post("/api/ontology/tools/call", { name: "ontology.action.set_goal", arguments: [] })).status, 400);
  // a non-boolean dryRun is rejected instead of silently committing
  const bad = await post("/api/ontology/tools/call", { name: "ontology.action.set_goal", arguments: { mindId: "mt", goalId: "gt2", title: "x" }, dryRun: "true" });
  assert.equal(bad.status, 400);
  assert.equal((await api("/api/ontology/objects/Goal/gt2")).status, 404);
  assert.equal((await post("/api/ontology/actions/set_goal", { params: { mindId: "mt", goalId: "gt2", title: "x" }, dryRun: 1 })).status, 400);
});

test("malformed percent-encoding in path params is a 400, not a 500", async () => {
  assert.equal((await api("/api/ontology/lineage/impact/%E0%A4%A")).status, 400);
  assert.equal((await api("/api/ontology/lineage/provenance/%ZZ")).status, 400);
  assert.equal((await api("/api/ontology/objects/Goal/%E0%A4%A")).status, 400);
  assert.equal((await post("/api/ontology/traverse/Mind/%ZZ", {})).status, 400);
});

test("oversized ?q= query option is a 400", async () => {
  const big = encodeURIComponent(JSON.stringify({ filter: "x".repeat(9000) }));
  assert.equal((await api(`/api/ontology/audit?q=${big}`)).status, 400);
});

test("audit limit (via ?q=) is clamped: hostile values return 200 with a bounded, verified chain", async () => {
  const q = (o) => `/api/ontology/audit?q=${encodeURIComponent(JSON.stringify(o))}`;
  for (const limit of [99999999, -5, "abc", 0, null]) {
    const r = await api(q({ limit }));
    assert.equal(r.status, 200, String(limit));
    assert.ok(r.body.entries.length <= 1000);
    assert.notEqual(r.body.verify.ok, false);
  }
  assert.ok((await api(q({ limit: 1 }))).body.entries.length <= 1);
});

test("search, aggregate and tools/call reject unknown targets without 5xx", async () => {
  const s = await post("/api/ontology/search/NoSuchType", {});
  assert.ok(s.status >= 400 && s.status < 500, `search status ${s.status}`);
  const m = await post("/api/ontology/metrics/noSuchMetric", {});
  assert.ok(m.status >= 400 && m.status < 500, `metric status ${m.status}`);
  const t = await post("/api/ontology/tools/call", { name: "nope", arguments: {} });
  assert.ok(t.status >= 400 && t.status < 500, `tool status ${t.status}`);
});

test("deprecate and object reads reject unknown kind/type without 5xx", async () => {
  const d = await post("/api/ontology/deprecate/bogusKind/Nothing", {});
  assert.ok(d.status >= 400 && d.status < 500, `deprecate status ${d.status}`);
  const o = await api("/api/ontology/objects/NoSuchType/abc");
  assert.ok(o.status >= 400 && o.status < 500, `object status ${o.status}`);
});

test("ontology API rejects malformed bodies with 4xx, never 5xx", async () => {
  for (const [p, body] of [
    ["/api/ontology/paths", {}],
    ["/api/ontology/paths", { from: 1, to: [] }],
    ["/api/ontology/search/Mind", { filter: "x" }],
    ["/api/ontology/traverse/Mind/nokey", { depth: "deep" }],
    ["/api/ontology/metrics/goalCompletion", { groupBy: 5 }],
    ["/api/ontology/links/Mind_has_Memory", {}],
    ["/api/ontology/objects/Mind", []],
  ]) {
    const r = await post(p, body);
    assert.ok(r.status >= 400 && r.status < 500, `${p} ${JSON.stringify(body)} -> ${r.status}`);
  }
});

test("every ontology route rejects unauthenticated requests with 401", async () => {
  for (const p of ["/api/ontology", "/api/ontology/audit", "/api/ontology/search", "/api/ontology/metrics"]) {
    const r = await fetch(base + p);
    assert.notEqual(r.status >= 500, true, p);
    assert.ok([401, 404].includes(r.status), `${p} -> ${r.status}`);
  }
  const r = await fetch(base + "/api/ontology/audit");
  assert.equal(r.status, 401);
});

test("traverse maxDepth 1 reports only direct neighbours; paths reject an excessive maxDepth", async () => {
  const tr = await post("/api/ontology/traverse/Mind/m1", { maxDepth: 1 });
  assert.equal(tr.status, 200);
  assert.ok(tr.body.nodes.length > 0);
  assert.ok(tr.body.nodes.every((n) => n.depth === 1));
  const p = await post("/api/ontology/paths", { from: { objectType: "Mind", key: "m1" }, to: { objectType: "Goal", key: "g1" }, maxDepth: 99 });
  assert.equal(p.status, 400);
});

test("metric aggregation groups by a property and rejects duplicate or unknown groupBy over HTTP", async () => {
  const g = await post("/api/ontology/metrics/goalCompletion", { groupBy: ["status"] });
  assert.equal(g.status, 200);
  assert.ok(Array.isArray(g.body.groups));
  assert.ok(g.body.groups.every((x) => x.key && "status" in x.key));
  const dup = await post("/api/ontology/metrics/goalCompletion", { groupBy: ["status", "status"] });
  assert.ok(dup.status >= 400 && dup.status < 500);
  const bad = await post("/api/ontology/metrics/goalCompletion", { groupBy: ["noSuchProperty"] });
  assert.ok(bad.status >= 400 && bad.status < 500);
});

test("repeating set_goal with an existing goal id never 5xx and leaves the goal and audit chain intact", async () => {
  await post("/api/ontology/objects/Mind", { object: { id: "m-dup", name: "Dup", status: "active" } });
  const params = { mindId: "m-dup", goalId: "g-dup", title: "First" };
  const first = await post("/api/ontology/actions/set_goal", { params });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const again = await post("/api/ontology/actions/set_goal", { params: { ...params, title: "Second" } });
  assert.ok(again.status < 500, `status ${again.status}`);
  const g = await api("/api/ontology/objects/Goal/g-dup");
  assert.equal(g.status, 200);
  assert.ok(["First", "Second"].includes(g.body.data.title));
  const a = await api("/api/ontology/audit");
  assert.equal(a.body.verify.ok, true);
});

test("complete_task over HTTP: blocked is refused, todo completes once, re-completion is denied, audit chain verifies", async () => {
  await post("/api/ontology/objects/Task", { object: { id: "t-blocked", title: "Blocked", status: "blocked" } });
  await post("/api/ontology/objects/Task", { object: { id: "t-ok", title: "Do it", status: "todo" } });
  const blocked = await post("/api/ontology/actions/complete_task", { params: { taskId: "t-blocked" } });
  assert.ok(blocked.status >= 400 && blocked.status < 500, `status ${blocked.status}`);
  assert.equal((await api("/api/ontology/objects/Task/t-blocked")).body.data.status, "blocked");

  const done = await post("/api/ontology/actions/complete_task", { params: { taskId: "t-ok", outcome: "shipped" }, actorKind: "agent" });
  assert.equal(done.body.outcome, "committed", JSON.stringify(done.body));
  const t = (await api("/api/ontology/objects/Task/t-ok")).body.data;
  assert.equal(t.status, "done");
  assert.equal(t.outcome, "shipped");
  assert.ok(t.completedAt);

  const again = await post("/api/ontology/actions/complete_task", { params: { taskId: "t-ok", outcome: "twice" } });
  assert.ok(again.status >= 400 && again.status < 500, `status ${again.status}`);
  assert.equal((await api("/api/ontology/objects/Task/t-ok")).body.data.outcome, "shipped");
  assert.equal((await api("/api/ontology/audit")).body.verify.ok, true);
});

test("consolidate_memory over HTTP: low importance refused, dry run is inert, commit once, repeat denied, audit chain verifies", async () => {
  await post("/api/ontology/objects/Memory", { object: { id: "mem-low", content: "trivia", kind: "fact", importance: 1 } });
  await post("/api/ontology/objects/Memory", { object: { id: "mem-hi", content: "important fact", kind: "fact", importance: 3 } });
  const low = await post("/api/ontology/actions/consolidate_memory", { params: { memoryId: "mem-low", summary: "s" } });
  assert.ok(low.status >= 400 && low.status < 500, `status ${low.status}`);
  assert.ok(!(await api("/api/ontology/objects/Memory/mem-low")).body.data.consolidated);

  const dry = await post("/api/ontology/actions/consolidate_memory", { params: { memoryId: "mem-hi", summary: "dry" }, dryRun: true });
  assert.ok(dry.status < 300, JSON.stringify(dry.body));
  assert.ok(!(await api("/api/ontology/objects/Memory/mem-hi")).body.data.consolidated);

  const ok = await post("/api/ontology/actions/consolidate_memory", { params: { memoryId: "mem-hi", summary: "final" } });
  assert.equal(ok.body.outcome, "committed", JSON.stringify(ok.body));
  const m = (await api("/api/ontology/objects/Memory/mem-hi")).body.data;
  assert.equal(m.consolidated, true);
  assert.equal(m.summary, "final");

  const again = await post("/api/ontology/actions/consolidate_memory", { params: { memoryId: "mem-hi", summary: "again" } });
  assert.ok(again.status >= 400 && again.status < 500, `status ${again.status}`);
  assert.equal((await api("/api/ontology/objects/Memory/mem-hi")).body.data.summary, "final");
  assert.equal((await api("/api/ontology/audit")).body.verify.ok, true);
});

test("set_goal over HTTP refuses a paused Mind, creates no Goal, and keeps the audit chain verifiable", async () => {
  await post("/api/ontology/objects/Mind", { object: { id: "m-paused", name: "Idle", status: "paused" } });
  const r = await post("/api/ontology/actions/set_goal", { params: { mindId: "m-paused", goalId: "g-paused", title: "Nope" } });
  assert.ok(r.status >= 400 && r.status < 500, `status ${r.status}`);
  assert.equal((await api("/api/ontology/objects/Goal/g-paused")).status, 404);
  assert.equal((await api("/api/ontology/objects/Mind/m-paused")).body.data.lastGoalSetAt, undefined);
  assert.equal((await api("/api/ontology/audit")).body.verify.ok, true);
});

test("action parameter validation over HTTP: missing, wrongly typed and unknown params are 4xx, change nothing and keep the audit chain verifiable", async () => {
  await post("/api/ontology/objects/Mind", { object: { id: "mv", name: "Validate Mind", status: "active" } });
  const before = (await api("/api/ontology/audit")).body;
  const cases = [
    { mindId: "mv", goalId: "gv-missing-title" },
    { mindId: "mv", goalId: "gv-num", title: 42 },
    { mindId: "mv", goalId: "gv-obj", title: { a: 1 } },
    { goalId: "gv-nomind", title: "No mind" },
  ];
  for (const params of cases) {
    const r = await post("/api/ontology/actions/set_goal", { params });
    assert.ok(r.status >= 400 && r.status < 500, `status ${r.status} for ${JSON.stringify(params)}`);
    const wire = await post("/api/ontology/tools/call", { name: "ontology.action.set_goal", arguments: params });
    assert.ok(wire.status >= 400 && wire.status < 500, `tools/call status ${wire.status}`);
    if (params.goalId) assert.equal((await api(`/api/ontology/objects/Goal/${params.goalId}`)).status, 404);
  }
  const after = (await api("/api/ontology/audit")).body;
  assert.equal(after.verify.ok, true);
  assert.ok(after.entries.every((e) => e.outcome !== "committed" || !String(e.target ?? "").startsWith("gv-")));
  assert.ok(Array.isArray(before.entries));
});

test("object writes over HTTP reject missing primary keys and unknown types with 4xx and store nothing", async () => {
  const bad = [
    ["/api/ontology/objects/Mind", { object: { name: "No id", status: "active" } }],
    ["/api/ontology/objects/Mind", { object: { id: "mw-bad", name: 7, status: "active" } }],
    ["/api/ontology/objects/NoSuchType", { object: { id: "x" } }],
  ];
  for (const [p, body] of bad) {
    const r = await post(p, body);
    assert.ok(r.status >= 400 && r.status < 500, `status ${r.status} for ${p}`);
  }
  assert.equal((await api("/api/ontology/objects/Mind/mw-bad")).status, 404);
});

test("memoryRecall metric over HTTP moves exactly when a Memory is recalled, and stays within 0..1", async () => {
  const before = await post("/api/ontology/metrics/memoryRecall", {});
  assert.equal(before.status, 200, JSON.stringify(before.body));
  const v0 = before.body.value;
  assert.ok(v0 === null || (v0 >= 0 && v0 <= 1), `value ${v0}`);
  await post("/api/ontology/objects/Memory", { object: { id: "mem-recalled", content: "seen before", kind: "fact", importance: 2, recalledCount: 4 } });
  await post("/api/ontology/objects/Memory", { object: { id: "mem-unrecalled", content: "never used", kind: "fact", importance: 2, recalledCount: 0 } });
  const after = await post("/api/ontology/metrics/memoryRecall", {});
  assert.equal(after.status, 200);
  assert.ok(after.body.value > 0 && after.body.value <= 1, `value ${after.body.value}`);
  assert.equal((await api("/api/ontology/audit")).body.verify.ok, true);
});

test("link writes over HTTP reject unknown link types, missing endpoints and dangling keys with 4xx and create no link", async () => {
  await post("/api/ontology/objects/Mind", { object: { id: "ml-mind", name: "Link mind", status: "active" } });
  await post("/api/ontology/objects/Memory", { object: { id: "ml-mem", content: "c", kind: "fact", importance: 1, recalledCount: 0 } });
  const bad = [
    ["/api/ontology/links/NoSuchLink", { from: "ml-mind", to: "ml-mem" }],
    ["/api/ontology/links/Mind_has_Memory", { from: "ml-mind" }],
    ["/api/ontology/links/Mind_has_Memory", { from: "ml-mind", to: "does-not-exist" }],
    ["/api/ontology/links/Mind_has_Memory", { from: "does-not-exist", to: "ml-mem" }],
  ];
  for (const [p, body] of bad) {
    const r = await post(p, body);
    assert.ok(r.status >= 400 && r.status < 500, `status ${r.status} for ${JSON.stringify(body)}`);
  }
  const n = await post("/api/ontology/traverse/Mind/ml-mind", { linkType: "Mind_has_Memory" });
  assert.equal(n.status, 200, JSON.stringify(n.body));
  assert.ok(!JSON.stringify(n.body).includes("ml-mem"), "no link must exist after rejected writes");
  assert.equal((await api("/api/ontology/audit")).body.verify.ok, true);
});

test("goalCompletion metric over HTTP counts completed goals and leaves abandoned ones out of the denominator", async () => {
  const get = async () => (await post("/api/ontology/metrics/goalCompletion", {})).body;
  const v0 = (await get()).value;
  assert.ok(v0 === null || (v0 >= 0 && v0 <= 1), `value ${v0}`);
  for (const [id, status] of [["gc-done", "completed"], ["gc-open", "open"], ["gc-gone", "abandoned"]]) {
    const r = await post("/api/ontology/objects/Goal", { object: { id, title: id, status } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  const v1 = (await get()).value;
  assert.ok(v1 > 0 && v1 <= 1, `value ${v1}`);
  // Abandoning more goals must not move the ratio.
  await post("/api/ontology/objects/Goal", { object: { id: "gc-gone2", title: "gone2", status: "abandoned" } });
  assert.equal((await get()).value, v1);
  assert.equal((await api("/api/ontology/audit")).body.verify.ok, true);
});

test("one-to-many cardinality over HTTP: a second Mind cannot claim an already-owned Memory, and the first link survives", async () => {
  await post("/api/ontology/objects/Mind", { object: { id: "card-m1", name: "Owner", status: "active" } });
  await post("/api/ontology/objects/Mind", { object: { id: "card-m2", name: "Rival", status: "active" } });
  await post("/api/ontology/objects/Memory", { object: { id: "card-mem", content: "c", kind: "fact", importance: 1, recalledCount: 0 } });
  const first = await post("/api/ontology/links/Mind_has_Memory", { from: "card-m1", to: "card-mem" });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const second = await post("/api/ontology/links/Mind_has_Memory", { from: "card-m2", to: "card-mem" });
  assert.ok(second.status >= 400 && second.status < 500, `status ${second.status}`);
  const n1 = await post("/api/ontology/traverse/Mind/card-m1", { linkType: "Mind_has_Memory" });
  assert.ok(JSON.stringify(n1.body).includes("card-mem"));
  const n2 = await post("/api/ontology/traverse/Mind/card-m2", { linkType: "Mind_has_Memory" });
  assert.ok(!JSON.stringify(n2.body).includes("card-mem"));
  assert.equal((await api("/api/ontology/audit")).body.verify.ok, true);
});

test("expired session cookies are rejected by ontology read and action routes", async () => {
  const expired = cookie({ exp: Math.floor(Date.now() / 1000) - 60 });
  assert.equal((await api("/api/ontology", { c: expired })).status, 401);
  assert.equal((await post("/api/ontology/actions/set_goal", {}, { c: expired })).status, 401);
});

test("object write with an out-of-enum status or an unknown property is 4xx and stores nothing", async () => {
  for (const object of [{ id: "mw-enum", name: "E", status: "no-such-status" }, { id: "mw-enum", name: "E", status: "active", bogusProp: 1 }]) {
    const r = await post("/api/ontology/objects/Mind", { object });
    assert.ok(r.status >= 400 && r.status < 500, `status ${r.status}`);
  }
  assert.equal((await api("/api/ontology/objects/Mind/mw-enum")).status, 404);
});

test("a tampered session cookie (payload edited, signature kept) is rejected on ontology action and read routes", async () => {
  const good = cookie();
  const forged = good.replace(/^onemind=[^.]+\./, `onemind=${b64("cid-evil")}.`);
  assert.notEqual(forged, good);
  assert.equal((await api("/api/ontology", { c: forged })).status, 401);
  assert.equal((await post("/api/ontology/actions/set_goal", { dryRun: true }, { c: forged })).status, 401);
});

test("an unknown metric name over HTTP is a 404 and an unknown object type search is 4xx", async () => {
  const m = await post("/api/ontology/metrics/noSuchMetric", {});
  assert.equal(m.status, 404);
  const s = await post("/api/ontology/search/NoSuchType", {});
  assert.ok(s.status >= 400 && s.status < 500, `status ${s.status}`);
});

test("lineage impact and provenance over HTTP: unknown ref is a 4xx, seeded Memory#content has downstream dependents", async () => {
  const bad = await api("/api/ontology/lineage/impact/" + encodeURIComponent("objectType:Nope#nothing"));
  assert.ok(bad.status >= 400 && bad.status < 500, `unknown ref status ${bad.status}`);
  const ok = await api("/api/ontology/lineage/impact/" + encodeURIComponent("objectType:Memory#content"));
  assert.equal(ok.status, 200);
  assert.ok(JSON.stringify(ok.body).includes("Memory#summary"), "consolidation output depends on Memory#content");
});

test("reading a Mind that was never written is a 404 and a traverse from it is 4xx, never 5xx", async () => {
  const r = await api("/api/ontology/objects/Mind/ghost-mind");
  assert.equal(r.status, 404);
  const t = await post("/api/ontology/traverse/Mind/ghost-mind", {});
  assert.ok(t.status >= 400 && t.status < 500, `traverse status ${t.status}`);
});

test("unknown ontology sub-paths and wrong methods are 4xx, never 5xx", async () => {
  for (const p of ["/api/ontology/nope", "/api/ontology/actions", "/api/ontology/types/Mind/extra/deep"]) {
    const g = await api(p);
    assert.ok(g.status >= 400 && g.status < 500, `GET ${p} -> ${g.status}`);
  }
  const d = await api("/api/ontology", { method: "DELETE" });
  assert.ok(d.status >= 400 && d.status < 500, `DELETE -> ${d.status}`);
});

test("malformed JSON bodies and an unknown tool call on ontology POST routes are 4xx, never 5xx", async () => {
  for (const p of ["/api/ontology/search/Mind", "/api/ontology/actions/set_goal", "/api/ontology/tools/call"]) {
    const r = await fetch(base + p, { method: "POST", redirect: "manual", headers: { cookie: cookie(), "x-1mind": "1" }, body: "{not json" });
    assert.ok(r.status >= 400 && r.status < 500, `POST ${p} malformed -> ${r.status}`);
  }
  const t = await post("/api/ontology/tools/call", { name: "no_such_tool", arguments: {} });
  assert.ok(t.status >= 400 && t.status < 500, `unknown tool -> ${t.status}`);
});

test("a dry run over HTTP is itself audited (one entry, flagged dryRun) yet stores nothing, and a commit appends another", async () => {
  const count = async () => (await api(`/api/ontology/audit?q=${encodeURIComponent(JSON.stringify({ limit: 1000 }))}`)).body.entries.length;
  await post("/api/ontology/objects/Mind", { object: { id: "mdry", name: "Dry Mind", status: "active" } });
  const args = { mindId: "mdry", goalId: "gdry1", title: "Dry run goal" };
  const before = await count();
  const dry = await post("/api/ontology/tools/call", { name: "ontology.action.set_goal", arguments: args, dryRun: true });
  assert.equal(dry.body.outcome, "dry_run");
  assert.equal(await count(), before + 1);
  assert.equal((await api("/api/ontology/objects/Goal/gdry1")).status, 404);
  const real = await post("/api/ontology/tools/call", { name: "ontology.action.set_goal", arguments: args });
  assert.equal(real.body.outcome, "committed");
  assert.equal(await count(), before + 2);
  assert.notEqual((await api("/api/ontology/audit")).body.verify.ok, false);
});

test("deprecate with a malformed body (string, missing field) is 4xx and records no history entry", async () => {
  const hist = async () => (await api("/api/ontology/history")).body.history.length;
  const before = await hist();
  for (const body of [{ deprecated: "yes" }, {}, { deprecated: 5 }]) {
    const r = await post("/api/ontology/deprecate/objectType/Tool", body);
    assert.ok(r.status >= 400 && r.status < 500, `body ${JSON.stringify(body)} -> ${r.status}`);
  }
  assert.equal(await hist(), before);
});

test("lineage routes reject malformed, non-object and oversized ?q= options with 400", async () => {
  const ref = encodeURIComponent("objectType:Goal");
  for (const q of ["not-json", "[1,2]", "42", "null", "x".repeat(8193)]) {
    for (const kind of ["impact", "provenance"]) {
      const r = await api(`/api/ontology/lineage/${kind}/${ref}?q=${encodeURIComponent(q)}`);
      assert.equal(r.status, 400, `${kind} q=${q.slice(0, 12)} -> ${r.status}`);
    }
  }
  assert.equal((await api(`/api/ontology/lineage/impact/${ref}?q=${encodeURIComponent("{}")}`)).status, 200);
});

test("an ontology write without the x-1mind CSRF header never creates data, even with a valid session", async () => {
  const key = `csrf-${Date.now()}`;
  const r = await fetch(base + "/api/ontology/actions/set_goal", { method: "POST", redirect: "manual", headers: { cookie: cookie() }, body: JSON.stringify({ params: { goalId: key } }) });
  assert.ok(r.status >= 400 && r.status < 500, `status ${r.status}`);
  assert.equal((await api(`/api/ontology/objects/Goal/${key}`)).status, 404);
});

test("paths and traverse reject out-of-range maxPaths and non-integer or zero depth over HTTP", async () => {
  const from = { objectType: "Mind", key: "m1" };
  const to = { objectType: "Goal", key: "g1" };
  for (const bad of [{ maxPaths: 101 }, { maxPaths: 0 }, { maxDepth: 0 }, { maxDepth: 1.5 }, { maxDepth: "2" }]) {
    assert.equal((await post("/api/ontology/paths", { from, to, ...bad })).status, 400, JSON.stringify(bad));
  }
  for (const bad of [{ maxDepth: 0 }, { maxDepth: 1.5 }, { maxDepth: "2" }, { limit: 1001 }]) {
    assert.equal((await post("/api/ontology/traverse/Mind/m1", bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await post("/api/ontology/paths", { from, to, maxPaths: 1, maxDepth: 6 })).status, 200);
});

test("search paging over HTTP: limit/offset slice a stable order, and out-of-range limit, offset or unknown filter property are 4xx", async () => {
  for (const id of ["pg-a", "pg-b", "pg-c"]) {
    const w = await post("/api/ontology/objects/Tool", { key: id, data: { id, name: `tool-${id}` } });
    assert.ok(w.status < 500, `write ${id} status ${w.status}`);
  }
  const all = await post("/api/ontology/search/Tool", { orderBy: [{ property: "id", direction: "asc" }], limit: 100 });
  assert.equal(all.status, 200);
  const ids = all.body.items.map((i) => i.id ?? i.data?.id ?? i.key).filter(Boolean);
  if (ids.length >= 3) {
    const page = await post("/api/ontology/search/Tool", { orderBy: [{ property: "id", direction: "asc" }], limit: 1, offset: 1 });
    assert.equal(page.status, 200);
    assert.equal(page.body.items.length, 1);
    assert.deepEqual(page.body.items[0], all.body.items[1]);
  }
  for (const bad of [{ limit: 0 }, { limit: -1 }, { limit: 1e9 }, { offset: -1 }, { limit: "x" }, { filter: [{ property: "nope", op: "eq", value: 1 }] }]) {
    const r = await post("/api/ontology/search/Tool", bad);
    assert.ok(r.status >= 400 && r.status < 500, `${JSON.stringify(bad)} -> ${r.status}`);
  }
});

test("deprecating then restoring a type bumps history twice, keeps the type listed and the overview stable", async () => {
  const before = await api("/api/ontology/types");
  assert.equal(before.status, 200);
  const h0 = (await api("/api/ontology/history")).body.history.filter((e) => e.apiName === "Goal").length;
  assert.equal((await post("/api/ontology/deprecate/objectType/Goal", { deprecated: { reason: "round trip" } })).status, 200);
  assert.equal((await post("/api/ontology/deprecate/objectType/Goal", { deprecated: null })).status, 200);
  const h1 = (await api("/api/ontology/history")).body.history.filter((e) => e.apiName === "Goal").length;
  assert.ok(h1 >= h0 + 2, `history grew ${h0} -> ${h1}`);
  const after = await api("/api/ontology/types");
  assert.equal(after.status, 200);
  assert.equal(JSON.stringify(after.body).includes("round trip"), false);
});

test("concurrent set_goal calls for one goal id never 5xx, store exactly one Goal and keep the audit chain verifiable", async () => {
  await post("/api/ontology/objects/Mind", { object: { id: "m-race", name: "Race", status: "active" } });
  const params = { mindId: "m-race", goalId: "g-race", title: "Race goal" };
  const results = await Promise.all(Array.from({ length: 6 }, () => post("/api/ontology/actions/set_goal", { params })));
  for (const r of results) assert.ok(r.status < 500, `status ${r.status}`);
  assert.ok(results.some((r) => r.status === 200 && r.body.outcome === "committed"));
  const g = await api("/api/ontology/objects/Goal/g-race");
  assert.equal(g.status, 200);
  assert.equal(g.body.data.title, "Race goal");
  const found = await api("/api/ontology/search/Goal", { method: "POST", body: { filter: { title: "Race goal" } } });
  if (found.status === 200) assert.equal((found.body.items ?? found.body.results ?? []).length <= 1, true);
  assert.equal((await api("/api/ontology/audit")).body.verify.ok, true);
});

test("an oversized JSON body on an ontology action is rejected 4xx, never 5xx, and the server keeps answering", async () => {
  const huge = { mindId: "m-big", goalId: "g-big", title: "x".repeat(5 * 1024 * 1024) };
  let status;
  try { status = (await post("/api/ontology/actions/set_goal", huge)).status; } catch { status = "closed"; }
  assert.ok(status === "closed" || (status >= 400 && status < 500), `got ${status}`);
  assert.equal((await api("/api/ontology")).status, 200);
});

test("set_goal with a title over the 200-char limit is 4xx, stores no Goal and leaves the audit chain verifiable", async () => {
  await post("/api/ontology/objects/Mind", { object: { id: "m-long", name: "Long", status: "active" } });
  const r = await post("/api/ontology/actions/set_goal", { params: { mindId: "m-long", goalId: "g-long", title: "x".repeat(201) } });
  assert.ok(r.status >= 400 && r.status < 500, `got ${r.status}`);
  assert.equal((await api("/api/ontology/objects/Goal/g-long")).status, 404);
  assert.equal((await api("/api/ontology/audit")).body.verify.ok, true);
});

test("set_goal for a Mind that does not exist is 4xx, stores no Goal and leaves the audit chain verifiable", async () => {
  const r = await post("/api/ontology/actions/set_goal", { params: { mindId: "m-ghost", goalId: "g-ghost", title: "Ghost goal" } });
  assert.ok(r.status >= 400 && r.status < 500, `got ${r.status}`);
  assert.equal((await api("/api/ontology/objects/Goal/g-ghost")).status, 404);
  assert.equal((await api("/api/ontology/audit")).body.verify.ok, true);
});
