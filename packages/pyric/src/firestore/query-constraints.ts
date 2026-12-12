/**
 * `pyric/firestore` — query builder + constraints.
 *
 * `query` and the constraint factories (`where` / `or` / `and` / `orderBy`
 * / `limit` / `limitToLast` and the `startAt` / `startAfter` / `endAt` /
 * `endBefore` cursors). Each constraint applies to the sandbox's chainable
 * query representation.
 */
import type {
  SandboxFirestore,
  Query as ChainQuery,
  Filter as ChainFilter,
  WhereFilterOp,
  OrderDirection,
  AdminDocumentSnapshot as ChainDocSnap,
} from 'pyric/sandbox/admin-firestore';

import {
  targetForConstruction,
  sandboxDb,
  converterOf,
  parentRebuild,
  tagSandboxRef,
  readQueryExecutionState,
} from './state.js';
import { attachConverterMethod, convertedView } from './converter-method.js';
import { FieldPath } from './field-values.js';
import {
  FieldPath as ChainFieldPath,
  type SnapshotFieldPath,
} from './sandbox/admin-compat/field-path.js';
import { FirebaseError } from '../sandbox/internal/firebase-error.js';
import { toFirestoreFirebaseError } from './errors.js';
import {
  validateModularConstraintMetas,
  validateWebFieldPath,
  type ConstraintValidationMeta,
  type CursorMethodName,
  type QueryScopeHint,
} from './query-validation.js';
import { captureQueryOperand } from './sandbox/query-operand-equality.js';
import { fieldPathKey } from './sandbox/update-fields.js';
import type { QueryFilter, QueryScope } from './sandbox/query-execution.js';
import { rawDocumentSnapshotForCursor } from './snapshots.js';
import type {
  CollectionReference,
  Query,
  DocumentSnapshot,
  DocumentData,
} from './types.js';

function segmentsToChainFieldPath(segments: readonly string[]): ChainFieldPath {
  return new ChainFieldPath(...segments);
}

// ─── Query constraints ────────────────────────────────────────────────

export interface QueryConstraint {
  readonly type?: string;
  applySandbox(q: ChainQuery): ChainQuery;
  prepareSandbox?(owner: object): QueryConstraint;
  /**
   * Internal — the filter representation for composite-filter
   * composition. `where()` populates it as a leaf; `or()` / `and()`
   * combine sub-constraints' filters into a composite tree. Non-filter
   * constraints (`orderBy`, `limit`) leave it undefined; passing one
   * to `or()` / `and()` throws.
   */
  _sandboxFilter?: ChainFilter;
  /** Internal — marks snapshot-derived cursors (including worker-reconstructed ones). */
  _fromSnapshot?: boolean;
  /** Internal validation metadata for Web SDK construction checks. */
  _validation?: ConstraintValidationMeta;
}

function collectFilterOpsFromExecution(filters: readonly QueryFilter[], out: string[]): void {
  for (const filter of filters) {
    if (filter.kind === 'where') {
      out.push(filter.op);
    } else {
      collectFilterOpsFromExecution(filter.filters, out);
    }
  }
}

function validateConstraintsForQuery(
  sourceChain: ChainQuery,
  constraints: readonly QueryConstraint[],
  initialCursors: { readonly hasStart: boolean; readonly hasEnd: boolean },
): void {
  const inspectable = sourceChain as unknown as {
    snapshotScope?: () => QueryScope;
    snapshotConstraints?: () => {
      execution: {
        filters: readonly QueryFilter[];
        orders: readonly { field: string }[];
      };
    };
  };
  const rawScope = inspectable.snapshotScope?.();
  const scope: QueryScopeHint = rawScope?.kind === 'collection-group'
    ? { kind: 'collection-group' }
    : { kind: 'collection', path: rawScope?.path };
  const exec = inspectable.snapshotConstraints?.().execution;
  const seenOps: string[] = [];
  if (exec !== undefined) {
    collectFilterOpsFromExecution(exec.filters, seenOps);
  }
  const explicitOrderFields = exec !== undefined ? exec.orders.map((order) => order.field) : [];
  validateModularConstraintMetas(
    scope,
    seenOps,
    explicitOrderFields,
    constraints.map((constraint) => constraint._validation),
    initialCursors,
  );
}

