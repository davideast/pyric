// Pure-algebraic exact-AST and nullable-scalar-equality simplification passes
// for lowered RTDB predicates (zero regex rewrites).
// Every transform preserves exact RTDB 4-valued strict left-to-right semantics
// (true, false, runtime error, non-boolean error): dynamic/wildcard chains are
// never added to totalSnapshotKey, and rewrites either require strictly total
// static snapshots or preserve exact first-evaluated receiver ASTs.
import {
  printRtdbExpressionTree,
  type RtdbExpressionTree,
} from '../rtdb/grammar/expression-tree.js';
import {
  classifyGuard,
  finitePrimitiveLiteralType,
  flattenOp,
  isNotHasChildrenOf,
  makeCompactScalar,
  rebuildOp,
  strictLiteralEqTarget,
  totalSnapshotKey,
  totalValSnapshotKey,
  type FactEnv,
  type ScalarType,
} from './rtdb-simplify-facts.js';

const MAX_CHAIN_DEPTH = 64;

function isZeroArgCall(
  node: RtdbExpressionTree,
  method: string,
): node is Extract<RtdbExpressionTree, { type: 'call' }> {
  return node.type === 'call' && node.method === method && node.args.length === 0;
}

function isPureSnapshotChain(node: RtdbExpressionTree): boolean {
  let cur = node;
  for (let steps = 0; steps < MAX_CHAIN_DEPTH; steps++) {
    if (cur.type === 'identifier') {
      return cur.name === 'data' || cur.name === 'newData' || cur.name === 'root';
    }
    if (cur.type === 'call') {
      if (cur.method === 'parent' && cur.args.length === 0) {
        cur = cur.receiver;
        continue;
      }
      if (cur.method === 'child' && cur.args.length === 1) {
        cur = cur.receiver;
        continue;
      }
    }
    return false;
  }
  return false;
}

function typeGuardMethod(node: RtdbExpressionTree): { receiver: RtdbExpressionTree; scalar: ScalarType } | null {
  if (node.type !== 'call' || node.args.length !== 0) return null;
  if (node.method === 'isNumber') return { receiver: node.receiver, scalar: 'number' };
  if (node.method === 'isString') return { receiver: node.receiver, scalar: 'string' };
  if (node.method === 'isBoolean') return { receiver: node.receiver, scalar: 'boolean' };
  return null;
}

function matchBothTotalAbsent(node: RtdbExpressionTree): { kx: string; ky: string } | null {
  const parts = flattenOp(node, '&&');
  if (parts.length !== 2) return null;
  const keys: string[] = [];
  for (let i = 0; i < 2; i++) {
    const p = parts[i]!;
    if (p.type !== 'unary' || p.operator !== '!' || !isZeroArgCall(p.argument, 'exists')) return null;
    const k = totalSnapshotKey(p.argument.receiver);
    if (k === null) return null;
    keys.push(k);
  }
  return { kx: keys[0]!, ky: keys[1]! };
}

function matchTotalScalarSnapshotEq(
  node: RtdbExpressionTree,
): {
  ka: string;
  kp: string;
  kq: string;
  receiverA: RtdbExpressionTree;
  cmp: Extract<RtdbExpressionTree, { type: 'binary' }>;
} | null {
  const parts = flattenOp(node, '&&');
  if (parts.length !== 3) return null;
  let existsKey: string | null = null;
  let receiverA: RtdbExpressionTree | null = null;
  let notHasKey: string | null = null;
  let cmp: Extract<RtdbExpressionTree, { type: 'binary' }> | null = null;
  let kp: string | null = null;
  let kq: string | null = null;
  for (let i = 0; i < 3; i++) {
    const p = parts[i]!;
    if (existsKey === null && isZeroArgCall(p, 'exists')) {
      const k = totalSnapshotKey(p.receiver);
      if (k === null) return null;
      existsKey = k;
      receiverA = p.receiver;
      continue;
    }
    if (
      notHasKey === null &&
      p.type === 'unary' &&
      p.operator === '!' &&
      isZeroArgCall(p.argument, 'hasChildren')
    ) {
      const k = totalSnapshotKey(p.argument.receiver);
      if (k === null) return null;
      notHasKey = k;
      continue;
    }
    if (cmp === null && p.type === 'binary' && (p.operator === '==' || p.operator === '===')) {
      const l = totalValSnapshotKey(p.left);
      const r = totalValSnapshotKey(p.right);
      if (l === null || r === null) return null;
      cmp = p;
      kp = l;
      kq = r;
      continue;
    }
    return null;
  }
  if (existsKey === null || receiverA === null || notHasKey !== existsKey || cmp === null || kp === null || kq === null) {
    return null;
  }
  return { ka: existsKey, kp, kq, receiverA, cmp };
}

