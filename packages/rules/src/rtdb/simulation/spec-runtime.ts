/**
 * Pure runtime RTDB simulation types and validators, kept free of `zod` so
 * in-process browser sandboxes do not bundle schema machinery.
 *
 * `spec.ts` re-exports everything here alongside its `zod` schemas.
 */
import type { Bound, OrderBy } from '../data/query-spec.js';
import {
  END_ALREADY_SET,
  START_ALREADY_SET,
  validateOrderByChildPath,
  validateQuerySpec,
} from '../data/query-validation.js';
import { thrownMessage } from './thrown-message.js';

export type SimulationQueryScalar = string | number | boolean | null;

export interface SimulationQuery {
  orderByChild?: string | null;
  orderByKey?: boolean | null;
  orderByValue?: boolean | null;
  orderByPriority?: boolean | null;
  equalTo?: SimulationQueryScalar;
  limitToFirst?: number | null;
  limitToLast?: number | null;
  startAt?: SimulationQueryScalar;
  endAt?: SimulationQueryScalar;
}

export type SimulationMockData =
  | Record<string, unknown>
  | unknown[]
  | string
  | number
  | boolean
  | null;

export interface SimulationAuthInput {
  uid: string;
  tenant?: string;
  token?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SimulationInput {
  operation: 'read' | 'write' | 'validate';
  path: string;
  auth: SimulationAuthInput | null;
  mockData: SimulationMockData;
  newData?: unknown;
  updates?: Array<{ path: string; value?: unknown }>;
  query?: SimulationQuery;
  now?: number;
}

export type SimulateErrorCodeValue = 'INVALID_INPUT' | 'NO_MATCHING_RULE' | 'EVALUATION_ERROR';

export interface RtdbRuleEvaluation {
  path: string;
  kind: 'read' | 'write' | 'validate';
  conditionText: string;
  verdict: 'ALLOW' | 'DENY' | 'ERROR' | 'UNSUPPORTED';
  message?: string;
  pathVariableBindings: Record<string, string>;
  instance?: string;
}

export interface SimulationResult {
  allowed: boolean;
  unsupported?: boolean;
  matchedPath: string;
  matchedRule: string;
  reason: string;
  pathVariableBindings: Record<string, string>;
  trace: RtdbRuleEvaluation[];
}

export type SimulateResult =
  | { success: true; data: SimulationResult }
  | { success: false; error: { code: SimulateErrorCodeValue; message: string; recoverable: boolean } };

/** Optional hooks for observing rule evaluation without changing simulation results. */
export interface SimulateRtdbOptions {
  readonly onRuleRead?: (traceIndex: number, source: 'stored' | 'postWrite', path: string) => void;
}

const QUERY_KEYS = new Set([
  'orderByChild',
  'orderByKey',
  'orderByValue',
  'orderByPriority',
  'equalTo',
  'limitToFirst',
  'limitToLast',
  'startAt',
  'endAt',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isQueryScalar(value: unknown): value is SimulationQueryScalar {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  return typeof value === 'number' && !Number.isNaN(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateQueryObject(query: unknown, strict: boolean): string[] {
  if (!isRecord(query)) return ['Invalid input: expected object'];
  const issues: string[] = [];
  if (strict) {
    const unknown = Object.keys(query).filter((k) => !QUERY_KEYS.has(k));
    if (unknown.length > 0) {
      issues.push(`Unrecognized key${unknown.length === 1 ? '' : 's'}: ${unknown.map((k) => `"${k}"`).join(', ')}`);
    }
  }
  const { orderByChild, orderByKey, orderByValue, orderByPriority, equalTo, limitToFirst, limitToLast, startAt, endAt } = query;
  if (orderByChild !== undefined && orderByChild !== null && typeof orderByChild !== 'string') {
    issues.push('orderByChild: expected string or null');
  }
  for (const [k, v] of [['orderByKey', orderByKey], ['orderByValue', orderByValue], ['orderByPriority', orderByPriority]] as const) {
    if (v !== undefined && v !== null && typeof v !== 'boolean') {
      issues.push(`${k}: expected boolean or null`);
    }
  }
  for (const [k, v] of [['equalTo', equalTo], ['startAt', startAt], ['endAt', endAt]] as const) {
    if (v !== undefined && !isQueryScalar(v)) {
      issues.push(`${k}: expected string, number, boolean, or null`);
    }
  }
  for (const [k, v] of [['limitToFirst', limitToFirst], ['limitToLast', limitToLast]] as const) {
    if (v !== undefined && v !== null && (typeof v !== 'number' || Number.isNaN(v))) {
      issues.push(`${k}: expected number or null`);
    }
  }
  return issues;
}

function orderByOf(q: SimulationQuery): OrderBy | null {
  if (q.orderByChild != null) return { kind: 'child', path: q.orderByChild };
  if (q.orderByKey === true) return { kind: 'key' };
  if (q.orderByValue === true) return { kind: 'value' };
  if (q.orderByPriority === true) return { kind: 'priority' };
  return null;
}

function boundsOf(q: SimulationQuery): Bound[] {
  const named = [['startAt', q.startAt], ['endAt', q.endAt], ['equalTo', q.equalTo]] as const;
  return named.flatMap(([kind, value]) => (value == null ? [] : [{ kind, value }]));
}

/** The reason a query cannot be a single Realtime Database query, or null when valid. */
export function simulationQueryProblem(query: unknown): string | null {
  const issues = validateQueryObject(query, true);
  if (issues.length > 0) {
    return `query is not a Realtime Database query: ${issues.join('; ')}`;
  }
  const q = query as SimulationQuery;
  const childPath = q.orderByChild;
  const childPathProblem = childPath == null ? null : thrownMessage(() => validateOrderByChildPath(childPath));
  if (childPathProblem !== null) return childPathProblem;
  if (q.orderByChild != null && q.orderByChild.split('/').filter(Boolean).length === 0) {
    return 'orderByChild: cannot pass in empty path. Use orderByValue() instead.';
  }
  const orderings = [
    q.orderByChild != null,
    q.orderByKey === true,
    q.orderByValue === true,
    q.orderByPriority === true,
  ].filter(Boolean).length;
  if (orderings > 1) return 'query names more than one of orderByChild, orderByKey and orderByValue.';
  if (q.equalTo !== undefined && q.startAt !== undefined) {
    return START_ALREADY_SET.equalTo;
  }
  if (q.equalTo !== undefined && q.endAt !== undefined) {
    return END_ALREADY_SET.equalTo;
  }
  if (q.limitToFirst != null && q.limitToLast != null) {
    return 'query names both limitToFirst and limitToLast.';
  }
  for (const [name, n] of [['limitToFirst', q.limitToFirst], ['limitToLast', q.limitToLast]] as const) {
    if (n != null && (!Number.isInteger(n) || n <= 0)) {
      return `query.${name} must be a positive integer.`;
    }
  }
  return thrownMessage(() => validateQuerySpec({ orderBy: orderByOf(q), bounds: boundsOf(q), limit: null }));
}

function isValidMockData(value: unknown): value is SimulationMockData {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (isFiniteNumber(value)) return true;
  if (Array.isArray(value)) return true;
  return isRecord(value);
}

/** Pure TypeScript equivalent of `SimulationInputSchema.safeParse(rawInput)`. */
export function validateSimulationInput(
  rawInput: unknown,
): { success: true; data: SimulationInput } | { success: false; message: string } {
  if (!isRecord(rawInput)) {
    return { success: false, message: 'Invalid input: expected object' };
  }
  const { operation, path, auth, mockData, newData, updates, query, now } = rawInput;
  if (operation !== 'read' && operation !== 'write' && operation !== 'validate') {
    return { success: false, message: "operation: expected 'read', 'write', or 'validate'" };
  }
  if (typeof path !== 'string' || path.length === 0 || !path.startsWith('/')) {
    return { success: false, message: "path: expected non-empty string starting with '/'" };
  }
  if (auth !== null) {
    if (!isRecord(auth) || typeof auth.uid !== 'string') {
      return { success: false, message: 'auth: expected null or object with string uid' };
    }
    if (auth.tenant !== undefined && typeof auth.tenant !== 'string') {
      return { success: false, message: 'auth.tenant: expected string' };
    }
    if (auth.token !== undefined && !isRecord(auth.token)) {
      return { success: false, message: 'auth.token: expected object' };
    }
  }
  if (!isValidMockData(mockData)) {
    return { success: false, message: 'mockData: expected JSON value' };
  }
  if (updates !== undefined) {
    if (!Array.isArray(updates)) {
      return { success: false, message: 'updates: expected array' };
    }
    for (let i = 0; i < updates.length; i++) {
      const entry = updates[i];
      if (!isRecord(entry) || typeof entry.path !== 'string' || entry.path.length === 0 || !entry.path.startsWith('/')) {
        return { success: false, message: `updates[${i}].path: expected non-empty string starting with '/'` };
      }
    }
  }
  if (query !== undefined) {
    const queryIssues = validateQueryObject(query, false);
    if (queryIssues.length > 0) {
      return { success: false, message: `query: ${queryIssues.join('; ')}` };
    }
  }
  if (now !== undefined && (typeof now !== 'number' || Number.isNaN(now))) {
    return { success: false, message: 'now: expected number' };
  }
  const data: SimulationInput = {
    operation,
    path,
    auth: auth as SimulationAuthInput | null,
    mockData,
  };
  if (Object.hasOwn(rawInput, 'newData')) data.newData = newData;
  if (updates !== undefined) data.updates = updates as Array<{ path: string; value?: unknown }>;
  if (query !== undefined) data.query = query as SimulationQuery;
  if (now !== undefined) data.now = now;
  return { success: true, data };
}
