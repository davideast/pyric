// Fact environment and pure snapshot guard analysis for RTDB predicate simplification.
import {
  printRtdbExpressionTree,
  type RtdbExpressionTree,
} from '../rtdb/grammar/expression-tree.js';

export type ScalarType = 'number' | 'string' | 'boolean';

export type PureGuard =
  | { readonly kind: 'type'; readonly snap: string; readonly scalar: ScalarType; readonly receiver: RtdbExpressionTree }
  | { readonly kind: 'exists'; readonly snap: string; readonly value: boolean; readonly receiver: RtdbExpressionTree }
  | { readonly kind: 'scalar'; readonly snap: string; readonly receiver: RtdbExpressionTree };

export interface FactEnv {
  readonly types: Map<string, ScalarType>;
  readonly exists: Map<string, boolean>;
  readonly scalars: Set<string>;
  readonly notTypes: Map<string, Set<ScalarType>>;
  readonly seenTrue: Set<string>;
  readonly seenFalse: Set<string>;
}

export function emptyEnv(): FactEnv {
  return {
    types: new Map(),
    exists: new Map(),
    scalars: new Set(),
    notTypes: new Map(),
    seenTrue: new Set(),
    seenFalse: new Set(),
  };
}

export function cloneEnv(env: FactEnv): FactEnv {
  const notTypes = new Map<string, Set<ScalarType>>();
  for (const [k, v] of env.notTypes) notTypes.set(k, new Set(v));
  return {
    types: new Map(env.types),
    exists: new Map(env.exists),
    scalars: new Set(env.scalars),
    notTypes,
    seenTrue: new Set(env.seenTrue),
    seenFalse: new Set(env.seenFalse),
  };
}

/** Iteratively flatten associative `&&` or `||` preserving strict left-to-right order. */
export function flattenOp(root: RtdbExpressionTree, op: '&&' | '||'): RtdbExpressionTree[] {
  const out: RtdbExpressionTree[] = [];
  const stack: RtdbExpressionTree[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.type === 'binary' && cur.operator === op) {
      stack.push(cur.right);
      stack.push(cur.left);
    } else {
      out.push(cur);
    }
  }
  return out;
}

/** Rebuild a flat list into a left-nested associative binary chain. */
export function rebuildOp(op: '&&' | '||', terms: readonly RtdbExpressionTree[]): RtdbExpressionTree {
  let acc = terms[0]!;
  for (let i = 1; i < terms.length; i++) {
    acc = { type: 'binary', operator: op, left: acc, right: terms[i]! };
  }
  return acc;
}

/**
 * Canonical key for a total, error-free snapshot path rooted at `data`,
 * `newData`, or `root` via literal `.child('...')` calls only. Rejects
 * `.parent()` (which throws on root) and dynamic `.child(expr)`.
 */
export function totalSnapshotKey(node: RtdbExpressionTree): string | null {
  const segments: string[] = [];
  let cur = node;
  for (;;) {
    if (cur.type === 'identifier') {
      if (cur.name !== 'data' && cur.name !== 'newData' && cur.name !== 'root') return null;
      if (segments.length === 0) return cur.name;
      segments.reverse();
      return `${cur.name}/${segments.join('/')}`;
    }
    if (
      cur.type === 'call' &&
      cur.method === 'child' &&
      cur.args.length === 1 &&
      cur.args[0]!.type === 'string'
    ) {
      const seg = cur.args[0]!.value;
      segments.push(`${seg.length}:${seg}`);
      cur = cur.receiver;
      continue;
    }
    return null;
  }
}

const BOOLEAN_METHODS = new Set([
  'exists', 'hasChild', 'hasChildren', 'isString', 'isNumber', 'isBoolean',
  'contains', 'beginsWith', 'endsWith', 'matches',
]);

const EXISTS_IMPLIED_METHODS = new Set(['hasChildren', 'isNumber', 'isString', 'isBoolean']);

/** True when `node` can only return a boolean or throw (never yield a non-boolean). */
export function isBooleanTypedExpr(node: RtdbExpressionTree): boolean {
  if (node.type === 'boolean') return true;
  if (node.type === 'unary' && node.operator === '!') return true;
  if (node.type === 'call') return BOOLEAN_METHODS.has(node.method);
  if (node.type === 'binary') {
    const op = node.operator;
    return (
      op === '&&' || op === '||' ||
      op === '==' || op === '===' || op === '!=' || op === '!==' ||
      op === '<' || op === '<=' || op === '>' || op === '>='
    );
  }
  return false;
}

