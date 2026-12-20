# 1MIND Ontology (Databricks "Unity Ontology" style)

One governed definition of what the business objects are, how they connect and how each metric is
computed, so AI agents stop guessing where to look and how to compute answers.

Code: `src/lib/ontology.js` (entry point) and `src/lib/ontology/`. Plain Node ESM, no dependencies.
Tests: `test/ontology-*.test.js` (run by `npm test`).

## Status

| Piece | State |
|---|---|
| Registry: object types, link types, metrics, validation, versioning | done (`registry.js`) |
| Object store: instances, links with cardinality, persistence | done (`objects.js`) |
| Lineage / provenance graph, impact analysis | done (`lineage.js`) |
| Action types, policies, dry-run, hash-chained audit | done (`actions.js`) |
| Query engine (search, traversal, paths, group-by metrics) | done (`query.js`) |
| 1MIND seed domain (Mind, Memory, Goal, Conversation, Task, Tool) | next |
| HTTP / agent tool surface | planned |

## Registry

```js
import { OntologyRegistry, computeMetric } from "../src/lib/ontology.js";
const r = new OntologyRegistry();
r.registerObjectType({ apiName: "Goal", primaryKey: "id", properties: {
  id: "string",
  status: { type: "enum", values: ["open", "completed"], required: true },
} });
```

### Object Types
`{ apiName, displayName?, description?, primaryKey, properties, tags?, deprecated? }`

- `apiName`, property names: `^[A-Za-z][A-Za-z0-9_]{0,63}$`.
- Property types: `string` (optional `maxLength`), `integer`, `number`, `boolean`, `timestamp`
  (ISO 8601 with zone), `enum` (`values`), `array` (`items`, no nesting), `json`.
  A property is `"type"` or `{ type, required?, description?, ... }`.
- The primary key must be a declared `string`/`integer` property; it is always required.
- `deprecated: { reason, replacedBy? }` keeps the type readable but refuses new writes and new links to it.

### Link Types
`{ apiName, from, to, cardinality, directional? (default true), inverseName?, description?, tags?, deprecated? }`

`cardinality` is `one-to-one`, `one-to-many`, `many-to-one` or `many-to-many`; both ends must be registered,
non-deprecated object types.

### Metrics (governed KPIs)
Each metric has exactly one canonical, declarative computation over one object type:

- `{ aggregation: "count", filter? }`
- `{ aggregation: "sum" | "avg", property (numeric), filter? }`
- `{ aggregation: "min" | "max", property (integer, number, timestamp or string), filter? }`
- `{ aggregation: "ratio", numerator: { filter? }, denominator: { filter? } }` counts objects matching
  numerator and denominator among those matching denominator.

`filter` is a list of `{ property, op, value }` clauses that must all hold; `op` is one of
`eq ne gt gte lt lte in exists`. Values are type-checked against the property at registration.
`computeMetric(registry, apiName, objects)` evaluates it; empty `avg/min/max` and a zero ratio denominator
give `null`, not 0.

### Versioning and governance
- Registering an identical definition is a no-op. Any change bumps `version` and appends to `history`
  (`{ kind, apiName, version, change, at, breaking? }`).
- Breaking changes are refused unless `{ allowBreaking: true }` is passed: removing a property, changing its
  type or item type, making it required, adding a required property, dropping enum values, tightening
  `maxLength`, changing the primary key, changing link endpoints/direction, tightening cardinality, and any
  change to how a metric is computed (description/unit/tags edits are not breaking).
- `validateObject(type, obj, { partial })` checks a write and lists every problem in
  `OntologyError.details` (`code`: `invalid_object`, `invalid_definition`, `breaking_change`,
  `unknown_type`, `unknown_metric`, `invalid_snapshot`).
- `toJSON()` / `OntologyRegistry.fromJSON()` serialise the whole registry; loading re-validates every
  definition, so a hand-edited or damaged snapshot is refused rather than trusted.

## Object store

`OntologyObjects` holds instances of registered object types and the links between them
(`src/lib/ontology/objects.js`).

