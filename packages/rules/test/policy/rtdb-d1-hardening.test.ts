import { describe, expect, test } from 'bun:test';
import { rtdbRules } from '../../src/api/rtdb.js';
import {
  asPureRulesExpr,
  compilePolicy,
  lowerRtdbExpression,
  parsePolicyIR,
  type RtdbBindings,
} from '../../src/policy/index.js';
import { bindRealtime } from '../../src/policy/placement.js';
import { buildClosedSchemaRules } from '../../src/policy/rtdb.js';

interface SimInput {
  label: string;
  before?: unknown;
  after?: unknown;
  auth?: { uid: string; token?: Record<string, unknown> } | null;
  input?: Record<string, unknown>;
  expectedStandalone: 'ALLOW' | 'DENY';
  expectedRtdb?: 'ALLOW' | 'DENY';
}

function assertPolicyParity(src: string, bindings: RtdbBindings, cases: readonly SimInput[]) {
  const compiled = compilePolicy(src);
  const [row] = compiled.rtdb(bindings, 'mixed');
  expect(row?.predicate, `expected lowered predicate for: ${src} (${row?.reason ?? ''})`).toBeDefined();
  const rules = rtdbRules({ rules: { target: { '.write': row!.predicate! } } });
  for (const c of cases) {
    const verdict = compiled.judge({
      before: c.before ?? null,
      after: c.after ?? null,
      input: c.input ?? {},
    });
    const standalone = verdict.ok ? 'ALLOW' : 'DENY';
    expect(standalone, `[standalone] ${c.label}`).toBe(c.expectedStandalone);
    const [outcome] = rules.simulate([
      {
        operation: 'write',
        path: '/target',
        auth: c.auth ?? null,
        data: c.before == null ? {} : { target: c.before },
        newData: c.after ?? null,
        now: 1_700_000_000_000,
      },
    ]).cases;
    expect(outcome?.unsupported, `[unsupported] ${c.label}: ${outcome?.reason ?? ''}`).toBe(false);
    const wantRtdb = c.expectedRtdb ?? c.expectedStandalone;
    expect(outcome?.decision, `[rtdb] ${c.label}: pred=${row!.predicate!}`).toBe(wantRtdb);
    if (standalone === 'DENY') {
      expect(outcome?.decision, `[fail-open] ${c.label}`).toBe('DENY');
    }
  }
}

function lowerDirect(exprText: string, bindings: RtdbBindings, allowClosedSchema = false) {
  const src = `use extension methods;\ntransition t { require r { return ${exprText}; } }`;
  const prog = parsePolicyIR(src, 'transition');
  const req = prog.transition!.requirements[0]!;
  return lowerRtdbExpression(
    asPureRulesExpr(req.condition),
    bindings,
    { defaultLeafType: 'any', checkTiming: true, allowClosedSchema },
    req.lets.map((l) => ({ name: l.name, value: asPureRulesExpr(l.value) })),
  );
}

