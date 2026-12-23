import { test } from "node:test";
import assert from "node:assert/strict";
import { OntologyRegistry, OntologyError, computeMetric } from "../src/lib/ontology.js";

function clock() {
  let t = Date.parse("2026-12-20T00:00:00Z");
  return () => new Date((t += 1000));
}

function reg() {
  const r = new OntologyRegistry({ now: clock() });
  r.registerObjectType({
    apiName: "Mind",
    primaryKey: "id",
    tags: ["core", "core"],
    properties: { id: "string", name: { type: "string", required: true, maxLength: 80 } },
  });
  r.registerObjectType({
    apiName: "Goal",
    primaryKey: "id",
    properties: {
      id: "string",
      mindId: { type: "string", required: true },
      status: { type: "enum", values: ["open", "completed", "abandoned"], required: true },
      priority: "integer",
      dueAt: "timestamp",
      labels: { type: "array", items: "string" },
    },
  });
  return r;
}

const throwsCode = (fn, code, re) =>
  assert.throws(fn, (e) => e instanceof OntologyError && e.code === code && (!re || re.test(e.message)));

test("object type registers at v1 with normalised definition and history", () => {
  const r = reg();
  const m = r.getObjectType("Mind");
  assert.equal(m.version, 1);
  assert.equal(m.displayName, "Mind");
  assert.deepEqual(m.tags, ["core"]);
  assert.equal(m.properties.id.required, true, "primary key is always required");
  assert.deepEqual(m.properties.name, { type: "string", required: true, maxLength: 80 });
  assert.deepEqual(r.history.map((h) => [h.kind, h.apiName, h.version, h.change]), [
    ["objectType", "Mind", 1, "created"],
    ["objectType", "Goal", 1, "created"],
  ]);
  // Returned definitions are copies: callers cannot mutate the registry.
  m.properties.name.type = "integer";
  assert.equal(r.getObjectType("Mind").properties.name.type, "string");
});

test("invalid object types are refused with every problem listed", () => {
  const r = new OntologyRegistry();
  throwsCode(() => r.registerObjectType({ apiName: "1bad", primaryKey: "x", properties: {} }), "invalid_definition");
  try {
    r.registerObjectType({
      apiName: "T",
      primaryKey: "nope",
      tags: ["ok", "bad tag"],
      properties: { a: "float", "b-c": "string", e: { type: "enum", values: [] }, l: { type: "array" } },
    });
    assert.fail("should throw");
  } catch (e) {
    assert.equal(e.code, "invalid_definition");
    const d = e.details.join("\n");
    for (const s of ["unknown type \"float\"", "property name", "enum", "items", "primaryKey", "bad tag"]) assert.match(d, new RegExp(s));
  }
  throwsCode(() => r.registerObjectType({ apiName: "T", primaryKey: "f", properties: { f: "boolean" } }), "invalid_definition", /string or integer/);
  assert.equal(r.objectTypes.size, 0);
});

test("re-registering the same definition is a no-op; additive change bumps the version", () => {
  const r = reg();
  const again = r.registerObjectType({
    apiName: "Mind",
    primaryKey: "id",
    tags: ["core"],
    properties: { name: { type: "string", required: true, maxLength: 80 }, id: "string" },
  });
  assert.equal(again.version, 1);
  const v2 = r.registerObjectType({
    apiName: "Mind",
    primaryKey: "id",
    tags: ["core"],
    properties: { id: "string", name: { type: "string", required: true, maxLength: 120 }, persona: "string" },
  });
  assert.equal(v2.version, 2);
  assert.equal(v2.createdAt, r.getObjectType("Mind").createdAt);
  assert.notEqual(v2.updatedAt, v2.createdAt);
  assert.deepEqual(r.history.at(-1), { kind: "objectType", apiName: "Mind", version: 2, change: "updated", at: v2.updatedAt });
});

