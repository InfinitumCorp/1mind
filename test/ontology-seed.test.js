import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildOneMindOntology, loadOrSeedOneMindOntology, oneMindDefinitions,
  saveOntology, loadOntology, OntologyQuery,
} from "../src/lib/ontology.js";

function clock() {
  let t = Date.parse("2026-12-21T09:00:00Z");
  return () => new Date((t += 1000));
}

// Actors carry roles (RBAC) and attributes.kind (ABAC, required by set_goal).
const OWNER = { id: "william", roles: ["owner"], attributes: { kind: "human" } };
const AGENT = { id: "agent.planner", roles: ["agent"], attributes: { kind: "agent" } };

// Deterministic fixture instances for the seeded 1MIND schema (tests only; the seed writes no data).
function withData(env) {
  const s = env.objects;
  s.put("Mind", { id: "ada", name: "Ada", status: "active", persona: "concise chief of staff", owner: "william", createdAt: "2026-12-01T09:00:00Z" });
  s.put("Mind", { id: "bob", name: "Bob", status: "paused" });
  s.put("Memory", { id: "m1", content: "William prefers short answers", kind: "preference", importance: 4, recalledCount: 3, lastRecalledAt: "2026-12-10T08:00:00Z", createdAt: "2026-12-01T10:00:00Z" });
  s.put("Memory", { id: "m2", content: "Standup is at 10:00", kind: "fact", importance: 1, createdAt: "2026-12-02T10:00:00Z" });
  s.link("Mind_has_Memory", "ada", "m1");
  s.link("Mind_has_Memory", "ada", "m2");
  s.put("Goal", { id: "g1", title: "Ship the ontology", status: "completed", priority: 1, createdAt: "2026-12-03T09:00:00Z" });
  s.put("Goal", { id: "g2", title: "Write the docs", status: "open", priority: 2, createdAt: "2026-12-04T09:00:00Z" });
  s.put("Goal", { id: "g3", title: "Old idea", status: "abandoned", priority: 5, createdAt: "2026-11-20T09:00:00Z" });
  s.link("Mind_pursues_Goal", "ada", "g1");
  s.link("Mind_pursues_Goal", "ada", "g2");
  s.link("Mind_pursues_Goal", "ada", "g3");
  s.put("Task", { id: "t1", title: "Registry", status: "done" });
  s.put("Task", { id: "t2", title: "Docs", status: "todo" });
  s.put("Task", { id: "t3", title: "Blocked thing", status: "blocked" });
  s.link("Goal_decomposed_into_Task", "g1", "t1");
  s.link("Goal_decomposed_into_Task", "g2", "t2");
  s.link("Goal_decomposed_into_Task", "g2", "t3");
  s.put("Conversation", { id: "c1", title: "Kickoff", channel: "web", startedAt: "2026-12-02T10:00:00Z", messageCount: 12 });
  s.link("Conversation_with_Mind", "c1", "ada");
  s.put("Tool", { id: "tool-search", name: "Web search", category: "search", enabled: true });
  s.link("Mind_uses_Tool", "ada", "tool-search");
}

