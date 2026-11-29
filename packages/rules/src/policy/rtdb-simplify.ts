// Sound AST-level simplifier for lowered RTDB rule predicates.
// Operates strictly on parsed RtdbExpressionTree nodes (never regex text
// rewriting) and preserves RTDB strict left-to-right non-absorbing semantics
// (true || err == true, false && err == false, err || true == err,
// err && false == err) plus operator precedence.
import {
  parseRtdbExpressionTree,
  printRtdbExpressionTree,
  type RtdbExpressionTree,
} from '../rtdb/grammar/expression-tree.js';
import {
  classifyGuard,
  cloneEnv,
  deterministicParentGuardKey,
  emptyEnv,
  evalKnownGuard,
  flattenOp,
  guardKey,
  isNotHasChildrenOf,
  isTotalErrorFreeBoolean,
  makeCompactScalar,
  rebuildOp,
  recordNegative,
  recordPositive,
  strictLiteralEqTarget,
  totalSnapshotKey,
  totalValSnapshotKey,
  type FactEnv,
} from './rtdb-simplify-facts.js';

function simplifyAnd(node: RtdbExpressionTree, env: FactEnv, negated: boolean): RtdbExpressionTree {
  const rawTerms = flattenOp(node, '&&');
  const cur = cloneEnv(env);
  const out: RtdbExpressionTree[] = [];

  const allPrefixTotal = (): boolean => {
    const checkEnv = cloneEnv(env);
    for (let i = 0; i < out.length; i++) {
      const item = out[i]!;
      if (!isTotalErrorFreeBoolean(item, checkEnv)) return false;
      const g = classifyGuard(item);
      if (g !== null) recordPositive(checkEnv, g);
    }
    return true;
  };

  const failOut = (): RtdbExpressionTree => {
    if (allPrefixTotal()) return { type: 'boolean', value: false };
    out.push({ type: 'boolean', value: false });
    return rebuildOp('&&', out);
  };

  for (let i = 0; i < rawTerms.length; i++) {
    const simplified = simplifyNode(rawTerms[i]!, cur, negated, false);
    const pieces = flattenOp(simplified, '&&');
    for (let j = 0; j < pieces.length; j++) {
      const item = pieces[j]!;
      if (item.type === 'boolean') {
        if (item.value) continue;
        return failOut();
      }
      const g = classifyGuard(item);
      if (g !== null) {
        const known = evalKnownGuard(g, cur);
        if (known === true) continue;
        if (known === false) return failOut();
        recordPositive(cur, g);
        out.push(item);
        continue;
      }
      if (
        item.type === 'unary' &&
        item.operator === '!' &&
        item.argument.type === 'call' &&
        item.argument.method === 'hasChildren' &&
        item.argument.args.length === 0
      ) {
        const snap = totalSnapshotKey(item.argument.receiver);
        if (snap !== null) {
          if (cur.scalars.has(snap) || cur.types.has(snap)) continue;
          if (cur.exists.get(snap) === true) cur.scalars.add(snap);
        }
      }
      const parentKey = deterministicParentGuardKey(item);
      if (parentKey !== null) {
        if (cur.seenParentGuards.has(parentKey)) continue;
        cur.seenParentGuards.add(parentKey);
      }
      const litEq = strictLiteralEqTarget(item);
      if (litEq !== null) {
        cur.types.set(litEq.snap, litEq.scalar);
        cur.exists.set(litEq.snap, true);
        cur.scalars.add(litEq.snap);
      }
      out.push(item);
    }
  }

  if (!negated) {
    // Drop S.isNumber()/isString()/isBoolean() immediately preceding strict ==
    // against a finite non-null primitive literal of that exact type.
    for (let i = 0; i < out.length - 1; i++) {
      const g0 = classifyGuard(out[i]!);
      const eq = strictLiteralEqTarget(out[i + 1]!);
      if (g0 !== null && g0.kind === 'type' && eq !== null && g0.snap === eq.snap && g0.scalar === eq.scalar) {
        out.splice(i, 1);
        i--;
      }
    }
    // In `scalarGuard(A) && scalarGuard(B) && A.val() == B.val()`, drop the
    // second scalarGuard: A is proven primitive scalar and RTDB `==` is strict.
    for (let i = 0; i < out.length - 2; i++) {
      const ga = classifyGuard(out[i]!);
      const gb = classifyGuard(out[i + 1]!);
      const cmp = out[i + 2]!;
      if (
        ga !== null && ga.kind === 'scalar' &&
        gb !== null && gb.kind === 'scalar' &&
        cmp.type === 'binary' && (cmp.operator === '==' || cmp.operator === '===')
      ) {
        const ls = totalValSnapshotKey(cmp.left);
        const rs = totalValSnapshotKey(cmp.right);
        if ((ls === ga.snap && rs === gb.snap) || (ls === gb.snap && rs === ga.snap)) {
          out.splice(i + 1, 1);
        }
      }
    }
  }

  // Rewrite remaining full 3-way scalarGuard disjunctions to equivalent
  // `S.exists() && !S.hasChildren()`.
  const compact: RtdbExpressionTree[] = [];
  const existsSeen = new Set<string>();
  for (const [k, v] of env.exists) if (v) existsSeen.add(k);
  for (let i = 0; i < out.length; i++) {
    const item = out[i]!;
    const g = classifyGuard(item);
    if (g !== null && g.kind === 'scalar') {
      if (!existsSeen.has(g.snap)) {
        compact.push({ type: 'call', receiver: g.receiver, method: 'exists', args: [] });
        existsSeen.add(g.snap);
      }
      compact.push({
        type: 'unary',
        operator: '!',
        argument: { type: 'call', receiver: g.receiver, method: 'hasChildren', args: [] },
      });
      continue;
    }
    if (g !== null && (g.kind === 'type' || (g.kind === 'exists' && g.value))) {
      existsSeen.add(g.snap);
    }
    compact.push(item);
  }
  if (!negated) {
    for (let i = 0; i < compact.length - 4; i++) {
      const a0 = classifyGuard(compact[i]!);
      const b0 = classifyGuard(compact[i + 2]!);
      const cmp = compact[i + 4]!;
      if (
        a0 !== null && a0.kind === 'exists' && a0.value && isNotHasChildrenOf(compact[i + 1]!, a0.snap) &&
        b0 !== null && b0.kind === 'exists' && b0.value && isNotHasChildrenOf(compact[i + 3]!, b0.snap) &&
        cmp.type === 'binary' && (cmp.operator === '==' || cmp.operator === '===')
      ) {
        const ls = totalValSnapshotKey(cmp.left);
        const rs = totalValSnapshotKey(cmp.right);
        if ((ls === a0.snap && rs === b0.snap) || (ls === b0.snap && rs === a0.snap)) {
          compact.splice(i + 2, 2);
        }
      }
    }
  }

  if (compact.length === 0) return { type: 'boolean', value: true };
  return rebuildOp('&&', compact);
}