describe('RTDB lowering soundness hardening (D1-1..D1-3)', () => {
  test('D1-1: non-nullable child literal-boolean equality keeps definedness guard in ternaries (C1-C4)', () => {
    const bindings: RtdbBindings = { before: 'data', after: 'newData' };

    // C1: missing flag on `after.flag == true ? 1 : 2`
    assertPolicyParity(
      'transition t { require r { return ((after.flag == true) ? 1 : 2) == 2; } }',
      bindings,
      [
        { label: 'C1 missing flag', after: { other: 1 }, expectedStandalone: 'DENY' },
        { label: 'C1 false flag', after: { flag: false }, expectedStandalone: 'ALLOW' },
        { label: 'C1 string flag', after: { flag: 'yes' }, expectedStandalone: 'ALLOW' },
        { label: 'C1 map flag', after: { flag: { k: 1 } }, expectedStandalone: 'ALLOW' },
        { label: 'C1 true flag', after: { flag: true }, expectedStandalone: 'DENY' },
      ],
    );

    // C1 through && propagation
    assertPolicyParity(
      'transition t { require r { return ((after.flag == true && true) ? 1 : 2) == 2; } }',
      bindings,
      [
        { label: 'C1 && missing flag', after: { other: 1 }, expectedStandalone: 'DENY' },
        { label: 'C1 && false flag', after: { flag: false }, expectedStandalone: 'ALLOW' },
        { label: 'C1 && true flag', after: { flag: true }, expectedStandalone: 'DENY' },
      ],
    );

    // C2: negated literal-boolean equality
    assertPolicyParity(
      'transition t { require r { return ((after.flag != true) ? 1 : 2) == 2; } }',
      bindings,
      [
        { label: 'C2 missing flag', after: { other: 1 }, expectedStandalone: 'DENY' },
        { label: 'C2 true flag', after: { flag: true }, expectedStandalone: 'ALLOW' },
        { label: 'C2 false flag', after: { flag: false }, expectedStandalone: 'DENY' },
      ],
    );

    // C3: snapshot ternary taking alternate null on missing flag
    assertPolicyParity(
      'transition t { require r { return ((after.flag == true) ? after.other : null) == null; } }',
      bindings,
      [
        { label: 'C3 missing flag', after: { other: 1 }, expectedStandalone: 'DENY' },
        { label: 'C3 false flag', after: { flag: false, other: 1 }, expectedStandalone: 'ALLOW' },
        { label: 'C3 true flag', after: { flag: true, other: 1 }, expectedStandalone: 'DENY' },
      ],
    );

    // C4: snapshot ternary taking alternate child on missing flag
    assertPolicyParity(
      'transition t { require r { return ((after.flag == true) ? null : after.other) == 99; } }',
      bindings,
      [
        { label: 'C4 missing flag', after: { other: 99 }, expectedStandalone: 'DENY' },
        { label: 'C4 false flag', after: { flag: false, other: 99 }, expectedStandalone: 'ALLOW' },
        { label: 'C4 true flag', after: { flag: true, other: 99 }, expectedStandalone: 'DENY' },
      ],
    );

    // Nullable `.get()` remains exact and allows absent key as null
    assertPolicyParity(
      "use extension methods;\ntransition t { require r { return ((after.get('flag', null) == true) ? 1 : 2) == 2; } }",
      bindings,
      [
        { label: 'nullable absent flag', after: { other: 1 }, expectedStandalone: 'ALLOW' },
        { label: 'nullable map flag', after: { flag: { k: 1 } }, expectedStandalone: 'ALLOW' },
        { label: 'nullable true flag', after: { flag: true }, expectedStandalone: 'DENY' },
      ],
    );

    // Explicit typed boolean leaf still guards non-boolean/missing via `isBoolean()`
    assertPolicyParity(
      'transition t { require r { return ((after.flag == true) ? 1 : 2) == 2; } }',
      {
        before: 'data',
        after: 'newData',
        'after.flag': { snapshot: 'newData', path: 'flag', type: 'boolean' },
      },
      [
        { label: 'typed bool missing', after: { other: 1 }, expectedStandalone: 'DENY' },
        { label: 'typed bool false', after: { flag: false }, expectedStandalone: 'ALLOW' },
        { label: 'typed bool true', after: { flag: true }, expectedStandalone: 'DENY' },
      ],
    );
  });

  test('D1-2: auth.token claim vs snapshot equality keeps definedness guard in ternaries (C5-C8)', () => {
    const bindings: RtdbBindings = {
      before: 'data',
      after: 'newData',
      'input.claim': 'auth.token.x',
    };

    // C5 & C6: missing child and nested map child in snapshot ternary
    assertPolicyParity(
      'transition t { require r { return ((input.claim != after.y) ? after.a : null) == null; } }',
      bindings,
      [
        {
          label: 'C5 missing child y',
          after: { a: 1 },
          auth: { uid: 'u1', token: { x: 'hi' } },
          input: { claim: 'hi' },
          expectedStandalone: 'DENY',
        },
        {
          label: 'C6 nested map child y',
          after: { a: 1, y: { k: 1 } },
          auth: { uid: 'u1', token: { x: 'hi' } },
          input: { claim: 'hi' },
          expectedStandalone: 'DENY',
        },
        {
          label: 'C5/C6 matching scalar allows null branch',
          after: { a: 1, y: 'hi' },
          auth: { uid: 'u1', token: { x: 'hi' } },
          input: { claim: 'hi' },
          expectedStandalone: 'ALLOW',
        },
        {
          label: 'C5/C6 differing scalar takes after.a != null',
          after: { a: 1, y: 'bye' },
          auth: { uid: 'u1', token: { x: 'hi' } },
          input: { claim: 'hi' },
          expectedStandalone: 'DENY',
        },
      ],
    );

    // C7: claim == root map snapshot in value ternary
    assertPolicyParity(
      'transition t { require r { return ((input.claim == after) ? 1 : 2) == 2; } }',
      bindings,
      [
        {
          label: 'C7 equal map fails closed',
          after: { k: 1 },
          auth: { uid: 'u1', token: { x: { k: 1 } } },
          input: { claim: { k: 1 } },
          expectedStandalone: 'DENY',
        },
        {
          label: 'C7 differing scalar allows',
          after: 'other',
          auth: { uid: 'u1', token: { x: 'hi' } },
          input: { claim: 'hi' },
          expectedStandalone: 'ALLOW',
        },
        {
          label: 'C7 null auth vs present map allows',
          after: { k: 1 },
          auth: null,
          input: { claim: null },
          expectedStandalone: 'ALLOW',
        },
      ],
    );

    // C8: claim != root map snapshot in value ternary
    assertPolicyParity(
      'transition t { require r { return ((input.claim != after) ? 1 : 2) == 2; } }',
      bindings,
      [
        {
          label: 'C8 scalar claim vs map fails closed',
          after: { k: 1 },
          auth: { uid: 'u1', token: { x: 'hi' } },
          input: { claim: 'hi' },
          expectedStandalone: 'DENY',
        },
        {
          label: 'C8 equal scalar allows',
          after: 'hi',
          auth: { uid: 'u1', token: { x: 'hi' } },
          input: { claim: 'hi' },
          expectedStandalone: 'ALLOW',
        },
        {
          label: 'C8 both absent null allows',
          after: null,
          auth: null,
          input: { claim: null },
          expectedStandalone: 'ALLOW',
        },
      ],
    );
  });

  test('D1-3: unsafe boolean ternary equality against auth.uid/auth.token/auth/emptyMap fails closed (C9-C11)', () => {
    const bindings: RtdbBindings = {
      before: 'data',
      after: 'newData',
      'after.flag': { snapshot: 'newData', path: 'flag', type: 'boolean' },
      'input.uid': 'auth.uid',
      'input.admin': 'auth.token.admin',
      'input.auth': 'auth',
    };

    // C9: unsafe boolean != auth.uid (left and symmetric right)
    for (const [tag, expr] of [
      ['C9 lhs', '(after.missing ? after.flag : true) != input.uid'],
      ['C9 rhs', 'input.uid != (after.missing ? after.flag : true)'],
    ] as const) {
      assertPolicyParity(
        `transition t { require r { return ${expr}; } }`,
        bindings,
        [
          { label: `${tag} missing cond`, after: { flag: true }, auth: { uid: 'u1' }, input: { uid: 'u1' }, expectedStandalone: 'DENY' },
          { label: `${tag} defined false`, after: { missing: false, flag: true }, auth: { uid: 'u1' }, input: { uid: 'u1' }, expectedStandalone: 'ALLOW' },
          { label: `${tag} defined true`, after: { missing: true, flag: false }, auth: { uid: 'u1' }, input: { uid: 'u1' }, expectedStandalone: 'ALLOW' },
        ],
      );
    }

    // C10: unsafe boolean == auth.token.admin
    for (const [tag, expr] of [
      ['C10 lhs', '(after.missing ? after.flag : true) == input.admin'],
      ['C10 rhs', 'input.admin == (after.missing ? after.flag : true)'],
    ] as const) {
      assertPolicyParity(
        `transition t { require r { return ${expr}; } }`,
        bindings,
        [
          {
            label: `${tag} missing cond vs false claim`,
            after: { flag: true },
            auth: { uid: 'u1', token: { admin: false } },
            input: { admin: false },
            expectedStandalone: 'DENY',
          },
          {
            label: `${tag} defined false cond (true) vs true claim`,
            after: { missing: false, flag: false },
            auth: { uid: 'u1', token: { admin: true } },
            input: { admin: true },
            expectedStandalone: 'ALLOW',
          },
        ],
      );
    }

    // C11: unsafe boolean != auth.token.admin
    assertPolicyParity(
      'transition t { require r { return (after.missing ? after.flag : true) != input.admin; } }',
      bindings,
      [
        {
          label: 'C11 missing cond vs true claim',
          after: { flag: true },
          auth: { uid: 'u1', token: { admin: true } },
          input: { admin: true },
          expectedStandalone: 'DENY',
        },
        {
          label: 'C11 defined false cond (true) vs false claim',
          after: { missing: false, flag: false },
          auth: { uid: 'u1', token: { admin: false } },
          input: { admin: false },
          expectedStandalone: 'ALLOW',
        },
        {
          label: 'C11 defined false cond (true) vs true claim',
          after: { missing: false, flag: false },
          auth: { uid: 'u1', token: { admin: true } },
          input: { admin: true },
          expectedStandalone: 'DENY',
        },
      ],
    );

    // authObj and emptyMap also guard definedness instead of leaking
    assertPolicyParity(
      'transition t { require r { return (after.missing ? after.flag : true) != input.auth; } }',
      bindings,
      [
        { label: 'authObj missing cond', after: { flag: true }, auth: { uid: 'u1' }, input: { auth: { uid: 'u1' } }, expectedStandalone: 'DENY' },
        { label: 'authObj defined cond', after: { missing: false, flag: true }, auth: { uid: 'u1' }, input: { auth: { uid: 'u1' } }, expectedStandalone: 'ALLOW' },
      ],
    );
    assertPolicyParity(
      'transition t { require r { return (after.missing ? after.flag : true) != {}; } }',
      bindings,
      [
        { label: 'emptyMap missing cond', after: { flag: true }, expectedStandalone: 'DENY' },
        { label: 'emptyMap defined cond', after: { missing: false, flag: true }, expectedStandalone: 'ALLOW' },
      ],
    );

    // Unhandled unsafe-boolean comparison against number/string fails closed
    const numRes = lowerDirect('(after.missing ? after.flag : true) != 1', bindings);
    expect(numRes.predicate).toBeUndefined();
    expect(numRes.problems.some((p) => p.includes('Unsupported RTDB equality between boolean and number'))).toBe(true);
    const strRes = lowerDirect('1 != (after.missing ? after.flag : true)', bindings);
    expect(strRes.predicate).toBeUndefined();
  });

  test('bindRealtime ignores closedSchemas on unlowered residual rows in mixed mode', () => {
    const bindings: RtdbBindings = { before: 'data', after: 'newData' };
    const residual = lowerDirect(
      "after == null || (after is map && after.keys().hasOnly(['a', 'b']))",
      bindings,
      false,
    );
    expect(residual.predicate).toBeUndefined();
    expect(residual.closedSchemas).toEqual([{ path: [], allowedKeys: ['a', 'b'] }]);

    const lowered = lowerDirect('after == null || after.a == 1', bindings, false);
    expect(lowered.predicate).toBeDefined();

    const rows = [
      { requirement: 'keys', reason: 'needs $other', predicate: residual.predicate, closedSchemas: residual.closedSchemas },
      { requirement: 'a_eq', reason: 'ok', predicate: lowered.predicate },
    ];
    const bound = bindRealtime({ path: '/items/$id', bindings, mode: 'mixed' }, rows);
    expect(bound.closedSchemas).toBeUndefined();
    expect(() =>
      bound.verify({ rules: { items: { $id: { '.validate': lowered.predicate! } } } }),
    ).not.toThrow();

    // Explicit placement.closedSchemas and lowered closedSchemas remain enforced
    const closedLowered = lowerDirect(
      "after == null || (after is map && after.keys().hasOnly(['a', 'b']))",
      bindings,
      true,
    );
    const enforced = bindRealtime(
      { path: '/items/$id', bindings, mode: 'mixed' },
      [{ requirement: 'keys', reason: 'ok', predicate: closedLowered.predicate, closedSchemas: closedLowered.closedSchemas }],
    );
    expect(() =>
      enforced.verify({ rules: { items: { $id: { '.validate': closedLowered.predicate! } } } }),
    ).toThrow('Missing closed-schema');
    expect(() =>
      enforced.verify({
        rules: { items: { $id: { '.validate': closedLowered.predicate!, ...buildClosedSchemaRules(['a', 'b']) } } },
      }),
    ).not.toThrow();
  });

  test('stepMember and .get() enforce the 32-segment RTDB path depth cap across chained lets', () => {
    const buildChained = (hops: number) => {
      const lets = ['let s0 = after;'];
      for (let i = 1; i <= hops; i++) lets.push(`let s${i} = s${i - 1}.k;`);
      return `transition t { require r { ${lets.join(' ')} return s${hops} == 1; } }`;
    };
    const bindings: RtdbBindings = { before: 'data', after: 'newData' };

    const ok32 = parsePolicyIR(buildChained(32), 'transition').transition!.requirements[0]!;
    const res32 = lowerRtdbExpression(
      asPureRulesExpr(ok32.condition),
      bindings,
      { defaultLeafType: 'any', checkTiming: true },
      ok32.lets.map((l) => ({ name: l.name, value: asPureRulesExpr(l.value) })),
    );
    expect(res32.predicate).toBeDefined();
    expect(res32.problems).toEqual([]);

    const over35 = parsePolicyIR(buildChained(35), 'transition').transition!.requirements[0]!;
    const res35 = lowerRtdbExpression(
      asPureRulesExpr(over35.condition),
      bindings,
      { defaultLeafType: 'any', checkTiming: true },
      over35.lets.map((l) => ({ name: l.name, value: asPureRulesExpr(l.value) })),
    );
    expect(res35.predicate).toBeUndefined();
    expect(res35.problems.some((p) => p.includes('exceeds max depth (32)'))).toBe(true);

    // Mixed binding depth (30) + .get() (3 hops -> 33) also trips the cap
    const deepPath = Array.from({ length: 30 }, () => 'k').join('/');
    const getOver = lowerDirect(
      "after.get('a', null).get('b', null).get('c', null) == 1",
      { after: { snapshot: 'newData', path: deepPath } },
    );
    expect(getOver.predicate).toBeUndefined();
    expect(getOver.problems.some((p) => p.includes('exceeds max depth (32)'))).toBe(true);
  });

  test('inExpr and keys().hasAll()/hasOnly() enforce the 32-segment RTDB path depth cap', () => {
    const path31 = Array.from({ length: 31 }, () => 'k').join('/');
    const path32 = Array.from({ length: 32 }, () => 'k').join('/');
    const b31: RtdbBindings = { after: { snapshot: 'newData', path: path31 }, key: { snapshot: 'newData', path: 'k' } };
    const b32: RtdbBindings = { after: { snapshot: 'newData', path: path32 }, key: { snapshot: 'newData', path: 'k' } };

    for (const expr of ["'x' in after", 'key in after', "after.keys().hasAll(['x'])"]) {
      const ok = lowerDirect(expr, b31);
      expect(ok.predicate, `expected depth-32 allowed for ${expr}`).toBeDefined();
      const over = lowerDirect(expr, b32);
      expect(over.predicate, `expected depth-33 rejected for ${expr}`).toBeUndefined();
      expect(over.problems.some((p) => p.includes('exceeds max depth (32)'))).toBe(true);
    }

    // Empty hasAll([]) checks only .hasChildren() on the depth-32 node itself (no depth-33 child).
    const emptyOk = lowerDirect('after.keys().hasAll([])', b32);
    expect(emptyOk.predicate).toBeDefined();

    // hasOnly() requires a companion $other: false child at pathDepth + 1.
    const only31 = lowerDirect("after.keys().hasOnly(['x'])", b31, true);
    expect(only31.predicate).toBeDefined();
    expect(only31.closedSchemas?.length).toBe(1);

    const only32 = lowerDirect("after.keys().hasOnly(['x'])", b32, true);
    expect(only32.predicate).toBeUndefined();
    expect(only32.closedSchemas).toBeUndefined();
    expect(only32.problems.some((p) => p.includes('exceeds max depth (32)'))).toBe(true);
  });
});
