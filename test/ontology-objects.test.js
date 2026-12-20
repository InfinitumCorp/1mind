import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { OntologyRegistry, OntologyError, OntologyObjects, saveOntology, loadOntology, computeMetric } from "../src/lib/ontology.js";
import { DATA } from "../src/config.js";

function clock() {
  let t = Date.parse("2026-12-20T00:00:00Z");
  return () => new Date((t += 1000));
}

function setup() {
  const r = new OntologyRegistry({ now: clock() });
  r.registerObjectType({ apiName: "Mind", primaryKey: "id", properties: { id: "string", name: { type: "string", required: true } } });
  r.registerObjectType({
    apiName: "Memory", primaryKey: "id",
    properties: { id: "integer", text: { type: "string", required: true }, recalled: "boolean" },
  });
  r.registerObjectType({ apiName: "Profile", primaryKey: "id", properties: { id: "string" } });
  r.registerLinkType({ apiName: "hasMemory", from: "Mind", to: "Memory", cardinality: "one-to-many" });
  r.registerLinkType({ apiName: "hasProfile", from: "Mind", to: "Profile", cardinality: "one-to-one" });
  r.registerLinkType({ apiName: "related", from: "Memory", to: "Memory", cardinality: "many-to-many", directional: false });
  r.registerMetric({
    apiName: "recallRate", objectType: "Memory", aggregation: "ratio",
    numerator: { filter: [{ property: "recalled", op: "eq", value: true }] },
  });
  return { r, s: new OntologyObjects(r) };
}

const throwsCode = (fn, code) => assert.throws(fn, (e) => e instanceof OntologyError && e.code === code);

test("put validates, versions records and patch merges and re-validates", () => {
  const { s } = setup();
  const a = s.put("Mind", { id: "m1", name: "Ada" });
  assert.equal(a.version, 1);
  throwsCode(() => s.put("Mind", { id: "m2" }), "invalid_object");
  throwsCode(() => s.put("Mind", { id: "m2", name: "x", extra: 1 }), "invalid_object");
  throwsCode(() => s.put("Nope", { id: "x" }), "unknown_type");
  const b = s.patch("Mind", "m1", { name: "Ada L." });
  assert.equal(b.version, 2);
  assert.equal(b.createdAt, a.createdAt);
  assert.equal(s.get("Mind", "m1").data.name, "Ada L.");
  throwsCode(() => s.patch("Mind", "m1", { name: 5 }), "invalid_object");
  throwsCode(() => s.patch("Mind", "m1", { name: null }), "invalid_object");
  throwsCode(() => s.patch("Mind", "m1", { id: "m9" }), "invalid_object");
  throwsCode(() => s.patch("Mind", "zz", { name: "q" }), "not_found");
  // integer primary key: "1" is not 1
  s.put("Memory", { id: 1, text: "t" });
  assert.ok(s.has("Memory", 1));
  throwsCode(() => s.get("Memory", "1"), "invalid_key");
  // returned records are copies
  s.get("Mind", "m1").data.name = "hacked";
  assert.equal(s.get("Mind", "m1").data.name, "Ada L.");
});

test("links enforce endpoints and cardinality", () => {
  const { s } = setup();
  s.put("Mind", { id: "m1", name: "A" });
  s.put("Mind", { id: "m2", name: "B" });
  s.put("Memory", { id: 1, text: "x" });
  s.put("Memory", { id: 2, text: "y" });
  s.put("Profile", { id: "p1" });
  s.put("Profile", { id: "p2" });
  s.link("hasMemory", "m1", 1);
  s.link("hasMemory", "m1", 2); // one source, many targets
  s.link("hasMemory", "m1", 1); // idempotent
  assert.equal(s.listLinks("hasMemory").length, 2);
  throwsCode(() => s.link("hasMemory", "m2", 1), "cardinality"); // memory 1 already owned
  throwsCode(() => s.link("hasMemory", "m1", 99), "not_found");
  throwsCode(() => s.link("hasMemory", "m1", "1"), "invalid_key");
  throwsCode(() => s.link("nope", "m1", 1), "unknown_link_type");
  s.link("hasProfile", "m1", "p1");
  throwsCode(() => s.link("hasProfile", "m1", "p2"), "cardinality");
  throwsCode(() => s.link("hasProfile", "m2", "p1"), "cardinality");
  // non-directional same-type link: (2,1) is (1,2)
  s.link("related", 2, 1);
  s.link("related", 1, 2);
  assert.equal(s.listLinks("related").length, 1);
  assert.equal(s.unlink("related", 1, 2), true);
  assert.equal(s.unlink("related", 1, 2), false);
  assert.equal(s.unlink("hasMemory", "m1", 2), true);
  s.link("hasMemory", "m2", 2); // freed
});

