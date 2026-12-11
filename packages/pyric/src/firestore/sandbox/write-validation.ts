/**
 * Shared Web-SDK Firestore write-data validation for both the in-page module
 * and the served worker client (#1366: FW-1, FW-2, FP-14).
 *
 * Imports only leaf runtime helpers (no sandbox engine) so browser bundles can
 * share the exact same synchronous checks before posting frames over a wire.
 */
import { INT64_MAX, INT64_MIN, RulesValue } from '@pyric/rules/internal/wrappers';
import { FirebaseError } from '../../sandbox/internal/firebase-error.js';
import { Bytes } from '../bytes.js';
import { GeoPoint } from '../geo-point.js';
import { isPlainObject } from '../plain-object.js';
import { assertValidTimestampComponents, Timestamp } from '../timestamp.js';
import { VectorValue } from '../vector-value.js';
import { registeredReferenceQueryValue } from './query-value-registry.js';
import {
  copyUnescapedUserMapTag,
  isRegisteredFieldValueSentinel,
  isUnescapedUserMap,
  markFieldValueSentinel,
} from './unescaped-map.js';

const SIMPLE_FIELD_NAME = /^[_a-zA-Z][_a-zA-Z0-9]*$/;
const RESERVED_FIELD_NAME = /^__.*__$/;

export interface WriteValidationOptions {
  readonly allowInt64?: boolean;
  readonly allowReservedKeys?: boolean;
  readonly isMerge?: boolean;
  readonly ignoreUndefinedProperties?: boolean;
  /** True when `toFirestore()` produced the payload, for SDK error phrasing. */
  readonly hasConverter?: boolean;
  /**
   * When true, only the canonical SDK/`RulesValue` wrappers and registered
   * references accepted by `encodeDocValue` pass (no duck-typed cross-copy
   * classes with methods that `structuredClone` cannot post).
   */
  readonly strictWrappers?: boolean;
  /**
   * When present on a mergeFields set, invoked after walking values with the
   * drop-emptied stripped view for mask/`contains` checks; the returned data
   * then preserves emptied intermediate maps as `{}` under surviving masks,
   * matching upstream `parseObject` output for `PatchMutation`.
   */
  readonly mergeFieldValidation?: (droppedData: Record<string, unknown>) => void;
}

type WriteValidationMode = 'set' | 'merge-set' | 'update' | 'argument';

/**
 * Firestore's canonical field-path string, as the SDKs print a field path in
 * messages: a segment that is not a simple identifier is backtick-quoted with
 * `\` and backtick escaped.
 */
export function canonicalFieldPath(segments: readonly string[]): string {
  return segments
    .map((segment) => {
      const escaped = segment.replace(/\\/g, '\\\\').replace(/`/g, '\\`');
      return SIMPLE_FIELD_NAME.test(escaped) ? escaped : `\`${escaped}\``;
    })
    .join('.');
}

function invalidData(
  methodName: string,
  reason: string,
  targetDoc?: string,
  path?: readonly string[],
  hasConverter = false,
): FirebaseError {
  const via = hasConverter ? ' (via `toFirestore()`)' : '';
  const hasPath = path !== undefined && path.length > 0;
  const hasDoc = targetDoc !== undefined;
  let found = '';
  if (hasPath || hasDoc) {
    found = ' (found';
    if (hasPath) found += ` in field ${canonicalFieldPath(path)}`;
    if (hasDoc) found += ` in document ${targetDoc}`;
    found += ')';
  }
  return new FirebaseError(
    'invalid-argument',
    `Function ${methodName}() called with invalid data${via}. ${reason}${found}`,
  );
}

/** Human-readable type/value label matching `firebase/firestore` `valueDescription` + `validatePlainObject`. */
export function describeWriteValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') {
    const truncated = value.length > 20 ? `${value.substring(0, 20)}...` : value;
    return JSON.stringify(truncated);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'bigint') return 'bigint';
  if (typeof value === 'symbol') return 'symbol';
  if (typeof value === 'function') return 'a function';
  if (typeof value === 'object') {
    if (Array.isArray(value)) return 'an array';
    if (registeredReferenceQueryValue(value) !== undefined) {
      return 'a custom DocumentReference object';
    }
    const ctor = (value as { constructor?: unknown }).constructor;
    if (typeof ctor === 'function' && typeof ctor.name === 'string' && ctor.name.length > 0) {
      return `a custom ${ctor.name} object`;
    }
    return 'a custom object';
  }
  return String(value);
}

