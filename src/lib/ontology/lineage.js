// Ontology lineage and provenance graph (Unity Catalog style).
//
// Nodes are things data flows through, at object level or field/column level:
//   source     upstream dataset, table or file          (field = column)
//   transform  job/code that reshapes data
//   objectType registered Object Type                    (field = property)
//   linkType   registered Link Type
//   metric     registered governed Metric
//   action     Action Type (governed write)
//   consumer   downstream reader: agent, API route, dashboard
// Node ids are "kind:name" or "kind:name#field".  Edges point downstream (from feeds to).
//
// Rules:
// - registry-backed kinds (objectType, linkType, metric) must exist in the registry; an objectType
//   field must be one of its properties. Only source and objectType nodes may carry a field.
// - the graph is a DAG: an edge that would close a cycle is refused.
// - every node and edge carries audit timestamps (createdAt, lastObservedAt) and an observation count.
//
// Impact semantics: an object-level edge means "reads/produces the whole object", so
//   - changing a field also reaches everything fed by its parent object node;
//   - changing an object reaches everything fed by any of its fields.
// impact() walks downstream, provenance() walks upstream with the mirrored rule.
//
// syncFromRegistry() derives field-level edges from the registry itself: a metric depends on its
// object type's primary key (row identity), its aggregated property and every filtered property; a
// link type depends on the primary keys of both endpoint types.
import { OntologyError, OntologyRegistry } from "./registry.js";

