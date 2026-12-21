import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  OntologyRegistry, OntologyError, OntologyObjects, OntologyLineage, parseLineageRef, saveOntology, loadOntology,
} from "../src/lib/ontology.js";
import { DATA } from "../src/config.js";

function clock() {
  let t = Date.parse("2026-12-20T00:00:00Z");
  return () => new Date((t += 1000));
}

function setup() {
  const r = new OntologyRegistry({ now: clock() });
  r.registerObjectType({ apiName: "Mind", primaryKey: "id", properties: { id: "string", name: "string" } });
  r.registerObjectType({
    apiName: "Memory", primaryKey: "id",
    properties: { id: "integer", text: { type: "string", required: true }, recalled: "boolean", strength: "number" },
  });
  r.registerLinkType({ apiName: "hasMemory", from: "Mind", to: "Memory", cardinality: "one-to-many" });
  r.registerMetric({
    apiName: "recallRate", objectType: "Memory", aggregation: "ratio",
    numerator: { filter: [{ property: "recalled", op: "eq", value: true }] },
  });
  r.registerMetric({ apiName: "avgStrength", objectType: "Memory", aggregation: "avg", property: "strength" });
  return { r, g: new OntologyLineage(r) };
}

const throwsCode = (fn, code) => assert.throws(fn, (e) => e instanceof OntologyError && e.code === code);
const ids = (list) => list.map((n) => n.id);

test("parseLineageRef accepts strings and objects and rejects bad refs", () => {
  assert.deepEqual(parseLineageRef("source:supabase.public.memories#recall_flag"), {
    kind: "source", name: "supabase.public.memories", field: "recall_flag", id: "source:supabase.public.memories#recall_flag",
  });
  assert.equal(parseLineageRef({ kind: "consumer", name: "agent:planner" }).id, "consumer:agent:planner");
  throwsCode(() => parseLineageRef("nokind"), "invalid_ref");
  throwsCode(() => parseLineageRef("table:x"), "invalid_ref");
  throwsCode(() => parseLineageRef("metric:recallRate#x"), "invalid_ref"); // metrics have no fields
  throwsCode(() => parseLineageRef({ kind: "source", name: "a b" }), "invalid_ref");
});

test("registry-backed nodes must exist; edges create nodes, are timestamped and idempotent", () => {
  const { g } = setup();
  throwsCode(() => g.addNode("objectType:Nope"), "unknown_type");
  throwsCode(() => g.addNode("objectType:Memory#nope"), "unknown_property");
  throwsCode(() => g.addEdge("source:db.memories#flag", "metric:nope"), "unknown_type");
  assert.equal(g.listNodes().length, 0, "refused edges leave no nodes behind");

  const e = g.addEdge("source:db.memories#flag", "objectType:Memory#recalled", { transform: "etl.memories" });
  assert.equal(e.level, "field");
  assert.equal(e.observations, 1);
  assert.equal(e.transform, "etl.memories");
  assert.ok(e.createdAt.startsWith("2026-12-20T"));
  // field nodes bring their parent object node
  assert.ok(g.getNode("objectType:Memory"));
  assert.ok(g.getNode("source:db.memories"));
  const again = g.addEdge("source:db.memories#flag", "objectType:Memory#recalled");
  assert.equal(again.observations, 2);
  assert.equal(again.createdAt, e.createdAt);
  assert.ok(again.lastObservedAt > e.lastObservedAt);
  assert.equal(g.listEdges().length, 1);

  throwsCode(() => g.addEdge("objectType:Memory", "objectType:Memory"), "invalid_edge");
  throwsCode(() => g.addEdge("objectType:Memory", "objectType:Memory#text"), "invalid_edge");
  throwsCode(() => g.addEdge("source:a", "source:b", { transform: " " }), "invalid_edge");
  assert.equal(g.addEdge({ kind: "source", name: "a" }, "consumer:dash").level, "object");
});

