/**
 * Pure claim-cloning and rules-token projection helpers extracted from
 * `sandbox-backend.ts`.
 */
import { rulesTokenFromIdToken } from '@pyric/rules/internal/auth';
import type { IdTokenResult } from '../types.js';

function emptyClaimRecord(source: object): Record<string, unknown> {
  if (Object.getPrototypeOf(source) === null) {
    return Object.create(null) as Record<string, unknown>;
  }
  return {};
}

function isDateClaim(value: object): value is Date {
  return value instanceof Date || Object.prototype.toString.call(value) === '[object Date]';
}

function isUint8ArrayClaim(value: object): value is Uint8Array {
  return value instanceof Uint8Array || Object.prototype.toString.call(value) === '[object Uint8Array]';
}

/**
 * Deep-clone claim and token structures into realm-local plain values so
 * cross-realm inputs or host globals never leak foreign-prototype objects into
 * rules token normalization or alias caller-held claim objects.
 */
export function cloneClaimData<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    typeof value === 'string' ||
    typeof value === 'bigint'
  ) {
    return value;
  }
  if (typeof value !== 'object') {
    return value;
  }
  const obj: object = value;
  if (seen.has(obj)) {
    return seen.get(obj) as T;
  }
  if (isDateClaim(obj)) {
    const copy = new Date(Date.prototype.getTime.call(obj));
    seen.set(obj, copy);
    return copy as T;
  }
  if (isUint8ArrayClaim(obj)) {
    const copy = new Uint8Array(obj);
    seen.set(obj, copy);
    return copy as T;
  }
  if (Array.isArray(obj)) {
    const copy: unknown[] = [];
    seen.set(obj, copy);
    for (const item of obj) {
      copy.push(cloneClaimData(item, seen));
    }
    return copy as T;
  }
  const copy = emptyClaimRecord(obj);
  seen.set(obj, copy);
  for (const [key, entry] of Object.entries(obj)) {
    Object.defineProperty(copy, key, {
      value: cloneClaimData(entry, seen),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy as T;
}

/**
 * The claims rules see on `auth.token` for a signed-in data context: the
 * minted ID token's claim set with the JWT registered claims.
 */
export function rulesTokenClaims(minted: IdTokenResult): Record<string, unknown> {
  return cloneClaimData(rulesTokenFromIdToken(minted.claims));
}
