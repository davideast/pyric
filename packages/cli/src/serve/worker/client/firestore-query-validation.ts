/**
 * Synchronous query-constraint validation for the worker/hosted Firestore
 * client (`query()`), mirroring `pyric/firestore`'s `QueryImpl` and
 * `captureQueryOperand` construction-time invariants so invalid queries throw
 * `FirebaseError('invalid-argument')` synchronously before opening an RPC or
 * listener stream.
 */

import { FirebaseError } from 'pyric/app';
import {
  assertOrderByAllowedAfterCursors,
  findFieldValueSentinelError,
  validateConflictingFilterOps,
  validateExplicitCursorValues,
  validateWhereFilterOperand,
  type QueryScopeHint,
} from 'pyric/firestore/internal';
import { fieldPathKeySegments } from 'pyric/firestore/internal/update-fields';
import type {
  FilterConstraintDescriptor,
  QueryConstraintDescriptor,
} from '../protocol.js';

const pendingSentinelErrors = new WeakMap<object, FirebaseError>();

/** Record a FieldValue sentinel error captured at `where()`/`startAt()` to throw at `query()`. */
export function recordPendingSentinelError(
  descriptor: object,
  methodName: string,
  value: unknown,
): void {
  const err = findFieldValueSentinelError(methodName, value);
  if (err !== undefined) {
    pendingSentinelErrors.set(descriptor, err);
  }
}

const VALID_WHERE_OPERATORS = new Set<string>([
  '<',
  '<=',
  '==',
  '!=',
  '>=',
  '>',
  'in',
  'not-in',
  'array-contains',
  'array-contains-any',
]);

function invalidQueryArgument(message: string): FirebaseError {
  return new FirebaseError('invalid-argument', message);
}

/**
 * Validates an already-encoded wire value (`encodeDocValue(...)`) as a query or
 * cursor operand. `encodeDocValue` encodes `bigint` as an int64 marker, escapes
 * marker-shaped user maps as `{ type: 'pyric/map/1.0', fields }`, leaves
 * `undefined`, `function`, `symbol`, `Uint8Array`, and unrecognized class
 * instances untouched, and encodes supported SDK class instances into plain
 * marker objects, so any surviving non-JSON primitive, encoded `bigint`,
 * non-plain object prototype, or disallowed nested array is rejected with
 * `invalid-argument` matching `pyric/firestore`'s `captureQueryOperand`.
 */
const ENCODED_REF_DB_RE = /^databases\/([^/]+)\/documents(?:\/|$)/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function extractEncodedReferenceDatabaseId(encoded: Record<string, unknown>): string | undefined {
  if (encoded.__type !== 'reference' || typeof encoded.path !== 'string') {
    return undefined;
  }
  const match = ENCODED_REF_DB_RE.exec(encoded.path);
  if (match !== null && typeof match[1] === 'string' && match[1].length > 0) {
    return match[1];
  }
  return '(default)';
}

function assertEncodedQueryOperand(
  encoded: unknown,
  allowNestedArrays: boolean,
  parentIsArray = false,
  targetDatabaseId: string | null = '(default)',
): void {
  if (
    encoded === null
    || typeof encoded === 'string'
    || typeof encoded === 'boolean'
    || typeof encoded === 'number'
  ) {
    return;
  }
  if (
    encoded === undefined
    || typeof encoded === 'bigint'
    || typeof encoded === 'function'
    || typeof encoded === 'symbol'
  ) {
    throw invalidQueryArgument(`Unsupported Firestore query value: ${typeof encoded}.`);
  }
  if (typeof encoded !== 'object') {
    throw invalidQueryArgument('Unsupported Firestore query value.');
  }
  if (encoded instanceof Uint8Array) {
    return;
  }
  if (Array.isArray(encoded)) {
    if (parentIsArray && !allowNestedArrays) {
      throw invalidQueryArgument('Nested arrays are not supported.');
    }
    for (const item of encoded) {
      assertEncodedQueryOperand(item, allowNestedArrays, true, targetDatabaseId);
    }
    return;
  }
  const prototype = Object.getPrototypeOf(encoded);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalidQueryArgument('Firestore query maps must be plain objects.');
  }
  const record = encoded as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length === 2
    && Object.hasOwn(record, 'type')
    && record.type === 'pyric/map/1.0'
    && Object.hasOwn(record, 'fields')
    && isPlainRecord(record.fields)
  ) {
    for (const child of Object.values(record.fields)) {
      assertEncodedQueryOperand(child, allowNestedArrays, false, targetDatabaseId);
    }
    return;
  }
  const isEncodedBigInt =
    keys.length === 2
    && Object.hasOwn(record, '__type')
    && record.__type === 'int64'
    && typeof record.value === 'string'
    && /^-?\d+$/.test(record.value);
  if (isEncodedBigInt) {
    throw invalidQueryArgument('Unsupported Firestore query value: bigint.');
  }
  const refDb = extractEncodedReferenceDatabaseId(record);
  if (refDb !== undefined && targetDatabaseId !== null && refDb !== targetDatabaseId) {
    throw invalidQueryArgument('Document reference belongs to a different Firestore database.');
  }
  for (const child of Object.values(record)) {
    assertEncodedQueryOperand(child, allowNestedArrays, false, targetDatabaseId);
  }
}

function filterFieldSegments(
  filter: Extract<FilterConstraintDescriptor, { kind: 'where' }>,
): readonly string[] {
  if (filter.fieldSegments !== undefined) return filter.fieldSegments;
  return fieldPathKeySegments(filter.field);
}

