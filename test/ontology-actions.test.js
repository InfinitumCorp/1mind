import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  OntologyRegistry, OntologyError, OntologyObjects, OntologyActions, OntologyAuditLog, OntologyLineage,
  saveOntology, loadOntology,
} from "../src/lib/ontology.js";
import { readAudit } from "../src/lib/store.js";
import { DATA } from "../src/config.js";

function clock() {
  let t = Date.parse("2026-12-20T00:00:00Z");
  return () => new Date((t += 1000));
}

const owner = { id: "william", roles: ["owner"] };
const agent = { id: "agent-7", roles: ["agent"], attributes: { mind: "m1" } };

function setup() {
  const r = new OntologyRegistry({ now: clock() });
  r.registerObjectType({ apiName: "Mind", primaryKey: "id", properties: { id: "string", name: { type: "string", required: true } } });
  r.registerObjectType({
    apiName: "Goal", primaryKey: "id",
    properties: { id: "string", mind: { type: "string", required: true }, title: { type: "string", required: true }, status: { type: "enum", values: ["open", "done"], required: true }, setBy: "string", setAt: "timestamp" },
  });
  r.registerObjectType({
    apiName: "Task", primaryKey: "id",
    properties: { id: "string", mind: { type: "string", required: true }, done: { type: "boolean", required: true }, doneAt: "timestamp", secret: "string" },
  });
  r.registerObjectType({
    apiName: "Memory", primaryKey: "id",
    properties: { id: "string", mind: { type: "string", required: true }, consolidated: "boolean", strength: "number" },
  });
  r.registerLinkType({ apiName: "pursues", from: "Mind", to: "Goal", cardinality: "one-to-many" });
  r.registerLinkType({ apiName: "decomposedInto", from: "Goal", to: "Task", cardinality: "one-to-many" });
  const s = new OntologyObjects(r);
  s.put("Mind", { id: "m1", name: "Ada" });
  s.put("Mind", { id: "m2", name: "Bob" });
  s.put("Task", { id: "t1", mind: "m1", done: false, secret: "x" });
  s.put("Task", { id: "t2", mind: "m2", done: false });
  s.put("Memory", { id: "mem1", mind: "m1", strength: 0.4 });
  const a = new OntologyActions(r, s);
  a.register({
    apiName: "set_goal", objectType: "Goal", description: "Give a Mind a new goal",
    parameters: { goalId: { type: "string", required: true }, mind: { type: "string", required: true }, title: { type: "string", required: true, maxLength: 200 } },
    policy: { roles: ["owner", "agent"], actor: [{ attribute: "id", op: "ne", value: "banned" }], columns: ["id", "mind", "title", "status", "setBy", "setAt"] },
    effects: [
      { op: "create", objectType: "Goal", values: { id: { param: "goalId" }, mind: { param: "mind" }, title: { param: "title" }, status: "open", setBy: { actor: "id" }, setAt: { now: true } } },
      { op: "link", linkType: "pursues", from: { param: "mind" }, to: { param: "goalId" } },
    ],
  });
  a.register({
    apiName: "complete_task", objectType: "Task", target: "taskId", description: "Mark a task done",
    parameters: { taskId: "string" },
    preconditions: [{ property: "done", op: "eq", value: false, message: "task is already done" }],
    policy: { roles: ["owner", "agent"], columns: ["done", "doneAt"] },
    effects: [{ op: "patch", values: { done: true, doneAt: { now: true } } }],
  });
  a.register({
    apiName: "consolidate_memory", objectType: "Memory", target: "memoryId",
    parameters: { memoryId: "string", strength: { type: "number", required: true } },
    // ABAC row-level: agents only touch memories of the Mind they act for.
    policy: { roles: ["agent"], row: [{ property: "mind", op: "eq", value: { actor: "mind" } }], columns: ["consolidated", "strength"] },
    effects: [{ op: "patch", values: { consolidated: true, strength: { param: "strength" } } }],
  });
  return { r, s, a };
}