test("neighbours follow direction; delete refuses linked objects unless cascade", () => {
  const { s } = setup();
  s.put("Mind", { id: "m1", name: "A" });
  s.put("Memory", { id: 1, text: "x" });
  s.put("Memory", { id: 2, text: "y" });
  s.link("hasMemory", "m1", 1);
  s.link("hasMemory", "m1", 2);
  s.link("related", 2, 1);
  assert.deepEqual(s.neighbours("Mind", "m1").map((n) => n.key), [1, 2]);
  assert.deepEqual(s.neighbours("Mind", "m1", { direction: "in" }), []);
  const n1 = s.neighbours("Memory", 1);
  assert.deepEqual(n1.map((n) => [n.linkType, n.direction, n.objectType, n.key]), [["hasMemory", "in", "Mind", "m1"], ["related", "in", "Memory", 2]]);
  assert.equal(n1[0].data.name, "A");
  // non-directional links are followed with any direction
  assert.equal(s.neighbours("Memory", 1, { linkType: "related", direction: "out" }).length, 1);
  assert.equal(s.neighbours("Memory", 2, { linkType: "related", direction: "out" }).length, 1);
  throwsCode(() => s.delete("Memory", 1), "has_links");
  assert.deepEqual(s.delete("Memory", 1, { cascade: true }), { deleted: true, linksRemoved: 2 });
  assert.equal(s.listLinks("hasMemory").length, 1);
  assert.equal(s.listLinks("related").length, 0);
  assert.deepEqual(s.delete("Memory", 1), { deleted: false, linksRemoved: 0 });
});

test("list filters feed governed metrics", () => {
  const { s, r } = setup();
  s.put("Memory", { id: 1, text: "a", recalled: true });
  s.put("Memory", { id: 2, text: "b", recalled: false });
  s.put("Memory", { id: 3, text: "c", recalled: true });
  s.put("Memory", { id: 4, text: "d" });
  assert.deepEqual(s.list("Memory", { filter: [{ property: "recalled", op: "eq", value: true }] }).map((m) => m.id), [1, 3]);
  assert.equal(computeMetric(r, "recallRate", s.list("Memory")), 0.5);
  assert.equal(s.count("Memory"), 4);
});

test("snapshot round-trip re-validates; tampered snapshots are refused", () => {
  const { r, s } = setup();
  s.put("Mind", { id: "m1", name: "A" });
  s.put("Mind", { id: "m2", name: "B" });
  s.put("Memory", { id: 1, text: "x" });
  s.link("hasMemory", "m1", 1);
  const json = JSON.parse(JSON.stringify(s.toJSON()));
  const back = OntologyObjects.fromJSON(r, json);
  assert.deepEqual(back.toJSON(), s.toJSON());
  const bad = structuredClone(json);
  bad.objects.Mind[0].data.name = 7;
  throwsCode(() => OntologyObjects.fromJSON(r, bad), "invalid_object");
  const over = structuredClone(json);
  over.links.hasMemory.push({ from: "m2", to: 1, createdAt: "2026-12-20T00:00:00.000Z" });
  throwsCode(() => OntologyObjects.fromJSON(r, over), "cardinality");
  const dangling = structuredClone(json);
  dangling.links.hasMemory[0].to = 42;
  throwsCode(() => OntologyObjects.fromJSON(r, dangling), "not_found");
  throwsCode(() => OntologyObjects.fromJSON(r, { format: "x" }), "invalid_snapshot");
});

test("deprecated types refuse new writes but existing data still loads", () => {
  const { r, s } = setup();
  s.put("Mind", { id: "m1", name: "A" });
  s.put("Profile", { id: "p1" });
  s.link("hasProfile", "m1", "p1");
  r.registerObjectType({ apiName: "Profile", primaryKey: "id", properties: { id: "string" }, deprecated: { reason: "merged into Mind" } });
  r.registerLinkType({ apiName: "hasProfile", from: "Mind", to: "Profile", cardinality: "one-to-one", deprecated: { reason: "gone" } }, { allowDeprecated: true });
  throwsCode(() => s.put("Profile", { id: "p2" }), "invalid_object");
  throwsCode(() => s.link("hasProfile", "m1", "p1"), "deprecated");
  const back = OntologyObjects.fromJSON(r, s.toJSON());
  assert.equal(back.listLinks("hasProfile").length, 1);
  assert.ok(back.has("Profile", "p1"));
});

test("saveOntology/loadOntology persist registry and objects in the JSON store", () => {
  const { r, s } = setup();
  s.put("Mind", { id: "m1", name: "A" });
  s.put("Memory", { id: 1, text: "x", recalled: true });
  s.link("hasMemory", "m1", 1);
  const name = `ontology-test-${process.pid}`;
  assert.equal(loadOntology(name), null);
  saveOntology(r, s, name);
  assert.ok(fs.existsSync(path.join(DATA, name + ".json")));
  const back = loadOntology(name);
  assert.deepEqual(back.registry.toJSON(), r.toJSON());
  assert.deepEqual(back.objects.toJSON(), s.toJSON());
  assert.equal(computeMetric(back.registry, "recallRate", back.objects.list("Memory")), 1);
  throwsCode(() => saveOntology(new OntologyRegistry(), s, name), "invalid_input");
  fs.writeFileSync(path.join(DATA, name + ".json"), JSON.stringify({ format: "other" }));
  throwsCode(() => loadOntology(name), "invalid_snapshot");
});
