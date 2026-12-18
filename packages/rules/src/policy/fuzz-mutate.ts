// Safe seed cloning, value-pool construction, and deterministic single-step seed mutation.
// Strictly isomorphic: pure ECMAScript, zero Node-only imports, zero zod imports.
import type { InferredShape, PolicyFuzzHints } from './fuzz-infer.js';
import { pick, type ValuePools } from './fuzz-schema.js';
import type { Transition } from './index.js';
import { defineSafeProperty, FORBIDDEN_PATH_KEYS } from './prove-helpers.js';

const DEFAULT_ID_POOL: readonly string[] = ['u1', 'u2', 'u3', 'i1', 'i2', 'i3'];
const DEFAULT_INT_POOL: readonly number[] = [-1, 0, 1, 2, 3];
const MAX_SEED_DEPTH = 16;
const MAX_SEED_NODES = 512;
const MAX_SEED_STRING_LEN = 1024;
const MAX_POOL_STRINGS = 96;
const MAX_POOL_INTS = 160;
const UNCLONEABLE = Symbol('uncloneable');

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function safeCloneValue(value: unknown, depth: number, state: { nodes: number; seen: Set<object> }): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : UNCLONEABLE;
  if (typeof value === 'string') return value.length <= MAX_SEED_STRING_LEN ? value : UNCLONEABLE;
  if (typeof value !== 'object' || depth > MAX_SEED_DEPTH) return UNCLONEABLE;
  if (state.seen.has(value) || ++state.nodes > MAX_SEED_NODES) return UNCLONEABLE;

  state.seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        const desc = Object.getOwnPropertyDescriptor(value, i);
        if (!desc || !('value' in desc)) return UNCLONEABLE;
        const cloned = safeCloneValue(desc.value, depth + 1, state);
        if (cloned === UNCLONEABLE) return UNCLONEABLE;
        out.push(cloned);
      }
      return out;
    }
    if (!isPlainObject(value)) return UNCLONEABLE;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_PATH_KEYS.has(key)) continue;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !('value' in desc)) return UNCLONEABLE;
      if (desc.value === undefined) continue;
      const cloned = safeCloneValue(desc.value, depth + 1, state);
      if (cloned === UNCLONEABLE) return UNCLONEABLE;
      defineSafeProperty(out, key, cloned);
    }
    return out;
  } finally {
    state.seen.delete(value);
  }
}

/** Deep-clone a plain JSON-like value without invoking getters or copying forbidden prototype keys. */
export function clonePlain<T>(value: T): T | undefined {
  const res = safeCloneValue(value, 0, { nodes: 0, seen: new Set() });
  return res === UNCLONEABLE ? undefined : (res as T);
}

function harvestSeedValues(value: unknown, strings: Set<string>, ints: Set<number>): void {
  if (typeof value === 'string') {
    if (value.length <= 128 && strings.size < MAX_POOL_STRINGS) strings.add(value);
  } else if (typeof value === 'number' && Number.isSafeInteger(value)) {
    for (const c of [value - 1, value, value + 1]) {
      if (ints.size < MAX_POOL_INTS && Number.isSafeInteger(c)) ints.add(c === 0 ? 0 : c);
    }
  } else if (Array.isArray(value)) {
    for (const el of value) harvestSeedValues(el, strings, ints);
  } else if (isPlainObject(value)) {
    for (const k of Object.keys(value)) harvestSeedValues(value[k], strings, ints);
  }
}

export function buildValuePools(hints: PolicyFuzzHints, extraValues: readonly unknown[]): ValuePools {
  const strings = new Set<string>(hints.strings);
  const ints = new Set<number>(hints.ints);
  for (const v of extraValues) harvestSeedValues(v, strings, ints);
  for (const s of DEFAULT_ID_POOL) if (strings.size < MAX_POOL_STRINGS) strings.add(s);
  for (const n of DEFAULT_INT_POOL) if (ints.size < MAX_POOL_INTS) ints.add(n);
  const allStrings = [...strings];
  const nonEmptyStrings = allStrings.filter((s) => s.length > 0);
  if (nonEmptyStrings.length === 0) nonEmptyStrings.push('u1', 'u2', 'i1');
  return {
    strings: allStrings.includes('') ? allStrings : [...allStrings, ''],
    nonEmptyStrings,
    ints: [...ints],
    floats: hints.floats.length > 0 ? [...hints.floats] : [0.5, 1.5, -0.5, 2.25],
  };
}

