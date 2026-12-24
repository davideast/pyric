import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  compileBoundedModule,
  compileFunction,
  compilePolicy,
  provePolicy,
} from '@pyric/rules/experimental/policy';

function captureError(fn) {
  let caught;
  assert.throws(fn, (err) => {
    caught = err;
    return true;
  });
  return caught instanceof Error ? caught.message : String(caught);
}

describe('@pyric/rules/experimental/policy bounded diagnostics', () => {
  test('reports unknown arrow-form bounded operations at the operation name with suggestions', () => {
    const cases = [
      ['bounded.filter(l, x => x < 2, 8)', 'Line 2, col 39: Unknown bounded.filter operation; did you mean bounded.select?'],
      ['bounded.reduce(l, 0, (a, x) => a + x, 8)', 'Line 2, col 39: Unknown bounded.reduce operation; did you mean bounded.fold?'],
      ['bounded.some(l, x => x < 2, 8)', 'Line 2, col 39: Unknown bounded.some operation; did you mean bounded.any?'],
      ['bounded.every(l, x => x < 2, 8)', 'Line 2, col 39: Unknown bounded.every operation; did you mean bounded.all?'],
      [
        'bounded.find(l, x => x < 2, 8)',
        'Line 2, col 39: Unknown bounded.find operation; use bounded.select to filter matches (or bounded.any to test for one).',
      ],
    ];
    for (const [call, expected] of cases) {
      const src = `use extension bounded;\nexport function f(l) { return ${call}; }`;
      assert.equal(captureError(() => compileBoundedModule(src)), expected);
    }

    assert.equal(
      captureError(() => compileFunction('use extension bounded;\nfunction f(l) { return bounded.filter(l, x => x < 2, 8); }')),
      'Line 2, col 32: Unknown bounded.filter operation; did you mean bounded.select?',
    );

    const transitionSrc = [
      'use extension bounded;',
      'transition CheckItems {',
      '  require valid {',
      '    return bounded.filter(input.items, x => x < 2, 8) == [];',
      '  }',
      '}',
    ].join('\n');
    assert.equal(
      captureError(() => compilePolicy(transitionSrc)),
      'Line 4, col 20: Unknown bounded.filter operation; did you mean bounded.select?',
    );

    const report = provePolicy('use extension bounded;\nexport function f(l) { return bounded.filter(l, x => x < 2, 8); }');
    assert.equal(report.ok, false);
    assert.equal(report.staticCheck.ok, false);
    assert.equal(
      report.staticCheck.error,
      'Line 2, col 39: Unknown bounded.filter operation; did you mean bounded.select?',
    );
  });

  test('reports unknown and malformed non-arrow bounded calls with line and column', () => {
    assert.equal(
      captureError(() => compileBoundedModule('use extension bounded;\nexport function f(l) { return bounded.concat(l, [1], 8); }')),
      'Line 2, col 39: Unknown bounded.concat operation; did you mean bounded.append?',
    );
    assert.equal(
      captureError(() => compileBoundedModule('use extension bounded;\nexport function f(l) { return bounded.sum(l, 8); }')),
      'Line 2, col 39: Unknown bounded.sum operation. Supported: map, flatMap, select, any, all, count, fold, append.',
    );
    assert.equal(
      captureError(() => compileBoundedModule('use extension bounded;\nexport function f(l) { return bounded.append(l, [1]); }')),
      'Line 2, col 39: Invalid bounded.append call or bound',
    );
    assert.equal(
      captureError(() => compileBoundedModule('use extension bounded;\nexport function f(l) { return bounded.map(l, 8); }')),
      'Line 2, col 39: Invalid bounded.map call or bound',
    );
    const transitionSum = [
      'use extension bounded;',
      'transition CheckItems {',
      '  require valid {',
      '    return bounded.sum(input.items, 8) == 0;',
      '  }',
      '}',
    ].join('\n');
    assert.equal(
      captureError(() => compilePolicy(transitionSum)),
      'valid at 3:3: Line 4, col 20: Unknown bounded.sum operation. Supported: map, flatMap, select, any, all, count, fold, append.',
    );
  });

  test('preserves syntax error positions inside known bounded operations and ignores non-calls', () => {
    const mapErr = captureError(() =>
      compileBoundedModule('use extension bounded;\nexport function f(l) { return bounded.map(l, x => , 8); }'),
    );
    assert.match(mapErr, /^Line 2, col 51:/);
    assert.doesNotMatch(mapErr, /Unknown bounded\./);

    const foldErr = captureError(() =>
      compileBoundedModule('use extension bounded;\nexport function f(l) { return bounded.fold(l, 0, (a, x) => , 8); }'),
    );
    assert.match(foldErr, /^Line 2, col 60:/);
    assert.doesNotMatch(foldErr, /Unknown bounded\./);

    const commentErr = captureError(() =>
      compileBoundedModule('use extension bounded;\n// bounded.filter(l, x => x < 2, 8)\nexport function f(l) { return ; }'),
    );
    assert.match(commentErr, /^Line 3, col 31:/);
    assert.doesNotMatch(commentErr, /Unknown bounded\./);
  });
});
