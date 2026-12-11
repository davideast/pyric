/**
 * Write-boundary value resolver — central pass that runs over every value
 * tree about to enter {@link LocalState}.
 *
 * Why this exists:
 *   The simulator stores plain JS objects but agents seed/write values
 *   that need normalization before either rules or storage see them:
 *     - `Date` / `Timestamp` instances must round-trip with the right
 *       wire type (Item 1).
 *     - `serverTimestamp()`, `increment()`, `arrayUnion/Remove()`,
 *       `deleteField()` sentinels must be resolved against prior doc
 *       state (Item 2).
 *     - `DocumentReference`, `VectorValue` need wrapper conversion
 *       (Items 3, 5).
 *
 *   Doing each of these in five different write methods is a recipe for
 *   drift. Item 0 introduces a single chokepoint: every value about to
 *   land in storage passes through {@link resolveValueTree} first.
 *
 * Design — registry of converters:
 *   Items 1, 2, 3, 5 each register a {@link ValueConverter}. Converters
 *   inspect a value and either substitute it (returning the replacement)
 *   or decline (returning {@link KEEP}). The resolver tries converters in
 *   registration order; if none claim the value, plain objects and arrays
 *   are walked recursively. Class instances the resolver doesn't recognize
 *   pass through unchanged.
 *
 * Idempotency contract:
 *   Every converter MUST no-op on its own output. This lets multiple
 *   layers (LocalEnvironment.execute pre-rules, LocalState.write
 *   pre-storage) call the resolver without double-applying conversions.
 *   The Item 0 test contract verifies the empty-registry case is itself
 *   idempotent.
 *
 * Today (Item 0) the registry is empty — the resolver is an identity
 * walk. Wiring is in place so Items 1+ are pure additions.
 */

import { dateConverter, serverTimestampConverter } from './converters/timestamp.js';
import { userTimestampConverter } from './converters/user-timestamp.js';
import {
  incrementConverter,
  maximumConverter,
  minimumConverter,
  arrayUnionConverter,
  arrayRemoveConverter,
  deleteFieldConverter,
} from './converters/fieldvalue.js';
import { documentReferenceConverter } from './converters/reference.js';
import { vectorValueConverter } from './converters/vector.js';
import { bytesConverter, geoPointConverter } from './converters/bytes-geopoint.js';
import { copyUnescapedUserMapTag, isUnescapedUserMap, stampUnescapedUserMap } from './unescaped-map.js';
import { registeredReferenceQueryValue } from './query-value-registry.js';
import { isPlainObject } from '../plain-object.js';
import { fieldPathKeySegments } from './update-fields.js';
export { isPlainObject } from '../plain-object.js';

export type DocumentData = Record<string, unknown>;

/** Operation that triggered the resolve. Converters can branch on this. */
export type ResolveMethod = 'seed' | 'create' | 'update' | 'set';

export interface ResolveContext {
  /** Doc path being written (e.g., `users/u1`). */
  path: string;
  /** Method that triggered the resolve. */
  method: ResolveMethod;
  /** Prior doc state at `path`, or `null` if the doc did not exist. */
  prior: DocumentData | null;
  /**
   * Dotted field path inside the doc; empty string for the root map.
   * Array indices are bracketed: `tags[0]`, `users.profile.name`.
   * Used by sentinel converters that need to read prior at the right
   * field (e.g., `increment` reads `prior.<fieldPath>`).
   */
  fieldPath: string;
  /**
   * The same location as literal segments: field names, then array
   * indices as numbers. A field name may contain `.`, so converters that
   * read the prior value walk these segments, not `fieldPath`.
   */
  fieldSegments: readonly (string | number)[];
  /**
   * Server time for this write, if the caller wants every
   * `serverTimestamp()` sentinel in the tree to resolve to the SAME
   * Timestamp instance. `LocalEnvironment.execute` plumbs this in (Item 1)
   * so `request.resource.data.createdAt == request.time` works
   * deterministically. Direct `LocalState.write` calls leave it
   * undefined; sentinel converters fall back to `Timestamp.fromMillis(
   * Date.now())` per call.
   *
   * Type is `unknown` here to keep the resolver core decoupled from
   * the wrappers package. Converters cast as needed.
   */
  serverTime?: unknown;
}

/**
 * Sentinel returned by converters that decline to claim a value. Using a
 * Symbol rather than `undefined` lets converters legitimately substitute
 * `undefined` if they ever need to (e.g., `deleteField()` resolution).
 */
export const KEEP: unique symbol = Symbol('value-resolver:KEEP');
export type Keep = typeof KEEP;

