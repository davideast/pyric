/**
 * `@pyric/rules/internal/rtdb-runtime` — narrow RTDB runtime rules compiler,
 * evaluator, and data/path/query helpers without `zod`, the constraints DSL,
 * or offline diff/lint/source-location tooling.
 */
export {
  collectAncestors as collectRtdbRuleAncestors,
  simulatedAuthOf as rtdbAuthVariable,
  wildcardChildOf as rtdbWildcardChild,
  SimulateHandler,
} from '../rtdb/simulation/handler.js';
export type { AncestorMatch as RtdbRuleAncestor } from '../rtdb/simulation/handler.js';
export {
  buildRuleExpression,
  compileRtdbRules,
  serializeRtdbRules,
  simulateRtdbRules,
} from '../rtdb/compiled-rules.js';
export type { CompiledRtdbRules, SimulateRtdbOptions } from '../rtdb/compiled-rules.js';
export { simulationQueryProblem, validateSimulationInput } from '../rtdb/simulation/spec-runtime.js';
export type {
  RtdbRuleEvaluation,
  SimulationAuthInput,
  SimulationInput,
  SimulationMockData,
  SimulationQuery,
  SimulationResult,
  SimulateErrorCodeValue,
  SimulateResult,
} from '../rtdb/simulation/spec-runtime.js';
export type {
  ParsedExpression,
  ParsedExpression as RtdbExpressionParseResult,
  RtdbNode,
  RtdbRuleExpression,
  RtdbStructuralFinding,
  RuleError,
  RuleLint,
} from '../rtdb/types.js';
export { rtdbRulesSourceRejection } from '../rtdb/source-rejection.js';
export type { RtdbRulesSourceRejection } from '../rtdb/source-rejection.js';
export { stripJsonComments, toStrictRulesJson } from '../rtdb/rules-text.js';
export { findMatchingNodesAtPath, nodesDeclaringIndex } from '../rtdb/index-lookup.js';
export {
  DEFAULT_DATABASE_RULES_FILE,
  databaseRulesConfig,
} from '../rtdb/data/database-rules-config.js';
export type {
  DatabaseRulesConfig,
  DatabaseRulesConfigOptions,
  DatabaseRulesFileTarget,
  UnresolvedDatabaseRulesTarget,
} from '../rtdb/data/database-rules-config.js';
export {
  LOCKED_DATABASE_RULES,
  UNNAMED_DEFAULT_DATABASE_INSTANCE,
  createDatabaseInstanceRegistry,
  databaseInstanceKey,
  databaseInstanceNamed,
  defaultDatabaseInstance,
  defaultDatabaseInstanceName,
  isCustomDatabaseHost,
  isDefaultDatabaseInstance,
  parseDatabaseLocationUrl,
  parseDatabaseUrl,
  resolveDatabaseInstance,
  undeployedInstanceNotice,
} from '../rtdb/data/instances.js';
export type {
  DatabaseInstance,
  DatabaseInstanceRegistry,
  DatabaseLocationUrl,
} from '../rtdb/data/instances.js';
export { jsonEqual } from '../rtdb/data/json-equal.js';
export type { JsonValue } from '../rtdb/data/json-value.js';
export {
  inlinePriorities,
  normalizeNode,
  normalizeRuleWrite,
  withPriorities,
  writePriority,
  type InlinePriority,
} from '../rtdb/data/normalize.js';
export { pathSegments } from '../rtdb/data/paths.js';
export type { Bound, LimitKind, OrderBy, QuerySpec } from '../rtdb/data/query-spec.js';
export {
  END_ALREADY_SET,
  START_ALREADY_SET,
  normalizeOptionalEndpointValue,
  validateCursorKey,
  validateLimit,
  validateOrderByChildPath,
  validateQuerySpec,
} from '../rtdb/data/query-validation.js';
export type { EndEndpointKind, StartEndpointKind } from '../rtdb/data/query-validation.js';
export { SDK_VERSION } from '../rtdb/data/sdk-version.js';
export {
  isIncrementSentinel,
  isServerTimestampSentinel,
  resolveSentinels,
} from '../rtdb/data/sentinels.js';
export type { IncrementSentinel, ServerTimestampSentinel } from '../rtdb/data/sentinels.js';
export {
  RTDB_INFO_READ_EXEMPTION_REASON,
  invalidInfoWrite,
  isInfoPath,
  isRtdbInfoReadExempt,
  validateReferencePath,
  validateUpdatePaths,
  validateWritablePath,
} from '../rtdb/data/writable-path.js';
export {
  errorPrefix,
  isInvalidJSONNumber,
  validateData,
  validateWrite,
} from '../rtdb/data/write-validation.js';
