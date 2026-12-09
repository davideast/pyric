/**
 * Firestore wire values shared by browser transports and sandbox persistence.
 *
 * Declared wire encodings can escape marker-shaped maps; legacy persistence
 * retains its marker interpretation. SDK decoding restores public scalar values
 * and references owned by the receiving client. Persistence decoding retains
 * the rules wrappers used by the evaluator. Direct value
 * imports keep this module independent of the sandbox and rules engines.
 *
 * Encoding escapes ordinary maps with marker keys before they cross the wire.
 * Legacy unknown markers remain maps. Complete validation and write-intent
 * handling are still required by the wire contract.
 */
import { Bytes as RulesBytes, INT64_MAX, INT64_MIN } from '@pyric/rules/internal/wrappers';
import { Duration } from '@pyric/rules/internal/wrappers';
import { LatLng } from '@pyric/rules/internal/wrappers';
import { Path } from '@pyric/rules/internal/wrappers';
import { Reference } from '@pyric/rules/internal/wrappers';
import { Timestamp as RulesTimestamp } from '@pyric/rules/internal/wrappers';
import { Vector } from '@pyric/rules/internal/wrappers';
import { assertValidTimestampComponents, Timestamp } from '../timestamp.js';
import { Bytes } from '../bytes.js';
import { GeoPoint } from '../geo-point.js';
import { VectorValue } from '../vector-value.js';
import { FirebaseError } from '../../sandbox/internal/firebase-error.js';
import { assertEncodedDocValueDepth } from './value-depth.js';
// Sideways leaf import into the firestore surface (same character as the
// wrapper imports above): the activity value registry is a zero-dependency
// leaf owned by `firestore/sandbox/`, consumed here only to stamp trusted
// wire identities on rehydrated values. It pulls no backend code.
import {
  registerActivityValue,
  trustedWireActivityValue,
} from '../sandbox/activity-value-registry.js';
import { registerQueryValue, registeredReferenceQueryValuePath } from '../sandbox/query-value-registry.js';
export {
  registerReferenceQueryValue,
  registeredReferenceQueryValuePath,
} from '../sandbox/query-value-registry.js';
export { requireDocumentData } from './document-data.js';
export { assertEncodedDocValueDepth } from './value-depth.js';
import {
  copyUnescapedUserMapTag,
  hasCollidingFirestoreMarkerShape,
  isRegisteredFieldValueSentinel,
  isUnescapedUserMap,
} from '../sandbox/unescaped-map.js';
export {
  copyUnescapedUserMapTag,
  hasCollidingFirestoreMarkerShape,
  isRegisteredFieldValueSentinel,
  isUnescapedUserMap,
};
export {
  FieldValue,
  createArrayRemoveSentinel,
  createArrayUnionSentinel,
  createDeleteFieldSentinel,
  createIncrementSentinel,
  createMaximumSentinel,
  createMinimumSentinel,
  createServerTimestampSentinel,
} from '../field-value-sentinels.js';

export const DOC_VALUE_ENCODING = 'pyric/firestore-values/1';
export type DocValueEncoding = typeof DOC_VALUE_ENCODING;

function resolveMapEncoding(encoding: DocValueEncoding | undefined): boolean {
  const isLegacyEncoding = encoding === undefined;
  const allowsEscapedMaps = encoding === DOC_VALUE_ENCODING;
  const isUnsupportedEncoding = !isLegacyEncoding && !allowsEscapedMaps;
  if (isUnsupportedEncoding) {
    throw new FirebaseError('invalid-argument', 'Unsupported Firestore value encoding.');
  }
  return allowsEscapedMaps;
}

function encodeNumberScalar(value: number): unknown {
  if (Number.isNaN(value)) return { __type: 'number', value: 'NaN' };
  if (value === Infinity) return { __type: 'number', value: 'Infinity' };
  if (value === -Infinity) return { __type: 'number', value: '-Infinity' };
  if (Object.is(value, -0)) return { __type: 'number', value: '-0' };
  return value;
}

type EncodedAggregateValue =
  | number
  | null
  | { readonly __type: 'number'; readonly value: 'NaN' | 'Infinity' | '-Infinity' | '-0' };

