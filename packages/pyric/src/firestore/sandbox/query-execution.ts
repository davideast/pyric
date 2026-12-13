import type { QueryWhereFilterOp } from './query-operators.js';
import {
  Bytes as RulesBytes,
  Duration as RulesDuration,
  LatLng as RulesLatLng,
  Path as RulesPath,
  Reference as RulesReference,
  Timestamp as RulesTimestamp,
  type RulesScalar,
} from '@pyric/rules/internal/firestore-runtime';
import { activityValue } from './activity-query-value.js';
import {
  registeredQueryValue,
  registeredReferenceQueryValue,
} from './query-value-registry.js';
import { fieldPathKeySegments } from './update-fields.js';
import { isPlainObject } from './value-resolver.js';
import { topK } from './topk.js';
import { firestoreValuesEqual } from './value-equality.js';
import { compareValues, typeOrderRank } from './query-value-order.js';
import { FirestoreCompatError } from './firestore-compat-error.js';
import { normalizeQueryOrders } from '../internal/implicit-order.js';
import type { DocStore } from './local-state.js';
import type { QueryConstraints, QueryWhereConstraint } from './list-query-proof.js';
import type { FirestoreSimError } from './errors.js';

type QueryDocumentData = Record<string, unknown>;
export type { QueryWhereFilterOp } from './query-operators.js';
export type QueryOrderDirection = 'asc' | 'desc';
export type QueryFilter =
  | { readonly kind: 'where'; readonly field: string; readonly op: QueryWhereFilterOp; readonly value: unknown }
  | { readonly kind: 'and'; readonly filters: readonly QueryFilter[] }
  | { readonly kind: 'or'; readonly filters: readonly QueryFilter[] };
export interface QueryOrderClause {
  readonly field: string;
  readonly direction: QueryOrderDirection;
}
export interface QueryCursor {
  readonly values: readonly unknown[];
  readonly inclusive: boolean;
  readonly fromSnapshot: boolean;
}
export interface QueryExecutionSpec {
  readonly filters: readonly QueryFilter[];
  readonly orders: readonly QueryOrderClause[];
  readonly limitCount?: number;
  readonly limitFromEnd: boolean;
  readonly start?: QueryCursor;
  readonly end?: QueryCursor;
}
export interface QueryRow {
  path: string;
  data: QueryDocumentData;
  phantom?: true;
}
export type QueryScope =
  | { kind: 'collection'; path: string }
  | { kind: 'collection-group'; collectionId: string };
export interface RunQueryRequest {
  readonly scope: QueryScope;
  readonly auth: { uid: string; token?: Record<string, unknown> } | null;
  readonly execution: QueryExecutionSpec;
  readonly bypassRules?: boolean;
  readonly activityQuery?: unknown;
  /** Distinct sum/average field keys when `runQuery` backs an aggregate; `[]` for count-only. */
  readonly aggregateFields?: readonly string[];
}
export type RunQueryResult =
  | { allowed: true; docs: QueryRow[] }
  | { allowed: false; error: FirestoreSimError };

/** Capture the candidate/authorization scope as one indivisible value. */
export function captureQueryScope(input: QueryScope): QueryScope {
  const kind = input.kind;
  if (kind === 'collection') {
    const path = input.path;
    return Object.freeze({ kind, path });
  }
  if (kind === 'collection-group') {
    const collectionId = input.collectionId;
    return Object.freeze({ kind, collectionId });
  }
  throw new FirestoreCompatError({
    code: 'invalid-argument',
    message: `Unknown query scope kind: ${String(kind)}`,
  });
}

/** Capture untrusted structural plan data exactly once at the engine boundary.
 * Opaque operands remain identity-preserving references; only the query-plan
 * containers and scalar control fields are copied and frozen. */
