import { describe, expect, test } from 'bun:test';
import { simplifyRtdbPredicate } from '../../src/policy/rtdb-simplify.js';
import {
  DataSnapshot,
  RtdbRuleRuntimeError,
  evaluateRtdbExpression,
} from '../../src/rtdb/grammar/simulator.js';
import { validateExpression } from '../../src/rtdb/grammar/validator.js';

type Outcome = { ok: true; value: unknown } | { ok: false; kind: 'runtime' };

function evalOutcome(
  raw: string,
  opts: {
    auth?: Record<string, unknown> | null;
    data?: unknown;
    newData?: unknown;
    root?: unknown;
    path?: string;
    vars?: Record<string, string>;
  },
): Outcome {
  const path = opts.path ?? '/items/x';
  const rootVal = opts.root !== undefined ? opts.root : { items: { x: opts.data ?? null } };
  try {
    const value = evaluateRtdbExpression(raw, {
      auth: opts.auth === undefined ? { uid: 'u1' } : opts.auth,
      data: new DataSnapshot(opts.data ?? null, path, rootVal),
      newData: new DataSnapshot(opts.newData ?? null, path, rootVal),
      root: new DataSnapshot(rootVal, '/'),
      now: 1700000000000,
      pathVariableBindings: opts.vars ?? {},
    });
    return { ok: true, value };
  } catch (err) {
    if (err instanceof RtdbRuleRuntimeError) return { ok: false, kind: 'runtime' };
    throw err;
  }
}

function assertSame4Valued(
  raw: string,
  simplified: string,
  opts: Parameters<typeof evalOutcome>[1],
): void {
  expect(evalOutcome(simplified, opts)).toEqual(evalOutcome(raw, opts));
  expect(evalOutcome(`!(${simplified})`, opts)).toEqual(evalOutcome(`!(${raw})`, opts));
  expect(evalOutcome(`(${simplified}) || true`, opts)).toEqual(evalOutcome(`(${raw}) || true`, opts));
}

const MATRIX_VALUES: readonly unknown[] = [
  null,
  0,
  -0,
  1,
  -1,
  '',
  '0',
  'alpha',
  'beta',
  '\uD83D\uDE00',
  true,
  false,
  {},
  [],
  [null],
  [1],
  { nested: 1 },
  { '.priority': 1 },
  { '.value': null, '.priority': 1 },
  { '.value': '', '.priority': 1 },
  { '.value': 0, '.priority': 1 },
  { '.value': false, '.priority': 1 },
  { '.value': 'alpha', '.priority': 2 },
];

