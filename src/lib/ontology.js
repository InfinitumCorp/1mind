// Ontology layer entry point (see docs/ONTOLOGY.md).
export {
  OntologyRegistry,
  OntologyError,
  computeMetric,
  matchesFilter,
  checkValue,
  PROPERTY_TYPES,
  CARDINALITIES,
  AGGREGATIONS,
  FILTER_OPS,
  normalizePropertySpec,
} from "./ontology/registry.js";
export { OntologyObjects, saveOntology, loadOntology } from "./ontology/objects.js";
export { OntologyLineage, parseLineageRef, LINEAGE_KINDS } from "./ontology/lineage.js";
export { OntologyActions, OntologyAuditLog } from "./ontology/actions.js";
export { OntologyQuery, QUERY_LIMITS } from "./ontology/query.js";
export { ONEMIND, oneMindDefinitions, buildOneMindOntology, loadOrSeedOneMindOntology } from "./ontology/seed.js";
