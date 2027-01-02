import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  compileBoundedModule,
  compileFunction,
  compilePolicy,
  emitSharedRuntime,
  instantiateStandaloneModule,
  interpretModule,
  provePolicy,
} from '@pyric/rules/experimental/policy';

const MODULE_SOURCE = [
  'use extension bounded;',
  'export function mapOne(l) {',
  '  return bounded.map(l, x => { let q = x * 2; return q + 1; }, 8);',
  '}',
  'export function mapReturnOnly(l) {',
  '  return bounded.map(l, x => { return x + 1; }, 8);',
  '}',
  'export function mapToRecord(l) {',
  "  return bounded.map(l, x => { let q = x * 2; let r = q + 1; return {'a': q, 'b': r}; }, 8);",
  '}',
  'export function selectBig(l) {',
  '  return bounded.select(l, x => { let q = x * 2; return q >= 6; }, 8);',
  '}',
  'export function anyMatch(l) {',
  '  return bounded.any(l, x => { let q = x * 2; return q == 6; }, 8);',
  '}',
  'export function allEven(l) {',
  '  return bounded.all(l, x => { let q = x * 2; return q % 2 == 0; }, 8);',
  '}',
  'export function countBig(l) {',
  '  return bounded.count(l, x => { let q = x * 2; return q > 4; }, 8);',
  '}',
  'export function flatPairs(l) {',
  '  return bounded.flatMap(l, x => { let q = x * 2; return [q, q + 1]; }, 8);',
  '}',
  'export function mapLiterals(l) {',
  '  return {',
  "    'quoted': bounded.map(l, x => {'a': x}, 8),",
  "    'empty': bounded.map(l, x => {}, 8),",
  "    'ident': bounded.map(l, x => {a: x}, 8),",
  "    'keywords': bounded.map(l, x => {'let': x, 'return': x + 1}, 8),",
  "    'prefixed': bounded.map(l, x => {letter: x, returned: x + 1}, 8),",
  '  };',
  '}',
  'export function unusedRecoverable(l) {',
  '  return bounded.map(l, x => { let bad = int(1) / 0; return x + 1; }, 8);',
  '}',
  'export function anyAbsorb(l) {',
  '  return bounded.any(l, x => { let q = int(10) / x; return q == 5; }, 8);',
  '}',
  'export function allAbsorb(l) {',
  '  return bounded.all(l, x => { let q = int(10) / x; return q == 99; }, 8);',
  '}',
  'export function fatalUnusedLet(rows) {',
  '  return bounded.any(rows, row => { let inner = bounded.map(row, y => y, 1); return true; }, 4) || true;',
  '}',
].join('\n');

function capture(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected call to throw');
}