```js
import { OntologyObjects, saveOntology, loadOntology } from "../src/lib/ontology.js";
const s = new OntologyObjects(registry);
s.put("Mind", { id: "m1", name: "Ada" });        // full validation; version 1
s.patch("Mind", "m1", { name: "Ada L." });        // merged, re-validated; version 2 (PK cannot change)
s.link("hasMemory", "m1", 1);                     // endpoints must exist; cardinality enforced
s.neighbours("Mind", "m1", { direction: "out" }); // [{ linkType, direction, objectType, key, data }]
s.delete("Memory", 1, { cascade: true });         // refused while linked, unless cascade
saveOntology(registry, s);                        // data/ontology.json (sealed when INF512_MASTER_KEY is set)
const { registry: r2, objects: s2 } = loadOntology(); // null if never saved
```

- Primary keys are typed: an integer key `1` and the string `"1"` are different objects.
- Cardinality: `one-to-many` lets each target have one source (a Memory belongs to one Mind);
  `many-to-one` lets each source have one target; `one-to-one` both; `many-to-many` no limit.
  Linking the same pair twice is a no-op. A non-directional link between objects of one type
  treats `(a, b)` and `(b, a)` as the same link and is followed in either direction.
- Deprecated object or link types refuse new writes; existing data still loads from snapshots.
- `fromJSON` / `loadOntology` re-validate every object, link endpoint and cardinality, so a
  tampered or hand-edited file is refused rather than loaded half-valid.

## Lineage and provenance

`OntologyLineage` (`src/lib/ontology/lineage.js`) is a DAG of where data comes from and who reads it,
at object level and field/column level. Node ids are `kind:name` or `kind:name#field`:

| kind | meaning | field |
|---|---|---|
| `source` | upstream table, file or dataset | column |
| `transform` | job or code that reshapes data | - |
| `objectType`, `linkType`, `metric` | registry definitions (must be registered) | objectType property |
| `action` | Action Type (governed write) | - |
| `consumer` | agent, API route, dashboard | - |

```js
import { OntologyLineage } from "../src/lib/ontology.js";
const g = new OntologyLineage(registry);
g.syncFromRegistry();   // metric <- its key, aggregated and filtered fields; linkType <- endpoint keys
g.addEdge("source:supabase.memories#recall_flag", "objectType:Memory#recalled", { transform: "etl.memories" });
g.addEdge("metric:recallRate", "consumer:agent:coach");
g.impact("source:supabase.memories#recall_flag");   // Memory#recalled, metric recallRate, agent coach
g.provenance("consumer:agent:coach");                // everything that number is derived from
```

- Edges point downstream. Each node and edge records `createdAt`, `lastObservedAt`; re-adding an
  edge counts another observation instead of duplicating it.
- Edges that would close a cycle, self edges and object-to-own-field edges are refused.
- Impact semantics: an object-level edge means "reads/produces the whole object", so a field change
  also reaches readers of its whole object, and a whole-object change reaches readers of any field.
  `impact()` / `provenance()` return nodes with `depth` and `via`, and take `{ maxDepth, kinds }`.
- `syncFromRegistry()` is idempotent and drops its own derived edges when a metric definition
  changes; hand-written edges are never touched.
- Persisted with the ontology: `saveOntology(registry, objects, name, { lineage })`;
  `loadOntology()` returns `{ registry, objects, lineage }` and re-validates every node, edge,
  registry reference and acyclicity (files saved without lineage load with an empty graph).

## Actions, policies and audit
`OntologyActions` (`src/lib/ontology/actions.js`) is the only sanctioned write path for people and
agents. An Action Type is declarative JSON bound to one Object Type:

```js
actions.register({
  apiName: "complete_task", objectType: "Task", target: "taskId",
  parameters: { taskId: "string" },                       // same type specs as properties
  preconditions: [{ property: "done", op: "eq", value: false, message: "task is already done" }],
  policy: {
    roles: ["owner", "agent"],                              // RBAC: any one of these
    actor: [{ attribute: "id", op: "ne", value: "banned" }], // ABAC on actor id/roles/attributes
    row: [{ property: "mind", op: "eq", value: { actor: "mind" } }], // target row must match
    columns: ["done", "doneAt"],                            // only these properties may be written
  },
  effects: [{ op: "patch", values: { done: true, doneAt: { now: true } } }],
});
```

