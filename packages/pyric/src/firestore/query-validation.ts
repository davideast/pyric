/**
 * Shared Web SDK query construction validation for both in-page
 * (`pyric/firestore`) and served (`@pyric/cli` worker/hosted client) planes.
 *
 * Mirrors upstream `@firebase/firestore` synchronous checks, error codes, and
 * messages without pulling in the sandbox execution engine.
 */
import { FirebaseError } from '../sandbox/internal/firebase-error.js';
import { FieldValue } from './field-value-sentinels.js';
import { registeredReferenceQueryValuePath } from './sandbox/query-value-registry.js';
import {
  canonicalFieldPath,
  parseWebFieldPathArgument,
} from './sandbox/update-fields.js';

export interface QueryScopeHint {
  readonly kind: 'collection' | 'collection-group';
  readonly path?: string;
}

export type CursorMethodName = 'startAt' | 'startAfter' | 'endAt' | 'endBefore';

const KEY_FIELD = '__name__';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isEncodedNumberMarker(value: unknown): value is { __type: 'number'; value: string } {
  return (
    isPlainRecord(value)
    && Object.keys(value).length === 2
    && Object.hasOwn(value, '__type')
    && value.__type === 'number'
    && typeof value.value === 'string'
  );
}

function isEncodedNaN(value: unknown, encodedValue: boolean): boolean {
  if (typeof value === 'number' && Number.isNaN(value)) return true;
  if (encodedValue && isEncodedNumberMarker(value) && value.value === 'NaN') return true;
  return false;
}

function isDocumentReferenceOperand(value: unknown, encodedValue: boolean): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (registeredReferenceQueryValuePath(value) !== undefined) return true;
  if (
    encodedValue
    && isPlainRecord(value)
    && Object.hasOwn(value, '__type')
    && value.__type === 'reference'
    && typeof value.path === 'string'
  ) {
    return true;
  }
  return false;
}

function describeQueryValue(input: unknown, encodedValue: boolean): string {
  if (input === undefined) return 'undefined';
  if (input === null) return 'null';
  if (encodedValue && isEncodedNumberMarker(input)) return input.value;
  if (typeof input === 'string') {
    const truncated = input.length > 20 ? `${input.substring(0, 20)}...` : input;
    return JSON.stringify(truncated);
  }
  if (typeof input === 'number' || typeof input === 'boolean') return `${input}`;
  if (typeof input === 'object') {
    if (Array.isArray(input)) return 'an array';
    const ctorName = (input as { constructor?: { name?: unknown } }).constructor?.name;
    if (typeof ctorName === 'string' && ctorName.length > 0 && ctorName !== 'Object') {
      return `a custom ${ctorName} object`;
    }
    return 'an object';
  }
  return `a ${typeof input}`;
}

/** Validate a Web SDK field path argument synchronously at `where`, `orderBy`, or `DocumentSnapshot.get`. */
export function validateWebFieldPath(
  methodName: 'where' | 'orderBy' | 'DocumentSnapshot.get',
  field: unknown,
): string[] {
  return parseWebFieldPathArgument(methodName, field);
}