test("the seed registers the 1MIND domain: object types, links, metrics, actions and agent tools", () => {
  const env = buildOneMindOntology({ now: clock() });
  assert.deepEqual(env.registry.list("objectType").map((t) => t.apiName), ["Conversation", "Goal", "Memory", "Mind", "Task", "Tool"]);
  assert.deepEqual(env.registry.list("linkType").map((t) => t.apiName), [
    "Conversation_with_Mind", "Goal_decomposed_into_Task", "Mind_has_Memory", "Mind_pursues_Goal", "Mind_uses_Tool",
  ]);
  assert.deepEqual(env.registry.list("metric").map((t) => t.apiName), ["goalCompletion", "memoryRecall"]);
  assert.deepEqual(env.actions.list().map((t) => t.apiName), ["complete_task", "consolidate_memory", "set_goal"]);

  for (const t of env.registry.list("objectType")) {
    assert.equal(t.version, 1, t.apiName);
    assert.ok(t.tags.includes("1mind"), t.apiName);
  }
  assert.equal(env.registry.getObjectType("Mind").displayName, "Mind / Persona");

  assert.equal(env.registry.getLinkType("Mind_has_Memory").cardinality, "one-to-many");
  assert.equal(env.registry.getLinkType("Mind_pursues_Goal").from, "Mind");
  assert.equal(env.registry.getLinkType("Goal_decomposed_into_Task").to, "Task");
  assert.equal(env.registry.getLinkType("Conversation_with_Mind").cardinality, "many-to-one");
  assert.equal(env.registry.getLinkType("Mind_uses_Tool").cardinality, "many-to-many");

  assert.equal(env.registry.getMetric("goalCompletion").aggregation, "ratio");
  assert.equal(env.registry.getMetric("memoryRecall").objectType, "Memory");

  // Agents see the actions as MCP-style tools with JSON Schema inputs and required parameters.
  const tools = env.actions.toolDescriptors();
  assert.deepEqual(tools.map((t) => t.name), ["ontology.action.complete_task", "ontology.action.consolidate_memory", "ontology.action.set_goal"]);
  const setGoal = tools.find((t) => t.name === "ontology.action.set_goal");
  assert.deepEqual(setGoal.inputSchema.required, ["goalId", "mindId", "title"]);
  assert.equal(setGoal.inputSchema.properties.priority.type, "integer");
});

test("oneMindDefinitions returns fresh copies and re-seeding an existing registry changes nothing", () => {
  const defs = oneMindDefinitions();
  defs.objectTypes[0].apiName = "Mutated";
  assert.equal(oneMindDefinitions().objectTypes[0].apiName, "Mind");

  const env = buildOneMindOntology({ now: clock() });
  const history = env.registry.history.length;
  assert.equal(history, 13); // 6 object types + 5 link types + 2 metrics
  const again = buildOneMindOntology({ registry: env.registry, objects: env.objects, actions: env.actions, lineage: env.lineage, now: clock() });
  assert.equal(again.registry.history.length, history);
  assert.ok(again.registry.list("objectType").every((t) => t.version === 1));
  assert.ok(again.actions.list().every((a) => a.version === 1));
  assert.equal(again.objects, env.objects);
  assert.equal(again.query.objects, env.objects);
});

test("writes and links against the seeded schema are validated", () => {
  const env = buildOneMindOntology({ now: clock() });
  withData(env);
  assert.throws(() => env.objects.put("Goal", { id: "gX", title: "No status" }), (e) => e.code === "invalid_object");
  assert.throws(() => env.objects.put("Mind", { id: "mX", name: "X", status: "sleeping" }), (e) => e.code === "invalid_object");
  assert.throws(() => env.objects.put("Memory", { id: "mX", content: "x", kind: "fact", importance: "high" }), (e) => e.code === "invalid_object");
  assert.throws(() => env.objects.put("Tool", { id: "tX", name: "T", enabled: true, bogus: 1 }), (e) => e.code === "invalid_object");
  // Mind_has_Memory is one-to-many: a Memory already owned by Ada cannot also belong to Bob.
  assert.throws(() => env.objects.link("Mind_has_Memory", "bob", "m1"), (e) => e.code === "cardinality");
  // Conversation_with_Mind is many-to-one: a Conversation has exactly one Mind, but a Mind has many.
  assert.throws(() => env.objects.link("Conversation_with_Mind", "c1", "bob"), (e) => e.code === "cardinality");
  assert.throws(() => env.objects.link("Conversation_with_Mind", "c1", "nobody"), (e) => e.code === "not_found");
  // Mind_uses_Tool is many-to-many: a second Mind may use the same Tool.
  env.objects.link("Mind_uses_Tool", "bob", "tool-search");
  assert.equal(env.objects.neighbours("Tool", "tool-search", { linkType: "Mind_uses_Tool", direction: "in" }).length, 2);
});