/** Encode non-finite and -0 aggregate results for JSON transports; returns undefined when plain JSON suffices. */
export function encodeAggregateData(
  data: Record<string, number | null>,
): Record<string, EncodedAggregateValue> | undefined {
  let hasSpecialNumber = false;
  const encoded: Record<string, EncodedAggregateValue> = {};
  for (const [alias, value] of Object.entries(data)) {
    if (typeof value === 'number') {
      const scalar = encodeNumberScalar(value) as EncodedAggregateValue;
      if (scalar !== value) hasSpecialNumber = true;
      Object.defineProperty(encoded, alias, {
        value: scalar,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      Object.defineProperty(encoded, alias, {
        value: null,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  if (!hasSpecialNumber) return undefined;
  return encoded;
}

function decodeAggregateScalar(value: unknown): number | null {
  if (typeof value === 'number' || value === null) return value;
  const isRecord = typeof value === 'object' && value !== null;
  if (!isRecord) return null;
  const marker = value as { __type?: unknown; value?: unknown };
  if (marker.__type !== 'number') return null;
  if (marker.value === 'NaN') return Number.NaN;
  if (marker.value === 'Infinity') return Infinity;
  if (marker.value === '-Infinity') return -Infinity;
  if (marker.value === '-0') return -0;
  return null;
}

/** Restore non-finite and -0 aggregate results when an encoded sidecar accompanied a JSON reply. */
export function decodeAggregateData<T extends Record<string, number | null>>(
  data: T,
  encodedData?: Record<string, unknown>,
): T {
  if (encodedData === undefined) return data;
  const decoded: Record<string, number | null> = {};
  for (const [alias, value] of Object.entries(encodedData)) {
    Object.defineProperty(decoded, alias, {
      value: decodeAggregateScalar(value),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return decoded as T;
}

const INT64_DECIMAL_PATTERN = /^-?\d+$/;

function parseInt64MarkerValue(raw: unknown): bigint | undefined {
  if (typeof raw !== 'string' || !INT64_DECIMAL_PATTERN.test(raw)) return undefined;
  const parsed = BigInt(raw);
  if (parsed < INT64_MIN || parsed > INT64_MAX) return undefined;
  return parsed;
}

/** Encode SDK values before transport removes their class or copies their owner. */
export function encodeDocValue(value: unknown): unknown {
  if (typeof value === 'number') return encodeNumberScalar(value);
  if (typeof value === 'bigint') return { __type: 'int64', value: value.toString() };
  const isScalar = value === null || typeof value !== 'object';
  if (isScalar) return value;
  const isTimestamp = value instanceof Timestamp;
  if (isTimestamp) {
    assertValidTimestampComponents(value.seconds, value.nanoseconds);
    return value.toJSON();
  }
  const isDate = value instanceof Date;
  if (isDate) return Timestamp.fromDate(value).toJSON();
  const isBytes = value instanceof Bytes;
  if (isBytes) return value.toJSON();
  const isGeoPoint = value instanceof GeoPoint;
  if (isGeoPoint) return value.toJSON();
  const isVector = value instanceof VectorValue;
  if (isVector) return value.toJSON();
  const referencePath = registeredReferenceQueryValuePath(value);
  const isReference = referencePath !== undefined;
  if (isReference) return { __type: 'reference', path: referencePath };
  const isArray = Array.isArray(value);
  if (isArray) return value.map(encodeDocValue);
  if (isRegisteredFieldValueSentinel(value) && '__sentinel' in value) {
    const sentinel = value as { __sentinel?: unknown; n?: unknown; values?: unknown };
    if (sentinel.__sentinel === 'serverTimestamp') {
      return { __sentinel: 'serverTimestamp' };
    }
    if (sentinel.__sentinel === 'deleteField') {
      return { __sentinel: 'deleteField' };
    }
    if (
      sentinel.__sentinel === 'increment' ||
      sentinel.__sentinel === 'maximum' ||
      sentinel.__sentinel === 'minimum'
    ) {
      return { __sentinel: sentinel.__sentinel, n: encodeDocValue(sentinel.n) };
    }
    if (
      (sentinel.__sentinel === 'arrayUnion' || sentinel.__sentinel === 'arrayRemove') &&
      Array.isArray(sentinel.values)
    ) {
      return {
        __sentinel: sentinel.__sentinel,
        values: sentinel.values.map(encodeDocValue),
      };
    }
  }
  const prototype = Object.getPrototypeOf(value);
  const isPlainMap = prototype === Object.prototype || prototype === null;
  if (isPlainMap) {
    const fields: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      Object.defineProperty(fields, key, {
        value: encodeDocValue(item),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    if (hasCollidingFirestoreMarkerShape(fields)) return { type: 'pyric/map/1.0', fields };
    return fields;
  }
  return value;
}

/** A decoder's owner supplies usable references; persistence keeps rules values. */
export interface ReferenceDecoder {
  create(path: string, databaseId?: string): object;
}

interface ValueConstructors {
  bytes(value: Uint8Array): object;
  geoPoint(latitude: number, longitude: number): object;
  int64(value: bigint): bigint | number;
  reference(path: string, databaseId?: string): object;
  timestamp(seconds: number, nanoseconds: number): object;
  vector(values: readonly number[]): object;
}

const rulesValues: ValueConstructors = {
  bytes: (value) => new RulesBytes(value),
  geoPoint: (latitude, longitude) => new LatLng(latitude, longitude),
  int64: (value) => value,
  reference: (path, databaseId) => new Reference(path, databaseId),
  timestamp: (seconds, nanoseconds) => new RulesTimestamp(seconds, nanoseconds),
  vector: (values) => new Vector(values),
};

/**
 * Decode a base64url string (`-`/`_` alphabet, no padding) back into a
 * Uint8Array. Mirrors the encode path in `Bytes.toBase64` (RFC 4648 section 5).
 */
function base64UrlDecode(s: string): Uint8Array {
  const std = s.replace(/-/g, '+').replace(/_/g, '/');
  let pad = '';
  if (std.length % 4 !== 0) {
    pad = '='.repeat(4 - (std.length % 4));
  }
  const bin = atob(std + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Decode a standard base64 string (`+`/`/` alphabet, possibly `=`-padded)
 * back to a Uint8Array. Used for `firebase/firestore` Bytes which encode in
 * standard base64 (unlike pyric/rules Bytes which use base64url).
 */
function base64StdDecode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Restore persisted marker trees to rules values, including nested maps and arrays. */
export function rehydrateDocValue(value: unknown): unknown {
  return rehydrateValue(value, true, rulesValues, false);
}

/** Decode explicitly declared wire values; absent declarations retain the legacy marker contract. */
export function rehydrateEncodedDocValue(value: unknown, encoding: DocValueEncoding | undefined): unknown {
  assertEncodedDocValueDepth(value);
  const allowsEscapedMaps = resolveMapEncoding(encoding);
  return rehydrateValue(value, true, rulesValues, allowsEscapedMaps);
}

/** Decode values for an SDK owner while retaining the unary persistence decoder. */
export function decodeDocValue(value: unknown, references: ReferenceDecoder, encoding?: DocValueEncoding): unknown {
  assertEncodedDocValueDepth(value);
  const allowsEscapedMaps = resolveMapEncoding(encoding);
  return rehydrateValue(value, true, {
    bytes: (value) => Bytes.fromUint8Array(value),
    geoPoint: (latitude, longitude) => new GeoPoint(latitude, longitude),
    int64: (value) => Number(value),
    reference: (path, databaseId) => references.create(path, databaseId),
    timestamp: (seconds, nanoseconds) => new Timestamp(seconds, nanoseconds),
    vector: (values) => VectorValue.create(values.slice()),
  }, allowsEscapedMaps);
}

function optionalDatabaseId(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.length > 0) return raw;
  return undefined;
}

function rehydrateValue(value: unknown, registerRootIdentity: boolean, constructors: ValueConstructors, allowsEscapedMaps: boolean): unknown {
  const isScalar = value === null || typeof value !== 'object';
  if (isScalar) return value;
  const isArray = Array.isArray(value);
  if (isArray) {
    const hydrated = value.map((item) => rehydrateValue(item, false, constructors, allowsEscapedMaps));
    if (registerRootIdentity) {
      registerActivityValue(hydrated, trustedWireActivityValue(value));
    }
    return hydrated;
  }

  const obj = value as Record<string, unknown>;
  const withActivityIdentity = <T extends object>(hydrated: T): T => {
    if (registerRootIdentity) {
      registerActivityValue(hydrated, trustedWireActivityValue(value));
    }
    return hydrated;
  };
  const withQueryIdentity = <T extends object>(hydrated: T, snapshot: unknown): T => {
    registerQueryValue(hydrated, Object.freeze(snapshot as object), () => hydrated);
    return withActivityIdentity(hydrated);
  };

  const isVector = obj.__type__ === '__vector__' && Array.isArray(obj.value);
  if (isVector) {
    const values = Object.freeze((obj.value as number[]).slice());
    return withQueryIdentity(constructors.vector(values), { type: 'vector', values });
  }

  // pyric/rules wrapper marker form (used for IDB persistence + wire).
  const hasWrapperMarker = typeof obj.__type === 'string';
  if (hasWrapperMarker) {
    switch (obj.__type) {
      case 'timestamp': {
        if (
          Object.keys(obj).length === 3
          && Object.hasOwn(obj, 'seconds')
          && Object.hasOwn(obj, 'nanos')
        ) {
          assertValidTimestampComponents(obj.seconds, obj.nanos);
          return withQueryIdentity(
            constructors.timestamp(obj.seconds as number, obj.nanos as number),
            { type: 'timestamp', seconds: obj.seconds, nanoseconds: obj.nanos },
          );
        }
        break;
      }
      case 'bytes': {
        const bytes = base64UrlDecode(obj.base64 as string);
        return withQueryIdentity(
          constructors.bytes(bytes),
          { type: 'bytes', values: Object.freeze(Array.from(bytes)) },
        );
      }
      case 'latlng':
        return withQueryIdentity(
          constructors.geoPoint(obj.lat as number, obj.lng as number),
          { type: 'geo-point', latitude: obj.lat, longitude: obj.lng },
        );
      case 'duration':
        return withActivityIdentity(new Duration(obj.seconds as number, obj.nanos as number));
      case 'reference': {
        const parsed = new Reference(obj.path as string, optionalDatabaseId(obj.databaseId));
        const resolvedDb = parsed.databaseId !== '(default)' ? parsed.databaseId : undefined;
        return withActivityIdentity(constructors.reference(parsed.path, resolvedDb));
      }
      case 'path':
        return withActivityIdentity(new Path(obj.segments as string[]));
      case 'number':
        if (obj.value === 'NaN') return Number.NaN;
        if (obj.value === 'Infinity') return Infinity;
        if (obj.value === '-Infinity') return -Infinity;
        if (obj.value === '-0') return -0;
        break;
      case 'int64': {
        if (Object.keys(obj).length === 2 && Object.hasOwn(obj, 'value')) {
          const parsedInt64 = parseInt64MarkerValue(obj.value);
          if (parsedInt64 !== undefined) return constructors.int64(parsedInt64);
        }
        break;
      }
    }
  }

  const isEscapedMap = allowsEscapedMaps && obj.type === 'pyric/map/1.0';
  if (isEscapedMap) {
    const fields = obj.fields;
    const hasInvalidMapFields = fields === null || typeof fields !== 'object' || Array.isArray(fields);
    if (hasInvalidMapFields) throw new TypeError('Invalid encoded map fields.');
    const hydrated: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(fields)) {
      Object.defineProperty(hydrated, key, {
        value: rehydrateValue(item, false, constructors, allowsEscapedMaps),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    if (constructors === rulesValues) {
      Object.defineProperty(hydrated, Symbol.for('pyric.unescapedMap'), { value: true });
    }
    return withActivityIdentity(hydrated);
  }

  // Versioned markers distinguish SDK values from escaped user maps.
  const hasVersionedMarker = typeof obj.type === 'string';
  if (hasVersionedMarker) {
    switch (obj.type) {
      case 'firestore/timestamp/1.0': {
        // fb.Timestamp.toJSON() emits { type, seconds, nanoseconds }.
        // The rules Timestamp uses nanos (not nanoseconds) — same value.
        if (
          Object.keys(obj).length === 3
          && Object.hasOwn(obj, 'seconds')
          && Object.hasOwn(obj, 'nanoseconds')
        ) {
          assertValidTimestampComponents(obj.seconds, obj.nanoseconds);
          const seconds = obj.seconds as number;
          const nanoseconds = obj.nanoseconds as number;
          return withQueryIdentity(
            constructors.timestamp(seconds, nanoseconds),
            { type: 'timestamp', seconds, nanoseconds },
          );
        }
        break;
      }
      case 'firestore/bytes/1.0': {
        // fb.Bytes.toJSON() emits { type, bytes } where bytes is standard base64.
        const bytes = base64StdDecode(obj.bytes as string);
        return withQueryIdentity(
          constructors.bytes(bytes),
          { type: 'bytes', values: Object.freeze(Array.from(bytes)) },
        );
      }
      case 'firestore/geoPoint/1.0': {
        // fb.GeoPoint.toJSON() emits { latitude, longitude, type }.
        return withQueryIdentity(
          constructors.geoPoint(obj.latitude as number, obj.longitude as number),
          { type: 'geo-point', latitude: obj.latitude, longitude: obj.longitude },
        );
      }
      case 'firestore/vectorValue/1.0': {
        const vector = VectorValue.fromJSON(obj);
        const values = Object.freeze(vector.toArray());
        return withQueryIdentity(constructors.vector(values), { type: 'vector', values });
      }
    }
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    Object.defineProperty(out, k, {
      value: rehydrateValue(v, false, constructors, allowsEscapedMaps),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return withActivityIdentity(out);
}