- Effects: `create` (any object type, refuses an existing key), `patch` (the target), `link`,
  `unlink`. Values are literals or expressions `{ param }`, `{ actor }`, `{ target }`,
  `{ now: true }`, `{ const }`. Definitions are validated on registration (types, parameter refs,
  primary-key type of `target`, columns, link types); changing one bumps its `version`.
- `run(action, params, actor, { dryRun })` with `actor = { id, roles, attributes }`: parameters are
  type-checked (unknown ones refused), the target loaded, policy checked, then preconditions, then the
  effects are applied against a snapshot of the store. Any error (schema, cardinality, conflict,
  column policy) rolls everything back. `dryRun` returns the same plan (`before`/`after` per object,
  links) and always rolls back.
- Result: `{ ok, outcome, plan, error?, auditSeq, auditHash }`, outcome `committed`, `dry_run`,
  `denied` or `failed`. Denials and failed checks are returned, not thrown.
- Audit: every run (including dry runs and denials) is appended to `OntologyAuditLog`, an
  append-only SHA-256 hash chain: `hash = sha256(prevHash + canonicalJSON(entry without hash))`,
  genesis `prevHash` is 64 zeros. Entries are frozen; reads return copies; `verify()` recomputes the
  chain. Committed and denied runs are mirrored into the repo audit log (`audit.jsonl`) as
  `ontology.action.committed|denied` with the chain seq and hash.
- `toolDescriptors()` gives MCP-style tools (`ontology.action.<name>` with a JSON Schema input).
- `syncLineage(lineage)` adds `action:<name> -> objectType:<T>#<prop>` (and link type) edges, so
  `impact("action:set_goal")` shows the fields, metrics and consumers an action can affect.
- Persisted with the ontology: `saveOntology(r, objects, name, { lineage, actions })`;
  `loadOntology()` also returns `actions`. A persisted audit chain that fails verification
  (edited, removed or reordered entries) refuses to load (`audit_tampered`).

## Query engine

```js
import { OntologyQuery } from "../src/lib/ontology.js";
const q = new OntologyQuery(objects); // reads the live store; works the same after loadOntology()
```

All limits are clamped (`QUERY_LIMITS`: depth <= 6, limit <= 1000, paths <= 100, at most 10 000 objects
visited per walk) so an agent cannot ask for an unbounded scan. Filters use the registry's
`{ property, op, value }` clauses and are validated against the schema (`invalid_filter`).

- `search(type, { filter, orderBy, limit, offset, select })` returns `{ total, items, indexed }`.
  `orderBy` is `"prop"`, `"-prop"` or `[{ property, direction }]`; missing values sort last; ties break
  on the primary key. `eq`/`in` clauses on scalar properties use equality indexes that are built lazily
  and rebuilt whenever the store's `revision` changes (also after an action dry-run or rollback).
- `traverse(type, key, { linkTypes, direction, maxDepth, limit, objectTypes })`: breadth-first walk; each
  object is reported once at its shortest depth with `via: { linkType, direction, from }`.
  `objectTypes` limits what is reported, not what is walked through.
- `paths(from, to, { linkTypes, direction, maxDepth, maxPaths })`: cycle-free multi-hop paths, shortest first.
- `aggregate(metric, { filter, groupBy, limit })`: the metric's canonical computation (`computeMetric`),
  overall (`value`, `count`) and per group. `groupBy` entries: `"property"`,
  `{ property, bucket: "day"|"month"|"year" }` for timestamps (UTC), or `{ linkType, direction }` to group
  by the linked object's key (e.g. goal completion per Mind; an object with no link is in the `null` group).
  A query can narrow rows and split them, never change how the number is computed.

## Extending
Register new object types, links and metrics through the registry API (never by editing stored JSON);
pick `apiName`s once, since renaming is a remove plus add (breaking).
