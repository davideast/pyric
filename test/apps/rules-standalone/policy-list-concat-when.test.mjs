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
  compileProjections,
  compileStorageProjections,
  emitSharedRuntime,
  instantiateStandaloneModule,
  interpretModule,
  lowerFirestore,
  lowerRtdbExpression,
  lowerStorage,
  parsePolicyIR,
  provePolicy,
} from '@pyric/rules/experimental/policy';

const MODULE_SOURCE = [
  'use extension bounded;',
  'export function buildEvents(added, removed, expanded, done) {',
  '  return bounded.concat([',
  "    bounded.map(added, item => {'type': 'added', 'id': item.id}, 8),",
  "    bounded.map(removed, item => {'type': 'removed', 'id': item.id}, 8),",
  "    when(expanded, {'type': 'expanded'}),",
  "    when(done, {'type': 'done'}),",
  '  ], 18);',
  '}',
  'export function firstIfAny(items) {',
  "  return when(items.size() > 0, {'id': items[0].id});",
  '}',
  'export function joinTight(a, b, flag) {',
  '  return bounded.concat([a, b, when(flag, 99)], 3);',
  '}',
  'export function overflowOrTrue(a, b) {',
  '  return (bounded.concat([a, b], 2).size() >= 0) || true;',
  '}',
  'export function absorbBadPart(a) {',
  "  return (bounded.concat([a, 'bad'], 4).size() >= 0) || true;",
  '}',
].join('\n');

