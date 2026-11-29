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

/**
 * Lossless, type-tagged, key-order-preserving canonical key for a rules JSON
 * document. Returns null when the document contains cycles, accessor
 * properties (getters/setters), non-plain prototypes, unsupported JS types,
 * or exceeds the key depth/size cap so callers bypass the cache cleanly.
 */
export function canonicalRtdbDocCacheKey(document: Record<string, unknown>): string | null {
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

  const encode = (value: unknown, depth: number): boolean => {
    if (depth > MAX_KEY_DEPTH) return false;
    if (value === null) return push('N;');
    const t = typeof value;
    if (t === 'boolean') return push(value ? 'T;' : 'F;');
    if (t === 'string') {
      const s = value as string;
      return push(`S${s.length}:${s};`);
    }
    if (t === 'number') {
      const n = value as number;
      return push(Object.is(n, -0) ? 'D-0;' : `D${String(n)};`);
    }
    if (t === 'undefined') return push('U;');
    if (t !== 'object') return false;

    const obj = value as object;
    if (visiting.has(obj)) return false;

    if (Array.isArray(obj)) {
      if (Object.getPrototypeOf(obj) !== Array.prototype) return false;
      const len = obj.length;
      if (!push(`A${len}[`)) return false;
      visiting.add(obj);
      let enumCount = 0;
      for (let i = 0; i < len; i++) {
        const desc = Object.getOwnPropertyDescriptor(obj, i);
        if (desc === undefined) {
          if (!push('H;')) {
            visiting.delete(obj);
            return false;
          }
          continue;
        }
        if (desc.get !== undefined || desc.set !== undefined || !desc.enumerable) {
          visiting.delete(obj);
          return false;
        }
        enumCount++;
        if (!encode(desc.value, depth + 1)) {
          visiting.delete(obj);
          return false;
        }
      }
      visiting.delete(obj);
      // Reject arrays carrying extra own properties (enumerable or non-enumerable).
      if (Object.getOwnPropertyNames(obj).length !== enumCount + 1) return false;
      return push('];');
    }

    const proto = Object.getPrototypeOf(obj);
    if (!isPlainObjectProto(proto)) return false;
    const keys = Object.keys(obj);
    // Reject objects with non-enumerable own properties (rules lookups read them directly).
    if (Object.getOwnPropertyNames(obj).length !== keys.length) return false;
    if (!push(`${proto === null ? 'P' : 'O'}${keys.length}{`)) return false;
    visiting.add(obj);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const desc = Object.getOwnPropertyDescriptor(obj, key);
      if (desc === undefined || desc.get !== undefined || desc.set !== undefined) {
        visiting.delete(obj);
        return false;
      }
      if (!push(`K${key.length}:${key}=`) || !encode(desc.value, depth + 1)) {
        visiting.delete(obj);
        return false;
      }
    }
    visiting.delete(obj);
    return push('};');
  };

  if (!encode(document, 0)) return null;
  return parts.join('');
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
