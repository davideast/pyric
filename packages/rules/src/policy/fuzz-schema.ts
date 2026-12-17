// Plain JSON-serializable fuzz input schemas and deterministic schema-driven generation.
// Strictly isomorphic: pure ECMAScript, zero Node-only imports, zero zod imports.
import { defineSafeProperty, FORBIDDEN_PATH_KEYS } from './prove-helpers.js';

/** Plain JSON-serializable descriptor guiding deterministic fuzz input generation. */
export type PolicyValueSchema =
  | { type: 'string'; minLength?: number; maxLength?: number; nullable?: boolean }
  | { type: 'int' | 'number'; min?: number; max?: number; nullable?: boolean }
  | { type: 'boolean'; nullable?: boolean }
  | { type: 'null' }
  | { type: 'enum'; values: readonly (string | number | boolean | null)[] }
  | { type: 'array'; items: PolicyValueSchema; minItems?: number; maxItems?: number; nullable?: boolean }
  | {
      type: 'object';
      properties: Record<string, PolicyValueSchema>;
      required?: readonly string[];
      nullable?: boolean;
    }
  | { type: 'union'; oneOf: readonly PolicyValueSchema[] };

/** Optional input schemas for `provePolicy` across transition, function, and module policies. */
export interface ProvePolicySchema {
  before?: PolicyValueSchema;
  after?: PolicyValueSchema;
  input?: PolicyValueSchema;
  args?: readonly PolicyValueSchema[];
  functions?: Record<string, readonly PolicyValueSchema[]>;
}

export interface ValuePools {
  strings: string[];
  nonEmptyStrings: string[];
  ints: number[];
  floats: number[];
}

const ASCII_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
export const MAX_GEN_DEPTH = 12;
const MAX_SCHEMA_STRING_LEN = 4096;
const MAX_SCHEMA_ARRAY_LEN = 64;

export function pick<T>(xs: readonly T[], next: () => number): T {
  return xs[Math.floor(next() * xs.length)]!;
}

function clampInt(raw: number | undefined, lo: number, hi: number, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.min(hi, Math.max(lo, Math.trunc(raw)));
}

function randomAscii(len: number, next: () => number): string {
  let out = '';
  for (let i = 0; i < len; i++) out += ASCII_CHARS[Math.floor(next() * ASCII_CHARS.length)]!;
  return out;
}

export function randomIntInRange(min: number, max: number, next: () => number): number {
  if (max <= min) return min;
  const span = max - min;
  if (span < Number.MAX_SAFE_INTEGER) return min + Math.floor(next() * (span + 1));
  return Math.min(max, Math.max(min, Math.trunc(min + next() * span)));
}

export function lookupSchemaPath(
  schema: PolicyValueSchema | undefined,
  segments: readonly string[],
): PolicyValueSchema | undefined {
  let cur = schema;
  for (const seg of segments) {
    if (!cur || cur.type !== 'object' || !Object.hasOwn(cur.properties, seg)) return undefined;
    cur = cur.properties[seg];
  }
  return cur;
}

/** Generate a deterministic JSON-like value conforming to `schema`, biased toward `pools`. */
export function generateFromSchema(
  schema: PolicyValueSchema,
  pools: ValuePools,
  next: () => number,
  depth = 0,
): unknown {
  if ('nullable' in schema && schema.nullable && next() < 0.15) return null;
  switch (schema.type) {
    case 'null':
      return null;
    case 'boolean':
      return next() < 0.5;
    case 'enum':
      return schema.values.length > 0 ? pick(schema.values, next) : null;
    case 'union':
      if (schema.oneOf.length === 0 || depth >= MAX_GEN_DEPTH) return null;
      return generateFromSchema(pick(schema.oneOf, next), pools, next, depth + 1);
    case 'string': {
      const minLen = clampInt(schema.minLength, 0, MAX_SCHEMA_STRING_LEN, 0);
      const maxLen = clampInt(schema.maxLength, minLen, MAX_SCHEMA_STRING_LEN, Math.max(minLen, 16));
      const candidates = pools.strings.filter((s) => s.length >= minLen && s.length <= maxLen);
      if (candidates.length > 0 && next() < 0.8) return pick(candidates, next);
      const hi = Math.min(maxLen, Math.max(minLen, 24));
      return randomAscii(randomIntInRange(minLen, hi, next), next);
    }
    case 'int': {
      const rawMin = schema.min !== undefined && Number.isFinite(schema.min) ? Math.ceil(schema.min) : -10;
      const min = Math.max(Number.MIN_SAFE_INTEGER, Math.min(Number.MAX_SAFE_INTEGER, rawMin));
      const rawMax = schema.max !== undefined && Number.isFinite(schema.max) ? Math.floor(schema.max) : Math.max(min, 20);
      const max = Math.max(min, Math.min(Number.MAX_SAFE_INTEGER, rawMax));
      const candidates = pools.ints.filter((n) => n >= min && n <= max);
      if (candidates.length > 0 && next() < 0.55) return pick(candidates, next);
      if (next() < 0.2) return next() < 0.5 ? min : max;
      return randomIntInRange(min, max, next);
    }
    case 'number': {
      const min = schema.min !== undefined && Number.isFinite(schema.min) ? schema.min : -10;
      const max = schema.max !== undefined && Number.isFinite(schema.max) ? Math.max(min, schema.max) : Math.max(min, 20);
      const r = next();
      if (r < 0.35) {
        const cands = [...pools.ints, ...pools.floats].filter((n) => n >= min && n <= max);
        if (cands.length > 0) return pick(cands, next);
      }
      if (r < 0.5) return next() < 0.5 ? min : max;
      const val = min + next() * (max - min);
      const snapped = Math.round(val * 4) / 4;
      if (Number.isFinite(snapped) && snapped >= min && snapped <= max) return snapped === 0 ? 0 : snapped;
      return Number.isFinite(val) ? val : min;
    }
    case 'array': {
      const minItems = clampInt(schema.minItems, 0, MAX_SCHEMA_ARRAY_LEN, 0);
      const maxItems = clampInt(schema.maxItems, minItems, MAX_SCHEMA_ARRAY_LEN, Math.max(minItems, 5));
      const cap = depth >= MAX_GEN_DEPTH ? Math.min(minItems, 2) : Math.min(maxItems, Math.max(minItems, 12));
      const hi = next() < 0.75 ? Math.min(cap, minItems + 5) : cap;
      const len = depth >= MAX_GEN_DEPTH ? cap : randomIntInRange(minItems, hi, next);
      const out: unknown[] = [];
      for (let i = 0; i < len; i++) out.push(generateFromSchema(schema.items, pools, next, depth + 1));
      return out;
    }
    case 'object': {
      const out: Record<string, unknown> = {};
      if (depth >= MAX_GEN_DEPTH) return out;
      const required = new Set(schema.required ?? []);
      const optionalProb = schema.required !== undefined ? 0.7 : 0.9;
      for (const key of Object.keys(schema.properties)) {
        if (FORBIDDEN_PATH_KEYS.has(key)) continue;
        if (required.has(key) || next() < optionalProb) {
          defineSafeProperty(out, key, generateFromSchema(schema.properties[key]!, pools, next, depth + 1));
        }
      }
      return out;
    }
  }
}