test("action type definitions are validated on registration and versioned", () => {
  const { a } = setup();
  const bad = (def) => assert.throws(() => a.register(def), (e) => e instanceof OntologyError && e.code === "invalid_definition");
  bad({ apiName: "x", objectType: "Nope", effects: [{ op: "patch", values: { a: 1 } }] });
  bad({ apiName: "x", objectType: "Task", parameters: { k: "wat" }, effects: [{ op: "create", objectType: "Task", values: { id: { param: "k" } } }] });
  bad({ apiName: "x", objectType: "Task", effects: [{ op: "patch", values: { done: true } }] }); // patch without target
  bad({ apiName: "x", objectType: "Task", parameters: { k: "string" }, target: "k", effects: [{ op: "patch", values: { nope: 1 } }] });
  bad({ apiName: "x", objectType: "Task", parameters: { k: "string" }, target: "k", effects: [{ op: "patch", values: { done: { param: "missing" } } }] });
  bad({ apiName: "x", objectType: "Task", parameters: { k: "integer" }, target: "k", effects: [{ op: "patch", values: { done: true } }] }); // pk type
  bad({ apiName: "x", objectType: "Task", parameters: { k: "string" }, target: "k", policy: { columns: ["Task.nope"] }, effects: [{ op: "patch", values: { done: true } }] });
  bad({ apiName: "x", objectType: "Task", effects: [{ op: "link", linkType: "nope", from: "a", to: "b" }] });
  assert.equal(a.get("complete_task").version, 1);
  const again = a.register({ ...a.get("complete_task"), description: "Mark a task as done" });
  assert.equal(again.version, 2);
  assert.equal(a.register(a.get("complete_task")).version, 2, "identical re-registration keeps the version");
  const tools = a.toolDescriptors();
  const sg = tools.find((t) => t.name === "ontology.action.set_goal");
  assert.deepEqual(sg.inputSchema.required, ["goalId", "mind", "title"]);
  assert.deepEqual(sg.inputSchema.properties.title, { type: "string", maxLength: 200 });
});

test("run commits declarative effects atomically, with typed parameter validation", () => {
  const { s, a } = setup();
  const res = a.run("set_goal", { goalId: "g1", mind: "m1", title: "Ship ontology" }, owner);
  assert.equal(res.outcome, "committed");
  assert.equal(res.ok, true);
  const g = s.get("Goal", "g1").data;
  assert.equal(g.status, "open");
  assert.equal(g.setBy, "william");
  assert.match(g.setAt, /^2026-12-20T/);
  assert.deepEqual(s.neighbours("Mind", "m1", { linkType: "pursues" }).map((n) => n.key), ["g1"]);
  assert.deepEqual(res.plan.map((p) => p.op), ["create", "link"]);

  const badParams = a.run("set_goal", { goalId: "g2", mind: "m1", title: 5, extra: 1 }, owner);
  assert.equal(badParams.outcome, "failed");
  assert.equal(badParams.error.code, "invalid_params");
  assert.ok(badParams.error.details.some((d) => /title must be a string/.test(d)));
  assert.ok(badParams.error.details.some((d) => /unknown parameter extra/.test(d)));

  // second effect fails (Mind m9 missing) -> the created Goal is rolled back
  const partial = a.run("set_goal", { goalId: "g3", mind: "m9", title: "x" }, owner);
  assert.equal(partial.outcome, "failed");
  assert.equal(partial.error.code, "not_found");
  assert.equal(s.has("Goal", "g3"), false, "rolled back");

  const dup = a.run("set_goal", { goalId: "g1", mind: "m1", title: "again" }, owner);
  assert.equal(dup.error.code, "conflict");
  assert.equal(s.get("Goal", "g1").data.title, "Ship ontology");
  assert.throws(() => a.run("nope", {}, owner), (e) => e.code === "unknown_action");
  assert.throws(() => a.run("set_goal", {}, { roles: [] }), (e) => e.code === "invalid_actor");
});

