// Targeted correctness, security, and codegen tests for PR C2 fast-path
// emission, unboxed IEEE-754 floats, direct &&/||/?:, static-shape records,
// and transitively-frozen boundary sanitization caching.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileBoundedModule, compilePolicy, interpretModule } from '../../src/policy/index.js';

const tempDir = mkdtempSync(join(tmpdir(), 'pyric-emit-fast-'));
let seq = 0;
afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function loadMod(source: string) {
  const full = source.startsWith('use extension') ? source : 'use extension bounded;\n' + source;
  const compiled = compileBoundedModule(full);
  const file = join(tempDir, `fast-${++seq}.mjs`);
  writeFileSync(file, compiled.moduleSource, 'utf8');
  const mod = (await import(pathToFileURL(file).href)) as Record<string, (...args: unknown[]) => unknown>;
  return { mod, source: compiled.moduleSource, interp: interpretModule(full) };
}

describe('Unboxed float and fast-path standalone codegen', () => {
  test('emits unboxed literals, direct math/boolean ops, and zero thunk closures for &&/||/?:', async () => {
    const { mod, source } = await loadMod(`
      export function calc(x, flag) {
        let a = 1.5 + 2.5;
        let b = a * 2.0 - math.floor(1.5);
        let ok = (a < b) && (b > 0.0) || !(a == b);
        return ok ? (flag && x > 0.0 ? b : -a) : 0.0;
      }
      export function rec(a) {
        return { 'x': 1.0, 'y': a };
      }
    `);
    expect(source).not.toContain('class FloatVal');
    expect(source).not.toContain('$.flt(');
    expect(source).not.toContain('$.logical(');
    expect(source).not.toContain('$.choose(');
    expect(source).toContain('Math.floor(');
    expect(source).toContain('new _M()');
    expect(mod.calc!(1.0, true)).toBe(7);
    expect(mod.calc!(-1.0, true)).toBe(-4);
    expect(mod.rec!(3)).toEqual({ x: 1, y: 3 });
  });

  test('preserves all three numeric equality tiers, -0.0, NaN, and 2^53 precision', async () => {
    const { mod, interp } = await loadMod(`
      export function tiers(a, b) {
        return {
          'eq': a == b,
          'ne': a != b,
          'nested': [a] == [b],
          'inList': a in [b],
          'inSet': a in [b].toSet(),
          'negZero': Object_placeholder(a)
        };
      }
      function Object_placeholder(x) { return x is float; }
      export function negZeroLit() { return -0.0; }
      export function divZeroFloat() { return 1.0 / 0.0; }
      export function divZeroInt() { return (1 / 0 == 0) || true; }
      export function intMinDiv() { return (-9223372036854775808) / (-1); }
      export function roundHalfPosInf(x) { return math.round(x); }
      export function staticBigEq() {
        return {
          'eqLost': 9007199254740993 == 9007199254740992.0,
          'neLost': 9007199254740993 != 9007199254740992.0,
          'eqExact': 9007199254740992 == 9007199254740992.0,
        };
      }
    `);
    const pairs: Array<[unknown, unknown]> = [
      [9007199254740993n, 9007199254740992],
      [9007199254740992n, 9007199254740992],
      [1, 1.0],
      [-0, 0],
      [-0, 0.0],
      [Number.NaN, Number.NaN],
      [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
      [0, '0'],
      [null, null],
      [true, 1],
    ];
    for (const [a, b] of pairs) {
      expect(mod.tiers!(a, b)).toEqual(interp.tiers!(a, b));
    }
    expect(mod.tiers!(9007199254740993n, 9007199254740992)).toEqual({
      eq: false,
      ne: true,
      nested: false,
      inList: false,
      inSet: false,
      negZero: false,
    });
    expect(mod.tiers!(9007199254740992n, 9007199254740992)).toEqual({
      eq: true,
      ne: false,
      nested: false,
      inList: true,
      inSet: true,
      negZero: false,
    });
    expect(mod.tiers!(-0, 0)).toEqual({
      eq: true,
      ne: false,
      nested: false,
      inList: true,
      inSet: true,
      negZero: true,
    });
    expect(mod.staticBigEq!()).toEqual(interp.staticBigEq!());
    expect(mod.staticBigEq!()).toEqual({ eqLost: false, neLost: true, eqExact: true });
    expect(Object.is(mod.negZeroLit!(), -0)).toBe(true);
    expect(mod.divZeroFloat!()).toBe(Number.POSITIVE_INFINITY);
    expect(mod.divZeroInt!()).toBe(true);
    expect(mod.intMinDiv!()).toBe(-9223372036854775808n);
    expect(mod.roundHalfPosInf!(2.5)).toBe(3);
    expect(mod.roundHalfPosInf!(-2.5)).toBe(-2);
  });

  test('preserves LHS RuleError absorption, RHS bool checking, chained &&/||, and fatal errors', async () => {
    const { mod, interp } = await loadMod(`
      export function orAbsorb(x, r) { return x.missing || r; }
      export function andAbsorb(x, r) { return x.missing && r; }
      export function nonBoolRhsOr(r) { return false || r; }
      export function nonBoolRhsAnd(r) { return true && r; }
      export function nonBoolBothOr(a, b) { return a || b; }
      export function chainAnd(a, b, c, d) { return a && b && c && d; }
      export function chainOr(a, b, c, d) { return a || b || c || d; }
      export function fatalLhs(xs) { return bounded.any(xs, v => v, 1) || true; }
      export function fatalRhs(x, xs) { return x.missing || bounded.any(xs, v => v, 1); }
      export function fatalSkipped(xs) { return true || bounded.any(xs, v => v, 1); }
      export function nestedTernary(a, b, c) {
        return (a.ok ? b.ok : c.ok) ? (b.v > 0 ? 1 : 2) : 3;
      }
      export function unusedLet(x) {
        let bad = x.missing + 1;
        return 42;
      }
    `);
    expect(mod.orAbsorb!({}, true)).toBe(true);
    expect(mod.andAbsorb!({}, false)).toBe(false);
    expect(() => mod.orAbsorb!({}, false)).toThrow(/own data/);
    expect(() => mod.andAbsorb!({}, true)).toThrow(/own data/);
    expect(() => mod.nonBoolRhsOr!(1)).toThrow(/boolean/);
    expect(() => mod.nonBoolRhsAnd!(1)).toThrow(/boolean/);
    expect(() => mod.nonBoolBothOr!(1, 2)).toThrow(/boolean/);
    expect(mod.nonBoolBothOr!(1, true)).toBe(true);
    expect(mod.chainAnd!(true, true, false, 99)).toBe(false);
    expect(mod.chainOr!(false, 99, true, 123)).toBe(true);
    expect(() => mod.chainAnd!(1, true, true, true)).toThrow(/boolean/);
    expect(() => mod.fatalLhs!([false, false])).toThrow(/bound/);
    expect(() => mod.fatalRhs!({}, [false, false])).toThrow(/bound/);
    expect(mod.fatalSkipped!([false, false])).toBe(true);
    expect(mod.nestedTernary!({ ok: true }, { ok: true, v: 5 }, { ok: false })).toBe(
      interp.nestedTernary!({ ok: true }, { ok: true, v: 5 }, { ok: false }),
    );
    expect(() => mod.nestedTernary!({ ok: 1 }, { ok: true, v: 5 }, { ok: false })).toThrow(/boolean/);
    expect(mod.unusedLet!({})).toBe(42);
  });

  test('guards forbidden keys, Object.prototype keys, duplicates, and array-index value order', async () => {
    const { mod, interp } = await loadMod(`
      export function makeProto() { return { '__proto__': 1 }; }
      export function makeCtor() { return { 'constructor': 1 }; }
      export function readCtor(o) { return o.constructor; }
      export function readToString(o) { return o.toString; }
      export function readValueOf(o) { return o.valueOf; }
      export function readHasOwn(o) { return o.hasOwnProperty; }
      export function idxOrder() { return { 'b': 1, '0': 2, '01': 3, 'a': 4 }.values(); }
      export function inMap(o, k) { return k in o; }
      export function recErrOrder(x) { return { 'a': x.missing, 'b': 1 / 0 }; }
    `);
    expect(() => mod.makeProto!()).toThrow(/forbidden key/);
    expect(() => mod.makeCtor!()).toThrow(/forbidden key/);
    expect(() => mod.readCtor!({})).toThrow(/forbidden key/);
    expect(() => mod.readToString!({})).toThrow(/Missing own data value/);
    expect(() => mod.readValueOf!({})).toThrow(/Missing own data value/);
    expect(() => mod.readHasOwn!({})).toThrow(/Missing own data value/);
    expect(mod.readToString!({ toString: 'ok' })).toBe('ok');
    expect(mod.idxOrder!()).toEqual(interp.idxOrder!());
    expect(mod.idxOrder!()).toEqual([1, 2, 3, 4]);
    expect(() => compileBoundedModule("use extension bounded; export function d() { return { 'a': 1, 'a': 2 }; }")).toThrow(
      /Duplicate record key/,
    );
    expect(mod.inMap!({}, 'toString')).toBe(false);
    expect(mod.inMap!({}, '__proto__')).toBe(false);
    expect(mod.inMap!({}, 'constructor')).toBe(false);
    expect(() => mod.recErrOrder!({})).toThrow(/Missing own data value/);
  });

  test('caches only transitively frozen plain graphs and enforces exact bounds and isolation', async () => {
    const { mod } = await loadMod(`
      export function echo(x) { return x; }
      export function readNested(x) { return x.child.v; }
      export function readArr(xs) { return xs[0]; }
    `);

    // Repeated deeply frozen snapshot stays accurate and output mutation cannot poison cache.
    const deepFrozen = Object.freeze({ a: 1, b: -0, list: Object.freeze([10, 20.5]) });
    const out1 = mod.echo!(deepFrozen) as { a: number; b: number; list: number[] };
    expect(out1).toEqual({ a: 1, b: -0, list: [10, 20.5] });
    expect(Object.is(out1.b, -0)).toBe(true);
    out1.a = 999;
    out1.list[0] = -1;
    const out2 = mod.echo!(deepFrozen) as { a: number; b: number; list: number[] };
    expect(out2).toEqual({ a: 1, b: -0, list: [10, 20.5] });
    expect(Object.is(out2.b, -0)).toBe(true);

    // Shallow-frozen parent with mutable child must NOT be cached.
    const child = { v: 1 };
    const shallow = Object.freeze({ child });
    expect(mod.readNested!(shallow)).toBe(1);
    child.v = 2;
    expect(mod.readNested!(shallow)).toBe(2);
    let fired = false;
    Object.defineProperty(child, 'v', {
      enumerable: true,
      get() {
        fired = true;
        return 3;
      },
    });
    expect(() => mod.readNested!(shallow)).toThrow(/Missing own data value/);
    expect(fired).toBe(false);

    // Non-enumerable getter on frozen object must fail without invoking getter.
    let hiddenFired = false;
    const frozenGetter = {};
    Object.defineProperty(frozenGetter, 'hidden', {
      enumerable: false,
      configurable: false,
      get() {
        hiddenFired = true;
        return 7;
      },
    });
    Object.freeze(frozenGetter);
    expect(() => mod.echo!(frozenGetter)).toThrow(/Missing own data value/);
    expect(hiddenFired).toBe(false);

    // Frozen sparse array hole rejected.
    // eslint-disable-next-line no-sparse-arrays
    const sparse = Object.freeze([1, , 3]);
    expect(() => mod.echo!(sparse)).toThrow(/Missing own data value/);

    // Array with float expando key "1.5" alongside hole must still reject hole.
    const arrWithFloatKey: unknown[] = new Array(2);
    arrWithFloatKey[0] = 10;
    Object.defineProperty(arrWithFloatKey, '1.5', {
      value: 20,
      enumerable: true,
      writable: false,
      configurable: false,
    });
    expect(() => mod.echo!(arrWithFloatKey)).toThrow(/Missing own data value/);

    // Frozen cyclic object rejected and never cached.
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    Object.freeze(cyc);
    expect(() => mod.echo!(cyc)).toThrow(/depth or node bound/);

    // Frozen DAG exceeding 16,384 nodes must still hit exact ResourceLimitError.
    const lv0 = Object.freeze([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]); // 11 nodes
    const lv1 = Object.freeze(Array.from({ length: 10 }, () => lv0)); // 111 nodes
    const lv2 = Object.freeze(Array.from({ length: 10 }, () => lv1)); // 1111 nodes
    const lv3 = Object.freeze(Array.from({ length: 10 }, () => lv2)); // 11111 nodes
    const lv4 = Object.freeze([lv3, lv3]); // 22223 nodes > 16384
    expect(() => mod.readArr!(lv4)).toThrow(/depth or node bound/);

    // Frozen chain exceeding depth 32 must still hit exact ResourceLimitError.
    let chain: Record<string, unknown> = Object.freeze({ leaf: 1 });
    for (let i = 0; i < 32; i++) chain = Object.freeze({ next: chain });
    expect(() => mod.echo!(chain)).toThrow(/depth or node bound/);

    // Frozen object holding Uint8Array is never stale across buffer mutation.
    const bytes = new Uint8Array([1, 2, 3]);
    const holder = Object.freeze({ b: bytes });
    expect(Array.from((mod.echo!(holder) as { b: Uint8Array }).b)).toEqual([1, 2, 3]);
    bytes[0] = 9;
    expect(Array.from((mod.echo!(holder) as { b: Uint8Array }).b)).toEqual([9, 2, 3]);

    // Adversarial Proxy that freezes itself mid-traversal with an added getter cannot poison cache.
    let proxyTrapGetterFired = false;
    const target: Record<string, unknown> = {};
    Object.defineProperty(target, 'a', {
      value: 1,
      enumerable: true,
      writable: false,
      configurable: false,
    });
    let added = false;
    const tricky = new Proxy(target, {
      isExtensible(t) {
        if (!added) {
          added = true;
          Object.defineProperty(t, 'evil', {
            enumerable: false,
            configurable: false,
            get() {
              proxyTrapGetterFired = true;
              return 99;
            },
          });
          Object.freeze(t);
        }
        return Reflect.isExtensible(t);
      },
    });
    expect(mod.echo!(tricky)).toEqual({ a: 1 });
    expect(() => mod.echo!(tricky)).toThrow(/Missing own data value/);
    expect(proxyTrapGetterFired).toBe(false);
  });

  test('transition safeTrace preserves float formatting for -0, NaN, and Infinity', async () => {
    const compiled = compilePolicy(`
      transition t {
        require check {
          let nz = -0.0;
          let inf = 1.0 / 0.0;
          return after.x == 1 && nz == 0.0 && inf > 0.0;
        }
      }
    `);
    const file = join(tempDir, `tr-${++seq}.mjs`);
    writeFileSync(file, compiled.standaloneModule().moduleSource, 'utf8');
    const mod = (await import(pathToFileURL(file).href)) as {
      judge: (x: unknown) => { ok: boolean; trace?: { bindings: Array<{ name: string; value: unknown }> } };
    };
    const res = mod.judge({ before: {}, after: { x: 2 }, input: {} });
    expect(res.ok).toBe(false);
    expect(res.trace?.bindings.map((b) => [b.name, b.value])).toEqual([
      ['nz', { $float: '-0' }],
      ['inf', { $float: 'Infinity' }],
    ]);
  });

  test('preserves exact dynamic tick() accounting on statically typed == and !=', async () => {
    const src = `
      use extension bounded;
      export function main() {
        return (1 == 1) && (2 == 2) && (3 == 3) && (1.0 != 2.0) && ('a' == 'a') && (null == null);
      }
    `;
    // Baseline AST cost is 1 (entry) + 5 (&&) + 6 * 3 (eq/ne + operands) = 24,
    // plus 6 dynamic valsEq ticks + 1 exportVal tick = 31 total budget required.
    for (const budget of [25, 28, 30]) {
      const compiled = compileBoundedModule(src, { expressionLimit: budget });
      const file = join(tempDir, `tk-${budget}-${++seq}.mjs`);
      writeFileSync(file, compiled.moduleSource, 'utf8');
      const mod = (await import(pathToFileURL(file).href)) as { main: () => unknown };
      expect(() => mod.main()).toThrow(/budget/i);
    }
    const okCompiled = compileBoundedModule(src, { expressionLimit: 31 });
    const okFile = join(tempDir, `tk-ok-${++seq}.mjs`);
    writeFileSync(okFile, okCompiled.moduleSource, 'utf8');
    const okMod = (await import(pathToFileURL(okFile).href)) as { main: () => unknown };
    expect(okMod.main()).toBe(true);

    // Skipped branch does not bill dynamic == tick; transition trace reports exact units used.
    const tr = compilePolicy(`
      transition t {
        require skipped {
          return false && (1 == 1);
        }
      }
    `);
    const trFile = join(tempDir, `tk-tr-${++seq}.mjs`);
    writeFileSync(trFile, tr.standaloneModule().moduleSource, 'utf8');
    const trMod = (await import(pathToFileURL(trFile).href)) as {
      judge: (x: unknown) => { ok: boolean; trace?: { expressionUnitsUsed: number } };
    };
    const rSkip = trMod.judge({ before: {}, after: {}, input: {} });
    expect(rSkip.ok).toBe(false);
    // AST cost: entry(1) + &&(1) + false(1) + ==(1) + 1(1) + 1(1) = 6, 0 dynamic eq ticks.
    expect(rSkip.trace?.expressionUnitsUsed).toBe(6);

    const trHit = compilePolicy(`
      transition t {
        require hit {
          return (1 == 2);
        }
      }
    `);
    const trHitFile = join(tempDir, `tk-hit-${++seq}.mjs`);
    writeFileSync(trHitFile, trHit.standaloneModule().moduleSource, 'utf8');
    const trHitMod = (await import(pathToFileURL(trHitFile).href)) as {
      judge: (x: unknown) => { ok: boolean; trace?: { expressionUnitsUsed: number } };
    };
    const rHit = trHitMod.judge({ before: {}, after: {}, input: {} });
    expect(rHit.ok).toBe(false);
    // AST cost: entry(1) + ==(1) + 1(1) + 2(1) = 4, plus 1 dynamic eq tick = 5.
    expect(rHit.trace?.expressionUnitsUsed).toBe(5);
  });

  test('hardens exportVal against Object.prototype setters, Uint8Array getters/species, revoked Proxies, and bracket error order', async () => {
    const { mod } = await loadMod(`
      export function echo(x) { return x; }
      export function makeRole() { return { 'role': 'user', 'toString': 'hello' }; }
      export function idxOrder(a, b) { return a[b]; }
    `);

    // Polluted Object.prototype setter must not intercept exported own properties.
    let setterHit: unknown = null;
    Object.defineProperty(Object.prototype, '__pyricRoleTest__', {
      configurable: true,
      set(v: unknown) {
        setterHit = v;
      },
    });
    try {
      const pollMod = await loadMod(`export function f() { return { '__pyricRoleTest__': 'ok', 'toString': 'hi' }; }`);
      const out = pollMod.mod.f!() as Record<string, unknown>;
      expect(setterHit).toBeNull();
      expect(Object.hasOwn(out, '__pyricRoleTest__')).toBe(true);
      expect(out.__pyricRoleTest__).toBe('ok');
      expect(Object.hasOwn(out, 'toString')).toBe(true);
      expect(out.toString).toBe('hi');
    } finally {
      delete (Object.prototype as Record<string, unknown>).__pyricRoleTest__;
    }

    // Uint8Array own length getter must not fire prior to descriptor rejection.
    let lenGetterFired = false;
    const badBytes = new Uint8Array([1, 2, 3]);
    Object.defineProperty(badBytes, 'length', {
      get() {
        lenGetterFired = true;
        return 3;
      },
    });
    expect(() => mod.echo!(badBytes)).toThrow();
    expect(lenGetterFired).toBe(false);

    // Uint8Array constructor[Symbol.species] must not fire during copy.
    let speciesFired = false;
    const speciesBytes = new Uint8Array([4, 5]);
    Object.defineProperty(speciesBytes, 'constructor', {
      value: {
        get [Symbol.species]() {
          speciesFired = true;
          return Uint8Array;
        },
      },
    });
    expect(Array.from(mod.echo!(speciesBytes) as Uint8Array)).toEqual([4, 5]);
    expect(speciesFired).toBe(false);

    // Revocable Proxy wrapping a frozen object must fail closed after revoke().
    const rev = Proxy.revocable(Object.freeze({ a: 1 }), {});
    expect(mod.echo!(rev.proxy)).toEqual({ a: 1 });
    rev.revoke();
    expect(() => mod.echo!(rev.proxy)).toThrow();

    // Bracket access evaluates index error before object error (matches interpreter).
    const orderMod = await loadMod(`export function f() { return (1 / 0)[(1 == 'x' ? 0 : ({}).missing)]; }`);
    expect(() => orderMod.mod.f!()).toThrow('Missing own data value');
  });

  test('blocks Proxy array length spoofing, _frozenData cache poisoning, and 4096 list-bound bypass', async () => {
    const { mod } = await loadMod(`export function echo(x) { return x; }`);

    // 1. Proxy returning short length via `get` trap must never fire `get` or poison cache.
    let getTrapHit = false;
    const raw = [10, 20, 30];
    const getSpoof = new Proxy(raw, {
      get(target, prop, receiver) {
        if (prop === 'length') {
          getTrapHit = true;
          return 1;
        }
        return Reflect.get(target, prop, receiver);
      },
      ownKeys(target) {
        Object.freeze(target);
        return Reflect.ownKeys(target);
      },
    });
    expect(mod.echo!(getSpoof)).toEqual([10, 20, 30]);
    expect(getTrapHit).toBe(false);

    // 2. Proxy lying on initial getOwnPropertyDescriptor('length') then freezing in ownKeys must fail closed.
    const tgt = [10, 20, 30];
    let firstLenRead = true;
    const descSpoof = new Proxy(tgt, {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'length' && firstLenRead) {
          firstLenRead = false;
          return { value: 1, writable: true, enumerable: false, configurable: false };
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
      ownKeys(target) {
        Object.freeze(target);
        return Reflect.ownKeys(target);
      },
    });
    expect(() => mod.echo!(descSpoof)).toThrow('Missing own data value');
    // Second call (now frozen at length 3) must NOT see a poisoned truncated [10] cache entry.
    expect(mod.echo!(descSpoof)).toEqual([10, 20, 30]);

    // 3. Proxy lying about length=1 for a 5000-element target must hit fatal List bound exceeded.
    const big = new Array(5000).fill(0);
    let bigFirst = true;
    const bigSpoof = new Proxy(big, {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'length' && bigFirst) {
          bigFirst = false;
          return { value: 1, writable: true, enumerable: false, configurable: false };
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
      ownKeys(target) {
        Object.freeze(target);
        return Reflect.ownKeys(target);
      },
    });
    expect(() => mod.echo!(bigSpoof)).toThrow('List bound exceeded');

    // 4. Non-writable inherited property on Object.prototype must not throw during exportVal.
    Object.defineProperty(Object.prototype, '__pyricReadonlyTest__', {
      value: 'inherited',
      writable: false,
      configurable: true,
    });
    try {
      const roMod = await loadMod(`export function f() { return { '__pyricReadonlyTest__': 'own' }; }`);
      const out = roMod.mod.f!() as Record<string, unknown>;
      expect(Object.hasOwn(out, '__pyricReadonlyTest__')).toBe(true);
      expect(out.__pyricReadonlyTest__).toBe('own');
    } finally {
      delete (Object.prototype as Record<string, unknown>).__pyricReadonlyTest__;
    }
  });
});