const SMALL_LIMIT_SOURCE = [
  'use extension bounded;',
  'export function buildEvents(added, removed, expanded, done) {',
  '  return bounded.concat([',
  "    bounded.map(added, item => {'type': 'added', 'id': item.id}, 8),",
  "    bounded.map(removed, item => {'type': 'removed', 'id': item.id}, 8),",
  "    when(expanded, {'type': 'expanded'}),",
  "    when(done, {'type': 'done'}),",
  '  ], 17);',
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

describe('@pyric/rules/experimental/policy bounded.concat and when()', () => {
  test('matches across interpreter, standalone, and shared-runtime modules and fails closed on overflow', async () => {
    const compiled = compileBoundedModule(MODULE_SOURCE);
    assert.deepEqual(compiled.warnings, []);

    const interp = interpretModule(MODULE_SOURCE);
    const standalone = instantiateStandaloneModule(compiled.moduleSource);
    const sharedCompiled = compileBoundedModule(MODULE_SOURCE, {
      runtimeImport: './policy-runtime.mjs',
    });
    const sharedRt = emitSharedRuntime();
    assert.ok(sharedRt.exports.includes('concat'));
    assert.match(sharedRt.declarationSource, /export declare function concat\b/);

    const dir = mkdtempSync(join(tmpdir(), 'pyric-rules-concat-'));
    const rtFile = join(dir, 'policy-runtime.mjs');
    const modFile = join(dir, 'mod.mjs');
    writeFileSync(rtFile, sharedRt.moduleSource, 'utf8');
    writeFileSync(modFile, sharedCompiled.moduleSource, 'utf8');
    try {
      const shared = await import(pathToFileURL(modFile).href);
      for (const mod of [interp, standalone, shared]) {
        assert.deepEqual(
          mod.buildEvents([{ id: 'a1' }], [{ id: 'r1' }, { id: 'r2' }], true, false),
          [
            { type: 'added', id: 'a1' },
            { type: 'removed', id: 'r1' },
            { type: 'removed', id: 'r2' },
            { type: 'expanded' },
          ],
        );
        assert.deepEqual(mod.firstIfAny([]), []);
        assert.deepEqual(mod.firstIfAny([{ id: 'i1' }]), [{ id: 'i1' }]);
        assert.deepEqual(mod.joinTight([1], [2], true), [1, 2, 99]);
        assert.equal(capture(() => mod.joinTight([1, 2], [3], true)).message, 'Concat exceeds declared limit 3: 4 items');
        assert.equal(capture(() => mod.overflowOrTrue([1, 2], [3])).message, 'Concat exceeds declared limit 2: 3 items');
        assert.equal(mod.absorbBadPart([1]), true);
      }
    } finally {
      unlinkSync(modFile);
      unlinkSync(rtFile);
      rmdirSync(dir);
    }
  });

  test('warns at compile time when a join limit is smaller than the sum of known part limits', () => {
    const compiled = compileBoundedModule(SMALL_LIMIT_SOURCE);
    assert.deepEqual(compiled.warnings, [
      {
        code: 'BOUNDED_LIMIT_TOO_SMALL',
        message: "bounded.concat limit 17 is smaller than the sum of its parts' known limits (18).",
        span: { line: 3, col: 10, location: '3:10' },
      },
    ]);

    const proof = provePolicy(SMALL_LIMIT_SOURCE, { fuzz: { enabled: false } });
    assert.equal(proof.ok, true);
    assert.deepEqual(proof.staticCheck.warnings, compiled.warnings);

    const mod = instantiateStandaloneModule(compiled.moduleSource);
    const eight = Array.from({ length: 8 }, (_, i) => ({ id: `i${i}` }));
    assert.equal(mod.buildEvents(eight, eight, true, false).length, 17);
    assert.equal(
      capture(() => mod.buildEvents(eight, eight, true, true)).message,
      'Concat exceeds declared limit 17: 18 items',
    );

    const appendWarn = compileBoundedModule(
      'use extension bounded;\nexport function f(a, b) { return bounded.append(bounded.map(a, x => x, 4), bounded.map(b, x => x, 4), 7); }',
    );
    assert.equal(appendWarn.warnings.length, 1);
    assert.equal(appendWarn.warnings[0].code, 'BOUNDED_LIMIT_TOO_SMALL');
  });

  test('lets a local function when() win and refuses standalone-only when() in database targets', () => {
    const shadowedSrc = [
      'use extension bounded;',
      "function when(flag, kind, id) { return flag ? [{'kind': kind, 'id': id}] : []; }",
      "export function f(flag) { return when(flag, 'note', 'n1'); }",
    ].join('\n');
    assert.deepEqual(interpretModule(shadowedSrc).f(true), [{ kind: 'note', id: 'n1' }]);
    assert.deepEqual(instantiateStandaloneModule(compileBoundedModule(shadowedSrc).moduleSource).f(false), []);

    assert.throws(
      () => compilePolicy("transition t { require ok { return after.items == when(before.ok, 'a'); } }"),
      /when\(\).*cannot be lowered to database rules/,
    );
    assert.throws(
      () => compileFunction("function f(ok) { return when(ok, 'a'); }"),
      /when\(\).*cannot be lowered to database rules/,
    );

    const expr = parsePolicyIR(
      "use extension bounded; export function check(before, after) { return when(before.ok, 'a') == after.items; }",
      'module',
    ).functions[0].body;
    const fsRes = lowerFirestore(expr, compileProjections({ 'before.ok': 'resource.data.ok', 'after.items': 'request.resource.data.items' }));
    assert.equal(fsRes.predicate, undefined);
    assert.ok(fsRes.problems.some((p) => /standalone-only when\(\).*Firestore/.test(p)));

    const stRes = lowerStorage(expr, compileStorageProjections({ 'before.ok': 'resource.metadata.ok', 'after.items': 'request.resource.metadata.items' }));
    assert.equal(stRes.predicate, undefined);
    assert.ok(stRes.problems.some((p) => /standalone-only when\(\).*Storage/.test(p)));

    const rtdbRes = lowerRtdbExpression(expr, { 'before.ok': 'data', 'after.items': 'newData' });
    assert.equal(rtdbRes.predicate, undefined);
    assert.ok(rtdbRes.problems.some((p) => /standalone-only when\(\).*RTDB/.test(p)));
  });
});