const TOP_LEVEL_COMPOSITE_MIXING_MESSAGE =
  'InvalidQuery. When using composite filters, you cannot use more than one filter at the top level. ' +
  'Consider nesting the multiple filters within an `and(...)` statement. For example: ' +
  'change `query(query, where(...), or(...))` to `query(query, and(where(...), or(...)))`.';

function assertTopLevelCompositeFilterMixing(
  constraints: readonly QueryConstraint[],
): void {
  let compositeFilterCount = 0;
  let fieldFilterCount = 0;
  for (const constraint of constraints) {
    if (constraint.type === 'or' || constraint.type === 'and') {
      compositeFilterCount += 1;
    } else if (constraint.type === 'where') {
      fieldFilterCount += 1;
    }
  }
  if (compositeFilterCount > 1 || (compositeFilterCount > 0 && fieldFilterCount > 0)) {
    throw new FirebaseError('invalid-argument', TOP_LEVEL_COMPOSITE_MIXING_MESSAGE);
  }
}

function assertPositiveLimitArgument(
  methodName: 'limit' | 'limitToLast',
  n: number,
): void {
  if (n <= 0) {
    throw new FirebaseError(
      'invalid-argument',
      `Function ${methodName}() requires a positive number, but it was: ${n}.`,
    );
  }
}

export function query<T = DocumentData>(
  source: CollectionReference<T> | Query<T>,
  ...constraints: QueryConstraint[]
): Query<T> {
  const target = targetForConstruction(source);
  const conv = converterOf(source);
  assertTopLevelCompositeFilterMixing(constraints);
  // For sandbox-live, the rebuild closure applies the same constraint chain
  // against a fresh identity-bound handle at operation time.
  const sourceRebuild = parentRebuild(source);
  const initialExecution = readQueryExecutionState(source as object);
  const baseDb = sandboxDb(target);
  const baseChain = sourceRebuild(baseDb) as ChainQuery;
  validateConstraintsForQuery(baseChain, constraints, {
    hasStart: initialExecution?.start !== undefined,
    hasEnd: initialExecution?.end !== undefined,
  });
  let prepared: QueryConstraint[];
  let q: ChainQuery;
  try {
    prepared = constraints.map((constraint) => constraint.prepareSandbox?.(target) ?? constraint);
  } catch (error) {
    throw toFirestoreFirebaseError(error);
  }
  const buildAt = (db: SandboxFirestore): ChainQuery => {
    let q = sourceRebuild(db) as ChainQuery;
    for (const c of prepared) q = c.applySandbox(q);
    return q;
  };
  try {
    q = buildAt(baseDb);
  } catch (error) {
    throw toFirestoreFirebaseError(error);
  }
  const tagged = attachConverterMethod(
    tagSandboxRef(
      q as unknown as Query<T>,
      target,
      (fresh) => buildAt(fresh) as unknown as object,
    ),
    'query',
    null,
    target,
  );
  if (conv) {
    return convertedView(tagged, conv) as Query<T>;
  }
  return tagged as Query<T>;
}

export function where(
  field: string | FieldPath,
  op: WhereFilterOp,
  value: unknown,
): QueryConstraint {
  const segments = validateWebFieldPath('where', field);
  return whereConstraint(segments, segmentsToChainFieldPath(segments), op, value, false);
}

function whereConstraint(
  segments: readonly string[],
  fieldPath: SnapshotFieldPath,
  op: WhereFilterOp,
  value: unknown,
  prepared: boolean,
): QueryConstraint {
  const sandboxFilter: ChainFilter = { kind: 'where', field: fieldPath, op, value };
  return {
    type: 'where',
    applySandbox: (q) => q.where(fieldPath, op, value),
    prepareSandbox: prepared ? undefined : (owner) => {
      const captured = captureQueryOperand(
        value,
        owner,
        op === 'in' || op === 'not-in',
        'where',
      );
      return whereConstraint(segments, fieldPath, op, captured.executionValue, true);
    },
    _sandboxFilter: sandboxFilter,
    _validation: { kind: 'where', segments, op, rawValue: value },
  };
}

