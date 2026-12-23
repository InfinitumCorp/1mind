// HTTP / agent surface of the 1MIND ontology (mounted under /api/ontology/* by src/server.js).
// Reads go through OntologyQuery, writes go through governed Action Types (RBAC/ABAC/row/column
// policy, preconditions, dry-run, hash-chained audit). Raw object writes are limited to schema-
// validated bootstrap of instances. The actor is always derived from the signed-in session; a
// request body can pick "human" or "agent" as the actor kind but can never supply roles.
import { loadOrSeedOneMindOntology, saveOntology, OntologyError } from "./ontology.js";
import { httpError } from "./http-body.js";

const CLIENT_ERRORS = new Set([
  "invalid_input", "invalid_query", "invalid_key", "invalid_actor", "invalid_ref", "unknown_type", "unknown_kind",
  "unknown_metric", "unknown_action", "unknown_link", "validation", "not_found", "conflict", "cardinality",
]);

/** OntologyError -> HTTP error (400, or 404 for not_found/unknown_*); anything else is rethrown. */
export function toHttpError(e) {
  if (!(e instanceof OntologyError)) return e;
  const status = e.code === "not_found" || e.code.startsWith("unknown_") ? 404 : CLIENT_ERRORS.has(e.code) ? 400 : 422;
  return Object.assign(httpError(status, e.message), { apiCode: e.code, details: e.details });
}

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const need = (cond, msg) => { if (!cond) throw httpError(400, msg); };
// dryRun must be a real boolean: a string like "true" must never silently turn into a live commit.
const dryRunOf = (b) => { need(b.dryRun === undefined || typeof b.dryRun === "boolean", "dryRun must be a boolean"); return b.dryRun === true; };
const decodeRef = (v) => { try { return decodeURIComponent(v); } catch { throw httpError(400, "ref is not valid percent-encoding"); } };

/**
 * @param {(method: string, pattern: string, fn: Function) => void} route  the server's router
 * @param {{ name?: string, audit?: Function, session?: (req) => { cid: string } | null }} deps
 */
