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
  evalKnownStringLengthComparison,
  factorTotalDnf,
  foldStringEnumDisjunctions,
  pruneRedundantTypeBeforeKnownEq,
  pruneStaticAncestorExists,
} from './rtdb-simplify-dnf.js';
import {
  compactExactScalarDisjunction,
  foldNullableScalarEq,
  pruneAdjacentExactTypeBeforeLitEq,
  pruneExactScalarBeforeTotalScalarEq,
  pruneRedundantNonEmptyLength,
} from './rtdb-simplify-exact.js';
import {
  classifyGuard,
  cloneEnv,
  emptyEnv,
  evalKnownGuard,
  flattenOp,
  isBooleanTypedExpr,
  isExistsImpliedCall,
  isNotHasChildrenOf,
  isStrictStaticAncestor,
  isTotalErrorFreeBoolean,
  leafExprKey,
  makeCompactScalar,
  rebuildOp,
  recordExactFalse,
  recordExactTrue,
  recordNegative,
  recordPositive,
  staticSnapshotPath,
  strictLiteralEqTarget,
  totalSnapshotKey,
  totalValSnapshotKey,
  type FactEnv,
  type StaticSnapshotPath,
} from './rtdb-simplify-facts.js';

function isZeroArgCall(node: RtdbExpressionTree, method: string): node is Extract<RtdbExpressionTree, { type: 'call' }> {
  return node.type === 'call' && node.method === method && node.args.length === 0;
}

function pruneStaticAncestorHasChildren(terms: RtdbExpressionTree[], env: FactEnv): RtdbExpressionTree[] {
  const kept: RtdbExpressionTree[] = [];
  const prefixEnv = cloneEnv(env);
  for (let i = 0; i < terms.length; i++) {
    const item = terms[i]!;
    let redundant = false;
    if (isZeroArgCall(item, 'hasChildren')) {
      const anc = staticSnapshotPath(item.receiver);
      if (anc !== null) {
        const scanEnv = cloneEnv(prefixEnv);
        for (let k = i + 1; k < terms.length; k++) {
          const next = terms[k]!;
          if (
            next.type === 'call' &&
            next.args.length === 0 &&
            (next.method === 'exists' || isExistsImpliedCall(next))
          ) {
            const desc = staticSnapshotPath(next.receiver);
            if (desc !== null && isStrictStaticAncestor(anc, desc)) {
              redundant = true;
              break;
            }
          }
          if (!isTotalErrorFreeBoolean(next, scanEnv)) break;
          const ng = classifyGuard(next);
          if (ng !== null) recordPositive(scanEnv, ng);
        }
      }
    }
    if (redundant) continue;
    kept.push(item);
    const kg = classifyGuard(item);
    if (kg !== null) recordPositive(prefixEnv, kg);
  }
  return kept;
}

function negatedStaticHasChildrenPaths(node: RtdbExpressionTree): StaticSnapshotPath[] | null {
  if (node.type !== 'unary' || node.operator !== '!') return null;
  const parts = flattenOp(node.argument, '&&');
  const paths: StaticSnapshotPath[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (!isZeroArgCall(p, 'hasChildren')) return null;
    const sp = staticSnapshotPath(p.receiver);
    if (sp === null) return null;
    paths.push(sp);
  }
  return paths.length > 0 ? paths : null;
}