export function orderSeeds<T>(items: readonly { value: T; passed: boolean; positive: boolean }[]): T[] {
  const pos: T[] = [];
  const pass: T[] = [];
  const other: T[] = [];
  for (const it of items) {
    if (it.passed && it.positive) pos.push(it.value);
    else if (it.passed) pass.push(it.value);
    else other.push(it.value);
  }
  return pos.length > 0 || pass.length > 0 ? [...pos, ...pass] : other;
}

type MutationSite =
  | { kind: 'prop'; obj: Record<string, unknown>; key: string; value: unknown }
  | { kind: 'elem'; arr: unknown[]; index: number; value: unknown }
  | { kind: 'array'; arr: unknown[]; sibling?: unknown[]; itemShape?: InferredShape }
  | { kind: 'object'; obj: Record<string, unknown> };

function collectSites(
  value: unknown,
  sites: MutationSite[],
  shape: InferredShape | undefined,
  sibling: unknown,
  depth: number,
): void {
  if (depth > 8) return;
  if (Array.isArray(value)) {
    sites.push({ kind: 'array', arr: value, sibling: Array.isArray(sibling) ? sibling : undefined, itemShape: shape?.item });
    for (let i = 0; i < value.length; i++) {
      const el = value[i];
      if (typeof el === 'string' || typeof el === 'number' || typeof el === 'boolean') {
        sites.push({ kind: 'elem', arr: value, index: i, value: el });
      } else {
        collectSites(el, sites, shape?.item, undefined, depth + 1);
      }
    }
  } else if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length > 0) sites.push({ kind: 'object', obj: value });
    const sibObj = isPlainObject(sibling) ? sibling : undefined;
    for (const key of keys) {
      if (FORBIDDEN_PATH_KEYS.has(key)) continue;
      const v = value[key];
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        sites.push({ kind: 'prop', obj: value, key, value: v });
      } else {
        const nextSib = sibObj && Object.hasOwn(sibObj, key) ? sibObj[key] : undefined;
        collectSites(v, sites, shape?.fields.get(key), nextSib, depth + 1);
      }
    }
  }
}

function mutateScalar(value: unknown, pools: ValuePools, next: () => number): unknown {
  if (typeof value === 'boolean') return !value;
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value)) {
      const cand = value + pick([-1, 0, 1] as const, next);
      return Number.isSafeInteger(cand) ? (cand === 0 ? 0 : cand) : value;
    }
    return value + pick([-1, -0.5, 0, 0.5, 1] as const, next);
  }
  if (typeof value === 'string') return pick(next() < 0.85 ? pools.nonEmptyStrings : pools.strings, next);
  return value;
}

function synthesizeArrayItem(
  arr: unknown[],
  sibling: unknown[] | undefined,
  itemShape: InferredShape | undefined,
  pools: ValuePools,
  next: () => number,
  genShape: (shape: InferredShape) => unknown,
): unknown {
  const donor = arr.length > 0 ? arr : sibling && sibling.length > 0 ? sibling : undefined;
  if (donor && next() < 0.75) {
    const cloned = clonePlain(pick(donor, next));
    if (isPlainObject(cloned)) {
      const keys = Object.keys(cloned);
      if (keys.length > 0 && next() < 0.6) {
        const k = pick(keys, next);
        defineSafeProperty(cloned, k, mutateScalar(cloned[k], pools, next));
      }
      return cloned;
    }
    if (cloned !== undefined) return cloned;
  }
  return itemShape ? genShape(itemShape) : pick(pools.ints, next);
}

