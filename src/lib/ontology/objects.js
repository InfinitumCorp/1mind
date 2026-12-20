// Ontology object store: instances of registered Object Types and the links between them.
//
// Every write is validated against the registry (registry.validateObject), link endpoints must exist
// and match the Link Type's source/target types, and link cardinality is enforced:
//   one-to-one    each source has at most one target and each target at most one source
//   one-to-many   each target has at most one source  (a Mind has many Memories; a Memory has one Mind)
//   many-to-one   each source has at most one target
//   many-to-many  no limit (duplicates are still refused)
// A non-directional link between objects of the same type treats (a,b) and (b,a) as the same link.
//
// Persistence: toJSON()/fromJSON() (re-validates everything), and saveOntology()/loadOntology() put
// the registry and the objects in the repo's JSON store (src/lib/store.js, sealed when a key is set).
import { OntologyError, OntologyRegistry, checkValue, matchesFilter } from "./registry.js";
import { OntologyLineage } from "./lineage.js";
import { OntologyActions } from "./actions.js";
import { load, save } from "../store.js";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const k = (v) => JSON.stringify(v); // 1 and "1" stay distinct

export class OntologyObjects {
  /** @param {OntologyRegistry} registry @param {{ now?: () => Date }} [opts] */
  constructor(registry, opts = {}) {
    if (!(registry instanceof OntologyRegistry)) throw new OntologyError("invalid_input", "registry must be an OntologyRegistry");
    this.registry = registry;
    this.now = opts.now || registry.now || (() => new Date());
    /** @type {Map<string, Map<string, { data: any, version: number, createdAt: string, updatedAt: string }>>} */
    this.objects = new Map();
    /** @type {Map<string, Map<string, { from: any, to: any, createdAt: string }>>} linkType -> id -> link */
    this.links = new Map();
    /** Bumped on every committed mutation; query indexes are rebuilt when it changes. */
    this.revision = 0;
  }

