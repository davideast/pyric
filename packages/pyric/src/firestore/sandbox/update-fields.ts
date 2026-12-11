/**
 * Field paths of an `update` write.
 *
 * Firestore's `update` takes either an object whose keys are dot-separated
 * field paths or an alternating list of field paths and values, where each
 * field path is a dot-separated string or a `FieldPath`. A `FieldPath`
 * segment may itself contain a dot: `new FieldPath('a.b')` names the
 * top-level field `a.b`, not `b` inside `a`. Both forms resolve to a list of
 * {@link UpdateField} entries whose `path` is the literal segment vector.
 *
 * Inside the sandbox engine an update payload stays a `DocumentData` map.
 * Each key is the entry's field path in a Pyric-internal encoding
 * ({@link fieldPathKey}): a segment that contains `.`, a backtick or a
 * backslash is quoted with backticks, and every other segment is written
 * bare, so a plain dotted key keeps its usual meaning.
 * {@link fieldPathKeySegments} decodes a key back to its segments, so a
 * literal dot never becomes a nested path.
 *
 * The encoding never leaves the engine. Events, errors and denial context
 * carry the decoded payload ({@link updatePayloadTree}) with the field
 * paths as segment vectors ({@link updatePayloadMask}); a consumer that
 * re-executes the update rebuilds the payload with
 * {@link updatePayloadFromTree}.
 */
import {
  Bytes as RulesBytes,
  LatLng as RulesLatLng,
  Reference,
  RulesValue,
  Timestamp as RulesTimestamp,
  Vector as RulesVector,
} from '@pyric/rules/internal/firestore-runtime';
import { FirebaseError } from '../../sandbox/internal/firebase-error.js';
import { isPlainObject } from '../plain-object.js';
import { extractDuckReferenceDatabaseId } from './admin-reference-database.js';
import { registeredReferenceQueryValue } from './query-value-registry.js';
import {
  copyUnescapedUserMapTag,
  hasCollidingFirestoreMarkerShape,
  isRegisteredFieldValueSentinel,
  isUnescapedUserMap,
  markFieldValueSentinel,
  stampUnescapedUserMap,
} from './unescaped-map.js';
import {
  canonicalFieldPath,
  describeWriteValue,
  stripUpdateIgnoredUndefined,
  validateFieldPathSegmentsForWrite,
  validateSetWriteData,
  validateUpdateEntryValue,
  type WriteValidationOptions,
} from './write-validation.js';
export { canonicalFieldPath, validateSetWriteData, type WriteValidationOptions } from './write-validation.js';

type DocumentData = Record<string, unknown>;

/** One update entry: a literal field path and the value written there. */
export interface UpdateField {
  readonly path: readonly string[];
  readonly value: unknown;
}

/** A segment is written bare when the key decoder reads it back unchanged. */
function needsQuoting(segment: string): boolean {
  return segment.length === 0 || /[.`\\]/.test(segment);
}

/** Encode a segment vector as one update-data key. */
export function fieldPathKey(segments: readonly string[]): string {
  return segments
    .map((segment) => needsQuoting(segment)
      ? `\`${segment.replace(/\\/g, '\\\\').replace(/`/g, '\\`')}\``
      : segment)
    .join('.');
}

/**
 * Decode an update-data key to its segments. Unquoted segments split on
 * `.`, so a plain dotted key such as `board.c1r1` reads as two segments;
 * a backtick-quoted segment is taken literally with `\` escapes removed.
 */