function applySingleSiteMutation(
  sites: readonly MutationSite[],
  pools: ValuePools,
  next: () => number,
  genShape: (shape: InferredShape) => unknown,
): void {
  if (sites.length === 0) return;
  const site = pick(sites, next);
  if (site.kind === 'prop') {
    defineSafeProperty(site.obj, site.key, mutateScalar(site.value, pools, next));
  } else if (site.kind === 'elem') {
    site.arr[site.index] = mutateScalar(site.value, pools, next);
  } else if (site.kind === 'object') {
    const keys = Object.keys(site.obj);
    if (keys.length > 0) delete site.obj[pick(keys, next)];
  } else {
    const op = site.arr.length === 0 ? 0 : Math.floor(next() * 3);
    if (op === 0 && site.arr.length < 16) {
      site.arr.push(synthesizeArrayItem(site.arr, site.sibling, site.itemShape, pools, next, genShape));
    } else if (op === 1 && site.arr.length > 0 && site.arr.length < 16) {
      const dup = clonePlain(pick(site.arr, next));
      if (dup !== undefined) site.arr.push(dup);
    } else if (site.arr.length > 0) {
      site.arr.splice(Math.floor(next() * site.arr.length), 1);
    }
  }
}

export function mutateTransition(
  seed: Transition,
  hints: PolicyFuzzHints,
  pools: ValuePools,
  next: () => number,
  genShape: (shape: InferredShape) => unknown,
): Transition {
  const copy = clonePlain(seed) ?? { before: {}, after: {}, input: {} };
  if (isPlainObject(copy.before) && isPlainObject(copy.after) && next() < 0.3) {
    const afterObj = copy.after;
    const shared = Object.keys(copy.before).filter((k) => !FORBIDDEN_PATH_KEYS.has(k) && Object.hasOwn(afterObj, k));
    if (shared.length > 0) {
      const key = pick(shared, next);
      const bv = copy.before[key];
      const av = afterObj[key];
      if (typeof bv === 'number' && Number.isSafeInteger(bv)) {
        const cand = bv + pick([-1, 0, 1, 2] as const, next);
        if (Number.isSafeInteger(cand)) {
          defineSafeProperty(afterObj, key, cand === 0 ? 0 : cand);
          return copy;
        }
      } else if (Array.isArray(bv)) {
        const nextArr = clonePlain(bv) ?? [];
        const delta = pick([-1, 0, 1] as const, next);
        if (delta === -1 && nextArr.length > 0) nextArr.pop();
        else if (delta === 1 && nextArr.length < 16) {
          const itemShape = hints.transitionRoots.after.fields.get(key)?.item ?? hints.transitionRoots.before.fields.get(key)?.item;
          nextArr.push(synthesizeArrayItem(nextArr, Array.isArray(av) ? av : undefined, itemShape, pools, next, genShape));
        }
        defineSafeProperty(afterObj, key, nextArr);
        return copy;
      }
    }
  }
  const sites: MutationSite[] = [];
  collectSites(copy.before, sites, hints.transitionRoots.before, copy.after, 0);
  collectSites(copy.after, sites, hints.transitionRoots.after, copy.before, 0);
  collectSites(copy.input, sites, hints.transitionRoots.input, undefined, 0);
  applySingleSiteMutation(sites, pools, next, genShape);
  return copy;
}

export function mutateArgs(
  seed: readonly unknown[],
  paramShapes: readonly InferredShape[],
  pools: ValuePools,
  next: () => number,
  genShape: (shape: InferredShape) => unknown,
): unknown[] {
  const copy = clonePlain([...seed]) ?? [];
  const sites: MutationSite[] = [];
  for (let i = 0; i < copy.length; i++) {
    const v = copy[i];
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      sites.push({ kind: 'elem', arr: copy, index: i, value: v });
    } else {
      collectSites(v, sites, paramShapes[i], undefined, 0);
    }
  }
  applySingleSiteMutation(sites, pools, next, genShape);
  return copy;
}

export function stripNegZero(value: unknown): unknown {
  if (typeof value === 'number') return Object.is(value, -0) ? 0 : value;
  if (Array.isArray(value)) return value.map(stripNegZero);
  if (isPlainObject(value)) {
    for (const k of Object.keys(value)) defineSafeProperty(value, k, stripNegZero(value[k]));
  }
  return value;
}