  #type(objectType) {
    const t = this.registry.objectTypes.get(objectType);
    if (!t) throw new OntologyError("unknown_type", `unknown object type ${JSON.stringify(objectType)}`);
    return t;
  }

  #key(t, key) {
    const e = checkValue(t.properties[t.primaryKey], key, `${t.apiName}.${t.primaryKey}`);
    if (e.length) throw new OntologyError("invalid_key", e[0]);
    return k(key);
  }

  #bucket(objectType) {
    let b = this.objects.get(objectType);
    if (!b) this.objects.set(objectType, (b = new Map()));
    return b;
  }

  /** Create or replace an object (full validation). Returns { data, version, createdAt, updatedAt }. */
  put(objectType, obj) {
    const t = this.#type(objectType);
    const data = this.registry.validateObject(objectType, obj);
    const id = this.#key(t, data[t.primaryKey]);
    const b = this.#bucket(objectType);
    const prev = b.get(id);
    const at = this.now().toISOString();
    const rec = prev
      ? { data, version: prev.version + 1, createdAt: prev.createdAt, updatedAt: at }
      : { data, version: 1, createdAt: at, updatedAt: at };
    b.set(id, rec);
    this.revision++;
    return structuredClone(rec);
  }

  /** Update some properties of an existing object; the merged result is fully validated. */
  patch(objectType, key, changes) {
    const t = this.#type(objectType);
    const id = this.#key(t, key);
    const prev = this.objects.get(objectType)?.get(id);
    if (!prev) throw new OntologyError("not_found", `${objectType} ${k(key)} does not exist`);
    if (!isObj(changes)) throw new OntologyError("invalid_object", "changes must be an object");
    if (t.primaryKey in changes && k(changes[t.primaryKey]) !== id) {
      throw new OntologyError("invalid_object", `${t.primaryKey} cannot change`);
    }
    this.registry.validateObject(objectType, changes, { partial: true });
    const merged = { ...prev.data, ...changes };
    for (const [p, v] of Object.entries(changes)) if (v === null || v === undefined) delete merged[p];
    return this.put(objectType, merged);
  }

  get(objectType, key) {
    const t = this.#type(objectType);
    const rec = this.objects.get(objectType)?.get(this.#key(t, key));
    return rec ? structuredClone(rec) : undefined;
  }

  has(objectType, key) {
    const t = this.#type(objectType);
    return !!this.objects.get(objectType)?.has(this.#key(t, key));
  }

  /** Objects of a type (data only), optionally filtered with registry filter clauses, sorted by key. */
  list(objectType, { filter = [] } = {}) {
    this.#type(objectType);
    if (!Array.isArray(filter)) throw new OntologyError("invalid_input", "filter must be an array");
    return [...(this.objects.get(objectType)?.entries() || [])]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, r]) => r.data)
      .filter((o) => matchesFilter(filter, o))
      .map((o) => structuredClone(o));
  }

  count(objectType) {
    this.#type(objectType);
    return this.objects.get(objectType)?.size || 0;
  }

  /**
   * Delete an object. Refused while links point at it unless { cascade: true }, which removes those
   * links too. Returns { deleted, linksRemoved }.
   */
  delete(objectType, key, { cascade = false } = {}) {
    const t = this.#type(objectType);
    const id = this.#key(t, key);
    const b = this.objects.get(objectType);
    if (!b?.has(id)) return { deleted: false, linksRemoved: 0 };
    const attached = this.#linksTouching(objectType, id);
    if (attached.length && !cascade) {
      throw new OntologyError("has_links", `${objectType} ${id} still has ${attached.length} link(s); pass cascade to remove them`,
        attached.map(([lt, lid]) => `${lt} ${lid}`));
    }
    for (const [lt, lid] of attached) this.links.get(lt).delete(lid);
    b.delete(id);
    this.revision++;
    return { deleted: true, linksRemoved: attached.length };
  }

  #linksTouching(objectType, id) {
    const out = [];
    for (const lt of this.registry.linkTypes.values()) {
      if (lt.from !== objectType && lt.to !== objectType) continue;
      for (const [lid, l] of this.links.get(lt.apiName) || []) {
        if ((lt.from === objectType && k(l.from) === id) || (lt.to === objectType && k(l.to) === id)) out.push([lt.apiName, lid]);
      }
    }
    return out;
  }

  #linkType(linkType) {
    const lt = this.registry.linkTypes.get(linkType);
    if (!lt) throw new OntologyError("unknown_link_type", `unknown link type ${JSON.stringify(linkType)}`);
    return lt;
  }

  #linkId(lt, fromId, toId) {
    if (!lt.directional && lt.from === lt.to && toId < fromId) return `${toId}|${fromId}`;
    return `${fromId}|${toId}`;
  }

  /** Link two existing objects. Idempotent for an existing identical link; enforces cardinality. */
  link(linkType, fromKey, toKey) {
    return this.#link(linkType, fromKey, toKey, false);
  }

  #link(linkType, fromKey, toKey, restoring) {
    const lt = this.#linkType(linkType);
    if (lt.deprecated && !restoring) throw new OntologyError("deprecated", `link type ${linkType} is deprecated: ${lt.deprecated.reason}`);
    const fromId = this.#key(this.#type(lt.from), fromKey);
    const toId = this.#key(this.#type(lt.to), toKey);
    const missing = [];
    if (!this.objects.get(lt.from)?.has(fromId)) missing.push(`${lt.from} ${fromId}`);
    if (!this.objects.get(lt.to)?.has(toId)) missing.push(`${lt.to} ${toId}`);
    if (missing.length) throw new OntologyError("not_found", `cannot link ${linkType}: missing object(s)`, missing);
    let b = this.links.get(linkType);
    if (!b) this.links.set(linkType, (b = new Map()));
    const lid = this.#linkId(lt, fromId, toId);
    if (b.has(lid)) return structuredClone(b.get(lid));
    const c = lt.cardinality;
    const errs = [];
    if (c === "one-to-one" || c === "many-to-one") {
      for (const l of b.values()) if (k(l.from) === fromId) { errs.push(`${lt.from} ${fromId} already links to ${lt.to} ${k(l.to)}`); break; }
    }
    if (c === "one-to-one" || c === "one-to-many") {
      for (const l of b.values()) if (k(l.to) === toId) { errs.push(`${lt.to} ${toId} already linked from ${lt.from} ${k(l.from)}`); break; }
    }
    if (errs.length) throw new OntologyError("cardinality", `${linkType} is ${c}`, errs);
    const rec = {
      from: structuredClone(fromKey),
      to: structuredClone(toKey),
      createdAt: restoring && typeof restoring.createdAt === "string" ? restoring.createdAt : this.now().toISOString(),
    };
    b.set(lid, rec);
    this.revision++;
    return structuredClone(rec);
  }

  /** Remove a link. Returns true if it existed. */
  unlink(linkType, fromKey, toKey) {
    const lt = this.#linkType(linkType);
    const lid = this.#linkId(lt, this.#key(this.#type(lt.from), fromKey), this.#key(this.#type(lt.to), toKey));
    const removed = !!this.links.get(linkType)?.delete(lid);
    if (removed) this.revision++;
    return removed;
  }

  /** All links of a type, sorted by id. */
  listLinks(linkType) {
    this.#linkType(linkType);
    return [...(this.links.get(linkType)?.entries() || [])]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, l]) => structuredClone(l));
  }

  /**
   * Objects directly linked to (objectType, key).
   * opts.linkType limits to one link type; opts.direction: "out" | "in" | "both" (default "both").
   * Non-directional links are followed both ways regardless of direction.
   * Returns [{ linkType, direction, objectType, key, data }] sorted for stable output.
   */
  neighbours(objectType, key, { linkType, direction = "both" } = {}) {
    const t = this.#type(objectType);
    const id = this.#key(t, key);
    if (!["out", "in", "both"].includes(direction)) throw new OntologyError("invalid_input", "direction must be out, in or both");
    const types = linkType ? [this.#linkType(linkType)] : [...this.registry.linkTypes.values()];
    const out = [];
    const seen = new Set();
    const push = (lt, dir, otherType, otherKey) => {
      const sig = `${lt.apiName}|${dir}|${otherType}|${k(otherKey)}`;
      if (seen.has(sig)) return;
      seen.add(sig);
      const rec = this.objects.get(otherType)?.get(k(otherKey));
      if (rec) out.push({ linkType: lt.apiName, direction: dir, objectType: otherType, key: structuredClone(otherKey), data: structuredClone(rec.data) });
    };
    for (const lt of types) {
      const both = direction === "both" || !lt.directional;
      for (const l of this.links.get(lt.apiName)?.values() || []) {
        if (lt.from === objectType && k(l.from) === id && (both || direction === "out")) push(lt, "out", lt.to, l.to);
        if (lt.to === objectType && k(l.to) === id && (both || direction === "in")) push(lt, "in", lt.from, l.from);
      }
    }
    return out.sort((a, b) => `${a.linkType}|${a.direction}|${k(a.key)}`.localeCompare(`${b.linkType}|${b.direction}|${k(b.key)}`));
  }

  toJSON() {
    const objects = {};
    for (const [type, b] of [...this.objects].sort(([a], [b]) => a.localeCompare(b))) {
      objects[type] = [...b.entries()].sort(([a], [c]) => (a < c ? -1 : 1)).map(([, r]) => structuredClone(r));
    }
    const links = {};
    for (const [lt, b] of [...this.links].sort(([a], [b]) => a.localeCompare(b))) {
      links[lt] = [...b.entries()].sort(([a], [c]) => (a < c ? -1 : 1)).map(([, l]) => structuredClone(l));
    }
    return { format: "1mind-ontology-objects/v1", objects, links };
  }

  /** Rebuild from toJSON() output. Every object and link is re-validated against the registry. */
  static fromJSON(registry, json, opts = {}) {
    if (!isObj(json) || json.format !== "1mind-ontology-objects/v1") {
      throw new OntologyError("invalid_snapshot", "not a 1mind-ontology-objects/v1 snapshot");
    }
    const s = new OntologyObjects(registry, opts);
    for (const [type, recs] of Object.entries(json.objects || {})) {
      if (!Array.isArray(recs)) throw new OntologyError("invalid_snapshot", `objects.${type} must be an array`);
      for (const r of recs) {
        if (!isObj(r) || !Number.isInteger(r.version) || r.version < 1) throw new OntologyError("invalid_snapshot", `${type} record is malformed`);
        const t = s.#type(type);
        // Deprecated types stay readable from a snapshot; only new writes are refused.
        const data = t.deprecated ? validateAs(registry, { ...t, deprecated: null }, r.data) : registry.validateObject(type, r.data);
        const id = s.#key(t, data[t.primaryKey]);
        if (s.#bucket(type).has(id)) throw new OntologyError("invalid_snapshot", `duplicate ${type} ${id}`);
        s.#bucket(type).set(id, { data, version: r.version, createdAt: r.createdAt, updatedAt: r.updatedAt });
      }
    }
    for (const [lt, list] of Object.entries(json.links || {})) {
      if (!Array.isArray(list)) throw new OntologyError("invalid_snapshot", `links.${lt} must be an array`);
      for (const l of list) {
        if (!isObj(l)) throw new OntologyError("invalid_snapshot", `${lt} link is malformed`);
        // Existing links of a deprecated type are restored; cardinality and endpoints still checked.
        s.#link(lt, l.from, l.to, { createdAt: l.createdAt });
      }
    }
    return s;
  }
}

// Validate data against a type definition without the deprecation check (snapshot restore only).
function validateAs(registry, typeDef, data) {
  const tmp = new OntologyRegistry({ now: registry.now });
  tmp.objectTypes.set(typeDef.apiName, typeDef);
  return tmp.validateObject(typeDef.apiName, data);
}

/** Persist a registry, its objects and (optionally) its lineage graph in the JSON store as <name>.json. */
export function saveOntology(registry, objects, name = "ontology", { lineage, actions } = {}) {
  if (actions && (actions.registry !== registry || (objects && actions.objects !== objects))) {
    throw new OntologyError("invalid_input", "actions belong to another registry or object store");
  }
  if (objects && objects.registry !== registry) throw new OntologyError("invalid_input", "objects belong to another registry");
  if (lineage && lineage.registry !== registry) throw new OntologyError("invalid_input", "lineage belongs to another registry");
  save(name, {
    format: "1mind-ontology-store/v1",
    registry: registry.toJSON(),
    objects: (objects || new OntologyObjects(registry)).toJSON(),
    ...(lineage ? { lineage: lineage.toJSON() } : {}),
    ...(actions ? { actions: actions.toJSON() } : {}),
  });
}

/** Load what saveOntology wrote; null when nothing has been saved yet. Re-validates everything. */
export function loadOntology(name = "ontology", opts = {}) {
  const raw = load(name, null);
  if (raw === null) return null;
  if (!isObj(raw) || raw.format !== "1mind-ontology-store/v1") {
    throw new OntologyError("invalid_snapshot", `${name}.json is not a 1mind-ontology-store/v1 file`);
  }
  const registry = OntologyRegistry.fromJSON(raw.registry, opts);
  const objects = OntologyObjects.fromJSON(registry, raw.objects, opts);
  const lineage = raw.lineage === undefined ? new OntologyLineage(registry, opts) : OntologyLineage.fromJSON(registry, raw.lineage, opts);
  // Action types and their hash-chained audit log; a tampered log refuses to load.
  const actions = raw.actions === undefined
    ? new OntologyActions(registry, objects, opts)
    : OntologyActions.fromJSON(registry, objects, raw.actions, opts);
  return { registry, objects, lineage, actions };
}