test("breaking object type changes need allowBreaking and are recorded as breaking", () => {
  const r = reg();
  const cases = [
    [{ id: "string" }, /name removed/],
    [{ id: "string", name: { type: "integer", required: true } }, /type string -> integer/],
    [{ id: "string", name: { type: "string", required: true }, age: { type: "integer", required: true } }, /new required property age/],
    [{ id: "string", name: { type: "string", required: true, maxLength: 10 } }, /maxLength tightened/],
  ];
  for (const [properties, re] of cases) {
    throwsCode(() => r.registerObjectType({ apiName: "Mind", primaryKey: "id", tags: ["core"], properties }), "breaking_change", re);
  }
  throwsCode(() => r.registerObjectType({
    apiName: "Goal", primaryKey: "id",
    properties: { id: "string", mindId: { type: "string", required: true }, status: { type: "enum", values: ["open"], required: true } },
  }), "breaking_change", /lost enum values/);
  assert.equal(r.getObjectType("Mind").version, 1);
  const v2 = r.registerObjectType({ apiName: "Mind", primaryKey: "id", properties: { id: "string" } }, { allowBreaking: true });
  assert.equal(v2.version, 2);
  assert.deepEqual(r.history.at(-1).breaking, ["property name removed"]);
});

test("link types check endpoints, cardinality and deprecation", () => {
  const r = reg();
  const l = r.registerLinkType({ apiName: "pursues", from: "Mind", to: "Goal", cardinality: "one-to-many", inverseName: "pursuedBy" });
  assert.equal(l.version, 1);
  assert.equal(l.directional, true);
  throwsCode(() => r.registerLinkType({ apiName: "x", from: "Mind", to: "Nope", cardinality: "one-to-many" }), "invalid_definition", /to must name/);
  throwsCode(() => r.registerLinkType({ apiName: "x", from: "Mind", to: "Goal", cardinality: "some" }), "invalid_definition", /cardinality/);
  throwsCode(() => r.registerLinkType({ apiName: "Mind", from: "Mind", to: "Goal", cardinality: "one-to-one" }), "invalid_definition", /already an object type/);
  // Loosening cardinality is fine; tightening is breaking.
  assert.equal(r.registerLinkType({ apiName: "pursues", from: "Mind", to: "Goal", cardinality: "many-to-many", inverseName: "pursuedBy" }).version, 2);
  throwsCode(() => r.registerLinkType({ apiName: "pursues", from: "Mind", to: "Goal", cardinality: "one-to-one", inverseName: "pursuedBy" }), "breaking_change", /tightened/);
  throwsCode(() => r.registerLinkType({ apiName: "pursues", from: "Goal", to: "Mind", cardinality: "many-to-many", inverseName: "pursuedBy" }), "breaking_change", /endpoints/);
  assert.deepEqual(r.linksOf("Goal").map((x) => x.apiName), ["pursues"]);

  r.registerObjectType({ apiName: "Old", primaryKey: "id", properties: { id: "string" }, deprecated: { reason: "use Mind", replacedBy: "Mind" } });
  throwsCode(() => r.registerLinkType({ apiName: "oldLink", from: "Old", to: "Goal", cardinality: "one-to-one" }), "invalid_definition", /deprecated: use Mind/);
  assert.deepEqual(r.list("objectType", { includeDeprecated: false }).map((x) => x.apiName), ["Goal", "Mind"]);
  assert.deepEqual(r.list("objectType", { tag: "core" }).map((x) => x.apiName), ["Mind"]);
});

test("object writes are validated against their type", () => {
  const r = reg();
  const ok = r.validateObject("Goal", { id: "g1", mindId: "m1", status: "open", dueAt: "2026-12-31T00:00:00Z", labels: ["a"] });
  assert.equal(r.keyOf("Goal", ok), "g1");
  try {
    r.validateObject("Goal", { id: 5, status: "done", priority: 1.5, dueAt: "tomorrow", labels: ["a", 2], extra: 1 });
    assert.fail("should throw");
  } catch (e) {
    assert.equal(e.code, "invalid_object");
    const d = e.details.join("\n");
    for (const s of ["id must be a string", "status must be one of", "priority must be an integer", "dueAt must be an ISO", "labels\\[1\\] must be a string", "unknown property extra", "mindId is required"]) {
      assert.match(d, new RegExp(s));
    }
  }
  assert.deepEqual(r.validateObject("Goal", { status: "completed" }, { partial: true }), { status: "completed" });
  throwsCode(() => r.validateObject("Goal", { id: null }, { partial: true }), "invalid_object", /id is required/);
  throwsCode(() => r.validateObject("Mind", { id: "m", name: "x".repeat(81) }), "invalid_object", /longer than 80/);
  throwsCode(() => r.validateObject("Nope", {}), "unknown_type");
});

