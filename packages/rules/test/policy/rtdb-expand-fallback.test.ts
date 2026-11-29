import { describe, expect, test } from 'bun:test';
import { rtdbRules } from '../../src/api/rtdb.js';
import {
  analyzeHelpers,
  expandRequirementForTarget,
  isUninlinedRtdbFallbackExpr,
} from '../../src/policy/expand-ir.js';
import {
  checkPolicyIR,
  compilePolicy,
  lowerRtdbExpression,
  parsePolicyIR,
  type RtdbBindings,
} from '../../src/policy/index.js';

function buildMultiLetDagPolicy(extraHeader = '', extraLets = '', extraConj = ''): string {
  return `
use extension methods;
${extraHeader}
transition dagTransition {
  require dense_let_dag {
    let base = input.items is map ? input.items : {};
    let s0 = base.get('0', null);
    let s1 = base.get('1', null);
    let s2 = base.get('2', null);
    let s3 = base.get('3', null);
    let u0 = s0 is map && s0.get('owner', null) == input.uid;
    let u1 = s1 is map && s1.get('owner', null) == input.uid;
    let u2 = s2 is map && s2.get('owner', null) == input.uid;
    let u3 = s3 is map && s3.get('owner', null) == input.uid;
    let f0 = s0 is map && s0.get('flag', null) == true;
    let f1 = s1 is map && s1.get('flag', null) == true;
    let f2 = s2 is map && s2.get('flag', null) == true;
    let f3 = s3 is map && s3.get('flag', null) == true;
    let modeA = after is map && !('flag' in after)
      && (input.key == '0' || !u0 || f0)
      && (input.key == '1' || !u1 || f1)
      && (input.key == '2' || !u2 || f2)
      && (input.key == '3' || !u3 || f3);
    let modeB = after is map && after.get('flag', null) == true
      && (input.key == '0' || !u0 || !f0)
      && (input.key == '1' || !u1 || !f1)
      && (input.key == '2' || !u2 || !f2)
      && (input.key == '3' || !u3 || !f3)
      && ((input.key != '0' && u0 && !f0)
        || (input.key != '1' && u1 && !f1)
        || (input.key != '2' && u2 && !f2)
        || (input.key != '3' && u3 && !f3));
    ${extraLets}
    return after == null || ((modeA || modeB)${extraConj});
  }
}
`;
}

