// Ontology registry (Databricks "Unity Ontology" style): one governed definition of what the business
// objects are, how they connect and how each metric is computed, so agents stop guessing.
//
// Holds three kinds of definition, each validated on registration and versioned:
//   Object Types  - primary key, typed properties, tags, deprecation
//   Link Types    - typed source/target object types, cardinality, direction
//   Metric Types  - named KPIs with exactly one canonical, declarative computation
// Object instances are checked against their type on every write with validateObject().
//
// Definitions are plain JSON (toJSON/fromJSON), so they persist in the repo's JSON store.

export class OntologyError extends Error {
  /** @param {string} code @param {string} message @param {string[]} [details] */
  constructor(code, message, details = []) {
    super(details.length ? `${message}: ${details.join("; ")}` : message);
    this.name = "OntologyError";
    this.code = code;
    this.details = details;
  }
}

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const TAG = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
export const PROPERTY_TYPES = Object.freeze(["string", "integer", "number", "boolean", "timestamp", "enum", "array", "json"]);
export const CARDINALITIES = Object.freeze(["one-to-one", "one-to-many", "many-to-one", "many-to-many"]);
export const AGGREGATIONS = Object.freeze(["count", "sum", "avg", "min", "max", "ratio"]);
export const FILTER_OPS = Object.freeze(["eq", "ne", "gt", "gte", "lt", "lte", "in", "exists"]);
const NUMERIC = new Set(["integer", "number"]);
const ORDERED = new Set(["integer", "number", "timestamp", "string"]);
// ISO 8601 date-time with zone (what Date#toISOString and every API here produce).
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const canon = (v) => JSON.stringify(sortKeys(v));
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (!isObj(v)) return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
}

// ---------- definition normalisers (throw OntologyError with every problem found) ----------

function checkName(errs, what, v) {
  if (typeof v !== "string" || !NAME.test(v)) errs.push(`${what} must match ${NAME} (got ${JSON.stringify(v)})`);
}

function normTags(errs, tags) {
  if (tags === undefined) return [];
  if (!Array.isArray(tags)) return errs.push("tags must be an array of strings"), [];
  for (const t of tags) if (typeof t !== "string" || !TAG.test(t)) errs.push(`invalid tag ${JSON.stringify(t)}`);
  return [...new Set(tags)].sort();
}

function normDeprecation(errs, d) {
  if (d === undefined || d === null || d === false) return null;
  if (!isObj(d) || typeof d.reason !== "string" || !d.reason.trim()) {
    errs.push("deprecated must be { reason, replacedBy? } with a non-empty reason");
    return null;
  }
  if (d.replacedBy !== undefined) checkName(errs, "deprecated.replacedBy", d.replacedBy);
  return { reason: d.reason, ...(d.replacedBy ? { replacedBy: d.replacedBy } : {}) };
}

function normProperty(errs, pname, p, path = `property ${pname}`) {
  if (typeof p === "string") p = { type: p };
  if (!isObj(p)) return errs.push(`${path} must be a type name or { type, ... }`), null;
  if (!PROPERTY_TYPES.includes(p.type)) return errs.push(`${path} has unknown type ${JSON.stringify(p.type)}`), null;
  const out = { type: p.type, required: p.required === true };
  if (p.description !== undefined) {
    if (typeof p.description !== "string") errs.push(`${path}.description must be a string`);
    else out.description = p.description;
  }
  if (p.type === "enum") {
    if (!Array.isArray(p.values) || !p.values.length || p.values.some((v) => typeof v !== "string")) {
      errs.push(`${path} (enum) needs a non-empty string array "values"`);
    } else if (new Set(p.values).size !== p.values.length) {
      errs.push(`${path} (enum) has duplicate values`);
    } else out.values = [...p.values];
  }
  if (p.type === "array") {
    const items = normProperty(errs, pname, p.items ?? null, `${path}.items`);
    if (items) {
      if (items.type === "array") errs.push(`${path}: nested arrays are not supported`);
      delete items.required;
      out.items = items;
    }
  }
  if (p.type === "string" && p.maxLength !== undefined) {
    if (!Number.isInteger(p.maxLength) || p.maxLength < 1) errs.push(`${path}.maxLength must be a positive integer`);
    else out.maxLength = p.maxLength;
  }
  return out;
}

