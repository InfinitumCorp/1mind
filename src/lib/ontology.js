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
} from "./ontology/registry.js";
export { OntologyObjects, saveOntology, loadOntology } from "./ontology/objects.js";
export { OntologyLineage, parseLineageRef, LINEAGE_KINDS } from "./ontology/lineage.js";