function factorLeadingGuards(disjuncts: RtdbExpressionTree[], env: FactEnv, negated: boolean): RtdbExpressionTree[] {
  const result: RtdbExpressionTree[] = [];
  let i = 0;
  while (i < disjuncts.length) {
    const termsI = flattenOp(disjuncts[i]!, '&&');
    const gI = termsI.length >= 2 ? classifyGuard(termsI[0]!) : null;
    const keyI = guardKey(gI);
    if (keyI === null || gI === null) {
      result.push(disjuncts[i]!);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < disjuncts.length) {
      const termsJ = flattenOp(disjuncts[j]!, '&&');
      if (termsJ.length >= 2 && guardKey(classifyGuard(termsJ[0]!)) === keyI) j++;
      else break;
    }
    if (j - i >= 2) {
      const bodies: RtdbExpressionTree[] = [];
      for (let m = i; m < j; m++) {
        bodies.push(rebuildOp('&&', flattenOp(disjuncts[m]!, '&&').slice(1)));
      }
      const innerEnv = cloneEnv(env);
      recordPositive(innerEnv, gI);
      const innerOr = simplifyNode(rebuildOp('||', bodies), innerEnv, negated, true);
      result.push(rebuildOp('&&', [termsI[0]!, innerOr]));
      i = j;
    } else {
      result.push(disjuncts[i]!);
      i++;
    }
  }
  return result;
}

function factorTrailingTotalConjuncts(disjuncts: RtdbExpressionTree[], env: FactEnv): RtdbExpressionTree[] {
  const result: RtdbExpressionTree[] = [];
  let i = 0;
  while (i < disjuncts.length) {
    const termsI = flattenOp(disjuncts[i]!, '&&');
    if (termsI.length < 2 || !isTotalErrorFreeBoolean(disjuncts[i]!, env)) {
      result.push(disjuncts[i]!);
      i++;
      continue;
    }
    const tailKey = printRtdbExpressionTree(termsI[termsI.length - 1]!);
    let j = i + 1;
    while (j < disjuncts.length) {
      const termsJ = flattenOp(disjuncts[j]!, '&&');
      if (
        termsJ.length >= 2 &&
        isTotalErrorFreeBoolean(disjuncts[j]!, env) &&
        printRtdbExpressionTree(termsJ[termsJ.length - 1]!) === tailKey
      ) {
        j++;
      } else {
        break;
      }
    }
    if (j - i >= 2) {
      const lists = disjuncts.slice(i, j).map((d) => flattenOp(d, '&&'));
      let shared = 1;
      for (;;) {
        const nextIdx = lists[0]!.length - 1 - shared;
        if (nextIdx < 1) break;
        const candidate = printRtdbExpressionTree(lists[0]![nextIdx]!);
        const allMatch = lists.every(
          (l) => l.length - 1 - shared >= 1 && printRtdbExpressionTree(l[l.length - 1 - shared]!) === candidate,
        );
        if (allMatch) shared++;
        else break;
      }
      const suffix = lists[0]!.slice(lists[0]!.length - shared);
      const suffixLen = suffix.map((t) => printRtdbExpressionTree(t).length + 4).reduce((a, b) => a + b, 0);
      if (suffixLen * (j - i - 1) > 2) {
        const heads = lists.map((l) => rebuildOp('&&', l.slice(0, l.length - shared)));
        const factoredHeads = factorTrailingTotalConjuncts(heads, env);
        result.push(rebuildOp('&&', [rebuildOp('||', factoredHeads), ...suffix]));
        i = j;
        continue;
      }
    }
    result.push(disjuncts[i]!);
    i++;
  }
  return result;
}

