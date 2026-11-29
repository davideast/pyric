// Targeted correctness, security, and boundary tests for compile-time static
// record shapes (emit-shapes.ts), inline primitive sanitization, fEq null fast
// path, cached range() ints, and 4-arg exportVal compatibility.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ShapeRegistry } from '../../src/policy/emit-shapes.js';
import {
  compileBoundedModule,
  compilePolicy,
  emitSharedRuntime,
  interpretModule,
} from '../../src/policy/index.js';

const tempDir = mkdtempSync(join(tmpdir(), 'pyric-emit-shapes-'));
let seq = 0;
afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function loadMjs(source: string, name: string) {
  const file = join(tempDir, `${name}-${++seq}.mjs`);
  writeFileSync(file, source, 'utf8');
  return (await import(pathToFileURL(file).href)) as Record<string, (...args: unknown[]) => unknown>;
}

const KEYS_20 = [
  'default',
  'foo-bar',
  'toString',
  'val',
  'k4',
  'k5',
  'k6',
  'k7',
  'k8',
  'k9',
  'k10',
  'k11',
  'k12',
  'k13',
  'k14',
  'k15',
  'k16',
  'k17',
  'k18',
  'k19',
] as const;

function makeRecordObj(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < KEYS_20.length; i++) {
    const k = KEYS_20[i]!;
    out[k] = Object.hasOwn(overrides, k) ? overrides[k] : i;
  }
  return out;
}

function makeRecordLiteral(overrides: Record<string, string> = {}): string {
  const parts = KEYS_20.map(
    (k, i) => `${JSON.stringify(k)}: ${Object.hasOwn(overrides, k) ? overrides[k]! : String(i)}`,
  );
  return `{ ${parts.join(', ')} }`;
}

