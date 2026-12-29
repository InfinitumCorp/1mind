import { test } from "node:test";
import assert from "node:assert/strict";
import {
  OntologyRegistry, OntologyError, OntologyObjects, OntologyQuery, OntologyActions, QUERY_LIMITS,
  saveOntology, loadOntology,
} from "../src/lib/ontology.js";

function clock() {
  let t = Date.parse("2026-12-20T00:00:00Z");
  return () => new Date((t += 1000));
}

const throwsCode = (fn, code) => assert.throws(fn, (e) => e instanceof OntologyError && e.code === code);

// Small 1MIND-shaped fixture: Minds pursue Goals, Goals decompose into Tasks, Minds have Memories.
function setup() {
  const r = new OntologyRegistry({ now: clock() });
  r.registerObjectType({ apiName: "Mind", primaryKey: "id", properties: { id: "string", name: { type: "string", required: true } } });
  r.registerObjectType({
    apiName: "Goal", primaryKey: "id",
    properties: {
      id: "string", title: { type: "string", required: true },
      status: { type: "enum", values: ["open", "done", "dropped"], required: true },
      priority: "integer", createdAt: "timestamp", tags: { type: "array", items: "string" },
    },
  });
  r.registerObjectType({ apiName: "Task", primaryKey: "id", properties: { id: "integer", done: "boolean" } });
  r.registerObjectType({ apiName: "Memory", primaryKey: "id", properties: { id: "integer", recalled: "boolean" } });
  r.registerLinkType({ apiName: "pursues", from: "Mind", to: "Goal", cardinality: "one-to-many" });
  r.registerLinkType({ apiName: "decomposedInto", from: "Goal", to: "Task", cardinality: "one-to-many" });
  r.registerLinkType({ apiName: "hasMemory", from: "Mind", to: "Memory", cardinality: "one-to-many" });
  r.registerLinkType({ apiName: "relatedGoal", from: "Goal", to: "Goal", cardinality: "many-to-many", directional: false });
  r.registerMetric({
    apiName: "goalCompletion", objectType: "Goal", aggregation: "ratio", unit: "ratio",
    numerator: { filter: [{ property: "status", op: "eq", value: "done" }] },
    denominator: { filter: [{ property: "status", op: "in", value: ["open", "done"] }] },
  });
  r.registerMetric({ apiName: "goalCount", objectType: "Goal", aggregation: "count" });
  r.registerMetric({ apiName: "avgPriority", objectType: "Goal", aggregation: "avg", property: "priority" });
  const s = new OntologyObjects(r, { now: clock() });
  s.put("Mind", { id: "ada", name: "Ada" });
  s.put("Mind", { id: "bob", name: "Bob" });
  const goals = [
    ["g1", "ada", "done", 3, "2026-12-01T10:00:00Z"],
    ["g2", "ada", "open", 1, "2026-12-02T10:00:00Z"],
    ["g3", "ada", "done", 2, "2026-11-15T10:00:00Z"],
    ["g4", "bob", "open", 5, "2026-12-03T10:00:00Z"],
    ["g5", "bob", "dropped", 4, "2026-11-20T10:00:00Z"],
    ["g6", null, "done", undefined, "2026-12-04T10:00:00Z"],
  ];
  for (const [id, mind, status, priority, createdAt] of goals) {
    s.put("Goal", { id, title: `Goal ${id}`, status, ...(priority !== undefined ? { priority } : {}), createdAt });
    if (mind) s.link("pursues", mind, id);
  }
  for (let i = 1; i <= 4; i++) s.put("Task", { id: i, done: i % 2 === 0 });
  s.link("decomposedInto", "g1", 1);
  s.link("decomposedInto", "g1", 2);
  s.link("decomposedInto", "g2", 3);
  s.link("decomposedInto", "g4", 4);
  s.link("relatedGoal", "g2", "g4");
  s.put("Memory", { id: 1, recalled: true });
  s.link("hasMemory", "ada", 1);
  return { r, s, q: new OntologyQuery(s) };
}

