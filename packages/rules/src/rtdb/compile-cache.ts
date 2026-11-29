import { shareRtdbRuleAst } from './grammar/simulator.js';
import type { RtdbNode, RtdbRuleExpression } from './types.js';

const MAX_KEY_DEPTH = 128;
const MAX_KEY_BYTES = 512 * 1024;
const MAX_CACHE_ENTRIES = 32;
const MAX_CACHE_TOTAL_BYTES = 4 * 1024 * 1024;

interface CacheEntry {
  readonly compiled: RtdbNode;
  readonly keyBytes: number;
}

const docCache = new Map<string, CacheEntry>();
let docCacheBytes = 0;

function isPlainObjectProto(proto: unknown): boolean {
  return proto === Object.prototype || proto === null;
}

const FAILED = Symbol('failed');

/** Paired canonical cache key and detached plain snapshot captured in one pass. */
export interface RtdbDocCacheSnapshot {
  readonly key: string;
  readonly snapshot: Record<string, unknown>;
}

function matchesDataRead(target: object, key: string | number, expected: unknown): boolean {
  try {
    return Object.is((target as Record<string | number, unknown>)[key], expected);
  } catch {
    return false;
  }
}

function setPlainProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key in target) {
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

/**
 * Single-pass lossless, type-tagged, key-order-preserving canonical key AND
 * detached plain snapshot for a rules JSON document. Compiling `snapshot`
 * eliminates Proxy TOCTOU mismatches between `getOwnPropertyDescriptor` and
 * `[[Get]]`. Returns null when the document contains cycles, accessors
 * (checked without invoking getters), inconsistent Proxy reads, non-plain
 * prototypes, non-enumerable own properties, extra array properties,
 * unsupported JS types, or exceeds depth/size caps.
 */
export function snapshotAndKeyRtdbDoc(document: Record<string, unknown>): RtdbDocCacheSnapshot | null {
  if (!isPlainObjectProto(Object.getPrototypeOf(document))) return null;
  if (!Object.prototype.hasOwnProperty.call(document, 'rules')) return null;

  const parts: string[] = [];
  let size = 0;
  const visiting = new Set<object>();

  const push = (chunk: string): boolean => {
    size += chunk.length;
    if (size > MAX_KEY_BYTES) return false;
    parts.push(chunk);
    return true;
  };

  const encode = (value: unknown, depth: number): unknown => {
    if (depth > MAX_KEY_DEPTH) return FAILED;
    if (value === null) return push('N;') ? null : FAILED;
    const t = typeof value;
    if (t === 'boolean') return push(value ? 'T;' : 'F;') ? value : FAILED;
    if (t === 'string') {
      const s = value as string;
      return push(`S${s.length}:${s};`) ? s : FAILED;
    }
    if (t === 'number') {
      const n = value as number;
      return push(Object.is(n, -0) ? 'D-0;' : `D${String(n)};`) ? n : FAILED;
    }
    if (t === 'undefined') return push('U;') ? undefined : FAILED;
    if (t !== 'object') return FAILED;

    const obj = value as object;
    if (visiting.has(obj)) return FAILED;

    if (Array.isArray(obj)) {
      if (Object.getPrototypeOf(obj) !== Array.prototype) return FAILED;
      const lenDesc = Object.getOwnPropertyDescriptor(obj, 'length');
      if (lenDesc === undefined || lenDesc.get !== undefined || lenDesc.set !== undefined) return FAILED;
      const len = lenDesc.value;
      if (typeof len !== 'number' || !Number.isInteger(len) || len < 0) return FAILED;
      if (!matchesDataRead(obj, 'length', len)) return FAILED;
      // Each array slot emits at least 2 bytes (e.g. 'H;', 'N;', 'T;', 'F;', 'U;'),
      // so reject before allocating `new Array(len)` whenever holes alone exceed budget.
      if (len * 2 > MAX_KEY_BYTES - size) return FAILED;
      if (!push(`A${len}[`)) return FAILED;
      const copy = new Array<unknown>(len);
      visiting.add(obj);
      let enumCount = 0;
      for (let i = 0; i < len; i++) {
        const desc = Object.getOwnPropertyDescriptor(obj, i);
        if (desc === undefined) {
          if (!push('H;')) {
            visiting.delete(obj);
            return FAILED;
          }
          continue;
        }
        if (desc.get !== undefined || desc.set !== undefined || !desc.enumerable) {
          visiting.delete(obj);
          return FAILED;
        }
        if (!matchesDataRead(obj, i, desc.value)) {
          visiting.delete(obj);
          return FAILED;
        }
        enumCount++;
        const child = encode(desc.value, depth + 1);
        if (child === FAILED) {
          visiting.delete(obj);
          return FAILED;
        }
        copy[i] = child;
      }
      visiting.delete(obj);
      // Reject arrays carrying extra own properties (enumerable or non-enumerable).
      if (Object.getOwnPropertyNames(obj).length !== enumCount + 1) return FAILED;
      return push('];') ? copy : FAILED;
    }

    const proto = Object.getPrototypeOf(obj);
    if (!isPlainObjectProto(proto)) return FAILED;
    const keys = Object.keys(obj);
    // Reject objects with non-enumerable own properties (rules lookups read them directly).
    if (Object.getOwnPropertyNames(obj).length !== keys.length) return FAILED;
    if (!push(`${proto === null ? 'P' : 'O'}${keys.length}{`)) return FAILED;
    const copy: Record<string, unknown> = proto === null ? Object.create(null) : {};
    visiting.add(obj);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const desc = Object.getOwnPropertyDescriptor(obj, key);
      if (desc === undefined || desc.get !== undefined || desc.set !== undefined || !desc.enumerable) {
        visiting.delete(obj);
        return FAILED;
      }
      if (!matchesDataRead(obj, key, desc.value)) {
        visiting.delete(obj);
        return FAILED;
      }
      if (!push(`K${key.length}:${key}=`)) {
        visiting.delete(obj);
        return FAILED;
      }
      const child = encode(desc.value, depth + 1);
      if (child === FAILED) {
        visiting.delete(obj);
        return FAILED;
      }
      setPlainProperty(copy, key, child);
    }
    visiting.delete(obj);
    return push('};') ? copy : FAILED;
  };

  const snapshot = encode(document, 0);
  if (snapshot === FAILED || snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return null;
  }
  return { key: parts.join(''), snapshot: snapshot as Record<string, unknown> };
}