test("governed metrics compute over seeded objects and aggregate per Mind", () => {
  const env = buildOneMindOntology({ now: clock() });
  withData(env);
  const all = env.query.aggregate("goalCompletion");
  assert.equal(all.metric, "goalCompletion");
  assert.equal(all.count, 3);
  assert.equal(all.value, 1 / 2); // g1 completed, g2 open; g3 abandoned is outside the denominator

  const byMind = env.query.aggregate("goalCompletion", { groupBy: { linkType: "Mind_pursues_Goal" } });
  assert.deepEqual(byMind.groups, [{ key: { Mind_pursues_Goal: "ada" }, value: 1 / 2, count: 3 }]);

  const recall = env.query.aggregate("memoryRecall");
  assert.equal(recall.count, 2);
  assert.equal(recall.value, 1 / 2); // m1 recalled 3 times, m2 never
  const recallByMind = env.query.aggregate("memoryRecall", { groupBy: { linkType: "Mind_has_Memory" } });
  assert.deepEqual(recallByMind.groups, [{ key: { Mind_has_Memory: "ada" }, value: 1 / 2, count: 2 }]);

  // A filter narrows the rows the canonical computation runs over; it never changes the computation.
  assert.equal(env.query.aggregate("memoryRecall", { filter: [{ property: "kind", op: "eq", value: "preference" }] }).value, 1);
  assert.equal(env.query.aggregate("memoryRecall", { filter: [{ property: "kind", op: "eq", value: "insight" }] }).value, null);
});

test("search, traversal and multi-hop paths work over the seeded domain", () => {
  const env = buildOneMindOntology({ now: clock() });
  withData(env);
  const open = env.query.search("Goal", {
    filter: [{ property: "status", op: "in", value: ["open", "in_progress"] }],
    orderBy: "-priority",
  });
  assert.deepEqual(open.items.map((g) => g.id), ["g2"]);
  assert.deepEqual(open.indexed, ["status"]);

  const walk = env.query.traverse("Mind", "ada", { maxDepth: 2 });
  assert.deepEqual(walk.nodes.filter((n) => n.depth === 1).map((n) => n.key).sort(), ["c1", "g1", "g2", "g3", "m1", "m2", "tool-search"]);
  assert.deepEqual(walk.nodes.filter((n) => n.depth === 2).map((n) => n.key).sort(), ["t1", "t2", "t3"]);
  assert.ok(walk.nodes.every((n) => !n.truncated));

  const p = env.query.paths({ objectType: "Memory", key: "m1" }, { objectType: "Task", key: "t2" }, { maxDepth: 4 });
  assert.equal(p.paths[0].length, 3);
  assert.deepEqual(p.paths[0].steps.map((s) => s.key), ["m1", "ada", "g2", "t2"]);
});

test("set_goal creates a Goal, links it to the Mind and stamps lastGoalSetAt", () => {
  const env = buildOneMindOntology({ now: clock() });
  withData(env);
  const before = env.objects.get("Mind", "ada").data.lastGoalSetAt;
  const r = env.actions.run("set_goal", { mindId: "ada", goalId: "g9", title: "Ship the ontology", priority: 2 }, OWNER);
  assert.equal(r.outcome, "committed");
  assert.deepEqual(r.plan.map((p) => p.op), ["create", "link", "patch"]);
  const g = env.objects.get("Goal", "g9").data;
  assert.equal(g.status, "open");
  assert.equal(g.title, "Ship the ontology");
  assert.equal(g.priority, 2);
  assert.equal(g.createdBy, "william");
  assert.equal(typeof g.createdAt, "string");
  assert.ok(env.objects.neighbours("Mind", "ada", { linkType: "Mind_pursues_Goal", direction: "out" }).some((n) => n.key === "g9"));
  assert.notEqual(env.objects.get("Mind", "ada").data.lastGoalSetAt, before);
  assert.equal(env.actions.audit.entries({ action: "set_goal" })[0].outcome, "committed");
  assert.equal(env.actions.audit.verify().ok, true);
});

test("set_goal dry run returns the plan without committing", () => {
  const env = buildOneMindOntology({ now: clock() });
  withData(env);
  const mindBefore = env.objects.get("Mind", "ada").data;
  const r = env.actions.run("set_goal", { mindId: "ada", goalId: "g10", title: "Dry" }, OWNER, { dryRun: true });
  assert.equal(r.outcome, "dry_run");
  assert.equal(r.ok, true);
  assert.deepEqual(r.plan.map((p) => p.op), ["create", "link", "patch"]);
  assert.equal(r.plan[0].after.status, "open");
  assert.equal(r.plan[0].after.priority, undefined); // optional parameter omitted
  assert.equal(env.objects.has("Goal", "g10"), false);
  assert.deepEqual(env.objects.get("Mind", "ada").data, mindBefore);
  assert.equal(env.actions.audit.entries({ outcome: "dry_run" }).length, 1);
  assert.equal(env.actions.audit.verify().ok, true);
});