test("cycles are refused so lineage stays a DAG", () => {
  const { g } = setup();
  g.addEdge("source:raw", "transform:clean");
  g.addEdge("transform:clean", "objectType:Memory");
  g.addEdge("objectType:Memory", "consumer:agent:recall");
  throwsCode(() => g.addEdge("consumer:agent:recall", "source:raw"), "lineage_cycle");
  throwsCode(() => g.addEdge("objectType:Memory", "transform:clean"), "lineage_cycle");
  assert.equal(g.listEdges().length, 3);
  assert.equal(g.removeEdge("objectType:Memory", "consumer:agent:recall"), true);
  assert.equal(g.removeEdge("objectType:Memory", "consumer:agent:recall"), false);
  g.addEdge("consumer:agent:recall", "source:raw"); // allowed once the path is gone
});

test("cycles through an object and its own fields are refused", () => {
  const { g } = setup();
  g.addEdge("objectType:Memory#text", "transform:t");
  throwsCode(() => g.addEdge("transform:t", "objectType:Memory"), "lineage_cycle");
  g.addEdge("transform:t", "objectType:Memory#strength"); // sibling field is a legitimate derivation
  assert.equal(g.listEdges().length, 2);
});

test("impact analysis is field-precise and follows object-level reads", () => {
  const { g } = setup();
  g.syncFromRegistry();
  g.addEdge("source:db.memories#flag", "objectType:Memory#recalled", { transform: "etl" });
  g.addEdge("source:db.memories#score", "objectType:Memory#strength", { transform: "etl" });
  g.addEdge("metric:recallRate", "consumer:agent:coach");
  g.addEdge("metric:avgStrength", "consumer:dashboard:health");
  g.addEdge("objectType:Memory#text", "consumer:agent:search");

  // A change to the recall flag column reaches the recall metric and its agent, nothing else.
  const flag = g.impact("source:db.memories#flag");
  assert.deepEqual(ids(flag), ["objectType:Memory#recalled", "metric:recallRate", "consumer:agent:coach"]);
  assert.deepEqual(flag.map((n) => n.depth), [1, 2, 3]);
  // The score column only reaches avgStrength.
  assert.deepEqual(ids(g.impact("source:db.memories#score")), ["objectType:Memory#strength", "metric:avgStrength", "consumer:dashboard:health"]);

  // Changing the whole Memory type reaches every field-level dependant (metrics, link type, agents).
  const all = g.impact("objectType:Memory");
  for (const id of ["metric:recallRate", "metric:avgStrength", "linkType:hasMemory", "consumer:agent:search", "consumer:agent:coach", "consumer:dashboard:health"]) {
    assert.ok(ids(all).includes(id), `impact(Memory) includes ${id}`);
  }
  assert.deepEqual(ids(g.impact("objectType:Memory", { kinds: ["consumer"], maxDepth: 1 })), ["consumer:agent:search"]);
  assert.deepEqual(ids(g.impact("objectType:Memory", { kinds: ["consumer"] })),
    ["consumer:agent:search", "consumer:agent:coach", "consumer:dashboard:health"]);

  // An object-level read (whole Memory) is impacted by any single field change.
  g.addEdge("objectType:Memory", "consumer:agent:export");
  assert.ok(ids(g.impact("objectType:Memory#text")).includes("consumer:agent:export"));
  assert.ok(!ids(g.impact("objectType:Memory#text")).includes("metric:recallRate"));

  // Provenance mirrors it: where does the coach agent's number come from?
  const up = ids(g.provenance("consumer:agent:coach"));
  assert.deepEqual(up.slice(0, 1), ["metric:recallRate"]);
  for (const id of ["objectType:Memory#recalled", "objectType:Memory#id", "source:db.memories#flag"]) assert.ok(up.includes(id), id);
  assert.ok(!up.includes("source:db.memories#score"));

  throwsCode(() => g.impact("consumer:nobody"), "not_found");
  throwsCode(() => g.impact("objectType:Memory", { maxDepth: 0 }), "invalid_input");
  throwsCode(() => g.impact("objectType:Memory", { kinds: ["table"] }), "invalid_input");
});