test("search filters, orders, pages and projects; filters are schema-checked", () => {
  const { q } = setup();
  const open = q.search("Goal", { filter: [{ property: "status", op: "eq", value: "open" }] });
  assert.equal(open.total, 2);
  assert.deepEqual(open.items.map((g) => g.id), ["g2", "g4"]);
  assert.deepEqual(open.indexed, ["status"]);

  const byPrio = q.search("Goal", { orderBy: "-priority", limit: 3 });
  assert.equal(byPrio.total, 6);
  assert.deepEqual(byPrio.items.map((g) => g.id), ["g4", "g5", "g1"]);
  // Missing values sort last in either direction.
  assert.equal(q.search("Goal", { orderBy: [{ property: "priority", direction: "asc" }] }).items.at(-1).id, "g6");
  assert.equal(q.search("Goal", { orderBy: "-priority" }).items.at(-1).id, "g6");

  const page = q.search("Goal", { orderBy: "id", offset: 4, limit: 10, select: ["status"] });
  assert.deepEqual(page.items, [{ id: "g5", status: "dropped" }, { id: "g6", status: "done" }]);

  const mixed = q.search("Goal", {
    filter: [{ property: "status", op: "in", value: ["open", "done"] }, { property: "priority", op: "gte", value: 2 }],
    orderBy: "id",
  });
  assert.deepEqual(mixed.items.map((g) => g.id), ["g1", "g3", "g4"]);

  throwsCode(() => q.search("Goal", { filter: [{ property: "nope", op: "eq", value: 1 }] }), "invalid_filter");
  throwsCode(() => q.search("Goal", { filter: [{ property: "status", op: "eq", value: "weird" }] }), "invalid_filter");
  throwsCode(() => q.search("Goal", { orderBy: "tags" }), "invalid_query");
  throwsCode(() => q.search("Goal", { select: ["nope"] }), "invalid_query");
  throwsCode(() => q.search("Goal", { select: [["status"]] }), "invalid_query");
  throwsCode(() => q.search("Goal", { limit: QUERY_LIMITS.maxLimit + 1 }), "invalid_query");
  throwsCode(() => q.search("Nope"), "unknown_type");
});

test("search rejects malformed limit and offset values", () => {
  const { q } = setup();
  for (const limit of [0, -1, 1.5, "5", null, NaN]) throwsCode(() => q.search("Goal", { limit }), "invalid_query");
  for (const offset of [-1, 0.5, "1", null, Infinity]) throwsCode(() => q.search("Goal", { offset }), "invalid_query");
  assert.equal(q.search("Goal", { limit: QUERY_LIMITS.maxLimit }).limit, QUERY_LIMITS.maxLimit);
  assert.deepEqual(q.search("Goal", { offset: 1000 }).items, []);
});

test("equality indexes follow writes, deletes and action rollbacks", () => {
  const { r, s, q } = setup();
  const open = () => q.search("Goal", { filter: [{ property: "status", op: "eq", value: "open" }] }).items.map((g) => g.id);
  assert.deepEqual(open(), ["g2", "g4"]);
  s.patch("Goal", "g2", { status: "done" });
  assert.deepEqual(open(), ["g4"]);
  s.put("Goal", { id: "g7", title: "new", status: "open" });
  assert.deepEqual(open(), ["g4", "g7"]);
  s.delete("Goal", "g7");
  assert.deepEqual(open(), ["g4"]);

  // A dry-run action writes to the store and then restores it; the index must not keep the dry-run state.
  const acts = new OntologyActions(r, s, { now: clock() });
  acts.register({
    apiName: "reopen", objectType: "Goal", target: "goal",
    parameters: { goal: { type: "string", required: true } },
    effects: [{ op: "patch", values: { status: "open" } }],
  });
  assert.equal(acts.run("reopen", { goal: "g1" }, { id: "u", roles: [] }, { dryRun: true }).outcome, "dry_run");
  assert.deepEqual(open(), ["g4"]);
  assert.equal(acts.run("reopen", { goal: "g1" }, { id: "u", roles: [] }).outcome, "committed");
  assert.deepEqual(open(), ["g1", "g4"]);
});