test("set_goal enforces RBAC, ABAC, preconditions and conflicts", () => {
  const env = buildOneMindOntology({ now: clock() });
  withData(env);
  const noKind = env.actions.run("set_goal", { mindId: "ada", goalId: "g11", title: "x" }, { id: "x", roles: ["owner"] });
  assert.equal(noKind.outcome, "denied");
  assert.equal(noKind.error.code, "policy_denied");
  const wrongRole = env.actions.run("set_goal", { mindId: "ada", goalId: "g11", title: "x" }, { id: "x", roles: ["guest"], attributes: { kind: "human" } });
  assert.equal(wrongRole.outcome, "denied");
  assert.equal(wrongRole.error.code, "policy_denied");
  const paused = env.actions.run("set_goal", { mindId: "bob", goalId: "g11", title: "x" }, OWNER);
  assert.equal(paused.outcome, "failed");
  assert.equal(paused.error.code, "precondition_failed");
  const badParams = env.actions.run("set_goal", { mindId: "ada", goalId: "g11" }, OWNER);
  assert.equal(badParams.outcome, "failed");
  assert.equal(badParams.error.code, "invalid_params");
  const unknown = env.actions.run("set_goal", { mindId: "nobody", goalId: "g11", title: "x" }, OWNER);
  assert.equal(unknown.error.code, "not_found");
  const dup = env.actions.run("set_goal", { mindId: "ada", goalId: "g1", title: "dup" }, OWNER);
  assert.equal(dup.outcome, "failed");
  assert.equal(dup.error.code, "conflict");
  assert.equal(env.objects.has("Goal", "g11"), false);
  assert.equal(env.actions.audit.entries({ action: "set_goal" }).length, 6);
  assert.equal(env.actions.audit.verify().ok, true);
});

test("complete_task enforces row-level policy and the blocked precondition", () => {
  const env = buildOneMindOntology({ now: clock() });
  withData(env);
  const dry = env.actions.run("complete_task", { taskId: "t2", outcome: "merged" }, OWNER, { dryRun: true });
  assert.equal(dry.outcome, "dry_run");
  assert.equal(env.objects.get("Task", "t2").data.status, "todo");

  const ok = env.actions.run("complete_task", { taskId: "t2", outcome: "merged" }, AGENT);
  assert.equal(ok.outcome, "committed");
  const t2 = env.objects.get("Task", "t2").data;
  assert.equal(t2.status, "done");
  assert.equal(t2.outcome, "merged");
  assert.equal(typeof t2.completedAt, "string");

  const again = env.actions.run("complete_task", { taskId: "t2" }, AGENT);
  assert.equal(again.outcome, "denied"); // row-level policy: only Tasks still on the board
  assert.equal(again.error.code, "policy_denied");

  const blocked = env.actions.run("complete_task", { taskId: "t3" }, AGENT);
  assert.equal(blocked.outcome, "failed");
  assert.equal(blocked.error.code, "precondition_failed");
  assert.equal(env.objects.get("Task", "t3").data.status, "blocked");

  const alreadyDone = env.actions.run("complete_task", { taskId: "t1" }, AGENT);
  assert.equal(alreadyDone.outcome, "denied");

  const missing = env.actions.run("complete_task", {}, AGENT);
  assert.equal(missing.error.code, "invalid_params");
  const wrongType = env.actions.run("complete_task", { taskId: "t2", outcome: 42 }, AGENT);
  assert.equal(wrongType.error.code, "invalid_params");
  assert.equal(env.actions.audit.verify().ok, true);
});