/** Normalise one property/parameter spec ("string" or { type, ... }); throws OntologyError listing every problem. */
export function normalizePropertySpec(spec, at = "property") {
  const errs = [];
  const out = normProperty(errs, at, spec, at);
  if (errs.length) throw new OntologyError("invalid_definition", `${at} is invalid`, errs);
  return out;
}

function normObjectType(def) {
  const errs = [];
  if (!isObj(def)) throw new OntologyError("invalid_definition", "object type must be an object");
  checkName(errs, "apiName", def.apiName);
  // Null prototype: names like "constructor" or "toString" must not resolve to inherited members.
  const properties = Object.create(null);
  if (!isObj(def.properties) || !Object.keys(def.properties).length) {
    errs.push("properties must be a non-empty object");
  } else {
    for (const [k, p] of Object.entries(def.properties)) {
      checkName(errs, `property name`, k);
      const n = normProperty(errs, k, p);
      if (n) properties[k] = n;
    }
  }
  const pk = def.primaryKey;
  if (typeof pk !== "string" || !Object.hasOwn(def.properties || {}, pk)) {
    errs.push(`primaryKey must name a declared property (got ${JSON.stringify(pk)})`);
  } else if (properties[pk]) {
    if (!["string", "integer"].includes(properties[pk].type)) errs.push("primaryKey property must be string or integer");
    properties[pk].required = true;
  }
  const out = {
    apiName: def.apiName,
    displayName: typeof def.displayName === "string" && def.displayName.trim() ? def.displayName : def.apiName,
    description: typeof def.description === "string" ? def.description : "",
    primaryKey: pk,
    properties,
    tags: normTags(errs, def.tags),
    deprecated: normDeprecation(errs, def.deprecated),
  };
  if (errs.length) throw new OntologyError("invalid_definition", `object type ${JSON.stringify(def.apiName)} is invalid`, errs);
  return out;
}

// ---------- registry ----------

export class OntologyRegistry {
  /** @param {{ now?: () => Date }} [opts] */
  constructor(opts = {}) {
    this.now = opts.now || (() => new Date());
    /** @type {Map<string, any>} */ this.objectTypes = new Map();
    /** @type {Map<string, any>} */ this.linkTypes = new Map();
    /** @type {Map<string, any>} */ this.metrics = new Map();
    /** Every registration/change, oldest first: { kind, apiName, version, change, at, breaking? } */
    this.history = [];
  }

