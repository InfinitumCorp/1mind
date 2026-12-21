// 1MIND's own domain, seeded as a governed ontology: the objects the product actually works with
// (Minds/personas, Memories, Goals, Conversations, Tasks, Tools), how they connect, the two KPIs the
// product reports (goal completion, memory recall), the three sanctioned writes, and the lineage that
// ties upstream sources, transforms, ontology objects, metrics and agent consumers together.
//
// The seed is schema + governance only: no sample instances are written into a real store (tests
// bring their own fixtures). Everything registered here goes through the normal registry/action
// validation, so the seed is exactly as governed as anything added later.
import { OntologyRegistry } from "./registry.js";
import { OntologyObjects, saveOntology, loadOntology } from "./objects.js";
import { OntologyLineage } from "./lineage.js";
import { OntologyActions } from "./actions.js";
import { OntologyQuery } from "./query.js";

/** Stable apiNames of the 1MIND domain, for code that would otherwise hard-code strings. */
export const ONEMIND = Object.freeze({
  objectTypes: Object.freeze({
    mind: "Mind",
    memory: "Memory",
    goal: "Goal",
    conversation: "Conversation",
    task: "Task",
    tool: "Tool",
  }),
  links: Object.freeze({
    mindHasMemory: "Mind_has_Memory",
    mindPursuesGoal: "Mind_pursues_Goal",
    goalDecomposedIntoTask: "Goal_decomposed_into_Task",
    conversationWithMind: "Conversation_with_Mind",
    mindUsesTool: "Mind_uses_Tool",
  }),
  metrics: Object.freeze({
    goalCompletion: "goalCompletion",
    memoryRecall: "memoryRecall",
  }),
  actions: Object.freeze({
    setGoal: "set_goal",
    completeTask: "complete_task",
    consolidateMemory: "consolidate_memory",
  }),
});

