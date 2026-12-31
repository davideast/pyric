import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Expression } from '../../src/grammar/FirestoreAST.js';
import { EvalError, ExpressionLimitError, ResourceLimitError } from '../../src/simulator/eval-error.js';
import { ExpressionBudget } from '../../src/simulator/expression-budget.js';
import { createPolicyContext, evalIRExpr } from '../../src/policy/eval-ir.js';
import {
  compileBoundedModule,
  emitSharedRuntime,
  instantiateStandaloneModule,
  interpretModule,
  parsePolicyIR,
  provePolicy,
  type DiagnosticsMode,
} from '../../src/policy/index.js';
import { normalizeError, outcomesEqual } from '../../src/policy/prove-helpers.js';
import { applyRecordUpdate } from '../../src/policy/record-update.js';

type Mod = Record<string, (...args: unknown[]) => unknown>;

const tempDir = mkdtempSync(join(tmpdir(), 'pyric-record-update-'));
const tempFiles: string[] = [];
let seq = 0;

function writeTemp(name: string, content: string): string {
  const file = join(tempDir, name);
  writeFileSync(file, content, 'utf8');
  tempFiles.push(file);
  return file;
}

const sharedRt = emitSharedRuntime();
const sharedRtPath = writeTemp('policy-runtime.mjs', sharedRt.moduleSource);

afterAll(() => {
  for (const file of tempFiles.reverse()) unlinkSync(file);
  rmdirSync(tempDir);
});

async function loadMjs(source: string, tag: string): Promise<Mod> {
  const file = writeTemp(`${tag}-${++seq}.mjs`, source);
  return (await import(pathToFileURL(file).href)) as Mod;
}

