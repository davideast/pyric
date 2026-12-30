import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  compileBoundedModule,
  compileFunction,
  compilePolicy,
  emitSharedRuntime,
  instantiateStandaloneModule,
  interpretModule,
  type DiagnosticsMode,
} from '../../src/policy/index.js';
import { normalizeError, outcomesEqual } from '../../src/policy/prove-helpers.js';

type Mod = Record<string, (...args: unknown[]) => unknown>;

const tempDir = mkdtempSync(join(tmpdir(), 'pyric-runtime-err-details-'));
const sharedRt = emitSharedRuntime();
const sharedRtPath = join(tempDir, 'policy-runtime.mjs');
writeFileSync(sharedRtPath, sharedRt.moduleSource, 'utf8');
let seq = 0;

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function loadShared(moduleSource: string, tag: string): Promise<Mod> {
  const file = join(tempDir, `${tag}-${++seq}.mjs`);
  writeFileSync(file, moduleSource, 'utf8');
  return (await import(pathToFileURL(file).href)) as Mod;
}

async function compilePair(source: string, diagnostics?: DiagnosticsMode): Promise<{
  standalone: Mod;
  shared: Mod;
  standaloneSource: string;
  sharedSource: string;
}> {
  const opts = diagnostics === undefined ? undefined : { diagnostics };
  const st = compileBoundedModule(source, opts);
  const sh = compileBoundedModule(source, { ...opts, runtimeImport: './policy-runtime.mjs' });
  return {
    standalone: instantiateStandaloneModule(st.moduleSource),
    shared: await loadShared(sh.moduleSource, 'mod'),
    standaloneSource: st.moduleSource,
    sharedSource: sh.moduleSource,
  };
}

function captureError(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    if (err instanceof Error) return err;
    throw new Error(`Expected Error instance, got ${String(err)}`);
  }
  throw new Error('Expected function to throw');
}

function isPureAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 128) return false;
  }
  return true;
}

const MISSING_FIELD = [
  'use extension bounded;',
  'export function f(s) {',
  '  let a = 1;',
  '  return s.foo + a;',
  '}',
].join('\n');

