/**
 * Pure runtime Firestore rules test/result types and helpers, kept free of
 * `zod` so browser sandbox bundles do not pull schema machinery.
 *
 * `spec.ts` re-exports everything here alongside its `zod` schemas.
 */
import type { ExprTraceEntry } from '../simulator/evaluator.js';
import type { ListQueryProofReport } from '../simulator/list-query-proof.js';
import { documentRelativePath } from '../simulator/request-path.js';

export const FIRESTORE_METHODS = ['get', 'list', 'create', 'update', 'delete'] as const;
export type FirestoreMethod = (typeof FIRESTORE_METHODS)[number];

export interface TestIdentity {
  uid: string;
  tenant?: string;
  token?: Record<string, unknown>;
}

export interface FunctionMock {
  function: 'get' | 'exists';
  path: string;
  result: Record<string, unknown> | boolean;
}

export type WriteMode =
  | { kind: 'create' }
  | { kind: 'set'; merge: boolean }
  | { kind: 'update' }
  | { kind: 'delete' };

export type SerializedListQueryWrapper =
  | { readonly __type: 'reference'; readonly path: string; readonly databaseId?: string }
  | { readonly __type: 'path'; readonly segments: readonly string[] }
  | { readonly __type: 'timestamp'; readonly seconds: number; readonly nanos: number }
  | { readonly __type: 'bytes'; readonly base64: string }
  | { readonly __type: 'latlng'; readonly lat: number; readonly lng: number }
  | { readonly __type: 'duration'; readonly seconds: number; readonly nanos: number }
  | { readonly __type: 'float'; readonly value: number };

export type ListQueryScalar = string | number | boolean | null | SerializedListQueryWrapper;

export interface ListQueryWhereConstraint {
  field: string;
  op: string;
  value: ListQueryScalar | ListQueryScalar[];
}

export type ListQueryOrderDirection = 'ASC' | 'DESC';

export interface ListQuery {
  where?: ListQueryWhereConstraint[];
  limit?: number;
  offset?: number;
  orderBy?: Record<string, ListQueryOrderDirection> | string;
}

export type ExpressionReportLevel = 'NONE' | 'VISITED' | 'FULL';

export interface RulesTestIssue {
  sourcePosition?: unknown;
  description: string;
  severity: string;
}

export interface RulesTestApiResultDetails {
  errorPosition?: unknown;
  functionCalls?: unknown[];
  visitedExpressions?: unknown[];
  expressionReports?: unknown[];
}

export interface TestCase {
  description: string;
  expectation: 'ALLOW' | 'DENY';
  method: FirestoreMethod;
  path: string;
  auth?: TestIdentity | null;
  data?: Record<string, unknown>;
  resource?: Record<string, unknown>;
  functionMocks?: FunctionMock[];
  query?: ListQuery;
  requestTime?: string;
  writeMode?: WriteMode;
}

export interface RuleEvaluation {
  ruleIndex: number;
  operations: Array<'read' | 'write' | 'get' | 'list' | 'create' | 'update' | 'delete'>;
  verdict: 'ALLOW' | 'DENY' | 'UNSUPPORTED' | 'ERROR';
  conditionText?: string;
  line?: number;
  col?: number;
  column?: number;
  file?: string;
  citation?: string;
  matchPath?: string;
  message?: string;
  evaluatedExpressions?: number;
  expressionTrace?: ExprTraceEntry[];
}

export interface PathResolutionEntry {
  line?: number;
  blockPath: string;
  matchedSegments: number;
  totalSegments: number;
  bindings: Record<string, string>;
  matched: boolean;
  reason?: 'literal-mismatch' | 'request-shorter' | 'no-matching-child';
}

export interface PathResolutionTrace {
  requestPath: string;
  attempts: PathResolutionEntry[];
}

export interface RulesResourceLimit {
  kind: 'expressions' | 'document-lookups';
  limit: number;
  message: string;
  line?: number;
  column?: number;
}