describe('rtdb-simplify-exact (pure algebraic exact-AST and nullable-scalar passes)', () => {
  test('folds total static nullable-scalar equality across full 23x23 matrix (both orders & ===)', () => {
    const cases = [
      "!newData.child('r/0').exists() && !data.child('r/0').exists() || newData.child('r/0').exists() && !newData.child('r/0').hasChildren() && newData.child('r/0').val() == data.child('r/0').val()",
      "newData.child('r/0').exists() && !newData.child('r/0').hasChildren() && data.child('r/0').val() == newData.child('r/0').val() || !data.child('r/0').exists() && !newData.child('r/0').exists()",
      "!data.child('r/0').exists() && !newData.child('r/0').exists() || data.child('r/0').exists() && !data.child('r/0').hasChildren() && data.child('r/0').val() === newData.child('r/0').val()",
    ];
    for (const raw of cases) {
      const simplified = simplifyRtdbPredicate(raw);
      expect(simplified.length).toBeLessThan(raw.length);
      expect(simplified).not.toContain('.exists()');
      expect(validateExpression(simplified, 'validate', [])).toEqual([]);
      for (const dv of MATRIX_VALUES) {
        for (const nv of MATRIX_VALUES) {
          expect(
            evalOutcome(simplified, { data: { r: { '0': dv } }, newData: { r: { '0': nv } } }),
          ).toEqual(
            evalOutcome(raw, { data: { r: { '0': dv } }, newData: { r: { '0': nv } } }),
          );
        }
      }
    }
    // Also verify dot/priority paths and mismatched sibling pairs do not break semantics.
    const mismatch =
      "!newData.child('a').exists() && !data.child('b').exists() || newData.child('a').exists() && !newData.child('a').hasChildren() && newData.child('a').val() == data.child('c').val()";
    expect(simplifyRtdbPredicate(mismatch)).toContain('.exists()');
    const selfEq =
      "!data.child('a').exists() && !data.child('a').exists() || data.child('a').exists() && !data.child('a').hasChildren() && data.child('a').val() == data.child('a').val()";
    const selfSimp = simplifyRtdbPredicate(selfEq);
    for (const dv of MATRIX_VALUES) {
      assertSame4Valued(selfEq, selfSimp, { data: { a: dv } });
    }
  }, 60_000);

  test('never folds nullable-scalar equality on non-total dynamic or parent() paths', () => {
    const dyn =
      "!root.child('r').child($slot).exists() && !data.child('x').exists() || root.child('r').child($slot).exists() && !root.child('r').child($slot).hasChildren() && root.child('r').child($slot).val() == data.child('x').val()";
    expect(simplifyRtdbPredicate(dyn)).toContain('.exists()');
    const par =
      "!data.parent().exists() && !newData.exists() || data.parent().exists() && !data.parent().hasChildren() && data.parent().val() == newData.val()";
    const parSimp = simplifyRtdbPredicate(par);
    expect(parSimp).toContain('.exists()');
    assertSame4Valued(par, parSimp, { path: '/', data: null, newData: null });
  });

  test('prunes strictly adjacent dynamic/wildcard type guard before matching finite literal eq', () => {
    const raw =
      "root.child('rooms').child($session).child('game').isString() && root.child('rooms').child($session).child('game').val() == 'floor-is-lava' && root.child('rooms').child($session).child('open').isBoolean() && true == root.child('rooms').child($session).child('open').val()";
    const simp = simplifyRtdbPredicate(raw);
    expect(simp).toBe(
      "root.child('rooms').child($session).child('game').val() == 'floor-is-lava' && true == root.child('rooms').child($session).child('open').val()",
    );
    expect(validateExpression(simp, 'validate', ['session'])).toEqual([]);
    const states = [
      { root: { rooms: { s1: { game: 'floor-is-lava', open: true } } }, vars: { session: 's1' } },
      { root: { rooms: { s1: { game: 'other', open: true } } }, vars: { session: 's1' } },
      { root: { rooms: { s1: { game: { nested: 1 }, open: 'true' } } }, vars: { session: 's1' } },
      { root: {}, vars: { session: 's1' } },
      // Missing/unbound wildcard errors identically.
      { root: {}, vars: {} },
    ];
    for (const st of states) assertSame4Valued(raw, simp, st);

    // Parent() throwing on root preserves runtime error.
    const rootPar = "data.parent().isString() && data.parent().val() == 'x'";
    const rootParSimp = simplifyRtdbPredicate(rootPar);
    expect(rootParSimp).toBe("data.parent().val() == 'x'");
    assertSame4Valued(rootPar, rootParSimp, { path: '/', data: 'x' });

    // Dynamic child with non-string arg throws identically.
    const dynBad = "root.child(data.child('k').val()).isNumber() && root.child(data.child('k').val()).val() == -0";
    const dynBadSimp = simplifyRtdbPredicate(dynBad);
    expect(dynBadSimp).toBe("root.child(data.child('k').val()).val() == -0");
    assertSame4Valued(dynBad, dynBadSimp, { data: { k: 123 }, root: { '123': 0 } });
    assertSame4Valued(dynBad, dynBadSimp, { data: { k: 'a' }, root: { a: 0 } });
    assertSame4Valued(dynBad, dynBadSimp, { data: { k: 'a' }, root: { a: '0' } });

    // Non-finite numeric literal (1e400) and mismatched scalar type are NOT pruned.
    const infRaw = "root.child($s).isNumber() && root.child($s).val() == 1e400";
    expect(simplifyRtdbPredicate(infRaw)).toContain('.isNumber()');
    const misRaw = "root.child($s).isString() && root.child($s).val() == 1";
    expect(simplifyRtdbPredicate(misRaw)).toContain('.isString()');
    const negRaw = "!(root.child($s).isString() && root.child($s).val() == 'a')";
    expect(simplifyRtdbPredicate(negRaw)).toContain('.isString()');
  });

  test('compacts dynamic 3-way scalar disjunction and drops it before known total scalar eq', () => {
    const standalone =
      "data.child('roster').child($slot).isBoolean() || data.child('roster').child($slot).isNumber() || data.child('roster').child($slot).isString()";
    const standSimp = simplifyRtdbPredicate(standalone);
    expect(standSimp).toBe(
      "data.child('roster').child($slot).exists() && !data.child('roster').child($slot).hasChildren()",
    );
    expect(validateExpression(standSimp, 'validate', ['slot'])).toEqual([]);
    for (const v of MATRIX_VALUES) {
      assertSame4Valued(standalone, standSimp, { data: { roster: { '0': v } }, vars: { slot: '0' } });
    }
    // Unbound wildcard throws identically.
    assertSame4Valued(standalone, standSimp, { data: {}, vars: {} });

    // Followed immediately by equality against proven total scalar drops both exists & !hasChildren.
    const chained =
      "newData.child('uid').exists() && !newData.child('uid').hasChildren() && (data.child('roster').child(newData.child('slot').val()).isNumber() || data.child('roster').child(newData.child('slot').val()).isString() || data.child('roster').child(newData.child('slot').val()).isBoolean()) && newData.child('uid').val() == data.child('roster').child(newData.child('slot').val()).val()";
    const chainedSimp = simplifyRtdbPredicate(chained);
    expect(chainedSimp).toBe(
      "newData.child('uid').exists() && !newData.child('uid').hasChildren() && newData.child('uid').val() == data.child('roster').child(newData.child('slot').val()).val()",
    );
    for (const u of [null, '', 'u1', 0, false, { nested: 1 }]) {
      for (const s of ['0', 123, null]) {
        for (const r of [null, '', 'u1', 'u2', 0, false, {}, { nested: 1 }, { '.priority': 1 }]) {
          assertSame4Valued(chained, chainedSimp, {
            data: { roster: { '0': r } },
            newData: { uid: u, slot: s },
          });
        }
      }
    }

    // Must NOT drop when `A` is NOT proven scalar.
    const unguarded =
      "(data.child('roster').child($slot).isNumber() || data.child('roster').child($slot).isString() || data.child('roster').child($slot).isBoolean()) && newData.child('uid').val() == data.child('roster').child($slot).val()";
    const unguardedSimp = simplifyRtdbPredicate(unguarded);
    expect(unguardedSimp).toContain('.exists()');
    assertSame4Valued(unguarded, unguardedSimp, { data: {}, newData: {}, vars: { slot: '0' } });
  }, 60_000);

  test('prunes redundant non-empty string length check only when receiver is known string', () => {
    const afterNe =
      "newData.child('s').isString() && newData.child('s').val() != '' && newData.child('s').val().length > 0";
    expect(simplifyRtdbPredicate(afterNe)).toBe(
      "newData.child('s').isString() && newData.child('s').val() != ''",
    );
    const beforeNe =
      "newData.child('s').isString() && newData.child('s').val().length >= 1 && '' !== newData.child('s').val()";
    expect(simplifyRtdbPredicate(beforeNe)).toBe(
      "newData.child('s').isString() && '' !== newData.child('s').val()",
    );
    const dynamicKnown =
      "root.child($k).isString() && 0 < root.child($k).val().length && root.child($k).val() != ''";
    expect(simplifyRtdbPredicate(dynamicKnown)).toBe(
      "root.child($k).isString() && root.child($k).val() != ''",
    );
    for (const v of MATRIX_VALUES) {
      assertSame4Valued(afterNe, simplifyRtdbPredicate(afterNe), { newData: { s: v } });
      assertSame4Valued(beforeNe, simplifyRtdbPredicate(beforeNe), { newData: { s: v } });
    }
    // Without isString(), non-string throws on .length > 0 -- must NOT prune!
    const unguarded = "newData.child('s').val() != '' && newData.child('s').val().length > 0";
    const unguardedSimp = simplifyRtdbPredicate(unguarded);
    expect(unguardedSimp).toContain('.length > 0');
    assertSame4Valued(unguarded, unguardedSimp, { newData: { s: 42 } });
    assertSame4Valued(unguarded, unguardedSimp, { newData: { s: null } });
  });

  test('propagates equality duality (== <-> !=, === <-> !==) while preserving throwing prefixes', () => {
    const authBranch =
      "auth != null && auth.uid != null && (root.child('rooms').child($s).child('host').val() == auth.uid || (auth == null || auth.uid == null) && !root.child('rooms').child($s).child('host').exists())";
    const authSimp = simplifyRtdbPredicate(authBranch);
    expect(authSimp).toBe(
      "auth != null && auth.uid != null && root.child('rooms').child($s).child('host').val() == auth.uid",
    );
    for (const auth of [null, {}, { uid: null }, { uid: 'u1' }, { uid: 'u2' }]) {
      for (const host of [null, 'u1', 'u2', { nested: 1 }]) {
        assertSame4Valued(authBranch, authSimp, {
          auth,
          root: { rooms: { r1: { host } } },
          vars: { s: 'r1' },
        });
      }
    }

    // Total tautology & contradiction collapse cleanly.
    expect(simplifyRtdbPredicate("data.child('a').val() == 1 || data.child('a').val() != 1")).toBe('true');
    expect(simplifyRtdbPredicate("data.child('a').val() === 1 && data.child('a').val() !== 1")).toBe('false');

    // Throwing snapshot equality prefix MUST stay preserved!
    const throwingOr = "data == 'x' || data != 'x'";
    const throwingOrSimp = simplifyRtdbPredicate(throwingOr);
    expect(throwingOrSimp).toBe("data == 'x' || true");
    assertSame4Valued(throwingOr, throwingOrSimp, { data: 'x' });

    const throwingAnd = "data == 'x' && data != 'x'";
    const throwingAndSimp = simplifyRtdbPredicate(throwingAnd);
    expect(throwingAndSimp).toBe("data == 'x' && false");
    assertSame4Valued(throwingAnd, throwingAndSimp, { data: 'x' });

    // Object self-equality and negated equality `!(a == b)` stay exact.
    const negEq = "!(data.child('a').val() == data.child('a').val()) && data.child('a').val() != data.child('a').val()";
    const negEqSimp = simplifyRtdbPredicate(negEq);
    for (const v of [null, 1, 'x', { nested: 1 }]) {
      assertSame4Valued(negEq, negEqSimp, { data: { a: v } });
    }
  });
});