function checkBigIntWriteValue(
  methodName: string,
  targetDoc: string,
  value: bigint,
  path: readonly string[] | undefined,
  flags: WalkFlags,
): void {
  if (!flags.allowInt64) {
    throw invalidData(methodName, 'Unsupported field value: bigint', targetDoc, path, flags.hasConverter);
  }
  if (value < INT64_MIN || value > INT64_MAX) {
    throw new FirebaseError(
      'invalid-argument',
      'BigInt value is out of signed 64-bit integer range.',
    );
  }
}

function sentinelKindOf(sentinel: Record<string, unknown>): string {
  if (typeof sentinel.__type === 'string') return sentinel.__type;
  if (typeof sentinel.__sentinel === 'string') return sentinel.__sentinel;
  return '';
}

function sentinelNumericOperandOf(sentinel: Record<string, unknown>): unknown {
  return 'value' in sentinel ? sentinel.value : sentinel.n;
}

function isDuckDocumentReference(rec: Record<string, unknown>): boolean {
  if (isUnescapedUserMap(rec)) return false;
  if (typeof rec.path !== 'string' || typeof rec.id !== 'string') return false;
  if (rec._path !== undefined && rec._firestore !== undefined) return true;
  if (rec.type === 'document' && rec.__kind === 'doc-ref') return true;
  return false;
}

function isSupportedSdkValueObject(
  value: object,
  methodName: string,
  targetDoc: string,
  path: readonly string[] | undefined,
  flags: WalkFlags,
): boolean {
  if (value instanceof RulesValue) return true;
  if (value instanceof Date) {
    Timestamp.fromDate(value);
    return true;
  }
  if (value instanceof Timestamp) {
    assertValidTimestampComponents(value.seconds, value.nanoseconds);
    return true;
  }
  if (value instanceof Bytes) return true;
  if (value instanceof GeoPoint) {
    // Constructor already validates finite in-range coordinates.
    new GeoPoint(value.latitude, value.longitude);
    return true;
  }
  if (value instanceof VectorValue) {
    assertNumericVector(value.toArray(), methodName, targetDoc, path, flags.hasConverter);
    return true;
  }
  if (flags.strictWrappers) return false;
  const rec = value as Record<string, unknown>;
  if (isDuckDocumentReference(rec)) return true;
  if (
    typeof rec.seconds === 'number'
    && typeof rec.nanoseconds === 'number'
    && typeof rec.toMillis === 'function'
  ) {
    assertValidTimestampComponents(rec.seconds, rec.nanoseconds);
    return true;
  }
  if (
    typeof rec.toBase64 === 'function'
    && typeof rec.toUint8Array === 'function'
    && typeof rec.isEqual === 'function'
  ) {
    return true;
  }
  if (
    typeof rec.latitude === 'number'
    && typeof rec.longitude === 'number'
    && typeof rec.isEqual === 'function'
  ) {
    new GeoPoint(rec.latitude, rec.longitude);
    return true;
  }
  if (Array.isArray(rec._values) && typeof rec.toArray === 'function') {
    assertNumericVector(rec._values, methodName, targetDoc, path, flags.hasConverter);
    return true;
  }
  return false;
}

function assertNumericVector(
  values: readonly unknown[],
  methodName: string,
  targetDoc: string,
  path: readonly string[] | undefined,
  hasConverter: boolean,
): void {
  if (!values.every((entry) => typeof entry === 'number')) {
    throw invalidData(methodName, 'VectorValues must only contain numeric values.', targetDoc, path, hasConverter);
  }
}