describe('@pyric/rules/experimental/policy unary arrow let blocks', () => {
  test('matches across interpreter, standalone, and shared-runtime modules and keeps map literals intact', async () => {
    const compiled = compileBoundedModule(MODULE_SOURCE);
    assert.deepEqual(compiled.warnings, []);

    const interp = interpretModule(MODULE_SOURCE);
    const standalone = instantiateStandaloneModule(compiled.moduleSource);
    const sharedCompiled = compileBoundedModule(MODULE_SOURCE, {
      runtimeImport: './policy-runtime.mjs',
    });
    const sharedRt = emitSharedRuntime();

    const dir = mkdtempSync(join(tmpdir(), 'pyric-rules-unary-let-'));
    const rtFile = join(dir, 'policy-runtime.mjs');
    const modFile = join(dir, 'mod.mjs');
    writeFileSync(rtFile, sharedRt.moduleSource, 'utf8');
    writeFileSync(modFile, sharedCompiled.moduleSource, 'utf8');
    try {
      const shared = await import(pathToFileURL(modFile).href);
      for (const mod of [interp, standalone, shared]) {
        assert.deepEqual(mod.mapOne([1]), [3]);
        assert.deepEqual(mod.mapOne([1, 2, 3]), [3, 5, 7]);
        assert.deepEqual(mod.mapOne([]), []);
        assert.deepEqual(mod.mapReturnOnly([1, 4]), [2, 5]);
        assert.deepEqual(mod.mapToRecord([2]), [{ a: 4, b: 5 }]);
        assert.deepEqual(mod.selectBig([1, 2, 3, 4]), [3, 4]);
        assert.equal(mod.anyMatch([1, 3]), true);
        assert.equal(mod.anyMatch([1, 2]), false);
        assert.equal(mod.allEven([1, 2, 3]), true);
        assert.equal(mod.countBig([1, 2, 3, 4]), 2);
        assert.deepEqual(mod.flatPairs([1, 3]), [2, 3, 6, 7]);
        assert.deepEqual(mod.mapLiterals([1]), {
          quoted: [{ a: 1 }],
          empty: [{}],
          ident: [{ a: 1 }],
          keywords: [{ let: 1, return: 2 }],
          prefixed: [{ letter: 1, returned: 2 }],
        });
        assert.deepEqual(mod.unusedRecoverable([1, 2]), [2, 3]);
        assert.equal(mod.anyAbsorb([0, 2]), true);
        assert.equal(mod.allAbsorb([0, 2]), false);
        assert.match(capture(() => mod.fatalUnusedLet([[1, 2]])).message, /limit 1/);
      }
    } finally {
      unlinkSync(modFile);
      unlinkSync(rtFile);
      rmdirSync(dir);
    }

    const locatedSrc = [
      'use extension bounded;',
      'export function readScore(items) {',
      '  return bounded.map(items, item => {',
      '    let val = item.score;',
      '    return val + 1;',
      '  }, 4);',
      '}',
    ].join('\n');
    const located = instantiateStandaloneModule(
      compileBoundedModule(locatedSrc, { diagnostics: 'source' }).moduleSource,
    );
    assert.equal(
      capture(() => located.readScore([{}])).message,
      'Missing own data value: score (at line 4, col 15)',
    );
  });

  test('keeps block-declared names scoped to the arrow and matches fold binding rules', () => {
    const leakSrc = [
      'use extension bounded;',
      'export function f(l) {',
      '  let out = bounded.map(l, x => { let q = x * 2; return q + 1; }, 8);',
      '  return q;',
      '}',
    ].join('\n');
    assert.throws(() => compileBoundedModule(leakSrc), /Undeclared binding: q/);
    assert.throws(() => interpretModule(leakSrc), /Undeclared binding: q/);

    const reuseSrc = [
      'use extension bounded;',
      'export function f(l) {',
      '  let first = bounded.map(l, x => { let q = x * 2; return q + 1; }, 8);',
      '  let second = bounded.map(l, x => { let q = x * 3; return q; }, 8);',
      '  let q = 10;',
      "  return {'first': first, 'second': second, 'q': q};",
      '}',
    ].join('\n');
    const expected = { first: [3], second: [3], q: 10 };
    assert.deepEqual(interpretModule(reuseSrc).f([1]), expected);
    assert.deepEqual(instantiateStandaloneModule(compileBoundedModule(reuseSrc).moduleSource).f([1]), expected);

    const invalid = [
      ['export function f(l) { let q = 1; return bounded.map(l, x => { let q = x; return q; }, 8); }', /Duplicate binding: q/],
      ['export function f(l) { return bounded.map(l, x => { let x = 1; return x; }, 8); }', /Duplicate binding: x/],
      ['export function f(l) { return bounded.map(l, x => { let q = 1; let q = 2; return q; }, 8); }', /Duplicate binding: q/],
      ['export function f(l) { return bounded.map(l, x => { let q = q + 1; return q; }, 8); }', /Undeclared binding: q/],
      ['export function f(l) { return bounded.map(l, x => { let a = b; let b = 1; return a; }, 8); }', /Undeclared binding: b/],
      ['export function f(l) { return bounded.map(l, x => { let q = x * 2; }, 8); }', /Expected .*"return"/],
    ];
    for (const [body, pattern] of invalid) {
      assert.throws(() => compileBoundedModule(`use extension bounded;\n${body}`), pattern);
    }
  });

  test('works in transition and function policies, tracks warnings, and passes provePolicy', () => {
    const txSrc = [
      'use extension bounded;',
      'transition updateItems {',
      '  require valid {',
      '    let mapped = bounded.map(input.items, x => { let q = x * 2; return q + 1; }, 4);',
      '    return after.items == mapped && bounded.all(input.items, x => { let d = x - 1; return d >= 0; }, 4);',
      '  }',
      '}',
    ].join('\n');
    const policy = compilePolicy(txSrc);
    const txMod = instantiateStandaloneModule(policy.standaloneModule().moduleSource);
    const okTx = { before: {}, after: { items: [3, 5] }, input: { items: [1, 2] } };
    const badTx = { before: {}, after: { items: [1] }, input: { items: [0] } };
    assert.deepEqual(policy.judge(okTx), { ok: true });
    assert.deepEqual(txMod.judge(okTx), { ok: true });
    assert.equal(policy.judge(badTx).ok, false);
    assert.equal(txMod.judge(badTx).ok, false);

    const fn = compileFunction('use extension bounded;\nfunction f(l) { return bounded.map(l, x => { let q = x * 2; return q + 1; }, 8); }');
    assert.deepEqual(fn([1]).map(Number), [3]);
    assert.deepEqual(instantiateStandaloneModule(fn.standaloneModule().moduleSource).f([1]), [3]);

    const warned = compileBoundedModule([
      'use extension bounded;',
      'export function f(a) {',
      '  let ratios = bounded.map(a, x => { let fl = x + 0.0; return fl / 2 + x / 3; }, 4);',
      '  let joined = bounded.concat([bounded.flatMap(a, x => { let pair = [x, x]; return pair; }, 4), [1]], 8);',
      "  return {'ratios': ratios, 'joined': joined};",
      '}',
    ].join('\n'));
    assert.deepEqual(warned.warnings.map((w) => [w.code, w.span?.line]), [
      ['AMBIGUOUS_DIVISION', 3],
      ['BOUNDED_LIMIT_TOO_SMALL', 4],
    ]);

    const proof = provePolicy(txSrc, {
      scenarios: [
        { name: 'allow mapped', transition: okTx, expectOk: true },
        { name: 'deny zero', transition: badTx, expectOk: false, expectRequirement: 'valid' },
      ],
      fuzz: { seed: 42, cases: 32, includeAdversarial: true },
    });
    assert.equal(proof.ok, true);
    assert.deepEqual(proof.fuzz.divergences, []);
  });
});