  // Shared upsert: same definition = no-op; changed definition = version bump (breaking ones refused
  // unless allowBreaking); the history records each change.
  #upsert(kind, map, def, breakingOf, opts) {
    const prev = map.get(def.apiName);
    const at = this.now().toISOString();
    if (!prev) {
      const entry = { ...def, version: 1, createdAt: at, updatedAt: at };
      map.set(def.apiName, entry);
      this.history.push({ kind, apiName: def.apiName, version: 1, change: "created", at });
      return structuredClone(entry);
    }
    const { version, createdAt, updatedAt, ...prevDef } = prev;
    if (canon(prevDef) === canon(def)) return structuredClone(prev);
    const breaking = breakingOf(prevDef, def);
    if (breaking.length && !opts.allowBreaking) {
      throw new OntologyError("breaking_change", `${kind} ${def.apiName} v${version} change is breaking (pass allowBreaking to accept)`, breaking);
    }
    const entry = { ...def, version: version + 1, createdAt, updatedAt: at };
    map.set(def.apiName, entry);
    this.history.push({
      kind, apiName: def.apiName, version: version + 1, change: "updated", at,
      ...(breaking.length ? { breaking } : {}),
    });
    return structuredClone(entry);
  }

  /** Register or update an Object Type. Returns the stored definition (with version). */
  registerObjectType(def, opts = {}) {
    const n = normObjectType(def);
    return this.#upsert("objectType", this.objectTypes, n, (a, b) => {
      const out = [];
      if (a.primaryKey !== b.primaryKey) out.push(`primary key changed ${a.primaryKey} -> ${b.primaryKey}`);
      for (const [k, p] of Object.entries(a.properties)) {
        const q = b.properties[k];
        if (!q) { out.push(`property ${k} removed`); continue; }
        if (p.type !== q.type) out.push(`property ${k} type ${p.type} -> ${q.type}`);
        if (!p.required && q.required) out.push(`property ${k} became required`);
        if (p.values && q.values && p.values.some((v) => !q.values.includes(v))) out.push(`property ${k} lost enum values`);
        if (canon(p.items) !== canon(q.items)) out.push(`property ${k} item type changed`);
        if (q.maxLength !== undefined && (p.maxLength === undefined || q.maxLength < p.maxLength)) out.push(`property ${k} maxLength tightened`);
      }
      for (const [k, q] of Object.entries(b.properties)) if (!a.properties[k] && q.required) out.push(`new required property ${k}`);
      return out;
    }, opts);
  }

  /**
   * Deprecate (or, with deprecated: null, restore) a definition. Records a version bump in history.
   * @param {"objectType"|"linkType"|"metric"} kind
   * @param {{ reason: string, replacedBy?: string } | null} deprecated
   */
  setDeprecation(kind, apiName, deprecated) {
    const map = { objectType: this.objectTypes, linkType: this.linkTypes, metric: this.metrics }[kind];
    if (!map) throw new OntologyError("unknown_kind", `kind must be objectType, linkType or metric (got ${JSON.stringify(kind)})`);
    const prev = map.get(apiName);
    if (!prev) throw new OntologyError("not_found", `${kind} ${apiName} is not registered`);
    const errs = [];
    const dep = deprecated === null ? null : normDeprecation(errs, deprecated);
    if (deprecated !== null && !dep) errs.push("deprecated must be { reason, replacedBy? } or null");
    if (dep?.replacedBy && !map.has(dep.replacedBy)) errs.push(`replacedBy ${dep.replacedBy} is not a registered ${kind}`);
    if (errs.length) throw new OntologyError("invalid_definition", `invalid deprecation for ${apiName}`, errs);
    const { version, createdAt, updatedAt, ...def } = prev;
    if (canon(def.deprecated ?? null) === canon(dep)) return structuredClone(prev);
    const at = this.now().toISOString();
    const entry = { ...def, deprecated: dep, version: version + 1, createdAt, updatedAt: at };
    map.set(apiName, entry);
    this.history.push({ kind, apiName, version: version + 1, change: dep ? "deprecated" : "restored", at });
    return structuredClone(entry);
  }

  /** Register or update a Link Type between two registered Object Types. */
  registerLinkType(def, opts = {}) {
    const errs = [];
    if (!isObj(def)) throw new OntologyError("invalid_definition", "link type must be an object");
    checkName(errs, "apiName", def.apiName);
    for (const end of ["from", "to"]) {
      const t = this.objectTypes.get(def[end]);
      if (!t) errs.push(`${end} must name a registered object type (got ${JSON.stringify(def[end])})`);
      else if (t.deprecated && !opts.allowDeprecated) errs.push(`${end} object type ${def[end]} is deprecated: ${t.deprecated.reason}`);
    }
    if (!CARDINALITIES.includes(def.cardinality)) errs.push(`cardinality must be one of ${CARDINALITIES.join(", ")}`);
    if (def.directional !== undefined && typeof def.directional !== "boolean") errs.push("directional must be boolean");
    if (def.inverseName !== undefined) checkName(errs, "inverseName", def.inverseName);
    if (this.objectTypes.has(def.apiName)) errs.push(`apiName ${def.apiName} is already an object type`);
    const n = {
      apiName: def.apiName,
      from: def.from,
      to: def.to,
      cardinality: def.cardinality,
      directional: def.directional !== false,
      ...(def.inverseName ? { inverseName: def.inverseName } : {}),
      description: typeof def.description === "string" ? def.description : "",
      tags: normTags(errs, def.tags),
      deprecated: normDeprecation(errs, def.deprecated),
    };
    if (errs.length) throw new OntologyError("invalid_definition", `link type ${JSON.stringify(def.apiName)} is invalid`, errs);
    return this.#upsert("linkType", this.linkTypes, n, (a, b) => {
      const out = [];
      if (a.from !== b.from || a.to !== b.to) out.push(`endpoints changed ${a.from}->${a.to} to ${b.from}->${b.to}`);
      const looser = { "one-to-one": 0, "one-to-many": 1, "many-to-one": 1, "many-to-many": 2 };
      if (a.cardinality !== b.cardinality && looser[b.cardinality] <= looser[a.cardinality]) out.push(`cardinality tightened ${a.cardinality} -> ${b.cardinality}`);
      if (a.directional !== b.directional) out.push("direction changed");
      return out;
    }, opts);
  }

  /**
   * Register or update a governed Metric. One canonical computation per metric:
   *   { apiName, objectType, aggregation: count|sum|avg|min|max, property?, filter? }
   *   { apiName, objectType, aggregation: "ratio", numerator: {filter?}, denominator: {filter?} }  (counts)
   * filter: [{ property, op, value }] (all must hold).
   */
  registerMetric(def, opts = {}) {
    const errs = [];
    if (!isObj(def)) throw new OntologyError("invalid_definition", "metric must be an object");
    checkName(errs, "apiName", def.apiName);
    const t = this.objectTypes.get(def.objectType);
    if (!t) errs.push(`objectType must name a registered object type (got ${JSON.stringify(def.objectType)})`);
    if (!AGGREGATIONS.includes(def.aggregation)) errs.push(`aggregation must be one of ${AGGREGATIONS.join(", ")}`);
    const n = {
      apiName: def.apiName,
      objectType: def.objectType,
      aggregation: def.aggregation,
      description: typeof def.description === "string" ? def.description : "",
      unit: typeof def.unit === "string" ? def.unit : "",
      tags: normTags(errs, def.tags),
      deprecated: normDeprecation(errs, def.deprecated),
    };
    if (t) {
      if (def.aggregation === "ratio") {
        if (def.property !== undefined) errs.push("ratio counts objects; it takes no property");
        for (const side of ["numerator", "denominator"]) {
          const s = def[side] ?? {};
          if (!isObj(s)) { errs.push(`${side} must be an object`); continue; }
          n[side] = { filter: this.#normFilter(errs, t, s.filter, side) };
        }
      } else {
        if (def.numerator !== undefined || def.denominator !== undefined) errs.push(`${def.aggregation} takes no numerator/denominator`);
        if (def.aggregation === "count") {
          if (def.property !== undefined) errs.push("count takes no property");
        } else if (AGGREGATIONS.includes(def.aggregation)) {
          const p = t.properties[def.property];
          if (!p) errs.push(`property must name a property of ${t.apiName} (got ${JSON.stringify(def.property)})`);
          else if (def.aggregation === "sum" || def.aggregation === "avg" ? !NUMERIC.has(p.type) : !ORDERED.has(p.type)) {
            errs.push(`${def.aggregation} cannot use ${p.type} property ${def.property}`);
          } else n.property = def.property;
        }
        n.filter = this.#normFilter(errs, t, def.filter, "filter");
      }
    }
    if (errs.length) throw new OntologyError("invalid_definition", `metric ${JSON.stringify(def.apiName)} is invalid`, errs);
    // Any change to how a metric is computed changes what its numbers mean: always breaking.
    return this.#upsert("metric", this.metrics, n, (a, b) => {
      const { description: _d, tags: _t, deprecated: _x, unit: _u, ...ca } = a;
      const { description: _e, tags: _s, deprecated: _y, unit: _v, ...cb } = b;
      return canon(ca) === canon(cb) ? [] : ["computation changed"];
    }, opts);
  }

  #normFilter(errs, t, filter, where) {
    if (filter === undefined) return [];
    if (!Array.isArray(filter)) return errs.push(`${where} must be an array of { property, op, value }`), [];
    return filter.map((c, i) => {
      const at = `${where}[${i}]`;
      if (!isObj(c)) return errs.push(`${at} must be an object`), null;
      const p = t.properties[c.property];
      if (!p) errs.push(`${at}: ${t.apiName} has no property ${JSON.stringify(c.property)}`);
      if (!FILTER_OPS.includes(c.op)) errs.push(`${at}: op must be one of ${FILTER_OPS.join(", ")}`);
      if (p && ["gt", "gte", "lt", "lte"].includes(c.op) && !ORDERED.has(p.type)) errs.push(`${at}: ${c.op} needs an ordered property`);
      if (c.op === "exists") {
        if (c.value !== undefined && typeof c.value !== "boolean") errs.push(`${at}: exists takes a boolean value`);
        return { property: c.property, op: c.op, value: c.value !== false };
      }
      if (c.op === "in") {
        if (!Array.isArray(c.value)) errs.push(`${at}: in needs an array value`);
        else if (p) for (const v of c.value) for (const e of checkValue(p, v, `${at}.value`)) errs.push(e);
      } else if (p && FILTER_OPS.includes(c.op)) {
        for (const e of checkValue(p, c.value, `${at}.value`)) errs.push(e);
      }
      let value = c.value;
      if (p && p.type === "timestamp" && !checkValue(p, value, "v").length) value = canonValue(p, value);
      else if (p && p.type === "timestamp" && c.op === "in" && Array.isArray(value) && value.every((x) => !checkValue(p, x, "v").length)) {
        value = value.map((x) => canonValue(p, x));
      }
      return { property: c.property, op: c.op, value };
    }).filter(Boolean);
  }

  /**
   * Validate and normalise filter clauses ([{ property, op, value }]) against an object type's schema.
   * Throws OntologyError("invalid_filter") listing every problem.
   */
  normalizeFilter(objectType, filter, where = "filter") {
    const t = this.objectTypes.get(objectType);
    if (!t) throw new OntologyError("unknown_type", `unknown object type ${JSON.stringify(objectType)}`);
    const errs = [];
    const out = this.#normFilter(errs, t, filter, where);
    if (errs.length) throw new OntologyError("invalid_filter", `${where} is invalid for ${objectType}`, errs);
    return out;
  }

  getObjectType(apiName) { const v = this.objectTypes.get(apiName); return v ? structuredClone(v) : undefined; }
  getLinkType(apiName) { const v = this.linkTypes.get(apiName); return v ? structuredClone(v) : undefined; }
  getMetric(apiName) { const v = this.metrics.get(apiName); return v ? structuredClone(v) : undefined; }

  /** Lists definitions; { includeDeprecated: false } hides deprecated ones, { tag } filters by tag. */
  list(kind, { includeDeprecated = true, tag } = {}) {
    const map = { objectType: this.objectTypes, linkType: this.linkTypes, metric: this.metrics }[kind];
    if (!map) throw new OntologyError("unknown_kind", `unknown kind ${JSON.stringify(kind)}`);
    return [...map.values()]
      .filter((d) => (includeDeprecated || !d.deprecated) && (!tag || d.tags.includes(tag)))
      .sort((a, b) => a.apiName.localeCompare(b.apiName))
      .map((d) => structuredClone(d));
  }

  /** Link types touching an object type (either end). */
  linksOf(objectType) {
    return this.list("linkType").filter((l) => l.from === objectType || l.to === objectType);
  }

  /**
   * Validate an object instance on write. Returns the normalised object; throws OntologyError listing
   * every problem. { partial: true } validates a patch (only given properties; primary key may be absent).
   */
  validateObject(objectType, obj, { partial = false } = {}) {
    const t = this.objectTypes.get(objectType);
    if (!t) throw new OntologyError("unknown_type", `unknown object type ${JSON.stringify(objectType)}`);
    if (!isObj(obj)) throw new OntologyError("invalid_object", `${objectType} must be an object`);
    const errs = [];
    if (t.deprecated) errs.push(`object type ${objectType} is deprecated: ${t.deprecated.reason}`);
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      const p = t.properties[k];
      if (!p) { errs.push(`unknown property ${k}`); continue; }
      if (v === null || v === undefined) {
        if (p.required) errs.push(`${k} is required`);
        continue;
      }
      const e = checkValue(p, v, k);
      if (e.length) errs.push(...e);
      else out[k] = canonValue(p, v);
    }
    if (!partial) for (const [k, p] of Object.entries(t.properties)) if (p.required && obj[k] == null) errs.push(`${k} is required`);
    if (partial && t.primaryKey in obj && obj[t.primaryKey] == null) errs.push(`${t.primaryKey} is required`);
    if (errs.length) throw new OntologyError("invalid_object", `${objectType} failed validation`, [...new Set(errs)]);
    return out;
  }

  /** Primary key value of a (validated) object. */
  keyOf(objectType, obj) {
    const t = this.objectTypes.get(objectType);
    if (!t) throw new OntologyError("unknown_type", `unknown object type ${JSON.stringify(objectType)}`);
    return obj[t.primaryKey];
  }

  toJSON() {
    return {
      format: "1mind-ontology/v1",
      objectTypes: this.list("objectType"),
      linkTypes: this.list("linkType"),
      metrics: this.list("metric"),
      history: structuredClone(this.history),
    };
  }

  /** Rebuild from toJSON() output. Every definition is re-validated, so a tampered file is refused. */
  static fromJSON(json, opts = {}) {
    if (!isObj(json) || json.format !== "1mind-ontology/v1") throw new OntologyError("invalid_snapshot", "not a 1mind-ontology/v1 snapshot");
    const r = new OntologyRegistry(opts);
    const restore = (kind, map, list, register) => {
      if (!Array.isArray(list)) throw new OntologyError("invalid_snapshot", `${kind} list missing`);
      for (const d of list) {
        const { version, createdAt, updatedAt, ...def } = d;
        // Deprecated types may already have links/metrics pointing at them.
        register(def, { allowDeprecated: true });
        if (!Number.isInteger(version) || version < 1) throw new OntologyError("invalid_snapshot", `${kind} ${def.apiName} has a bad version`);
        Object.assign(map.get(def.apiName), { version, createdAt, updatedAt });
      }
    };
    restore("objectType", r.objectTypes, json.objectTypes, (d, o) => r.registerObjectType(d, o));
    restore("linkType", r.linkTypes, json.linkTypes, (d, o) => r.registerLinkType(d, o));
    restore("metric", r.metrics, json.metrics, (d, o) => r.registerMetric(d, o));
    r.history = Array.isArray(json.history) ? structuredClone(json.history) : [];
    return r;
  }
}