/** Validate every segment of a field path used in a write (`""` and `/^__.*__$/`). */
export function validateFieldPathSegmentsForWrite(
  methodName: string,
  targetDoc: string,
  segments: readonly string[],
  allowReservedKeys = false,
): void {
  for (const segment of segments) {
    if (segment.length === 0) {
      throw invalidData(methodName, 'Document fields must not be empty', targetDoc, segments);
    }
    if (!allowReservedKeys && RESERVED_FIELD_NAME.test(segment)) {
      throw invalidData(methodName, 'Document fields cannot begin and end with "__"', targetDoc, segments);
    }
  }
}

interface WalkFlags {
  readonly mode: WriteValidationMode;
  readonly directArrayElement: boolean;
  readonly insideArray: boolean;
  readonly topLevelUpdateEntry: boolean;
  readonly allowInt64: boolean;
  readonly allowReservedKeys: boolean;
  readonly ignoreUndefinedProperties: boolean;
  readonly hasConverter: boolean;
  readonly strictWrappers: boolean;
}

function walkWriteValue(
  methodName: string,
  targetDoc: string,
  value: unknown,
  path: readonly string[] | undefined,
  flags: WalkFlags,
  ancestors: Set<object>,
): void {
  if (value === undefined) {
    if (flags.ignoreUndefinedProperties) return;
    throw invalidData(methodName, 'Unsupported field value: undefined', targetDoc, path, flags.hasConverter);
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return;
  }
  if (typeof value === 'bigint') {
    checkBigIntWriteValue(methodName, targetDoc, value, path, flags);
    return;
  }
  if (typeof value === 'function') {
    throw invalidData(methodName, 'Unsupported field value: a function', targetDoc, path, flags.hasConverter);
  }
  if (typeof value === 'symbol') {
    throw invalidData(methodName, 'Unsupported field value: symbol', targetDoc, path, flags.hasConverter);
  }
  if (typeof value !== 'object') {
    throw invalidData(methodName, `Unsupported field value: ${describeWriteValue(value)}`, targetDoc, path, flags.hasConverter);
  }
  if (ancestors.has(value)) {
    throw invalidData(methodName, 'Unsupported field value: cyclic object', targetDoc, path, flags.hasConverter);
  }

  if (isRegisteredFieldValueSentinel(value)) {
    validateSentinelValue(methodName, targetDoc, value, path, flags, ancestors);
    return;
  }
  if (registeredReferenceQueryValue(value) !== undefined) {
    return;
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (flags.directArrayElement) {
        throw invalidData(methodName, 'Nested arrays are not supported', targetDoc, undefined, flags.hasConverter);
      }
      const elemFlags: WalkFlags = {
        ...flags,
        directArrayElement: true,
        insideArray: true,
        topLevelUpdateEntry: false,
      };
      for (const entry of value) {
        walkWriteValue(methodName, targetDoc, entry, undefined, elemFlags, ancestors);
      }
      return;
    }

    if (isPlainObject(value)) {
      const childFlags: WalkFlags = {
        ...flags,
        directArrayElement: false,
        topLevelUpdateEntry: false,
      };
      for (const [key, entry] of Object.entries(value)) {
        const childPath = path === undefined ? undefined : [...path, key];
        if (key.length === 0) {
          throw invalidData(methodName, 'Document fields must not be empty', targetDoc, childPath, flags.hasConverter);
        }
        if (!flags.allowReservedKeys && flags.mode !== 'argument' && RESERVED_FIELD_NAME.test(key)) {
          throw invalidData(
            methodName,
            'Document fields cannot begin and end with "__"',
            targetDoc,
            childPath,
            flags.hasConverter,
          );
        }
        walkWriteValue(methodName, targetDoc, entry, childPath, childFlags, ancestors);
      }
      return;
    }

    if (isSupportedSdkValueObject(value, methodName, targetDoc, path, flags)) return;
    throw invalidData(
      methodName,
      `Unsupported field value: ${describeWriteValue(value)}`,
      targetDoc,
      path,
      flags.hasConverter,
    );
  } finally {
    ancestors.delete(value);
  }
}