/**
 * Lossless, type-tagged, key-order-preserving canonical key for a rules JSON
 * document. Returns null when the document contains cycles, accessor
 * properties (getters/setters), inconsistent Proxy reads, non-plain prototypes,
 * unsupported JS types, or exceeds the key depth/size cap so callers bypass the
 * cache cleanly.
 */
export function canonicalRtdbDocCacheKey(document: Record<string, unknown>): string | null {
  return snapshotAndKeyRtdbDoc(document)?.key ?? null;
}

function cloneRuleExpression(rule: RtdbRuleExpression): RtdbRuleExpression {
  const cloned: RtdbRuleExpression = {
    raw: rule.raw,
    parsed: {
      raw: rule.parsed.raw,
      valid: rule.parsed.valid,
      errors: rule.parsed.errors.map((e) => ({ code: e.code, message: e.message })),
      warnings: rule.parsed.warnings.map((w) => ({ code: w.code, message: w.message })),
      referencedIdentifiers: [...rule.parsed.referencedIdentifiers],
    },
  };
  shareRtdbRuleAst(rule, cloned);
  return cloned;
}

/** Deep-clone a compiled `RtdbNode` tree while preserving shared immutable fast ASTs. */
export function cloneCompiledRtdbNode(node: RtdbNode): RtdbNode {
  const copy: RtdbNode = {
    path: node.path,
    pathVariables: [...node.pathVariables],
    children: node.children.map(cloneCompiledRtdbNode),
  };
  if (node.read !== undefined) copy.read = cloneRuleExpression(node.read);
  if (node.write !== undefined) copy.write = cloneRuleExpression(node.write);
  if (node.validate !== undefined) copy.validate = cloneRuleExpression(node.validate);
  if (node.indexOn !== undefined) copy.indexOn = [...node.indexOn];
  if (node.structure !== undefined) {
    copy.structure = node.structure.map((s) => ({
      path: s.path,
      code: s.code,
      message: s.message,
      severity: s.severity,
    }));
  }
  return copy;
}

/** Lookup a private cached compiled ruleset by canonical key, refreshing LRU order. */
export function getCachedCompiledRtdb(key: string): RtdbNode | undefined {
  const entry = docCache.get(key);
  if (entry === undefined) return undefined;
  docCache.delete(key);
  docCache.set(key, entry);
  return entry.compiled;
}

/** Store a private immutable compiled ruleset under `key` with bounded LRU eviction. */
export function setCachedCompiledRtdb(key: string, compiled: RtdbNode): void {
  const keyBytes = key.length;
  if (keyBytes > MAX_KEY_BYTES) return;
  const existing = docCache.get(key);
  if (existing !== undefined) {
    docCacheBytes -= existing.keyBytes;
    docCache.delete(key);
  }
  while (
    docCache.size > 0 &&
    (docCache.size >= MAX_CACHE_ENTRIES || docCacheBytes + keyBytes > MAX_CACHE_TOTAL_BYTES)
  ) {
    const oldestKey = docCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = docCache.get(oldestKey);
    docCache.delete(oldestKey);
    if (oldest !== undefined) docCacheBytes -= oldest.keyBytes;
  }
  docCache.set(key, { compiled, keyBytes });
  docCacheBytes += keyBytes;
}