describe('expandRequirementForTarget RTDB-only un-inlined let fallback', () => {
  test('lowers dense multi-let DAG for RTDB while keeping Firestore/Storage/default callers strict', () => {
    const src = buildMultiLetDagPolicy();
    const prog = parsePolicyIR(src, 'transition');
    const checked = checkPolicyIR(prog, { expressionLimit: 32768 });
    const analyses = analyzeHelpers(checked.functions, checked.topoOrder);
    const rule = checked.program.transition!.requirements[0]!;

    // Default options (omitted targetUnitLimit: undefined) must NOT expose un-inlined expr.
    const defaultExp = expandRequirementForTarget(rule, checked, analyses, undefined);
    expect(defaultExp.ok).toBe(false);
    expect(defaultExp.budgetExceeded).toBe(true);

    // Numeric targetUnitLimit (Firestore/Storage) must NOT expose un-inlined expr.
    const numericExp = expandRequirementForTarget(rule, checked, analyses, undefined, {
      targetUnitLimit: 1000,
    });
    expect(numericExp.ok).toBe(false);
    expect(numericExp.budgetExceeded).toBe(true);

    // Explicit `targetUnitLimit: null` (RTDB-only) activates bounded un-inlined fallback
    // with full `expandedUnits` across all `rtdbLets` + `rtdbCondition`.
    const rtdbExp = expandRequirementForTarget(rule, checked, analyses, undefined, {
      targetUnitLimit: null,
    });
    expect(rtdbExp.ok).toBe(true);
    expect(rtdbExp.uninlinedLets).toBe(true);
    expect(rtdbExp.budgetExceeded).toBe(false);
    expect(rtdbExp.rtdbLets?.length).toBe(15);
    expect(rtdbExp.expandedUnits).toBeGreaterThan(250);
    expect(isUninlinedRtdbFallbackExpr(rtdbExp.expr!)).toBe(true);
    expect(isUninlinedRtdbFallbackExpr(rtdbExp.rtdbCondition!)).toBe(false);

    // Direct flat retry without lets MUST fail closed.
    const flatRetry = lowerRtdbExpression(rtdbExp.expr!, { after: 'newData' }, {}, []);
    expect(flatRetry.predicate).toBeUndefined();
    expect(flatRetry.problems[0]).toContain('un-inlined let bindings');

    // End-to-end compilePolicy.rtdb() lowers and matches standalone judge().
    const compiled = compilePolicy(src, { expressionLimit: 32768 });
    const fsRow = compiled.firestore({ after: 'request.resource.data' }, 'mixed')[0]!;
    expect(fsRow.predicate).toBeUndefined();
    expect(fsRow.diagnostics.some((d) => d.code === 'EXPRESSION_BUDGET_EXCEEDED')).toBe(true);
    const stRow = compiled.storage({ after: 'request.resource.metadata' }, 'mixed')[0]!;
    expect(stRow.predicate).toBeUndefined();
    expect(stRow.diagnostics.some((d) => d.code === 'EXPRESSION_BUDGET_EXCEEDED')).toBe(true);

    const bindings: RtdbBindings = {
      before: 'data',
      after: 'newData',
      'input.uid': 'auth.uid',
      'input.key': '$k',
      'input.items': { snapshot: 'newData', parent: true, nullable: true },
    };
    const [row] = compiled.rtdb(bindings, 'mixed');
    expect(row!.predicate).toBeDefined();
    expect(row!.enforcement).toBe('gateway and database');

    const rules = rtdbRules({
      rules: { items: { $k: { '.write': row!.predicate! } } },
    });
    const cases = [
      {
        label: 'first own entry allowed',
        k: '0',
        data: { items: {} },
        newData: { owner: 'u1' },
        auth: { uid: 'u1' },
        want: 'ALLOW' as const,
      },
      {
        label: 'duplicate own entry denied',
        k: '1',
        data: { items: { '0': { owner: 'u1' } } },
        newData: { owner: 'u1' },
        auth: { uid: 'u1' },
        want: 'DENY' as const,
      },
      {
        label: 'flagged companion beside own entry allowed',
        k: '1',
        data: { items: { '0': { owner: 'u1' } } },
        newData: { owner: 'u1', flag: true },
        auth: { uid: 'u1' },
        want: 'ALLOW' as const,
      },
      {
        label: 'flagged entry without own entry denied',
        k: '1',
        data: { items: {} },
        newData: { owner: 'u1', flag: true },
        auth: { uid: 'u1' },
        want: 'DENY' as const,
      },
      {
        label: 'delete allowed',
        k: '0',
        data: { items: { '0': { owner: 'u1' } } },
        newData: null,
        auth: { uid: 'u1' },
        want: 'ALLOW' as const,
      },
    ];
    for (const c of cases) {
      const mergedItems: Record<string, unknown> = { ...(c.data.items as Record<string, unknown>) };
      if (c.newData === null) delete mergedItems[c.k];
      else mergedItems[c.k] = c.newData;
      const verdict = compiled.judge({
        before: (c.data.items as Record<string, unknown>)[c.k] ?? null,
        after: c.newData,
        input: { uid: c.auth.uid, key: c.k, items: mergedItems },
      });
      expect(verdict.ok ? 'ALLOW' : 'DENY', `[judge] ${c.label}`).toBe(c.want);
      const [sim] = rules.simulate([
        { operation: 'write', path: `/items/${c.k}`, auth: c.auth, data: c.data, newData: c.newData, now: 1000 },
      ]).cases;
      expect(sim!.unsupported, `[unsup] ${c.label}`).toBe(false);
      expect(sim!.decision, `[sim] ${c.label}`).toBe(c.want);
    }

    // Legacy bindings surface multi-diagnostics instead of aborting behind a single budget error.
    const [legacyRow] = compiled.rtdb({ before: 'data', after: 'newData' }, 'mixed');
    expect(legacyRow!.predicate).toBeUndefined();
    expect(legacyRow!.diagnostics.some((d) => d.code === 'EXPRESSION_BUDGET_EXCEEDED')).toBe(false);
    expect(legacyRow!.diagnostics.filter((d) => d.code === 'MISSING_BINDING').length).toBeGreaterThanOrEqual(3);
  });

  test('blocks flat-retry bypass when caller provides binding matching a let name and unused let fails', () => {
    const src = buildMultiLetDagPolicy('', 'let dead = after.x / 2;');
    const compiled = compilePolicy(src, { expressionLimit: 32768 });
    const [row] = compiled.rtdb(
      {
        before: 'data',
        after: 'newData',
        'input.uid': 'auth.uid',
        'input.key': '$k',
        'input.items': { snapshot: 'newData', parent: true, nullable: true },
        modeA: { snapshot: 'data', type: 'boolean' },
        modeB: { snapshot: 'data', type: 'boolean' },
      },
      'mixed',
    );
    expect(row!.predicate).toBeUndefined();
    expect(row!.reason).toContain('Unsupported RTDB binary operator: /');
  });

  test('prevents helper variable capture when inlining helper with same-named local lets', () => {
    const src = buildMultiLetDagPolicy(
      `function addShadow(p) {
        let a = p + 10;
        let b = a * 2;
        return b;
      }`,
      `let a = after.score;
       let b = addShadow(a);`,
      ` && a == 1 && b == 22`,
    );
    const compiled = compilePolicy(src, { expressionLimit: 32768 });
    const [row] = compiled.rtdb(
      {
        before: 'data',
        after: 'newData',
        'input.uid': 'auth.uid',
        'input.key': '$k',
        'input.items': { snapshot: 'newData', parent: true, nullable: true },
      },
      'mixed',
    );
    expect(row!.predicate).toBeDefined();
    const rules = rtdbRules({ rules: { items: { $k: { '.write': row!.predicate! } } } });
    const okWrite = { owner: 'u1', score: 1 };
    const badWrite = { owner: 'u1', score: 2 };
    expect(
      compiled.judge({ before: null, after: okWrite, input: { uid: 'u1', key: '0', items: { '0': okWrite } } }).ok,
    ).toBe(true);
    expect(
      rules.simulate([{ operation: 'write', path: '/items/0', auth: { uid: 'u1' }, data: {}, newData: okWrite, now: 1000 }]).cases[0]!.decision,
    ).toBe('ALLOW');
    expect(
      compiled.judge({ before: null, after: badWrite, input: { uid: 'u1', key: '0', items: { '0': badWrite } } }).ok,
    ).toBe(false);
    expect(
      rules.simulate([{ operation: 'write', path: '/items/0', auth: { uid: 'u1' }, data: {}, newData: badWrite, now: 1000 }]).cases[0]!.decision,
    ).toBe('DENY');
  });

  test('rejects forbidden prototype map literal keys inside un-inlined fallback lets', () => {
    const src = buildMultiLetDagPolicy('', "let bad = { '__proto__': 1 };");
    const prog = parsePolicyIR(src, 'transition');
    const checked = checkPolicyIR(prog, { expressionLimit: 32768 });
    const analyses = analyzeHelpers(checked.functions, checked.topoOrder);
    const rule = checked.program.transition!.requirements[0]!;
    const exp = expandRequirementForTarget(rule, checked, analyses, undefined, { targetUnitLimit: null });
    expect(exp.ok).toBe(false);
    expect(exp.budgetExceeded).toBe(false);
    expect(exp.problems[0]).toContain('Forbidden map key');
  });

  test('rejects arithmetic, boolean, and diamond-helper exponential bombs quickly on rtdb()', () => {
    const arithChain = ['let v0 = after.x + after.x;'];
    for (let i = 1; i <= 16; i++) arithChain.push(`let v${i} = v${i - 1} + v${i - 1};`);
    const arithPol = compilePolicy(`transition t { require r { ${arithChain.join('\n')} return after.y == v16; } }`, {
      expressionLimit: 32768,
    });
    const t0 = performance.now();
    const [arithRow] = arithPol.rtdb({ before: 'data', after: 'newData' }, 'mixed');
    expect(performance.now() - t0).toBeLessThan(200);
    expect(arithRow!.predicate).toBeUndefined();
    expect(arithRow!.reason).toContain('emission limit');

    const boolChain = ['let b0 = after.x == 1;'];
    for (let i = 1; i <= 16; i++) boolChain.push(`let b${i} = b${i - 1} && b${i - 1};`);
    const boolPol = compilePolicy(`transition t { require r { ${boolChain.join('\n')} return b16; } }`, {
      expressionLimit: 32768,
    });
    const t1 = performance.now();
    const [boolRow] = boolPol.rtdb({ before: 'data', after: 'newData' }, 'mixed');
    expect(performance.now() - t1).toBeLessThan(200);
    expect(boolRow!.predicate).toBeUndefined();
    expect(boolRow!.reason).toContain('emission limit');

    const fns = ['function f0(x) { return x + x; }'];
    for (let i = 1; i <= 10; i++) fns.push(`function f${i}(x) { return f${i - 1}(x) + f${i - 1}(x); }`);
    const helperPol = compilePolicy(`${fns.join('\n')}\ntransition t { require r { let a = f10(after.x); return a == 1; } }`, {
      expressionLimit: 32768,
    });
    const t2 = performance.now();
    const [helperRow] = helperPol.rtdb({ before: 'data', after: 'newData' }, 'mixed');
    expect(performance.now() - t2).toBeLessThan(200);
    expect(helperRow!.predicate).toBeUndefined();
    expect(helperRow!.diagnostics.some((d) => d.code === 'EXPRESSION_BUDGET_EXCEEDED')).toBe(true);
  });

  test('memoizes isDefinitelyBoolean and value let resolution on deep diamond let DAGs', () => {
    const bindings: RtdbBindings = { before: 'data', after: 'newData' };
    const n = 40;

    // Without memoization in isDefinitelyBoolean, n=40 performs 2^40 recursive calls.
    const boolTern = ['let b0 = after.x == 1;'];
    for (let i = 1; i <= n; i++) boolTern.push(`let b${i} = after.c ? b${i - 1} : b${i - 1};`);
    const boolTernPol = compilePolicy(
      `transition t { require r { ${boolTern.join('\n')} return b${n} == true; } }`,
      { expressionLimit: 32768 },
    );
    const t0 = performance.now();
    const [boolTernRow] = boolTernPol.rtdb(bindings, 'mixed');
    expect(performance.now() - t0).toBeLessThan(200);
    expect(boolTernRow!.predicate).toBeUndefined();
    expect(boolTernRow!.reason).toContain('emission limit');

    // Non-boolean leaf (memoizes `false` cleanly across diamond).
    const unknownTern = ['let u0 = after.flag;'];
    for (let i = 1; i <= n; i++) unknownTern.push(`let u${i} = after.c ? u${i - 1} : u${i - 1};`);
    const unknownPol = compilePolicy(
      `transition t { require r { ${unknownTern.join('\n')} return u${n} == false; } }`,
      { expressionLimit: 32768 },
    );
    const t1 = performance.now();
    const [unknownRow] = unknownPol.rtdb(bindings, 'mixed');
    expect(performance.now() - t1).toBeLessThan(200);
    expect(unknownRow!.predicate).toBeUndefined();

    // Without valueCache, snapshot-ternary alwaysMap/hasAll DAGs stay 27 chars (never hit
    // emission limit) while spending O(2^n) time (>9s at n=22).
    const alwaysMap = ['let m0 = after is map ? after : {};'];
    for (let i = 1; i <= n; i++) alwaysMap.push(`let m${i} = m${i - 1} is map ? m${i - 1} : {};`);
    const alwaysMapPol = compilePolicy(
      `use extension methods;\ntransition t { require r { ${alwaysMap.join('\n')} return 'a' in m${n}; } }`,
      { expressionLimit: 32768 },
    );
    const t2 = performance.now();
    const [alwaysMapRow] = alwaysMapPol.rtdb(bindings, 'mixed');
    expect(performance.now() - t2).toBeLessThan(200);
    expect(alwaysMapRow!.predicate).toBe("newData.child('a').exists()");
    const rules = rtdbRules({ rules: { target: { '.write': alwaysMapRow!.predicate! } } });
    for (const [val, want] of [[{ a: 1 }, 'ALLOW'], [{ b: 1 }, 'DENY'], ['scalar', 'DENY'], [null, 'DENY']] as const) {
      const [sim] = rules.simulate([
        { operation: 'write', path: '/target', auth: null, data: {}, newData: val, now: 1_700_000_000_000 },
      ]).cases;
      expect(sim!.unsupported).toBe(false);
      expect(sim!.decision).toBe(want);
      expect(alwaysMapPol.judge({ before: null, after: val, input: {} }).ok).toBe(want === 'ALLOW');
    }

    const hasAllDag = ['let m0 = after is map ? after : {};'];
    for (let i = 1; i <= n; i++) hasAllDag.push(`let m${i} = m${i - 1}.keys().hasAll([]) ? m${i - 1} : {};`);
    const hasAllPol = compilePolicy(
      `use extension methods;\ntransition t { require r { ${hasAllDag.join('\n')} return 'a' in m${n}; } }`,
      { expressionLimit: 32768 },
    );
    const t3 = performance.now();
    const [hasAllRow] = hasAllPol.rtdb(bindings, 'mixed');
    expect(performance.now() - t3).toBeLessThan(200);
    expect(hasAllRow!.predicate).toBe("newData.child('a').exists()");

    // Cache key preserves distinct expectedKind narrowing ('string' vs 'number').
    const dualPol = compilePolicy(
      "transition t { require r { let s = after.a + after.b; return (s + 'c') == 'abc' || (s + 1) == 4; } }",
    );
    const [dualRow] = dualPol.rtdb(bindings, 'mixed');
    expect(dualRow!.predicate).toBeDefined();
    const dualRules = rtdbRules({ rules: { target: { '.write': dualRow!.predicate! } } });
    for (const [val, want] of [
      [{ a: 'a', b: 'b' }, 'ALLOW'],
      [{ a: 1, b: 2 }, 'ALLOW'],
      [{ a: 'a', b: 2 }, 'DENY'],
    ] as const) {
      const [sim] = dualRules.simulate([
        { operation: 'write', path: '/target', auth: null, data: {}, newData: val, now: 1_700_000_000_000 },
      ]).cases;
      expect(sim!.unsupported).toBe(false);
      expect(sim!.decision).toBe(want);
      expect(dualPol.judge({ before: null, after: val, input: {} }).ok).toBe(want === 'ALLOW');
    }
  });
});