/**
 * Sentinel substituted by the deleteField converter (Item 2). The
 * resolver returns this in place of `{ __type: 'deleteField' }`; the
 * write layer ({@link partitionDeletes}) then strips these markers
 * out of the value tree and surfaces the affected top-level keys to
 * `LocalState` so the existing field is removed from storage.
 *
 * Why a symbol rather than another `__type` object: it cannot
 * accidentally collide with user data, it survives a structuredClone-
 * free copy intact (the resolver doesn't clone its outputs), and it
 * makes idempotency trivial — the converter only matches the sentinel
 * shape, never the marker.
 */
export const DELETE_MARKER: unique symbol = Symbol('value-resolver:DELETE_MARKER');
export type DeleteMarker = typeof DELETE_MARKER;

export interface ValueConverter {
  /** Name surfaced in diagnostics; must be unique across registrations. */
  name: string;
  /**
   * Inspect a value. Return any value to substitute it (the resolver
   * does NOT descend into the substituted value — converters own their
   * output). Return {@link KEEP} to decline; the resolver tries the next
   * converter, then descends into containers.
   */
  convert(value: unknown, ctx: ResolveContext): unknown | Keep;
}

const converters: ValueConverter[] = [];

/**
 * Register a converter. Idempotent on `name` — re-registering the same
 * named converter is a no-op. Item modules register their converters via
 * {@link registerDefaultConverters} on simulator startup.
 */
export function registerConverter(c: ValueConverter): void {
  if (converters.some((existing) => existing.name === c.name)) return;
  converters.push(c);
}

/** For tests only — clears the registry. Production code never calls this. */
export function _clearConvertersForTest(): void {
  converters.length = 0;
}

/** Snapshot of registered converter names. Diagnostics + test introspection. */
export function listConverters(): string[] {
  return converters.map((c) => c.name);
}

const MAX_SERVER_MAP_DEPTH = 20;
const MAX_FIELD_TRANSFORMS = 500;
const MAX_NAME_BYTES = 1500;
const MAX_VALUE_BYTES = 1_048_487;
const MAX_DOCUMENT_BYTES = 1_048_576;
const utf8Encoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

function isFieldTransformSentinel(v: Record<string, unknown>): boolean {
  const t = v.__type;
  return (
    t === 'serverTimestamp' ||
    t === 'increment' ||
    t === 'maximum' ||
    t === 'minimum' ||
    t === 'arrayUnion' ||
    t === 'arrayRemove'
  );
}