function tryFoldNullablePair(
  first: RtdbExpressionTree,
  second: RtdbExpressionTree,
): RtdbExpressionTree | null {
  const pair =
    (() => {
      const abs = matchBothTotalAbsent(first);
      if (abs !== null) {
        const eq = matchTotalScalarSnapshotEq(second);
        if (eq !== null) return { abs, eq };
      }
      const abs2 = matchBothTotalAbsent(second);
      if (abs2 !== null) {
        const eq2 = matchTotalScalarSnapshotEq(first);
        if (eq2 !== null) return { abs: abs2, eq: eq2 };
      }
      return null;
    })();
  if (pair === null) return null;
  const { abs, eq } = pair;
  const samePair =
    abs.kx === abs.ky
      ? eq.kp === abs.kx && eq.kq === abs.kx && eq.ka === abs.kx
      : ((eq.kp === abs.kx && eq.kq === abs.ky) || (eq.kp === abs.ky && eq.kq === abs.kx)) &&
        (eq.ka === abs.kx || eq.ka === abs.ky);
  if (!samePair) return null;
  const replacement: RtdbExpressionTree = {
    type: 'binary',
    operator: '&&',
    left: {
      type: 'unary',
      operator: '!',
      argument: { type: 'call', receiver: eq.receiverA, method: 'hasChildren', args: [] },
    },
    right: eq.cmp,
  };
  const origLen = printRtdbExpressionTree(rebuildOp('||', [first, second])).length;
  return printRtdbExpressionTree(replacement).length < origLen ? replacement : null;
}

/**
 * Fold consecutive total static nullable-scalar equality:
 * `(!A.exists() && !B.exists()) || (A.exists() && !A.hasChildren() && A.val() == B.val())`
 * into `!A.hasChildren() && A.val() == B.val()`.
 * Exact across null/missing, empty object, `.priority`-only, `.value`-wrapped,
 * leaf primitives (including `NaN`/`-0`), and non-empty maps/arrays.
 */
export function foldNullableScalarEq(
  disjuncts: readonly RtdbExpressionTree[],
): RtdbExpressionTree[] {
  const out: RtdbExpressionTree[] = [];
  let i = 0;
  while (i < disjuncts.length) {
    if (i + 1 < disjuncts.length) {
      const folded = tryFoldNullablePair(disjuncts[i]!, disjuncts[i + 1]!);
      if (folded !== null) {
        out.push(folded);
        i += 2;
        continue;
      }
    }
    out.push(disjuncts[i]!);
    i++;
  }
  return out;
}

/**
 * Compact consecutive 3-way dynamic/wildcard scalar disjunctions
 * `R.isNumber() || R.isString() || R.isBoolean()` (any permutation) into
 * `R.exists() && !R.hasChildren()` when strictly shorter. Static paths are
 * left to `classifyGuard` so existing static scalar elimination stays intact.
 */
export function compactExactScalarDisjunction(
  disjuncts: readonly RtdbExpressionTree[],
): RtdbExpressionTree[] {
  const out: RtdbExpressionTree[] = [];
  let i = 0;
  while (i < disjuncts.length) {
    if (i + 2 < disjuncts.length) {
      const g0 = typeGuardMethod(disjuncts[i]!);
      const g1 = typeGuardMethod(disjuncts[i + 1]!);
      const g2 = typeGuardMethod(disjuncts[i + 2]!);
      if (
        g0 !== null && g1 !== null && g2 !== null &&
        g0.scalar !== g1.scalar && g1.scalar !== g2.scalar && g0.scalar !== g2.scalar &&
        isPureSnapshotChain(g0.receiver) &&
        totalSnapshotKey(g0.receiver) === null
      ) {
        const k0 = printRtdbExpressionTree(g0.receiver);
        if (
          printRtdbExpressionTree(g1.receiver) === k0 &&
          printRtdbExpressionTree(g2.receiver) === k0
        ) {
          const replacement = makeCompactScalar(g0.receiver);
          const origLen = printRtdbExpressionTree(
            rebuildOp('||', [disjuncts[i]!, disjuncts[i + 1]!, disjuncts[i + 2]!]),
          ).length;
          if (printRtdbExpressionTree(replacement).length < origLen) {
            out.push(replacement);
            i += 3;
            continue;
          }
        }
      }
    }
    out.push(disjuncts[i]!);
    i++;
  }
  return out;
}