test("preconditions and dry-run: plan is returned but nothing is committed", () => {
  const { s, a } = setup();
  const dry = a.run("complete_task", { taskId: "t1" }, agent, { dryRun: true });
  assert.equal(dry.outcome, "dry_run");
  assert.equal(dry.ok, true);
  assert.equal(dry.plan[0].before.done, false);
  assert.equal(dry.plan[0].after.done, true);
  assert.equal(s.get("Task", "t1").data.done, false, "dry run left the store unchanged");
  assert.equal(s.get("Task", "t1").version, 1);

  // dry run of a create that would violate nothing also leaves no trace, including links
  a.run("set_goal", { goalId: "g9", mind: "m2", title: "x" }, owner, { dryRun: true });
  assert.equal(s.has("Goal", "g9"), false);
  assert.equal(s.listLinks("pursues").length, 0);

  assert.equal(a.run("complete_task", { taskId: "t1" }, agent).outcome, "committed");
  const again = a.run("complete_task", { taskId: "t1" }, agent);
  assert.equal(again.outcome, "failed");
  assert.equal(again.error.code, "precondition_failed");
  assert.equal(again.error.message, "task is already done");
  // dry runs report failures too
  assert.equal(a.run("complete_task", { taskId: "t1" }, agent, { dryRun: true }).error.code, "precondition_failed");
  assert.equal(a.run("complete_task", { taskId: "nope" }, agent).error.code, "not_found");
});

test("RBAC, ABAC actor, row- and column-level policies deny and are audited", () => {
  const { s, a } = setup();
  const nobody = { id: "guest", roles: ["viewer"] };
  const r1 = a.run("complete_task", { taskId: "t1" }, nobody);
  assert.equal(r1.outcome, "denied");
  assert.equal(r1.ok, false);
  assert.equal(r1.error.code, "policy_denied");
  assert.equal(s.get("Task", "t1").data.done, false);

  assert.equal(a.run("set_goal", { goalId: "g1", mind: "m1", title: "x" }, { id: "banned", roles: ["owner"] }).outcome, "denied");

  // row-level: agent acting for m1 cannot consolidate m2's memory (and owner lacks the agent role)
  s.put("Memory", { id: "mem2", mind: "m2" });
  assert.equal(a.run("consolidate_memory", { memoryId: "mem2", strength: 0.9 }, agent).outcome, "denied");
  assert.equal(a.run("consolidate_memory", { memoryId: "mem1", strength: 0.9 }, owner).outcome, "denied");
  const ok = a.run("consolidate_memory", { memoryId: "mem1", strength: 0.9 }, agent);
  assert.equal(ok.outcome, "committed");
  assert.deepEqual(s.get("Memory", "mem1").data, { id: "mem1", mind: "m1", strength: 0.9, consolidated: true });

  // column-level: an action whose effects write outside policy.columns is denied at run time
  a.register({
    apiName: "leak", objectType: "Task", target: "taskId", parameters: { taskId: "string", v: "string" },
    policy: { columns: ["done"] }, effects: [{ op: "patch", values: { secret: { param: "v" } } }],
  });
  const leak = a.run("leak", { taskId: "t2", v: "y" }, owner);
  assert.equal(leak.outcome, "denied");
  assert.deepEqual(leak.error.details, ["Task.secret"]);
  assert.equal(s.get("Task", "t2").data.secret, undefined);

  const denied = a.audit.entries({ outcome: "denied" });
  assert.equal(denied.length, 5);
  assert.ok(denied.every((e) => e.error.code === "policy_denied"));
  // mirrored to the repo's audit log
  const mirrored = readAudit(500).filter((e) => e.action === "ontology.action.denied" && e.ontologyAction === "leak");
  assert.ok(mirrored.length >= 1);
});