/**
 * OR composite — at least one of the inner constraints must match.
 * Each argument must itself be a filter constraint (`where()`, or
 * nested `or()` / `and()`); passing `orderBy()` or `limit()` here is
 * a type error at runtime.
 *
 * Mirrors `firebase/firestore`'s `or(...filters)` shape.
 */
export function or(...filters: QueryConstraint[]): QueryConstraint {
  return composite('or', filters);
}

/**
 * AND composite. Same shape as `or()` but every inner constraint
 * must match. Useful inside an `or()` to combine constraints that
 * would otherwise be at the top level.
 */
export function and(...filters: QueryConstraint[]): QueryConstraint {
  return composite('and', filters);
}

/**
 * Build a composite QueryConstraint. Extracts each sub-constraint's filter
 * representation and rejects non-filter constraints.
 */
function composite(
  kind: 'and' | 'or',
  filters: QueryConstraint[],
  prepared = false,
): QueryConstraint {
  const sandboxSubs: ChainFilter[] = [];
  const validationSubs: ConstraintValidationMeta[] = [];
  for (const c of filters) {
    if (!c || typeof c !== 'object' || c._sandboxFilter === undefined) {
      throw new FirebaseError(
        'invalid-argument',
        `Function ${kind}() requires AppliableConstraints created with a call to 'where(...)', 'or(...)', or 'and(...)'.`,
      );
    }
    const sub = c._sandboxFilter;
    if (sub.kind !== 'where' && sub.filters.length === 0) {
      continue;
    }
    sandboxSubs.push(sub);
    if (c._validation !== undefined) {
      validationSubs.push(c._validation);
    }
  }
  const sandboxFilter: ChainFilter = { kind, filters: sandboxSubs };
  let prepareComposite: QueryConstraint['prepareSandbox'];
  if (!prepared) {
    prepareComposite = (owner) => {
      const nextFilters: QueryConstraint[] = [];
      for (const filter of filters) {
        if (filter.prepareSandbox !== undefined) {
          nextFilters.push(filter.prepareSandbox(owner));
        } else {
          nextFilters.push(filter);
        }
      }
      return composite(kind, nextFilters, true);
    };
  }
  return {
    type: kind,
    applySandbox: (q) => q.applyFilter(sandboxFilter),
    prepareSandbox: prepareComposite,
    _sandboxFilter: sandboxFilter,
    _validation: { kind, filters: validationSubs },
  };
}

export function orderBy(
  field: string | FieldPath,
  direction?: OrderDirection,
): QueryConstraint {
  const segments = validateWebFieldPath('orderBy', field);
  const fieldPath = segmentsToChainFieldPath(segments);
  return {
    type: 'orderBy',
    applySandbox: (q) => q.orderBy(fieldPath, direction),
    _validation: { kind: 'orderBy', fieldKey: fieldPathKey(segments) },
  };
}

export function limit(n: number): QueryConstraint {
  assertPositiveLimitArgument('limit', n);
  return {
    type: 'limit',
    applySandbox: (q) => q.limit(n),
  };
}

// ─── Cursor pagination + limitToLast (Tier 3) ────────────────────────
//
// Modular Web-SDK shape:
//
//   query(coll,
//     orderBy('priority'),
//     startAfter(prevPagePriority),
//     limit(10),
//   );
//
// Each cursor factory accepts a positional values list (one per orderBy
// clause) and passes it into the chainable cursor methods.

/**
 * Limit the query to the LAST `n` documents in the ordered result.
 * Requires at least one `orderBy` on the query (production-aligned —
 * the simulator throws at execute time without one).
 */
export function limitToLast(n: number): QueryConstraint {
  assertPositiveLimitArgument('limitToLast', n);
  return {
    type: 'limitToLast',
    applySandbox: (q) => q.limitToLast(n),
  };
}

/**
 * Cursor argument — either a positional list of field values or a
 * `DocumentSnapshot` to extract the values from. Mirrors the JS
 * SDK's overloaded `startAt` / `startAfter` / `endAt` / `endBefore`
 * shape.
 */
type CursorArg = DocumentSnapshot | unknown;

/**
 * Heuristic for the snapshot overload: a single argument whose
 * `.data` is a function. The public and chainable snapshot shapes both
 * expose `.data()`. Falls back to the values-spread variant for everything
 * else (including a single non-snapshot scalar arg, which is
 * legitimate when the orderBy is on one field).
 */