/**
 * Drop strictly adjacent `R.isNumber()/isString()/isBoolean()` before
 * `R.val() == lit` (or `lit == R.val()`, `==`/`===`) for any pure snapshot
 * chain `R` (including dynamic/wildcard segments) when `lit` is a finite
 * primitive literal of that exact scalar type. Both evaluate `R` first and
 * throw identically on invalid/unbound `R`.
 */
export function pruneAdjacentExactTypeBeforeLitEq(
  terms: readonly RtdbExpressionTree[],
): RtdbExpressionTree[] {
  const out: RtdbExpressionTree[] = [];
  for (let i = 0; i < terms.length; i++) {
    const cur = terms[i]!;
    if (i + 1 < terms.length) {
      const g = typeGuardMethod(cur);
      const next = terms[i + 1]!;
      if (
        g !== null &&
        isPureSnapshotChain(g.receiver) &&
        next.type === 'binary' &&
        (next.operator === '==' || next.operator === '===')
      ) {
        const rk = printRtdbExpressionTree(g.receiver);
        const matches =
          (isZeroArgCall(next.left, 'val') &&
            finitePrimitiveLiteralType(next.right) === g.scalar &&
            printRtdbExpressionTree(next.left.receiver) === rk) ||
          (isZeroArgCall(next.right, 'val') &&
            finitePrimitiveLiteralType(next.left) === g.scalar &&
            printRtdbExpressionTree(next.right.receiver) === rk);
        if (matches) continue;
      }
    }
    out.push(cur);
  }
  return out;
}

/**
 * Drop strictly adjacent `R.exists() && !R.hasChildren()` right before
 * `A.val() == R.val()` (or `R.val() == A.val()`, `==`/`===`) whenever `A` is
 * already proven to be a total non-null primitive scalar snapshot in prefix
 * `env`. Since `A.val()` is total and strict `===` against a primitive is
 * false for `null` and containers, `R` is still evaluated identically.
 */
export function pruneExactScalarBeforeTotalScalarEq(
  terms: readonly RtdbExpressionTree[],
  env: FactEnv,
): RtdbExpressionTree[] {
  const knownExists = new Set<string>();
  const knownScalars = new Set<string>(env.scalars);
  for (const [k, v] of env.exists) if (v) knownExists.add(k);
  for (const k of env.types.keys()) {
    knownExists.add(k);
    knownScalars.add(k);
  }
  const recordTerm = (t: RtdbExpressionTree): void => {
    const g = classifyGuard(t);
    if (g !== null) {
      if (g.kind === 'type' || g.kind === 'scalar') {
        knownExists.add(g.snap);
        knownScalars.add(g.snap);
      } else if (g.value) {
        knownExists.add(g.snap);
      }
    }
    if (
      t.type === 'unary' &&
      t.operator === '!' &&
      isZeroArgCall(t.argument, 'hasChildren')
    ) {
      const sk = totalSnapshotKey(t.argument.receiver);
      if (sk !== null && knownExists.has(sk)) knownScalars.add(sk);
    }
    const lit = strictLiteralEqTarget(t);
    if (lit !== null) {
      knownExists.add(lit.snap);
      knownScalars.add(lit.snap);
    }
  };

  const out: RtdbExpressionTree[] = [];
  let i = 0;
  while (i < terms.length) {
    if (i + 2 < terms.length) {
      const t0 = terms[i]!;
      const t1 = terms[i + 1]!;
      const cmp = terms[i + 2]!;
      if (
        isZeroArgCall(t0, 'exists') &&
        isPureSnapshotChain(t0.receiver) &&
        t1.type === 'unary' &&
        t1.operator === '!' &&
        isZeroArgCall(t1.argument, 'hasChildren') &&
        cmp.type === 'binary' &&
        (cmp.operator === '==' || cmp.operator === '===')
      ) {
        const rk = printRtdbExpressionTree(t0.receiver);
        const t0Snap = totalSnapshotKey(t0.receiver);
        const sameNotHas =
          t0Snap !== null
            ? isNotHasChildrenOf(t1, t0Snap)
            : printRtdbExpressionTree(t1.argument.receiver) === rk;
        if (sameNotHas) {
          const ls = totalValSnapshotKey(cmp.left);
          const rs = totalValSnapshotKey(cmp.right);
          const matched =
            (ls !== null &&
              knownScalars.has(ls) &&
              isZeroArgCall(cmp.right, 'val') &&
              printRtdbExpressionTree(cmp.right.receiver) === rk) ||
            (rs !== null &&
              knownScalars.has(rs) &&
              isZeroArgCall(cmp.left, 'val') &&
              printRtdbExpressionTree(cmp.left.receiver) === rk);
          if (matched) {
            i += 2;
            continue;
          }
        }
      }
    }
    const item = terms[i]!;
    out.push(item);
    recordTerm(item);
    i++;
  }
  return out;
}