export const LINEAGE_KINDS = Object.freeze(["source", "transform", "objectType", "linkType", "metric", "action", "consumer"]);
const REGISTRY_KINDS = { objectType: "objectTypes", linkType: "linkTypes", metric: "metrics" };
const FIELD_KINDS = new Set(["source", "objectType"]);
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,127}$/;
const FIELD = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Parse "kind:name#field" or { kind, name, field } into a validated ref. */
export function parseLineageRef(ref) {
  let kind, name, field;
  if (typeof ref === "string") {
    const i = ref.indexOf(":");
    if (i < 1) throw new OntologyError("invalid_ref", `lineage ref ${JSON.stringify(ref)} must be "kind:name" or "kind:name#field"`);
    kind = ref.slice(0, i);
    const rest = ref.slice(i + 1);
    const h = rest.indexOf("#");
    name = h < 0 ? rest : rest.slice(0, h);
    field = h < 0 ? undefined : rest.slice(h + 1);
  } else if (isObj(ref)) {
    ({ kind, name, field } = ref);
  } else {
    throw new OntologyError("invalid_ref", "lineage ref must be a string or { kind, name, field? }");
  }
  const errs = [];
  if (!LINEAGE_KINDS.includes(kind)) errs.push(`kind must be one of ${LINEAGE_KINDS.join(", ")} (got ${JSON.stringify(kind)})`);
  if (typeof name !== "string" || !NAME.test(name)) errs.push(`name must match ${NAME} (got ${JSON.stringify(name)})`);
  if (field !== undefined && field !== null) {
    if (typeof field !== "string" || !FIELD.test(field)) errs.push(`field must match ${FIELD} (got ${JSON.stringify(field)})`);
    else if (!FIELD_KINDS.has(kind)) errs.push(`${kind} nodes have no fields`);
  } else field = undefined;
  if (errs.length) throw new OntologyError("invalid_ref", "invalid lineage ref", errs);
  return { kind, name, field, id: `${kind}:${name}${field ? `#${field}` : ""}` };
}

export class OntologyLineage {
  /** @param {OntologyRegistry} [registry] @param {{ now?: () => Date }} [opts] */
  constructor(registry, opts = {}) {
    if (registry !== undefined && registry !== null && !(registry instanceof OntologyRegistry)) {
      throw new OntologyError("invalid_input", "registry must be an OntologyRegistry");
    }
    this.registry = registry || null;
    this.now = opts.now || registry?.now || (() => new Date());
    /** @type {Map<string, any>} */ this.nodes = new Map();
    /** @type {Map<string, any>} id "from->to" -> edge */ this.edges = new Map();
    /** @type {Map<string, Set<string>>} */ this.out = new Map();
    /** @type {Map<string, Set<string>>} */ this.in = new Map();
    /** @type {Map<string, Set<string>>} object node id -> its field node ids */ this.fields = new Map();
  }

  #checkRegistry(r) {
    const reg = this.registry;
    const mapName = REGISTRY_KINDS[r.kind];
    if (!mapName || !reg) return;
    const def = reg[mapName].get(r.name);
    if (!def) throw new OntologyError("unknown_type", `${r.kind} ${JSON.stringify(r.name)} is not registered`);
    if (r.field !== undefined && !Object.hasOwn(def.properties, r.field)) {
      throw new OntologyError("unknown_property", `${r.name} has no property ${JSON.stringify(r.field)}`);
    }
  }

  /**
   * Add (or re-observe) a node. Returns the stored node.
   * @param {string | { kind: string, name: string, field?: string, description?: string, owner?: string, tags?: string[] }} ref
   */
  addNode(ref, meta = {}) {
    const r = parseLineageRef(ref);
    const m = { ...(isObj(ref) ? ref : {}), ...meta };
    this.#checkRegistry(r);
    if (m.tags !== undefined && (!Array.isArray(m.tags) || m.tags.some((t) => typeof t !== "string"))) {
      throw new OntologyError("invalid_input", "tags must be an array of strings");
    }
    const at = this.now().toISOString();
    const prev = this.nodes.get(r.id);
    if (prev) {
      prev.lastObservedAt = at;
      if (typeof m.description === "string") prev.description = m.description;
      if (typeof m.owner === "string") prev.owner = m.owner;
      return structuredClone(prev);
    }
    const node = {
      id: r.id, kind: r.kind, name: r.name, ...(r.field ? { field: r.field } : {}),
      description: typeof m.description === "string" ? m.description : "",
      owner: typeof m.owner === "string" ? m.owner : "",
      tags: [...new Set(m.tags || [])].sort(),
      createdAt: at, lastObservedAt: at,
    };
    this.nodes.set(r.id, node);
    this.out.set(r.id, new Set());
    this.in.set(r.id, new Set());
    if (r.field) {
      const parent = `${r.kind}:${r.name}`;
      if (!this.nodes.has(parent)) this.addNode({ kind: r.kind, name: r.name });
      this.fields.get(parent).add(r.id);
    } else this.fields.set(r.id, this.fields.get(r.id) || new Set());
    return structuredClone(node);
  }

  // Does a downstream walk from `from` reach `to`, using the same object/field expansion as impact()?
  // An object node and its field nodes count as the same place, so T -> objectType:A closes a loop
  // with objectType:A#x -> T even though no plain edge path connects A to A#x.
  #reaches(from, to) {
    const t = this.nodes.get(to);
    const tParent = t.field ? `${t.kind}:${t.name}` : null;
    const seen = new Set([from]);
    const stack = [from];
    while (stack.length) {
      const n = stack.pop();
      if (n === to || n === tParent || (!t.field && this.fields.get(to)?.has(n))) return true;
      for (const h of this.#hops(n, "down")) if (!seen.has(h.id)) seen.add(h.id), stack.push(h.id);
    }
    return false;
  }

  /**
   * Record that `from` feeds `to` (nodes are created on first use). Re-adding an edge updates its
   * lastObservedAt and count. Refuses self edges, object<->own-field edges and cycles.
   */
  addEdge(from, to, { transform, note } = {}) {
    const a = parseLineageRef(from);
    const b = parseLineageRef(to);
    if (a.id === b.id) throw new OntologyError("invalid_edge", `${a.id} cannot feed itself`);
    if (a.kind === b.kind && a.name === b.name && (!a.field || !b.field)) {
      throw new OntologyError("invalid_edge", `${a.id} -> ${b.id} links an object to its own field`);
    }
    if (transform !== undefined && (typeof transform !== "string" || !transform.trim())) {
      throw new OntologyError("invalid_edge", "transform must be a non-empty string");
    }
    this.#checkRegistry(a);
    this.#checkRegistry(b);
    const id = `${a.id}->${b.id}`;
    const at = this.now().toISOString();
    const prev = this.edges.get(id);
    if (prev) {
      prev.lastObservedAt = at;
      prev.observations += 1;
      return structuredClone(prev);
    }
    // Cycle check before creating anything, so a refused edge leaves no orphan nodes.
    if (this.nodes.has(a.id) && this.nodes.has(b.id) && this.#reaches(b.id, a.id)) {
      throw new OntologyError("lineage_cycle", `${a.id} -> ${b.id} would create a cycle`);
    }
    if (!this.nodes.has(a.id)) this.addNode(a);
    if (!this.nodes.has(b.id)) this.addNode(b);
    const edge = {
      id, from: a.id, to: b.id,
      level: a.field || b.field ? "field" : "object",
      ...(transform ? { transform } : {}),
      ...(typeof note === "string" && note ? { note } : {}),
      createdAt: at, lastObservedAt: at, observations: 1,
    };
    this.edges.set(id, edge);
    this.out.get(a.id).add(b.id);
    this.in.get(b.id).add(a.id);
    return structuredClone(edge);
  }

  removeEdge(from, to) {
    const a = parseLineageRef(from).id;
    const b = parseLineageRef(to).id;
    const ok = this.edges.delete(`${a}->${b}`);
    if (ok) this.out.get(a).delete(b), this.in.get(b).delete(a);
    return ok;
  }

  getNode(ref) { const n = this.nodes.get(parseLineageRef(ref).id); return n ? structuredClone(n) : undefined; }
  listNodes({ kind } = {}) {
    return [...this.nodes.values()].filter((n) => !kind || n.kind === kind).sort((x, y) => x.id.localeCompare(y.id)).map((n) => structuredClone(n));
  }
  listEdges() { return [...this.edges.values()].sort((x, y) => x.id.localeCompare(y.id)).map((e) => structuredClone(e)); }

  // Next hops in one direction, with the object/field expansion described at the top of the file.
  #hops(id, dir) {
    const adj = dir === "down" ? this.out : this.in;
    const n = this.nodes.get(id);
    const via = [id];
    if (n.field) via.push(`${n.kind}:${n.name}`);
    else for (const f of this.fields.get(id) || []) via.push(f);
    const out = [];
    for (const v of via) for (const m of adj.get(v) || []) out.push({ id: m, via: v });
    return out;
  }

  #walk(ref, dir, { maxDepth = Infinity, kinds } = {}) {
    const start = parseLineageRef(ref).id;
    if (!this.nodes.has(start)) throw new OntologyError("not_found", `lineage node ${start} not found`);
    if (maxDepth !== Infinity && (!Number.isInteger(maxDepth) || maxDepth < 1)) {
      throw new OntologyError("invalid_input", "maxDepth must be a positive integer");
    }
    if (kinds !== undefined && (!Array.isArray(kinds) || kinds.some((x) => !LINEAGE_KINDS.includes(x)))) {
      throw new OntologyError("invalid_input", `kinds must be a subset of ${LINEAGE_KINDS.join(", ")}`);
    }
    const parent = this.nodes.get(start).field ? `${this.nodes.get(start).kind}:${this.nodes.get(start).name}` : null;
    const seen = new Map([[start, null]]);
    let frontier = [start];
    const found = [];
    for (let depth = 1; frontier.length && depth <= maxDepth; depth++) {
      const next = [];
      for (const id of frontier) {
        for (const h of this.#hops(id, dir)) {
          if (seen.has(h.id) || h.id === parent) continue;
          seen.set(h.id, id);
          next.push(h.id);
          found.push({ ...structuredClone(this.nodes.get(h.id)), depth, via: h.via });
        }
      }
      frontier = next.sort();
    }
    return found
      .filter((n) => !kinds || kinds.includes(n.kind))
      .sort((x, y) => x.depth - y.depth || x.id.localeCompare(y.id));
  }

  /** Everything downstream that depends on this node (impact analysis). */
  impact(ref, opts) { return this.#walk(ref, "down", opts); }
  /** Everything upstream this node is derived from (provenance). */
  provenance(ref, opts) { return this.#walk(ref, "up", opts); }

  /**
   * Derive lineage from the registry: objectType fields -> metrics and objectType keys -> link types.
   * Also drops registry-derived edges whose definition changed (marked derived: true). Idempotent.
   */
  syncFromRegistry() {
    const reg = this.registry;
    if (!reg) throw new OntologyError("invalid_input", "no registry attached");
    const want = new Set();
    const add = (from, to) => {
      const e = this.addEdge(from, to, { transform: "registry" });
      this.edges.get(e.id).derived = true;
      want.add(e.id);
    };
    for (const t of reg.objectTypes.values()) {
      this.addNode({ kind: "objectType", name: t.apiName, description: t.description || "" });
      for (const p of Object.keys(t.properties)) this.addNode({ kind: "objectType", name: t.apiName, field: p });
    }
    for (const m of reg.metrics.values()) {
      const t = reg.objectTypes.get(m.objectType);
      const to = `metric:${m.apiName}`;
      const props = new Set([t.primaryKey]);
      if (m.property) props.add(m.property);
      for (const c of [...(m.filter || []), ...(m.numerator?.filter || []), ...(m.denominator?.filter || [])]) props.add(c.property);
      for (const p of [...props].sort()) add(`objectType:${m.objectType}#${p}`, to);
    }
    for (const l of reg.linkTypes.values()) {
      for (const side of [l.from, l.to]) add(`objectType:${side}#${reg.objectTypes.get(side).primaryKey}`, `linkType:${l.apiName}`);
    }
    for (const e of [...this.edges.values()]) if (e.derived && !want.has(e.id)) this.removeEdge(e.from, e.to);
    return { edges: want.size };
  }

  toJSON() {
    return { format: "1mind-ontology-lineage/v1", nodes: this.listNodes(), edges: this.listEdges() };
  }

  /** Rebuild from toJSON(); re-validates every node and edge (registry refs, fields, acyclicity). */
  static fromJSON(registry, json, opts = {}) {
    if (!isObj(json) || json.format !== "1mind-ontology-lineage/v1" || !Array.isArray(json.nodes) || !Array.isArray(json.edges)) {
      throw new OntologyError("invalid_snapshot", "not a 1mind-ontology-lineage/v1 snapshot");
    }
    const g = new OntologyLineage(registry, opts);
    const listed = new Set();
    for (const n of json.nodes) {
      if (!isObj(n)) throw new OntologyError("invalid_snapshot", "lineage node is malformed");
      const id = parseLineageRef(n).id;
      if (listed.has(id)) throw new OntologyError("invalid_snapshot", `duplicate lineage node ${id}`);
      listed.add(id);
      g.addNode(n);
      const s = g.nodes.get(id);
      if (typeof n.createdAt === "string") s.createdAt = n.createdAt;
      if (typeof n.lastObservedAt === "string") s.lastObservedAt = n.lastObservedAt;
    }
    for (const e of json.edges) {
      if (!isObj(e)) throw new OntologyError("invalid_snapshot", "lineage edge is malformed");
      const made = g.addEdge(e.from, e.to, { transform: e.transform, note: e.note });
      if (made.observations !== 1) throw new OntologyError("invalid_snapshot", `duplicate lineage edge ${made.id}`);
      const s = g.edges.get(made.id);
      if (typeof e.createdAt === "string") s.createdAt = e.createdAt;
      if (typeof e.lastObservedAt === "string") s.lastObservedAt = e.lastObservedAt;
      if (Number.isInteger(e.observations) && e.observations > 0) s.observations = e.observations;
      if (e.derived === true) s.derived = true;
    }
    return g;
  }
}