/** Timestamps are stored as UTC ISO strings so equal instants compare (and sort) equal as strings. */
function canonValue(p, v) {
  return p.type === "timestamp" ? new Date(v).toISOString() : structuredClone(v);
}

/** Problems with value v for property definition p (empty array = valid). */
export function checkValue(p, v, at) {
  switch (p.type) {
    case "string":
      if (typeof v !== "string") return [`${at} must be a string`];
      if (p.maxLength !== undefined && v.length > p.maxLength) return [`${at} is longer than ${p.maxLength}`];
      return [];
    case "integer": return Number.isSafeInteger(v) ? [] : [`${at} must be an integer`];
    case "number": return typeof v === "number" && Number.isFinite(v) ? [] : [`${at} must be a finite number`];
    case "boolean": return typeof v === "boolean" ? [] : [`${at} must be a boolean`];
    case "timestamp":
      return typeof v === "string" && ISO.test(v) && !Number.isNaN(Date.parse(v)) ? [] : [`${at} must be an ISO 8601 timestamp with zone`];
    case "enum": return p.values.includes(v) ? [] : [`${at} must be one of ${p.values.join(", ")}`];
    case "array":
      if (!Array.isArray(v)) return [`${at} must be an array`];
      return v.flatMap((x, i) => checkValue(p.items, x, `${at}[${i}]`));
    case "json":
      try {
        return JSON.stringify(v) === undefined ? [`${at} must be JSON-serialisable`] : [];
      } catch {
        return [`${at} must be JSON-serialisable`];
      }
    default: return [`${at} has unknown type ${p.type}`];
  }
}

