// Ontology query engine: filtered object search (with equality indexes), link traversal (neighbours,
// breadth-first expansion and simple multi-hop paths, all depth- and size-limited) and governed metric
// aggregation (group-by over a registered metric's one canonical computation).
//
// It reads the live OntologyObjects store, so whatever is persisted with saveOntology() is what is
// queried after loadOntology(). Every filter is validated against the registry schema; every limit is
// clamped so an agent cannot ask for an unbounded walk.
import { OntologyError, OntologyRegistry, computeMetric, matchesFilter } from "./registry.js";
import { OntologyObjects } from "./objects.js";

export const QUERY_LIMITS = Object.freeze({ maxDepth: 6, maxLimit: 1000, maxPaths: 100, maxVisited: 10000 });

const k = (v) => JSON.stringify(v);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const INDEXABLE = new Set(["string", "integer", "number", "boolean", "timestamp", "enum"]);
const ORDERABLE = INDEXABLE;
const BUCKETS = { day: 10, month: 7, year: 4 };

function intIn(name, v, dflt, min, max) {
  if (v === undefined) return dflt;
  if (!Number.isInteger(v) || v < min || v > max) throw new OntologyError("invalid_query", `${name} must be an integer from ${min} to ${max}`);
  return v;
}

function cmp(a, b) {
  if (a === b) return 0;
  if (a === undefined || a === null) return 1; // missing values sort last
  if (b === undefined || b === null) return -1;
  return a < b ? -1 : 1;
}

export class OntologyQuery {
  /** @param {OntologyObjects} objects */
  constructor(objects) {
    if (!(objects instanceof OntologyObjects)) throw new OntologyError("invalid_input", "objects must be an OntologyObjects store");
    this.objects = objects;
    /** @type {OntologyRegistry} */
    this.registry = objects.registry;
    /** "type\0prop" -> { rev, bucket, map: Map<valueKey, Set<id>> } */
    this.indexes = new Map();
  }