test("traverse walks links breadth-first with depth, type and size limits", () => {
  const { q } = setup();
  const one = q.traverse("Mind", "ada", { maxDepth: 1 });
  assert.deepEqual(one.nodes.map((n) => `${n.objectType}:${n.key}`).sort(), ["Goal:g1", "Goal:g2", "Goal:g3", "Memory:1"]);
  assert.ok(one.nodes.every((n) => n.depth === 1 && n.via.from.key === "ada"));

  const two = q.traverse("Mind", "ada", { maxDepth: 2, direction: "out", objectTypes: ["Task"] });
  assert.deepEqual(two.nodes.map((n) => n.key).sort(), [1, 2, 3]);
  assert.ok(two.nodes.every((n) => n.depth === 2 && n.via.linkType === "decomposedInto"));

  // Non-directional relatedGoal crosses from Ada's g2 to Bob's g4, then (in) to Bob.
  const far = q.traverse("Mind", "ada", { maxDepth: 3, linkTypes: ["pursues", "relatedGoal"] });
  const bob = far.nodes.find((n) => n.key === "bob");
  assert.equal(bob.depth, 3);
  assert.deepEqual(bob.via, { linkType: "pursues", direction: "in", from: { objectType: "Goal", key: "g4" } });

  const capped = q.traverse("Mind", "ada", { maxDepth: 6, limit: 2 });
  assert.equal(capped.nodes.length, 2);
  assert.equal(capped.truncated, true);

  throwsCode(() => q.traverse("Mind", "nobody"), "not_found");
  throwsCode(() => q.traverse("Mind", "ada", { maxDepth: QUERY_LIMITS.maxDepth + 1 }), "invalid_query");
  throwsCode(() => q.traverse("Mind", "ada", { linkTypes: ["nope"] }), "unknown_link_type");
  throwsCode(() => q.traverse("Mind", "ada", { direction: "sideways" }), "invalid_query");
});

test("paths finds simple multi-hop paths, shortest first, within maxDepth", () => {
  const { q } = setup();
  const res = q.paths({ objectType: "Mind", key: "ada" }, { objectType: "Task", key: 4 }, { maxDepth: 4 });
  assert.equal(res.paths.length, 1);
  assert.equal(res.paths[0].length, 3);
  assert.deepEqual(res.paths[0].steps.map((x) => x.key), ["ada", "g2", "g4", 4]);
  assert.deepEqual(res.paths[0].steps.slice(1).map((x) => x.linkType), ["pursues", "relatedGoal", "decomposedInto"]);
  // Too shallow: no path.
  assert.deepEqual(q.paths({ objectType: "Mind", key: "ada" }, { objectType: "Task", key: 4 }, { maxDepth: 2 }).paths, []);
  // Restricting link types removes the cross-goal hop.
  assert.deepEqual(q.paths({ objectType: "Mind", key: "ada" }, { objectType: "Task", key: 4 }, { linkTypes: ["pursues", "decomposedInto"] }).paths, []);
  const direct = q.paths({ objectType: "Mind", key: "ada" }, { objectType: "Task", key: 1 });
  assert.deepEqual(direct.paths.map((p) => p.length), [2]);
  // Paths never revisit a node, so ada->g1->ada->... is impossible; maxPaths caps output.
  const toBob = q.paths({ objectType: "Mind", key: "ada" }, { objectType: "Mind", key: "bob" }, { maxDepth: 6, maxPaths: 1 });
  assert.equal(toBob.paths.length, 1);
  assert.equal(toBob.paths[0].length, 3);
  throwsCode(() => q.paths({ objectType: "Mind", key: "ada" }, { objectType: "Task", key: 99 }), "not_found");
});

