import { describe, expect, test } from 'bun:test';
import { compilePolicy } from '../../src/policy/index.js';
import { bindRealtime } from '../../src/policy/placement.js';
import { simplifyRtdbPredicate } from '../../src/policy/rtdb-simplify.js';
import { DataSnapshot, RtdbRuleRuntimeError, evaluateRtdbExpression } from '../../src/rtdb/grammar/simulator.js';
import { validateExpression } from '../../src/rtdb/grammar/validator.js';

type Outcome = { ok: true; value: unknown } | { ok: false; error: string };

function runExpr(raw: string, dataVal: unknown, newDataVal: unknown, path = '/items/x'): Outcome {
  try {
    const value = evaluateRtdbExpression(raw, {
      auth: { uid: 'u1' },
      data: new DataSnapshot(dataVal, path, { items: { x: dataVal } }),
      newData: new DataSnapshot(newDataVal, path, { items: { x: newDataVal } }),
      root: new DataSnapshot({ items: { x: dataVal } }, '/'),
      now: 1700000000000,
      pathVariableBindings: {},
    });
    return { ok: true, value };
  } catch (err) {
    if (err instanceof RtdbRuleRuntimeError) return { ok: false, error: err.message };
    throw err;
  }
}

const PROBE_VALUES: readonly unknown[] = [
  null,
  0,
  1,
  -1,
  1.5,
  '',
  '0',
  '1',
  'true',
  'alpha',
  'beta',
  true,
  false,
  {},
  { nested: 1 },
  { '.value': 0, '.priority': 1 },
  { '.value': 'alpha', '.priority': 2 },
  { '.priority': 3 },
  [1],
];