/** True when `node` is a zero-arg snapshot call that requires `receiver.exists()`. */
export function isExistsImpliedCall(node: RtdbExpressionTree): boolean {
  return node.type === 'call' && node.args.length === 0 && EXISTS_IMPLIED_METHODS.has(node.method);
}

/**
 * Canonical printed key for a non-composite leaf expression. Skips `&&`/`||`
 * and boolean literals so exact-AST propagation stays linear on deep chains.
 */
export function leafExprKey(node: RtdbExpressionTree): string | null {
  if (node.type === 'boolean') return null;
  if (node.type === 'binary' && (node.operator === '&&' || node.operator === '||')) return null;
  return printRtdbExpressionTree(node);
}

function dualEqualityKey(node: RtdbExpressionTree): string | null {
  if (node.type !== 'binary') return null;
  const dual =
    node.operator === '==' ? '!=' :
    node.operator === '!=' ? '==' :
    node.operator === '===' ? '!==' :
    node.operator === '!==' ? '===' :
    null;
  if (dual === null) return null;
  return printRtdbExpressionTree({ type: 'binary', operator: dual, left: node.left, right: node.right });
}

/**
 * Record that `node` already evaluated to boolean `true` without throwing.
 * Safe for all RTDB expressions because evaluation is pure and deterministic.
 * In RTDB `!x` is `typeof x === 'boolean' ? !x : false`, so `!x === true`
 * proves `x === false` (boolean). Both `==`/`!=` and `===`/`!==` are strict
 * value comparisons returning boolean or throwing identically on invalid ops.
 */
export function recordExactTrue(env: FactEnv, node: RtdbExpressionTree): void {
  const key = leafExprKey(node);
  if (key !== null) env.seenTrue.add(key);
  const dual = dualEqualityKey(node);
  if (dual !== null) env.seenFalse.add(dual);
  if (node.type === 'unary' && node.operator === '!') {
    const innerKey = leafExprKey(node.argument);
    if (innerKey !== null) env.seenFalse.add(innerKey);
    const innerDual = dualEqualityKey(node.argument);
    if (innerDual !== null) env.seenTrue.add(innerDual);
  }
  if (isExistsImpliedCall(node) && node.type === 'call') {
    env.seenTrue.add(
      printRtdbExpressionTree({ type: 'call', receiver: node.receiver, method: 'exists', args: [] }),
    );
  }
}

/**
 * Record that `node` already evaluated to boolean `false` without throwing.
 * Does NOT infer `x === true` from `!x === false`, because RTDB evaluates
 * `!nonBool` to `false` rather than throwing.
 */
export function recordExactFalse(env: FactEnv, node: RtdbExpressionTree): void {
  const key = leafExprKey(node);
  if (key !== null) env.seenFalse.add(key);
  const dual = dualEqualityKey(node);
  if (dual !== null) env.seenTrue.add(dual);
}

export interface StaticSnapshotPath {
  readonly root: 'data' | 'newData' | 'root';
  readonly segments: readonly string[];
}

/**
 * Splits a static `data`/`newData`/`root` `.child('...')` chain into plain
 * non-dot data segments matching DataSnapshot.child() traversal. Rejects
 * `.priority`, `.value`, or any dot-prefixed key.
 */
export function staticSnapshotPath(node: RtdbExpressionTree): StaticSnapshotPath | null {
  const segments: string[] = [];
  let cur = node;
  for (;;) {
    if (cur.type === 'identifier') {
      if (cur.name !== 'data' && cur.name !== 'newData' && cur.name !== 'root') return null;
      segments.reverse();
      return { root: cur.name, segments };
    }
    if (
      cur.type === 'call' &&
      cur.method === 'child' &&
      cur.args.length === 1 &&
      cur.args[0]!.type === 'string'
    ) {
      const parts = cur.args[0]!.value.split('/').filter((s) => s.length > 0);
      for (let i = parts.length - 1; i >= 0; i--) {
        const part = parts[i]!;
        if (part.startsWith('.')) return null;
        segments.push(part);
      }
      cur = cur.receiver;
      continue;
    }
    return null;
  }
}