export function assertServerWriteLimits(
  path: string,
  method: string,
  rawData?: DocumentData,
  options?: { merge?: unknown; checkDocumentSize?: boolean },
): void {
  const pathSegs = path.replace(/^\/+|\/+$/g, '').split('/');
  for (const seg of pathSegs) {
    if (seg === '.' || seg === '..' || /^__.*__$/.test(seg)) {
      throw new Error(`Resource id "${seg}" is invalid because it is reserved.`);
    }
    if (utf8ByteLength(seg) > MAX_NAME_BYTES) {
      throw new Error('The key path element name is longer than 1500 bytes.');
    }
  }
  if (!rawData) return;

  const isMerge = options?.merge !== undefined && options.merge !== false;
  const checkDocumentSize = options?.checkDocumentSize ?? (method !== 'update' && !isMerge);
  let transformCount = 0;
  let totalBytes = 48;
  for (const seg of pathSegs) {
    totalBytes += utf8ByteLength(seg) + 1;
  }
  const addBytes = (n: number): void => {
    totalBytes += n;
    if (checkDocumentSize && totalBytes > MAX_DOCUMENT_BYTES) {
      throw new Error('Document size exceeds maximum allowed size of 1048576 bytes.');
    }
  };
  const isUpdate = method === 'update' && !isMerge;
  const checkValue = (v: unknown, mapDepth: number): void => {
    if (typeof v === 'string') {
      const len = utf8ByteLength(v);
      if (len > MAX_VALUE_BYTES) {
        throw new Error('The value of property is longer than 1048487 bytes.');
      }
      addBytes(len + 1);
      return;
    }
    if (v === null || v === undefined || typeof v === 'boolean') {
      addBytes(1);
      return;
    }
    if (typeof v === 'number' || typeof v === 'bigint') {
      addBytes(8);
      return;
    }
    if (typeof v !== 'object') return;
    const registeredRef = registeredReferenceQueryValue(v);
    if (registeredRef !== undefined) {
      let refBytes = 16;
      for (const seg of registeredRef.path.split('/')) refBytes += utf8ByteLength(seg) + 1;
      addBytes(refBytes);
      return;
    }
    if (v instanceof Date) {
      addBytes(8);
      return;
    }
    if (Array.isArray(v)) {
      for (const el of v) checkValue(el, mapDepth);
      return;
    }
    const rec = v as Record<string, unknown>;
    if (!isUnescapedUserMap(v)) {
      if (isFieldTransformSentinel(rec)) {
        transformCount += 1;
        if (transformCount > MAX_FIELD_TRANSFORMS) {
          throw new Error('cannot have more than 500 field transforms on a single document');
        }
        if ((rec.__type === 'arrayUnion' || rec.__type === 'arrayRemove') && Array.isArray(rec.values)) {
          for (const el of rec.values) checkValue(el, mapDepth);
        } else {
          addBytes(8);
        }
        return;
      }
      if (rec.__type === 'deleteField') return;
      if (typeof rec.toUint8Array === 'function') {
        const bytesLen = (rec as { toUint8Array(): Uint8Array }).toUint8Array().byteLength;
        if (bytesLen > MAX_VALUE_BYTES) {
          throw new Error('The value of property is longer than 1048487 bytes.');
        }
        addBytes(bytesLen);
        return;
      }
      if (rec.data instanceof Uint8Array) {
        if (rec.data.byteLength > MAX_VALUE_BYTES) {
          throw new Error('The value of property is longer than 1048487 bytes.');
        }
        addBytes(rec.data.byteLength);
        return;
      }
    }
    if (!isPlainObject(v)) {
      // Rules/SDK timestamp, geopoint, reference, vector wrappers etc.
      const arr = Array.isArray(rec.value) ? rec.value : (Array.isArray(rec._values) ? rec._values : undefined);
      if (arr !== undefined) {
        addBytes(32 + arr.length * 8);
      } else if (typeof rec.path === 'string') {
        let refBytes = 16;
        for (const seg of rec.path.split('/')) refBytes += utf8ByteLength(seg) + 1;
        addBytes(refBytes);
      } else {
        addBytes(8);
      }
      return;
    }
    const nextDepth = mapDepth + 1;
    if (nextDepth > MAX_SERVER_MAP_DEPTH) {
      throw new Error('Property contains an invalid nested entity.');
    }
    for (const [k, child] of Object.entries(v)) {
      const keyBytes = utf8ByteLength(k);
      if (keyBytes > MAX_NAME_BYTES) {
        throw new Error('The property.name is longer than 1500 bytes.');
      }
      addBytes(keyBytes + 1);
      checkValue(child, nextDepth);
    }
  };

  for (const [key, value] of Object.entries(rawData)) {
    const segments = isUpdate ? fieldPathKeySegments(key) : [key];
    for (const seg of segments) {
      const segBytes = utf8ByteLength(seg);
      if (segBytes > MAX_NAME_BYTES) {
        throw new Error('The property.name is longer than 1500 bytes.');
      }
      addBytes(segBytes + 1);
    }
    const baseDepth = Math.max(0, segments.length - 1);
    if (baseDepth > MAX_SERVER_MAP_DEPTH) {
      throw new Error('Property contains an invalid nested entity.');
    }
    checkValue(value, baseDepth);
  }
}

