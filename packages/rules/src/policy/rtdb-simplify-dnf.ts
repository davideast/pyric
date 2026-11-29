// Pure algebraic and total-boolean DNF factoring passes for RTDB predicate simplification.
// Every transform preserves exact RTDB 4-valued strict left-to-right semantics
// (true, false, runtime error, non-boolean error) by gating rewrites strictly on
// total error-free spans and non-dot static snapshot paths.
import {
  printRtdbExpressionTree,
  type RtdbExpressionTree,
} from '../rtdb/grammar/expression-tree.js';
import { rtdbRegexError } from '../rtdb/grammar/regex.js';
import {
  classifyGuard,
  cloneEnv,
  flattenOp,
  isExistsImpliedCall,
  isTotalErrorFreeBoolean,
  knownValueType,
  rebuildOp,
  recordPositive,
  staticSnapshotPath,
  strictLiteralEqTarget,
  totalValSnapshotKey,
  type FactEnv,
  type ScalarType,
  type StaticSnapshotPath,
} from './rtdb-simplify-facts.js';

const MAX_DNF_RUN_LENGTH = 64;
const MAX_BRANCH_RUN_LENGTH = 12;
const MAX_BRANCH_CANDIDATES = 3;
const MAX_BRANCH_DEPTH = 2;
// Restrict enum regex folding strictly to plain ASCII characters with zero
// regex or dk.brics.automaton metacharacters, no escapes, and no CR/LF.
const SAFE_ENUM_LITERAL_RE = /^[A-Za-z0-9_-]*$/;

function isStaticAncestorOrSame(
  ancestor: StaticSnapshotPath,
  descendant: StaticSnapshotPath,
): boolean {
  if (ancestor.root !== descendant.root || ancestor.segments.length > descendant.segments.length) {
    return false;
  }
  for (let i = 0; i < ancestor.segments.length; i++) {
    if (ancestor.segments[i] !== descendant.segments[i]) return false;
  }
  return true;
}

