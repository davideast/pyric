// Deterministic mixed-budget fuzz generator combining schema, IR hints, seed mutation, and adversarial cases.
// Strictly isomorphic: pure ECMAScript, zero Node-only imports, zero zod imports.
import type { CheckedPolicyIR } from './check.js';
import {
  inferPolicyFuzzHints,
  type InferredKind,
  type InferredShape,
  type PolicyFuzzHints,
} from './fuzz-infer.js';
import {
  buildValuePools,
  clonePlain,
  isPlainObject,
  mutateArgs,
  mutateTransition,
  orderSeeds,
  stripNegZero,
} from './fuzz-mutate.js';
import {
  generateFromSchema,
  lookupSchemaPath,
  MAX_GEN_DEPTH,
  pick,
  randomIntInRange,
  type ProvePolicySchema,
  type ValuePools,
} from './fuzz-schema.js';
import type { Transition } from './index.js';
import {
  defineSafeProperty,
  FORBIDDEN_PATH_KEYS,
  generateTransitionCase,
  randomScalar,
  setNestedPath,
} from './prove-helpers.js';

export interface TransitionSeedInput {
  transition: Transition;
  passed: boolean;
  allowed: boolean;
}

export interface FunctionSeedInput {
  functionName: string;
  args: readonly unknown[];
  passed: boolean;
  returnedOk: boolean;
}

interface PolicyFuzzGenerator {
  nextTransition(caseIndex: number): Transition;
  nextArgs(fnName: string, paramCount: number, perExportIndex: number, skipNegZero: boolean): unknown[];
}

function chooseInferredKind(shape: InferredShape, next: () => number): InferredKind {
  if (shape.fields.size > 0 && !shape.kinds.has('array')) return 'object';
  if (shape.item && !shape.kinds.has('object')) return 'array';
  const nonNull = [...shape.kinds].filter((k) => k !== 'null');
  if (nonNull.length > 0) {
    if (shape.kinds.has('null') && next() < 0.12) return 'null';
    const refined = nonNull.length > 1 ? nonNull.filter((k) => k !== 'number') : nonNull;
    return pick(refined.length > 0 ? refined : nonNull, next);
  }
  if (shape.kinds.has('null')) return next() < 0.5 ? 'null' : 'string';
  if (shape.sized) return pick(['string', 'array', 'object'] as const, next);
  return pick(['string', 'int', 'boolean'] as const, next);
}

function buildGroupPool(shape: InferredShape, pools: ValuePools, next: () => number): unknown[] {
  const kind = chooseInferredKind(shape, next);
  const local = [...shape.literals];
  if (kind === 'string') {
    const out: string[] = [];
    for (const v of local) if (typeof v === 'string' && (!shape.nonEmpty || v.length > 0)) out.push(v);
    for (const s of ['id1', 'id2', 'id3']) if (!out.includes(s)) out.push(s);
    if (pools.nonEmptyStrings.length > 0 && out.length < 4) {
      const extra = pick(pools.nonEmptyStrings, next);
      if (!out.includes(extra)) out.push(extra);
    }
    return out.slice(0, 4);
  }
  if (kind === 'int' || kind === 'number') {
    const out: number[] = [];
    for (const v of local) if (typeof v === 'number' && Number.isSafeInteger(v)) out.push(v);
    for (const n of [0, 1, 2]) if (!out.includes(n)) out.push(n);
    return out.slice(0, 4);
  }
  if (kind === 'float') return [0.5, 1.5, 2.5];
  if (kind === 'boolean') return [true, false];
  return ['id1', 'id2', 'id3'];
}

