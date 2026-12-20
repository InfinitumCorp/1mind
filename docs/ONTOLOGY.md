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
| Lineage / impact analysis | next |
| Action types, policies, dry-run, hash-chained audit | planned |
| Query engine (search, traversal, group-by metrics) | planned |
| 1MIND seed domain (Mind, Memory, Goal, Conversation, Task, Tool) | planned |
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

## Extending
Register new object types, links and metrics through the registry API (never by editing stored JSON);
pick `apiName`s once, since renaming is a remove plus add (breaking).