function simplifyOr(node: RtdbExpressionTree, env: FactEnv, negated: boolean): RtdbExpressionTree {
  const raw = flattenOp(node, '||');
  const cur = cloneEnv(env);
  let out: RtdbExpressionTree[] = [];
  for (let i = 0; i < raw.length; i++) {
    const simplified = simplifyNode(raw[i]!, cur, negated, true);
    const pieces = flattenOp(simplified, '||');
    for (let j = 0; j < pieces.length; j++) {
      const item = pieces[j]!;
      if (item.type === 'boolean') {
        if (!item.value) continue;
        if (out.every((x) => isTotalErrorFreeBoolean(x, env))) return { type: 'boolean', value: true };
        out.push(item);
        return rebuildOp('||', out);
      }
      const g = classifyGuard(item);
      if (g !== null) {
        const known = evalKnownGuard(g, cur);
        if (known === false) continue;
        if (known === true) {
          if (out.every((x) => isTotalErrorFreeBoolean(x, env))) return { type: 'boolean', value: true };
          out.push({ type: 'boolean', value: true });
          return rebuildOp('||', out);
        }
        recordNegative(cur, g);
      }
      out.push(item);
    }
  }
  if (out.length >= 2) out = factorLeadingGuards(out, env, negated);
  if (out.length >= 2) out = factorTrailingTotalConjuncts(out, env);
  if (out.length === 0) return { type: 'boolean', value: false };
  return rebuildOp('||', out);
}

function simplifyNode(
  node: RtdbExpressionTree,
  env: FactEnv,
  negated: boolean,
  expandScalar: boolean,
): RtdbExpressionTree {
  const g = classifyGuard(node);
  if (g !== null) {
    const known = evalKnownGuard(g, env);
    if (known !== undefined) return { type: 'boolean', value: known };
    if (expandScalar && g.kind === 'scalar') return makeCompactScalar(g.receiver);
    return node;
  }
  if (node.type === 'binary' && node.operator === '&&') return simplifyAnd(node, env, negated);
  if (node.type === 'binary' && node.operator === '||') return simplifyOr(node, env, negated);
  if (node.type === 'unary' && node.operator === '!') {
    return { type: 'unary', operator: '!', argument: simplifyNode(node.argument, env, true, true) };
  }
  if (node.type === 'ternary') {
    // A ternary condition is bipolar (drives both positive and negative branches).
    const test = simplifyNode(node.test, env, true, true);
    if (test.type === 'boolean') {
      return simplifyNode(test.value ? node.consequent : node.alternate, env, negated, expandScalar);
    }
    const posEnv = cloneEnv(env);
    const negEnv = cloneEnv(env);
    const tg = classifyGuard(test);
    if (tg !== null) {
      recordPositive(posEnv, tg);
      recordNegative(negEnv, tg);
    }
    return {
      type: 'ternary',
      test,
      consequent: simplifyNode(node.consequent, posEnv, negated, expandScalar),
      alternate: simplifyNode(node.alternate, negEnv, negated, expandScalar),
    };
  }
  return node;
}

/** Simplify a parsed RTDB expression tree without changing its evaluation semantics. */
export function simplifyRtdbExpressionTree(tree: RtdbExpressionTree): RtdbExpressionTree {
  return simplifyNode(tree, emptyEnv(), false, true);
}

function needsOuterParens(tree: RtdbExpressionTree): boolean {
  if (tree.type === 'ternary') return true;
  return tree.type === 'binary' && (tree.operator === '&&' || tree.operator === '||');
}

/**
 * Simplify a parsed RTDB expression tree and print it with minimal interior
 * parentheses. When `wrapComposite` is true (default), wraps top-level `&&`,
 * `||`, and `?:` in a single outer pair of parentheses so direct template
 * interpolation (`auth != null && ${pred}`) preserves precedence and
 * conjunctive placement verification (`hasRequiredConjunct`).
 */
export function printSimplifiedRtdbTree(tree: RtdbExpressionTree, wrapComposite = true): string {
  const simplified = simplifyRtdbExpressionTree(tree);
  const text = printRtdbExpressionTree(simplified);
  return wrapComposite && needsOuterParens(simplified) ? `(${text})` : text;
}

/**
 * Parse and simplify an RTDB predicate string. Returns the original text
 * unchanged if parsing fails or simplification does not preserve or shrink size.
 */
export function simplifyRtdbPredicate(predicate: string, wrapComposite = false): string {
  const parsed = parseRtdbExpressionTree(predicate);
  if (!parsed.ok) return predicate;
  const printed = printSimplifiedRtdbTree(parsed.tree, wrapComposite);
  return printed.length <= predicate.length ? printed : predicate;
}
