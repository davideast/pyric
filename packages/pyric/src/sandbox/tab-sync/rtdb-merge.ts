/**
 * Deterministic RTDB subtree merge helper for concurrent ancestor-vs-descendant
 * LWW convergence.
 *
 * When an older parent `set`/`remove`/`update` arrives AFTER a strictly newer
 * descendant write was already applied locally, overlaying the preserved
 * maximal newer descendants onto the incoming parent payload produces the
 * exact same JSON tree (including inline `.priority` / `.value` wrappers) as
 * applying the parent first and the newer descendants second.
 */

import { normalizeRtdbPath } from './clock.js';

export interface PreservedRtdbDescendant {
  readonly path: string;
  readonly value: unknown;
}

function pathSegments(normalizedPath: string): string[] {
  if (normalizedPath === '/') return [];
  return normalizedPath.slice(1).split('/');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInlineValueWrapper(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value) && Object.hasOwn(value, '.value');
}

function toMutableMap(value: unknown): Record<string, unknown> {
  if (Array.isArray(value)) {
    const out: Record<string, unknown> = {};
    for (let i = 0; i < value.length; i += 1) {
      if (value[i] !== null && value[i] !== undefined) {
        out[String(i)] = value[i];
      }
    }
    return out;
  }
  if (isInlineValueWrapper(value)) {
    // Writing a child beneath a primitive leaf replaces the leaf with a map;
    // preserve any `.priority` declared on that node.
    const out: Record<string, unknown> = {};
    if (Object.hasOwn(value, '.priority')) {
      out['.priority'] = value['.priority'];
    }
    return out;
  }
  if (isPlainRecord(value)) {
    return value;
  }
  return {};
}

function hasDataChildren(map: Record<string, unknown>): boolean {
  for (const key of Object.keys(map)) {
    if (key !== '.priority') return true;
  }
  return false;
}

function defineKey(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function deleteAtSegments(node: unknown, segs: readonly string[], idx: number): unknown {
  if (node === null || node === undefined || typeof node !== 'object' || isInlineValueWrapper(node)) {
    return node;
  }
  const map = Array.isArray(node) ? toMutableMap(node) : (node as Record<string, unknown>);
  const key = segs[idx]!;
  if (!Object.hasOwn(map, key)) {
    return node;
  }
  if (idx === segs.length - 1) {
    delete map[key];
    return hasDataChildren(map) ? map : null;
  }
  const nextChild = deleteAtSegments(map[key], segs, idx + 1);
  if (nextChild === null) {
    delete map[key];
    return hasDataChildren(map) ? map : null;
  }
  defineKey(map, key, nextChild);
  return map;
}

function setAtSegments(
  node: unknown,
  segs: readonly string[],
  idx: number,
  value: unknown,
): unknown {
  const map = toMutableMap(node);
  const key = segs[idx]!;
  if (idx === segs.length - 1) {
    defineKey(map, key, structuredClone(value));
    return map;
  }
  const nextChild = setAtSegments(
    Object.hasOwn(map, key) ? map[key] : undefined,
    segs,
    idx + 1,
    value,
  );
  defineKey(map, key, nextChild);
  return map;
}

/**
 * Overlay each preserved maximal newer descendant onto `incomingValue` rooted
 * at `basePath`. Returns the converged subtree value ready for atomic apply.
 */
export function overlayRtdbDescendants(
  basePath: string,
  incomingValue: unknown,
  preserved: readonly PreservedRtdbDescendant[],
): unknown {
  if (preserved.length === 0) return incomingValue;
  const baseSegs = pathSegments(normalizeRtdbPath(basePath));
  let result: unknown = structuredClone(incomingValue ?? null);

  for (const item of preserved) {
    const descSegs = pathSegments(normalizeRtdbPath(item.path));
    if (descSegs.length <= baseSegs.length) continue;
    const relSegs = descSegs.slice(baseSegs.length);
    if (item.value === null || item.value === undefined) {
      result = deleteAtSegments(result, relSegs, 0);
    } else {
      result = setAtSegments(result, relSegs, 0, item.value);
    }
  }
  return result;
}