test("aggregate computes governed metrics overall, by property, by time bucket and by link", () => {
  const { q } = setup();
  const all = q.aggregate("goalCompletion");
  assert.equal(all.count, 6);
  assert.equal(all.value, 3 / 5); // dropped goals are outside the denominator
  assert.deepEqual(all.groups, []);

  const byMind = q.aggregate("goalCompletion", { groupBy: { linkType: "pursues" } });
  assert.deepEqual(byMind.groups, [
    { key: { pursues: "ada" }, value: 2 / 3, count: 3 },
    { key: { pursues: "bob" }, value: 0, count: 2 },
    { key: { pursues: null }, value: 1, count: 1 },
  ]);

  const byStatus = q.aggregate("goalCount", { groupBy: "status" });
  throwsCode(() => q.aggregate("goalCount", { groupBy: { property: ["status"] } }), "invalid_query");
  assert.deepEqual(byStatus.groups.map((g) => [g.key.status, g.value]), [["done", 3], ["dropped", 1], ["open", 2]]);

  const byMonth = q.aggregate("avgPriority", { groupBy: [{ property: "createdAt", bucket: "month" }] });
  assert.deepEqual(byMonth.groups, [
    { key: { "createdAt:month": "2026-11" }, value: 3, count: 2 },
    { key: { "createdAt:month": "2026-12" }, value: 3, count: 4 }, // g6 has no priority: avg over 3 values
  ]);

  const two = q.aggregate("goalCount", { groupBy: [{ linkType: "pursues" }, "status"], filter: [{ property: "status", op: "ne", value: "dropped" }] });
  assert.deepEqual(two.groups.map((g) => [g.key.pursues, g.key.status, g.value]), [
    ["ada", "done", 2], ["ada", "open", 1], ["bob", "open", 1], [null, "done", 1],
  ]);

  throwsCode(() => q.aggregate("nope"), "unknown_metric");
  throwsCode(() => q.aggregate("goalCount", { groupBy: "tags" }), "invalid_query");
  throwsCode(() => q.aggregate("goalCount", { groupBy: { property: "status", bucket: "day" } }), "invalid_query");
  throwsCode(() => q.aggregate("goalCount", { groupBy: { linkType: "hasMemory" } }), "invalid_query");
  throwsCode(() => q.aggregate("goalCount", { filter: [{ property: "priority", op: "gt", value: "x" }] }), "invalid_filter");
});

test("queries give the same answers after a persistence round-trip", () => {
  const { r, s, q } = setup();
  const name = `ontology-query-test-${process.pid}`;
  saveOntology(r, s, name);
  const back = loadOntology(name);
  const q2 = new OntologyQuery(back.objects);
  assert.deepEqual(q2.search("Goal", { orderBy: "-priority" }), q.search("Goal", { orderBy: "-priority" }));
  assert.deepEqual(q2.traverse("Mind", "ada", { maxDepth: 3 }), q.traverse("Mind", "ada", { maxDepth: 3 }));
  assert.deepEqual(q2.aggregate("goalCompletion", { groupBy: { linkType: "pursues" } }), q.aggregate("goalCompletion", { groupBy: { linkType: "pursues" } }));
  throwsCode(() => new OntologyQuery({}), "invalid_input");
});

test("search rejects malformed orderBy entries and sorts by several keys with missing values last", () => {
  const { q } = setup();
  for (const bad of [[null], [{ direction: "desc" }], [42], [""], ["-"]]) {
    throwsCode(() => q.search("Goal", { orderBy: bad }), "invalid_query");
  }
  assert.throws(() => q.search("Goal", { orderBy: [null] }), /orderBy entries must be/);
  const r = q.search("Goal", { orderBy: ["status", { property: "priority", direction: "desc" }] });
  assert.deepEqual(r.items.map((g) => g.id), ["g1", "g3", "g6", "g5", "g4", "g2"]);
  // Descending keeps records without the property at the end.
  assert.equal(q.search("Goal", { orderBy: "-priority" }).items.at(-1).id, "g6");
});

test("timestamps are canonicalised to UTC so equal instants match and order across zones", () => {
  const { s, q } = setup();
  s.put("Goal", { id: "g7", title: "Offset", status: "open", createdAt: "2026-12-01T13:00:00+03:00" }); // == g1's instant
  const ids = (filter) => q.search("Goal", { filter, orderBy: "id" }).items.map((g) => g.id);
  assert.equal(q.search("Goal", { filter: [{ property: "id", op: "eq", value: "g7" }] }).items[0].createdAt, "2026-12-01T10:00:00.000Z");
  for (const v of ["2026-12-01T10:00:00Z", "2026-12-01T10:00:00.000Z", "2026-12-01T13:00:00+03:00"]) {
    assert.deepEqual(ids([{ property: "createdAt", op: "eq", value: v }]), ["g1", "g7"]);
  }
  assert.deepEqual(ids([{ property: "createdAt", op: "in", value: ["2026-12-01T13:00:00+03:00"] }]), ["g1", "g7"]);
  // 12:00+03:00 is 09:00Z: before g1/g7, so a range query must not include them.
  assert.deepEqual(ids([{ property: "createdAt", op: "lt", value: "2026-12-01T12:00:00+03:00" }]), ["g3", "g5"]);
});