test("metrics: one canonical computation, validated and versioned", () => {
  const r = reg();
  const rate = r.registerMetric({
    apiName: "goal_completion_rate",
    objectType: "Goal",
    aggregation: "ratio",
    unit: "ratio",
    numerator: { filter: [{ property: "status", op: "eq", value: "completed" }] },
    denominator: { filter: [{ property: "status", op: "in", value: ["open", "completed"] }] },
  });
  assert.equal(rate.version, 1);
  r.registerMetric({ apiName: "open_goals", objectType: "Goal", aggregation: "count", filter: [{ property: "status", op: "eq", value: "open" }] });
  r.registerMetric({ apiName: "avg_priority", objectType: "Goal", aggregation: "avg", property: "priority" });
  r.registerMetric({ apiName: "next_due", objectType: "Goal", aggregation: "min", property: "dueAt", filter: [{ property: "dueAt", op: "exists" }] });

  throwsCode(() => r.registerMetric({ apiName: "bad", objectType: "Goal", aggregation: "sum", property: "status" }), "invalid_definition", /sum cannot use enum/);
  throwsCode(() => r.registerMetric({ apiName: "bad", objectType: "Goal", aggregation: "count", filter: [{ property: "status", op: "eq", value: "nah" }] }), "invalid_definition", /must be one of/);
  throwsCode(() => r.registerMetric({ apiName: "bad", objectType: "Goal", aggregation: "count", filter: [{ property: "labels", op: "gt", value: 1 }] }), "invalid_definition", /ordered/);
  throwsCode(() => r.registerMetric({ apiName: "bad", objectType: "Nope", aggregation: "count" }), "invalid_definition", /objectType/);

  // Description-only edits bump the version; computation edits are breaking.
  assert.equal(r.registerMetric({ apiName: "avg_priority", objectType: "Goal", aggregation: "avg", property: "priority", description: "mean" }).version, 2);
  throwsCode(() => r.registerMetric({ apiName: "avg_priority", objectType: "Goal", aggregation: "max", property: "priority", description: "mean" }), "breaking_change", /computation changed/);

  const goals = [
    { id: "1", mindId: "m", status: "completed", priority: 3, dueAt: "2026-12-25T00:00:00Z" },
    { id: "2", mindId: "m", status: "open", priority: 1, dueAt: "2026-12-22T00:00:00Z" },
    { id: "3", mindId: "m", status: "open" },
    { id: "4", mindId: "m", status: "abandoned", priority: 8 },
  ];
  assert.equal(computeMetric(r, "goal_completion_rate", goals), 1 / 3);
  assert.equal(computeMetric(r, "open_goals", goals), 2);
  assert.equal(computeMetric(r, "avg_priority", goals), 4);
  assert.equal(computeMetric(r, "next_due", goals), "2026-12-22T00:00:00Z");
  assert.equal(computeMetric(r, "goal_completion_rate", []), null);
  assert.equal(computeMetric(r, "avg_priority", []), null);
  throwsCode(() => computeMetric(r, "nope", goals), "unknown_metric");
});

