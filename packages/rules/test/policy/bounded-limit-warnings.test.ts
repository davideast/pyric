import { describe, expect, test } from 'bun:test';
import {
  checkPolicyIR,
  compileBoundedModule,
  compileFunction,
  compilePolicy,
  emitStandaloneModule,
  parsePolicyIR,
  provePolicy,
  type IRExpr,
  type IRProgram,
  type PolicyWarning,
  type PolicyWarningCode,
} from '../../src/policy/index.js';
import { collectPolicyWarnings } from '../../src/policy/warnings.js';

function moduleWarnings(body: string, params = 'a, b, flag'): PolicyWarning[] {
  return compileBoundedModule(`use extension bounded;\nexport function f(${params}) { ${body} }`).warnings;
}

describe('BOUNDED_LIMIT_TOO_SMALL compile-time warning', () => {
  test('reports exact warning across checkPolicyIR, emitStandaloneModule, compileBoundedModule, and provePolicy', () => {
    const src = [
      'use extension bounded;',
      'export function build(added, removed, expanded, done) {',
      '  return bounded.concat([',
      "    bounded.map(added, item => {'type': 'added', 'id': item.id}, 8),",
      "    bounded.map(removed, item => {'type': 'removed', 'id': item.id}, 8),",
      "    when(expanded, {'type': 'expanded'}),",
      "    when(done, {'type': 'done'}),",
      '  ], 17);',
      '}',
    ].join('\n');

    const code: PolicyWarningCode = 'BOUNDED_LIMIT_TOO_SMALL';
    const expected: PolicyWarning[] = [
      {
        code,
        message: "bounded.concat limit 17 is smaller than the sum of its parts' known limits (18).",
        span: { line: 3, col: 10, location: '3:10' },
      },
    ];

    const checked = checkPolicyIR(parsePolicyIR(src, 'module'));
    expect(checked.warnings).toEqual(expected);
    expect(/^[\x00-\x7f]*$/.test(checked.warnings[0]!.message)).toBe(true);
    expect(emitStandaloneModule(checked).warnings).toEqual(expected);
    expect(compileBoundedModule(src).warnings).toEqual(expected);

    const proof = provePolicy(src, { fuzz: { enabled: false } });
    expect(proof.ok).toBe(true);
    expect(proof.staticCheck.warnings).toEqual(expected);
    expect(JSON.parse(JSON.stringify(proof)).staticCheck.warnings).toEqual(expected);

    const exact = src.replace('], 17);', '], 18);');
    expect(compileBoundedModule(exact).warnings).toEqual([]);
    expect(provePolicy(exact, { fuzz: { enabled: false } }).staticCheck.warnings).toBeUndefined();
    expect(compileBoundedModule(src.replace('], 17);', '], 20);')).warnings).toEqual([]);
  });

  test('warns on bounded.append and bounded.concat for literals, let bindings, aliases, and ternaries', () => {
    expect(moduleWarnings('return bounded.append([1, 2], [3], 2);').map((w) => w.message)).toEqual([
      "bounded.append limit 2 is smaller than the sum of its parts' known limits (3).",
    ]);
    expect(moduleWarnings('return bounded.append([1, 2], [3], 3);')).toEqual([]);
    expect(moduleWarnings('return bounded.append(bounded.map(a, x => x, 8), flag ? [1] : [], 8);').map((w) => w.message)).toEqual([
      "bounded.append limit 8 is smaller than the sum of its parts' known limits (9).",
    ]);
    expect(moduleWarnings('return bounded.append(bounded.map(a, x => x, 8), when(flag, 1), 8);')).toHaveLength(1);
    expect(moduleWarnings('return bounded.append(bounded.map(a, x => x, 8), when(false, 1), 8);')).toEqual([]);
    expect(moduleWarnings('return bounded.concat([true ? [1, 2] : [1, 2, 3, 4], false ? [9, 9] : [3]], 3);')).toEqual([]);
    expect(moduleWarnings('return bounded.concat([true ? [1, 2] : [1], [3]], 2);')).toHaveLength(1);
    expect(moduleWarnings('return bounded.concat([flag ? [1] : [2, 3], [4]], 2);').map((w) => w.message)).toEqual([
      "bounded.concat limit 2 is smaller than the sum of its parts' known limits (3).",
    ]);

    // A ternary with one unknown branch stays unknown so it never shrinks a bounded.map cap.
    expect(moduleWarnings('return bounded.concat([bounded.map(flag ? [1] : a, x => x, 8), [2]], 8);').map((w) => w.message)).toEqual([
      "bounded.concat limit 8 is smaller than the sum of its parts' known limits (9).",
    ]);

    // Let bindings and aliased part lists preserve known limits.
    expect(moduleWarnings(
      'let x = bounded.map(a, v => v, 5); let y = bounded.select(b, v => v > 0, 4); let parts = [x, y]; let alias = parts; return bounded.concat(alias, 8);',
    ).map((w) => w.message)).toEqual([
      "bounded.concat limit 8 is smaller than the sum of its parts' known limits (9).",
    ]);
    expect(moduleWarnings(
      'let parts = [bounded.map(a, v => v, 5), [1]]; return bounded.concat(parts, 6);',
    )).toEqual([]);
  });

  test('tracks range, list helpers, methods, flatMap, fold, and tightens bounds without double-warning', () => {
    expect(moduleWarnings('return bounded.concat([range(4), [1]], 4);')).toHaveLength(1);
    expect(moduleWarnings('return bounded.concat([range(4), [1]], 5);')).toEqual([]);
    expect(moduleWarnings('return bounded.concat([range(0), [1]], 1);')).toEqual([]);
    expect(moduleWarnings('return bounded.concat([range(256), [1]], 256);')).toHaveLength(1);
    expect(moduleWarnings('return bounded.concat([range(a), [1]], 2);')).toEqual([]);
    expect(moduleWarnings('return bounded.concat([range(257), [1]], 2);')).toEqual([]);

    expect(moduleWarnings('return bounded.concat([replaceAt([1, 2], 0, 9), sorted(["a", "b"])], 3);')).toHaveLength(1);
    expect(moduleWarnings('return bounded.concat([chain([1, 2], [3]), [4]], 3);')).toHaveLength(1);
    expect(moduleWarnings('return bounded.concat([chain(a, [3]), [4]], 2);')).toEqual([]);
    expect(moduleWarnings('return bounded.concat([[1, 2].concat([3]), [4]], 3);')).toHaveLength(1);
    expect(moduleWarnings('return bounded.concat([[1, 2, 3].removeAll([1]), [4]], 3);')).toHaveLength(1);

    // Input tightening avoids false warnings on generous inner caps.
    expect(moduleWarnings('return bounded.concat([bounded.map([1, 2], x => x, 8), [3]], 3);')).toEqual([]);
    expect(moduleWarnings('return bounded.concat([bounded.select(range(2), x => x > 0, 8), [3]], 3);')).toEqual([]);
    expect(moduleWarnings('let x = bounded.append([1], [2], 10); return bounded.append(x, [3], 3);')).toEqual([]);
    expect(moduleWarnings('let x = bounded.concat([[1], [2]], 10); return bounded.concat([x, [3]], 3);')).toEqual([]);
    expect(moduleWarnings('let x = bounded.append(a, b, 10); return bounded.append(x, [3], 10);')).toHaveLength(1);
    expect(moduleWarnings('let x = bounded.concat(a, 10); return bounded.concat([x, [3]], 10);')).toHaveLength(1);

    // Inner append caps runtime output at 12, so outer limit 13 does not double-warn.
    const nested = moduleWarnings(
      'let x = bounded.append(bounded.map(a, v => v, 8), bounded.map(b, v => v, 8), 12); return bounded.append(x, [1], 13);',
    );
    expect(nested.map((w) => w.message)).toEqual([
      "bounded.append limit 12 is smaller than the sum of its parts' known limits (16).",
    ]);

    // flatMap and fold upper bounds.
    expect(moduleWarnings('return bounded.concat([bounded.flatMap(a, x => [x, x], 4), [1]], 8);').map((w) => w.message)).toEqual([
      "bounded.concat limit 8 is smaller than the sum of its parts' known limits (9).",
    ]);
    expect(moduleWarnings('return bounded.concat([bounded.flatMap(a, x => x, 4), [1]], 2);')).toEqual([]);
    expect(moduleWarnings('return bounded.concat([bounded.flatMap([], x => x, 4), [1]], 1);')).toEqual([]);
    expect(moduleWarnings('return bounded.concat([bounded.flatMap(a, x => range(100), 100), [1]], 4096);').map((w) => w.message)).toEqual([
      "bounded.concat limit 4096 is smaller than the sum of its parts' known limits (4097).",
    ]);
    expect(moduleWarnings(
      'let f = bounded.fold(a, [], (acc, x) => { let next = bounded.append(acc, x, 6); return next; }, 4); return bounded.append(f, [1], 6);',
    )).toHaveLength(1);
    expect(moduleWarnings(
      'let f = bounded.fold([], [1], (acc, x) => bounded.append(acc, x, 6), 4); return bounded.append(f, [2], 2);',
    )).toEqual([]);
    expect(moduleWarnings(
      'let f = bounded.fold(a, 0, (acc, x) => acc + x, 4); return bounded.append(f, [1], 2);',
    )).toEqual([]);
    expect(moduleWarnings('return bounded.concat([bounded.count(a, x => x > 0, 8), [1]], 2);')).toEqual([]);
  });

  test('handles partial/unknown parts, sums above the max cap, and when() shadowing', () => {
    expect(moduleWarnings('return bounded.concat([a, [1, 2, 3]], 2);').map((w) => w.message)).toEqual([
      "bounded.concat limit 2 is smaller than the sum of its parts' known limits (at least 3).",
    ]);
    expect(moduleWarnings('return bounded.append(a, bounded.map(b, x => x, 8), 7);').map((w) => w.message)).toEqual([
      "bounded.append limit 7 is smaller than the sum of its parts' known limits (at least 8).",
    ]);
    expect(moduleWarnings('return bounded.append(a, bounded.map(b, x => x, 8), 8);')).toEqual([]);
    expect(moduleWarnings('return bounded.append(a, [1], 6);')).toEqual([]);
    expect(moduleWarnings('return bounded.concat([a, b], 1);')).toEqual([]);
    expect(moduleWarnings('return bounded.concat(a, 1);')).toEqual([]);
    expect(moduleWarnings('return bounded.concat([], 1);')).toEqual([]);
    expect(moduleWarnings(
      'return bounded.concat([bounded.map(a, x => x, 3000), bounded.map(b, x => x, 3000)], 4096);',
    ).map((w) => w.message)).toEqual([
      "bounded.concat limit 4096 is smaller than the sum of its parts' known limits (6000).",
    ]);

    // A user-defined function when() disables the builtin limit-1 assumption; a local variable does not.
    const shadowedFn = compileBoundedModule([
      'use extension bounded;',
      'function when(flag, x) { return []; }',
      'export function f(flag) { return bounded.concat([when(flag, 1), [2]], 1); }',
    ].join('\n'));
    expect(shadowedFn.warnings).toEqual([]);

    expect(moduleWarnings('let when = flag; return bounded.concat([when(when, 1), [2]], 1);')).toHaveLength(1);

    const txShadow = compilePolicy([
      'use extension bounded;',
      'function when(flag, x) { return []; }',
      'transition t { require ok { return bounded.concat([when(before.ok, 1), [2]], 1) == [2]; } }',
    ].join('\n'));
    expect(txShadow.ir.warnings).toEqual([]);
  });

  test('covers transitions, functions, source ordering, nested subtrees, and synthetic IR', () => {
    const tx = compilePolicy([
      'use extension bounded;',
      'use extension derive;',
      'transition t {',
      '  derive {',
      "    return {'xs': bounded.concat([[1, 2], [3]], 2)};",
      '  }',
      '  require ok {',
      '    return bounded.append([input.a / 2], [1], 1) == derived.xs;',
      '  }',
      '}',
    ].join('\n'));
    expect(tx.ir.warnings.map((w) => [w.code, w.span?.location])).toEqual([
      ['BOUNDED_LIMIT_TOO_SMALL', '5:19'],
      ['BOUNDED_LIMIT_TOO_SMALL', '8:12'],
      ['AMBIGUOUS_DIVISION', '8:36'],
    ]);

    const fn = compileFunction('use extension bounded;\nfunction f(a, b) { return bounded.concat([bounded.map(a, x => x, 3), [1]], 3); }');
    expect(fn.ir.warnings.map((w) => w.code)).toEqual(['BOUNDED_LIMIT_TOO_SMALL']);

    // Still warns inside untaken when() branches and nested bounded.map bodies.
    expect(moduleWarnings('return when(false, bounded.concat([[1], [2]], 1));')).toHaveLength(1);
    expect(moduleWarnings('return bounded.map(a, x => bounded.concat([[x], [1]], 1), 4);')).toHaveLength(1);

    // Synthetic IR: omits span when loc is absent, deduplicates shared nodes, and clears loop-updated lets.
    const sharedJoin: IRExpr = {
      type: 'boundedOp',
      op: 'concat',
      list: {
        type: 'listLiteral',
        elements: [
          { type: 'listLiteral', elements: [{ type: 'literal', value: 1, raw: '1' }] },
          { type: 'listLiteral', elements: [{ type: 'literal', value: 2, raw: '2' }] },
        ],
      },
      limit: 1,
    };
    const synthetic: IRProgram = {
      kind: 'module',
      extensions: ['bounded'],
      functions: [
        {
          name: 'dup',
          parameters: [],
          exported: true,
          lets: [],
          body: { type: 'listLiteral', elements: [sharedJoin, sharedJoin] },
        },
        {
          name: 'loopClear',
          parameters: ['xs'],
          exported: true,
          lets: [{
            name: 'acc',
            value: {
              type: 'listLiteral',
              elements: [
                { type: 'literal', value: 1, raw: '1' },
                { type: 'literal', value: 2, raw: '2' },
              ],
            },
          }],
          loop: {
            item: 'x',
            collection: { type: 'identifier', name: 'xs' },
            step: { kind: 'update', target: 'acc', value: { type: 'listLiteral', elements: [] } },
          },
          body: {
            type: 'boundedOp',
            op: 'append',
            list: { type: 'identifier', name: 'acc' },
            suffix: { type: 'listLiteral', elements: [{ type: 'literal', value: 3, raw: '3' }] },
            limit: 1,
          },
        },
      ],
    };
    expect(collectPolicyWarnings(synthetic)).toEqual([
      {
        code: 'BOUNDED_LIMIT_TOO_SMALL',
        message: "bounded.concat limit 1 is smaller than the sum of its parts' known limits (2).",
      },
    ]);
  });
});
