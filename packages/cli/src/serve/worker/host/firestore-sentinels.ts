import {
  arrayRemove,
  arrayUnion,
  deleteField,
  increment,
  maximum,
  minimum,
  serverTimestamp,
  vector,
} from 'pyric/firestore';
import { FirebaseError } from 'pyric/app';
import {
  copyUnescapedUserMapTag,
  isUnescapedUserMap,
} from 'pyric/firestore/internal/value-codec';
import { isSentinelMarker, type SentinelMarker } from '../protocol.js';

function resolveSentinel(marker: SentinelMarker): unknown {
  switch (marker.__sentinel) {
    case 'serverTimestamp': return serverTimestamp();
    case 'increment':       return increment(marker.n);
    case 'maximum':         return maximum(marker.n);
    case 'minimum':         return minimum(marker.n);
    case 'arrayUnion':      return arrayUnion(...marker.values.map(resolveSentinels));
    case 'arrayRemove':     return arrayRemove(...marker.values.map(resolveSentinels));
    case 'deleteField':     return deleteField();
    case 'vector': {
      const isNumberList =
        Array.isArray(marker.values) &&
        marker.values.every((v) => typeof v === 'number' && Number.isFinite(v));
      if (!isNumberList) {
        throw new FirebaseError('invalid-argument', 'Vector sentinel values must be an array of finite numbers.');
      }
      return vector(marker.values as number[]);
    }
    default: {
      const name = String((marker as { __sentinel?: unknown }).__sentinel);
      throw new FirebaseError('invalid-argument', `Unsupported FieldValue sentinel: ${name}.`);
    }
  }
}

/**
 * Walk a write payload and replace every `SentinelMarker` with the
 * corresponding pyric/firestore FieldValue sentinel or VectorValue object.
 */
export function resolveSentinels(value: unknown): unknown {
  if (!isUnescapedUserMap(value) && isSentinelMarker(value)) {
    return resolveSentinel(value);
  }
  if (Array.isArray(value)) {
    return value.map(resolveSentinels);
  }
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return value;
    }
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      Object.defineProperty(out, k, {
        value: resolveSentinels(v),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return copyUnescapedUserMapTag(obj, out);
  }
  return value;
}