const MAP_OVER_LIMIT = [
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

describe('default policy runtime error details', () => {
  test('reports field name, list size, and operand types in standalone and shared-runtime modes', async () => {
    const cases: Array<{ src: string; arg: unknown; ctor: string; message: string }> = [
      { src: MISSING_FIELD, arg: {}, ctor: 'RuleError', message: 'Missing own data value: foo' },
      {
        src: MAP_OVER_LIMIT,
        arg: [1, 2],
        ctor: 'ResourceLimitError',
        message: 'Traversal bound exceeded: 2 items, limit 1',
      },
      {
        src: LIST_PLUS_LIST,
        arg: [1, 2],
        ctor: 'RuleError',
        message: 'Operator + is not defined for list and list; use bounded.append',
      },
      {
        src: STRING_PLUS_INT,
        arg: 3,
        ctor: 'RuleError',
        message: 'Operator + is not defined for string and int; use string(x)',
      },
    ];

    for (const c of cases) {
      const { standalone, shared } = await compilePair(c.src);
      for (const mod of [standalone, shared]) {
        const err = captureError(() => mod.f!(c.arg));
        expect(err.constructor.name).toBe(c.ctor);
        expect(err.message).toBe(c.message);
      }
      const interpErr = captureError(() => interpretModule(c.src).f!(c.arg));
      expect(outcomesEqual(normalizeError(interpErr), normalizeError(captureError(() => standalone.f!(c.arg))))).toBe(
        true,
      );
    }

    // Interpreter also includes item counts on bounded.map while keeping its simulator field/type messages.
    expect(captureError(() => interpretModule(MAP_OVER_LIMIT).f!([1, 2])).message).toBe(
      'Collection exceeds declared limit 1: 2 items',
    );
    expect(captureError(() => interpretModule(MISSING_FIELD).f!({})).message).toContain('foo');
    expect(captureError(() => interpretModule(LIST_PLUS_LIST).f!([1, 2])).message).toContain('list and list');
    expect(captureError(() => interpretModule(STRING_PLUS_INT).f!(3)).message).toContain('string and int');
  });

  test('reports counts and limits across all bounded.* operations, flatMap output, and for...of', async () => {
    const src = [
      'use extension bounded;',
      'export function doSelect(l) { return bounded.select(l, x => x > 0, 1); }',
      'export function doAny(l) { return bounded.any(l, x => x > 0, 1); }',
      'export function doAll(l) { return bounded.all(l, x => x > 0, 1); }',
      'export function doCount(l) { return bounded.count(l, x => x > 0, 1); }',
      'export function doFold(l) { return bounded.fold(l, 0, (a, x) => a + x, 2); }',
      'export function doFlatMap(l) { return bounded.flatMap(l, x => [x], 1); }',
      'export function doFlatMapBig(n) { return bounded.flatMap(range(n), x => range(256), 32); }',
      'export function doAppend(a, b) { return bounded.append(a, b, 3); }',
      'export function doAppendErr(a, d) { return bounded.append(a, 1 / d, 2); }',
    ].join('\n');
    const { standalone, shared } = await compilePair(src);
    const interp = interpretModule(src);

    for (const mod of [standalone, shared]) {
      for (const fn of ['doSelect', 'doAny', 'doAll', 'doCount', 'doFlatMap']) {
        const err = captureError(() => mod[fn]!([1, 2, 3]));
        expect(err.constructor.name).toBe('ResourceLimitError');
        expect(err.message).toBe('Traversal bound exceeded: 3 items, limit 1');
      }
      const foldErr = captureError(() => mod.doFold!([1, 2, 3, 4]));
      expect(foldErr.constructor.name).toBe('ResourceLimitError');
      expect(foldErr.message).toBe('Traversal bound exceeded: 4 items, limit 2');

      const flatBig = captureError(() => mod.doFlatMapBig!(17));
      expect(flatBig.constructor.name).toBe('ResourceLimitError');
      expect(flatBig.message).toBe('List result bound exceeded: 4352 items, limit 4096');

      const appSum = captureError(() => mod.doAppend!([1, 2], [3, 4]));
      expect(appSum.constructor.name).toBe('ResourceLimitError');
      expect(appSum.message).toBe('Append exceeds declared limit 3: 4 items');

      const appFirst = captureError(() => mod.doAppend!([1, 2, 3, 4], [5]));
      expect(appFirst.constructor.name).toBe('ResourceLimitError');
      expect(appFirst.message).toBe('Append exceeds declared limit 3: 5 items');

      // First list over limit still wins as fatal ResourceLimitError over a recoverable suffix error.
      const appVsErr = captureError(() => mod.doAppendErr!([1, 2, 3], 0));
      expect(appVsErr.constructor.name).toBe('ResourceLimitError');
      expect(appVsErr.message).toBe('Append exceeds declared limit 2: 3 items');
    }

    expect(captureError(() => interp.doFold!([1, 2, 3, 4])).message).toBe(
      'Collection exceeds declared limit 2: 4 items',
    );
    expect(captureError(() => interp.doFlatMap!([1, 2, 3])).message).toBe(
      'Collection exceeds declared limit 1: 3 items',
    );
    expect(captureError(() => interp.doFlatMapBig!(17)).message).toBe(
      'List result bound exceeded: 4352 items, limit 4096',
    );
    expect(captureError(() => interp.doAppend!([1, 2], [3, 4])).message).toBe(
      'Append exceeds declared limit 3: 4 items',
    );
    expect(captureError(() => interp.doAppend!([1, 2, 3, 4], [5])).message).toBe(
      'Append exceeds declared limit 3: 5 items',
    );
    expect(captureError(() => interp.doAppendErr!([1, 2, 3], 0)).message).toBe(
      'Append exceeds declared limit 2: 3 items',
    );
  });

  test('names Rules operand types and hints only for supported string() and list+list pairs', async () => {
    const src = [
      'use extension bounded;',
      'export function add(a, b) { return a + b; }',
      'export function sub(a, b) { return a - b; }',
      'export function mul(a, b) { return a * b; }',
      'export function div(a, b) { return a / b; }',
      'export function mod(a, b) { return a % b; }',
      'export function lt(a, b) { return a < b; }',
      'export function ge(a, b) { return a >= b; }',
      'export function tsAdd() { return timestamp.value(0) + 1; }',
      'export function setAdd() { return [1].toSet() + [2]; }',
      'export function diffAdd() { return ({}).diff({}) + 1; }',
      'export function kindOf(x) { return kind(x); }',
    ].join('\n');
    const { standalone, shared } = await compilePair(src);

    for (const mod of [standalone, shared]) {
      expect(captureError(() => mod.add!('item', 3.5)).message).toBe(
        'Operator + is not defined for string and float; use string(x)',
      );
      expect(captureError(() => mod.add!(3, 'item')).message).toBe(
        'Operator + is not defined for int and string; use string(x)',
      );
      expect(captureError(() => mod.add!('ok=', true)).message).toBe(
        'Operator + is not defined for string and bool; use string(x)',
      );
      expect(captureError(() => mod.add!('v=', null)).message).toBe(
        'Operator + is not defined for string and null; use string(x)',
      );
      expect(captureError(() => mod.add!('item', [1])).message).toBe(
        'Operator + is not defined for string and list',
      );
      expect(captureError(() => mod.add!({}, {})).message).toBe('Operator + is not defined for map and map');
      expect(captureError(() => mod.sub!('a', 1)).message).toBe('Operator - is not defined for string and int');
      expect(captureError(() => mod.mul!('a', 2)).message).toBe('Operator * is not defined for string and int');
      expect(captureError(() => mod.div!('a', 2)).message).toBe('Operator / is not defined for string and int');
      expect(captureError(() => mod.mod!('a', 2)).message).toBe('Operator % is not defined for string and int');
      expect(captureError(() => mod.lt!(1, 'a')).message).toBe('Operator < is not defined for int and string');
      expect(captureError(() => mod.ge!(new Uint8Array([1]), 'a')).message).toBe(
        'Operator >= is not defined for bytes and string',
      );
      expect(captureError(() => mod.tsAdd!()).message).toBe('Operator + is not defined for timestamp and int');
      expect(captureError(() => mod.setAdd!()).message).toBe('Operator + is not defined for set and list');
      expect(captureError(() => mod.diffAdd!()).message).toBe('Operator + is not defined for map_diff and int');
      // User-visible kind() contract stays unchanged.
      expect(mod.kindOf!(1)).toBe('number');
      expect(mod.kindOf!(true)).toBe('boolean');
      expect(mod.kindOf!({})).toBe('object');
    }

    // Slow-path shared runtime helpers match fast-path messages.
    const rtMod = (await import(pathToFileURL(sharedRtPath).href)) as Mod;
    const st = rtMod.createBudget!(100);
    expect((rtMod.member!({}, 'slowKey') as Error).message).toBe('Missing own data value: slowKey');
    expect((rtMod.index!({}, 'idxKey') as Error).message).toBe('Missing own data value: idxKey');
    expect((rtMod.binary!(st, '+', [1n], [2n]) as Error).message).toBe(
      'Operator + is not defined for list and list; use bounded.append',
    );
  });

  test('truncates and sanitizes hostile keys while preserving getter, sparse-array, and forbidden-key errors', async () => {
    const src = [
      'use extension bounded;',
      'export function readKey(s, k) { return s[k]; }',
      'export function echo(x) { return x; }',
      'export function readProto(s) { return s.constructor; }',
    ].join('\n');
    const { standalone, shared } = await compilePair(src);
    const interp = interpretModule(src);

    const exact64 = 'k'.repeat(64);
    const long1000 = 'k'.repeat(1000);
    const huge100k = 'h'.repeat(100_000);
    const surrogateKey = 'a'.repeat(63) + '\uD83D\uDE00z';
    const ctrlKey = 'a\nb\x1b[31m\x00\x7fc';

    for (const mod of [standalone, shared]) {
      expect(captureError(() => mod.readKey!({}, '')).message).toBe('Missing own data value: ""');
      expect(captureError(() => mod.readKey!({}, exact64)).message).toBe(`Missing own data value: ${exact64}`);
      expect(captureError(() => mod.readKey!({}, long1000)).message).toBe(
        `Missing own data value: ${'k'.repeat(64)}...(truncated)`,
      );
      expect(captureError(() => mod.readKey!({}, surrogateKey)).message).toBe(
        `Missing own data value: ${'a'.repeat(63)}...(truncated)`,
      );
      expect(captureError(() => mod.readKey!({}, ctrlKey)).message).toBe(
        'Missing own data value: a\\x0ab\\x1b[31m\\x00\\x7fc',
      );
      expect(captureError(() => mod.readProto!({})).message).toBe(
        'Missing own data value: forbidden key constructor',
      );
      expect(captureError(() => mod.readKey!({}, '__proto__')).message).toBe(
        'Missing own data value: forbidden key __proto__',
      );

      // 100 KB getter key is rejected without firing and capped in the error message.
      let fired = false;
      const hugeGetter = Object.defineProperty({}, huge100k, {
        enumerable: true,
        get() {
          fired = true;
          return 1;
        },
      });
      const getterErr = captureError(() => mod.echo!(hugeGetter));
      expect(fired).toBe(false);
      expect(getterErr.constructor.name).toBe('RuleError');
      expect(getterErr.message).toBe(`Missing own data value: ${'h'.repeat(64)}...(truncated)`);

      // Sparse array keeps plain Missing own data value and RuleError class.
      const sparse = new Array<number>(3);
      sparse[0] = 1;
      sparse[2] = 3;
      const sparseErr = captureError(() => mod.echo!(sparse));
      expect(sparseErr.constructor.name).toBe('RuleError');
      expect(sparseErr.message).toBe('Missing own data value');
    }

    // Interpreter boundary matches key truncation and sparse-array message.
    let interpFired = false;
    const interpGetter = Object.defineProperty({}, huge100k, {
      enumerable: true,
      get() {
        interpFired = true;
        return 1;
      },
    });
    const igErr = captureError(() => interp.echo!(interpGetter));
    expect(interpFired).toBe(false);
    expect(igErr.constructor.name).toBe('EvalError');
    expect(igErr.message).toBe(`Missing own data value: ${'h'.repeat(64)}...(truncated)`);
    const sparse = new Array<number>(2);
    sparse[0] = 1;
    expect(captureError(() => interp.echo!(sparse)).message).toBe('Missing own data value');

    // Direct slow-path member() with a 100 KB key or symbol key stays bounded and omits non-string/number keys.
    const rtMod = (await import(pathToFileURL(sharedRtPath).href)) as Mod;
    expect((rtMod.member!({}, huge100k) as Error).message).toBe(
      `Missing own data value: ${'h'.repeat(64)}...(truncated)`,
    );
    expect((rtMod.member!({}, Symbol('hidden')) as Error).message).toBe('Missing own data value');
  });
});

describe('opt-in diagnostics: "source"', () => {
  test('appends exact policy line and column for all four cases in standalone and shared-runtime modes', async () => {
    const cases: Array<{ src: string; arg: unknown; ctor: string; message: string }> = [
      {
        src: MISSING_FIELD,
        arg: {},
        ctor: 'RuleError',
        message: 'Missing own data value: foo (at line 4, col 10)',
      },
      {
        src: MAP_OVER_LIMIT,
        arg: [1, 2],
        ctor: 'ResourceLimitError',
        message: 'Traversal bound exceeded: 2 items, limit 1 (at line 3, col 10)',
      },
      {
        src: LIST_PLUS_LIST,
        arg: [1, 2],
        ctor: 'RuleError',
        message: 'Operator + is not defined for list and list; use bounded.append (at line 3, col 12)',
      },
      {
        src: STRING_PLUS_INT,
        arg: 3,
        ctor: 'RuleError',
        message: 'Operator + is not defined for string and int; use string(x) (at line 3, col 17)',
      },
    ];

    for (const c of cases) {
      const { standalone, shared, standaloneSource, sharedSource } = await compilePair(c.src, 'source');
      expect(isPureAscii(standaloneSource)).toBe(true);
      expect(isPureAscii(sharedSource)).toBe(true);
      expect(standaloneSource).not.toContain('constructor.name');
      expect(sharedSource).not.toContain('constructor.name');
      for (const mod of [standalone, shared]) {
        const err = captureError(() => mod.f!(c.arg));
        expect(err.constructor.name).toBe(c.ctor);
        expect(err.message).toBe(c.message);
        expect(Object.keys(err)).toEqual([]);
      }
    }
  });

  test('preserves innermost location across nested calls, let bindings, fold lets, and nested bounded ops', async () => {
    const src = [
      'use extension bounded;',
      'function leaf(s) {',
      '  return s.missing;',
      '}',
      'export function viaCall(s) {',
      '  return leaf(s) + 1;',
      '}',
      'export function viaLet(s) {',
      '  let x = s.absent;',
      '  return x + 1;',
      '}',
      'export function unusedLet(s) {',
      '  let x = s.absent;',
      '  return 42;',
      '}',
      'export function nestedMap(xs) {',
      '  return bounded.map(xs, row => bounded.map(row, v => v, 1), 4);',
      '}',
      'export function foldLet(xs) {',
      '  return bounded.fold(xs, 0, (acc, it) => {',
      '    let val = it.score;',
      '    return acc + val;',
      '  }, 4);',
      '}',
      'export function badPred(xs) {',
      '  return bounded.select(xs, x => 1, 4);',
      '}',
      'export function longConcat(a, b) {',
      '  return a + b;',
      '}',
    ].join('\n');
    const { standalone, shared } = await compilePair(src, 'source');

    for (const mod of [standalone, shared]) {
      expect(captureError(() => mod.viaCall!({})).message).toBe(
        'Missing own data value: missing (at line 3, col 10)',
      );
      expect(captureError(() => mod.viaLet!({})).message).toBe(
        'Missing own data value: absent (at line 9, col 11)',
      );
      expect(mod.unusedLet!({})).toBe(42);
      const nestedErr = captureError(() => mod.nestedMap!([[1, 2]]));
      expect(nestedErr.constructor.name).toBe('ResourceLimitError');
      expect(nestedErr.message).toBe('Traversal bound exceeded: 2 items, limit 1 (at line 17, col 33)');
      expect(captureError(() => mod.foldLet!([{}])).message).toBe(
        'Missing own data value: score (at line 21, col 15)',
      );
      expect(captureError(() => mod.badPred!([1])).message).toBe('Expected a boolean (at line 26, col 10)');
      const concatErr = captureError(() => mod.longConcat!('a'.repeat(3000), 'b'.repeat(2000)));
      expect(concatErr.constructor.name).toBe('ResourceLimitError');
      expect(concatErr.message).toBe('String bound exceeded (at line 29, col 12)');
    }
  });

  test('preserves 3-valued &&/|| absorption, fatal ResourceLimitError, and explicit fail() parity', async () => {
    const src = [
      'use extension bounded;',
      'export function falseAnd(s) { return false && (s.foo == 1); }',
      'export function trueOr(s) { return true || (s.foo == 1); }',
      'export function errAndFalse(s) { return (s.foo == 1) && false; }',
      'export function errOrTrue(s) { return (s.foo == 1) || true; }',
      'export function errOrFalse(s) { return (s.foo == 1) || false; }',
      'export function nonBoolAnd(x) { return x && true; }',
      'export function fatalOr(xs) { return bounded.any(xs, x => x, 1) || true; }',
      'export function fatalAnd(xs) { return bounded.any(xs, x => x, 1) && false; }',
      'export function fatalSkip(xs) { return true || bounded.any(xs, x => x, 1); }',
      "export function explicitFail() { return fail('msg') || true; }",
      'export function failBadArg(x) { return fail(x); }',
      'export function failInner(s) { return fail(s.foo); }',
    ].join('\n');
    const { standalone, shared } = await compilePair(src, 'source');
    const interp = interpretModule(src);

    for (const mod of [standalone, shared]) {
      expect(mod.falseAnd!({})).toBe(false);
      expect(mod.trueOr!({})).toBe(true);
      expect(mod.errAndFalse!({})).toBe(false);
      expect(mod.errOrTrue!({})).toBe(true);
      expect(captureError(() => mod.errOrFalse!({})).message).toBe(
        'Missing own data value: foo (at line 6, col 41)',
      );
      expect(captureError(() => mod.nonBoolAnd!(1)).message).toBe('Expected a boolean (at line 7, col 42)');

      const fOr = captureError(() => mod.fatalOr!([false, false]));
      expect(fOr.constructor.name).toBe('ResourceLimitError');
      expect(fOr.message).toBe('Traversal bound exceeded: 2 items, limit 1 (at line 8, col 38)');
      const fAnd = captureError(() => mod.fatalAnd!([true, true]));
      expect(fAnd.constructor.name).toBe('ResourceLimitError');
      expect(fAnd.message).toBe('Traversal bound exceeded: 2 items, limit 1 (at line 9, col 39)');
      expect(mod.fatalSkip!([false, false])).toBe(true);

      const failErr = captureError(() => mod.explicitFail!());
      const interpFail = captureError(() => interp.explicitFail!());
      expect(failErr.constructor.name).toBe('Error');
      expect(failErr.message).toBe('msg');
      expect(normalizeError(failErr)).toEqual({ kind: 'explicit-fail', message: 'msg' });
      expect(outcomesEqual(normalizeError(failErr), normalizeError(interpFail))).toBe(true);

      const badArg = captureError(() => mod.failBadArg!(123));
      expect(badArg.constructor.name).toBe('RuleError');
      expect(badArg.message).toBe('Expected a string (at line 12, col 40)');

      const innerFail = captureError(() => mod.failInner!({}));
      expect(innerFail.constructor.name).toBe('RuleError');
      expect(innerFail.message).toBe('Missing own data value: foo (at line 13, col 44)');
    }
  });

  test('supports for...of loops, transitions, and rejects invalid diagnostics values', async () => {
    const loopSrc = [
      'use extension loops;',
      'function sum(xs) {',
      '  let t = 0;',
      '  for (const x of bounded(xs, 2)) {',
      '    t = t + x.v;',
      '  }',
      '  return t;',
      '}',
    ].join('\n');
    const cf = compileFunction(loopSrc);
    const loopSt = instantiateStandaloneModule(cf.standaloneModule({ diagnostics: 'source' }).moduleSource);
    const loopSh = await loadShared(
      cf.standaloneModule({ diagnostics: 'source', runtimeImport: './policy-runtime.mjs' }).moduleSource,
      'loop',
    );
    for (const mod of [loopSt, loopSh]) {
      const over = captureError(() => mod.sum!([1, 2, 3]));
      expect(over.constructor.name).toBe('ResourceLimitError');
      expect(over.message).toBe('Loop input length 3 exceeds declared bound 2 (at line 4, col 19)');
      expect(captureError(() => mod.sum!([{}])).message).toBe('Missing own data value: v (at line 5, col 13)');
    }

    const guardFn = compileFunction(
      'use extension loops;\nfunction pick(xs) {\n  for (const x of bounded(xs, 2)) {\n    if (x) return 1;\n  }\n  return 0;\n}',
    );
    const guardMod = instantiateStandaloneModule(guardFn.standaloneModule({ diagnostics: 'source' }).moduleSource);
    expect(captureError(() => guardMod.pick!([42])).message).toBe('Expected a boolean (at line 4, col 9)');

    const trSrc = [
      'use extension bounded;',
      'transition UpdateItems {',
      '  require check {',
      '    return bounded.all(input.items, it => it.ok == true, 1);',
      '  }',
      '}',
    ].join('\n');
    const tr = compilePolicy(trSrc);
    const trMod = instantiateStandaloneModule(tr.standaloneModule({ diagnostics: 'source' }).moduleSource);
    const fatal = trMod.judge!({ before: {}, after: {}, input: { items: [{ ok: true }, { ok: true }] } }) as {
      ok: boolean;
      fatal?: boolean;
      reason: string;
    };
    expect(fatal.ok).toBe(false);
    expect(fatal.fatal).toBe(true);
    expect(fatal.reason).toBe('Traversal bound exceeded: 2 items, limit 1 (at line 4, col 12)');

    expect(() =>
      compileBoundedModule(MISSING_FIELD, { diagnostics: 'verbose' as DiagnosticsMode }),
    ).toThrow('Invalid diagnostics: expected "none" or "source"');
    expect(() =>
      tr.standaloneModule({ diagnostics: 'full' as DiagnosticsMode }),
    ).toThrow('Invalid diagnostics: expected "none" or "source"');
  });

  test('default omits location wrappers, matches diagnostics: "none" byte-for-byte, and is smaller than "source"', () => {
    for (const src of [MISSING_FIELD, MAP_OVER_LIMIT, LIST_PLUS_LIST, STRING_PLUS_INT]) {
      const def = compileBoundedModule(src);
      const none = compileBoundedModule(src, { diagnostics: 'none' });
      const withLoc = compileBoundedModule(src, { diagnostics: 'source' });
      expect(def.moduleSource).toBe(none.moduleSource);
      expect(def.moduleSource).not.toContain('pyric.loc');
      expect(def.moduleSource).not.toContain('function _at(');
      expect(def.moduleSource).not.toContain('function _atT(');
      expect(def.moduleSource.length).toBeLessThan(withLoc.moduleSource.length);

      const shDef = compileBoundedModule(src, { runtimeImport: './policy-runtime.mjs' });
      const shNone = compileBoundedModule(src, { runtimeImport: './policy-runtime.mjs', diagnostics: 'none' });
      const shLoc = compileBoundedModule(src, { runtimeImport: './policy-runtime.mjs', diagnostics: 'source' });
      expect(shDef.moduleSource).toBe(shNone.moduleSource);
      expect(shDef.moduleSource).not.toContain('pyric.loc');
      expect(shDef.moduleSource).not.toContain('_at(');
      expect(shDef.moduleSource.length).toBeLessThan(shLoc.moduleSource.length);
    }
    expect(sharedRt.moduleSource).not.toContain('pyric.loc');
  });
});