/** True when `ancestor` is a strict prefix of `descendant` on the same root snapshot. */
export function isStrictStaticAncestor(
  ancestor: StaticSnapshotPath,
  descendant: StaticSnapshotPath,
): boolean {
  if (ancestor.root !== descendant.root || ancestor.segments.length >= descendant.segments.length) {
    return false;
  }
  for (let i = 0; i < ancestor.segments.length; i++) {
    if (ancestor.segments[i] !== descendant.segments[i]) return false;
  }
  return true;
}

export function classifyGuard(node: RtdbExpressionTree): PureGuard | null {
  if (node.type === 'call' && node.args.length === 0) {
    const snap = totalSnapshotKey(node.receiver);
    if (snap === null) return null;
    if (node.method === 'isNumber') return { kind: 'type', snap, scalar: 'number', receiver: node.receiver };
    if (node.method === 'isString') return { kind: 'type', snap, scalar: 'string', receiver: node.receiver };
    if (node.method === 'isBoolean') return { kind: 'type', snap, scalar: 'boolean', receiver: node.receiver };
    if (node.method === 'exists') return { kind: 'exists', snap, value: true, receiver: node.receiver };
    return null;
  }
  if (node.type === 'unary' && node.operator === '!') {
    const inner = classifyGuard(node.argument);
    if (inner !== null && inner.kind === 'exists' && inner.value) {
      return { kind: 'exists', snap: inner.snap, value: false, receiver: inner.receiver };
    }
    return null;
  }
  if (node.type === 'binary' && node.operator === '||') {
    const parts = flattenOp(node, '||');
    if (parts.length !== 3) return null;
    const g0 = classifyGuard(parts[0]!);
    const g1 = classifyGuard(parts[1]!);
    const g2 = classifyGuard(parts[2]!);
    if (
      g0 !== null && g1 !== null && g2 !== null &&
      g0.kind === 'type' && g1.kind === 'type' && g2.kind === 'type' &&
      g0.snap === g1.snap && g1.snap === g2.snap &&
      g0.scalar !== g1.scalar && g1.scalar !== g2.scalar && g0.scalar !== g2.scalar
    ) {
      return { kind: 'scalar', snap: g0.snap, receiver: g0.receiver };
    }
  }
  return null;
}

export function isNotHasChildrenOf(node: RtdbExpressionTree, snap: string): boolean {
  return (
    node.type === 'unary' &&
    node.operator === '!' &&
    node.argument.type === 'call' &&
    node.argument.method === 'hasChildren' &&
    node.argument.args.length === 0 &&
    totalSnapshotKey(node.argument.receiver) === snap
  );
}

export function evalKnownGuard(g: PureGuard, env: FactEnv): boolean | undefined {
  if (g.kind === 'type') {
    const known = env.types.get(g.snap);
    if (known !== undefined) return known === g.scalar;
    if (env.exists.get(g.snap) === false) return false;
    if (env.notTypes.get(g.snap)?.has(g.scalar)) return false;
    return undefined;
  }
  if (g.kind === 'exists') {
    const known = env.exists.get(g.snap);
    return known !== undefined ? known === g.value : undefined;
  }
  if (env.types.has(g.snap) || env.scalars.has(g.snap)) return true;
  if (env.exists.get(g.snap) === false) return false;
  return undefined;
}

export function recordPositive(env: FactEnv, g: PureGuard): void {
  if (g.kind === 'type') {
    env.types.set(g.snap, g.scalar);
    env.exists.set(g.snap, true);
    env.scalars.add(g.snap);
  } else if (g.kind === 'exists') {
    env.exists.set(g.snap, g.value);
  } else {
    env.scalars.add(g.snap);
    env.exists.set(g.snap, true);
  }
}

export function recordNegative(env: FactEnv, g: PureGuard): void {
  if (g.kind === 'exists') {
    env.exists.set(g.snap, !g.value);
  } else if (g.kind === 'type') {
    let set = env.notTypes.get(g.snap);
    if (set === undefined) {
      set = new Set();
      env.notTypes.set(g.snap, set);
    }
    set.add(g.scalar);
  }
}

export function totalValSnapshotKey(node: RtdbExpressionTree): string | null {
  if (node.type === 'call' && node.method === 'val' && node.args.length === 0) {
    return totalSnapshotKey(node.receiver);
  }
  return null;
}