export function captureQueryExecutionSpec(input: QueryExecutionSpec): QueryExecutionSpec {
  const captureFilter = (filter: QueryFilter): QueryFilter => {
    const kind = filter.kind;
    if (kind === 'where') {
      const field = filter.field;
      const op = filter.op;
      const value = filter.value;
      return Object.freeze({ kind, field, op, value });
    }
    if (kind !== 'and' && kind !== 'or') {
      throw new FirestoreCompatError({
        code: 'invalid-argument',
        message: `Unknown query filter kind: ${String(kind)}`,
      });
    }
    const children = filter.filters;
    return Object.freeze({
      kind,
      filters: Object.freeze(Array.from(children, captureFilter)),
    });
  };
  const captureCursor = (cursor: QueryCursor | undefined): QueryCursor | undefined => {
    if (cursor === undefined) return undefined;
    const values = cursor.values;
    const inclusive = cursor.inclusive;
    const fromSnapshot = cursor.fromSnapshot;
    return Object.freeze({
      values: Object.freeze(Array.from(values)),
      inclusive,
      fromSnapshot,
    });
  };

  const filters = input.filters;
  const orders = input.orders;
  const limitCount = input.limitCount;
  const limitFromEnd = input.limitFromEnd;
  const start = input.start;
  const end = input.end;
  const capturedFilters = Object.freeze(Array.from(filters, captureFilter));
  assertQueryDisjunctionLimits(capturedFilters);
  return Object.freeze({
    filters: capturedFilters,
    orders: Object.freeze(Array.from(orders, (order) => {
      const field = order.field;
      const direction = order.direction;
      return Object.freeze({ field, direction });
    })),
    limitCount,
    limitFromEnd,
    start: captureCursor(start),
    end: captureCursor(end),
  });
}

function countFilterDisjunctions(filter: QueryFilter): number {
  if (filter.kind === 'where') {
    const { op, value } = filter;
    if (op === 'in' || op === 'array-contains-any') {
      if (!Array.isArray(value)) return 1;
      if (value.length > 30) {
        throw new FirestoreCompatError({
          code: 'invalid-argument',
          message: `'${op}' filters support a maximum of 30 elements in the value array.`,
        });
      }
      return Math.max(1, value.length);
    }
    if (op === 'not-in') {
      if (Array.isArray(value) && value.length > 10) {
        throw new FirestoreCompatError({
          code: 'invalid-argument',
          message: "'not-in' filters support a maximum of 10 elements in the value array.",
        });
      }
      return 1;
    }
    return 1;
  }
  if (filter.kind === 'or') {
    if (filter.filters.length === 0) return 1;
    let sum = 0;
    for (const child of filter.filters) {
      sum += countFilterDisjunctions(child);
    }
    return sum;
  }
  let product = 1;
  for (const child of filter.filters) {
    product *= countFilterDisjunctions(child);
  }
  return product;
}

function assertQueryDisjunctionLimits(filters: readonly QueryFilter[]): void {
  let totalDisjunctions = 1;
  for (const filter of filters) {
    totalDisjunctions *= countFilterDisjunctions(filter);
  }
  if (totalDisjunctions > 30) {
    throw new FirestoreCompatError({
      code: 'invalid-argument',
      message: 'Query exceeds maximum of 30 disjunctions.',
    });
  }
}

