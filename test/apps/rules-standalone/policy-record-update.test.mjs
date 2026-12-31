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
} from '@pyric/rules/experimental/policy';

const MODULE_SOURCE = [
  'use extension bounded;',
  'export function patch(item, updates) {',
  '  return with(item, updates);',
  '}',
  'export function promote(item) {',
  "  return with(item, {'status': 'active', 'count': item.count + 1});",
  '}',
  'export function orderedValues() {',
  "  return with({'2': 'first', '1': 'second', 'a': 'third'}, {'1': 'updated'}).values();",
  '}',
  'export function badLiteral(item) {',
  "  return with(item, {'__proto__': 1});",
  '}',
  'export function absorbUnknown(item) {',
  "  return (with(item, {'missing': 1}).count == 0) || true;",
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

describe('@pyric/rules/experimental/policy with() record update', () => {
  test('matches across interpreter, standalone, and shared-runtime modules and keeps key order', async () => {
    const interp = interpretModule(MODULE_SOURCE);
    const standalone = instantiateStandaloneModule(compileBoundedModule(MODULE_SOURCE).moduleSource);
    const sharedCompiled = compileBoundedModule(MODULE_SOURCE, {
      runtimeImport: './policy-runtime.mjs',
    });
    const sharedRt = emitSharedRuntime();
    assert.ok(sharedRt.exports.includes('withRecord'));
    assert.match(sharedRt.declarationSource, /export declare function withRecord\b/);

    const dir = mkdtempSync(join(tmpdir(), 'pyric-rules-with-'));
    const rtFile = join(dir, 'policy-runtime.mjs');
    const modFile = join(dir, 'mod.mjs');
    writeFileSync(rtFile, sharedRt.moduleSource, 'utf8');
    writeFileSync(modFile, sharedCompiled.moduleSource, 'utf8');
    try {
      const shared = await import(pathToFileURL(modFile).href);
      const item = { id: 'i1', count: 2, status: 'draft', note: 'keep' };

      for (const mod of [interp, standalone, shared]) {
        const updated = mod.promote(item);
        assert.deepEqual(updated, { id: 'i1', count: 3, status: 'active', note: 'keep' });
        assert.deepEqual(Object.keys(updated), ['id', 'count', 'status', 'note']);
        assert.deepEqual(mod.orderedValues(), ['first', 'updated', 'third']);
        assert.equal(mod.absorbUnknown(item), true);
      }
      assert.deepEqual(item, { id: 'i1', count: 2, status: 'draft', note: 'keep' });
    } finally {
      unlinkSync(modFile);
      unlinkSync(rtFile);
      rmdirSync(dir);
    }
  });

  test('refuses unknown fields by name and keeps forbidden keys refused', () => {
    const interp = interpretModule(MODULE_SOURCE);
    const standalone = instantiateStandaloneModule(compileBoundedModule(MODULE_SOURCE).moduleSource);
    const item = { id: 'i1', count: 2 };
    const protoPatch = JSON.parse('{"__proto__":{"polluted":true}}');

    for (const mod of [interp, standalone]) {
      assert.equal(capture(() => mod.patch(item, { typo: 1 })).message, 'Unknown record field: typo');
      assert.equal(capture(() => mod.patch(item, { toString: 1 })).message, 'Unknown record field: toString');
      assert.equal(capture(() => mod.badLiteral(item)).message, 'Missing own data value: forbidden key __proto__');
      assert.equal(capture(() => mod.patch(item, protoPatch)).message, 'Missing own data value: forbidden key __proto__');
      for (const key of ['constructor', 'prototype']) {
        const hostile = Object.create(null, { [key]: { value: 1, enumerable: true } });
        assert.equal(
          capture(() => mod.patch(item, hostile)).message,
          `Missing own data value: forbidden key ${key}`,
        );
      }
    }
    assert.equal({}.polluted, undefined);
  });

  test('reports clearly where with() cannot be lowered to database rules', () => {
    assert.throws(
      () => compilePolicy("transition t { require ok { return after == with(before, {'count': 2}); } }"),
      /with\(\).*cannot be lowered to database rules/,
    );
    assert.throws(
      () => compileFunction("function f(item) { return with(item, {'count': 2}); }"),
      /with\(\).*cannot be lowered to database rules/,
    );

    const parsed = parsePolicyIR(
      "use extension bounded; export function check(before, after) { return with(before, {'count': 2}).count == after.count; }",
      'module',
    );
    const expr = parsed.functions[0].body;

    const fsRes = lowerFirestore(
      expr,
      compileProjections({ before: 'resource.data', 'after.count': 'request.resource.data.count' }),
    );
    assert.equal(fsRes.predicate, undefined);
    assert.ok(fsRes.problems.some((p) => /standalone-only with\(\).*Firestore/.test(p)));

    const stRes = lowerStorage(
      expr,
      compileStorageProjections({ before: 'resource.metadata', 'after.count': 'request.resource.size' }),
    );
    assert.equal(stRes.predicate, undefined);
    assert.ok(stRes.problems.some((p) => /standalone-only with\(\).*Storage/.test(p)));

    const rtdbRes = lowerRtdbExpression(expr, { before: 'data', 'after.count': 'newData' });
    assert.equal(rtdbRes.predicate, undefined);
    assert.ok(rtdbRes.problems.some((p) => /standalone-only with\(\).*RTDB/.test(p)));
  });
});