export function finitePrimitiveLiteralType(node: RtdbExpressionTree): ScalarType | null {
  if (node.type === 'string') return 'string';
  if (node.type === 'boolean') return 'boolean';
  if (node.type === 'number') return Number.isFinite(Number(node.raw)) ? 'number' : null;
  if (node.type === 'unary' && node.operator === '-' && node.argument.type === 'number') {
    return Number.isFinite(Number(node.argument.raw)) ? 'number' : null;
  }
  return null;
}

export function strictLiteralEqTarget(node: RtdbExpressionTree): { snap: string; scalar: ScalarType } | null {
  if (node.type !== 'binary' || (node.operator !== '==' && node.operator !== '===')) return null;
  const ls = totalValSnapshotKey(node.left);
  if (ls !== null) {
    const rt = finitePrimitiveLiteralType(node.right);
    if (rt !== null) return { snap: ls, scalar: rt };
  }
  const rs = totalValSnapshotKey(node.right);
  if (rs !== null) {
    const lt = finitePrimitiveLiteralType(node.left);
    if (lt !== null) return { snap: rs, scalar: lt };
  }
  return null;
}

export function makeCompactScalar(receiver: RtdbExpressionTree): RtdbExpressionTree {
  return {
    type: 'binary',
    operator: '&&',
    left: { type: 'call', receiver, method: 'exists', args: [] },
    right: {
      type: 'unary',
      operator: '!',
      argument: { type: 'call', receiver, method: 'hasChildren', args: [] },
    },
  };
}

export function knownValueType(node: RtdbExpressionTree, env: FactEnv): ScalarType | null {
  const lit = finitePrimitiveLiteralType(node);
  if (lit !== null) return lit;
  const snap = totalValSnapshotKey(node);
  if (snap !== null) return env.types.get(snap) ?? null;
  if (node.type === 'member' && node.property === 'length') {
    return knownValueType(node.object, env) === 'string' ? 'number' : null;
  }
  if (node.type === 'unary' && node.operator === '-') {
    return knownValueType(node.argument, env) === 'number' ? 'number' : null;
  }
  if (node.type === 'binary' && (node.operator === '+' || node.operator === '-' || node.operator === '*')) {
    const lt = knownValueType(node.left, env);
    const rt = knownValueType(node.right, env);
    if (lt === 'number' && rt === 'number') return 'number';
    if (node.operator === '+' && lt === 'string' && rt === 'string') return 'string';
  }
  return null;
}

function isTotalValue(node: RtdbExpressionTree, env: FactEnv): boolean {
  if (node.type === 'null') return true;
  if (finitePrimitiveLiteralType(node) !== null) return true;
  if (totalValSnapshotKey(node) !== null) return true;
  return knownValueType(node, env) !== null;
}

/** True only when `node` is guaranteed to evaluate to a boolean without throwing. */
export function isTotalErrorFreeBoolean(node: RtdbExpressionTree, env: FactEnv): boolean {
  if (node.type === 'boolean') return true;
  if (classifyGuard(node) !== null) return true;
  if (node.type === 'call' && node.method === 'hasChildren' && node.args.length === 0) {
    return totalSnapshotKey(node.receiver) !== null;
  }
  if (node.type === 'unary' && node.operator === '!') {
    return isTotalErrorFreeBoolean(node.argument, env);
  }
  if (node.type === 'binary') {
    if (node.operator === '&&') {
      const sub = cloneEnv(env);
      for (const term of flattenOp(node, '&&')) {
        if (!isTotalErrorFreeBoolean(term, sub)) return false;
        const g = classifyGuard(term);
        if (g !== null) recordPositive(sub, g);
      }
      return true;
    }
    if (node.operator === '||') {
      const sub = cloneEnv(env);
      for (const term of flattenOp(node, '||')) {
        if (!isTotalErrorFreeBoolean(term, sub)) return false;
        const g = classifyGuard(term);
        if (g !== null) recordNegative(sub, g);
      }
      return true;
    }
    if (
      node.operator === '==' || node.operator === '===' ||
      node.operator === '!=' || node.operator === '!=='
    ) {
      return isTotalValue(node.left, env) && isTotalValue(node.right, env);
    }
    if (
      node.operator === '<' || node.operator === '<=' ||
      node.operator === '>' || node.operator === '>='
    ) {
      const lt = knownValueType(node.left, env);
      const rt = knownValueType(node.right, env);
      return lt !== null && lt === rt && (lt === 'number' || lt === 'string');
    }
  }
  return false;
}