test("audit log is append-only, hash-chained, frozen and tamper-evident", () => {
  const { a } = setup();
  a.run("set_goal", { goalId: "g1", mind: "m1", title: "a" }, owner);
  a.run("complete_task", { taskId: "t1" }, agent, { dryRun: true });
  a.run("complete_task", { taskId: "t1" }, { id: "x", roles: [] });
  const log = a.audit;
  assert.equal(log.length, 3);
  assert.deepEqual(log.verify(), { ok: true });
  const all = log.entries();
  assert.deepEqual(all.map((e) => e.outcome), ["committed", "dry_run", "denied"]);
  assert.equal(all[0].prevHash, "0".repeat(64));
  assert.equal(all[1].prevHash, all[0].hash);
  assert.equal(all[2].prevHash, all[1].hash);
  assert.equal(log.head, all[2].hash);
  // copies only: mutating a returned entry does not touch the log
  all[0].outcome = "forged";
  assert.equal(log.entries()[0].outcome, "committed");
  assert.deepEqual(log.verify(), { ok: true });
  assert.deepEqual(log.entries({ limit: 1 }).map((e) => e.seq), [3]);
  assert.deepEqual(log.entries({ limit: 0 }), []);
  assert.deepEqual(log.entries({ actor: "agent-7" }).map((e) => e.seq), [2]);

  const json = log.toJSON();
  assert.equal(OntologyAuditLog.fromJSON(json).verify().ok, true);
  const edited = structuredClone(json);
  edited.entries[1].outcome = "committed";
  assert.throws(() => OntologyAuditLog.fromJSON(edited), (e) => e.code === "audit_tampered" && /entry 2/.test(e.message));
  const dropped = structuredClone(json);
  dropped.entries.splice(1, 1);
  assert.throws(() => OntologyAuditLog.fromJSON(dropped), (e) => e.code === "audit_tampered");
  const rehashed = structuredClone(json); // editing and re-hashing one entry still breaks the next link
  rehashed.entries[0].actor.id = "mallory";
  rehashed.entries[0].hash = OntologyAuditLog.hashOf(rehashed.entries[0]);
  assert.throws(() => OntologyAuditLog.fromJSON(rehashed), (e) => e.code === "audit_tampered" && /entry 2/.test(e.message));
});

test("actions and audit persist with the ontology; lineage records what actions write", () => {
  const { r, s, a } = setup();
  a.run("set_goal", { goalId: "g1", mind: "m1", title: "persist" }, owner);
  const lin = new OntologyLineage(r);
  lin.addNode({ kind: "consumer", name: "goalDashboard" });
  lin.addEdge("objectType:Goal#status", "consumer:goalDashboard");
  a.syncLineage(lin);
  const hit = lin.impact("action:set_goal").map((x) => x.id);
  assert.ok(hit.includes("objectType:Goal#status"));
  assert.ok(hit.includes("consumer:goalDashboard"));
  assert.ok(hit.includes("linkType:pursues"));

  saveOntology(r, s, "ontology-actions-test", { lineage: lin, actions: a });
  const back = loadOntology("ontology-actions-test");
  assert.deepEqual(back.actions.list(), a.list());
  assert.equal(back.actions.audit.length, 1);
  assert.equal(back.actions.audit.head, a.audit.head);
  // the restored actions keep working and keep extending the same chain
  assert.equal(back.actions.run("complete_task", { taskId: "t1" }, agent).outcome, "committed");
  assert.equal(back.objects.get("Task", "t1").data.done, true);
  assert.equal(back.actions.audit.entries()[1].prevHash, a.audit.head);

  // tampering with the persisted audit refuses the load
  const file = path.join(DATA, "ontology-actions-test.json");
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.ok(raw.actions, "actions persisted");
  raw.actions.audit.entries[0].actor.id = "mallory";
  fs.writeFileSync(file, JSON.stringify(raw));
  assert.throws(() => loadOntology("ontology-actions-test"), (e) => e.code === "audit_tampered");
  // a store saved without actions still loads, with an empty action set
  saveOntology(r, s, "ontology-actions-test2");
  assert.deepEqual(loadOntology("ontology-actions-test2").actions.list(), []);
});

test("audit log snapshot loader rejects malformed snapshots and reordered entries", () => {
  for (const bad of [null, {}, { format: "other", entries: [] }, { format: "1mind-ontology-audit/v1", entries: "x" }]) {
    assert.throws(() => OntologyAuditLog.fromJSON(bad), (e) => e.code === "invalid_snapshot");
  }
  assert.equal(OntologyAuditLog.fromJSON({ format: "1mind-ontology-audit/v1", entries: [] }).verify().ok, true);
  assert.equal(OntologyAuditLog.verifyEntries([null]).ok, false);
});