function validateNumericSentinelOperand(
  methodName: string,
  targetDoc: string,
  kind: string,
  sentinel: Record<string, unknown>,
  path: readonly string[] | undefined,
  flags: WalkFlags,
): void {
  const operand = sentinelNumericOperandOf(sentinel);
  if (operand === undefined) {
    throw invalidData(methodName, 'Unsupported field value: undefined', targetDoc, path, flags.hasConverter);
  }
  if (typeof operand === 'bigint') {
    checkBigIntWriteValue(methodName, targetDoc, operand, path, flags);
  }
  if (typeof operand !== 'number') {
    throw invalidData(methodName, `${kind}() requires a numeric argument`, targetDoc, undefined, flags.hasConverter);
  }
}

function validateSentinelValue(
  methodName: string,
  targetDoc: string,
  sentinel: Record<string, unknown>,
  path: readonly string[] | undefined,
  flags: WalkFlags,
  ancestors: Set<object>,
): void {
  const kind = sentinelKindOf(sentinel);
  if (flags.mode === 'argument') {
    throw invalidData(methodName, `${kind}() can only be used with update() and set()`, targetDoc);
  }
  if (flags.insideArray || path === undefined) {
    throw invalidData(
      methodName,
      `${kind}() is not currently supported inside arrays`,
      targetDoc,
      undefined,
      flags.hasConverter,
    );
  }
  if (kind === 'deleteField') {
    if (flags.mode === 'merge-set') return;
    if (flags.mode === 'update' && flags.topLevelUpdateEntry) return;
    if (flags.mode === 'update') {
      throw invalidData(
        methodName,
        'deleteField() can only appear at the top level of your update data',
        targetDoc,
        path,
        flags.hasConverter,
      );
    }
    throw invalidData(
      methodName,
      'deleteField() cannot be used with set() unless you pass {merge:true}',
      targetDoc,
      path,
      flags.hasConverter,
    );
  }
  if (kind === 'serverTimestamp') return;
  if (kind === 'increment' || kind === 'maximum' || kind === 'minimum') {
    validateNumericSentinelOperand(methodName, targetDoc, kind, sentinel, path, flags);
    return;
  }
  if (kind === 'arrayUnion' || kind === 'arrayRemove') {
    const values = Array.isArray(sentinel.values) ? sentinel.values : [];
    const argFlags: WalkFlags = {
      ...flags,
      mode: 'argument',
      directArrayElement: true,
      insideArray: true,
      topLevelUpdateEntry: false,
      hasConverter: false,
    };
    ancestors.add(sentinel);
    try {
      for (const entry of values) {
        walkWriteValue(kind, targetDoc, entry, undefined, argFlags, ancestors);
      }
    } finally {
      ancestors.delete(sentinel);
    }
  }
}

const STRIPPED = Symbol('stripped-undefined');