  #type(objectType) {
    const t = this.registry.objectTypes.get(objectType);
    if (!t) throw new OntologyError("unknown_type", `unknown object type ${JSON.stringify(objectType)}`);
    return t;
  }

  #bucket(objectType) {
    return this.objects.objects.get(objectType) || new Map();
  }

  /** Equality index on (objectType, property); rebuilt lazily when the store changes. */
  #index(objectType, property) {
    const name = `${objectType}\0${property}`;
    const bucket = this.#bucket(objectType);
    const cur = this.indexes.get(name);
    // Keyed by store revision and bucket identity (an action rollback swaps the maps back in).
    if (cur && cur.rev === this.objects.revision && cur.bucket === bucket) return cur.map;
    const map = new Map();
    for (const [id, rec] of bucket) {
      const v = rec.data[property];
      if (v === undefined || v === null) continue;
      let s = map.get(k(v));
      if (!s) map.set(k(v), (s = new Set()));
      s.add(id);
    }
    this.indexes.set(name, { rev: this.objects.revision, bucket, map });
    return map;
  }

  /**
   * Filtered search over one object type.
   * opts: { filter: [{ property, op, value }], orderBy: "prop" | "-prop" | [{ property, direction }],
   *         limit (default 100, max 1000), offset, select: [property] }
   * Returns { objectType, total, offset, limit, indexed: [property], items: [data] }.
   */
  search(objectType, opts = {}) {
    const t = this.#type(objectType);
    if (!isObj(opts)) throw new OntologyError("invalid_query", "search options must be an object");
    const filter = this.registry.normalizeFilter(objectType, opts.filter ?? []);
    const limit = intIn("limit", opts.limit, 100, 1, QUERY_LIMITS.maxLimit);
    const offset = intIn("offset", opts.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const order = this.#orderBy(t, opts.orderBy);
    const select = this.#select(t, opts.select);

    // Narrow candidates with equality indexes, then apply the full filter.
    const bucket = this.#bucket(objectType);
    let ids = null;
    const indexed = [];
    for (const c of filter) {
      if (c.op !== "eq" && c.op !== "in") continue;
      if (!INDEXABLE.has(t.properties[c.property].type)) continue;
      const idx = this.#index(objectType, c.property);
      const hit = new Set();
      for (const v of c.op === "eq" ? [c.value] : c.value) for (const id of idx.get(k(v)) || []) hit.add(id);
      ids = ids ? new Set([...ids].filter((id) => hit.has(id))) : hit;
      indexed.push(c.property);
    }
    const recs = ids ? [...ids].map((id) => [id, bucket.get(id)]).filter(([, r]) => r) : [...bucket];
    const rows = recs.filter(([, r]) => matchesFilter(filter, r.data));
    rows.sort(([ia, a], [ib, b]) => {
      for (const { property, direction } of order) {
        const c = cmp(a.data[property], b.data[property]);
        if (c) return direction === "desc" && a.data[property] != null && b.data[property] != null ? -c : c;
      }
      return ia < ib ? -1 : ia > ib ? 1 : 0;
    });
    const items = rows.slice(offset, offset + limit).map(([, r]) => {
      const d = structuredClone(r.data);
      if (!select) return d;
      return Object.fromEntries(select.filter((p) => p in d).map((p) => [p, d[p]]));
    });
    return { objectType, total: rows.length, offset, limit, indexed: [...new Set(indexed)], items };
  }

  #orderBy(t, orderBy) {
    if (orderBy === undefined) return [];
    const list = Array.isArray(orderBy) ? orderBy : [orderBy];
    const parsed = list.map((o) => {
      let property, direction = "asc";
      if (typeof o === "string") {
        property = o.startsWith("-") ? o.slice(1) : o;
        if (o.startsWith("-")) direction = "desc";
      } else if (isObj(o)) {
        property = o.property;
        direction = o.direction ?? "asc";
      }
      if (typeof property !== "string" || !property) {
        throw new OntologyError("invalid_query", "orderBy entries must be a property name (\"-name\" for descending) or { property, direction }");
      }
      const p = t.properties[property];
      if (!p) throw new OntologyError("invalid_query", `orderBy: ${t.apiName} has no property ${JSON.stringify(property)}`);
      if (!ORDERABLE.has(p.type)) throw new OntologyError("invalid_query", `orderBy: ${p.type} property ${property} is not orderable`);
      if (direction !== "asc" && direction !== "desc") throw new OntologyError("invalid_query", "orderBy direction must be asc or desc");
      return { property, direction };
    });
    const dup = parsed.find((o, i) => parsed.findIndex((x) => x.property === o.property) !== i);
    if (dup) throw new OntologyError("invalid_query", `orderBy: duplicate property ${JSON.stringify(dup.property)}`);
    return parsed;
  }

  #select(t, select) {
    if (select === undefined) return null;
    if (!Array.isArray(select)) throw new OntologyError("invalid_query", "select must be an array of property names");
    const bad = select.filter((p) => typeof p !== "string" || !t.properties[p]);
    if (bad.length) throw new OntologyError("invalid_query", `select: ${t.apiName} has no such properties`, bad);
    return [t.primaryKey, ...select.filter((p) => p !== t.primaryKey)];
  }

  #linkTypes(linkTypes) {
    if (linkTypes === undefined) return null;
    if (!Array.isArray(linkTypes)) throw new OntologyError("invalid_query", "linkTypes must be an array");
    for (const lt of linkTypes) {
      if (!this.registry.linkTypes.has(lt)) throw new OntologyError("unknown_link_type", `unknown link type ${JSON.stringify(lt)}`);
    }
    return new Set(linkTypes);
  }

  #direction(d) {
    if (d === undefined) return "both";
    if (!["out", "in", "both"].includes(d)) throw new OntologyError("invalid_query", "direction must be out, in or both");
    return d;
  }

  #step(objectType, key, linkTypes, direction) {
    const all = this.objects.neighbours(objectType, key, { direction });
    return linkTypes ? all.filter((n) => linkTypes.has(n.linkType)) : all;
  }

  #mustExist(objectType, key, what) {
    this.#type(objectType);
    if (!this.objects.has(objectType, key)) throw new OntologyError("not_found", `${what}: ${objectType} ${k(key)} does not exist`);
  }

  /**
   * Breadth-first expansion from one object.
   * opts: { linkTypes: [apiName], direction: out|in|both, maxDepth (default 2, max 6), limit (default 100, max 1000),
   *         objectTypes: [apiName] (only report these types; others are still walked through) }
   * Returns { root, nodes: [{ objectType, key, depth, via: { linkType, direction, from }, data }], truncated }.
   * Each object is reported once, at its shortest depth.
   */
  traverse(objectType, key, opts = {}) {
    if (!isObj(opts)) throw new OntologyError("invalid_query", "traverse options must be an object");
    this.#mustExist(objectType, key, "traverse root");
    const linkTypes = this.#linkTypes(opts.linkTypes);
    const direction = this.#direction(opts.direction);
    const maxDepth = intIn("maxDepth", opts.maxDepth, 2, 1, QUERY_LIMITS.maxDepth);
    const limit = intIn("limit", opts.limit, 100, 1, QUERY_LIMITS.maxLimit);
    let report = null;
    if (opts.objectTypes !== undefined) {
      if (!Array.isArray(opts.objectTypes)) throw new OntologyError("invalid_query", "objectTypes must be an array");
      opts.objectTypes.forEach((t) => this.#type(t));
      report = new Set(opts.objectTypes);
    }
    const sig = (t, kk) => `${t}|${k(kk)}`;
    const seen = new Set([sig(objectType, key)]);
    const nodes = [];
    let frontier = [{ objectType, key }];
    let truncated = false;
    let visited = 0;
    for (let depth = 1; depth <= maxDepth && frontier.length && !truncated; depth++) {
      const next = [];
      for (const cur of frontier) {
        for (const n of this.#step(cur.objectType, cur.key, linkTypes, direction)) {
          const s = sig(n.objectType, n.key);
          if (seen.has(s)) continue;
          seen.add(s);
          if (++visited > QUERY_LIMITS.maxVisited) { truncated = true; break; }
          next.push({ objectType: n.objectType, key: n.key });
          if (report && !report.has(n.objectType)) continue;
          if (nodes.length >= limit) { truncated = true; break; }
          nodes.push({
            objectType: n.objectType, key: n.key, depth,
            via: { linkType: n.linkType, direction: n.direction, from: { objectType: cur.objectType, key: cur.key } },
            data: n.data,
          });
        }
        if (truncated) break;
      }
      frontier = next;
    }
    return { root: { objectType, key }, nodes, truncated };
  }

  /**
   * Simple (cycle-free) paths between two objects, shortest first.
   * opts: { linkTypes, direction, maxDepth (default 4, max 6), maxPaths (default 10, max 100) }
   * Returns { from, to, paths: [{ length, steps: [{ objectType, key, linkType?, direction? }] }], truncated }.
   */
  paths(from, to, opts = {}) {
    if (!isObj(from) || !isObj(to)) throw new OntologyError("invalid_query", "from and to must be { objectType, key }");
    if (!isObj(opts)) throw new OntologyError("invalid_query", "paths options must be an object");
    this.#mustExist(from.objectType, from.key, "path start");
    this.#mustExist(to.objectType, to.key, "path end");
    const linkTypes = this.#linkTypes(opts.linkTypes);
    const direction = this.#direction(opts.direction);
    const maxDepth = intIn("maxDepth", opts.maxDepth, 4, 1, QUERY_LIMITS.maxDepth);
    const maxPaths = intIn("maxPaths", opts.maxPaths, 10, 1, QUERY_LIMITS.maxPaths);
    const goal = `${to.objectType}|${k(to.key)}`;
    const found = [];
    let truncated = false;
    let visited = 0;
    // Iterative deepening keeps results shortest-first and bounded.
    for (let depth = 1; depth <= maxDepth && !truncated; depth++) {
      const walk = (cur, steps, onPath) => {
        if (truncated) return;
        if (steps.length - 1 === depth) {
          if (`${cur.objectType}|${k(cur.key)}` === goal) {
            if (found.length >= maxPaths) { truncated = true; return; }
            found.push({ length: depth, steps: structuredClone(steps) });
          }
          return;
        }
        for (const n of this.#step(cur.objectType, cur.key, linkTypes, direction)) {
          const s = `${n.objectType}|${k(n.key)}`;
          if (onPath.has(s)) continue;
          if (++visited > QUERY_LIMITS.maxVisited) { truncated = true; return; }
          onPath.add(s);
          steps.push({ objectType: n.objectType, key: n.key, linkType: n.linkType, direction: n.direction });
          walk(n, steps, onPath);
          steps.pop();
          onPath.delete(s);
          if (truncated) return;
        }
      };
      const start = { objectType: from.objectType, key: from.key };
      walk(start, [start], new Set([`${from.objectType}|${k(from.key)}`]));
    }
    return { from: { objectType: from.objectType, key: from.key }, to: { objectType: to.objectType, key: to.key }, paths: found, truncated };
  }

  /**
   * Aggregate a governed metric, optionally grouped. The metric's own definition is the only way the
   * number is computed (computeMetric); the query can only narrow the rows (filter) and split them.
   * groupBy entries: "property" | { property, bucket: day|month|year } (timestamps) | { linkType, direction }
   *   (group by the key of the linked object; an object linked to several counts in each group, and
   *   an object with no such link lands in the null group).
   * Returns { metric, objectType, aggregation, unit, deprecated, value, count, groupBy, groups: [{ key, value, count }] }.
   */
  aggregate(metric, opts = {}) {
    const m = this.registry.metrics.get(metric);
    if (!m) throw new OntologyError("unknown_metric", `unknown metric ${JSON.stringify(metric)}`);
    if (!isObj(opts)) throw new OntologyError("invalid_query", "aggregate options must be an object");
    const t = this.#type(m.objectType);
    const filter = this.registry.normalizeFilter(m.objectType, opts.filter ?? []);
    const limit = intIn("limit", opts.limit, 100, 1, QUERY_LIMITS.maxLimit);
    const groupBy = (opts.groupBy === undefined ? [] : Array.isArray(opts.groupBy) ? opts.groupBy : [opts.groupBy]).map((g) => this.#groupSpec(t, g));
    const dup = groupBy.find((g, i) => groupBy.findIndex((o) => o.name === g.name) !== i);
    if (dup) throw new OntologyError("invalid_query", `groupBy: duplicate group ${JSON.stringify(dup.name)}`);
    const rows = this.objects.list(m.objectType, { filter });
    const base = {
      metric: m.apiName, objectType: m.objectType, aggregation: m.aggregation, unit: m.unit,
      deprecated: m.deprecated ? structuredClone(m.deprecated) : null,
      value: computeMetric(this.registry, metric, rows), count: rows.length,
      groupBy: groupBy.map(({ name, ...g }) => ({ name, ...g })),
      groups: [],
    };
    if (!groupBy.length) return base;
    const groups = new Map();
    for (const row of rows) {
      let tuples = [[]];
      for (const g of groupBy) {
        const vals = this.#groupValues(t, g, row);
        tuples = tuples.flatMap((tu) => vals.map((v) => [...tu, v]));
      }
      for (const tu of tuples) {
        const id = k(tu);
        let e = groups.get(id);
        if (!e) groups.set(id, (e = { tuple: tu, rows: [] }));
        e.rows.push(row);
      }
    }
    const out = [...groups.values()]
      .sort((a, b) => {
        for (let i = 0; i < a.tuple.length; i++) { const c = cmp(a.tuple[i], b.tuple[i]); if (c) return c; }
        return 0;
      })
      .map((e) => ({
        key: Object.fromEntries(groupBy.map((g, i) => [g.name, e.tuple[i]])),
        value: computeMetric(this.registry, metric, e.rows),
        count: e.rows.length,
      }));
    base.truncated = out.length > limit;
    base.groups = out.slice(0, limit);
    return base;
  }

  #groupSpec(t, g) {
    if (typeof g === "string") g = { property: g };
    if (!isObj(g)) throw new OntologyError("invalid_query", "groupBy entries must be a property name or an object");
    if (g.property !== undefined) {
      const p = typeof g.property === "string" ? t.properties[g.property] : undefined;
      if (!p) throw new OntologyError("invalid_query", `groupBy: ${t.apiName} has no property ${JSON.stringify(g.property)}`);
      if (!INDEXABLE.has(p.type)) throw new OntologyError("invalid_query", `groupBy: cannot group by ${p.type} property ${g.property}`);
      if (g.bucket !== undefined) {
        if (p.type !== "timestamp") throw new OntologyError("invalid_query", "groupBy bucket needs a timestamp property");
        if (!BUCKETS[g.bucket]) throw new OntologyError("invalid_query", "groupBy bucket must be day, month or year");
        return { name: `${g.property}:${g.bucket}`, property: g.property, bucket: g.bucket };
      }
      return { name: g.property, property: g.property };
    }
    if (g.linkType !== undefined) {
      const lt = this.registry.linkTypes.get(g.linkType);
      if (!lt) throw new OntologyError("unknown_link_type", `unknown link type ${JSON.stringify(g.linkType)}`);
      if (lt.from !== t.apiName && lt.to !== t.apiName) {
        throw new OntologyError("invalid_query", `groupBy: link type ${g.linkType} does not touch ${t.apiName}`);
      }
      return { name: g.linkType, linkType: g.linkType, direction: this.#direction(g.direction) };
    }
    throw new OntologyError("invalid_query", "groupBy entries need property or linkType");
  }

  #groupValues(t, g, row) {
    if (g.property !== undefined) {
      const v = row[g.property];
      if (v === undefined || v === null) return [null];
      return [g.bucket ? new Date(v).toISOString().slice(0, BUCKETS[g.bucket]) : v];
    }
    const keys = this.objects
      .neighbours(t.apiName, row[t.primaryKey], { linkType: g.linkType, direction: g.direction })
      .map((n) => n.key);
    const uniq = [...new Map(keys.map((x) => [k(x), x])).values()];
    return uniq.length ? uniq : [null];
  }
}