function generateFromShape(
  shape: InferredShape,
  pools: ValuePools,
  groupPools: Map<number, unknown[]>,
  next: () => number,
  depth: number,
): unknown {
  if (depth >= MAX_GEN_DEPTH) return null;
  if (shape.eqGroup !== undefined && shape.fields.size === 0 && !shape.item) {
    let gPool = groupPools.get(shape.eqGroup);
    if (!gPool) {
      gPool = buildGroupPool(shape, pools, next);
      groupPools.set(shape.eqGroup, gPool);
    }
    if (shape.nonEmpty && shape.kinds.has('string') && next() < 0.08) return '';
    if (next() < 0.85) return pick(gPool, next);
  }

  const kind = chooseInferredKind(shape, next);
  if (shape.literals.size > 0 && kind !== 'array' && kind !== 'object' && next() < 0.5) {
    const matching = [...shape.literals].filter((v) => {
      if (kind === 'string') return typeof v === 'string' && (!shape.nonEmpty || v.length > 0 || next() < 0.15);
      if (kind === 'int') return typeof v === 'number' && Number.isSafeInteger(v);
      if (kind === 'float') return typeof v === 'number' && !Number.isInteger(v);
      if (kind === 'number') return typeof v === 'number';
      if (kind === 'boolean') return typeof v === 'boolean';
      return v === null;
    });
    if (matching.length > 0) return pick(matching, next);
  }

  switch (kind) {
    case 'null':
      return null;
    case 'boolean':
      return next() < 0.5;
    case 'string':
      return shape.nonEmpty ? (next() < 0.88 ? pick(pools.nonEmptyStrings, next) : '') : pick(pools.strings, next);
    case 'int':
      return next() < 0.65 ? pick(pools.ints, next) : randomIntInRange(-5, 15, next);
    case 'float':
      return next() < 0.6 ? pick(pools.floats, next) : Math.floor(next() * 10 - 3) + 0.5;
    case 'number':
      if (next() < 0.7) return next() < 0.65 ? pick(pools.ints, next) : randomIntInRange(-5, 15, next);
      return pick(pools.floats, next);
    case 'array': {
      const limit = shape.maxItems !== undefined ? Math.min(shape.maxItems, 6) : 5;
      let len: number;
      if (shape.sizeTargets.size > 0 && next() < 0.5) {
        const valid = [...shape.sizeTargets].filter((n) => shape.maxItems === undefined || n <= shape.maxItems);
        len = valid.length > 0 ? pick(valid, next) : randomIntInRange(0, limit, next);
      } else {
        const lo = shape.nonEmpty && limit >= 1 && next() < 0.85 ? 1 : 0;
        len = randomIntInRange(lo, limit, next);
      }
      const out: unknown[] = [];
      for (let i = 0; i < len; i++) {
        out.push(shape.item ? generateFromShape(shape.item, pools, groupPools, next, depth + 1) : pick(pools.ints, next));
      }
      return out;
    }
    case 'object': {
      const out: Record<string, unknown> = {};
      for (const [key, child] of shape.fields) {
        if (FORBIDDEN_PATH_KEYS.has(key)) continue;
        defineSafeProperty(out, key, generateFromShape(child, pools, groupPools, next, depth + 1));
      }
      return out;
    }
  }
}

function readPath(roots: Transition, path: string): { ok: boolean; value: unknown } {
  const [root, ...rest] = path.split('.');
  if (root !== 'before' && root !== 'after' && root !== 'input') return { ok: false, value: undefined };
  let cur: unknown = roots[root];
  for (const seg of rest) {
    if (FORBIDDEN_PATH_KEYS.has(seg) || !isPlainObject(cur) || !Object.hasOwn(cur, seg)) {
      return { ok: false, value: undefined };
    }
    cur = cur[seg];
  }
  return { ok: true, value: cur };
}

function lookupShapePath(shape: InferredShape, segments: readonly string[]): InferredShape | undefined {
  let cur: InferredShape | undefined = shape;
  for (const seg of segments) cur = cur?.fields.get(seg);
  return cur;
}

function applyTransitionDeltas(
  t: Transition,
  hints: PolicyFuzzHints,
  schema: ProvePolicySchema | undefined,
  pools: ValuePools,
  groupPools: Map<number, unknown[]>,
  next: () => number,
): void {
  if (!isPlainObject(t.after)) return;
  for (const hint of hints.sizeDeltas) {
    if (next() >= 0.6) continue;
    const src = readPath(t, hint.source);
    if (!src.ok || !Array.isArray(src.value)) continue;
    const targetLen = src.value.length + hint.delta;
    if (targetLen < 0 || targetLen > 16) continue;
    const rest = hint.target.split('.').slice(1);
    const fieldSchema = lookupSchemaPath(schema?.after, rest);
    if (schema?.after && (!fieldSchema || fieldSchema.type !== 'array')) continue;
    if (fieldSchema?.type === 'array') {
      if (fieldSchema.minItems !== undefined && targetLen < fieldSchema.minItems) continue;
      if (fieldSchema.maxItems !== undefined && targetLen > fieldSchema.maxItems) continue;
    }
    const base: unknown[] = fieldSchema?.type === 'array' ? [] : (clonePlain(src.value.slice(0, targetLen)) ?? []);
    const fieldShape = lookupShapePath(hints.transitionRoots.after, rest);
    while (base.length < targetLen) {
      if (fieldSchema?.type === 'array') base.push(generateFromSchema(fieldSchema.items, pools, next, 1));
      else if (fieldShape?.item) base.push(generateFromShape(fieldShape.item, pools, groupPools, next, 1));
      else base.push(pick(pools.ints, next));
    }
    setNestedPath(t.after, rest, base);
  }
  for (const hint of hints.valueDeltas) {
    if (next() >= 0.6) continue;
    const src = readPath(t, hint.source);
    if (!src.ok) continue;
    const rest = hint.target.split('.').slice(1);
    const fieldSchema = lookupSchemaPath(schema?.after, rest);
    if (hint.delta === 0) {
      if (schema?.after) continue;
      const cloned = clonePlain(src.value);
      if (cloned !== undefined) setNestedPath(t.after, rest, cloned);
      continue;
    }
    if (typeof src.value !== 'number' || !Number.isSafeInteger(src.value)) continue;
    const nextVal = src.value + hint.delta;
    if (!Number.isSafeInteger(nextVal)) continue;
    if (schema?.after) {
      if (!fieldSchema || (fieldSchema.type !== 'int' && fieldSchema.type !== 'number')) continue;
      if (fieldSchema.min !== undefined && nextVal < fieldSchema.min) continue;
      if (fieldSchema.max !== undefined && nextVal > fieldSchema.max) continue;
    }
    setNestedPath(t.after, rest, nextVal);
  }
}