describe('simplifyRtdbPredicate', () => {
  test('deduplicates repeated type guards and flattens associative parentheses', () => {
    const raw =
      '((!newData.exists()) || ((newData.child("x").isNumber() && (newData.child("x").isNumber() && (newData.child("x").val() >= (-40)))) && (newData.child("x").isNumber() && (newData.child("x").val() <= 400))))';
    const simplified = simplifyRtdbPredicate(raw);
    expect(simplified).toBe(
      "!newData.exists() || newData.child('x').isNumber() && newData.child('x').val() >= -40 && newData.child('x').val() <= 400",
    );
    expect(simplifyRtdbPredicate(simplified)).toBe(simplified);
    expect(validateExpression(simplified, 'validate')).toEqual([]);
  });

  test('prunes contradictory ordering branches and redundant scalarGuard when type is already proven', () => {
    const ordering =
      '((!data.exists()) || ((data.child("n").isNumber() && newData.child("n").isNumber()) && ((data.child("n").isNumber() && newData.child("n").isNumber() && (data.child("n").val() < newData.child("n").val())) || (data.child("n").isString() && newData.child("n").isString() && (data.child("n").val() < newData.child("n").val())))))';
    const simplifiedOrd = simplifyRtdbPredicate(ordering);
    expect(simplifiedOrd).toBe(
      "!data.exists() || data.child('n').isNumber() && newData.child('n').isNumber() && data.child('n').val() < newData.child('n').val()",
    );

    const typedScalar =
      "newData.child('n').isNumber() && (newData.child('n').isNumber() || newData.child('n').isString() || newData.child('n').isBoolean()) && newData.child('n').val() > 0";
    expect(simplifyRtdbPredicate(typedScalar)).toBe(
      "newData.child('n').isNumber() && newData.child('n').val() > 0",
    );
  });

  test('preserves string literals that look like guards or operators (no regex rewriting)', () => {
    const raw =
      '(newData.child("msg").isString() && (newData.child("msg").val() == "a.isNumber() && a.isNumber() || (b)"))';
    const simplified = simplifyRtdbPredicate(raw);
    expect(simplified).toContain("a.isNumber() && a.isNumber() || (b)");
    expect(runExpr(simplified, null, { msg: 'a.isNumber() && a.isNumber() || (b)' })).toEqual({ ok: true, value: true });
    expect(runExpr(simplified, null, { msg: 'other' })).toEqual({ ok: true, value: false });
  });

  test('never drops throwing errors or non-absorbing guards in && and ||', () => {
    const cases = [
      "root.parent().exists() && false",
      "root.parent().exists() || true",
      "data.parent().child('x').isNumber() && data.parent().child('x').isNumber()",
      "(data.child('a').val() > 0 && newData.child('b').val() == 1) || (data.child('c').val() > 0 && newData.child('b').val() == 1)",
      "!(newData.child('x').isNumber() && newData.child('x').val() == 0)",
      "(newData.child('x').isNumber() || newData.child('x').isString() || newData.child('x').isBoolean()) && (data.child('x').isNumber() || data.child('x').isString() || data.child('x').isBoolean()) && newData.child('x').val() != data.child('x').val()",
      "newData.child('x').isNumber() && newData.child('x').val() == 0 && newData.child('x').val() < 5",
      "((newData.child('x').isNumber() && newData.child('x').val() > 1) || (newData.child('x').isNumber() && newData.child('x').val() < -1))",
    ];

    for (const raw of cases) {
      const simplified = simplifyRtdbPredicate(raw);
      expect(simplifyRtdbPredicate(simplified), `idempotent: ${raw}`).toBe(simplified);
      // At root path '/', data.parent() throws just like root.parent().
      for (const path of ['/', '/items/x']) {
        for (const v of [null, 0, 'str', { k: 1 }, 2, -2]) {
          const orig = runExpr(raw, { x: v, a: v, c: v }, { x: v, b: 1 }, path);
          const simp = runExpr(simplified, { x: v, a: v, c: v }, { x: v, b: 1 }, path);
          expect(simp.ok, `${raw} @ ${path} v=${JSON.stringify(v)}`).toBe(orig.ok);
          if (orig.ok && simp.ok) {
            expect(simp.value, `${raw} @ ${path} v=${JSON.stringify(v)}`).toBe(orig.value);
          }
        }
      }
    }

    // `!=` must keep scalar guards on BOTH sides (never drop B's guard).
    const neq =
      "(newData.child('x').isNumber() || newData.child('x').isString() || newData.child('x').isBoolean()) && (data.child('x').isNumber() || data.child('x').isString() || data.child('x').isBoolean()) && newData.child('x').val() != data.child('x').val()";
    const simpNeq = simplifyRtdbPredicate(neq);
    expect(runExpr(simpNeq, { x: { nested: 1 } }, { x: 1 })).toEqual({ ok: true, value: false });
    expect(runExpr(simpNeq, {}, { x: 1 })).toEqual({ ok: true, value: false });

    // First .parent() guard must survive, second identical copy is deduplicated.
    expect(
      simplifyRtdbPredicate("data.parent().child('x').isNumber() && data.parent().child('x').isNumber()"),
    ).toBe("data.parent().child('x').isNumber()");
  });

  test('preserves exact verdict across all probe value pairs for scalarGuard == and literal ==', () => {
    const exprs = [
      "(newData.child('a').isNumber() || newData.child('a').isString() || newData.child('a').isBoolean()) && (data.child('a').isNumber() || data.child('a').isString() || data.child('a').isBoolean()) && newData.child('a').val() == data.child('a').val()",
      "(newData.child('a').isNumber() || newData.child('a').isString() || newData.child('a').isBoolean()) && (data.child('a').isNumber() || data.child('a').isString() || data.child('a').isBoolean()) && newData.child('a').val() != data.child('a').val()",
      "newData.child('a').isNumber() && newData.child('a').val() == 0",
      "newData.child('a').isString() && newData.child('a').val() == 'alpha'",
      "newData.child('a').isBoolean() && newData.child('a').val() == true",
      "(!data.exists() && newData.child('a').isString() && newData.child('a').val() == 'alpha' && newData.child('b').isNumber() && newData.child('b').val() == 0) || (data.exists() && data.child('a').isString() && data.child('a').val() == 'alpha' && newData.child('b').isNumber() && newData.child('b').val() == 0)",
    ];

    for (const raw of exprs) {
      const simplified = simplifyRtdbPredicate(raw);
      expect(validateExpression(simplified, 'validate')).toEqual([]);
      for (const dv of PROBE_VALUES) {
        const dataObj = dv === null ? null : { a: dv, b: 0 };
        for (const nv of PROBE_VALUES) {
          const newObj = nv === null ? null : { a: nv, b: 0 };
          expect(runExpr(simplified, dataObj, newObj), `${raw} dv=${JSON.stringify(dv)} nv=${JSON.stringify(nv)}`).toEqual(
            runExpr(raw, dataObj, newObj),
          );
        }
      }
    }
  }, 60_000);

  test('integrates cleanly with compilePolicy().rtdb() and bindRealtime().verify()', () => {
    const source = `
      transition updateItem {
        require range { return after.score is number && after.score >= 0 && after.score <= 100; }
        require status { return after.status == 'open' || after.status == 'closed'; }
      }
    `;
    const compiled = compilePolicy(source);
    const rows = compiled.rtdb({ before: 'data', after: 'newData' }, 'mixed');
    const rangePred = rows.find((r) => r.requirement === 'range')?.predicate;
    const statusPred = rows.find((r) => r.requirement === 'status')?.predicate;
    expect(rangePred).toBe(
      "(newData.child('score').isNumber() && newData.child('score').val() >= 0 && newData.child('score').val() <= 100)",
    );
    expect(statusPred).toBe(
      "(newData.child('status').val() == 'open' || newData.child('status').val() == 'closed')",
    );
    const binding = bindRealtime({ path: '/items/$id', bindings: { before: 'data', after: 'newData' } }, rows);
    // Unparenthesized interpolation must preserve both precedence (||) and conjunctive verification (&&).
    expect(() =>
      binding.verify({
        rules: { items: { $id: { '.validate': `auth != null && ${rangePred} && ${statusPred}` } } },
      }),
    ).not.toThrow();
    expect(() =>
      binding.verify({
        rules: { items: { $id: { '.validate': `true || ${rangePred}` } } },
      }),
    ).toThrow(/Missing \.validate placement/);
    // Also verify wrapped idempotence.
    expect(simplifyRtdbPredicate(rangePred!, true)).toBe(rangePred);
    expect(simplifyRtdbPredicate(statusPred!, true)).toBe(statusPred);
  });

  test('propagates facts into ternary branches, treats ternary test as bipolar, and keeps syntax errors untouched', () => {
    const tern = "newData.child('x').isNumber() ? (newData.child('x').isNumber() && newData.child('x').val() > 0) : false";
    expect(simplifyRtdbPredicate(tern)).toBe(
      "newData.child('x').isNumber() ? newData.child('x').val() > 0 : false",
    );
    const bipolar = "(newData.child('a').isNumber() && newData.child('a').val() == 1) ? false : true";
    expect(simplifyRtdbPredicate(bipolar)).toBe(
      "newData.child('a').isNumber() && newData.child('a').val() == 1 ? false : true",
    );
    expect(simplifyRtdbPredicate('broken(')).toBe('broken(');
  });

  test('handles 5000-term associative chain iteratively without stack overflow', () => {
    // 5000 * 17 chars = 85 KB, comfortably inside MAX_EXPRESSION_LENGTH (128 KiB).
    const chain = Array.from({ length: 5000 }, () => 'data.exists()').join(' && ');
    expect(simplifyRtdbPredicate(chain)).toBe('data.exists()');
  }, 60_000);

  test('deduplicates repeated pure dynamic guards and factors shared leading conjuncts', () => {
    const expr =
      "auth != null && auth.uid != null && auth != null && auth.uid != null && " +
      "$id.length > 0 && !$id.contains('/') && " +
      "root.child('items').child($id).exists() && root.child('items').child($id).hasChildren() && " +
      "(($id.length > 0 && !$id.contains('/') && root.child('items').child($id).child('open').val() == true) || " +
      "($id.length > 0 && !$id.contains('/') && root.child('items').child($id).child('local').val() == true))";
    expect(simplifyRtdbPredicate(expr)).toBe(
      "auth != null && auth.uid != null && $id.length > 0 && !$id.contains('/') && " +
      "root.child('items').child($id).hasChildren() && " +
      "(root.child('items').child($id).child('open').val() == true || " +
      "root.child('items').child($id).child('local').val() == true)",
    );

    const factored =
      "($id.length > 0 && !$id.contains('/') && data.child('a').val() == 1) || " +
      "($id.length > 0 && !$id.contains('/') && data.child('b').val() == 2)";
    expect(simplifyRtdbPredicate(factored)).toBe(
      "$id.length > 0 && !$id.contains('/') && (data.child('a').val() == 1 || data.child('b').val() == 2)",
    );

    // Reverse order: hasChildren() proves exists() via seenTrue.
    expect(simplifyRtdbPredicate('data.hasChildren() && data.exists()')).toBe('data.hasChildren()');
    expect(
      simplifyRtdbPredicate("root.child('items').child($id).exists() && root.child('items').child($id).isString()"),
    ).toBe("root.child('items').child($id).isString()");
  });

  test('preserves RTDB non-boolean unary ! and runtime error semantics under seenTrue/seenFalse', () => {
    // In RTDB, `!nonBool` evaluates to `false` (does not throw), so `!x === false`
    // must NOT infer `x === true`, and `!!(nonBool && ...)` must keep throwing.
    const cases = [
      '!data.val() || data.val()',
      '!data.val() && data.val()',
      '!!(data.val() && data.val())',
      '!!(data.val() && true)',
      '!!(data.val() || false)',
      '!!(data.val() && (data.val() || true))',
      '((data.val() && true) || (data.val() && false))',
      '!!((data.val() && true) || (data.val() && false))',
      '((data.parent().exists() && true) || (data.parent().exists() && false))',
    ];
    const probes: unknown[] = [null, true, false, 0, 1, '', 'x', { a: 1 }];
    for (const raw of cases) {
      const simplified = simplifyRtdbPredicate(raw);
      for (const path of ['/items/x', '/']) {
        for (const v of probes) {
          const orig = runExpr(raw, v, v, path);
          const next = runExpr(simplified, v, v, path);
          expect(next.ok).toBe(orig.ok);
          if (orig.ok && next.ok) expect(next.value).toBe(orig.value);
        }
      }
    }
    expect(simplifyRtdbPredicate('!data.val() || data.val()')).toBe('!data.val() || data.val()');
    expect(simplifyRtdbPredicate('!!(data.val() && data.val())')).toBe('!!(data.val() && true)');
  });

  test('prunes redundant static ancestor hasChildren guards safely without touching dot keys or throwing spans', () => {
    const pos =
      "newData.hasChildren() && newData.child('list').hasChildren() && " +
      "newData.child('list/0').exists() && !newData.child('list/0').hasChildren() && " +
      "data.hasChildren() && data.child('list').hasChildren() && " +
      "data.child('list/0').exists() && !data.child('list/0').hasChildren() && " +
      "newData.child('list/0').val() == data.child('list/0').val()";
    expect(simplifyRtdbPredicate(pos)).toBe(
      "newData.child('list/0').exists() && !newData.child('list/0').hasChildren() && " +
      "newData.child('list/0').val() == data.child('list/0').val()",
    );

    const neg =
      "!(newData.hasChildren() && newData.child('list').hasChildren()) || !newData.child('list/0').exists()";
    expect(simplifyRtdbPredicate(neg)).toBe("!newData.child('list/0').exists()");

    // Priority metadata node: data.child('.priority').exists() is true on scalar-with-priority while hasChildren() is false.
    const prio = "data.hasChildren() && data.child('.priority').exists()";
    expect(simplifyRtdbPredicate(prio)).toBe(prio);
    const prioVal = { '.value': 42, '.priority': 'p1' };
    expect(runExpr(prio, prioVal, prioVal)).toEqual({ ok: true, value: false });

    // Non-total intermediate expression must prevent dropping ancestor hasChildren().
    const guardedErr = "data.hasChildren() && data.parent().exists() && data.child('a').exists()";
    expect(simplifyRtdbPredicate(guardedErr)).toBe(guardedErr);
    expect(runExpr(guardedErr, null, null, '/')).toEqual({ ok: true, value: false });
    expect(runExpr(guardedErr, { a: 1 }, { a: 1 }, '/').ok).toBe(false);

    // Exhaustive verdict parity on positive and negative forms across edge RTDB shapes.
    const shapes: unknown[] = [
      null,
      1,
      'str',
      {},
      { '.priority': 'p' },
      { list: null },
      { list: 5 },
      { list: { '.value': 5, '.priority': 'p' } },
      { list: {} },
      { list: { '0': null } },
      { list: { '0': { '.priority': 'p' } } },
      { list: { '0': 'u1' } },
      { list: { '0': { nested: 1 } } },
      { list: ['u1'] },
      { list: { '0': { '.value': 'u1', '.priority': 1 } } },
    ];
    for (const expr of [pos, neg]) {
      const simp = simplifyRtdbPredicate(expr);
      for (const d of shapes) {
        for (const nd of shapes) {
          expect(runExpr(simp, d, nd)).toEqual(runExpr(expr, d, nd));
        }
      }
    }
  }, 60_000);

  test('folds vacuous known-string length comparisons without dropping unguarded length errors', () => {
    expect(
      simplifyRtdbPredicate(
        "newData.child('u').isString() && newData.child('u').val().length >= 0 && newData.child('u').val().length <= 128",
      ),
    ).toBe("newData.child('u').isString() && newData.child('u').val().length <= 128");
    expect(simplifyRtdbPredicate("newData.child('u').isString() && 0 <= newData.child('u').val().length")).toBe(
      "newData.child('u').isString()",
    );
    expect(simplifyRtdbPredicate("newData.child('u').isString() && newData.child('u').val().length > -1")).toBe(
      "newData.child('u').isString()",
    );
    expect(simplifyRtdbPredicate("newData.child('u').isString() && newData.child('u').val().length < 0")).toBe('false');
    expect(simplifyRtdbPredicate("newData.child('u').isString() && newData.child('u').val().length <= -1")).toBe('false');

    // Non-vacuous bounds and unguarded `.length` stay intact (preserve runtime error on non-strings).
    expect(simplifyRtdbPredicate("newData.child('u').isString() && newData.child('u').val().length >= 1")).toContain(
      '.length >= 1',
    );
    expect(simplifyRtdbPredicate("newData.child('u').isString() && newData.child('u').val().length > 0")).toContain(
      '.length > 0',
    );
    expect(simplifyRtdbPredicate("newData.child('u').isString() && newData.child('u').val().length <= 0")).toContain(
      '.length <= 0',
    );
    const unguarded = "newData.child('u').val().length >= 0";
    expect(simplifyRtdbPredicate(unguarded)).toBe(unguarded);
    expect(runExpr(simplifyRtdbPredicate(unguarded), null, { u: 123 })).toEqual(runExpr(unguarded, null, { u: 123 }));
  });

  test('drops LHS type guard before strict == against known total typed expr, keeping unsafe spans intact', () => {
    const safe =
      "newData.child('r').isNumber() && data.child('r').isNumber() && data.child('r').val() + 1 >= 0 && newData.child('r').val() == data.child('r').val() + 1";
    const safeSimp = simplifyRtdbPredicate(safe);
    expect(safeSimp).not.toContain("newData.child('r').isNumber()");
    expect(safeSimp).toContain("data.child('r').isNumber()");
    expect(validateExpression(safeSimp, 'validate')).toEqual([]);

    // Unsafe cases where removing LHS isNumber() would turn `false && err` into `err`:
    const mustKeep = [
      "newData.child('r').isNumber() && newData.child('r').val() < 5 && newData.child('r').val() == 1",
      "newData.child('r').isNumber() && newData.child('r').val() == newData.child('r').val() + 1",
      "newData.child('r').isNumber() && newData.child('r').val() == data.child('r').val() + 1",
      "newData.child('r').isNumber() && data.child('x').val().toUpperCase() == 'A' && newData.child('r').val() == 1",
      "!(newData.child('r').isNumber() && newData.child('r').val() == 1)",
    ];
    for (const expr of mustKeep) {
      expect(simplifyRtdbPredicate(expr), expr).toContain("newData.child('r').isNumber()");
    }

    for (const expr of [safe, ...mustKeep]) {
      const simp = simplifyRtdbPredicate(expr);
      for (const dv of PROBE_VALUES) {
        const dObj = dv === null ? null : { r: dv, x: dv };
        for (const nv of PROBE_VALUES) {
          const nObj = nv === null ? null : { r: nv };
          expect(runExpr(simp, dObj, nObj), `${expr} dv=${JSON.stringify(dv)} nv=${JSON.stringify(nv)}`).toEqual(
            runExpr(expr, dObj, nObj),
          );
        }
      }
    }
  }, 60_000);

  test('prunes static ancestor exists() only across total non-dot spans and preserves dot/null/partial guards', () => {
    expect(simplifyRtdbPredicate("data.exists() && data.child('p').val() == 'go'")).toBe("data.child('p').val() == 'go'");
    expect(
      simplifyRtdbPredicate("data.exists() && (data.child('p').val() == 'a' || data.child('p').val() == 'b')"),
    ).toBe("data.child('p').val() == 'a' || data.child('p').val() == 'b'");

    // Must preserve data.exists() on == null, dot segments (.priority/.value), partial disjuncts, and non-total spans.
    const preserve = [
      "data.exists() && data.child('p').val() == null",
      "data.exists() && data.child('.priority').val() == 1",
      "data.exists() && data.child('a/.value').val() == 1",
      "data.exists() && (data.child('p').val() == 'a' || newData.child('q').val() == 'b')",
      "data.exists() && data.child('p').val().toUpperCase() == 'A' && data.child('p').val() == 'a'",
    ];
    for (const expr of preserve) {
      const simp = simplifyRtdbPredicate(expr);
      expect(simp, expr).toContain('data.exists()');
    }
  });

  test('factors non-adjacent total-boolean DNF runs, applies absorption, and never crosses error terms', () => {
    const shared = "newData.child('a').val() == 0 && newData.child('b').val() == ''";
    const nonAdj = `(${shared} && data.child('p').val() == 'x') || (data.child('p').val() == 'y' && newData.child('c').val() == 1) || (${shared} && data.child('p').val() == 'z')`;
    const simpNonAdj = simplifyRtdbPredicate(nonAdj);
    expect(simpNonAdj.length).toBeLessThan(nonAdj.length);
    expect(simpNonAdj.split("newData.child('a').val() == 0").length - 1).toBe(1);

    // Absorption: X || (X && Y) -> X for total error-free booleans.
    const absorb = "newData.child('a').val() == 0 || (newData.child('a').val() == 0 && data.child('p').val() == 'x')";
    expect(simplifyRtdbPredicate(absorb)).toBe("newData.child('a').val() == 0");

    // Must NOT reorder across non-total throwing middle disjunct.
    const withErr = `(${shared} && data.child('p').val() == 'x') || (data.child('err').val().toUpperCase() == 'Z') || (${shared} && data.child('p').val() == 'z')`;
    const simpErr = simplifyRtdbPredicate(withErr);
    expect(simpErr.split("newData.child('a').val() == 0").length - 1).toBe(2);

    // Must NOT hoist a guard-dependent conjunct before its guard.
    const guarded =
      "(data.child('n').isNumber() && data.child('n').val() < 10 && newData.child('a').val() == 1) || (data.child('n').isNumber() && data.child('n').val() < 10 && newData.child('a').val() == 2)";
    const simpGuarded = simplifyRtdbPredicate(guarded);
    expect(simpGuarded.indexOf("data.child('n').isNumber()")).toBeLessThan(simpGuarded.indexOf("data.child('n').val() < 10"));

    const states: unknown[] = [
      null,
      {},
      { p: 'x', a: 0, b: '', c: 1, err: 42, n: 'bad' },
      { p: 'y', a: 1, b: 'k', c: 1, err: 'z', n: 5 },
      { p: 'z', a: 0, b: '', c: 0, err: 42, n: 20 },
      { p: 'z', a: 0, b: '', c: 0, err: 'ok', n: 5 },
    ];
    for (const expr of [nonAdj, absorb, withErr, guarded]) {
      const simp = simplifyRtdbPredicate(expr);
      expect(validateExpression(simp, 'validate')).toEqual([]);
      for (const d of states) {
        for (const nd of states) {
          expect(runExpr(simp, d, nd), expr).toEqual(runExpr(expr, d, nd));
        }
      }
    }
  }, 60_000);

  test('folds safe ASCII string-literal disjunctions to full-string anchored matches() safely', () => {
    const multi =
      "newData.child('phase').val() == 'lobby' || newData.child('phase').val() == 'countdown' || newData.child('phase').val() == 'playing' || newData.child('phase').val() == 'results'";
    const multiSimp = simplifyRtdbPredicate(multi);
    expect(multiSimp).toBe(
      "newData.child('phase').isString() && newData.child('phase').val().matches(/^(lobby|countdown|playing|results)$/)",
    );

    // Empty string alternative uses trailing `?` (NEVER empty alternation `(|...)`).
    const withEmpty =
      "newData.child('s').val() == '' || newData.child('s').val() == '0' || newData.child('s').val() == '1' || newData.child('s').val() == '2' || newData.child('s').val() == '3'";
    const emptySimp = simplifyRtdbPredicate(withEmpty);
    expect(emptySimp).toBe("newData.child('s').isString() && newData.child('s').val().matches(/^[0123]?$/)");
    expect(emptySimp).not.toContain('(|');

    // Hyphen in single-char literals MUST NOT collapse into character range `[a-z]`.
    const withDash =
      "newData.child('c').val() == 'a' || newData.child('c').val() == '-' || newData.child('c').val() == 'z' || newData.child('c').val() == '0'";
    const dashSimp = simplifyRtdbPredicate(withDash);
    expect(dashSimp).toBe("newData.child('c').isString() && newData.child('c').val().matches(/^(a|-|z|0)$/)");

    // Known string prefix drops redundant `.isString()`.
    const preTyped =
      "newData.child('s').isString() && (newData.child('s').val() == '0' || newData.child('s').val() == '1' || newData.child('s').val() == '2' || newData.child('s').val() == '3')";
    expect(simplifyRtdbPredicate(preTyped)).toBe("newData.child('s').isString() && newData.child('s').val().matches(/^[0123]$/)");

    // Unsafe characters (regex/automaton metacharacters, backslash escapes, non-ASCII, CR/LF) never fold.
    const unsafe = [
      "newData.child('x').val() == 'a.b' || newData.child('x').val() == 'c+d' || newData.child('x').val() == 'e&f' || newData.child('x').val() == 'g~h'",
      "newData.child('x').val() == 'a\\nb' || newData.child('x').val() == 'c\\td' || newData.child('x').val() == 'e\\\\f' || newData.child('x').val() == 'g'",
      "newData.child('x').val() == 'a' || newData.child('x').val() == 'b'",
    ];
    for (const u of unsafe) expect(simplifyRtdbPredicate(u), u).not.toContain('.matches(');

    // Exhaustive verdict parity incl. trailing newline, '|', '|0', range midpoint 'm', uppercase, non-strings, negation.
    const probes: unknown[] = [
      null, '', '0', '1', '2', '3', '4', '|', '|0', '00', '0\n', '\n0',
      'lobby', 'lobby\n', '\nlobby', 'LOBBY', 'results', 'playing2',
      'a', '-', 'z', 'm', 'a-z', 0, 1, true, false, { nested: 1 }, [],
    ];
    for (const [field, expr] of [
      ['phase', multi],
      ['phase', `!(${multi})`],
      ['s', withEmpty],
      ['s', `!(${withEmpty})`],
      ['c', withDash],
    ] as const) {
      const simp = simplifyRtdbPredicate(expr);
      expect(validateExpression(simp, 'validate')).toEqual([]);
      for (const v of probes) {
        const nd = v === null ? null : { [field]: v };
        expect(runExpr(simp, null, nd), `${field}=${JSON.stringify(v)}`).toEqual(runExpr(expr, null, nd));
      }
    }
  }, 60_000);
});
