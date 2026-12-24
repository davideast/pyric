import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  compileBoundedModule,
  emitSharedRuntime,
  instantiateStandaloneModule,
} from '@pyric/rules/experimental/policy';

const MISSING_FIELD = [
  'use extension bounded;',
  'export function f(s) {',
  '  let a = 1;',
  '  return s.foo + a;',
  '}',
].join('\n');

const OVER_LIMIT = [
  'use extension bounded;',
  'export function f(l) {',
  '  return bounded.map(l, x => x, 1);',
  '}',
].join('\n');

const LIST_PLUS_LIST = [
  'use extension bounded;',
  'export function f(l) {',
  '  return l + [4];',
  '}',
].join('\n');

const STRING_PLUS_INT = [
  'use extension bounded;',
  'export function f(n) {',
  "  return 'item' + n;",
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

describe('@pyric/rules/experimental/policy runtime error details', () => {
  test('default runtime errors name missing fields, list sizes, and operand types', () => {
    const missing = compileBoundedModule(MISSING_FIELD);
    const missingNone = compileBoundedModule(MISSING_FIELD, { diagnostics: 'none' });
    assert.equal(missing.moduleSource, missingNone.moduleSource);
    assert.equal(
      capture(() => instantiateStandaloneModule(missing.moduleSource).f({})).message,
      'Missing own data value: foo',
    );

    const over = instantiateStandaloneModule(compileBoundedModule(OVER_LIMIT).moduleSource);
    assert.equal(
      capture(() => over.f([1, 2])).message,
      'Traversal bound exceeded: 2 items, limit 1',
    );

    const lists = instantiateStandaloneModule(compileBoundedModule(LIST_PLUS_LIST).moduleSource);
    assert.equal(
      capture(() => lists.f([1, 2])).message,
      'Operator + is not defined for list and list; use bounded.append',
    );

    const strInt = instantiateStandaloneModule(compileBoundedModule(STRING_PLUS_INT).moduleSource);
    assert.equal(
      capture(() => strInt.f(3)).message,
      'Operator + is not defined for string and int; use string(x)',
    );
  });

  test('diagnostics: "source" appends line and column while preserving absorption and fail()', () => {
    const run = (src, arg) => {
      const compiled = compileBoundedModule(src, { diagnostics: 'source' });
      return capture(() => instantiateStandaloneModule(compiled.moduleSource).f(arg));
    };

    assert.equal(run(MISSING_FIELD, {}).message, 'Missing own data value: foo (at line 4, col 10)');
    assert.equal(
      run(OVER_LIMIT, [1, 2]).message,
      'Traversal bound exceeded: 2 items, limit 1 (at line 3, col 10)',
    );
    assert.equal(
      run(LIST_PLUS_LIST, [1, 2]).message,
      'Operator + is not defined for list and list; use bounded.append (at line 3, col 12)',
    );
    assert.equal(
      run(STRING_PLUS_INT, 3).message,
      'Operator + is not defined for string and int; use string(x) (at line 3, col 17)',
    );

    const control = instantiateStandaloneModule(
      compileBoundedModule(
        [
          'use extension bounded;',
          'export function andSkip(s) { return false && (s.foo == 1); }',
          'export function orAbsorb(s) { return (s.foo == 1) || true; }',
          'export function fatal(xs) { return bounded.any(xs, x => x, 1) || true; }',
          "export function reject() { return fail('rejected') || true; }",
        ].join('\n'),
        { diagnostics: 'source' },
      ).moduleSource,
    );
    assert.equal(control.andSkip({}), false);
    assert.equal(control.orAbsorb({}), true);
    const fatalErr = capture(() => control.fatal([false, false]));
    assert.equal(fatalErr.constructor.name, 'ResourceLimitError');
    assert.equal(fatalErr.message, 'Traversal bound exceeded: 2 items, limit 1 (at line 4, col 36)');
    const failErr = capture(() => control.reject());
    assert.equal(failErr.constructor.name, 'Error');
    assert.equal(failErr.message, 'rejected');
  });

  test('shared-runtime modules report details and opt-in source locations', async () => {
    const plain = compileBoundedModule(OVER_LIMIT, { runtimeImport: './policy-runtime.mjs' });
    const withLoc = compileBoundedModule(OVER_LIMIT, {
      runtimeImport: './policy-runtime.mjs',
      diagnostics: 'source',
    });
    assert.ok(plain.moduleSource.length < withLoc.moduleSource.length);
    const dir = mkdtempSync(join(tmpdir(), 'pyric-rules-err-'));
    const rtFile = join(dir, 'policy-runtime.mjs');
    const modFile = join(dir, 'mod.mjs');
    writeFileSync(rtFile, emitSharedRuntime().moduleSource, 'utf8');
    writeFileSync(modFile, withLoc.moduleSource, 'utf8');
    try {
      const mod = await import(pathToFileURL(modFile).href);
      const err = capture(() => mod.f([1, 2]));
      assert.equal(err.constructor.name, 'ResourceLimitError');
      assert.equal(err.message, 'Traversal bound exceeded: 2 items, limit 1 (at line 3, col 10)');
    } finally {
      unlinkSync(modFile);
      unlinkSync(rtFile);
      rmdirSync(dir);
    }
  });
});