export function ontologyRoutes(route, { name = "ontology", audit = () => {}, session = () => null } = {}) {
  let cache = null;
  const state = () => (cache ??= loadOrSeedOneMindOntology(name));
  const persist = () => { const s = state(); saveOntology(s.registry, s.objects, name, { lineage: s.lineage, actions: s.actions }); };
  const wrap = (fn) => async (p, b, req) => { try { return await fn(p, b, req); } catch (e) { throw toHttpError(e); } };
  const get = (pattern, fn) => route("GET", pattern, wrap(fn));
  const post = (pattern, fn) => route("POST", pattern, wrap(fn));

  const actorFor = (req, body) => {
    const s = session(req);
    need(s, "no session");
    const kind = body.actorKind === undefined ? "human" : body.actorKind;
    need(kind === "human" || kind === "agent", 'actorKind must be "human" or "agent"');
    return { id: s.cid, roles: kind === "agent" ? ["owner", "agent"] : ["owner"], attributes: { kind } };
  };
  // GET routes carry options in the query string (JSON in ?q=), parsed from the request URL.
  const qs = (req) => {
    const u = new URL(req.url, "http://localhost");
    const raw = u.searchParams.get("q");
    if (raw === null) return {};
    need(raw.length <= 8192, "q is too long (max 8192 characters)");
    let v;
    try { v = JSON.parse(raw); } catch { throw httpError(400, "q must be JSON"); }
    need(isObj(v), "q must be a JSON object");
    return v;
  };

  get("/api/ontology", async () => {
    const { registry, actions, objects } = state();
    return {
      name,
      objectTypes: registry.list("objectType").map((t) => ({ apiName: t.apiName, displayName: t.displayName, version: t.version, deprecated: !!t.deprecated, count: objects.count(t.apiName) })),
      linkTypes: registry.list("linkType").map((l) => ({ apiName: l.apiName, from: l.from, to: l.to, cardinality: l.cardinality })),
      metrics: registry.list("metric").map((m) => ({ apiName: m.apiName, objectType: m.objectType, aggregation: m.aggregation, unit: m.unit })),
      actions: actions.list().map((a) => ({ apiName: a.apiName, objectType: a.objectType, version: a.version })),
    };
  });
  get("/api/ontology/types", async () => ({ objectTypes: state().registry.list("objectType"), linkTypes: state().registry.list("linkType"), metrics: state().registry.list("metric") }));
  get("/api/ontology/tools", async () => ({ tools: state().actions.toolDescriptors() }));

  get("/api/ontology/history", async () => ({ history: state().registry.history.slice(-500) }));
  // Deprecation is a governed schema change: owner sessions only, recorded as a version bump.
  post("/api/ontology/deprecate/:kind/:name", async ({ kind, name: apiName }, b, req) => {
    const actor = actorFor(req, b);
    need(actor.roles.includes("owner"), "owner role required");
    need(b.deprecated === null || isObj(b.deprecated), "deprecated must be { reason, replacedBy? } or null");
    const out = state().registry.setDeprecation(kind, apiName, b.deprecated);
    persist();
    audit("ontology.deprecate", { kind, apiName, version: out.version, by: actor.id });
    return out;
  });
  post("/api/ontology/search/:type", async ({ type }, b) => state().query.search(type, b));
  get("/api/ontology/objects/:type/:key", async ({ type, key }) => {
    const rec = state().objects.get(type, decodeRef(key));
    if (!rec) throw httpError(404, `${type} ${key} does not exist`);
    return rec;
  });
  post("/api/ontology/objects/:type", async ({ type }, b, req) => {
    actorFor(req, {});
    const rec = state().objects.put(type, b.object ?? b);
    persist();
    audit("ontology.object.put", { objectType: type });
    return rec;
  });
  post("/api/ontology/links/:linkType", async ({ linkType }, b, req) => {
    actorFor(req, {});
    need(b.from !== undefined && b.to !== undefined, "from and to keys are required");
    const link = state().objects.link(linkType, b.from, b.to);
    persist();
    audit("ontology.link.put", { linkType });
    return link;
  });
  post("/api/ontology/traverse/:type/:key", async ({ type, key }, b) => state().query.traverse(type, decodeRef(key), b));
  post("/api/ontology/paths", async (_p, b) => state().query.paths(b.from, b.to, b));
  post("/api/ontology/metrics/:metric", async ({ metric }, b) => state().query.aggregate(metric, b));

  get("/api/ontology/lineage/impact/:ref", async ({ ref }, _b, req) => {
    const o = qs(req);
    const r = decodeRef(ref);
    return { ref: r, impact: state().lineage.impact(r, o) };
  });
  get("/api/ontology/lineage/provenance/:ref", async ({ ref }, _b, req) => {
    const o = qs(req);
    const r = decodeRef(ref);
    return { ref: r, provenance: state().lineage.provenance(r, o) };
  });

  post("/api/ontology/actions/:action", async ({ action }, b, req) => {
    const actor = actorFor(req, b);
    need(b.params === undefined || isObj(b.params), "params must be an object");
    const out = state().actions.run(action, b.params ?? {}, actor, { dryRun: dryRunOf(b) });
    if (out.outcome === "committed") persist();
    // Denials and failed checks are reported (and audited) rather than thrown; map to a status.
    return Object.assign(out, { _status: out.ok ? 200 : out.outcome === "denied" ? 403 : 422 });
  });
  // MCP-style tool call: { name: "ontology.action.<apiName>", arguments, dryRun }. Always acts as kind "agent".
  post("/api/ontology/tools/call", async (_p, b, req) => {
    need(typeof b.name === "string" && b.name.startsWith("ontology.action."), 'name must be "ontology.action.<action>"');
    need(b.arguments === undefined || isObj(b.arguments), "arguments must be an object");
    const out = state().actions.run(b.name.slice("ontology.action.".length), b.arguments ?? {}, actorFor(req, { actorKind: "agent" }), { dryRun: dryRunOf(b) });
    if (out.outcome === "committed") persist();
    return Object.assign(out, { _status: out.ok ? 200 : out.outcome === "denied" ? 403 : 422 });
  });
  get("/api/ontology/audit", async (_p, _b, req) => {
    const { actions } = state();
    const o = qs(req);
    return { entries: actions.audit.entries({ action: o.action, outcome: o.outcome, actor: o.actor, limit: Math.min(1000, Math.max(1, Number.parseInt(o.limit, 10) || 100)) }), verify: actions.audit.verify() };
  });

  return { reset: () => { cache = null; } };
}