test("aggregate rejects duplicate groupBy entries instead of silently merging keys", () => {
  const { q } = setup();
  throwsCode(() => q.aggregate("goalCount", { groupBy: ["status", { property: "status" }] }), "invalid_query");
  assert.equal(q.aggregate("goalCount", { groupBy: ["status", "priority"] }).groupBy.length, 2);
});

test("search rejects duplicate orderBy properties instead of ignoring the later direction", () => {
  const { q } = setup();
  throwsCode(() => q.search("Goal", { orderBy: ["status", "-status"] }), "invalid_query");
  assert.equal(q.search("Goal", { orderBy: ["status", "-priority"] }).items.length > 0, true);
});

test("traverse and paths reject malformed options and unknown roots", () => {
  const { q } = setup();
  const ada = { objectType: "Mind", key: "ada" };
  const bob = { objectType: "Mind", key: "bob" };
  throwsCode(() => q.traverse("Mind", "ada", "out"), "invalid_query");
  throwsCode(() => q.traverse("Mind", "nobody"), "not_found");
  throwsCode(() => q.traverse("Nope", "ada"), "unknown_type");
  throwsCode(() => q.traverse("Mind", "ada", { direction: "sideways" }), "invalid_query");
  throwsCode(() => q.traverse("Mind", "ada", { linkTypes: "pursues" }), "invalid_query");
  throwsCode(() => q.traverse("Mind", "ada", { linkTypes: ["nope"] }), "unknown_link_type");
  throwsCode(() => q.traverse("Mind", "ada", { objectTypes: "Task" }), "invalid_query");
  throwsCode(() => q.traverse("Mind", "ada", { objectTypes: ["Nope"] }), "unknown_type");
  for (const maxDepth of [0, QUERY_LIMITS.maxDepth + 1, 1.5, "2"]) throwsCode(() => q.traverse("Mind", "ada", { maxDepth }), "invalid_query");
  for (const limit of [0, QUERY_LIMITS.maxLimit + 1, NaN]) throwsCode(() => q.traverse("Mind", "ada", { limit }), "invalid_query");
  throwsCode(() => q.paths(ada, "bob"), "invalid_query");
  throwsCode(() => q.paths(ada, { objectType: "Mind", key: "nobody" }), "not_found");
  throwsCode(() => q.paths(ada, bob, { maxPaths: QUERY_LIMITS.maxPaths + 1 }), "invalid_query");
  throwsCode(() => q.paths(ada, bob, { maxDepth: 0 }), "invalid_query");
  throwsCode(() => q.paths(ada, bob, { direction: "x" }), "invalid_query");
});

test("search rejects a limit above maxLimit", () => {
  const { q } = setup();
  throwsCode(() => q.search("Goal", { limit: QUERY_LIMITS.maxLimit + 1 }), "invalid_query");
});

test("traverse and paths reject maxDepth and limit outside the documented bounds", () => {
  const { q } = setup();
  for (const bad of [0, QUERY_LIMITS.maxDepth + 1, 1.5, "2", -1]) {
    throwsCode(() => q.traverse("Mind", "ada", { maxDepth: bad }), "invalid_query");
  }
  for (const bad of [0, QUERY_LIMITS.maxLimit + 1, 2.5]) {
    throwsCode(() => q.traverse("Mind", "ada", { limit: bad }), "invalid_query");
  }
  assert.ok(q.traverse("Mind", "ada", { maxDepth: QUERY_LIMITS.maxDepth }).nodes.length > 0);
  assert.equal(q.traverse("Mind", "ada", { limit: 1 }).nodes.length, 1);
  assert.equal(q.traverse("Mind", "ada", { limit: 1 }).truncated, true);
});