/** True when object o satisfies every clause of a normalised filter. */
export function matchesFilter(filter, o) {
  return filter.every(({ property, op, value }) => {
    const v = o[property];
    switch (op) {
      case "exists": return (v !== undefined && v !== null) === value;
      case "eq": return v === value;
      case "ne": return v !== value;
      case "in": return value.includes(v);
      default: {
        if (v === undefined || v === null) return false;
        if (op === "gt") return v > value;
        if (op === "gte") return v >= value;
        if (op === "lt") return v < value;
        return v <= value;
      }
    }
  });
}

/**
 * The canonical computation of a registered metric over a set of objects of its type.
 * Returns a number, or null when undefined (avg/min/max over nothing, ratio with a zero denominator).
 */
export function computeMetric(registry, apiName, objects) {
  const m = registry.metrics.get(apiName);
  if (!m) throw new OntologyError("unknown_metric", `unknown metric ${JSON.stringify(apiName)}`);
  if (!Array.isArray(objects)) throw new OntologyError("invalid_input", "objects must be an array");
  if (m.aggregation === "ratio") {
    const d = objects.filter((o) => matchesFilter(m.denominator.filter, o));
    if (!d.length) return null;
    return d.filter((o) => matchesFilter(m.numerator.filter, o)).length / d.length;
  }
  const rows = objects.filter((o) => matchesFilter(m.filter, o));
  if (m.aggregation === "count") return rows.length;
  const vals = rows.map((o) => o[m.property]).filter((v) => v !== undefined && v !== null);
  if (m.aggregation === "sum") return vals.reduce((a, b) => a + b, 0);
  if (!vals.length) return null;
  if (m.aggregation === "avg") return vals.reduce((a, b) => a + b, 0) / vals.length;
  return vals.reduce((a, b) => (m.aggregation === "min" ? (b < a ? b : a) : b > a ? b : a));
}