/** Fresh (deep-cloned) definitions of the 1MIND domain. */
export function oneMindDefinitions() {
  const objectTypes = [
    {
      apiName: "Mind",
      displayName: "Mind / Persona",
      description: "An AI mind (persona) in 1MIND: the identity that remembers, pursues goals and talks to people.",
      primaryKey: "id",
      tags: ["1mind", "core"],
      properties: {
        id: { type: "string", maxLength: 64 },
        name: { type: "string", required: true, maxLength: 120 },
        persona: { type: "string", description: "System persona / voice used when the Mind speaks." },
        status: { type: "enum", values: ["active", "paused", "archived"], required: true, description: "Only an active Mind may take a new Goal." },
        owner: { type: "string", maxLength: 120, description: "Cumulus ID of the person the Mind belongs to." },
        createdAt: { type: "timestamp" },
        lastGoalSetAt: { type: "timestamp", description: "When set_goal last added a Goal for this Mind." },
        tags: { type: "array", items: "string" },
      },
    },
    {
      apiName: "Memory",
      description: "Something a Mind remembers: a fact, preference, episode or insight.",
      primaryKey: "id",
      tags: ["1mind", "core"],
      properties: {
        id: { type: "string", maxLength: 64 },
        content: { type: "string", required: true, description: "What was remembered, as written when stored." },
        kind: { type: "enum", values: ["fact", "preference", "episode", "insight"], required: true },
        importance: { type: "integer", description: "1 (low) to 5 (critical). Only Memories of importance 2 or higher are consolidated." },
        recalledCount: { type: "integer", description: "How many times the Memory has been recalled." },
        lastRecalledAt: { type: "timestamp" },
        consolidated: { type: "boolean", description: "Set by consolidate_memory." },
        consolidatedAt: { type: "timestamp" },
        summary: { type: "string", description: "Durable summary written by consolidate_memory." },
        createdAt: { type: "timestamp" },
      },
    },
    {
      apiName: "Goal",
      description: "An outcome a Mind pursues, decomposed into Tasks.",
      primaryKey: "id",
      tags: ["1mind", "core"],
      properties: {
        id: { type: "string", maxLength: 64 },
        title: { type: "string", required: true, maxLength: 200 },
        description: { type: "string" },
        status: { type: "enum", values: ["open", "in_progress", "completed", "abandoned"], required: true },
        priority: { type: "integer", description: "1 (highest) to 5 (lowest)." },
        createdAt: { type: "timestamp" },
        completedAt: { type: "timestamp" },
        createdBy: { type: "string", description: "Actor id that set the Goal." },
      },
    },
    {
      apiName: "Task",
      description: "A unit of work a Goal is decomposed into.",
      primaryKey: "id",
      tags: ["1mind", "core"],
      properties: {
        id: { type: "string", maxLength: 64 },
        title: { type: "string", required: true, maxLength: 200 },
        status: { type: "enum", values: ["todo", "in_progress", "blocked", "done"], required: true },
        priority: { type: "integer" },
        dueAt: { type: "timestamp" },
        completedAt: { type: "timestamp" },
        outcome: { type: "string", maxLength: 1000, description: "What the Task produced, recorded by complete_task." },
        createdAt: { type: "timestamp" },
      },
    },
    {
      apiName: "Conversation",
      description: "A conversation between a person and a Mind.",
      primaryKey: "id",
      tags: ["1mind", "core"],
      properties: {
        id: { type: "string", maxLength: 64 },
        title: { type: "string", maxLength: 200 },
        channel: { type: "enum", values: ["web", "api", "voice"] },
        startedAt: { type: "timestamp", required: true },
        endedAt: { type: "timestamp" },
        messageCount: { type: "integer" },
        summary: { type: "string", description: "Rolling summary used by memory extraction." },
      },
    },
    {
      apiName: "Tool",
      description: "A capability a Mind can use (search, memory, code, messaging...).",
      primaryKey: "id",
      tags: ["1mind", "core"],
      properties: {
        id: { type: "string", maxLength: 64 },
        name: { type: "string", required: true, maxLength: 120 },
        category: { type: "enum", values: ["search", "memory", "code", "messaging", "other"] },
        enabled: { type: "boolean", required: true },
        description: { type: "string" },
        version: { type: "string", maxLength: 40 },
        invocationCount: { type: "integer" },
        lastUsedAt: { type: "timestamp" },
      },
    },
  ];

  const linkTypes = [
    {
      apiName: "Mind_has_Memory",
      from: "Mind", to: "Memory", cardinality: "one-to-many", inverseName: "memoryOfMind",
      description: "A Mind has many Memories; each Memory belongs to exactly one Mind.",
      tags: ["1mind"],
    },
    {
      apiName: "Mind_pursues_Goal",
      from: "Mind", to: "Goal", cardinality: "one-to-many", inverseName: "goalOfMind",
      description: "A Mind pursues many Goals; each Goal is pursued by one Mind.",
      tags: ["1mind"],
    },
    {
      apiName: "Goal_decomposed_into_Task",
      from: "Goal", to: "Task", cardinality: "one-to-many", inverseName: "taskOfGoal",
      description: "A Goal decomposes into Tasks; each Task belongs to one Goal.",
      tags: ["1mind"],
    },
    {
      apiName: "Conversation_with_Mind",
      from: "Conversation", to: "Mind", cardinality: "many-to-one", inverseName: "conversationOfMind",
      description: "A Conversation is held with one Mind; a Mind has many Conversations.",
      tags: ["1mind"],
    },
    {
      apiName: "Mind_uses_Tool",
      from: "Mind", to: "Tool", cardinality: "many-to-many", inverseName: "toolUsedByMind",
      description: "A Mind may use many Tools, and a Tool may be used by many Minds.",
      tags: ["1mind"],
    },
  ];

  const metrics = [
    {
      apiName: "goalCompletion",
      objectType: "Goal",
      aggregation: "ratio",
      unit: "ratio",
      description: "Share of pursued Goals that are completed. Abandoned Goals are outside the denominator.",
      tags: ["1mind", "kpi"],
      numerator: { filter: [{ property: "status", op: "eq", value: "completed" }] },
      denominator: { filter: [{ property: "status", op: "in", value: ["open", "in_progress", "completed"] }] },
    },
    {
      apiName: "memoryRecall",
      objectType: "Memory",
      aggregation: "ratio",
      unit: "ratio",
      description: "Share of stored Memories that have been recalled at least once (recalledCount > 0).",
      tags: ["1mind", "kpi"],
      numerator: { filter: [{ property: "recalledCount", op: "gt", value: 0 }] },
      denominator: { filter: [] },
    },
  ];

  // Actors carry roles (RBAC) and attributes.kind ("human" | "agent") for the ABAC rule on set_goal.
  const actions = [
    {
      apiName: "set_goal",
      description: "Create a Goal for an active Mind, link it to that Mind and stamp the Mind's lastGoalSetAt.",
      objectType: "Mind",
      target: "mindId",
      parameters: {
        mindId: { type: "string", maxLength: 64 },
        goalId: { type: "string", maxLength: 64, required: true },
        title: { type: "string", maxLength: 200, required: true },
        priority: { type: "integer", description: "1 (highest) to 5 (lowest)." },
      },
      preconditions: [{ property: "status", op: "eq", value: "active", message: "only an active Mind can take a new Goal" }],
      policy: {
        roles: ["owner", "mind", "agent"],
        actor: [{ attribute: "kind", op: "in", value: ["human", "agent"], message: "only a person or an AI agent may set goals" }],
        columns: [
          "Goal.id", "Goal.title", "Goal.status", "Goal.priority", "Goal.createdAt", "Goal.createdBy",
          "Mind.lastGoalSetAt",
        ],
      },
      effects: [
        {
          op: "create",
          objectType: "Goal",
          values: {
            id: { param: "goalId" },
            title: { param: "title" },
            status: "open",
            priority: { param: "priority" },
            createdAt: { now: true },
            createdBy: { actor: "id" },
          },
        },
        { op: "link", linkType: "Mind_pursues_Goal", from: { param: "mindId" }, to: { param: "goalId" } },
        { op: "patch", values: { lastGoalSetAt: { now: true } } },
      ],
    },
    {
      apiName: "complete_task",
      description: "Mark a Task as done, recording when it finished and what it produced.",
      objectType: "Task",
      target: "taskId",
      parameters: {
        taskId: { type: "string", maxLength: 64 },
        outcome: { type: "string", maxLength: 1000, description: "What the Task produced." },
      },
      preconditions: [{ property: "status", op: "ne", value: "blocked", message: "a blocked Task must be unblocked before it can be completed" }],
      policy: {
        roles: ["owner", "mind", "agent"],
        row: [{ property: "status", op: "in", value: ["todo", "in_progress", "blocked"], message: "row-level policy: only Tasks still on the board (not done) can be completed" }],
        columns: ["Task.status", "Task.completedAt", "Task.outcome"],
      },
      effects: [
        { op: "patch", values: { status: "done", completedAt: { now: true }, outcome: { param: "outcome" } } },
      ],
    },
    {
      apiName: "consolidate_memory",
      description: "Consolidate a Memory: write its durable summary and mark it consolidated (once only).",
      objectType: "Memory",
      target: "memoryId",
      parameters: {
        memoryId: { type: "string", maxLength: 64 },
        summary: { type: "string", maxLength: 1000, required: true },
      },
      preconditions: [{ property: "importance", op: "gte", value: 2, message: "only Memories of importance 2 or higher are consolidated" }],
      policy: {
        roles: ["owner", "mind", "agent"],
        row: [{ property: "consolidated", op: "ne", value: true }],
        columns: ["Memory.consolidated", "Memory.consolidatedAt", "Memory.summary"],
      },
      effects: [
        { op: "patch", values: { consolidated: true, consolidatedAt: { now: true }, summary: { param: "summary" } } },
      ],
    },
  ];

  // Domain lineage that cannot be derived from the registry: upstream sources, transforms and the
  // agents/consumers that read each object or metric. Registry-derived (metric/link) and action edges
  // are added by syncFromRegistry()/syncLineage() in buildOneMindOntology().
  const lineage = [
    { from: "source:1mind/conversation-transcripts", to: "transform:conversation-ingest", note: "chat and voice transcripts land here first" },
    { from: "transform:conversation-ingest", to: "objectType:Conversation", note: "transcripts become Conversation objects" },
    { from: "objectType:Conversation#summary", to: "transform:memory-extraction", note: "finished conversations are mined for memories" },
    { from: "transform:memory-extraction", to: "objectType:Memory#content", note: "extracted memories are written as Memory.content" },
    { from: "objectType:Memory#content", to: "transform:memory-consolidation", note: "consolidate_memory rewrites content into a summary" },
    { from: "transform:memory-consolidation", to: "objectType:Memory#summary" },
    { from: "objectType:Conversation#summary", to: "consumer:agents.conversation-responder" },
    { from: "objectType:Goal#status", to: "consumer:agents.goal-tracker" },
    { from: "objectType:Task#status", to: "consumer:agents.task-runner" },
    { from: "metric:goalCompletion", to: "consumer:agents.goal-planner" },
    { from: "metric:memoryRecall", to: "consumer:agents.memory-curator" },
    { from: "objectType:Memory#summary", to: "consumer:agents.memory-curator" },
  ];

  return structuredClone({ objectTypes, linkTypes, metrics, actions, lineage });
}

