/**
 * `@pyric/rules/internal/firestore-runtime` — narrow Firestore runtime rules
 * evaluation entrypoint without the rules linter, browser stdlib module bundle,
 * game-rules generators, or `zod`-backed test specs.
 */
export {
  parseToAST,
  parseToASTOrError,
  parseFunctions,
  parseExpression,
  parseRulesFile,
} from '../grammar/FirestoreParser.js';
export type { ParseError, ParseResult } from '../grammar/FirestoreParser.js';
export { assembleExpression, assembleExpression as printExpression } from '../grammar/FirestoreAssembler.js';
export {
  allServiceBlocks,
  firestoreServiceBlock,
  isFirestoreServiceName,
  isRecognizedServiceName,
  isStorageServiceName,
  selectServicesToAnalyze,
  topLevelMatches,
} from '../grammar/service-blocks.js';
export type { LintTargetService } from '../grammar/service-blocks.js';
export {
  checkRulesSource,
  rulesGrammarRejection,
  rulesSourceRejection,
  sourceCompileLimitViolations,
  DUPLICATE_SERVICE_REASON,
  duplicateServiceRejection,
} from '../grammar/source-compile-limits.js';
export type { RulesSourceRejection } from '../grammar/source-compile-limits.js';
export { compileLimitViolations, describeCompileLimitViolations } from '../grammar/compile-limits.js';
export type { CompileLimitViolation } from '../grammar/compile-limits.js';
export { parseErrorWording } from '../grammar/parse-error-wording.js';
export type { ParseFailurePosition } from '../grammar/parse-error-wording.js';
export type {
  FirestoreRules,
  MatchBlock,
  AllowRule,
  Operation,
  FunctionDef,
  LetBinding,
  Expression,
  PathSegment,
  SourceLoc,
  ServiceBlock,
} from '../grammar/FirestoreAST.js';
export type { LintResult, LintWarning, LintOptions, RulesMetrics } from '../linter/linter.js';

export { SimulateFirestoreRulesHandler, SERVER_TIMESTAMP } from '../simulator/handler.js';
export { DOCUMENT_PATH_FORM, documentRelativePath } from '../simulator/request-path.js';
export {
  collectMatches,
  indexRulesetScopes,
  renderMatchBlockPath,
} from '../simulator/match-resolution.js';
export type { MatchResult } from '../simulator/match-resolution.js';
export {
  collectRootMatches,
  resolveRootMatch,
  resolveRootBlockMatch,
  rootBlockGovernsEveryDocument,
  rootGovernsEveryDocument,
} from '../simulator/root-match.js';
export type { RootMatch } from '../simulator/root-match.js';
export { evaluateQueryProof } from '../simulator/query-proof.js';
export type {
  QueryConstraints,
  QueryProofResidual,
  QueryWhereConstraint,
  QueryWhereValue,
} from '../simulator/query-proof.js';
export {
  formatQueryScalarForRemediation,
  isQueryProofScalar,
  queryProofScalarsEqual,
  replaceTokenInQueryScalar,
} from '../simulator/query-proof-residual.js';
export type {
  FormatQueryScalarOptions,
  RulesScalar,
  RulesWrapperScalar,
  Scalar as QueryProofScalar,
} from '../simulator/query-proof-residual.js';
export {
  buildQueryRepro,
  listQueryFromConstraints,
  listQueryToConstraints,
  proveListQuery,
  renderQueryRemediation,
  renderQueryRepro,
} from '../simulator/list-query-proof.js';
export type {
  ListProofVerdict,
  ListQueryProofReport,
  QueryProofDiagnostic,
  QueryProofFailure,
  QueryRepro,
} from '../simulator/list-query-proof.js';
export {
  analyzeListRulePathInvariance,
  buildListRuleFunctionScope,
} from '../simulator/list-rule-path-proof.js';
export type {
  ListRuleFunctionScope,
  ListRulePathAnalysis,
} from '../simulator/list-rule-path-proof.js';
export { evaluate, UnsupportedError, TraceRecorder } from '../simulator/evaluator.js';
export type { SimulationContext, ExprTraceEntry } from '../simulator/evaluator.js';
export type { DocumentLookupMeta } from '../simulator/evaluation-context.js';
export { EXISTS_ONLY_DOC, normalizeDocumentPath, resolveExists, resolveGet } from '../simulator/document-lookups.js';
export { projectAfterState } from '../simulator/project-after-state.js';
export { reviveFirestoreNumbers } from '../simulator/firestore-values.js';
export { rulesValuesEqual, listElementsEqual, setElementsEqual } from '../simulator/value-equality.js';
export { resolveExpressionsInData, ExpressionWalkError } from '../simulator/expression/walk-data.js';
export { EvalError } from '../simulator/expression/eval-errors.js';
export { tokenize } from '../simulator/expression/lexer.js';
export { parse } from '../simulator/expression/parser.js';
export { ExpressionLexError, ExpressionParseError } from '../simulator/expression/types.js';

export {
  RulesValue,
  NO_OP,
  ValueRangeError,
  Bytes,
  Duration,
  RulesFloat,
  LatLng,
  Path,
  Reference,
  referenceToResourceName,
  Timestamp,
  Vector,
  MapDiff,
  FirestoreSet,
  INT64_MAX,
  INT64_MIN,
  isHostIntNumber,
  isRulesInt,
  rulesFloatValue,
  rulesInt,
  rulesNumberAsDouble,
} from './wrappers.js';

export {
  FIRESTORE_METHODS,
  projectEvaluatedRule,
  renderLegacyDebugMessages,
  normalizeDocPath,
} from '../test/spec-runtime.js';
export type {
  FirestoreMethod,
  TestCase,
  TestIdentity,
  TestResult,
  TestFirestoreRulesResult,
  FunctionMock,
  WriteMode,
  SerializedListQueryWrapper,
  ExpressionReportLevel,
  ListQuery,
  ListQueryWhereConstraint,
  ListQueryOrderDirection,
  RulesTestApiResultDetails,
  RulesTestIssue,
  RuleEvaluation,
  PathResolutionEntry,
  PathResolutionTrace,
  RulesResourceLimit,
  EvaluatedRuleInfo,
} from '../test/spec-runtime.js';
export {
  attachOrBudgetStep,
  getListBlockSteps,
  getOrBudgetStepExpressions,
  getOrBudgetSteps,
  projectWorstCaseBudgetExpr,
  setListBlockSteps,
} from '../simulator/list-proof-budget.js';
export type {
  ListBlockStep,
  OrBudgetStep,
  WorstCaseBudgetOptions,
} from '../simulator/list-proof-budget.js';
export {
  readAuthoredSourceMap,
  resolveAuthoredLoc,
  resolveAuthoredSourceLoc,
  type AuthoredSourceLoc,
  type AuthoredSourceMap,
} from '../modules/resolver-core.js';