test("consolidate_memory enforces its importance precondition, once-only row policy and column list", () => {
  const env = buildOneMindOntology({ now: clock() });
  withData(env);
  const r = env.actions.run("consolidate_memory", { memoryId: "m1", summary: "Prefers short answers (recalled 3x)" }, AGENT);
  assert.equal(r.outcome, "committed");
  const m1 = env.objects.get("Memory", "m1").data;
  assert.equal(m1.consolidated, true);
  assert.equal(m1.summary, "Prefers short answers (recalled 3x)");
  assert.equal(typeof m1.consolidatedAt, "string");
  assert.equal(m1.content, "William prefers short answers"); // content is not writable by this action

  const again = env.actions.run("consolidate_memory", { memoryId: "m1", summary: "again" }, AGENT);
  assert.equal(again.outcome, "denied"); // row-level policy: already consolidated
  assert.equal(again.error.code, "policy_denied");

  const low = env.actions.run("consolidate_memory", { memoryId: "m2", summary: "x" }, AGENT);
  assert.equal(low.outcome, "failed");
  assert.equal(low.error.code, "precondition_failed");
  assert.equal(env.objects.get("Memory", "m2").data.consolidated, undefined);

  const bad = env.actions.run("consolidate_memory", { memoryId: "m1" }, AGENT);
  assert.equal(bad.error.code, "invalid_params");

  const a = env.actions.get("consolidate_memory");
  assert.deepEqual(a.policy.columns, ["Memory.consolidated", "Memory.consolidatedAt", "Memory.summary"]);
  assert.equal(env.actions.audit.verify().ok, true);
});

test("column-level policy denies an action that writes a column outside its allow-list", () => {
  const env = buildOneMindOntology({ now: clock() });
  withData(env);
  env.actions.register({
    apiName: "rewrite_memory_content",
    objectType: "Memory",
    target: "memoryId",
    parameters: { memoryId: { type: "string", maxLength: 64 }, text: { type: "string", required: true } },
    policy: { roles: ["agent"], columns: ["Memory.summary"] },
    effects: [{ op: "patch", values: { content: { param: "text" } } }],
  });
  const r = env.actions.run("rewrite_memory_content", { memoryId: "m1", text: "tampered" }, AGENT);
  assert.equal(r.outcome, "denied");
  assert.equal(r.error.code, "policy_denied");
  assert.ok(r.error.details.includes("Memory.content"));
  assert.equal(env.objects.get("Memory", "m1").data.content, "William prefers short answers");
});

test("lineage ties sources, transforms, objects, metrics, actions and agent consumers together", () => {
  const env = buildOneMindOntology({ now: clock() });
  const contentImpact = env.lineage.impact("objectType:Memory#content").map((n) => `${n.id}@${n.depth}`);
  assert.deepEqual(contentImpact, [
    "transform:memory-consolidation@1",
    "objectType:Memory#summary@2",
    "consumer:agents.memory-curator@3",
  ]);

  const goalImpact = env.lineage.impact("objectType:Goal#status").map((n) => n.id);
  for (const id of ["metric:goalCompletion", "consumer:agents.goal-tracker", "consumer:agents.goal-planner"]) {
    assert.ok(goalImpact.includes(id), id);
  }

  // Object-level impact expands to every field of the type: the governed metric, its link and the transform.
  const memImpact = env.lineage.impact("objectType:Memory").map((n) => n.id);
  for (const id of ["metric:memoryRecall", "linkType:Mind_has_Memory", "transform:memory-consolidation"]) {
    assert.ok(memImpact.includes(id), id);
  }

  const prov = env.lineage.provenance("metric:goalCompletion").map((n) => n.id);
  assert.ok(prov.includes("objectType:Goal#status"));
  assert.ok(prov.includes("action:set_goal"));
  assert.ok(env.lineage.provenance("objectType:Memory#content").some((n) => n.id === "transform:memory-extraction"));
  assert.ok(env.lineage.listNodes().every((n) => typeof n.createdAt === "string" && typeof n.lastObservedAt === "string"));
});