/**
 * Build the 1MIND ontology: register every definition (idempotent on an existing registry) and wire
 * the lineage graph. Pass { registry, objects, actions, lineage } to add the domain to existing
 * instances; omit them to get fresh ones. Returns { registry, objects, actions, lineage, query }.
 */
export function buildOneMindOntology(opts = {}) {
  const registry = opts.registry || new OntologyRegistry(opts);
  const defs = oneMindDefinitions();
  for (const t of defs.objectTypes) registry.registerObjectType(t);
  for (const l of defs.linkTypes) registry.registerLinkType(l);
  for (const m of defs.metrics) registry.registerMetric(m);
  const objects = opts.objects || new OntologyObjects(registry, opts);
  const actions = opts.actions || new OntologyActions(registry, objects, opts);
  for (const a of defs.actions) actions.register(a);
  const lineage = opts.lineage || new OntologyLineage(registry, opts);
  lineage.syncFromRegistry();
  actions.syncLineage(lineage);
  for (const e of defs.lineage) lineage.addEdge(e.from, e.to, { ...(e.transform ? { transform: e.transform } : {}), ...(e.note ? { note: e.note } : {}) });
  return { registry, objects, actions, lineage, query: new OntologyQuery(objects) };
}

/**
 * Load the persisted ontology named `name`, or seed 1MIND's domain on first use and save it.
 * Returns { registry, objects, actions, lineage, query, seeded }.
 */
export function loadOrSeedOneMindOntology(name = "ontology", opts = {}) {
  const loaded = loadOntology(name, opts);
  if (loaded) return { ...loaded, query: new OntologyQuery(loaded.objects), seeded: false };
  const built = buildOneMindOntology(opts);
  saveOntology(built.registry, built.objects, name, { lineage: built.lineage, actions: built.actions });
  return { ...built, seeded: true };
}