function chooseLane(index: number, hasSeeds: boolean, includeAdversarial: boolean): 'guided' | 'seed' | 'adversarial' {
  if (hasSeeds && includeAdversarial) {
    const slot = index % 4;
    return slot === 1 ? 'seed' : slot === 3 ? 'adversarial' : 'guided';
  }
  if (hasSeeds) return index % 2 === 1 ? 'seed' : 'guided';
  if (includeAdversarial) return index % 3 === 2 ? 'adversarial' : 'guided';
  return 'guided';
}

/** Build a deterministic mixed-budget fuzz generator backed by schema, IR hints, and scenario seeds. */
export function createPolicyFuzzGenerator(params: {
  checked: CheckedPolicyIR;
  schema?: ProvePolicySchema;
  includeAdversarial: boolean;
  next: () => number;
  transitionSeeds?: readonly TransitionSeedInput[];
  functionSeeds?: readonly FunctionSeedInput[];
}): PolicyFuzzGenerator {
  const { checked, schema, includeAdversarial, next } = params;
  const hints = inferPolicyFuzzHints(checked);
  const harvested: unknown[] = [];

  const txCandidates: Array<{ value: Transition; passed: boolean; positive: boolean }> = [];
  for (const s of params.transitionSeeds ?? []) {
    const cloned = clonePlain({
      before: s.transition.before,
      after: s.transition.after,
      input: s.transition.input === undefined ? {} : s.transition.input,
    });
    if (cloned) {
      txCandidates.push({ value: cloned, passed: s.passed, positive: s.allowed });
      harvested.push(cloned);
    }
  }
  const txSeeds = orderSeeds(txCandidates);

  const fnBuckets = new Map<string, Array<{ value: unknown[]; passed: boolean; positive: boolean }>>();
  for (const s of params.functionSeeds ?? []) {
    const cloned = clonePlain([...s.args]);
    if (!cloned) continue;
    const bucket = fnBuckets.get(s.functionName);
    const entry = { value: cloned, passed: s.passed, positive: s.returnedOk };
    if (bucket) bucket.push(entry);
    else fnBuckets.set(s.functionName, [entry]);
    harvested.push(cloned);
  }
  const fnSeeds = new Map<string, unknown[][]>();
  for (const [name, bucket] of fnBuckets) fnSeeds.set(name, orderSeeds(bucket));

  const pools = buildValuePools(hints, harvested);
  const genShape = (shape: InferredShape): unknown => generateFromShape(shape, pools, new Map(), next, 1);
  const genRoot = (root: 'before' | 'after' | 'input', groupPools: Map<number, unknown[]>): unknown => {
    const rootSchema = schema?.[root];
    return rootSchema
      ? generateFromSchema(rootSchema, pools, next, 0)
      : generateFromShape(hints.transitionRoots[root], pools, groupPools, next, 0);
  };

  return {
    nextTransition(caseIndex: number): Transition {
      const lane = chooseLane(caseIndex, txSeeds.length > 0, includeAdversarial);
      if (lane === 'adversarial') return generateTransitionCase(checked, next, true);
      if (lane === 'seed') return mutateTransition(pick(txSeeds, next), hints, pools, next, genShape);
      const groupPools = new Map<number, unknown[]>();
      const t: Transition = {
        before: genRoot('before', groupPools),
        input: genRoot('input', groupPools),
        after: genRoot('after', groupPools),
      };
      applyTransitionDeltas(t, hints, schema, pools, groupPools, next);
      return t;
    },
    nextArgs(fnName: string, paramCount: number, perExportIndex: number, skipNegZero: boolean): unknown[] {
      const seeds = (fnSeeds.get(fnName) ?? []).filter((s) => s.length === paramCount);
      const lane = chooseLane(perExportIndex, seeds.length > 0, includeAdversarial);
      const paramShapes = hints.functionParams.get(fnName) ?? [];
      let args: unknown[];
      if (lane === 'adversarial') {
        args = Array.from({ length: paramCount }, () => randomScalar(next, true));
      } else if (lane === 'seed') {
        args = mutateArgs(pick(seeds, next), paramShapes, pools, next, genShape);
      } else {
        const fnSchemas =
          schema?.functions && Object.hasOwn(schema.functions, fnName) ? schema.functions[fnName] : schema?.args;
        const groupPools = new Map<number, unknown[]>();
        args = Array.from({ length: paramCount }, (_, idx) => {
          const pSchema = fnSchemas?.[idx];
          if (pSchema) return generateFromSchema(pSchema, pools, next, 0);
          const pShape = paramShapes[idx];
          return pShape ? generateFromShape(pShape, pools, groupPools, next, 0) : randomScalar(next, false);
        });
      }
      return skipNegZero ? (stripNegZero(args) as unknown[]) : args;
    },
  };
}