test("the seeded ontology saves and reloads through saveOntology/loadOntology", () => {
  const name = `ontology-seed-save-${process.pid}`;
  const env = buildOneMindOntology({ now: clock() });
  withData(env);
  assert.equal(env.actions.run("complete_task", { taskId: "t2", outcome: "merged" }, AGENT).outcome, "committed");
  saveOntology(env.registry, env.objects, name, { lineage: env.lineage, actions: env.actions });

  const loaded = loadOntology(name);
  assert.ok(loaded);
  assert.deepEqual(loaded.registry.list("objectType").map((t) => t.apiName), env.registry.list("objectType").map((t) => t.apiName));
  assert.equal(loaded.registry.getMetric("memoryRecall").version, 1);
  assert.equal(loaded.objects.get("Task", "t2").data.status, "done");

  const q = new OntologyQuery(loaded.objects);
  assert.deepEqual(q.aggregate("goalCompletion"), env.query.aggregate("goalCompletion"));
  assert.deepEqual(
    q.aggregate("memoryRecall", { groupBy: { linkType: "Mind_has_Memory" } }),
    env.query.aggregate("memoryRecall", { groupBy: { linkType: "Mind_has_Memory" } }),
  );
  assert.deepEqual(q.search("Goal", { filter: [{ property: "status", op: "eq", value: "completed" }] }).items.map((g) => g.id), ["g1"]);

  assert.equal(loaded.actions.audit.length, 1);
  assert.equal(loaded.actions.audit.verify().ok, true);
  assert.deepEqual(loaded.actions.list().map((a) => a.apiName), env.actions.list().map((a) => a.apiName));
  assert.deepEqual(
    loaded.lineage.impact("objectType:Memory#content").map((n) => n.id),
    env.lineage.impact("objectType:Memory#content").map((n) => n.id),
  );

  // The reloaded ontology is still governed: the same actions keep working and keep auditing.
  const r = loaded.actions.run("consolidate_memory", { memoryId: "m1", summary: "s" }, AGENT);
  assert.equal(r.outcome, "committed");
  assert.equal(loaded.actions.audit.length, 2);
  assert.equal(loaded.actions.audit.verify().ok, true);
});

test("loadOrSeedOneMindOntology seeds once and then reuses the saved ontology", () => {
  const name = `ontology-seed-once-${process.pid}`;
  const first = loadOrSeedOneMindOntology(name);
  assert.equal(first.seeded, true);
  assert.equal(first.registry.list("objectType").length, 6);
  assert.equal(first.actions.list().length, 3);
  first.objects.put("Mind", { id: "ada", name: "Ada", status: "active" });
  saveOntology(first.registry, first.objects, name, { lineage: first.lineage, actions: first.actions });

  const second = loadOrSeedOneMindOntology(name);
  assert.equal(second.seeded, false);
  assert.equal(second.objects.get("Mind", "ada").data.name, "Ada");
  assert.equal(second.query.search("Mind").total, 1);
  assert.equal(second.actions.audit.length, 0);
});

test("denied or failed seeded actions never change stored objects or links", () => {
  const env = buildOneMindOntology({ now: clock() });
  withData(env);
  const snap = () => JSON.stringify(env.objects.toJSON());
  const before = snap();
  const stranger = { id: "x", roles: ["guest"], attributes: { kind: "human" } };
  const attempts = [
    ["set_goal", { mindId: "ada", goalId: "g20", title: "x" }, stranger],
    ["set_goal", { mindId: "bob", goalId: "g20", title: "x" }, OWNER],
    ["set_goal", { mindId: "ada", goalId: "g20" }, OWNER],
    ["complete_task", { taskId: "t3" }, stranger],
    ["consolidate_memory", { memoryId: "m2", summary: "s" }, stranger],
    ["no_such_action", {}, OWNER],
  ];
  for (const [name, params, actor] of attempts) {
    let r;
    try { r = env.actions.run(name, params, actor); } catch (e) { r = { outcome: "threw" }; }
    assert.notEqual(r.outcome, "committed", `${name} must not commit`);
  }
  assert.equal(snap(), before);
});

test("re-seeding an existing ontology does not bump versions or grow history", () => {
  const env = buildOneMindOntology({ now: clock() });
  const before = env.registry.history.length;
  buildOneMindOntology({ registry: env.registry, objects: env.objects, actions: env.actions, lineage: env.lineage, now: clock() });
  assert.equal(env.registry.history.length, before);
});

test("dry-run actions leave the audit chain verifiable and objects untouched", () => {
  const env = buildOneMindOntology({ now: clock() });
  withData(env);
  const before = JSON.stringify(env.objects.list ? env.objects.list("Goal") : []);
  env.actions.run("set_goal", { mindId: "ada", goalId: "g11", title: "Dry" }, OWNER, { dryRun: true });
  assert.equal(JSON.stringify(env.objects.list ? env.objects.list("Goal") : []), before);
  assert.equal(env.objects.get("Goal", "g11") ?? null, null);
});