async function compileAll(
  source: string,
  options: { expressionLimit?: number; diagnostics?: DiagnosticsMode } = {},
): Promise<{
  interp: Mod;
  inProc: Mod;
  standalone: Mod;
  shared: Mod;
  all: Mod[];
  standaloneSource: string;
  sharedSource: string;
}> {
  const interp = interpretModule(source, { expressionLimit: options.expressionLimit });
  const st = compileBoundedModule(source, options);
  const sh = compileBoundedModule(source, { ...options, runtimeImport: './policy-runtime.mjs' });
  const inProc = instantiateStandaloneModule(st.moduleSource);
  const standalone = await loadMjs(st.moduleSource, 'self');
  const shared = await loadMjs(sh.moduleSource, 'shared');
  return {
    interp,
    inProc,
    standalone,
    shared,
    all: [interp, inProc, standalone, shared],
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

function parseModuleExpr(exprSource: string): Expression {
  const src = `use extension bounded; export function f(before, after) { return ${exprSource}; }`;
  return parsePolicyIR(src, 'module').functions[0]!.body as Expression;
}

const KEYS_20 = [
  'default', 'foo-bar', 'toString', 'val', 'k4',
  'k5', 'k6', 'k7', 'k8', 'k9',
  'k10', 'k11', 'k12', 'k13', 'k14',
  'k15', 'k16', 'k17', 'k18', 'k19',
] as const;

describe('with(record, updates) parity across interpreter and emitted modules', () => {
  test('updates selected fields immutably, keeps source key order, and handles empty/nested/chained calls', async () => {
    const src = `
      use extension bounded;
      export function patch(item, updates) { return with(item, updates); }
      export function step(item) {
        return with(item, { status: 'active', 'count': item.count + 1, 'f9': true });
      }
      export function nested(item) {
        return with(with(item, { 'meta': with(item.meta, { 'tag': 'v2' }) }), { 'count': 5 });
      }
      export function batch(items) {
        return bounded.map(items, it => with(it, { 'count': it.count + 10 }), 4);
      }
      export function foldCount(item, deltas) {
        return bounded.fold(deltas, item, (acc, d) => with(acc, { 'count': acc.count + d }), 4);
      }
      export function inspect(item) {
        let next = with(item, { 'b': 20, 'c': 30 });
        return {
          'isMap': next is map,
          'kind': kind(next),
          'size': next.size(),
          'keys': next.keys(),
          'values': next.values(),
          'hasA': 'a' in next,
          'gotB': next.get('b', -1),
          'idxC': next['c'],
          'changed': next.diff(item).changedKeys().size(),
          'origB': item.b
        };
      }
      export function paramNamed(with) {
        return with(with, { 'a': 9 });
      }
    `;
    const engines = await compileAll(src);
    expect(isPureAscii(engines.standaloneSource)).toBe(true);
    expect(isPureAscii(engines.sharedSource)).toBe(true);
    expect(engines.sharedSource).toContain('withRecord as $m');

    const decl = compileBoundedModule(src).declarationSource;
    expect(decl).toContain('export declare function paramNamed(with_: unknown): unknown;');

    const wide = Object.freeze({
      id: 'i1', count: 2, status: 'draft', f3: 'x', f4: 4,
      f5: null, f6: false, f7: 7.5, f8: 'y', f9: false, f10: 'end',
    });
    const wideKeys = Object.keys(wide);
    const patchObj = Object.freeze({ f10: 'done', id: 'i2' });

    for (const mod of engines.all) {
      const stepped = mod.step!(wide) as Record<string, unknown>;
      expect(stepped).toEqual({ ...wide, count: 3, status: 'active', f9: true });
      expect(Object.keys(stepped)).toEqual(wideKeys);
      // Repeated call exercises the frozen-input cache without stale mutation.
      expect(mod.step!(wide)).toEqual({ ...wide, count: 3, status: 'active', f9: true });

      const patched = mod.patch!(wide, patchObj) as Record<string, unknown>;
      expect(patched).toEqual({ ...wide, id: 'i2', f10: 'done' });
      expect(Object.keys(patched)).toEqual(wideKeys);

      const unchanged = mod.patch!(wide, {}) as Record<string, unknown>;
      expect(unchanged).toEqual(wide);
      expect(Object.keys(unchanged)).toEqual(wideKeys);
      expect(mod.patch!({}, {})).toEqual({});

      expect(mod.nested!({ id: 'i1', count: 1, meta: { tag: 'v1', owner: 'u1' } })).toEqual({
        id: 'i1', count: 5, meta: { tag: 'v2', owner: 'u1' },
      });
      expect(mod.batch!([{ id: 'a', count: 1 }, { id: 'b', count: 2 }])).toEqual([
        { id: 'a', count: 11 }, { id: 'b', count: 12 },
      ]);
      expect(mod.foldCount!({ id: 'a', count: 0 }, [1, 2, 3])).toEqual({ id: 'a', count: 6 });

      expect(mod.inspect!({ c: 1, a: 2, b: 3 })).toEqual({
        isMap: true, kind: 'object', size: 3,
        keys: ['a', 'b', 'c'], values: [30, 2, 20],
        hasA: true, gotB: 20, idxC: 30, changed: 2, origB: 3,
      });
      expect(mod.paramNamed!({ a: 1, b: 2 })).toEqual({ a: 9, b: 2 });
    }
  });

  test('preserves Rules value types, signed zero, int64 extremes, and cross-type replacements', async () => {
    const src = `
      use extension bounded;
      export function types(raw) {
        let base = {
          'n': 1, 'f': 1.0, 'z': 0, 'nan': 0.0, 'inf': 0.0,
          'big': -9223372036854775808, 'hi': 0, 'opt': null, 'clear': 7,
          'flag': true, 'text': 'hi', 'xs': [1], 'bin': raw,
          'ts': timestamp.date(2026, 1, 2), 'dur': duration.value(5, 's'),
          'set': [1, 2].toSet(), 'diff': { 'a': 1 }.diff({ 'a': 2 })
        };
        let next = with(base, {
          'n': 1.0, 'z': -0.0, 'nan': 0.0 / 0.0, 'inf': 1.0 / 0.0,
          'hi': 9007199254740993, 'opt': 42, 'clear': null,
          'flag': false, 'text': '', 'xs': []
        });
        return {
          'nIsFloat': next.n is float,
          'fIsFloat': next.f is float,
          'z': next.z,
          'isNan': math.isNaN(next.nan),
          'inf': next.inf,
          'big': next.big,
          'hi': next.hi,
          'opt': next.opt,
          'clear': next.clear,
          'flag': next.flag,
          'text': next.text,
          'xs': next.xs,
          'bin': next.bin,
          'ts': next.ts,
          'dur': next.dur,
          'setSize': next.set.size(),
          'diffKind': kind(next.diff)
        };
      }
    `;
    const engines = await compileAll(src);
    const bytes = new Uint8Array([1, 2, 3]);
    for (const mod of engines.all) {
      const out = mod.types!(bytes) as Record<string, unknown>;
      expect(out.nIsFloat).toBe(true);
      expect(out.fIsFloat).toBe(true);
      expect(Object.is(out.z, -0)).toBe(true);
      expect(out.isNan).toBe(true);
      expect(out.inf).toBe(Number.POSITIVE_INFINITY);
      expect(out.big).toBe(-(1n << 63n));
      expect(out.hi).toBe(9007199254740993n);
      expect(out.opt).toBe(42);
      expect(out.clear).toBeNull();
      expect(out.flag).toBe(false);
      expect(out.text).toBe('');
      expect(out.xs).toEqual([]);
      expect(out.bin).toEqual(new Uint8Array([1, 2, 3]));
      expect(out.ts).toEqual({ __type: 'timestamp', seconds: 1767312000, nanos: 0 });
      expect(out.dur).toEqual({ __type: 'duration', seconds: 5, nanos: 0 });
      expect(out.setSize).toBe(2);
      expect(out.diffKind).toBe('map_diff');
    }
  });

  test('works inside module for...of accumulator and guard loops with parity', async () => {
    const src = `
      use extension bounded;
      use extension loops;
      export function accumulate(item, deltas) {
        let cur = item;
        for (const d of bounded(deltas, 4)) {
          cur = with(cur, { 'count': cur.count + d });
        }
        return cur;
      }
      export function firstMatch(xs) {
        for (const x of bounded(xs, 4)) {
          if (x > 2) return with({ '2': 'a', '1': 'b', 'k': 0 }, { 'k': x }).values();
        }
        return [];
      }
    `;
    const engines = await compileAll(src);
    for (const mod of engines.all) {
      expect(mod.accumulate!({ id: 'i1', count: 1 }, [2, 3, 4])).toEqual({ id: 'i1', count: 10 });
      expect(mod.firstMatch!([1, 2, 5])).toEqual(['a', 'b', 5]);
      expect(mod.firstMatch!([1, 2])).toEqual([]);
    }
  });

  test('preserves written order for integer-like keys and reuses 20-key static record shapes', async () => {
    const shapeLit = `{ ${KEYS_20.map((k, i) => `${JSON.stringify(k)}: ${i}`).join(', ')} }`;
    const src = `
      use extension bounded;
      export function idxOrder() {
        let base = { '2': 'x', '1': 'y', 'a': 'z' };
        let once = with(base, { '1': 'Y' });
        let twice = with(once, { 'a': 'Z', '2': 'X' });
        return { 'once': once.values(), 'twice': twice.values(), 'keys': twice.keys(), 'base': base.values() };
      }
      export function updateShape() {
        let base = ${shapeLit};
        return with(base, { 'k19': 99, 'default': -1, 'toString': 'ok' });
      }
      export function updateHostShape(rec) {
        return with(rec, { 'foo-bar': 'next', 'k10': 100 });
      }
    `;
    const engines = await compileAll(src);
    expect(engines.standaloneSource).toContain('function _S0(');
    const host20: Record<string, unknown> = {};
    for (let i = 0; i < KEYS_20.length; i++) host20[KEYS_20[i]!] = i;

    for (const mod of engines.all) {
      expect(mod.idxOrder!()).toEqual({
        once: ['x', 'Y', 'z'],
        twice: ['X', 'Y', 'Z'],
        keys: ['1', '2', 'a'],
        base: ['x', 'y', 'z'],
      });
      const built = mod.updateShape!() as Record<string, unknown>;
      expect(Object.keys(built)).toEqual([...KEYS_20]);
      expect(built.default).toBe(-1);
      expect(built['toString']).toBe('ok');
      expect(built.k19).toBe(99);

      const updatedHost = mod.updateHostShape!(host20) as Record<string, unknown>;
      expect(Object.keys(updatedHost)).toEqual([...KEYS_20]);
      expect(updatedHost['foo-bar']).toBe('next');
      expect(updatedHost.k10).toBe(100);
    }

    // Verify withRecord directly constructs through the registered shape constructor and exporter.
    const rt = (await import(pathToFileURL(sharedRtPath).href)) as Record<string, (...args: unknown[]) => unknown>;
    let exporterCalls = 0;
    function Shape(this: Record<string, unknown>, ...vals: unknown[]) {
      for (let i = 0; i < KEYS_20.length; i++) this[KEYS_20[i]!] = vals[i];
    }
    const exporter = (_s: unknown, v: Record<string, unknown>) => {
      exporterCalls++;
      return { k19: v.k19 };
    };
    Shape.prototype = rt.fMkSp!(exporter) as object;
    const table = rt.fRegSp!([Shape]);
    const st = rt.createBudget!(1000, table);
    const rec = Reflect.construct(Shape, KEYS_20.map((_, i) => BigInt(i))) as Record<string, unknown>;
    const next = rt.withRecord!(st, rec, { k19: 77n }) as Record<string, unknown>;
    expect(Object.getPrototypeOf(next)).toBe(Shape.prototype);
    expect(Object.keys(next)).toEqual([...KEYS_20]);
    expect(next.k19).toBe(77n);
    expect(rec.k19).toBe(19n);
    expect(rt.exportVal!(st, next)).toEqual({ k19: 77n });
    expect(exporterCalls).toBe(1);
  });

  test('passes provePolicy scenario replay and seeded differential fuzzing', () => {
    const src = `
      use extension bounded;
      export function update(item, patch) {
        return with(item, patch);
      }
    `;
    const report = provePolicy(src, {
      scenarios: [
        { name: 'update field', functionName: 'update', args: [{ b: 1, a: 2 }, { a: 9 }], expectValue: { b: 1, a: 9 } },
        { name: 'empty patch', functionName: 'update', args: [{ a: 1 }, {}], expectValue: { a: 1 } },
        { name: 'unknown field', functionName: 'update', args: [{ a: 1 }, { c: 2 }], expectError: true },
      ],
      fuzz: { seed: 42, cases: 120, includeAdversarial: true },
    });
    expect(report.ok).toBe(true);
    expect(report.fuzz.divergences).toEqual([]);
  });
});

describe('with(record, updates) errors, hardening, and composition', () => {
  test('refuses unknown fields by formatted name in written order and ignores inherited keys', async () => {
    const src = [
      'use extension bounded;',
      'export function patch(item, updates) {',
      '  return with(item, updates);',
      '}',
      'export function idxUnknown() {',
      "  return with({ 'a': 1 }, { '2': 10, '1': 20 });",
      '}',
      'export function mixedUnknown() {',
      "  return with({ 'a': 1 }, { 'b': 10, '1': 20 });",
      '}',
    ].join('\n');
    const engines = await compileAll(src);
    const longKey = 'k'.repeat(80);
    const surrogateKey = 'a'.repeat(63) + '\uD83D\uDE00';

    for (const mod of engines.all) {
      expect(captureError(() => mod.patch!({ a: 1 }, { missing: 2 })).message).toBe('Unknown record field: missing');
      expect(captureError(() => mod.patch!({}, { a: 1 })).message).toBe('Unknown record field: a');
      expect(captureError(() => mod.patch!({ a: 1 }, { '': 1 })).message).toBe('Unknown record field: ""');
      expect(captureError(() => mod.patch!({ a: 1 }, { 'a\nb\x00\x7f': 1 })).message).toBe(
        'Unknown record field: a\\x0ab\\x00\\x7f',
      );
      expect(captureError(() => mod.patch!({ a: 1 }, { [longKey]: 1 })).message).toBe(
        `Unknown record field: ${'k'.repeat(64)}...(truncated)`,
      );
      expect(captureError(() => mod.patch!({ a: 1 }, { [surrogateKey]: 1 })).message).toBe(
        `Unknown record field: ${'a'.repeat(63)}...(truncated)`,
      );
      expect(captureError(() => mod.idxUnknown!()).message).toBe('Unknown record field: 2');
      expect(captureError(() => mod.mixedUnknown!()).message).toBe('Unknown record field: b');

      for (const inherited of ['toString', 'valueOf', 'hasOwnProperty']) {
        expect(captureError(() => mod.patch!({ a: 1 }, { [inherited]: 1 })).message).toBe(
          `Unknown record field: ${inherited}`,
        );
        expect(mod.patch!({ a: 1, [inherited]: 'old' }, { [inherited]: 'new' })).toEqual({
          a: 1, [inherited]: 'new',
        });
      }
    }

    const iErr = normalizeError(captureError(() => engines.interp.patch!({ a: 1 }, { missing: 2 })));
    const sErr = normalizeError(captureError(() => engines.standalone.patch!({ a: 1 }, { missing: 2 })));
    expect(iErr).toEqual({ kind: 'eval-error' });
    expect(outcomesEqual(iErr, sErr)).toBe(true);

    const withLoc = await compileAll(src, { diagnostics: 'source' });
    for (const mod of [withLoc.inProc, withLoc.standalone, withLoc.shared]) {
      expect(captureError(() => mod.patch!({ a: 1 }, { missing: 2 })).message).toBe(
        'Unknown record field: missing (at line 3, col 10)',
      );
      expect(captureError(() => mod.patch!(null, {})).message).toBe(
        'Expected two records (at line 3, col 10)',
      );
    }
  });

  test('refuses forbidden keys in literals, host inputs, and direct runtime/interpreter calls', async () => {
    const src = `
      use extension bounded;
      export function patch(item, updates) { return with(item, updates); }
      export function litProto(item) { return with(item, { '__proto__': 1 }); }
      export function litProtoIdent(item) { return with(item, { __proto__: 1 }); }
      export function litCtor(item) { return with(item, { constructor: 1 }); }
      export function litPrototype(item) { return with(item, { 'prototype': 1 }); }
      export function recProto() { return with({ '__proto__': 1 }, {}); }
    `;
    const engines = await compileAll(src);
    const forbidden = ['__proto__', 'constructor', 'prototype'] as const;

    for (const mod of engines.all) {
      expect(captureError(() => mod.litProto!({ a: 1 })).message).toBe('Missing own data value: forbidden key __proto__');
      expect(captureError(() => mod.litProtoIdent!({ a: 1 })).message).toBe('Missing own data value: forbidden key __proto__');
      expect(captureError(() => mod.litCtor!({ a: 1 })).message).toBe('Missing own data value: forbidden key constructor');
      expect(captureError(() => mod.litPrototype!({ a: 1 })).message).toBe('Missing own data value: forbidden key prototype');
      expect(captureError(() => mod.recProto!()).message).toBe('Missing own data value: forbidden key __proto__');

      for (const key of forbidden) {
        const hostile = Object.defineProperty({}, key, { value: { polluted: true }, enumerable: true });
        expect(captureError(() => mod.patch!({ a: 1 }, hostile)).message).toBe(
          `Missing own data value: forbidden key ${key}`,
        );
        expect(captureError(() => mod.patch!(hostile, {})).message).toBe(
          `Missing own data value: forbidden key ${key}`,
        );
      }
      const parsed = JSON.parse('{"__proto__":{"polluted":true}}');
      expect(captureError(() => mod.patch!({ a: 1 }, parsed)).message).toBe(
        'Missing own data value: forbidden key __proto__',
      );
    }

    // Direct calls bypassing data() and sanitizeHostInput().
    const rt = (await import(pathToFileURL(sharedRtPath).href)) as Record<string, unknown>;
    const withRecord = rt.withRecord as (st: unknown, r: unknown, u: unknown) => unknown;
    const createBudget = rt.createBudget as (n?: number) => unknown;
    const RuleErrorCtor = rt.RuleError as new (m: string) => Error;
    const mkBudget = (n = 10000) => new ExpressionBudget((m) => new ExpressionLimitError(m), n);
    const expr = parseModuleExpr('with(before, after)');

    for (const key of forbidden) {
      const hostile = Object.defineProperty({}, key, { value: 1, enumerable: true });
      const msg = `Missing own data value: forbidden key ${key}`;
      const r1 = withRecord(createBudget(), { a: 1 }, hostile) as Error;
      const r2 = withRecord(createBudget(), hostile, {}) as Error;
      expect(r1).toBeInstanceOf(RuleErrorCtor);
      expect(r1.message).toBe(msg);
      expect(r2).toBeInstanceOf(RuleErrorCtor);
      expect(r2.message).toBe(msg);
      expect(captureError(() => applyRecordUpdate({ a: 1 }, hostile, mkBudget())).message).toBe(msg);
      expect(captureError(() => applyRecordUpdate(hostile, {}, mkBudget())).message).toBe(msg);
      const ctx = createPolicyContext(1000, undefined, true);
      expect(captureError(() => evalIRExpr(expr, ctx, { before: { a: 1 }, after: hostile })).message).toBe(msg);
    }

    // Accessors are never invoked; non-enumerable properties are not matched or copied; embedded errors propagate.
    let getterCalls = 0;
    const getterObj = Object.defineProperty({}, 'a', {
      enumerable: true,
      get() { getterCalls++; return 1; },
    });
    expect((withRecord(createBudget(), { a: 1 }, getterObj) as Error).message).toBe('Missing own data value: a');
    expect((withRecord(createBudget(), getterObj, {}) as Error).message).toBe('Missing own data value: a');
    expect(captureError(() => applyRecordUpdate({ a: 1 }, getterObj, mkBudget())).message).toBe('Missing own data value: a');
    expect(captureError(() => applyRecordUpdate(getterObj, {}, mkBudget())).message).toBe('Missing own data value: a');
    expect(getterCalls).toBe(0);

    const hiddenRec = Object.defineProperty({ a: 1 }, 'hidden', { value: 2, enumerable: false });
    expect((withRecord(createBudget(), hiddenRec, { hidden: 3 }) as Error).message).toBe('Unknown record field: hidden');
    expect(captureError(() => applyRecordUpdate(hiddenRec, { hidden: 3 }, mkBudget())).message).toBe(
      'Unknown record field: hidden',
    );
    const hiddenUpd = Object.defineProperty({}, 'a', { value: 99, enumerable: false });
    expect((withRecord(createBudget(), { a: 1 }, hiddenUpd) as Record<string, unknown>).a).toBe(1);
    expect(applyRecordUpdate({ a: 1 }, hiddenUpd, mkBudget()).a).toBe(1);

    const innerRtErr = new RuleErrorCtor('inner');
    expect(withRecord(createBudget(), { a: 1 }, { a: innerRtErr })).toBe(innerRtErr);
    expect(withRecord(createBudget(), { a: innerRtErr }, {})).toBe(innerRtErr);
    expect(captureError(() => applyRecordUpdate({ a: 1 }, { a: new EvalError('inner') }, mkBudget())).message).toBe('inner');
    expect(captureError(() => applyRecordUpdate({ a: new EvalError('inner') }, {}, mkBudget())).message).toBe('inner');

    // Size and key-length bounds fail fatally with ResourceLimitError.
    const huge: Record<string, number> = Object.create(null);
    for (let i = 0; i < 4097; i++) huge['k' + i] = i;
    expect(captureError(() => withRecord(createBudget(100000), huge, {})).constructor.name).toBe('ResourceLimitError');
    expect(captureError(() => applyRecordUpdate(huge, {}, mkBudget(100000)))).toBeInstanceOf(ResourceLimitError);
    const hugeKey = { ['x'.repeat(4097)]: 1 };
    expect(captureError(() => withRecord(createBudget(100000), {}, hugeKey)).message).toBe('String bound exceeded');
    expect(captureError(() => applyRecordUpdate({}, hugeKey, mkBudget(100000))).message).toBe('String bound exceeded');

    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test('does not trigger a polluted Object.prototype setter on update or export', async () => {
    const src = "use extension bounded; export function patch(item) { return with(item, { 'pyricTrapKey': 2 }); }";
    const engines = await compileAll(src);
    let triggered = false;
    Object.defineProperty(Object.prototype, 'pyricTrapKey', {
      configurable: true,
      get() { return undefined; },
      set() { triggered = true; },
    });
    try {
      const input = Object.defineProperty({}, 'pyricTrapKey', { value: 1, enumerable: true, configurable: true });
      for (const mod of engines.all) {
        const out = mod.patch!(input) as Record<string, unknown>;
        expect(Object.hasOwn(out, 'pyricTrapKey')).toBe(true);
        expect(out.pyricTrapKey).toBe(2);
      }
      expect(triggered).toBe(false);
    } finally {
      delete (Object.prototype as Record<string, unknown>).pyricTrapKey;
    }
  });

  test('rejects non-record operands and preserves error absorption and budgets', async () => {
    const src = `
      use extension bounded;
      export function patch(a, b) { return with(a, b); }
      export function badTs() { return with(timestamp.date(2026, 1, 1), {}); }
      export function badDur() { return with({}, duration.value(1, 's')); }
      export function badSet() { return with([1].toSet(), {}); }
      export function badDiff() { return with({}, { 'a': 1 }.diff({})); }
      export function orUnknown(x, c) { return (with(x, { 'nope': 1 }).a == 1) || c; }
      export function andUnknown(x, c) { return (with(x, { 'nope': 1 }).a == 1) && c; }
      export function orBadType() { return (with(1, {}).a == 1) || true; }
      export function orForbidden() { return (with({ 'a': 1 }, { '__proto__': 2 }).a == 1) || true; }
      export function unusedLet(x) { let bad = with(x, { 'nope': 1 }); return true; }
      export function anyAbsorb(xs) { return bounded.any(xs, x => with(x, { 'a': true }).a, 3); }
      export function eagerLimit(x) { return (with(x.missing, { 'a': range(999) }).a == 1) || true; }
      export function eagerFail(x) { return (with(x.missing, { 'a': fail('stop') }).a == 1) || true; }
      export function firstErr(x) { return with(x.missing, 1 / 0); }
      export function budgetCheck(x) { return (with(x, { 'nope': 1 }).a == 1) || true; }
    `;
    const engines = await compileAll(src);
    const nonRecords: unknown[] = [null, true, 1, 1.5, 'text', [], new Uint8Array([1])];

    for (const mod of engines.all) {
      for (const bad of nonRecords) {
        expect(captureError(() => mod.patch!(bad, {})).message).toBe('Expected two records');
        expect(captureError(() => mod.patch!({}, bad)).message).toBe('Expected two records');
      }
      for (const fn of ['badTs', 'badDur', 'badSet', 'badDiff']) {
        expect(captureError(() => mod[fn]!()).message).toBe('Expected two records');
      }
      expect(mod.orUnknown!({ a: 1 }, true)).toBe(true);
      expect(captureError(() => mod.orUnknown!({ a: 1 }, false)).message).toBe('Unknown record field: nope');
      expect(mod.andUnknown!({ a: 1 }, false)).toBe(false);
      expect(captureError(() => mod.andUnknown!({ a: 1 }, true)).message).toBe('Unknown record field: nope');
      expect(mod.orBadType!()).toBe(true);
      expect(mod.orForbidden!()).toBe(true);
      expect(mod.unusedLet!({})).toBe(true);
      expect(mod.anyAbsorb!([{}, { a: false }])).toBe(true);
      expect(normalizeError(captureError(() => mod.eagerLimit!({})))).toEqual({ kind: 'resource-limit' });
      expect(captureError(() => mod.eagerFail!({})).message).toBe('stop');
      expect(captureError(() => mod.firstErr!({})).message).not.toContain('Divide by zero');
    }

    // Budget exhaustion is charged before unknown-field refusal and is never absorbed by `|| true`.
    const tight = await compileAll(src, { expressionLimit: 30 });
    const big: Record<string, number> = {};
    for (let i = 0; i < 40; i++) big['k' + i] = i;
    for (const mod of tight.all) {
      expect(normalizeError(captureError(() => mod.budgetCheck!(big)))).toEqual({ kind: 'resource-limit' });
    }
  });
});