export function fieldPathKeySegments(key: string): string[] {
  if (!key.includes('`')) return key.split('.');
  const segments: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < key.length; i++) {
    const char = key[i];
    if (quoted) {
      if (char === '\\' && i + 1 < key.length) {
        current += key[++i];
      } else if (char === '`') {
        quoted = false;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '`') {
      quoted = true;
    } else if (char === '.') {
      segments.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  segments.push(current);
  return segments;
}

/** Build the engine's update payload. A repeated path keeps its last value. */
export function updateFieldsData(fields: readonly UpdateField[]): DocumentData {
  const data: DocumentData = {};
  for (const field of fields) data[fieldPathKey(field.path)] = field.value;
  return data;
}

function setOwn(target: DocumentData, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Decode an engine update payload to the document fields it writes: each
 * key's segments become nested maps, so `{'board.c1r1': 'x'}` reads
 * `{ board: { c1r1: 'x' } }` and a literal-dot segment stays one key.
 * Values, including transform sentinels, are kept as given.
 */
function updatePayloadTree(data: DocumentData): DocumentData {
  const tree: DocumentData = {};
  for (const [key, value] of Object.entries(data)) {
    const segments = fieldPathKeySegments(key);
    const ancestors: DocumentData[] = [tree];
    let cursor = tree;
    for (const segment of segments.slice(0, -1)) {
      const next = Object.hasOwn(cursor, segment) ? cursor[segment] : undefined;
      if (!isPlainObject(next)) setOwn(cursor, segment, {});
      cursor = cursor[segment] as DocumentData;
      ancestors.push(cursor);
    }
    setOwn(cursor, segments[segments.length - 1], normalizePublicWriteValue(value));
    for (const ancestor of ancestors) {
      if (hasCollidingFirestoreMarkerShape(ancestor)) {
        stampUnescapedUserMap(ancestor);
      }
    }
  }
  return tree;
}

/** The field paths of an engine update payload, as segment vectors. */
function updatePayloadMask(data: DocumentData): string[][] {
  return Object.keys(data).map(fieldPathKeySegments);
}

/** Rebuild an engine update payload from its decoded tree and field paths. */
function updatePayloadFromTree(tree: DocumentData, mask: readonly (readonly string[])[]): DocumentData {
  const data: DocumentData = {};
  for (const path of mask) {
    let value: unknown = tree;
    for (const segment of path) {
      value = isPlainObject(value) && Object.hasOwn(value, segment) ? value[segment] : undefined;
    }
    setOwn(data, fieldPathKey(path), value);
  }
  return data;
}

/**
 * The engine payload behind a public one, for re-executing a recorded
 * write: an update's tree and field paths become its encoded payload again.
 */
export function enginePayloadOf(
  payload: { resourceData?: DocumentData; updateMask?: readonly (readonly string[])[] } | undefined,
): DocumentData | undefined {
  const tree = payload?.resourceData;
  if (tree === undefined) return undefined;
  const mask = payload?.updateMask;
  return mask === undefined ? tree : updatePayloadFromTree(tree, mask);
}

/** True when a write's payload is keyed by encoded field paths: a non-merge update. */
export function isFieldPathUpdate(write: { method: string; merge?: unknown }): boolean {
  return write.method === 'update' && (write.merge === undefined || write.merge === false);
}

function normalizePublicWriteValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof RulesValue) return value;
  if (value instanceof Date) return RulesTimestamp.fromMillis(value.getTime());
  const registeredRef = registeredReferenceQueryValue(value);
  if (registeredRef !== undefined) {
    return new Reference(registeredRef.path, registeredRef.databaseId);
  }
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const next = normalizePublicWriteValue(item);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? mapped : value;
  }
  if (isRegisteredFieldValueSentinel(value)) {
    if (
      (value.__type === 'arrayUnion' || value.__type === 'arrayRemove') &&
      Array.isArray(value.values)
    ) {
      let changed = false;
      const values = value.values.map((item) => {
        const next = normalizePublicWriteValue(item);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? markFieldValueSentinel({ __type: value.__type, values }) : value;
    }
    return value;
  }
  const rec = value as Record<string, unknown>;
  if (!isUnescapedUserMap(value)) {
    if (
      typeof rec.seconds === 'number' &&
      typeof rec.nanoseconds === 'number' &&
      typeof rec.toMillis === 'function'
    ) {
      return new RulesTimestamp(rec.seconds, Math.floor(rec.nanoseconds / 1_000) * 1_000);
    }
    if (
      typeof rec.toBase64 === 'function' &&
      typeof rec.toUint8Array === 'function' &&
      typeof rec.isEqual === 'function'
    ) {
      return new RulesBytes((rec as { toUint8Array(): Uint8Array }).toUint8Array());
    }
    if (
      typeof rec.latitude === 'number' &&
      typeof rec.longitude === 'number' &&
      typeof rec.isEqual === 'function'
    ) {
      return new RulesLatLng(rec.latitude, rec.longitude);
    }
    if (typeof rec.toArray === 'function' && (Array.isArray(rec._values) || typeof rec.isEqual === 'function')) {
      const arr = Array.isArray(rec._values) ? rec._values : (rec as { toArray(): unknown }).toArray();
      if (Array.isArray(arr) && arr.every((entry) => typeof entry === 'number')) {
        return new RulesVector(Object.freeze(arr.slice()));
      }
    }
    if (
      typeof rec.path === 'string' &&
      typeof rec.id === 'string' &&
      rec._path !== undefined &&
      rec._firestore !== undefined
    ) {
      return new Reference(rec.path, extractDuckReferenceDatabaseId(rec));
    }
  }
  if (!isPlainObject(value)) return value;
  const needsEnvelopeStamp =
    !isUnescapedUserMap(value) && Object.hasOwn(rec, 'type') && rec.type === 'pyric/map/1.0';
  let changed = false;
  const entries = Object.entries(rec).map(([key, item]) => {
    const next = normalizePublicWriteValue(item);
    if (next !== item) changed = true;
    return [key, next] as const;
  });
  if (!changed && !needsEnvelopeStamp) return value;
  const out: DocumentData = {};
  for (const [key, item] of entries) setOwn(out, key, item);
  copyUnescapedUserMapTag(value, out);
  if (needsEnvelopeStamp) stampUnescapedUserMap(out);
  return out;
}

/**
 * The public view of a write payload: a non-merge update's decoded tree
 * with its field paths, any other write's data unchanged.
 */
export function publicWritePayload(
  write: { method: string; merge?: unknown },
  data: DocumentData,
): { resourceData: DocumentData; updateMask?: string[][] } {
  if (!isFieldPathUpdate(write)) {
    return { resourceData: normalizePublicWriteValue(data) as DocumentData };
  }
  return { resourceData: updatePayloadTree(data), updateMask: updatePayloadMask(data) };
}

/** The segment vector of a `FieldPath` from either mapped SDK, or undefined. */
export function fieldPathArgumentSegments(value: unknown): string[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const internal = (value as { _internalPath?: { segments?: unknown } })._internalPath;
  const segments = internal?.segments;
  const isSegmentVector = Array.isArray(segments) && segments.every((part) => typeof part === 'string');
  if (!isSegmentVector) return undefined;
  return [...(segments as string[])];
}

/** Normalize `SetOptions.mergeFields` entries (strings or `FieldPath` instances) to encoded field-path keys. */
export function normalizeMergeFields(mergeFields: readonly unknown[]): string[] {
  return mergeFields.map((field) => {
    const segments = fieldPathArgumentSegments(field);
    if (segments !== undefined) return fieldPathKey(segments);
    return String(field);
  });
}

/** True when an `update` call's first data argument selects the field-and-value form. */
export function isFieldArgument(value: unknown, hasRest = true): boolean {
  if (typeof value === 'string') return true;
  if (fieldPathArgumentSegments(value) === undefined) return false;
  return hasRest || !isPlainObject(value);
}

// ─── Web SDK argument parsing ─────────────────────────────────────────

const FIELD_PATH_RESERVED = /[~*/[\]]/;

/** Validate Web SDK write payloads (kept as a compatibility alias over `validateSetWriteData`). */
export function assertSupportedWriteData(
  methodName: string,
  targetDoc: string,
  value: unknown,
  options?: WriteValidationOptions,
): void {
  validateSetWriteData(methodName, targetDoc, value, options);
}

function invalidData(methodName: string, reason: string, targetDoc?: string): FirebaseError {
  const found = targetDoc === undefined ? '' : ` (found in document ${targetDoc})`;
  return new FirebaseError(
    'invalid-argument',
    `Function ${methodName}() called with invalid data. ${reason}${found}`,
  );
}

/** `fieldPathFromDotSeparatedString` of the Web SDK. */
function dotSeparatedSegments(methodName: string, path: string, targetDoc?: string): string[] {
  if (FIELD_PATH_RESERVED.test(path)) {
    throw invalidData(
      methodName,
      `Invalid field path (${path}). Paths must not contain '~', '*', '/', '[', or ']'`,
      targetDoc,
    );
  }
  const segments = path.split('.');
  if (segments.some((segment) => segment.length === 0)) {
    throw invalidData(
      methodName,
      `Invalid field path (${path}). Paths must not be empty, begin with '.', end with '.', or contain '..'`,
      targetDoc,
    );
  }
  return segments;
}

/** `fieldPathFromArgument` of the Web SDK. */
function fieldArgumentSegments(methodName: string, field: unknown, targetDoc?: string): string[] {
  const segments = fieldPathArgumentSegments(field);
  if (segments !== undefined) return segments;
  if (typeof field === 'string') return dotSeparatedSegments(methodName, field);
  throw invalidData(methodName, 'Field path arguments must be of type string or ', targetDoc);
}

/** Validate and parse a Web SDK string or `FieldPath` argument (`where`, `orderBy`, `DocumentSnapshot.get`). */
export function parseWebFieldPathArgument(methodName: string, field: unknown): string[] {
  return fieldArgumentSegments(methodName, field);
}

/**
 * Parse and deduplicate Web SDK `SetOptions.mergeFields` entries (`string | FieldPath`)
 * into literal segment vectors matching `firebase/firestore` `parseSetData`. When
 * `data` is supplied, presence checks are interleaved with per-entry parsing so
 * the first failing mask reports the same error upstream would.
 */
export function parseWebMergeFields(
  methodName: string,
  targetDoc: string,
  mergeFields: readonly unknown[],
  data?: Record<string, unknown>,
): string[][] {
  if (!Array.isArray(mergeFields)) {
    throw invalidData(methodName, 'mergeFields must be an array.', targetDoc);
  }
  const seen = new Set<string>();
  const out: string[][] = [];
  for (const field of mergeFields) {
    const segments = fieldArgumentSegments(methodName, field, targetDoc);
    if (segments.length === 0) {
      throw new FirebaseError(
        'invalid-argument',
        'Function FieldPath() cannot be called with no arguments.',
      );
    }
    if (data !== undefined) validateSetMergeFieldsMask(data, [segments]);
    const key = fieldPathKey(segments);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(segments);
    }
  }
  return out;
}

/**
 * Verify every parsed `mergeFields` path is present in the validated write data,
 * matching `firebase/firestore` `parseSetData` (`context.contains(fieldPath)`).
 */
function validateSetMergeFieldsMask(
  data: Record<string, unknown>,
  mergeFieldSegments: readonly (readonly string[])[],
): void {
  for (const segments of mergeFieldSegments) {
    let cursor: unknown = data;
    let found = true;
    for (const seg of segments) {
      if (
        !isPlainObject(cursor)
        || isRegisteredFieldValueSentinel(cursor)
        || registeredReferenceQueryValue(cursor) !== undefined
        || !Object.hasOwn(cursor, seg)
      ) {
        found = false;
        break;
      }
      cursor = cursor[seg];
    }
    if (!found) {
      throw new FirebaseError(
        'invalid-argument',
        `Field '${canonicalFieldPath(segments)}' is specified in your field mask but missing from your input data.`,
      );
    }
  }
}

/**
 * Parse the arguments after the document reference of a Web SDK
 * `updateDoc` / `WriteBatch.update` / `Transaction.update` call, with the
 * SDK's validation and error messages. In the field-and-value form a
 * repeated field path keeps its last value.
 */
export function parseUpdateArguments(
  methodName: string,
  targetDoc: string,
  dataOrField: unknown,
  rest: readonly unknown[],
  options?: WriteValidationOptions,
): UpdateField[] {
  if (!isFieldArgument(dataOrField, rest.length > 0)) {
    const isTopLevelPlain =
      isPlainObject(dataOrField)
      && !isRegisteredFieldValueSentinel(dataOrField)
      && registeredReferenceQueryValue(dataOrField) === undefined;
    if (!isTopLevelPlain) {
      throw invalidData(methodName, 'Data must be an object, but it was: ' + describeWriteValue(dataOrField), targetDoc);
    }
    const mapped = Object.entries(dataOrField).map(([key, value]) => {
      const path = dotSeparatedSegments(methodName, key, targetDoc);
      validateFieldPathSegmentsForWrite(methodName, targetDoc, path, options?.allowReservedKeys === true);
      validateUpdateEntryValue(methodName, targetDoc, path, value, options);
      return { path, value };
    });
    return stripIgnoredUpdateFields(mapped, options);
  }
  const [value, ...moreFieldsAndValues] = rest;
  const fields: UpdateField[] = [
    { path: fieldArgumentSegments(methodName, dataOrField, targetDoc), value },
  ];
  if (moreFieldsAndValues.length % 2 !== 0) {
    throw new FirebaseError(
      'invalid-argument',
      `Function ${methodName}() needs to be called with an even number of arguments that alternate between field names and values.`,
    );
  }
  for (let i = 0; i < moreFieldsAndValues.length; i += 2) {
    fields.push({
      path: fieldArgumentSegments(methodName, moreFieldsAndValues[i]),
      value: moreFieldsAndValues[i + 1],
    });
  }
  // Iterate last to first (as the SDK does); a repeated field's earlier
  // entries are skipped when a later occurrence contributes to the mask.
  const ignoreUndef = options?.ignoreUndefinedProperties === true;
  const masked = new Set<string>();
  const kept: UpdateField[] = [];
  for (let i = fields.length - 1; i >= 0; i--) {
    const field = fields[i];
    const key = fieldPathKey(field.path);
    if (masked.has(key)) continue;
    const isIgnored = ignoreUndef && field.value === undefined;
    const isNonDeleteTransform = isRegisteredFieldValueSentinel(field.value)
      && (field.value as { __type?: unknown }).__type !== 'deleteField'
      && (field.value as { __sentinel?: unknown }).__sentinel !== 'deleteField';
    if (!isIgnored && !isNonDeleteTransform) masked.add(key);
    validateFieldPathSegmentsForWrite(methodName, targetDoc, field.path, options?.allowReservedKeys === true);
    validateUpdateEntryValue(methodName, targetDoc, field.path, field.value, options);
    if (!isIgnored) kept.unshift(field);
  }
  return stripIgnoredUpdateFields(kept, options);
}

function stripIgnoredUpdateFields(fields: UpdateField[], options?: WriteValidationOptions): UpdateField[] {
  if (options?.ignoreUndefinedProperties !== true) return fields;
  const kept: UpdateField[] = [];
  for (const field of fields) {
    const value = stripUpdateIgnoredUndefined(field.value);
    if (value !== undefined) kept.push({ path: field.path, value });
  }
  return kept;
}