function toProofScalarOperand(value: unknown): RulesScalar | undefined {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return value;
  }
  if (typeof value !== 'object') return undefined;

  const regRef = registeredReferenceQueryValue(value);
  if (regRef !== undefined) {
    return new RulesReference(regRef.path, regRef.databaseId);
  }
  const regVal = registeredQueryValue(value);
  if (typeof regVal === 'object' && regVal !== null) {
    const snap = regVal as Record<string, unknown>;
    if (
      snap.type === 'timestamp' &&
      typeof snap.seconds === 'number' &&
      typeof snap.nanoseconds === 'number'
    ) {
      const micros = Math.floor(snap.nanoseconds / 1_000) * 1_000;
      return new RulesTimestamp(snap.seconds, micros);
    }
    if (snap.type === 'bytes' && Array.isArray(snap.values)) {
      return new RulesBytes(new Uint8Array(snap.values as number[]));
    }
    if (
      snap.type === 'geo-point' &&
      typeof snap.latitude === 'number' &&
      typeof snap.longitude === 'number'
    ) {
      return new RulesLatLng(snap.latitude, snap.longitude);
    }
  }
  if (ArrayBuffer.isView(value)) {
    if (value instanceof Uint8Array) {
      return new RulesBytes(Uint8Array.prototype.slice.call(value));
    }
    return undefined;
  }
  try {
    const ms = Date.prototype.getTime.call(value);
    return Number.isFinite(ms) ? RulesTimestamp.fromMillis(ms) : undefined;
  } catch {
    // Not a Date instance (checked via internal [[DateValue]] slot without invoking property traps).
  }
  try {
    if (
      value instanceof RulesReference ||
      value instanceof RulesPath ||
      value instanceof RulesTimestamp ||
      value instanceof RulesBytes ||
      value instanceof RulesLatLng ||
      value instanceof RulesDuration
    ) {
      return value;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function toProofWhereConstraint(
  filter: Extract<QueryFilter, { kind: 'where' }>,
): QueryWhereConstraint | undefined {
  // `__name__` constrains document identity during execution; it never
  // proves a predicate on a user data field with the same spelling.
  // Escaped literal-dot field paths (`fieldPathKey`) address literal keys
  // rather than nested map paths, so skip conservative map-rule proof.
  if (filter.field === KEY_FIELD || filter.field.includes('`')) return undefined;
  const raw = filter.value;
  const hasAlternatives = filter.op === 'in' || filter.op === 'array-contains-any';
  if (hasAlternatives && Array.isArray(raw) && raw.length > 0 && raw.length <= 30) {
    const mapped: RulesScalar[] = [];
    for (const item of raw) {
      const converted = toProofScalarOperand(item);
      if (converted === undefined) return undefined;
      mapped.push(converted);
    }
    return Object.freeze({
      field: filter.field,
      op: filter.op,
      value: Object.freeze(mapped),
    });
  }
  // Keep raw numeric `NaN` / `Infinity` behavior identical to legacy check for `where(..., op, number)`
  if (typeof raw === 'number') {
    return Object.freeze({ field: filter.field, op: filter.op, value: raw });
  }
  const scalar = toProofScalarOperand(raw);
  if (scalar !== undefined) {
    return Object.freeze({
      field: filter.field,
      op: filter.op,
      value: scalar,
    });
  }
  return undefined;
}

function buildProofOrderBy(
  orders: readonly QueryOrderClause[],
): Readonly<Record<string, 'ASC' | 'DESC'>> | null {
  if (orders.length === 0) return null;
  const orderMap: Record<string, 'ASC' | 'DESC'> = {};
  for (const order of orders) {
    orderMap[order.field] = order.direction === 'desc' ? 'DESC' : 'ASC';
  }
  return Object.freeze(orderMap);
}

type WhereFilterLeaf = Extract<QueryFilter, { kind: 'where' }>;

function expandFilterConjunctions(filter: QueryFilter): WhereFilterLeaf[][] {
  if (filter.kind === 'where') return [[filter]];
  if (filter.kind === 'and') {
    let arms: WhereFilterLeaf[][] = [[]];
    for (const child of filter.filters) {
      const childArms = expandFilterConjunctions(child);
      arms = arms.flatMap((arm) => childArms.map((sub) => [...arm, ...sub]));
    }
    return arms;
  }
  if (filter.filters.length === 0) return [[]];
  return filter.filters.flatMap(expandFilterConjunctions);
}

/**
 * Expand `execution.filters` into disjunctive normal form (DNF) conjunction arms
 * for list-query authorization. Every returned arm must independently pass
 * `proveListQuery` and residual simulation.
 */
export function queryConstraintArmsForProof(
  execution: QueryExecutionSpec,
): readonly QueryConstraints[] {
  let conjunctionArms: WhereFilterLeaf[][] = [[]];
  for (const filter of execution.filters) {
    const filterArms = expandFilterConjunctions(filter);
    conjunctionArms = conjunctionArms.flatMap((arm) =>
      filterArms.map((sub) => [...arm, ...sub]),
    );
    if (conjunctionArms.length > 30) {
      return Object.freeze([queryConstraintsForProof(execution)]);
    }
  }
  const orderBy = buildProofOrderBy(execution.orders);
  const limit = execution.limitCount ?? null;
  return Object.freeze(
    conjunctionArms.map((armFilters) => {
      const where: QueryWhereConstraint[] = [];
      for (const leaf of armFilters) {
        const projected = toProofWhereConstraint(leaf);
        if (projected !== undefined) where.push(projected);
      }
      return Object.freeze({
        where: Object.freeze(where),
        limit,
        offset: null,
        orderBy,
      });
    }),
  );
}

/** Derive the conservative rules-proof projection from the executable plan.
 * Keeping this derivation beside execution prevents authorization from ever
 * proving a different query than the engine subsequently runs. */
export function queryConstraintsForProof(execution: QueryExecutionSpec): QueryConstraints {
  const where: QueryWhereConstraint[] = [];
  const visit = (filter: QueryFilter): void => {
    if (filter.kind === 'where') {
      const projected = toProofWhereConstraint(filter);
      if (projected !== undefined) where.push(projected);
      return;
    }
    if (filter.kind === 'and') filter.filters.forEach(visit);
    // OR branches guarantee no individual predicate for every result.
  };
  execution.filters.forEach(visit);
  return Object.freeze({
    where: Object.freeze(where),
    limit: execution.limitCount ?? null,
    offset: null,
    orderBy: buildProofOrderBy(execution.orders),
  });
}

/** Describe every filter without traversing user-owned operands during diagnostics. */
export function queryExecutionDiagnostic(execution: QueryExecutionSpec): unknown {
  const filter = (entry: QueryFilter): unknown => entry.kind === 'where'
    ? { kind: entry.kind, field: entry.field, op: entry.op, value: activityValue(entry.value) }
    : { kind: entry.kind, filters: entry.filters.map(filter) };
  return {
    filters: execution.filters.map(filter), orders: execution.orders,
    limitCount: execution.limitCount, limitFromEnd: execution.limitFromEnd,
    ...(execution.start ? { start: { ...execution.start, values: execution.start.values.map(activityValue) } } : {}),
    ...(execution.end ? { end: { ...execution.end, values: execution.end.values.map(activityValue) } } : {}),
  };
}

export function gatherQueryRows(state: DocStore, scope: QueryScope): QueryRow[] {
  if (scope.kind === 'collection') {
    return state.scan(scope.path, { directOnly: true });
  }
  const rows: QueryRow[] = [];
  for (const [path, data] of Object.entries(state.snapshot())) {
    const segments = path.split('/').filter((segment) => segment.length > 0);
    if (
      segments.length > 0 &&
      segments.length % 2 === 0 &&
      segments[segments.length - 2] === scope.collectionId
    ) {
      rows.push({ path, data });
    }
  }
  return rows;
}

const KEY_FIELD = '__name__';

/** Query field paths decode backtick-escaped literal segments and split unquoted segments on `.`. */
export function queryDataFieldValue(data: QueryDocumentData, path: string): unknown {
  let value: unknown = data;
  for (const segment of fieldPathKeySegments(path)) {
    if (!isPlainObject(value) || !Object.hasOwn(value, segment)) return undefined;
    value = value[segment];
  }
  return value;
}

/** Operators that make a `where` clause an inequality filter — these imply
 *  an orderBy on the filtered field (mirrors `getInequalityFilterFields`). */
const INEQUALITY_OPS: ReadonlySet<QueryWhereFilterOp> = new Set<QueryWhereFilterOp>(['<', '<=', '>', '>=', '!=', 'not-in']);

/** A document key as a query value. It is a class instance, not a plain
 *  map, so `compareValues` ranks it as a reference and compares its path
 *  segment by segment (FL-5, FL-6). */
class DocumentKeyValue {
  constructor(readonly path: string) {}
}

/** Read the order value for a row at `field`. `__name__` resolves to the
 *  row's document key; all other fields read from the doc data. */
function orderValue(row: { path: string; data: QueryDocumentData }, field: string): unknown {
  return field === KEY_FIELD ? new DocumentKeyValue(row.path) : queryDataFieldValue(row.data, field);
}

/** The set of fields a filter constrains with an inequality operator —
 *  recurses through composite AND/OR filters. Mirrors upstream
 *  `getInequalityFilterFields`. */
function inequalityFields(filter: QueryFilter): string[] {
  if (filter.kind === 'where') {
    return INEQUALITY_OPS.has(filter.op) ? [filter.field] : [];
  }
  // 'and' / 'or' — gather from sub-filters.
  return filter.filters.flatMap(inequalityFields);
}

// ─────────────────────────────────────────────────────────────────────────
// Range comparators (FS-B3) — canonical, type-order-aware.
//
// Firestore range filters (`<` `<=` `>` `>=`) only match values of the
// SAME canonical type as the operand (a `>` 5 never matches a string),
// so the comparators short-circuit to `false` across type ranks and
// delegate within-type to the canonical `compareValues`. This replaces
// the old `String(a) < String(b)` cross-type fallback that produced
// lexicographic nonsense for timestamps/numbers and broke NaN.
// ─────────────────────────────────────────────────────────────────────────

/** True when `a` and `b` share a canonical type rank (and so are
 *  range-comparable). NaN is a number for ranking but Firestore's
 *  inequality filters never match NaN — guarded by the callers. */
function sameType(a: unknown, b: unknown): boolean {
  return typeOrderRank(a) === typeOrderRank(b);
}

function lessThan(a: unknown, b: unknown): boolean {
  return sameType(a, b) && compareValues(a, b) < 0;
}

function lessOrEqual(a: unknown, b: unknown): boolean {
  return sameType(a, b) && compareValues(a, b) <= 0;
}

function greaterThan(a: unknown, b: unknown): boolean {
  return sameType(a, b) && compareValues(a, b) > 0;
}

function greaterOrEqual(a: unknown, b: unknown): boolean {
  return sameType(a, b) && compareValues(a, b) >= 0;
}

// ─────────────────────────────────────────────────────────────────────────
// Where / order / limit application.
// ─────────────────────────────────────────────────────────────────────────

/** `==` and `!=` compare with `valueCompare`, as upstream `FieldFilter`
 *  does, so -0 equals 0 there (FL-31; production capture
 *  `firestore-query-negative-zero`). `in` and the array operators keep
 *  value equality, which tells -0 from 0, as production's `in [0]` does. */
function comparesEqual(a: unknown, b: unknown): boolean {
  return sameType(a, b) && compareValues(a, b) === 0;
}

function matchesWhere(
  value: unknown,
  op: QueryWhereFilterOp,
  target: unknown,
): boolean {
  // FS-B7 — a missing field (value === undefined) never matches any
  // filter except via the existence rules below; mirrors upstream
  // `FieldFilter.matches`, where `doc.data.field(...) === null` (absent)
  // short-circuits every operator to false.
  const present = value !== undefined;
  switch (op) {
    case '==': return present && comparesEqual(value, target);
    case '!=':
      // != requires the field to EXIST and be non-null, then differ.
      // (clones/.../core/filter.ts FieldFilter.matches NOT_EQUAL branch.)
      return present && value !== null && !comparesEqual(value, target);
    case '<': return present && lessThan(value, target);
    case '<=': return present && lessOrEqual(value, target);
    case '>': return present && greaterThan(value, target);
    case '>=': return present && greaterOrEqual(value, target);
    case 'in':
      return present && value !== null && Array.isArray(target) && target.some((t) => t !== null && firestoreValuesEqual(value, t));
    case 'not-in':
      // not-in requires existence + non-null; a null in the operand list
      // makes the filter match nothing (clones/.../core/filter.ts
      // NotInFilter.matches). Field must also not equal any operand.
      if (!Array.isArray(target)) return false;
      if (target.some((t) => t === null)) return false;
      return present && value !== null && !target.some((t) => firestoreValuesEqual(value, t));
    case 'array-contains':
      return Array.isArray(value) && value.some((v) => firestoreValuesEqual(v, target));
    case 'array-contains-any':
      return Array.isArray(value)
        && Array.isArray(target)
        && target.some((t) => value.some((v) => firestoreValuesEqual(v, t)));
  }
}

/**
 * Resolve a where-clause field against a candidate row. `__name__`
 * (documentId()) is the full document key, as upstream compares it
 * (FL-5); operands become keys via {@link normalizeNameOperand}.
 */
function filterFieldValue(row: QueryRow, field: string): unknown {
  return field === KEY_FIELD ? new DocumentKeyValue(row.path) : queryDataFieldValue(row.data, field);
}

function parentPath(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

/**
 * Turn a `documentId()` / `__name__` operand into the document key the SDK
 * builds from it (`parseDocumentIdValue`). A string with no `/` is an id in
 * the queried collection, which is the row's own parent for a collection
 * query; a string with `/` is a full path, which only a collection-group
 * query accepts. A DocumentReference names its own full path, so a ref
 * into another collection matches nothing.
 */
function normalizeNameOperand(target: unknown, rowPath: string): unknown {
  if (Array.isArray(target)) {
    return target.map((entry) => normalizeNameOperand(entry, rowPath));
  }
  if (typeof target === 'string') {
    const isFullPath = target.includes('/');
    return new DocumentKeyValue(isFullPath ? target : `${parentPath(rowPath)}/${target}`);
  }
  const isObject = target !== null && typeof target === 'object';
  if (isObject && typeof (target as { path?: unknown }).path === 'string') {
    return new DocumentKeyValue((target as { path: string }).path);
  }
  return target;
}

/**
 * Recursive filter evaluator. `where` leaves call into the existing
 * scalar-op matcher; AND / OR composite filters short-circuit
 * across their sub-filter list.
 */
function matchesQueryFilter(row: QueryRow, filter: QueryFilter): boolean {
  if (filter.kind === 'where') {
    const value = filterFieldValue(row, filter.field);
    const target =
      filter.field === KEY_FIELD
        ? normalizeNameOperand(filter.value, row.path)
        : filter.value;
    return matchesWhere(value, filter.op, target);
  }
  if (filter.kind === 'and') {
    return filter.filters.every((sub) => matchesQueryFilter(row, sub));
  }
  if (filter.filters.length === 0) return true;
  return filter.filters.some((sub) => matchesQueryFilter(row, sub));
}

function applyQueryFilters(
  docs: QueryRow[],
  filters: QueryFilter[],
): QueryRow[] {
  return docs.filter((d) => filters.every((f) => matchesQueryFilter(d, f)));
}

function compareToCursor(
  row: { path: string; data: QueryDocumentData },
  cursorValues: readonly unknown[],
  orders: readonly QueryOrderClause[],
): number {
  for (let i = 0; i < cursorValues.length; i++) {
    const cmp = compareValues(orderValue(row, orders[i].field), cursorValues[i]);
    if (cmp !== 0) {
      return orders[i].direction === 'desc' ? -cmp : cmp;
    }
  }
  return 0;
}

/**
 * Slice `rows` to the portion of the ordering between (optionally)
 * `start` and `end` cursors. `rows` must already be sorted per
 * `orders`. Inclusive flags switch ≥ / >  for start and ≤ / < for
 * end.
 */
function applyCursors(
  rows: QueryRow[],
  orders: QueryOrderClause[],
  start: { values: readonly unknown[]; inclusive: boolean } | undefined,
  end: { values: readonly unknown[]; inclusive: boolean } | undefined,
): QueryRow[] {
  return rows.filter((row) => {
    if (start) {
      const cmp = compareToCursor(row, start.values, orders);
      if (start.inclusive ? cmp < 0 : cmp <= 0) return false;
    }
    if (end) {
      const cmp = compareToCursor(row, end.values, orders);
      if (end.inclusive ? cmp > 0 : cmp >= 0) return false;
    }
    return true;
  });
}

// FS-B3: Firestore excludes docs that are missing ANY orderBy field (an
// orderBy on a field implies the field must exist). Sorting them in with
// `compareValues(undefined, …)` would surface docs a production query never
// returns. `__name__` is always present (the doc key), so the implicit FS-B8
// key order never excludes a doc.
function orderPresent(docs: QueryRow[], orders: QueryOrderClause[]): QueryRow[] {
  return docs.filter((d) =>
    orders.every((o) => o.field === KEY_FIELD || queryDataFieldValue(d.data, o.field) !== undefined),
  );
}

/** The orderBy comparator over the (normalized) orders. Shared by the full sort
 *  and the top-k fast path so they are guaranteed identical. */
function orderComparator(
  orders: QueryOrderClause[],
): (a: QueryRow, b: QueryRow) => number {
  return (a, b) => {
    for (const o of orders) {
      const cmp = compareValues(orderValue(a, o.field), orderValue(b, o.field));
      if (cmp !== 0) return o.direction === 'desc' ? -cmp : cmp;
    }
    return 0;
  };
}

function applyOrder(
  docs: QueryRow[],
  orders: QueryOrderClause[],
): QueryRow[] {
  if (orders.length === 0) return docs;
  return orderPresent(docs, orders).sort(orderComparator(orders));
}


/** Upstream `queryNormalizedOrderBy`, shared with the served client
 *  ({@link normalizeQueryOrders}). */
export function normalizedQueryOrders(spec: QueryExecutionSpec): QueryOrderClause[] {
  return normalizeQueryOrders(spec.orders, spec.filters.flatMap(inequalityFields));
}

export function executeQuery(
  rows: QueryRow[],
  spec: QueryExecutionSpec,
): QueryRow[] {
  assertQueryDisjunctionLimits(spec.filters);
  let filtered = applyQueryFilters(rows, [...spec.filters]);
  const normalized = normalizedQueryOrders(spec);
  const limitCount = spec.limitCount;
  const canUseTopK =
    limitCount !== undefined &&
    !spec.limitFromEnd &&
    spec.start === undefined &&
    spec.end === undefined;
  if (canUseTopK) {
    return topK(
      orderPresent(filtered, normalized),
      limitCount,
      orderComparator(normalized),
    );
  }
  filtered = applyOrder(filtered, normalized);

  const hasCursors = Boolean(spec.start || spec.end);
  if (hasCursors) {
    for (const cursor of [spec.start, spec.end]) {
      const hasTooManyCursorValues = Boolean(cursor && !cursor.fromSnapshot && cursor.values.length > spec.orders.length);
      if (hasTooManyCursorValues) {
        throw new FirestoreCompatError({
          code: 'invalid-argument',
          message:
            'Too many arguments provided to a cursor (startAt / startAfter / ' +
            'endAt / endBefore). The number of cursor values must be less than ' +
            'or equal to the number of orderBy() clauses.',
        });
      }
    }
    filtered = applyCursors(filtered, normalized, spec.start, spec.end);
  }

  const finalLimit = spec.limitCount;
  const hasLimit = finalLimit !== undefined;
  if (hasLimit) {
    const usesTailLimit = spec.limitFromEnd;
    if (usesTailLimit) {
      const hasNoExplicitOrder = spec.orders.length === 0;
      if (hasNoExplicitOrder) {
        throw new FirestoreCompatError({
          code: 'unimplemented',
          message: 'limitToLast() queries require at least one orderBy clause.',
        });
      }
      const hasZeroLimit = finalLimit === 0;
      filtered = hasZeroLimit ? [] : filtered.slice(-finalLimit);
    } else {
      filtered = filtered.slice(0, finalLimit);
    }
  }
  return filtered;
}