function defineOwnField(target: DocumentData, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * Resolve a full document tree. Walks each top-level field with the
 * resolver, returning a new object — never mutates input.
 */
export function resolveValueTree(
  data: DocumentData,
  ctx: Omit<ResolveContext, 'fieldPath' | 'fieldSegments'>,
): DocumentData {
  const out: DocumentData = {};
  // An update's top-level keys are encoded field paths; every other
  // write's top-level keys are literal field names.
  const isUpdate = ctx.method === 'update';
  for (const [key, value] of Object.entries(data)) {
    const fieldSegments = isUpdate ? fieldPathKeySegments(key) : [key];
    defineOwnField(out, key, resolveValue(value, { ...ctx, fieldPath: key, fieldSegments }));
  }
  copyUnescapedUserMapTag(data, out);
  if (Object.hasOwn(out, 'type') && out.type === 'pyric/map/1.0') {
    stampUnescapedUserMap(out);
  }
  return out;
}

/**
 * Resolve a single value. Exported for converter unit tests; production
 * code should call {@link resolveValueTree}.
 */
export function resolveValue(value: unknown, ctx: ResolveContext): unknown {
  // First pass: offer the value to every converter in registration order.
  for (const c of converters) {
    const replaced = c.convert(value, ctx);
    if (replaced !== KEEP) return replaced;
  }

  // No converter claimed it. Descend into containers; pass through everything else.
  if (Array.isArray(value)) {
    return value.map((v, i) =>
      resolveValue(v, { ...ctx, fieldPath: `${ctx.fieldPath}[${i}]`, fieldSegments: [...ctx.fieldSegments, i] }),
    );
  }
  if (isPlainObject(value)) {
    const inner: DocumentData = {};
    for (const [k, v] of Object.entries(value)) {
      const childPath = ctx.fieldPath ? `${ctx.fieldPath}.${k}` : k;
      defineOwnField(inner, k, resolveValue(v, { ...ctx, fieldPath: childPath, fieldSegments: [...ctx.fieldSegments, k] }));
    }
    copyUnescapedUserMapTag(value, inner);
    if (Object.hasOwn(inner, 'type') && inner.type === 'pyric/map/1.0') {
      stampUnescapedUserMap(inner);
    }
    return inner;
  }
  // Primitives, Dates, class instances, functions, etc. — identity.
  return value;
}

/**
 * Item 2 — split a resolved tree into "values to write" and "fields to
 * delete" by walking it for {@link DELETE_MARKER} sentinels.
 *
 * For top-level keys whose value is `DELETE_MARKER`, the key is removed
 * from `writes` and added to `deletedKeys`. For nested occurrences, the
 * marker is stripped from its containing object so it never lands in
 * storage. Arrays are not a Firestore-idiomatic place for deleteField,
 * but for safety any nested marker inside an array is dropped (the
 * array is rebuilt without the deleted element to avoid leaving a
 * symbol in the wire payload).
 *
 * Idempotency: a tree that has already been partitioned contains no
 * markers, so this is a no-op on its own output. Both
 * `LocalEnvironment.execute` (for rule visibility) and `LocalState.write`
 * call this; the second call sees nothing to do.
 *
 * Note: this top-level partition backs the `create` / non-merge `set`
 * paths. The `update` path is handled by `field-merge.applyUpdate`, which
 * supports dot-path deletes (`{'a.b': deleteField()}` removes the nested
 * leaf — FS-B5) and rejects a `deleteField()` nested inside a map literal
 * with `invalid-argument` (FS-B13), rather than silently destroying the
 * sibling map. `partitionDeletes` itself only sees top-level markers and
 * strips any nested ones it encounters.
 */
export function partitionDeletes(
  data: DocumentData,
): { writes: DocumentData; deletedKeys: string[] } {
  const writes: DocumentData = {};
  const deletedKeys: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (value === DELETE_MARKER) {
      deletedKeys.push(key);
      continue;
    }
    defineOwnField(writes, key, stripMarkers(value));
  }
  return { writes: copyUnescapedUserMapTag(data, writes), deletedKeys };
}

export function stripMarkers(value: unknown): unknown {
  if (value === DELETE_MARKER) return undefined;
  if (Array.isArray(value)) {
    return value.filter((v) => v !== DELETE_MARKER).map(stripMarkers);
  }
  if (isPlainObject(value)) {
    const out: DocumentData = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === DELETE_MARKER) continue;
      defineOwnField(out, k, stripMarkers(v));
    }
    return copyUnescapedUserMapTag(value, out);
  }
  return value;
}

/**
 * Register every converter the simulator ships with. Called by
 * {@link LocalEnvironment} on construction; safe to call multiple times
 * (each `registerConverter` is idempotent on name). Items 1+ extend this
 * function as their converters land.
 *
 * Converter ordering note: order matters for first-wins claiming. Items
 * 2-5 must register their sentinel/wrapper converters BEFORE the generic
 * plain-object descent kicks in — but converters never compete with each
 * other in practice (they each detect a distinct shape).
 */
export function registerDefaultConverters(): void {
  // Item 1: Date → Timestamp + serverTimestamp sentinel resolution.
  registerConverter(dateConverter);
  registerConverter(serverTimestampConverter);
  // FS-B4: a user-written compat / firebase Timestamp → rules-internal
  // Timestamp, so it passes `is timestamp` and shares storage shape with
  // serverTimestamp()/Date-resolved timestamps (unified comparability).
  registerConverter(userTimestampConverter);
  // Item 2: FieldValue sentinels (increment, maximum/minimum, arrayUnion/Remove, deleteField).
  registerConverter(incrementConverter);
  registerConverter(maximumConverter);
  registerConverter(minimumConverter);
  registerConverter(arrayUnionConverter);
  registerConverter(arrayRemoveConverter);
  registerConverter(deleteFieldConverter);
  // Item 3: admin SDK DocumentReference → Reference wrapper.
  registerConverter(documentReferenceConverter);
  // Item 5: admin SDK VectorValue → Vector wrapper.
  registerConverter(vectorValueConverter);
  // Item 6: firebase/firestore Bytes + GeoPoint → rules-wrapper Bytes/LatLng.
  // Lets `Bytes` / `GeoPoint` written via the modular SDK round-trip
  // through the sandbox as proper instances (closes #109 + #110).
  registerConverter(bytesConverter);
  registerConverter(geoPointConverter);
}
