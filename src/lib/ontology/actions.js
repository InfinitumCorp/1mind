// Governed Action Types: the only sanctioned way for people and AI agents to change ontology objects.
//
// An Action Type is declarative JSON (so it persists and can be shown to an agent as a tool):
//   {
//     apiName, description, objectType,          // the Object Type the action is bound to
//     parameters: { name: "string" | { type, required, values, ... } },   // typed, same specs as properties
//     target: "goalId",                          // optional: parameter holding the bound object's primary key
//     preconditions: [{ property, op, value, message? }],   // must hold on the target before the change
//     policy: {
//       roles: ["owner", "agent"],               // RBAC: actor needs at least one (omit = any actor)
//       actor: [{ attribute, op, value }],       // ABAC on actor attributes (id, roles, or attributes.*)
//       row: [{ property, op, value }],          // row-level: the target object must match
//       columns: ["status", "Task.done"],        // column-level: the only properties the effects may write
//     },
//     effects: [                                 // applied in order, all-or-nothing
//       { op: "create", objectType, values: { prop: expr } },
//       { op: "patch", values: { prop: expr } },              // patches the target
//       { op: "link" | "unlink", linkType, from: expr, to: expr },
//     ],
//   }
// Expressions (values, condition values, link ends): a literal, or { param }, { actor }, { target },
// { now: true }, or { const } for a literal object. { actor: "id" | "roles" | "<attribute>" }.
//
// run(action, params, actor, { dryRun }) validates parameters, checks policy and preconditions, plans
// the change against a snapshot of the store (so cardinality and schema errors surface in a dry run
// too), then commits atomically or rolls back. Every call, including denials, failures and dry runs,
// is appended to an append-only, SHA-256 hash-chained audit log (OntologyAuditLog); committed and
// denied calls are also mirrored to the repo's audit log (src/lib/store.js).
import crypto from "node:crypto";
import { OntologyError, OntologyRegistry, FILTER_OPS, checkValue, matchesFilter, normalizePropertySpec } from "./registry.js";
import { OntologyObjects } from "./objects.js";
import { audit as storeAudit } from "../store.js";

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const EXPR_KEYS = ["param", "actor", "target", "now", "const"];
const isExpr = (v) => isObj(v) && Object.keys(v).length === 1 && EXPR_KEYS.includes(Object.keys(v)[0]);
const GENESIS = "0".repeat(64);

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (!isObj(v)) return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
}
const canon = (v) => JSON.stringify(sortKeys(v));
function deepFreeze(v) {
  if (v && typeof v === "object") {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

// ---------- audit log ----------

/**
 * Append-only, hash-chained log. Each entry's hash = sha256(prevHash + canonical JSON of the entry
 * without its hash). Stored entries are frozen; reads return copies; verify() recomputes the chain,
 * so any edit, deletion or reordering of a persisted log is detected (and refused by fromJSON).
 */
export class OntologyAuditLog {
  constructor(opts = {}) {
    this.now = opts.now || (() => new Date());
    /** @type {ReadonlyArray<any>} */
    this.#entries = [];
  }

  #entries;

  get length() { return this.#entries.length; }
  get head() { return this.#entries.length ? this.#entries[this.#entries.length - 1].hash : GENESIS; }

  static hashOf(entry) {
    const { hash, ...body } = entry;
    return crypto.createHash("sha256").update(body.prevHash + canon(body)).digest("hex");
  }

  append(record) {
    if (!isObj(record)) throw new OntologyError("invalid_input", "audit record must be an object");
    const body = { ...structuredClone(record), seq: this.#entries.length + 1, ts: this.now().toISOString(), prevHash: this.head };
    const entry = deepFreeze({ ...body, hash: OntologyAuditLog.hashOf(body) });
    this.#entries.push(entry);
    return structuredClone(entry);
  }

  /** Entries oldest first (copies); { action, outcome, actor, limit } filter. */
  entries({ action, outcome, actor, limit } = {}) {
    let out = this.#entries.filter((e) => (!action || e.action === action) && (!outcome || e.outcome === outcome) && (!actor || e.actor?.id === actor));
    if (Number.isInteger(limit) && limit >= 0) out = out.slice(Math.max(0, out.length - limit));
    return out.map((e) => structuredClone(e));
  }

  /** { ok: true } or { ok: false, seq, reason } for the first broken entry. */
  verify() {
    return OntologyAuditLog.verifyEntries(this.#entries);
  }

  static verifyEntries(list) {
    let prev = GENESIS;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (!isObj(e)) return { ok: false, seq: i + 1, reason: "not an object" };
      if (e.seq !== i + 1) return { ok: false, seq: i + 1, reason: "sequence gap or reorder" };
      if (e.prevHash !== prev) return { ok: false, seq: i + 1, reason: "prevHash does not match the previous entry" };
      if (e.hash !== OntologyAuditLog.hashOf(e)) return { ok: false, seq: i + 1, reason: "hash mismatch (entry altered)" };
      prev = e.hash;
    }
    return { ok: true };
  }

  toJSON() { return { format: "1mind-ontology-audit/v1", entries: this.#entries.map((e) => structuredClone(e)) }; }

  static fromJSON(json, opts = {}) {
    if (!isObj(json) || json.format !== "1mind-ontology-audit/v1" || !Array.isArray(json.entries)) {
      throw new OntologyError("invalid_snapshot", "not a 1mind-ontology-audit/v1 snapshot");
    }
    const v = OntologyAuditLog.verifyEntries(json.entries);
    if (!v.ok) throw new OntologyError("audit_tampered", `audit log fails verification at entry ${v.seq}: ${v.reason}`);
    const log = new OntologyAuditLog(opts);
    for (const e of json.entries) log.#entries.push(deepFreeze(structuredClone(e)));
    return log;
  }
}

// ---------- definitions ----------

function checkExpr(errs, at, v, params) {
  if (!isExpr(v)) return;
  const [kind, ref] = Object.entries(v)[0];
  if (kind === "param" && !Object.hasOwn(params, ref)) errs.push(`${at} refers to unknown parameter ${JSON.stringify(ref)}`);
  if (kind === "actor" && (typeof ref !== "string" || !ref)) errs.push(`${at}: { actor } needs an attribute name`);
  if (kind === "target" && typeof ref !== "string") errs.push(`${at}: { target } needs a property name`);
  if (kind === "now" && ref !== true) errs.push(`${at}: { now } must be true`);
}

function normConditions(errs, where, list, t, params, { actorSide = false } = {}) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) return errs.push(`${where} must be an array`), [];
  return list.map((c, i) => {
    const at = `${where}[${i}]`;
    if (!isObj(c)) return errs.push(`${at} must be an object`), null;
    const field = actorSide ? c.attribute : c.property;
    if (typeof field !== "string" || !field) errs.push(`${at} needs ${actorSide ? "attribute" : "property"}`);
    else if (!actorSide && !t?.properties[field]) errs.push(`${at}: ${t?.apiName} has no property ${JSON.stringify(field)}`);
    if (!FILTER_OPS.includes(c.op)) errs.push(`${at}: op must be one of ${FILTER_OPS.join(", ")}`);
    const value = c.op === "exists" ? c.value !== false : c.value;
    if (isExpr(value)) checkExpr(errs, `${at}.value`, value, params);
    else if (!actorSide && t?.properties[field] && c.op !== "exists") {
      const p = t.properties[field];
      const vals = c.op === "in" ? (Array.isArray(value) ? value : (errs.push(`${at}: in needs an array value`), [])) : [value];
      for (const v of vals) errs.push(...checkValue(p, v, `${at}.value`));
    }
    const out = { [actorSide ? "attribute" : "property"]: field, op: c.op, value };
    if (c.message !== undefined) out.message = String(c.message);
    return out;
  }).filter(Boolean);
}

function normAction(registry, def) {
  const errs = [];
  if (!isObj(def)) throw new OntologyError("invalid_definition", "action type must be an object");
  if (typeof def.apiName !== "string" || !NAME.test(def.apiName)) errs.push(`apiName must match ${NAME}`);
  const t = registry.objectTypes.get(def.objectType);
  if (!t) errs.push(`objectType ${JSON.stringify(def.objectType)} is not registered`);
  const parameters = {};
  if (def.parameters !== undefined && !isObj(def.parameters)) errs.push("parameters must be an object");
  for (const [k, spec] of Object.entries(isObj(def.parameters) ? def.parameters : {})) {
    if (!NAME.test(k)) errs.push(`parameter name ${JSON.stringify(k)} is invalid`);
    try { parameters[k] = normalizePropertySpec(spec, `parameter ${k}`); } catch (e) { errs.push(...(e.details?.length ? e.details : [e.message])); }
  }
  let target = null;
  if (def.target !== undefined && def.target !== null) {
    target = def.target;
    const p = parameters[target];
    if (!p) errs.push(`target ${JSON.stringify(target)} must name a parameter`);
    else if (t && p.type !== t.properties[t.primaryKey].type) errs.push(`target parameter must have the primary key type (${t.properties[t.primaryKey].type})`);
    else p.required = true;
  }
  const preconditions = normConditions(errs, "preconditions", def.preconditions, t, parameters);
  if (preconditions.length && !target) errs.push("preconditions need a target");
  const pol = def.policy ?? {};
  if (!isObj(pol)) errs.push("policy must be an object");
  const policy = {};
  if (pol.roles !== undefined) {
    if (!Array.isArray(pol.roles) || !pol.roles.length || pol.roles.some((r) => typeof r !== "string" || !r)) errs.push("policy.roles must be a non-empty string array");
    else policy.roles = [...new Set(pol.roles)].sort();
  }
  if (pol.actor !== undefined) policy.actor = normConditions(errs, "policy.actor", pol.actor, null, parameters, { actorSide: true });
  if (pol.row !== undefined) {
    policy.row = normConditions(errs, "policy.row", pol.row, t, parameters);
    if (!target) errs.push("policy.row needs a target");
  }
  if (pol.columns !== undefined) {
    if (!Array.isArray(pol.columns)) errs.push("policy.columns must be an array");
    else {
      policy.columns = [];
      for (const c of pol.columns) {
        const [ty, prop] = typeof c === "string" && c.includes(".") ? c.split(".", 2) : [def.objectType, c];
        const ot = registry.objectTypes.get(ty);
        if (!ot || typeof prop !== "string" || !ot.properties[prop]) errs.push(`policy.columns: unknown property ${JSON.stringify(c)}`);
        else policy.columns.push(`${ty}.${prop}`);
      }
      policy.columns = [...new Set(policy.columns)].sort();
    }
  }
  const effects = [];
  if (!Array.isArray(def.effects) || !def.effects.length) errs.push("effects must be a non-empty array");
  for (const [i, e] of (Array.isArray(def.effects) ? def.effects : []).entries()) {
    const at = `effects[${i}]`;
    if (!isObj(e)) { errs.push(`${at} must be an object`); continue; }
    if (e.op === "create" || e.op === "patch") {
      const ty = e.op === "patch" ? def.objectType : e.objectType;
      const ot = registry.objectTypes.get(ty);
      if (e.op === "patch" && !target) errs.push(`${at}: patch needs a target`);
      if (!ot) { errs.push(`${at}: objectType ${JSON.stringify(ty)} is not registered`); continue; }
      if (!isObj(e.values) || !Object.keys(e.values).length) { errs.push(`${at}.values must be a non-empty object`); continue; }
      for (const [k, v] of Object.entries(e.values)) {
        const p = ot.properties[k];
        if (!p) errs.push(`${at}: ${ty} has no property ${JSON.stringify(k)}`);
        else if (isExpr(v)) checkExpr(errs, `${at}.values.${k}`, v, parameters);
        else if (v !== null) errs.push(...checkValue(p, v, `${at}.values.${k}`));
      }
      if (e.op === "patch" && ot.primaryKey in e.values) errs.push(`${at}: patch cannot change the primary key`);
      effects.push({ op: e.op, objectType: ty, values: structuredClone(e.values) });
    } else if (e.op === "link" || e.op === "unlink") {
      if (!registry.linkTypes.get(e.linkType)) errs.push(`${at}: link type ${JSON.stringify(e.linkType)} is not registered`);
      for (const end of ["from", "to"]) {
        if (e[end] === undefined) errs.push(`${at}.${end} is required`);
        checkExpr(errs, `${at}.${end}`, e[end], parameters);
      }
      effects.push({ op: e.op, linkType: e.linkType, from: structuredClone(e.from), to: structuredClone(e.to) });
    } else errs.push(`${at}.op must be create, patch, link or unlink`);
  }
  if (errs.length) throw new OntologyError("invalid_definition", `action type ${JSON.stringify(def.apiName)} is invalid`, errs);
  return {
    apiName: def.apiName,
    description: typeof def.description === "string" ? def.description : "",
    objectType: def.objectType,
    parameters,
    target,
    preconditions,
    policy,
    effects,
  };
}

// ---------- runtime ----------

function normActor(actor) {
  if (!isObj(actor) || typeof actor.id !== "string" || !actor.id) throw new OntologyError("invalid_actor", "actor must be { id, roles?, attributes? }");
  const roles = actor.roles === undefined ? [] : actor.roles;
  if (!Array.isArray(roles) || roles.some((r) => typeof r !== "string")) throw new OntologyError("invalid_actor", "actor.roles must be a string array");
  const attributes = actor.attributes === undefined ? {} : actor.attributes;
  if (!isObj(attributes)) throw new OntologyError("invalid_actor", "actor.attributes must be an object");
  return { id: actor.id, roles: [...roles], attributes: structuredClone(attributes) };
}

function actorAttr(actor, name) {
  if (name === "id") return actor.id;
  if (name === "roles") return actor.roles;
  return actor.attributes[name];
}

export class OntologyActions {
  /**
   * @param {OntologyRegistry} registry @param {OntologyObjects} objects
   * @param {{ now?: () => Date, audit?: OntologyAuditLog, mirror?: boolean }} [opts] mirror (default true)
   *   copies committed and denied runs to the repo audit log.
   */
  constructor(registry, objects, opts = {}) {
    if (!(registry instanceof OntologyRegistry)) throw new OntologyError("invalid_input", "registry must be an OntologyRegistry");
    if (!(objects instanceof OntologyObjects) || objects.registry !== registry) throw new OntologyError("invalid_input", "objects must be an OntologyObjects of this registry");
    this.registry = registry;
    this.objects = objects;
    this.now = opts.now || registry.now || (() => new Date());
    this.audit = opts.audit || new OntologyAuditLog({ now: this.now });
    this.mirror = opts.mirror !== false;
    /** @type {Map<string, any>} */
    this.types = new Map();
  }

  /** Register (or re-register, bumping version) an Action Type. Returns the stored definition. */
  register(def) {
    const n = normAction(this.registry, def);
    const prev = this.types.get(n.apiName);
    const at = this.now().toISOString();
    const stored = { ...n, version: prev ? prev.version + (canon({ ...prev, version: 0, createdAt: 0, updatedAt: 0 }) === canon({ ...n, version: 0, createdAt: 0, updatedAt: 0 }) ? 0 : 1) : 1, createdAt: prev?.createdAt || at, updatedAt: at };
    this.types.set(n.apiName, stored);
    return structuredClone(stored);
  }

  get(apiName) { const v = this.types.get(apiName); return v ? structuredClone(v) : undefined; }
  list() { return [...this.types.values()].sort((a, b) => a.apiName.localeCompare(b.apiName)).map((d) => structuredClone(d)); }

  /** MCP-style tool descriptors (name, description, JSON Schema input) for agents. */
  toolDescriptors() {
    return this.list().map((a) => ({
      name: `ontology.action.${a.apiName}`,
      description: a.description || `${a.apiName} on ${a.objectType}`,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: Object.entries(a.parameters).filter(([, p]) => p.required).map(([k]) => k).sort(),
        properties: Object.fromEntries(Object.entries(a.parameters).map(([k, p]) => [k, jsonSchema(p)])),
      },
    }));
  }

  /**
   * Run an action. Returns { ok, outcome, plan, auditSeq, error? } where outcome is committed,
   * dry_run, denied or failed and plan lists [{ op, objectType|linkType, key|from/to, before?, after? }].
   * Never throws for denials or failed checks: those are reported and audited.
   */
  run(apiName, params, actorIn, { dryRun = false } = {}) {
    const a = this.types.get(apiName);
    if (!a) throw new OntologyError("unknown_action", `unknown action ${JSON.stringify(apiName)}`);
    const actor = normActor(actorIn);
    const base = { action: apiName, actionVersion: a.version, actor: { id: actor.id, roles: actor.roles }, dryRun: !!dryRun };
    const finish = (outcome, extra) => {
      const rec = { ...base, outcome, ...extra };
      const entry = this.audit.append(rec);
      if (this.mirror && (outcome === "committed" || outcome === "denied")) {
        storeAudit(`ontology.action.${outcome}`, { ontologyAction: apiName, actorId: actor.id, auditSeq: entry.seq, auditHash: entry.hash, ...(extra.error ? { error: extra.error.code } : {}) });
      }
      return { ok: outcome === "committed" || outcome === "dry_run", outcome, auditSeq: entry.seq, auditHash: entry.hash, ...extra };
    };

    // 1. parameters
    let p;
    try { p = this.#params(a, params); } catch (e) { return finish("failed", { params: safeParams(params), error: errOut(e) }); }
    // 2. target
    let target = null;
    if (a.target) {
      const rec = this.objects.get(a.objectType, p[a.target]);
      if (!rec) return finish("failed", { params: p, error: { code: "not_found", message: `${a.objectType} ${JSON.stringify(p[a.target])} does not exist` } });
      target = rec.data;
    }
    const ctx = { params: p, actor, target, now: this.now().toISOString() };
    // 3. policy (RBAC, ABAC, row) — evaluated before anything else is revealed
    const denial = this.#policy(a, ctx);
    if (denial) return finish("denied", { params: p, error: { code: "policy_denied", message: denial } });
    // 4. preconditions
    for (const c of a.preconditions) {
      if (!matchesFilter([{ property: c.property, op: c.op, value: resolve(c.value, ctx) }], target)) {
        return finish("failed", { params: p, error: { code: "precondition_failed", message: c.message || `precondition ${c.property} ${c.op} failed` } });
      }
    }
    // 5. plan on a snapshot; column-level policy on what is actually written
    const snap = { objects: structuredClone(this.objects.objects), links: structuredClone(this.objects.links) };
    let plan;
    try {
      plan = this.#apply(a, ctx);
    } catch (e) {
      Object.assign(this.objects, snap);
      if (e?.code === "policy_denied") return finish("denied", { params: p, error: errOut(e) });
      return finish("failed", { params: p, error: errOut(e) });
    }
    if (dryRun) {
      Object.assign(this.objects, snap);
      return finish("dry_run", { params: p, plan });
    }
    return finish("committed", { params: p, plan });
  }

  #params(a, params) {
    if (params === undefined) params = {};
    if (!isObj(params)) throw new OntologyError("invalid_params", "params must be an object");
    const errs = [];
    const out = {};
    for (const k of Object.keys(params)) if (!a.parameters[k]) errs.push(`unknown parameter ${k}`);
    for (const [k, spec] of Object.entries(a.parameters)) {
      const v = params[k];
      if (v === undefined || v === null) { if (spec.required) errs.push(`${k} is required`); continue; }
      const e = checkValue(spec, v, k);
      if (e.length) errs.push(...e); else out[k] = structuredClone(v);
    }
    if (errs.length) throw new OntologyError("invalid_params", `${a.apiName} parameters are invalid`, errs);
    return out;
  }

  #policy(a, ctx) {
    const pol = a.policy;
    if (pol.roles && !pol.roles.some((r) => ctx.actor.roles.includes(r))) return `requires one of roles ${pol.roles.join(", ")}`;
    for (const c of pol.actor || []) {
      const v = actorAttr(ctx.actor, c.attribute);
      const value = resolve(c.value, ctx);
      const ok = c.op === "in" && Array.isArray(v) && !Array.isArray(value)
        ? v.includes(value) // "roles in X" style: actor list contains the value
        : matchesFilter([{ property: "v", op: c.op, value }], { v });
      if (!ok) return c.message || `actor ${c.attribute} ${c.op} check failed`;
    }
    if (pol.row?.length && !matchesFilter(pol.row.map((c) => ({ property: c.property, op: c.op, value: resolve(c.value, ctx) })), ctx.target)) {
      return "row-level policy does not allow this actor on this object";
    }
    return null;
  }

  #checkColumns(a, objectType, props) {
    if (!a.policy.columns) return;
    const bad = props.filter((p) => !a.policy.columns.includes(`${objectType}.${p}`));
    if (bad.length) throw new OntologyError("policy_denied", "column-level policy forbids writing", bad.map((p) => `${objectType}.${p}`));
  }

  #apply(a, ctx) {
    const plan = [];
    for (const e of a.effects) {
      if (e.op === "create") {
        const vals = Object.fromEntries(Object.entries(e.values).map(([k, v]) => [k, resolve(v, ctx)]).filter(([, v]) => v !== undefined && v !== null));
        this.#checkColumns(a, e.objectType, Object.keys(vals));
        const key = this.registry.keyOf(e.objectType, vals);
        if (key !== undefined && key !== null && this.objects.has(e.objectType, key)) {
          throw new OntologyError("conflict", `${e.objectType} ${JSON.stringify(key)} already exists`);
        }
        const rec = this.objects.put(e.objectType, vals);
        plan.push({ op: "create", objectType: e.objectType, key: this.registry.keyOf(e.objectType, rec.data), after: rec.data });
      } else if (e.op === "patch") {
        const vals = Object.fromEntries(Object.entries(e.values).map(([k, v]) => [k, resolve(v, ctx)]));
        this.#checkColumns(a, a.objectType, Object.keys(vals));
        const key = ctx.params[a.target];
        const before = this.objects.get(a.objectType, key).data;
        const rec = this.objects.patch(a.objectType, key, vals);
        ctx.target = rec.data;
        plan.push({ op: "patch", objectType: a.objectType, key, before, after: rec.data });
      } else {
        const from = resolve(e.from, ctx);
        const to = resolve(e.to, ctx);
        if (e.op === "link") this.objects.link(e.linkType, from, to);
        else if (!this.objects.unlink(e.linkType, from, to)) throw new OntologyError("not_found", `no ${e.linkType} link ${JSON.stringify(from)} -> ${JSON.stringify(to)}`);
        plan.push({ op: e.op, linkType: e.linkType, from, to });
      }
    }
    return plan;
  }

  /** Lineage: each action writes the fields its effects set (action:X -> objectType:T#prop). */
  syncLineage(lineage) {
    if (lineage.registry !== this.registry) throw new OntologyError("invalid_input", "lineage belongs to another registry");
    for (const a of this.types.values()) {
      lineage.addNode({ kind: "action", name: a.apiName, description: a.description });
      for (const e of a.effects) {
        if (e.op === "create" || e.op === "patch") {
          for (const prop of Object.keys(e.values)) lineage.addEdge(`action:${a.apiName}`, `objectType:${e.objectType}#${prop}`, { note: `${e.op} by action` });
        } else lineage.addEdge(`action:${a.apiName}`, `linkType:${e.linkType}`, { note: `${e.op} by action` });
      }
    }
  }

  toJSON() { return { format: "1mind-ontology-actions/v1", actionTypes: this.list(), audit: this.audit.toJSON() }; }

  static fromJSON(registry, objects, json, opts = {}) {
    if (!isObj(json) || json.format !== "1mind-ontology-actions/v1" || !Array.isArray(json.actionTypes)) {
      throw new OntologyError("invalid_snapshot", "not a 1mind-ontology-actions/v1 snapshot");
    }
    const now = opts.now || registry.now;
    const audit = json.audit === undefined ? undefined : OntologyAuditLog.fromJSON(json.audit, { now });
    const acts = new OntologyActions(registry, objects, { ...opts, audit });
    for (const d of json.actionTypes) {
      const n = normAction(registry, d);
      acts.types.set(n.apiName, { ...n, version: Number.isInteger(d.version) && d.version > 0 ? d.version : 1, createdAt: d.createdAt, updatedAt: d.updatedAt });
    }
    return acts;
  }
}

function resolve(v, ctx) {
  if (!isExpr(v)) return structuredClone(v);
  const [kind, ref] = Object.entries(v)[0];
  switch (kind) {
    case "param": return structuredClone(ctx.params[ref]);
    case "actor": return structuredClone(actorAttr(ctx.actor, ref));
    case "target": return structuredClone(ctx.target?.[ref]);
    case "now": return ctx.now;
    default: return structuredClone(ref); // const
  }
}

function errOut(e) {
  return e instanceof OntologyError ? { code: e.code, message: e.message, ...(e.details?.length ? { details: e.details } : {}) } : { code: "error", message: String(e?.message || e) };
}

function safeParams(params) {
  try { return isObj(params) ? JSON.parse(JSON.stringify(params)) : null; } catch { return null; }
}

function jsonSchema(p) {
  switch (p.type) {
    case "integer": return { type: "integer" };
    case "number": return { type: "number" };
    case "boolean": return { type: "boolean" };
    case "timestamp": return { type: "string", format: "date-time" };
    case "enum": return { type: "string", enum: [...p.values] };
    case "array": return { type: "array", items: jsonSchema(p.items) };
    case "json": return {};
    default: return { type: "string", ...(p.maxLength ? { maxLength: p.maxLength } : {}) };
  }
}