test("syncFromRegistry is idempotent and drops edges for changed metric definitions", () => {
  const { r, g } = setup();
  g.syncFromRegistry();
  const before = g.listEdges().map((e) => e.id);
  assert.ok(before.includes("objectType:Memory#recalled->metric:recallRate"));
  assert.ok(before.includes("objectType:Memory#id->metric:recallRate"));
  assert.ok(before.includes("objectType:Mind#id->linkType:hasMemory"));
  g.syncFromRegistry();
  assert.deepEqual(g.listEdges().map((e) => e.id), before);

  r.registerMetric({ apiName: "avgStrength", objectType: "Memory", aggregation: "max", property: "id" }, { allowBreaking: true });
  g.syncFromRegistry();
  const after = g.listEdges().map((e) => e.id);
  assert.ok(!after.includes("objectType:Memory#strength->metric:avgStrength"));
  assert.ok(after.includes("objectType:Memory#id->metric:avgStrength"));
  // hand-written edges are never dropped by sync
  g.addEdge("source:db#score", "objectType:Memory#strength");
  g.syncFromRegistry();
  assert.ok(g.listEdges().some((e) => e.id === "source:db#score->objectType:Memory#strength"));
});

test("lineage round-trips through toJSON/fromJSON and saveOntology/loadOntology", () => {
  const { r, g } = setup();
  g.syncFromRegistry();
  g.addNode("consumer:agent:coach", { owner: "1mind", description: "coaching agent", tags: ["agent"] });
  g.addEdge("metric:recallRate", "consumer:agent:coach", { note: "daily" });
  g.addEdge("metric:recallRate", "consumer:agent:coach");

  const copy = OntologyLineage.fromJSON(r, JSON.parse(JSON.stringify(g.toJSON())));
  assert.deepEqual(copy.toJSON(), g.toJSON());
  assert.deepEqual(ids(copy.impact("objectType:Memory#recalled")), ids(g.impact("objectType:Memory#recalled")));

  // tampered snapshots are refused: cycle, unknown type, duplicate edge
  const bad = JSON.parse(JSON.stringify(g.toJSON()));
  bad.edges.push({ from: "consumer:agent:coach", to: "objectType:Memory#recalled" });
  throwsCode(() => OntologyLineage.fromJSON(r, bad), "lineage_cycle");
  const bad2 = JSON.parse(JSON.stringify(g.toJSON()));
  bad2.nodes.push({ kind: "metric", name: "ghost" });
  throwsCode(() => OntologyLineage.fromJSON(r, bad2), "unknown_type");
  const bad3 = JSON.parse(JSON.stringify(g.toJSON()));
  bad3.edges.push(bad3.edges[0]);
  throwsCode(() => OntologyLineage.fromJSON(r, bad3), "invalid_snapshot");
  const bad4 = JSON.parse(JSON.stringify(g.toJSON()));
  bad4.nodes.push(bad4.nodes[0]);
  throwsCode(() => OntologyLineage.fromJSON(r, bad4), "invalid_snapshot");
  throwsCode(() => OntologyLineage.fromJSON(r, { format: "x" }), "invalid_snapshot");

  const name = `ontology-lineage-test-${process.pid}`;
  try {
    saveOntology(r, new OntologyObjects(r), name, { lineage: g });
    const loaded = loadOntology(name);
    assert.deepEqual(loaded.lineage.toJSON(), g.toJSON());
    assert.equal(loaded.lineage.registry, loaded.registry);
    throwsCode(() => saveOntology(r, null, name, { lineage: new OntologyLineage(new OntologyRegistry()) }), "invalid_input");
    // older files without lineage load with an empty graph
    saveOntology(r, null, name);
    assert.equal(loadOntology(name).lineage.listNodes().length, 0);
  } finally {
    for (const f of fs.readdirSync(DATA)) if (f.startsWith(name)) fs.rmSync(path.join(DATA, f), { force: true });
  }
});

test("addNode validates tags even when re-observing an existing node", () => {
  const g = new OntologyLineage();
  g.addNode("source:a");
  assert.throws(() => g.addNode("source:a", { tags: "x" }), (e) => e instanceof OntologyError && e.code === "invalid_input");
  assert.throws(() => g.addNode("source:a", { tags: [1] }), (e) => e instanceof OntologyError && e.code === "invalid_input");
  assert.deepEqual(g.getNode("source:a").tags, []);
});