describe('Compile-time static record shapes and fast boundary codec', () => {
  test('emits _S0/_E0 with derived key table for >=20 keys and skips <20 keys', async () => {
    const smallFields = Array.from({ length: 19 }, (_, i) => `"f${i}": ${i}`).join(', ');
    const small = compileBoundedModule(`use extension bounded; export function s() { return { ${smallFields} }; }`);
    expect(small.moduleSource).not.toContain('function _S0(');

    const src = `
      use extension bounded;
      export function build(a, b, c, d) {
        return ${makeRecordLiteral({ default: 'a', 'foo-bar': 'b', toString: 'c', val: 'd' })};
      }
      export function roundTrip(r) { return r; }
      export function inspectRec(r) {
        return {
          'isMap': r is map,
          'hasKey': 'foo-bar' in r,
          'hasProto': 'valueOf' in r,
          'got': r.get('toString', 'none'),
          'first': r.values()[0],
          'eqSelf': r == r,
          'keyCount': r.keys().size()
        };
      }
      export function buildErr(x) {
        return ${makeRecordLiteral({ 'foo-bar': 'x.missing', toString: '1 / 0' })};
      }
    `;
    const compiled = compileBoundedModule(src);
    expect(compiled.moduleSource).toContain('function _S0(');
    expect(compiled.moduleSource).toContain('function _E0(');
    expect(compiled.moduleSource).toContain('_regSp([_S0])');
    const mod = await loadMjs(compiled.moduleSource, 'shape20');

    const built = mod.build!(1, 2.5, 'hi', -0.0) as Record<string, unknown>;
    expect(built).toEqual(makeRecordObj({ default: 1, 'foo-bar': 2.5, toString: 'hi', val: -0 }));
    expect(Object.is(built.val, -0)).toBe(true);
    expect(Object.keys(built)).toEqual([...KEYS_20]);

    // Map ops recognize private _EXP prototype records consistently.
    const interp = interpretModule(src);
    expect(mod.inspectRec!(built)).toEqual(interp.inspectRec!(built));
    expect(mod.inspectRec!(built)).toEqual({
      isMap: true,
      hasKey: true,
      hasProto: false,
      got: 'hi',
      first: 1,
      eqSelf: true,
      keyCount: 20,
    });

    // Exact first RuleError returned in field order.
    expect(() => mod.buildErr!({})).toThrow('Missing own data value');

    // Non-enumerable own property on shape-matched host object is omitted.
    const withHidden: Record<string, unknown> = { default: 1 };
    Object.defineProperty(withHidden, 'foo-bar', {
      value: 2,
      enumerable: false,
      configurable: true,
      writable: true,
    });
    for (let i = 2; i < KEYS_20.length; i++) withHidden[KEYS_20[i]!] = i;
    const rt = mod.roundTrip!(withHidden) as Record<string, unknown>;
    expect(Object.hasOwn(rt, 'foo-bar')).toBe(false);
    expect(Object.keys(rt).length).toBe(19);

    // Enumerable and non-enumerable getters fail closed without executing.
    let enumHit = false;
    const withGetter = makeRecordObj();
    Object.defineProperty(withGetter, 'val', {
      enumerable: true,
      get() {
        enumHit = true;
        return 4;
      },
    });
    expect(() => mod.roundTrip!(withGetter)).toThrow();
    expect(enumHit).toBe(false);

    let hiddenHit = false;
    const withHiddenGetter = makeRecordObj();
    Object.defineProperty(withHiddenGetter, 'foo-bar', {
      enumerable: false,
      get() {
        hiddenHit = true;
        return 2;
      },
    });
    expect(() => mod.roundTrip!(withHiddenGetter)).toThrow();
    expect(hiddenHit).toBe(false);

    // Symbol key fails closed.
    const withSym: Record<PropertyKey, unknown> = { ...makeRecordObj(), [Symbol('s')]: 1 };
    expect(() => mod.roundTrip!(withSym)).toThrow('without symbols');

    // Frozen shape-matched host object stays isolated across repeated calls.
    const frozen = Object.freeze(makeRecordObj({ val: 42 }));
    const f1 = mod.roundTrip!(frozen) as Record<string, unknown>;
    f1.val = 999;
    expect((mod.roundTrip!(frozen) as Record<string, unknown>).val).toBe(42);

    // Inline _num edge values stay exact across 32-bit, cache, and safe-int boundaries.
    const numObj = makeRecordObj({
      default: -0,
      'foo-bar': 0,
      toString: -16,
      val: 512,
      k4: 513,
      k5: -2147483648,
      k6: 2147483647,
      k7: 2147483648,
      k8: 9007199254740991,
      k9: 9007199254740992,
      k10: Number.NaN,
      k11: Number.POSITIVE_INFINITY,
      k12: Number.NEGATIVE_INFINITY,
      k13: 1.5,
      k14: null,
      k15: true,
      k16: false,
      k17: 'abc',
    });
    const rtNum = mod.roundTrip!(numObj) as Record<string, unknown>;
    expect(Object.is(rtNum.default, -0)).toBe(true);
    expect(Object.is(rtNum['foo-bar'], 0)).toBe(true);
    expect(rtNum.toString).toBe(-16);
    expect(rtNum.val).toBe(512);
    expect(rtNum.k4).toBe(513);
    expect(rtNum.k5).toBe(-2147483648);
    expect(rtNum.k6).toBe(2147483647);
    expect(rtNum.k7).toBe(2147483648);
    expect(rtNum.k8).toBe(9007199254740991);
    expect(rtNum.k9).toBe(9007199254740992);
    expect(Number.isNaN(rtNum.k10)).toBe(true);
    expect(rtNum.k11).toBe(Number.POSITIVE_INFINITY);
    expect(rtNum.k12).toBe(Number.NEGATIVE_INFINITY);
    expect(rtNum.k13).toBe(1.5);
    expect(rtNum.k14).toBeNull();
    expect(rtNum.k15).toBe(true);
    expect(rtNum.k16).toBe(false);
    expect(rtNum.k17).toBe('abc');

    // Undefined leaf inside shape-matched object fails closed.
    const withUndef = makeRecordObj({ val: undefined });
    expect(() => mod.roundTrip!(withUndef)).toThrow('Expected plain data');
  });

  test('supports shared-runtime shapes, 4-arg exportVal, cached range(), and fEq null fast path', async () => {
    const rt = emitSharedRuntime();
    const rtPath = join(tempDir, 'policy-runtime.mjs');
    writeFileSync(rtPath, rt.moduleSource, 'utf8');
    const rtMod = (await import(pathToFileURL(rtPath).href)) as Record<string, (...args: unknown[]) => unknown>;

    const src = `
      use extension bounded;
      export function build(x) { return ${makeRecordLiteral({ val: 'x' })}; }
      export function rt(r) { return r; }
      export function rng(n) { return range(n); }
      export function nullEq(a, b) {
        return { 'eqN': a == null, 'neN': a != null, 'nEq': null == b, 'nNe': null != b };
      }
      export function errEqNull() { return (1 / 0) == null; }
      export function nullEqErr() { return null == (1 / 0); }
    `;
    const compiled = compileBoundedModule(src, { runtimeImport: './policy-runtime.mjs' });
    const mod = await loadMjs(compiled.moduleSource, 'shared-shape');
    const rec = mod.build!(7.25) as Record<string, unknown>;
    expect(rec.val).toBe(7.25);
    expect(mod.rt!(rec)).toEqual(rec);
    expect(mod.rng!(5)).toEqual([0, 1, 2, 3, 4]);
    expect(mod.nullEq!(1, null)).toEqual({ eqN: false, neN: true, nEq: true, nNe: false });
    expect(mod.nullEq!(1.5, rec)).toEqual({ eqN: false, neN: true, nEq: false, nNe: true });
    expect(mod.nullEq!(null, 'x')).toEqual({ eqN: true, neN: false, nEq: false, nNe: true });
    expect(() => mod.errEqNull!()).toThrow('Divide by zero');
    expect(() => mod.nullEqErr!()).toThrow('Divide by zero');

    // Dynamic tick accounting preserved on null equality fast path.
    const tr = compilePolicy(`transition t { require r { return after.x == null; } }`);
    const trMod = await loadMjs(tr.standaloneModule().moduleSource, 'tr-null');
    const verdict = trMod.judge!({ before: {}, after: { x: 1 }, input: {} }) as {
      ok: boolean;
      trace: { expressionUnitsUsed: number };
    };
    expect(verdict.ok).toBe(false);
    // AST cost: entry(1) + ==(1) + member(1) + after(1) + null(1) = 5, plus 1 dynamic eq tick = 6.
    expect(verdict.trace.expressionUnitsUsed).toBe(6);

    // Optional 4-arg exportVal(st, v, depth, out) remains compatible with declarations.
    const st = rtMod.createBudget!(100);
    const outCounter = { n: 0 };
    expect(rtMod.exportVal!(st, [1n, 2n], 0, outCounter)).toEqual([1, 2]);
    expect(outCounter.n).toBe(3);
  });

  test('emits fast-mode new _M() for <20-key static records with nested temps and pollution safety', async () => {
    const src = `
      use extension bounded;
      export function emptyRec() { return {}; }
      export function nested(a, flag) {
        return {
          'outer': { 'inner': flag && a > 0 ? a + 1 : 0, 'a-b': 'dash', '01': 'lead' },
          'toString': 'own',
          'sum': bounded.fold(range(3), 0, (acc, x) => acc + (flag ? x : 1), 4),
          'tail': a
        };
      }
      export function errOrder() {
        return { 'first': 1 / 0, 'second': (1).missing };
      }
      export function missingToString() {
        return ({ 'x': 1 }).toString;
      }
    `;
    const selfCompiled = compileBoundedModule(src);
    expect(selfCompiled.moduleSource).toContain('new _M()');
    const mod = await loadMjs(selfCompiled.moduleSource, 'small-fast-self');
    expect(mod.emptyRec!()).toEqual({});
    const out = mod.nested!(5, true) as Record<string, unknown>;
    expect(out).toEqual({
      outer: { inner: 6, 'a-b': 'dash', '01': 'lead' },
      toString: 'own',
      sum: 3,
      tail: 5,
    });
    expect(Object.keys(out)).toEqual(['outer', 'toString', 'sum', 'tail']);
    expect(Object.keys(out.outer as Record<string, unknown>)).toEqual(['inner', 'a-b', '01']);
    expect(() => mod.errOrder!()).toThrow('Divide by zero');
    expect(() => mod.missingToString!()).toThrow('Missing own data value');

    const rt = emitSharedRuntime();
    writeFileSync(join(tempDir, 'policy-runtime.mjs'), rt.moduleSource, 'utf8');
    const shCompiled = compileBoundedModule(src, { runtimeImport: './policy-runtime.mjs' });
    expect(shCompiled.moduleSource).toContain('fM as T');
    const shMod = await loadMjs(shCompiled.moduleSource, 'small-fast-shared');
    expect(shMod.nested!(2, false)).toEqual({
      outer: { inner: 0, 'a-b': 'dash', '01': 'lead' },
      toString: 'own',
      sum: 3,
      tail: 2,
    });
  });

  test('ShapeRegistry.lookup is read-only and Object.prototype.value cannot spoof accessors', async () => {
    const reg = new ShapeRegistry();
    const keys20 = Array.from({ length: 20 }, (_, i) => `k${i}`);
    expect(reg.lookup(keys20)).toBeUndefined();
    expect(reg.size).toBe(0);
    const id = reg.register(keys20);
    expect(id).toBe(0);
    expect(reg.lookup(keys20)).toBe(0);
    expect(reg.lookup([...keys20.slice(0, 19), 'other'])).toBeUndefined();
    expect(reg.size).toBe(1);

    const src = `
      use extension bounded;
      export function rt(x) { return x; }
      export function shape(x) { return ${makeRecordLiteral({ val: 'x' })}; }
    `;
    const mod = await loadMjs(compileBoundedModule(src).moduleSource, 'proto-desc-val');
    let fired = false;
    const accObj = Object.defineProperty({}, 'a', {
      get() { fired = true; return 1; },
      enumerable: true,
    });
    const accShape = makeRecordObj({});
    Object.defineProperty(accShape, 'val', {
      get() { fired = true; return 2; },
      enumerable: true,
      configurable: true,
    });
    const accArr: unknown[] = [1];
    Object.defineProperty(accArr, '0', {
      get() { fired = true; return 3; },
      enumerable: true,
      configurable: true,
    });
    const accBytes = new Uint8Array([1, 2]);
    Object.defineProperty(accBytes, 'extra', {
      get() { fired = true; return 4; },
      configurable: true,
    });
    Object.defineProperty(Object.prototype, 'value', {
      value: 12345,
      configurable: true,
      writable: true,
    });
    try {
      expect(() => mod.rt!(accObj)).toThrow('Missing own data value');
      expect(() => mod.rt!(accShape)).toThrow('Missing own data value');
      expect(() => mod.rt!(accArr)).toThrow('Missing own data value');
      expect(() => mod.rt!(accBytes)).toThrow('Missing own data value');
      expect(fired).toBe(false);
    } finally {
      delete (Object.prototype as Record<string, unknown>).value;
    }

    // Also guard against Object.prototype.writable getter/boolean + simultaneous .value,
    // polluted Array.prototype[Symbol.iterator], re-entrant Proxy calls, and frozen fM.
    let writableGetterFired = false;
    Object.defineProperty(Object.prototype, 'writable', {
      get() { writableGetterFired = true; return true; },
      configurable: true,
    });
    Object.defineProperty(Object.prototype, 'value', {
      value: 12345,
      configurable: true,
      writable: true,
    });
    try {
      expect(() => mod.rt!(accObj)).toThrow('Missing own data value');
      expect(() => mod.rt!(accShape)).toThrow('Missing own data value');
      expect(writableGetterFired).toBe(false);
      expect(fired).toBe(false);
    } finally {
      delete (Object.prototype as Record<string, unknown>).writable;
      delete (Object.prototype as Record<string, unknown>).value;
    }

    // Re-entrant Proxy invoking mod.rt mid-shape must not corrupt outer pooled args.
    const inner = makeRecordObj({ val: 999 });
    const outerTarget = makeRecordObj({ val: 111 });
    let reentered = false;
    const outerProxy = new Proxy(outerTarget, {
      getOwnPropertyDescriptor(t, prop) {
        if (prop === 'val' && !reentered) {
          reentered = true;
          expect((mod.rt!(inner) as Record<string, unknown>).val).toBe(999);
        }
        return Reflect.getOwnPropertyDescriptor(t, prop);
      },
    });
    expect((mod.rt!(outerProxy) as Record<string, unknown>).val).toBe(111);
    expect(reentered).toBe(true);

    // Exported fM constructor is frozen so prototype cannot be reassigned.
    const rt = emitSharedRuntime();
    const rtPath = join(tempDir, 'frozen-fm-runtime.mjs');
    writeFileSync(rtPath, rt.moduleSource, 'utf8');
    const rtMod = (await import(pathToFileURL(rtPath).href)) as { fM: unknown };
    expect(Object.isFrozen(rtMod.fM)).toBe(true);
  });
});