function finiteNumberLiteralValue(node: RtdbExpressionTree): number | null {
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

function isKnownStringLength(node: RtdbExpressionTree, env: FactEnv): boolean {
  if (node.type !== 'member' || node.property !== 'length') return false;
  const snap = totalValSnapshotKey(node.object);
  return snap !== null && env.types.get(snap) === 'string';
}

function evalNonNegativeLengthOp(op: '>=' | '>' | '<=' | '<', rhs: number): boolean | undefined {
  if (op === '>=') return rhs <= 0 ? true : undefined;
  if (op === '>') return rhs < 0 ? true : undefined;
  if (op === '<') return rhs <= 0 ? false : undefined;
  return rhs < 0 ? false : undefined;
}

/**
 * Evaluate vacuous ordering comparisons on `S.val().length` when `S` is proven
 * to be a string (so `S.val().length` is a total non-negative integer).
 */
export function evalKnownStringLengthComparison(
  node: RtdbExpressionTree,
  env: FactEnv,
): boolean | undefined {
  if (node.type !== 'binary') return undefined;
  const op = node.operator;
  if (op !== '>=' && op !== '>' && op !== '<=' && op !== '<') return undefined;
  if (isKnownStringLength(node.left, env)) {
    const rv = finiteNumberLiteralValue(node.right);
    if (rv !== null) return evalNonNegativeLengthOp(op, rv);
  }
  if (isKnownStringLength(node.right, env)) {
    const lv = finiteNumberLiteralValue(node.left);
    if (lv !== null) {
      const flipped = op === '>=' ? '<=' : op === '>' ? '<' : op === '<=' ? '>=' : '>';
      return evalNonNegativeLengthOp(flipped, lv);
    }
  }
  return undefined;
}

function knownTypedEqTarget(
  node: RtdbExpressionTree,
  env: FactEnv,
): { snap: string; scalar: ScalarType } | null {
  if (node.type !== 'binary' || (node.operator !== '==' && node.operator !== '===')) return null;
  const ls = totalValSnapshotKey(node.left);
  if (ls !== null) {
    const rt = knownValueType(node.right, env);
    if (rt !== null) return { snap: ls, scalar: rt };
  }
  const rs = totalValSnapshotKey(node.right);
  if (rs !== null) {
    const lt = knownValueType(node.left, env);
    if (lt !== null) return { snap: rs, scalar: lt };
  }
  return null;
}

function recordTermFacts(env: FactEnv, node: RtdbExpressionTree): void {
  const g = classifyGuard(node);
  if (g !== null) recordPositive(env, g);
  const eq = knownTypedEqTarget(node, env);
  if (eq !== null) {
    env.types.set(eq.snap, eq.scalar);
    env.exists.set(eq.snap, true);
    env.scalars.add(eq.snap);
  }
}

/**
 * Under positive polarity, drop `S.isNumber()/isString()/isBoolean()` when a
 * later strict `==`/`===` compares `S.val()` against an expression guaranteed
 * total error-free of that exact scalar type WITHOUT relying on `S`'s guard,
 * separated only by terms that remain total error-free without `S`'s guard.
 */
export function pruneRedundantTypeBeforeKnownEq(
  terms: readonly RtdbExpressionTree[],
  env: FactEnv,
): RtdbExpressionTree[] {
  const kept: RtdbExpressionTree[] = [];
  const prefixEnv = cloneEnv(env);
  for (let i = 0; i < terms.length; i++) {
    const item = terms[i]!;
    const g = classifyGuard(item);
    let redundant = false;
    if (g !== null && g.kind === 'type') {
      const scanEnv = cloneEnv(prefixEnv);
      for (let k = i + 1; k < terms.length; k++) {
        const next = terms[k]!;
        const eq = knownTypedEqTarget(next, scanEnv);
        if (eq !== null && eq.snap === g.snap && eq.scalar === g.scalar) {
          redundant = true;
          break;
        }
        if (!isTotalErrorFreeBoolean(next, scanEnv)) break;
        recordTermFacts(scanEnv, next);
      }
    }
    if (redundant) continue;
    kept.push(item);
    recordTermFacts(prefixEnv, item);
  }
  return kept;
}

function alwaysImpliesStaticExists(
  node: RtdbExpressionTree,
  anc: StaticSnapshotPath,
  depth: number,
): boolean {
  if (depth > 16) return false;
  if (
    node.type === 'call' &&
    node.args.length === 0 &&
    (node.method === 'exists' || isExistsImpliedCall(node))
  ) {
    const desc = staticSnapshotPath(node.receiver);
    return desc !== null && isStaticAncestorOrSame(anc, desc);
  }
  if (strictLiteralEqTarget(node) !== null && node.type === 'binary') {
    if (node.left.type === 'call' && node.left.method === 'val' && node.left.args.length === 0) {
      const desc = staticSnapshotPath(node.left.receiver);
      if (desc !== null && isStaticAncestorOrSame(anc, desc)) return true;
    }
    if (node.right.type === 'call' && node.right.method === 'val' && node.right.args.length === 0) {
      const desc = staticSnapshotPath(node.right.receiver);
      if (desc !== null && isStaticAncestorOrSame(anc, desc)) return true;
    }
  }
  if (node.type === 'binary' && node.operator === '&&') {
    const parts = flattenOp(node, '&&');
    for (let i = 0; i < parts.length; i++) {
      if (alwaysImpliesStaticExists(parts[i]!, anc, depth + 1)) return true;
    }
    return false;
  }
  if (node.type === 'binary' && node.operator === '||') {
    const parts = flattenOp(node, '||');
    for (let i = 0; i < parts.length; i++) {
      if (!alwaysImpliesStaticExists(parts[i]!, anc, depth + 1)) return false;
    }
    return parts.length > 0;
  }
  return false;
}

/**
 * Drop a static `A.exists()` conjunct (strictly non-dot segments, rejecting
 * `.priority` and `.value`) when a later total error-free term across a total
 * error-free span already implies `A.exists()` holds whenever it returns true.
 */
export function pruneStaticAncestorExists(
  terms: readonly RtdbExpressionTree[],
  env: FactEnv,
): RtdbExpressionTree[] {
  const kept: RtdbExpressionTree[] = [];
  const prefixEnv = cloneEnv(env);
  for (let i = 0; i < terms.length; i++) {
    const item = terms[i]!;
    let redundant = false;
    if (item.type === 'call' && item.method === 'exists' && item.args.length === 0) {
      const anc = staticSnapshotPath(item.receiver);
      if (anc !== null) {
        const scanEnv = cloneEnv(prefixEnv);
        for (let k = i + 1; k < terms.length; k++) {
          const next = terms[k]!;
          if (!isTotalErrorFreeBoolean(next, scanEnv)) break;
          if (alwaysImpliesStaticExists(next, anc, 0)) {
            redundant = true;
            break;
          }
          recordTermFacts(scanEnv, next);
        }
      }
    }
    if (redundant) continue;
    kept.push(item);
    recordTermFacts(prefixEnv, item);
  }
  return kept;
}

interface KeyedTerm {
  readonly key: string;
  readonly node: RtdbExpressionTree;
}

interface FactorBundle {
  readonly indices: readonly number[];
  readonly indexSet: ReadonlySet<number>;
  readonly keys: ReadonlySet<string>;
  readonly nodes: readonly RtdbExpressionTree[];
  readonly estSaving: number;
}

function printedOrLength(terms: readonly RtdbExpressionTree[]): number {
  return printRtdbExpressionTree(rebuildOp('||', terms)).length;
}

function factorTotalRun(
  run: readonly RtdbExpressionTree[],
  env: FactEnv,
  depth: number,
): RtdbExpressionTree[] {
  if (run.length < 2 || run.length > MAX_DNF_RUN_LENGTH) return [...run];

  const lists: KeyedTerm[][] = run.map((d) =>
    flattenOp(d, '&&').map((node) => ({ key: printRtdbExpressionTree(node), node })),
  );

  // Only hoist conjuncts that are independently total error-free under outer `env`.
  const termHits = new Map<string, { node: RtdbExpressionTree; indices: number[] }>();
  const totalCache = new Map<string, boolean>();
  for (let i = 0; i < lists.length; i++) {
    const seenInRow = new Set<string>();
    const row = lists[i]!;
    for (let j = 0; j < row.length; j++) {
      const { key, node } = row[j]!;
      if (seenInRow.has(key)) continue;
      seenInRow.add(key);
      let isTotal = totalCache.get(key);
      if (isTotal === undefined) {
        isTotal = isTotalErrorFreeBoolean(node, env);
        totalCache.set(key, isTotal);
      }
      if (!isTotal) continue;
      let hit = termHits.get(key);
      if (hit === undefined) {
        hit = { node, indices: [] };
        termHits.set(key, hit);
      }
      hit.indices.push(i);
    }
  }

  // Group eligible conjuncts sharing the exact same subset of disjuncts.
  const byMask = new Map<string, { indices: number[]; keys: string[]; nodes: RtdbExpressionTree[]; cost: number }>();
  for (const [key, hit] of termHits) {
    if (hit.indices.length < 2) continue;
    const sig = hit.indices.join(',');
    let group = byMask.get(sig);
    if (group === undefined) {
      group = { indices: hit.indices, keys: [], nodes: [], cost: 0 };
      byMask.set(sig, group);
    }
    group.keys.push(key);
    group.nodes.push(hit.node);
    group.cost += key.length + 4;
  }

  const bundles: FactorBundle[] = [];
  for (const g of byMask.values()) {
    const estSaving = g.cost * (g.indices.length - 1) - 2;
    if (estSaving > 0) {
      bundles.push({
        indices: g.indices,
        indexSet: new Set(g.indices),
        keys: new Set(g.keys),
        nodes: g.nodes,
        estSaving,
      });
    }
  }
  if (bundles.length === 0) return [...run];
  bundles.sort((a, b) => b.estSaving - a.estSaving);

  const tryCount =
    run.length <= MAX_BRANCH_RUN_LENGTH && depth < MAX_BRANCH_DEPTH
      ? Math.min(MAX_BRANCH_CANDIDATES, bundles.length)
      : 1;

  let best: RtdbExpressionTree[] = [...run];
  let bestLen = printedOrLength(best);

  for (let b = 0; b < tryCount; b++) {
    const bundle = bundles[b]!;
    let absorbed = false;
    const remNodes: RtdbExpressionTree[] = [];
    for (let k = 0; k < bundle.indices.length; k++) {
      const row = lists[bundle.indices[k]!]!;
      const rem: RtdbExpressionTree[] = [];
      for (let j = 0; j < row.length; j++) {
        const entry = row[j]!;
        if (!bundle.keys.has(entry.key)) rem.push(entry.node);
      }
      if (rem.length === 0) {
        absorbed = true;
        break;
      }
      remNodes.push(rebuildOp('&&', rem));
    }

    let factoredGroup: RtdbExpressionTree;
    if (absorbed) {
      factoredGroup = rebuildOp('&&', bundle.nodes);
    } else {
      const innerEnv = cloneEnv(env);
      for (let j = 0; j < bundle.nodes.length; j++) recordTermFacts(innerEnv, bundle.nodes[j]!);
      const innerTerms = factorTotalRun(remNodes, innerEnv, depth + 1);
      const innerOr = rebuildOp('||', innerTerms);
      factoredGroup = rebuildOp('&&', [...bundle.nodes, ...flattenOp(innerOr, '&&')]);
    }

    const rest: RtdbExpressionTree[] = [];
    let firstRestIdx = -1;
    for (let i = 0; i < run.length; i++) {
      if (!bundle.indexSet.has(i)) {
        if (firstRestIdx === -1) firstRestIdx = i;
        rest.push(run[i]!);
      }
    }
    const restFactored = rest.length >= 2 ? factorTotalRun(rest, env, depth + 1) : rest;
    const candidate =
      firstRestIdx !== -1 && firstRestIdx < bundle.indices[0]!
        ? [...restFactored, factoredGroup]
        : [factoredGroup, ...restFactored];
    const candLen = printedOrLength(candidate);
    if (candLen < bestLen) {
      best = candidate;
      bestLen = candLen;
    }
  }
  return best;
}

/**
 * Factor common standalone-total conjuncts across maximal contiguous runs of
 * total error-free boolean disjuncts (including non-adjacent disjuncts within
 * the same run). Never reorders across any non-total or error-throwing term.
 */
export function factorTotalDnf(
  disjuncts: readonly RtdbExpressionTree[],
  env: FactEnv,
): RtdbExpressionTree[] {
  const out: RtdbExpressionTree[] = [];
  let i = 0;
  while (i < disjuncts.length) {
    if (!isTotalErrorFreeBoolean(disjuncts[i]!, env)) {
      out.push(disjuncts[i]!);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < disjuncts.length && isTotalErrorFreeBoolean(disjuncts[j]!, env)) j++;
    const slice = disjuncts.slice(i, j);
    if (slice.length >= 2 && slice.length <= MAX_DNF_RUN_LENGTH) {
      out.push(...factorTotalRun(slice, env, 0));
    } else {
      out.push(...slice);
    }
    i = j;
  }
  return out;
}

function safeStringEqLiteral(
  node: RtdbExpressionTree,
): { snap: string; receiver: RtdbExpressionTree; value: string } | null {
  if (node.type !== 'binary' || (node.operator !== '==' && node.operator !== '===')) return null;
  const check = (
    valSide: RtdbExpressionTree,
    litSide: RtdbExpressionTree,
  ): { snap: string; receiver: RtdbExpressionTree; value: string } | null => {
    const snap = totalValSnapshotKey(valSide);
    if (snap === null || valSide.type !== 'call') return null;
    if (litSide.type !== 'string' || litSide.raw.includes('\\')) return null;
    if (!SAFE_ENUM_LITERAL_RE.test(litSide.value)) return null;
    return { snap, receiver: valSide.receiver, value: litSide.value };
  };
  return check(node.left, node.right) ?? check(node.right, node.left);
}

/**
 * Fold consecutive strict string-literal equality disjuncts on the same total
 * snapshot (`S.val() == 'a' || S.val() == 'b' || ...`) into a full-string
 * anchored RTDB `matches()` check when strictly shorter.
 *
 * RTDB's dk.brics.automaton matcher strips leading `^` and trailing `$` for
 * full-string matching (no trailing-newline ambiguity). Empty string `''` is
 * encoded via trailing `?` on non-empty alternatives (never `(|a|b)`, where
 * RTDB's dialect parser reads `|` as a literal character), and single-char
 * class compaction excludes `'-'` so range syntax `[a-z]` is never formed.
 */
export function foldStringEnumDisjunctions(
  disjuncts: readonly RtdbExpressionTree[],
  env: FactEnv,
): RtdbExpressionTree[] {
  const out: RtdbExpressionTree[] = [];
  let i = 0;
  while (i < disjuncts.length) {
    const first = safeStringEqLiteral(disjuncts[i]!);
    if (first === null) {
      out.push(disjuncts[i]!);
      i++;
      continue;
    }
    const seen = new Set<string>([first.value]);
    const unique: string[] = [first.value];
    let j = i + 1;
    while (j < disjuncts.length) {
      const next = safeStringEqLiteral(disjuncts[j]!);
      if (next === null || next.snap !== first.snap) break;
      if (!seen.has(next.value)) {
        seen.add(next.value);
        unique.push(next.value);
      }
      j++;
    }
    const hasEmpty = seen.has('');
    const nonEmpty = unique.filter((v) => v.length > 0);
    if (j - i >= 2 && nonEmpty.length >= 2) {
      const allSingleWord = nonEmpty.every((v) => v.length === 1 && v !== '-');
      const opt = hasEmpty ? '?' : '';
      const body = allSingleWord
        ? `^[${nonEmpty.join('')}]${opt}$`
        : `^(${nonEmpty.join('|')})${opt}$`;
      if (rtdbRegexError(body) === null) {
        const matchCall: RtdbExpressionTree = {
          type: 'call',
          receiver: { type: 'call', receiver: first.receiver, method: 'val', args: [] },
          method: 'matches',
          args: [{ type: 'regex', raw: `/${body}/` }],
        };
        const replacement: RtdbExpressionTree =
          env.types.get(first.snap) === 'string'
            ? matchCall
            : {
                type: 'binary',
                operator: '&&',
                left: { type: 'call', receiver: first.receiver, method: 'isString', args: [] },
                right: matchCall,
              };
        const origLen = printedOrLength(disjuncts.slice(i, j));
        if (printRtdbExpressionTree(replacement).length < origLen) {
          out.push(replacement);
          i = j;
          continue;
        }
      }
    }
    for (let k = i; k < j; k++) out.push(disjuncts[k]!);
    i = j;
  }
  return out;
}