function emptyStringNeReceiver(node: RtdbExpressionTree): RtdbExpressionTree | null {
  if (node.type !== 'binary' || (node.operator !== '!=' && node.operator !== '!==')) return null;
  if (isZeroArgCall(node.left, 'val') && node.right.type === 'string' && node.right.value === '') {
    return isPureSnapshotChain(node.left.receiver) ? node.left.receiver : null;
  }
  if (isZeroArgCall(node.right, 'val') && node.left.type === 'string' && node.left.value === '') {
    return isPureSnapshotChain(node.right.receiver) ? node.right.receiver : null;
  }
  return null;
}

function exactNumberValue(node: RtdbExpressionTree): number | null {
  if (node.type === 'number') {
    const v = Number(node.raw);
    return Number.isFinite(v) ? v : null;
  }
  if (node.type === 'unary' && node.operator === '-' && node.argument.type === 'number') {
    const v = -Number(node.argument.raw);
    return Number.isFinite(v) ? v : null;
  }
  return null;
}

function positiveStringLengthReceiver(node: RtdbExpressionTree): RtdbExpressionTree | null {
  if (node.type !== 'binary') return null;
  const valRecv = (expr: RtdbExpressionTree): RtdbExpressionTree | null => {
    if (expr.type !== 'member' || expr.property !== 'length') return null;
    if (!isZeroArgCall(expr.object, 'val')) return null;
    return isPureSnapshotChain(expr.object.receiver) ? expr.object.receiver : null;
  };
  const op = node.operator;
  const lr = valRecv(node.left);
  if (lr !== null) {
    const rv = exactNumberValue(node.right);
    if ((op === '>' && rv === 0) || (op === '>=' && rv === 1)) return lr;
  }
  const rr = valRecv(node.right);
  if (rr !== null) {
    const lv = exactNumberValue(node.left);
    if ((op === '<' && lv === 0) || (op === '<=' && lv === 1)) return rr;
  }
  return null;
}

/**
 * When `R` is proven to hold a string (via outer static `env.types` or an
 * earlier `R.isString()` / `R.val() == 'str'` in the same conjunction),
 * drop redundant `R.val().length > 0` / `>= 1` covered by `R.val() != ''`.
 */
export function pruneRedundantNonEmptyLength(
  terms: readonly RtdbExpressionTree[],
  env: FactEnv,
): RtdbExpressionTree[] {
  const staticStrings = new Set<string>();
  for (const [k, t] of env.types) if (t === 'string') staticStrings.add(k);
  const exactStrings = new Set<string>();
  const seenNonEmpty = new Set<string>();

  const isKnownString = (recv: RtdbExpressionTree, rk: string): boolean => {
    if (exactStrings.has(rk)) return true;
    const sk = totalSnapshotKey(recv);
    return sk !== null && staticStrings.has(sk);
  };

  const out: RtdbExpressionTree[] = [];
  for (let i = 0; i < terms.length; i++) {
    const cur = terms[i]!;
    const posRecv = positiveStringLengthReceiver(cur);
    if (posRecv !== null) {
      const rk = printRtdbExpressionTree(posRecv);
      if (isKnownString(posRecv, rk)) {
        if (seenNonEmpty.has(rk)) continue;
        if (i + 1 < terms.length) {
          const nextNe = emptyStringNeReceiver(terms[i + 1]!);
          if (nextNe !== null && printRtdbExpressionTree(nextNe) === rk) continue;
        }
      }
    }
    out.push(cur);
    const neRecv = emptyStringNeReceiver(cur);
    if (neRecv !== null) seenNonEmpty.add(printRtdbExpressionTree(neRecv));
    const g = typeGuardMethod(cur);
    if (g !== null && g.scalar === 'string' && isPureSnapshotChain(g.receiver)) {
      exactStrings.add(printRtdbExpressionTree(g.receiver));
      const sk = totalSnapshotKey(g.receiver);
      if (sk !== null) staticStrings.add(sk);
    }
    if (cur.type === 'binary' && (cur.operator === '==' || cur.operator === '===')) {
      if (isZeroArgCall(cur.left, 'val') && cur.right.type === 'string' && isPureSnapshotChain(cur.left.receiver)) {
        exactStrings.add(printRtdbExpressionTree(cur.left.receiver));
      } else if (isZeroArgCall(cur.right, 'val') && cur.left.type === 'string' && isPureSnapshotChain(cur.right.receiver)) {
        exactStrings.add(printRtdbExpressionTree(cur.right.receiver));
      }
    }
  }
  return out;
}