export interface TestResult {
  description: string;
  expectation: 'ALLOW' | 'DENY';
  state: 'PASSED' | 'FAILED' | 'UNSUPPORTED';
  decision: 'ALLOW' | 'DENY' | 'UNSUPPORTED';
  trace: RuleEvaluation[];
  notes: string[];
  pathResolution?: PathResolutionTrace;
  api?: RulesTestApiResultDetails;
  evaluatedExpressions?: number;
  resourceLimit?: RulesResourceLimit;
  queryProof?: ListQueryProofReport;
}

export type TestFirestoreRulesResult =
  | {
      success: true;
      data: {
        passed: number;
        failed: number;
        unsupported: number;
        results: TestResult[];
        issues?: RulesTestIssue[];
      };
    }
  | { success: false; error: { code: string; message: string; recoverable: boolean } };

export interface EvaluatedRuleInfo {
  verdict: 'allow' | 'deny';
  line?: number;
  col?: number;
  column?: number;
  file?: string;
  citation?: string;
  expression?: string;
  expressionTrace?: ExprTraceEntry[];
}

/** Project the deciding rule from a simulated {@link TestResult}. */
export function projectEvaluatedRule(result: TestResult): EvaluatedRuleInfo | undefined {
  if (result.decision === 'UNSUPPORTED') return undefined;
  const isAllowed = result.decision === 'ALLOW';
  const verdict: 'allow' | 'deny' = isAllowed ? 'allow' : 'deny';
  let deciding: RuleEvaluation | undefined;
  if (isAllowed) {
    deciding = result.trace.find((t) => t.verdict === 'ALLOW');
  } else if (result.resourceLimit !== undefined && result.trace.length > 0) {
    deciding = result.trace[result.trace.length - 1];
  } else {
    deciding = result.trace.find((t) => t.verdict === 'DENY' || t.verdict === 'ERROR');
    if (deciding === undefined && result.trace.length > 0) {
      deciding = result.trace[result.trace.length - 1];
    }
  }
  if (deciding === undefined) return undefined;
  const info: EvaluatedRuleInfo = { verdict };
  if (deciding.line !== undefined) info.line = deciding.line;
  if (deciding.col !== undefined) {
    info.col = deciding.col;
    info.column = deciding.col;
  }
  if (deciding.column !== undefined) {
    info.col = deciding.column;
    info.column = deciding.column;
  }
  if (deciding.file !== undefined) info.file = deciding.file;
  if (deciding.citation !== undefined) info.citation = deciding.citation;
  if (deciding.conditionText !== undefined) info.expression = deciding.conditionText;
  if (deciding.expressionTrace !== undefined) info.expressionTrace = deciding.expressionTrace;
  if (info.line !== undefined || info.expression !== undefined || info.expressionTrace !== undefined) {
    return info;
  }
  return undefined;
}

export function renderLegacyDebugMessages(result: TestResult): string[] {
  const out: string[] = [];
  for (const note of result.notes) out.push(note);
  for (const entry of result.trace) {
    const ops = entry.operations.join(',');
    const head = `Rule #${entry.ruleIndex} (${ops})`;
    if (entry.verdict === 'ALLOW') {
      out.push(`${head} → ALLOW`);
    } else if (entry.verdict === 'DENY') {
      out.push(`${head} → deny`);
    } else if (entry.verdict === 'UNSUPPORTED') {
      out.push(`${head} → unsupported: ${entry.message ?? ''}`);
    } else {
      out.push(`${head} → error: ${entry.message ?? ''}`);
    }
  }
  out.push(`Simulated: ${result.decision}`);
  return out;
}

const DB_PREFIX = '/databases/(default)/documents/';

/** The full resource name of a document path. */
export function normalizeDocPath(path: string): string {
  return `${DB_PREFIX}${documentRelativePath(path)}`;
}