function walkForFieldValueSentinel(
  methodName: string,
  value: unknown,
  path: readonly string[] | undefined,
  seen: WeakSet<object>,
): FirebaseError | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  if (value instanceof FieldValue) {
    const label = value._methodName || 'FieldValue';
    const fieldSuffix = path !== undefined && path.length > 0
      ? ` (found in field ${canonicalFieldPath(path)})`
      : '';
    return new FirebaseError(
      'invalid-argument',
      `Function ${methodName}() called with invalid data. ${label}() can only be used with update() and set()${fieldSuffix}`,
    );
  }
  if (seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = walkForFieldValueSentinel(methodName, entry, undefined, seen);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (isPlainRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      const nextPath = path === undefined ? undefined : [...path, key];
      const found = walkForFieldValueSentinel(methodName, entry, nextPath, seen);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/** Return the upstream `FirebaseError` if `value` contains any `FieldValue` sentinel, else `undefined`. */
export function findFieldValueSentinelError(
  methodName: string,
  value: unknown,
): FirebaseError | undefined {
  return walkForFieldValueSentinel(methodName, value, [], new WeakSet());
}

function validateDisjunctiveFilterElements(value: unknown, op: string): void {
  if (!Array.isArray(value) || value.length === 0) {
    throw new FirebaseError(
      'invalid-argument',
      `Invalid Query. A non-empty array is required for '${op}' filters.`,
    );
  }
}

function validateQueryOperator(value: unknown, op: string, encodedValue: boolean): void {
  if (isEncodedNaN(value, encodedValue) && op !== '==' && op !== '!=' && op !== 'array-contains') {
    throw new Error("Invalid query. You can only perform '==' and '!=' comparisons on NaN.");
  }
  if (value === null && op !== '==' && op !== '!=' && op !== 'array-contains') {
    throw new Error("Invalid query. You can only perform '==' and '!=' comparisons on Null.");
  }
}

function parseResourcePathSegments(raw: string): string[] {
  if (raw.includes('//')) {
    throw new FirebaseError(
      'invalid-argument',
      `Invalid segment (${raw}). Paths must not contain // in them.`,
    );
  }
  return raw.split('/').filter((segment) => segment.length > 0);
}

function validateDocumentIdFilterValue(
  scope: QueryScopeHint,
  value: unknown,
  encodedValue: boolean,
): void {
  if (typeof value === 'string') {
    if (value === '') {
      throw new FirebaseError(
        'invalid-argument',
        'Invalid query. When querying with documentId(), you must provide a valid document ID, but it was an empty string.',
      );
    }
    if (scope.kind === 'collection' && value.includes('/')) {
      throw new FirebaseError(
        'invalid-argument',
        `Invalid query. When querying a collection by documentId(), you must provide a plain document ID, but '${value}' contains a '/' character.`,
      );
    }
    const baseSegments = scope.kind === 'collection' && scope.path
      ? scope.path.split('/').filter((segment) => segment.length > 0)
      : [];
    const relSegments = parseResourcePathSegments(value);
    const fullSegments = [...baseSegments, ...relSegments];
    if (fullSegments.length === 0 || fullSegments.length % 2 !== 0) {
      throw new FirebaseError(
        'invalid-argument',
        `Invalid query. When querying a collection group by documentId(), the value provided must result in a valid document path, but '${fullSegments.join('/')}' is not because it has an odd number of segments (${fullSegments.length}).`,
      );
    }
    return;
  }
  if (isDocumentReferenceOperand(value, encodedValue)) {
    return;
  }
  throw new FirebaseError(
    'invalid-argument',
    `Invalid query. When querying with documentId(), you must provide a valid string or a DocumentReference, but it was: ${describeQueryValue(value, encodedValue)}.`,
  );
}

/** Validate a leaf `where(field, op, value)` filter's operator, array shape, and `documentId()` operand at `query()`. */
export function validateWhereFilterOperand(
  scope: QueryScopeHint,
  segments: readonly string[],
  op: string,
  value: unknown,
  options?: { readonly encodedValue?: boolean },
): void {
  const encodedValue = options?.encodedValue === true;
  validateQueryOperator(value, op, encodedValue);
  const isKeyField = segments.length === 1 && segments[0] === KEY_FIELD;
  if (isKeyField) {
    if (op === 'array-contains' || op === 'array-contains-any') {
      throw new FirebaseError(
        'invalid-argument',
        `Invalid Query. You can't perform '${op}' queries on documentId().`,
      );
    }
    if (op === 'in' || op === 'not-in') {
      validateDisjunctiveFilterElements(value, op);
      for (const entry of value as readonly unknown[]) {
        validateDocumentIdFilterValue(scope, entry, encodedValue);
      }
      return;
    }
    validateDocumentIdFilterValue(scope, value, encodedValue);
    return;
  }
  if (op === 'in' || op === 'not-in' || op === 'array-contains-any') {
    validateDisjunctiveFilterElements(value, op);
  }
}

function conflictingFilterOpsFor(op: string): readonly string[] {
  switch (op) {
    case '!=':
      return ['!=', 'not-in'];
    case 'array-contains-any':
    case 'in':
      return ['not-in'];
    case 'not-in':
      return ['array-contains-any', 'in', 'not-in', '!='];
    default:
      return [];
  }
}

/** Check each new leaf filter operator sequentially against existing query filter operators (upstream `validateNewFilter`). */
export function validateConflictingFilterOps(
  existingOps: readonly string[],
  newOps: readonly string[],
): void {
  const seen = [...existingOps];
  for (const op of newOps) {
    const conflicts = conflictingFilterOpsFor(op);
    const hit = seen.find((prev) => conflicts.includes(prev));
    if (hit !== undefined) {
      if (hit === op) {
        throw new FirebaseError(
          'invalid-argument',
          `Invalid query. You cannot use more than one '${op}' filter.`,
        );
      }
      throw new FirebaseError(
        'invalid-argument',
        `Invalid query. You cannot use '${op}' filters with '${hit}' filters.`,
      );
    }
    seen.push(op);
  }
}

/** Enforce that `orderBy()` is never called after a start or end cursor. */
export function assertOrderByAllowedAfterCursors(
  hasStartCursor: boolean,
  hasEndCursor: boolean,
): void {
  if (hasStartCursor) {
    throw new FirebaseError(
      'invalid-argument',
      'Invalid query. You must not call startAt() or startAfter() before calling orderBy().',
    );
  }
  if (hasEndCursor) {
    throw new FirebaseError(
      'invalid-argument',
      'Invalid query. You must not call endAt() or endBefore() before calling orderBy().',
    );
  }
}

/** Validate explicit positional cursor arguments (`startAt`/`startAfter`/`endAt`/`endBefore`) at `query()`. */
export function validateExplicitCursorValues(
  methodName: CursorMethodName,
  scope: QueryScopeHint,
  explicitOrderFields: readonly string[],
  values: readonly unknown[],
  options?: { readonly encodedValue?: boolean },
): void {
  const encodedValue = options?.encodedValue === true;
  const effectiveCount = Math.max(values.length, 1);
  if (effectiveCount > explicitOrderFields.length) {
    throw new FirebaseError(
      'invalid-argument',
      `Too many arguments provided to ${methodName}(). The number of arguments must be less than or equal to the number of orderBy() clauses`,
    );
  }
  if (values.length === 0) {
    if (explicitOrderFields[0] === KEY_FIELD) {
      throw new FirebaseError(
        'invalid-argument',
        `Invalid query. Expected a string for document ID in ${methodName}(), but got a undefined`,
      );
    }
    throw new FirebaseError(
      'invalid-argument',
      `Function ${methodName}() called with invalid data. Unsupported field value: undefined`,
    );
  }
  for (let i = 0; i < values.length; i += 1) {
    if (explicitOrderFields[i] !== KEY_FIELD) continue;
    const raw = values[i];
    if (typeof raw !== 'string') {
      const valueType = encodedValue && isEncodedNumberMarker(raw) ? 'number' : typeof raw;
      throw new FirebaseError(
        'invalid-argument',
        `Invalid query. Expected a string for document ID in ${methodName}(), but got a ${valueType}`,
      );
    }
    if (scope.kind === 'collection' && raw.includes('/')) {
      throw new FirebaseError(
        'invalid-argument',
        `Invalid query. When querying a collection and ordering by documentId(), the value passed to ${methodName}() must be a plain document ID, but '${raw}' contains a slash.`,
      );
    }
    const baseSegments = scope.kind === 'collection' && scope.path
      ? scope.path.split('/').filter((segment) => segment.length > 0)
      : [];
    const relSegments = parseResourcePathSegments(raw);
    const fullSegments = [...baseSegments, ...relSegments];
    if (fullSegments.length === 0 || fullSegments.length % 2 !== 0) {
      throw new FirebaseError(
        'invalid-argument',
        `Invalid query. When querying a collection group and ordering by documentId(), the value passed to ${methodName}() must result in a valid document path, but '${fullSegments.join('/')}' is not because it contains an odd number of segments.`,
      );
    }
  }
}

export type ConstraintValidationMeta =
  | {
    readonly kind: 'where';
    readonly segments: readonly string[];
    readonly op: string;
    readonly rawValue: unknown;
  }
  | {
    readonly kind: 'and' | 'or';
    readonly filters: readonly ConstraintValidationMeta[];
  }
  | {
    readonly kind: 'orderBy';
    readonly fieldKey: string;
  }
  | {
    readonly kind: 'cursor';
    readonly method: CursorMethodName;
    readonly values: readonly unknown[];
    readonly isFromSnapshot: () => boolean;
  };

function validateFilterMeta(
  meta: ConstraintValidationMeta,
  scope: QueryScopeHint,
  seenOps: string[],
): void {
  if (meta.kind === 'where') {
    validateWhereFilterOperand(scope, meta.segments, meta.op, meta.rawValue);
    validateConflictingFilterOps(seenOps, [meta.op]);
    seenOps.push(meta.op);
    return;
  }
  if (meta.kind === 'and' || meta.kind === 'or') {
    for (const child of meta.filters) {
      validateFilterMeta(child, scope, seenOps);
    }
  }
}

/** Validate modular in-page query constraints against the source query's scope, existing ops, orders, and cursors. */
export function validateModularConstraintMetas(
  scope: QueryScopeHint,
  existingOps: readonly string[],
  existingOrderFields: readonly string[],
  metas: readonly (ConstraintValidationMeta | undefined)[],
  initialCursors?: { readonly hasStart: boolean; readonly hasEnd: boolean },
): void {
  const seenOps = [...existingOps];
  const explicitOrderFields = [...existingOrderFields];
  let hasStartCursor = initialCursors?.hasStart === true;
  let hasEndCursor = initialCursors?.hasEnd === true;
  for (const meta of metas) {
    if (meta === undefined) continue;
    if (meta.kind === 'where' || meta.kind === 'and' || meta.kind === 'or') {
      validateFilterMeta(meta, scope, seenOps);
    } else if (meta.kind === 'orderBy') {
      assertOrderByAllowedAfterCursors(hasStartCursor, hasEndCursor);
      explicitOrderFields.push(meta.fieldKey);
    } else if (meta.kind === 'cursor') {
      if (!meta.isFromSnapshot()) {
        validateExplicitCursorValues(meta.method, scope, explicitOrderFields, meta.values);
      }
      if (meta.method === 'startAt' || meta.method === 'startAfter') {
        hasStartCursor = true;
      } else {
        hasEndCursor = true;
      }
    }
  }
}