test("toJSON/fromJSON round-trips versions and history, and refuses tampered snapshots", () => {
  const r = reg();
  r.registerObjectType({ apiName: "Mind", primaryKey: "id", tags: ["core"], properties: { id: "string", name: { type: "string", required: true, maxLength: 80 }, bio: "string" } });
  r.registerLinkType({ apiName: "pursues", from: "Mind", to: "Goal", cardinality: "one-to-many" });
  r.registerMetric({ apiName: "goals", objectType: "Goal", aggregation: "count" });
  r.registerObjectType({ apiName: "Goal", primaryKey: "id", properties: r.getObjectType("Goal").properties, deprecated: { reason: "test" } });
  const snap = JSON.parse(JSON.stringify(r.toJSON()));
  const back = OntologyRegistry.fromJSON(snap);
  assert.deepEqual(back.toJSON(), r.toJSON());
  assert.equal(back.getObjectType("Mind").version, 2);

  const bad = structuredClone(snap);
  bad.objectTypes.find((t) => t.apiName === "Mind").properties.name.type = "float";
  throwsCode(() => OntologyRegistry.fromJSON(bad), "invalid_definition");
  throwsCode(() => OntologyRegistry.fromJSON({ format: "other" }), "invalid_snapshot");
});

test("inherited Object.prototype names are not properties", async () => {
  const { OntologyRegistry, OntologyObjects, OntologyQuery, OntologyError } = await import("../src/lib/ontology.js");
  const r = new OntologyRegistry();
  const code = (fn) => { try { fn(); } catch (e) { return e instanceof OntologyError ? e.code : "other"; } return "none"; };
  assert.equal(code(() => r.registerObjectType({ apiName: "Bad", primaryKey: "constructor", properties: { id: "string" } })), "invalid_definition");
  r.registerObjectType({ apiName: "G", primaryKey: "id", properties: { id: "string" } });
  assert.throws(() => r.validateObject("G", { id: "a", toString: "x" }), (e) => e.details.includes("unknown property toString"));
  const q = new OntologyQuery(new OntologyObjects(r));
  assert.equal(code(() => q.search("G", { select: ["constructor"] })), "invalid_query");
  assert.equal(code(() => q.search("G", { orderBy: "toString" })), "invalid_query");
  assert.equal(code(() => q.search("G", { filter: [{ property: "constructor", op: "eq", value: 1 }] })), "invalid_filter");
});

test("setDeprecation deprecates and restores with version bumps and history", () => {
  const r = new OntologyRegistry();
  r.registerObjectType({ apiName: "Old", primaryKey: "id", properties: { id: { type: "string", required: true } } });
  r.registerObjectType({ apiName: "New", primaryKey: "id", properties: { id: { type: "string", required: true } } });
  const d = r.setDeprecation("objectType", "Old", { reason: "superseded", replacedBy: "New" });
  assert.equal(d.version, 2);
  assert.equal(d.deprecated.replacedBy, "New");
  assert.equal(r.setDeprecation("objectType", "Old", { reason: "superseded", replacedBy: "New" }).version, 2, "idempotent");
  assert.equal(r.setDeprecation("objectType", "Old", null).version, 3);
  assert.deepEqual(r.history.filter((h) => h.apiName === "Old").map((h) => h.change), ["created", "deprecated", "restored"]);
  assert.throws(() => r.setDeprecation("objectType", "Nope", null), { code: "not_found" });
  assert.throws(() => r.setDeprecation("widget", "Old", null), { code: "unknown_kind" });
  assert.throws(() => r.setDeprecation("objectType", "Old", { reason: "x", replacedBy: "Missing" }), { code: "invalid_definition" });
  assert.throws(() => r.setDeprecation("objectType", "Old", { reason: "" }), { code: "invalid_definition" });
});

test("registerLinkType rejects deprecated endpoints unless allowDeprecated is set", () => {
  const r = new OntologyRegistry();
  const t = (n) => ({ apiName: n, primaryKey: "id", properties: { id: { type: "string", required: true } } });
  r.registerObjectType(t("A"));
  r.registerObjectType(t("B"));
  r.setDeprecation("objectType", "B", { reason: "retired" });
  const link = { apiName: "a_to_b", from: "A", to: "B", cardinality: "one-to-many" };
  assert.throws(() => r.registerLinkType(link), { code: "invalid_definition" });
  assert.equal(r.registerLinkType(link, { allowDeprecated: true }).apiName, "a_to_b");
});