function validateFilterConstraint(
  filter: FilterConstraintDescriptor,
  targetDatabaseId: string,
  scope: QueryScopeHint,
  seenOps: string[],
): void {
  if (filter.kind === 'where') {
    if (!VALID_WHERE_OPERATORS.has(filter.op)) {
      throw invalidQueryArgument('Unsupported Firestore filter operator.');
    }
    const segments = filterFieldSegments(filter);
    validateWhereFilterOperand(scope, segments, filter.op, filter.value, { encodedValue: true });
    const isKeyField = segments.length === 1 && segments[0] === '__name__';
    if (!isKeyField) {
      const sentinelErr = pendingSentinelErrors.get(filter);
      if (sentinelErr !== undefined) throw sentinelErr;
    }
    const allowsNestedArray = filter.op === 'in' || filter.op === 'not-in';
    assertEncodedQueryOperand(filter.value, allowsNestedArray, false, targetDatabaseId);
    validateConflictingFilterOps(seenOps, [filter.op]);
    seenOps.push(filter.op);
    return;
  }
  for (const nested of filter.filters) {
    validateFilterConstraint(nested, targetDatabaseId, scope, seenOps);
  }
}

function validateResolvedQueryConstraint(
  constraint: QueryConstraintDescriptor,
  explicitOrderFields: readonly string[],
  targetDatabaseId = '(default)',
  scope: QueryScopeHint = { kind: 'collection' },
  seenOps: string[] = [],
): void {
  if (constraint.kind === 'where' || constraint.kind === 'and' || constraint.kind === 'or') {
    validateFilterConstraint(constraint, targetDatabaseId, scope, seenOps);
    return;
  }
  if (constraint.kind === 'orderBy') {
    const dir = constraint.direction ?? 'asc';
    if (dir !== 'asc' && dir !== 'desc') {
      throw invalidQueryArgument("orderBy() direction must be 'asc' or 'desc'.");
    }
    return;
  }
  if (constraint.kind === 'limit' || constraint.kind === 'limitToLast') {
    if (!Number.isFinite(constraint.n)) {
      throw invalidQueryArgument('Query limit must be a finite number.');
    }
    return;
  }
  // Cursor constraint (`startAt`, `startAfter`, `endAt`, `endBefore`).
  if (constraint.fromSnapshot !== true) {
    validateExplicitCursorValues(
      constraint.kind,
      scope,
      explicitOrderFields,
      constraint.values,
      { encodedValue: true },
    );
    const sentinelErr = pendingSentinelErrors.get(constraint);
    if (sentinelErr !== undefined) throw sentinelErr;
  }
  constraint.values.forEach((encodedValue) => {
    if (constraint.fromSnapshot === true && encodedValue === undefined) {
      // Deferred to execution (`getDocs` / `onSnapshot` / `count` / `aggregate`)
      // via `assertExecutableQueryDescriptor` so `query()` construction with a
      // missing prototype-named field preserves existing handle construction
      // while refusing to silently coerce `undefined` to `null` over JSON wire.
      return;
    }
    // Snapshot cursors (`fromSnapshot: true`) carry field values read from an
    // existing document; matching `pyric/firestore` and upstream
    // `newQueryBoundFromDocument`, stored references from another database are
    // valid cursor bounds rather than rejected as caller-supplied operands.
    const cursorTargetDatabaseId = constraint.fromSnapshot === true ? null : targetDatabaseId;
    assertEncodedQueryOperand(encodedValue, false, false, cursorTargetDatabaseId);
  });
}

export function createQueryConstraintValidator(
  targetDatabaseId = '(default)',
  scope: QueryScopeHint = { kind: 'collection' },
): (constraint: QueryConstraintDescriptor, orderFieldKey?: string) => void {
  const ordersSeenSoFar: string[] = [];
  const seenOps: string[] = [];
  let hasStartCursor = false;
  let hasEndCursor = false;
  return (constraint: QueryConstraintDescriptor, orderFieldKey?: string): void => {
    if (constraint.kind === 'orderBy') {
      assertOrderByAllowedAfterCursors(hasStartCursor, hasEndCursor);
      ordersSeenSoFar.push(orderFieldKey ?? constraint.field);
    }
    validateResolvedQueryConstraint(constraint, ordersSeenSoFar, targetDatabaseId, scope, seenOps);
    if (constraint.kind === 'startAt' || constraint.kind === 'startAfter') {
      hasStartCursor = true;
    } else if (constraint.kind === 'endAt' || constraint.kind === 'endBefore') {
      hasEndCursor = true;
    }
  };
}

export function assertHasExplicitOrderByForLimitToLast(
  constraints: readonly QueryConstraintDescriptor[],
): void {
  let hasExplicitOrderBy = false;
  let limitType: 'none' | 'first' | 'last' = 'none';
  for (const constraint of constraints) {
    if (constraint.kind === 'orderBy') {
      hasExplicitOrderBy = true;
    } else if (constraint.kind === 'limit') {
      limitType = 'first';
    } else if (constraint.kind === 'limitToLast') {
      limitType = 'last';
    }
  }
  if (limitType === 'last' && !hasExplicitOrderBy) {
    throw new FirebaseError(
      'unimplemented',
      'limitToLast() queries require specifying at least one orderBy() clause',
    );
  }
}

export function assertExecutableQueryDescriptor(
  constraints: readonly QueryConstraintDescriptor[],
): void {
  for (const constraint of constraints) {
    if (
      constraint.kind === 'startAt'
      || constraint.kind === 'startAfter'
      || constraint.kind === 'endAt'
      || constraint.kind === 'endBefore'
    ) {
      for (const value of constraint.values) {
        if (value === undefined) {
          throw invalidQueryArgument(
            'Invalid query. Snapshot cursor document is missing an ordered field.',
          );
        }
      }
    }
  }
}