function isDocumentSnapshot(args: unknown[]): args is [DocumentSnapshot] {
  if (args.length !== 1) return false;
  const a = args[0];
  return (
    a !== null &&
    typeof a === 'object' &&
    'data' in a &&
    typeof (a as { data: unknown }).data === 'function'
  );
}

/**
 * Start the query at the document whose ordered field values match
 * the cursor. Inclusive — the document at the cursor IS included in
 * the result. Two overloads:
 *
 *   `startAt(snapshot)` — values come from `snapshot.data()` indexed
 *     by the query's orderBy fields.
 *   `startAt(...values)` — explicit positional values (one per
 *     orderBy clause).
 */
export function startAt(snapshot: DocumentSnapshot): QueryConstraint;
export function startAt(...values: unknown[]): QueryConstraint;
export function startAt(...args: CursorArg[]): QueryConstraint {
  if (isDocumentSnapshot(args)) {
    return snapshotCursorConstraint(args[0], true, true);
  }
  return cursorValuesConstraint(args, true, true);
}

/** Same as `startAt`, but EXCLUDES the document at the cursor — the
 *  result starts at the next ordered position. */
export function startAfter(snapshot: DocumentSnapshot): QueryConstraint;
export function startAfter(...values: unknown[]): QueryConstraint;
export function startAfter(...args: CursorArg[]): QueryConstraint {
  if (isDocumentSnapshot(args)) {
    return snapshotCursorConstraint(args[0], false, true);
  }
  return cursorValuesConstraint(args, false, true);
}

/** End the query at the document whose ordered field values match
 *  the cursor. Inclusive — the document at the cursor IS included. */
export function endAt(snapshot: DocumentSnapshot): QueryConstraint;
export function endAt(...values: unknown[]): QueryConstraint;
export function endAt(...args: CursorArg[]): QueryConstraint {
  if (isDocumentSnapshot(args)) {
    return snapshotCursorConstraint(args[0], true, false);
  }
  return cursorValuesConstraint(args, true, false);
}

/** Same as `endAt`, but EXCLUDES the document at the cursor — the
 *  result ends at the prior ordered position. */
export function endBefore(snapshot: DocumentSnapshot): QueryConstraint;
export function endBefore(...values: unknown[]): QueryConstraint;
export function endBefore(...args: CursorArg[]): QueryConstraint {
  if (isDocumentSnapshot(args)) {
    return snapshotCursorConstraint(args[0], false, false);
  }
  return cursorValuesConstraint(args, false, false);
}

function snapshotCursorConstraint(
  snapshot: DocumentSnapshot,
  inclusive: boolean,
  start: boolean,
  prepared = false,
): QueryConstraint {
  const method: CursorMethodName = start
    ? (inclusive ? 'startAt' : 'startAfter')
    : (inclusive ? 'endAt' : 'endBefore');
  return {
    type: method,
    _fromSnapshot: true,
    applySandbox: (q) => start
      ? q.startCursorFromSnapshot(snapshot as unknown as ChainDocSnap, inclusive)
      : q.endCursorFromSnapshot(snapshot as unknown as ChainDocSnap, inclusive),
    prepareSandbox: prepared ? undefined : () => {
      const raw = rawDocumentSnapshotForCursor(snapshot as object);
      const rawData = raw.data();
      const capturedSnapshot = Object.freeze({
        id: raw.id,
        ref: raw.ref,
        exists: rawData !== undefined,
        // The raw snapshot is already a point-in-time Firestore value. Keep
        // that exact value behind a side-effect-free closure so rebuilding a
        // sandbox-live query never calls the public snapshot or converter.
        data: () => rawData,
      }) as unknown as DocumentSnapshot;
      return snapshotCursorConstraint(capturedSnapshot, inclusive, start, true);
    },
    _validation: {
      kind: 'cursor',
      method,
      values: [],
      isFromSnapshot: () => true,
    },
  };
}