function pruneNegatedAncestorHasChildren(disjuncts: RtdbExpressionTree[], env: FactEnv): RtdbExpressionTree[] {
  const kept: RtdbExpressionTree[] = [];
  for (let i = 0; i < disjuncts.length; i++) {
    const item = disjuncts[i]!;
    const ancs = negatedStaticHasChildrenPaths(item);
    let redundant = false;
    if (ancs !== null) {
      for (let k = i + 1; k < disjuncts.length; k++) {
        const next = disjuncts[k]!;
        if (
          next.type === 'unary' &&
          next.operator === '!' &&
          next.argument.type === 'call' &&
          next.argument.args.length === 0 &&
          (next.argument.method === 'exists' || isExistsImpliedCall(next.argument))
        ) {
          const desc = staticSnapshotPath(next.argument.receiver);
          if (desc !== null && ancs.every((a) => isStrictStaticAncestor(a, desc))) {
            redundant = true;
            break;
          }
        }
        if (!isTotalErrorFreeBoolean(next, env)) break;
      }
    }
    if (!redundant) kept.push(item);
  }
  return kept;
}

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
        const lk = cur.seenTrue.size > 0 || cur.seenFalse.size > 0 ? leafExprKey(item) : null;
        if (lk !== null) {
          if (cur.seenTrue.has(lk)) {
            recordPositive(cur, g);
            continue;
          }
          if (cur.seenFalse.has(lk)) return failOut();
        }
        recordPositive(cur, g);
        recordExactTrue(cur, item);
        out.push(item);
        continue;
      }
      if (cur.seenTrue.size > 0 || cur.seenFalse.size > 0) {
        const lk = leafExprKey(item);
        if (lk !== null) {
          if (cur.seenTrue.has(lk)) continue;
          if (cur.seenFalse.has(lk)) return failOut();
        }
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
      recordExactTrue(cur, item);
      const litEq = strictLiteralEqTarget(item);
      if (litEq !== null) {
        cur.types.set(litEq.snap, litEq.scalar);
        cur.exists.set(litEq.snap, true);
        cur.scalars.add(litEq.snap);
      }
      out.push(item);
    }
  }

  // Collapse adjacent `X.exists() && X.{hasChildren,isNumber,isString,isBoolean}()`:
  // both evaluate identical receiver AST `X` first and throw identically on invalid `X`.
  for (let i = 0; i < out.length - 1; i++) {
    const curTerm = out[i]!;
    const nextTerm = out[i + 1]!;
    if (
      isZeroArgCall(curTerm, 'exists') &&
      isExistsImpliedCall(nextTerm) &&
      nextTerm.type === 'call' &&
      printRtdbExpressionTree(curTerm.receiver) === printRtdbExpressionTree(nextTerm.receiver)
    ) {
      out.splice(i, 1);
      i--;
    }
  }

  if (!negated && out.length >= 2) {
    const pruned = pruneRedundantTypeBeforeKnownEq(out, env);
    out.length = 0;
    out.push(...pruned);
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
  let compact: RtdbExpressionTree[] = [];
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
  if (compact.length >= 2) {
    compact = pruneStaticAncestorHasChildren(compact, env);
  }
  if (compact.length >= 2) {
    compact = pruneStaticAncestorExists(compact, env);
  }
  if (!negated && compact.length >= 2) {
    compact = pruneAdjacentExactTypeBeforeLitEq(compact);
  }
  if (compact.length >= 2) {
    compact = pruneRedundantNonEmptyLength(compact, env);
  }
  if (!negated && compact.length >= 3) {
    compact = pruneExactScalarBeforeTotalScalarEq(compact, env);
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
  // Preserve boolean-typing check when collapsing a multi-term `&&` to a non-boolean-typed expr.
  if (compact.length === 1 && rawTerms.length >= 2 && !isBooleanTypedExpr(compact[0]!)) {
    compact.push({ type: 'boolean', value: true });
  }
  return rebuildOp('&&', compact);
}

/**
 * Left-distributivity `(E && A) || (E && B) -> E && (A || B)` across consecutive
 * disjuncts sharing an identical leading conjunct `E`. Preserves strict RTDB
 * 4-valued semantics (true, false, runtime error, non-boolean error) because `E`
 * is pure and remains the very first term evaluated in both forms.
 */
function factorLeadingGuards(disjuncts: RtdbExpressionTree[], env: FactEnv, negated: boolean): RtdbExpressionTree[] {
  const result: RtdbExpressionTree[] = [];
  let i = 0;
  while (i < disjuncts.length) {
    const termsI = flattenOp(disjuncts[i]!, '&&');
    if (termsI.length < 2) {
      result.push(disjuncts[i]!);
      i++;
      continue;
    }
    const lead = termsI[0]!;
    const keyI = printRtdbExpressionTree(lead);
    let j = i + 1;
    while (j < disjuncts.length) {
      const termsJ = flattenOp(disjuncts[j]!, '&&');
      if (termsJ.length >= 2 && printRtdbExpressionTree(termsJ[0]!) === keyI) j++;
      else break;
    }
    if (j - i >= 2) {
      const bodies: RtdbExpressionTree[] = [];
      for (let m = i; m < j; m++) {
        bodies.push(rebuildOp('&&', flattenOp(disjuncts[m]!, '&&').slice(1)));
      }
      const innerEnv = cloneEnv(env);
      const gLead = classifyGuard(lead);
      if (gLead !== null) recordPositive(innerEnv, gLead);
      recordExactTrue(innerEnv, lead);
      const innerOr = simplifyNode(rebuildOp('||', bodies), innerEnv, negated, true);
      if (innerOr.type === 'boolean' && innerOr.value) {
        result.push(
          !isBooleanTypedExpr(lead)
            ? rebuildOp('&&', [lead, { type: 'boolean', value: true }])
            : lead,
        );
      } else {
        result.push(rebuildOp('&&', [lead, ...flattenOp(innerOr, '&&')]));
      }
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
      } else if (cur.seenTrue.size > 0 || cur.seenFalse.size > 0) {
        const lk = leafExprKey(item);
        if (lk !== null) {
          if (cur.seenFalse.has(lk)) continue;
          if (cur.seenTrue.has(lk)) {
            if (out.every((x) => isTotalErrorFreeBoolean(x, env))) return { type: 'boolean', value: true };
            out.push({ type: 'boolean', value: true });
            return rebuildOp('||', out);
          }
        }
      }
      recordExactFalse(cur, item);
      out.push(item);
    }
  }
  if (out.length >= 2) out = pruneNegatedAncestorHasChildren(out, env);
  if (out.length >= 2) out = foldNullableScalarEq(out);
  if (out.length >= 3) out = compactExactScalarDisjunction(out);
  if (out.length >= 2) out = factorLeadingGuards(out, env, negated);
  if (out.length >= 2) out = factorTotalDnf(out, env);
  if (out.length >= 2) out = factorTrailingTotalConjuncts(out, env);
  if (out.length >= 2) out = foldStringEnumDisjunctions(out, env);
  if (out.length === 0) return { type: 'boolean', value: false };
  if (out.length === 1 && raw.length >= 2 && !isBooleanTypedExpr(out[0]!)) {
    out.push({ type: 'boolean', value: false });
  }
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
    if (env.seenTrue.size > 0 || env.seenFalse.size > 0) {
      const lk = leafExprKey(node);
      if (lk !== null) {
        if (env.seenTrue.has(lk)) return { type: 'boolean', value: true };
        if (env.seenFalse.has(lk)) return { type: 'boolean', value: false };
      }
    }
    if (expandScalar && g.kind === 'scalar') return makeCompactScalar(g.receiver);
    return node;
  }
  if (env.seenTrue.size > 0 || env.seenFalse.size > 0) {
    const lk = leafExprKey(node);
    if (lk !== null) {
      if (env.seenTrue.has(lk)) return { type: 'boolean', value: true };
      if (env.seenFalse.has(lk)) return { type: 'boolean', value: false };
    }
  }
  if (node.type === 'binary' && node.operator === '&&') return simplifyAnd(node, env, negated);
  if (node.type === 'binary' && node.operator === '||') return simplifyOr(node, env, negated);
  const lenKnown = evalKnownStringLengthComparison(node, env);
  if (lenKnown !== undefined) return { type: 'boolean', value: lenKnown };
  if (node.type === 'unary' && node.operator === '!') {
    const inner = simplifyNode(node.argument, env, true, true);
    if (inner.type === 'boolean') return { type: 'boolean', value: !inner.value };
    return { type: 'unary', operator: '!', argument: inner };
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
    recordExactTrue(posEnv, test);
    recordExactFalse(negEnv, test);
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