function stripIgnoredUndefined(value: unknown, dropEmptiedMaps: boolean): unknown {
  if (value === undefined) return STRIPPED;
  if (value === null || typeof value !== 'object') return value;
  if (isRegisteredFieldValueSentinel(value)) {
    const kind = sentinelKindOf(value);
    if ((kind === 'arrayUnion' || kind === 'arrayRemove') && Array.isArray(value.values)) {
      let changed = false;
      const next = value.values.map((entry) => {
        const mapped = stripIgnoredUndefined(entry, false);
        const resolved = mapped === STRIPPED ? null : mapped;
        if (resolved !== entry) changed = true;
        return resolved;
      });
      if (!changed) return value;
      const rebuilt: Record<string, unknown> = { __type: kind, values: next };
      if ('__sentinel' in value) {
        Object.defineProperty(rebuilt, '__sentinel', { value: kind, configurable: true, writable: true });
      }
      return markFieldValueSentinel(rebuilt);
    }
    return value;
  }
  if (registeredReferenceQueryValue(value) !== undefined) return value;
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((entry) => {
      const mapped = stripIgnoredUndefined(entry, false);
      const resolved = mapped === STRIPPED ? null : mapped;
      if (resolved !== entry) changed = true;
      return resolved;
    });
    return changed ? next : value;
  }
  if (!isPlainObject(value)) return value;
  const entries = Object.entries(value);
  let changed = false;
  const out: Record<string, unknown> = {};
  let kept = 0;
  for (const [key, entry] of entries) {
    const mapped = stripIgnoredUndefined(entry, dropEmptiedMaps);
    if (mapped === STRIPPED) {
      changed = true;
      continue;
    }
    if (mapped !== entry) changed = true;
    kept += 1;
    Object.defineProperty(out, key, { value: mapped, enumerable: true, writable: true, configurable: true });
  }
  if (dropEmptiedMaps && entries.length > 0 && kept === 0) return STRIPPED;
  if (!changed) return value;
  return copyUnescapedUserMapTag(value, out);
}

function buildFlags(mode: WriteValidationMode, options?: WriteValidationOptions, topLevelUpdateEntry = false): WalkFlags {
  return {
    mode,
    directArrayElement: false,
    insideArray: false,
    topLevelUpdateEntry,
    allowInt64: options?.allowInt64 === true,
    allowReservedKeys: options?.allowReservedKeys === true,
    ignoreUndefinedProperties: options?.ignoreUndefinedProperties === true,
    hasConverter: options?.hasConverter === true,
    strictWrappers: options?.strictWrappers === true,
  };
}

/** Validate top-level and nested document data for `setDoc`, `addDoc`, `WriteBatch.set`, and `Transaction.set`. */
export function validateSetWriteData(
  methodName: string,
  targetDoc: string,
  data: unknown,
  options?: WriteValidationOptions,
): Record<string, unknown> {
  const isTopLevelPlain =
    isPlainObject(data)
    && !isRegisteredFieldValueSentinel(data)
    && registeredReferenceQueryValue(data) === undefined;
  if (!isTopLevelPlain) {
    throw invalidData(
      methodName,
      `Data must be an object, but it was: ${describeWriteValue(data)}`,
      targetDoc,
      undefined,
      options?.hasConverter === true,
    );
  }
  const isMerge = options?.isMerge === true;
  walkWriteValue(methodName, targetDoc, data, [], buildFlags(isMerge ? 'merge-set' : 'set', options), new Set());
  if (options?.mergeFieldValidation !== undefined) {
    if (options.ignoreUndefinedProperties === true) {
      const dropped = stripIgnoredUndefined(data, true);
      options.mergeFieldValidation(dropped === STRIPPED ? {} : (dropped as Record<string, unknown>));
      return stripIgnoredUndefined(data, false) as Record<string, unknown>;
    }
    options.mergeFieldValidation(data);
    return data;
  }
  if (options?.ignoreUndefinedProperties === true) {
    const stripped = stripIgnoredUndefined(data, isMerge);
    return stripped === STRIPPED ? {} : (stripped as Record<string, unknown>);
  }
  return data;
}

/** Validate one resolved field/value entry for `updateDoc`, `WriteBatch.update`, and `Transaction.update`. */
export function validateUpdateEntryValue(
  methodName: string,
  targetDoc: string,
  path: readonly string[],
  value: unknown,
  options?: WriteValidationOptions,
): void {
  walkWriteValue(methodName, targetDoc, value, path, buildFlags('update', options, true), new Set());
}

/** Drop ignored undefineds from an already-validated update entry value; top-level undefined maps to undefined. */
export function stripUpdateIgnoredUndefined(value: unknown): unknown {
  const stripped = stripIgnoredUndefined(value, false);
  return stripped === STRIPPED ? undefined : stripped;
}