function cursorValuesConstraint(
  values: readonly unknown[],
  inclusive: boolean,
  start: boolean,
  prepared = false,
  fromSnapshot = false,
): QueryConstraint {
  const method: CursorMethodName = start
    ? (inclusive ? 'startAt' : 'startAfter')
    : (inclusive ? 'endAt' : 'endBefore');
  let prepareSandbox: QueryConstraint['prepareSandbox'];
  const constraint: QueryConstraint = {
    type: method,
    _fromSnapshot: fromSnapshot,
    applySandbox: (q) => {
      const isFromSnapshot = Boolean(constraint._fromSnapshot);
      if (start) return q.startCursor([...values], inclusive, isFromSnapshot);
      return q.endCursor([...values], inclusive, isFromSnapshot);
    },
    prepareSandbox: undefined,
    _validation: {
      kind: 'cursor',
      method,
      values,
      isFromSnapshot: () => Boolean(constraint._fromSnapshot),
    },
  };
  if (!prepared) {
    prepareSandbox = (owner) => {
      const isFromSnapshot = Boolean(constraint._fromSnapshot);
      const normalizedValues = !isFromSnapshot && values.length === 0 ? [undefined] : values;
      const captured = normalizedValues.map((value) => captureQueryOperand(value, owner, false, method).executionValue);
      return cursorValuesConstraint(captured, inclusive, start, true, isFromSnapshot);
    };
    constraint.prepareSandbox = prepareSandbox;
  }
  return constraint;
}

export type QueryConstraintType = 'where' | 'orderBy' | 'limit' | 'limitToLast' | 'startAt' | 'startAfter' | 'endAt' | 'endBefore' | 'or' | 'and';
export type QueryNonFilterConstraint = any;
export type QueryFilterConstraint = any;

const NON_COMPOSITE_CONSTRAINT_TYPES = new Set<unknown>([
  'where',
  'orderBy',
  'limit',
  'limitToLast',
  'startAt',
  'startAfter',
  'endAt',
  'endBefore',
]);

export class QueryConstraint {
  static [Symbol.hasInstance](instance: unknown): boolean {
    if (instance === null || typeof instance !== 'object') return false;
    if (!('type' in instance)) return false;
    const kind = (instance as { type?: unknown }).type;
    if (!NON_COMPOSITE_CONSTRAINT_TYPES.has(kind)) return false;
    return 'applySandbox' in instance || '_descriptor' in instance;
  }
}

export class QueryFieldFilterConstraint extends QueryConstraint {
  static [Symbol.hasInstance](instance: unknown): boolean {
    return Boolean(instance && typeof instance === 'object' && (('type' in instance && (instance as any).type === 'where') || ('_sandboxFilter' in instance && (instance as any)._sandboxFilter?.kind === 'where')));
  }
}

export class QueryCompositeFilterConstraint {
  static [Symbol.hasInstance](instance: unknown): boolean {
    if (instance === null || typeof instance !== 'object') return false;
    if ('type' in instance) {
      const kind = (instance as { type?: unknown }).type;
      if (kind === 'and' || kind === 'or') return true;
    }
    if ('_sandboxFilter' in instance) {
      const filter = (instance as { _sandboxFilter?: { kind?: unknown } })._sandboxFilter;
      if (filter !== undefined && (filter.kind === 'and' || filter.kind === 'or')) {
        return true;
      }
    }
    return false;
  }
}

export class QueryOrderByConstraint extends QueryConstraint {
  static [Symbol.hasInstance](instance: unknown): boolean {
    return Boolean(instance && typeof instance === 'object' && ('type' in instance && (instance as any).type === 'orderBy'));
  }
}

export class QueryLimitConstraint extends QueryConstraint {
  static [Symbol.hasInstance](instance: unknown): boolean {
    return Boolean(instance && typeof instance === 'object' && ('type' in instance && ((instance as any).type === 'limit' || (instance as any).type === 'limitToLast')));
  }
}

export class QueryStartAtConstraint extends QueryConstraint {
  static [Symbol.hasInstance](instance: unknown): boolean {
    return Boolean(instance && typeof instance === 'object' && ('type' in instance && ((instance as any).type === 'startAt' || (instance as any).type === 'startAfter')));
  }
}

export class QueryEndAtConstraint extends QueryConstraint {
  static [Symbol.hasInstance](instance: unknown): boolean {
    return Boolean(instance && typeof instance === 'object' && ('type' in instance && ((instance as any).type === 'endAt' || (instance as any).type === 'endBefore')));
  }
}

