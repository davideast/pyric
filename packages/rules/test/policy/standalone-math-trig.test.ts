import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileBoundedModule, compileFunction, compilePolicy, emitSharedRuntime, interpretModule } from '../../src/policy/index.js';
import { boundedMathRuntime, portableCos, portableLog1p, portableSin } from '../../src/policy/portable-math.js';
import { applyMath, MathFailure } from '../../src/simulator/math-builtins.js';

const tempDir = mkdtempSync(join(tmpdir(), 'pyric-policy-trig-'));
let seq = 0;
afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function loadStandalone(moduleSource: string) {
  const file = join(tempDir, `trig-${seq++}.mjs`);
  writeFileSync(file, moduleSource, 'utf8');
  return import(pathToFileURL(file).href);
}

async function loadBoth(source: string) {
  const full = source.startsWith('use extension') ? source : 'use extension bounded;\n' + source;
  const compiled = compileBoundedModule(full);
  const mod = await loadStandalone(compiled.moduleSource);
  const interp = interpretModule(full);
  return { mod, interp, moduleSource: compiled.moduleSource };
}

const f64View = new DataView(new ArrayBuffer(8));
function toHex(value: number): string {
  if (Number.isNaN(value)) return '7ff8000000000000';
  f64View.setFloat64(0, value, false);
  return f64View.getBigUint64(0, false).toString(16).padStart(16, '0');
}
function fromHex(hex: string): number {
  f64View.setBigUint64(0, BigInt(`0x${hex}`), false);
  return f64View.getFloat64(0, false);
}
function orderedBits(value: number): bigint {
  f64View.setFloat64(0, value, false);
  const u = f64View.getBigUint64(0, false);
  return (u >> 63n) === 0n ? u : -(u & 0x7fffffffffffffffn);
}
function ulpDistance(a: number, b: number): bigint {
  if (Object.is(a, b)) return 0n;
  if (!Number.isFinite(a) || !Number.isFinite(b) || (a === 0 && b === 0)) return 1n << 62n;
  const d = orderedBits(a) - orderedBits(b);
  return d < 0n ? -d : d;
}
const expectSameIEEE = (actual: unknown, expected: unknown) => expect(Object.is(actual, expected)).toBe(true);
function expectWithinUlp(actual: unknown, expected: number, maxUlp: bigint) {
  expect(typeof actual === 'number' && ulpDistance(actual, expected) <= maxUlp).toBe(true);
}
function gridSha256(fn: (x: number) => number): string {
  const buf = Buffer.alloc(20_000 * 8);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; i < 20_000; i++) {
    const v = fn(i * 0.01237 + 0.001);
    if (Number.isNaN(v)) view.setBigUint64(i * 8, 0x7ff8000000000000n, false);
    else view.setFloat64(i * 8, v, false);
  }
  return createHash('sha256').update(buf).digest('hex');
}

describe('standalone-only math.sin, math.cos, and math.log1p parity', () => {
  test('matches interpreter bit-for-bit, preserves IEEE-754 specials, and stays within 2 ULP of host Math', async () => {
    const { mod, interp } = await loadBoth(`
      export function sinOf(x) { return math.sin(x); }
      export function cosOf(x) { return math.cos(x); }
      export function log1pOf(x) { return math.log1p(x); }
      export function typeProbe(x) {
        let s = math.sin(x);
        let c = math.cos(x);
        let l = math.log1p(x);
        return {
          'sinIsFloat': s is float,
          'sinIsInt': s is int,
          'cosIsFloat': c is float,
          'cosIsInt': c is int,
          'log1pIsFloat': l is float,
          'log1pIsInt': l is int,
          'sinNegZeroLit': [math.sin(-0.0)] == [-0.0],
          'sinPosZeroLit': [math.sin(0)] == [0.0],
          'log1pNegZeroLit': [math.log1p(-0.0)] == [-0.0],
          'log1pPosZeroLit': [math.log1p(0)] == [0.0],
          'log1pNegOneInf': math.log1p(-1) == float('-Infinity'),
          'log1pNegTwoNaN': math.isNaN(math.log1p(-2))
        };
      }
    `);

    const samples: Array<number | bigint> = [
      0, -0, 1, -1, -2, 2, -7, 0.5, 1.5, 1e-12, -1e-12, -0.25, -100.5,
      Number.MIN_VALUE, -Number.MIN_VALUE, fromHex('000fffffffffffff'), fromHex('800fffffffffffff'),
      1e-300, -1e-300, 1e-20, -1e-20, fromHex('3c8fffffffffffff'), fromHex('3e3fffffffffffff'),
      fromHex('bfefffffffffffff'), fromHex('bff0000000000001'),
      -Math.PI / 6, -Math.PI / 4, Math.PI / 4, -Math.PI / 2, Math.PI / 2, -Math.PI, Math.PI, -2 * Math.PI,
      1e6, -1e6, 1e16, -1e16, 1e100, -1e100, Number.MAX_VALUE, -Number.MAX_VALUE,
      2 ** 53, 9007199254740993n, 9223372036854775807n, -9223372036854775808n,
      Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY,
    ];

    // Portable routines are <= 1 ULP from exact; host Math may also differ by up to 1 ULP.
    for (const sample of samples) {
      const asNum = typeof sample === 'bigint' ? Number(sample) : sample;
      const mSin = mod.sinOf(sample);
      const mCos = mod.cosOf(sample);
      const mLog = mod.log1pOf(sample);
      expectSameIEEE(mSin, interp.sinOf(sample));
      expectSameIEEE(mCos, interp.cosOf(sample));
      expectSameIEEE(mLog, interp.log1pOf(sample));
      expectWithinUlp(mSin, Math.sin(asNum), 2n);
      expectWithinUlp(mCos, Math.cos(asNum), 2n);
      expectWithinUlp(mLog, Math.log1p(asNum), 2n);
    }

    // Exact IEEE-754 special values and subnormal/tiny fast paths.
    for (const [fn, x, expected] of [
      ['sinOf', -0, -0], ['sinOf', 0, 0], ['sinOf', NaN, NaN], ['sinOf', Infinity, NaN], ['sinOf', -Infinity, NaN],
      ['cosOf', -0, 1], ['cosOf', 0, 1], ['cosOf', NaN, NaN], ['cosOf', Infinity, NaN], ['cosOf', -Infinity, NaN],
      ['log1pOf', -0, -0], ['log1pOf', 0, 0], ['log1pOf', -1, -Infinity], ['log1pOf', fromHex('bff0000000000001'), NaN],
      ['log1pOf', -2, NaN], ['log1pOf', Infinity, Infinity], ['log1pOf', -Infinity, NaN], ['log1pOf', NaN, NaN],
    ] as const) {
      expectSameIEEE(mod[fn](x), expected);
      expectSameIEEE(interp[fn](x), expected);
    }
    for (const tiny of [Number.MIN_VALUE, -Number.MIN_VALUE, fromHex('000fffffffffffff'), fromHex('800fffffffffffff'), 1e-300, -1e-20, fromHex('3c8fffffffffffff'), fromHex('bc8fffffffffffff')]) {
      expectSameIEEE(mod.sinOf(tiny), tiny);
      expectSameIEEE(mod.cosOf(tiny), 1);
      expectSameIEEE(mod.log1pOf(tiny), tiny);
    }
    for (const tinyTrig of [fromHex('3e3fffffffffffff'), fromHex('be3fffffffffffff')]) {
      expectSameIEEE(mod.sinOf(tinyTrig), tinyTrig);
      expectSameIEEE(mod.cosOf(tinyTrig), 1);
    }

    const probe = mod.typeProbe(0);
    expect(probe).toEqual(interp.typeProbe(0));
    expect(probe).toEqual({
      sinIsFloat: true, sinIsInt: false, cosIsFloat: true, cosIsInt: false,
      log1pIsFloat: true, log1pIsInt: false, sinNegZeroLit: true, sinPosZeroLit: true,
      log1pNegZeroLit: true, log1pPosZeroLit: true, log1pNegOneInf: true, log1pNegTwoNaN: true,
    });
  });

  test('matches for integer level = 0..24 across sin, cos, and log1p', async () => {
    const { mod, interp } = await loadBoth(`
      export function levelCurve(level) {
        return {
          'sin': math.sin(level),
          'cos': math.cos(level),
          'log1p': math.log1p(level)
        };
      }
    `);

    for (let level = 0; level <= 24; level++) {
      const mRes = mod.levelCurve(level) as { sin: number; cos: number; log1p: number };
      const iRes = interp.levelCurve(level) as { sin: number; cos: number; log1p: number };
      expectSameIEEE(mRes.sin, iRes.sin);
      expectSameIEEE(mRes.cos, iRes.cos);
      expectSameIEEE(mRes.log1p, iRes.log1p);
      expectWithinUlp(mRes.sin, Math.sin(level), 2n);
      expectWithinUlp(mRes.cos, Math.cos(level), 2n);
      expectWithinUlp(mRes.log1p, Math.log1p(level), 2n);
    }
  });

  test('matches math.floor, math.round, and math.sqrt FloatVal vs int64 semantics', async () => {
    const { mod, interp } = await loadBoth(`
      export function checkExisting(x) {
        return {
          'floor': math.floor(x),
          'floorIsFloat': math.floor(x) is float,
          'round': math.round(x),
          'roundIsInt': math.round(x) is int,
          'sqrt': math.sqrt(x),
          'sqrtIsFloat': math.sqrt(x) is float
        };
      }
    `);

    for (const sample of [0, -0, 2.5, -2.5, -0.5, -1, 9, Number.NaN, Infinity, -Infinity]) {
      const mRes = mod.checkExisting(sample) as Record<string, unknown>;
      const iRes = interp.checkExisting(sample) as Record<string, unknown>;
      expectSameIEEE(mRes.floor, iRes.floor);
      expect(mRes.floorIsFloat).toBe(true);
      expect(iRes.floorIsFloat).toBe(true);
      expect(mRes.round).toBe(iRes.round);
      expect(mRes.roundIsInt).toBe(true);
      expect(iRes.roundIsInt).toBe(true);
      expectSameIEEE(mRes.sqrt, iRes.sqrt);
      expect(mRes.sqrtIsFloat).toBe(true);
      expect(iRes.sqrtIsFloat).toBe(true);
    }

    // JS Math.round rounds half toward +Infinity (-2.5 -> -2, not -3).
    expect(mod.checkExisting(-2.5).round).toBe(-2);
    expect(mod.checkExisting(Number.NaN).round).toBe(0);
    expect(mod.checkExisting(Infinity).round).toBe(9223372036854775807n);
    expect(mod.checkExisting(-Infinity).round).toBe(-9223372036854775808n);
  });

  test('treats non-numeric arguments as recoverable errors absorbable by logic and bounded ops', async () => {
    const { mod, interp } = await loadBoth(`
      export function sinDirect(x) { return math.sin(x); }
      export function cosDirect(x) { return math.cos(x); }
      export function log1pDirect(x) { return math.log1p(x); }
      export function sinAbsorbedOr(x) { return math.sin(x) == 0.0 || true; }
      export function cosAbsorbedAnd(x) { return math.cos(x) == 1.0 && false; }
      export function log1pAbsorbedLet(x) {
        let bad = math.log1p(x);
        return bad == 0.0 || true;
      }
      export function anyAbsorbed(xs) {
        return bounded.any(xs, x => math.sin(x) == 0.0, 4);
      }
    `);

    for (const bad of ['1.5', true, null, [], {}]) {
      expect(() => mod.sinDirect(bad)).toThrow(/numeric/i);
      expect(() => interp.sinDirect(bad)).toThrow(/numeric/i);
      expect(() => mod.cosDirect(bad)).toThrow(/numeric/i);
      expect(() => interp.cosDirect(bad)).toThrow(/numeric/i);
      expect(() => mod.log1pDirect(bad)).toThrow(/numeric/i);
      expect(() => interp.log1pDirect(bad)).toThrow(/numeric/i);
      expect(mod.sinAbsorbedOr(bad)).toBe(true);
      expect(interp.sinAbsorbedOr(bad)).toBe(true);
      expect(mod.cosAbsorbedAnd(bad)).toBe(false);
      expect(interp.cosAbsorbedAnd(bad)).toBe(false);
      expect(mod.log1pAbsorbedLet(bad)).toBe(true);
      expect(interp.log1pAbsorbedLet(bad)).toBe(true);
    }

    expect(mod.anyAbsorbed(['oops', 0])).toBe(true);
    expect(interp.anyAbsorbed(['oops', 0])).toBe(true);
  });

  test('enforces static arity, lexical shadowing, and keeps standard Rules v2 simulator closed', () => {
    for (const badSrc of [
      'export function f() { return math.sin(); }',
      'export function f(x) { return math.sin(x, 1); }',
      'export function f() { return math.cos(); }',
      'export function f(x) { return math.cos(x, 1); }',
      'export function f() { return math.log1p(); }',
      'export function f(x) { return math.log1p(x, 1); }',
    ]) {
      expect(() => compileBoundedModule('use extension bounded;\n' + badSrc)).toThrow(/arity/i);
    }

    // Shadowing `math` turns `math.sin` into a value method call, which is rejected.
    expect(() =>
      compileBoundedModule('use extension bounded;\nexport function f(math) { return math.sin(0); }'),
    ).toThrow(/Unsupported method/);

    // Pure function target remains strictly closed (never emits invalid Firestore 2+modules).
    expect(() => compileFunction('function f(x) { return math.sin(x); }')).toThrow(/subset/);
    expect(() => compileFunction('function f(x) { return math.cos(x); }')).toThrow(/subset/);
    expect(() => compileFunction('function f(x) { return math.log1p(x); }')).toThrow(/subset/);

    // Plain transition without `use extension methods;` remains strictly closed.
    expect(() =>
      compilePolicy('transition t { require r { return math.sin(before.x) == 0.0; } }'),
    ).toThrow(/subset/);

    // Core Rules v2 simulator math namespace stays conformant (production lacks these).
    for (const name of ['sin', 'cos', 'log1p']) {
      const res = applyMath(name, [0]);
      expect(res).toBeInstanceOf(MathFailure);
      expect((res as MathFailure).message).toContain(`Function not found error: Name: [math.${name}].`);
    }
  });
});

describe('database target refusal for standalone-only math builtins', () => {
  const trigPolicySource = `
    use extension methods;
    transition lavaWave {
      require sinBound {
        return math.sin(before.angle) <= after.limit;
      }
      require cosBound {
        return math.cos(before.angle) <= after.limit;
      }
      require log1pBound {
        return math.log1p(before.level) <= after.limit;
      }
    }
  `;

  test('compilePolicy evaluates math.sin/cos/log1p with interpreter === standalone module parity', async () => {
    const policy = compilePolicy(trigPolicySource);
    const mod = await loadStandalone(policy.standaloneModule().moduleSource);

    const allowInput = { before: { angle: 0, level: 0 }, after: { limit: 1.0 }, input: {} };
    expect(policy.judge(allowInput)).toEqual({ ok: true });
    expect(mod.judge(allowInput)).toEqual({ ok: true });

    const negZeroInput = { before: { angle: -0, level: -0 }, after: { limit: 1.0 }, input: {} };
    expect(policy.judge(negZeroInput)).toEqual({ ok: true });
    expect(mod.judge(negZeroInput)).toEqual({ ok: true });

    const failLog1pDomain = { before: { angle: 0, level: -2 }, after: { limit: 10.0 }, input: {} };
    const iNan = policy.judge(failLog1pDomain);
    const mNan = mod.judge(failLog1pDomain);
    expect(iNan.ok).toBe(false);
    expect(mNan.ok).toBe(false);
    if (!iNan.ok) {
      expect(iNan.requirement).toBe('log1pBound');
      expect(iNan.fatal).toBeUndefined();
    }
    expect(mNan.requirement).toBe('log1pBound');
    expect(mNan.fatal).toBeUndefined();

    const badType = { before: { angle: 'bad', level: 0 }, after: { limit: 1.0 }, input: {} };
    const iErr = policy.judge(badType);
    const mErr = mod.judge(badType);
    expect(iErr.ok).toBe(false);
    expect(mErr.ok).toBe(false);
    if (!iErr.ok) {
      expect(iErr.fatal).toBeUndefined();
      expect(iErr.trace?.outcome).toBe('eval-error');
    }
    expect(mErr.fatal).toBeUndefined();
    expect(mErr.trace?.outcome).toBe('eval-error');
  });

  test('classifies math.sin/cos/log1p as standalone-only/gateway-only on Firestore, Storage, and RTDB', () => {
    const policy = compilePolicy(trigPolicySource);
    const expectedFns = ['math.sin', 'math.cos', 'math.log1p'] as const;

    const fsBindings = {
      'before.angle': 'resource.data.angle',
      'before.level': 'resource.data.level',
      'after.limit': 'request.resource.data.limit',
    };
    const fsRows = policy.firestore(fsBindings, 'mixed');
    expect(fsRows).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      const row = fsRows[i]!;
      expect(row.enforcement).toBe('standalone only');
      expect(row.predicate).toBeUndefined();
      expect(row.reason).toContain(`standalone-only ${expectedFns[i]}`);
      expect(row.diagnostics).toEqual([
        expect.objectContaining({ code: 'UNSUPPORTED_EXPRESSION' }),
      ]);
    }
    expect(() => policy.firestore(fsBindings, 'complete')).toThrow(/standalone-only math\.sin/);
    // Even if a caller supplies an adversarial binding for `math`, Firestore still refuses.
    const fsAdversarial = policy.firestore({ ...fsBindings, math: 'resource.data.math' }, 'mixed');
    for (let i = 0; i < 3; i++) {
      expect(fsAdversarial[i]!.predicate).toBeUndefined();
      expect(fsAdversarial[i]!.enforcement).toBe('standalone only');
      expect(fsAdversarial[i]!.reason).toContain(`standalone-only ${expectedFns[i]}`);
    }

    const storageBindings = {
      'before.angle': 'resource.size',
      'before.level': 'resource.size',
      'after.limit': 'request.resource.size',
    };
    const storageRows = policy.storage(storageBindings, 'mixed');
    expect(storageRows).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      const row = storageRows[i]!;
      expect(row.enforcement).toBe('standalone only');
      expect(row.predicate).toBeUndefined();
      expect(row.reason).toContain(`standalone-only ${expectedFns[i]}`);
    }
    expect(() => policy.storage(storageBindings, 'complete')).toThrow(/standalone-only math\.sin/);

    const rtdbBindings = {
      'before.angle': { snapshot: 'data' as const, path: 'angle', type: 'number' as const },
      'before.level': { snapshot: 'data' as const, path: 'level', type: 'number' as const },
      'after.limit': { snapshot: 'newData' as const, path: 'limit', type: 'number' as const },
    };
    const rtdbRows = policy.rtdb(rtdbBindings, 'mixed');
    expect(rtdbRows).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      const row = rtdbRows[i]!;
      expect(row.enforcement).toBe('gateway only');
      expect(row.predicate).toBeUndefined();
      expect(row.reason).toContain(`standalone-only ${expectedFns[i]}`);
      expect(row.diagnostics).toEqual([
        expect.objectContaining({ code: 'UNSUPPORTED_EXPRESSION' }),
      ]);
    }
    expect(() => policy.rtdb(rtdbBindings, 'complete')).toThrow(/Gateway required/);
  });

  test('refuses derived-field projection containing math.sin, math.cos, and math.log1p across all DB targets', () => {
    const derivedPolicy = compilePolicy(`
      use extension derive;
      use extension methods;
      transition projectedTrig {
        derive {
          return {
            's': math.sin(before.x),
            'c': math.cos(before.x),
            'l': math.log1p(before.x)
          };
        }
        require matchSin { return after.s == derived.s; }
        require matchCos { return after.c == derived.c; }
        require matchLog { return after.l == derived.l; }
      }
    `);

    const fsRows = derivedPolicy.firestore({
      'before.x': 'resource.data.x', 'after.s': 'request.resource.data.s',
      'after.c': 'request.resource.data.c', 'after.l': 'request.resource.data.l',
    }, 'mixed');
    expect(fsRows.every((r) => r.enforcement === 'standalone only' && r.predicate === undefined)).toBe(true);
    expect(fsRows.every((r) => r.diagnostics.some((d) => d.code === 'UNSUPPORTED_EXPRESSION'))).toBe(true);

    const stRows = derivedPolicy.storage({
      'before.x': 'resource.size', 'after.s': 'request.resource.size',
      'after.c': 'request.resource.size', 'after.l': 'request.resource.size',
    }, 'mixed');
    expect(stRows.every((r) => r.enforcement === 'standalone only' && r.predicate === undefined)).toBe(true);

    const rtdbRows = derivedPolicy.rtdb({
      'before.x': { snapshot: 'data', path: 'x', type: 'number' },
      'after.s': { snapshot: 'newData', path: 's', type: 'number' },
      'after.c': { snapshot: 'newData', path: 'c', type: 'number' },
      'after.l': { snapshot: 'newData', path: 'l', type: 'number' },
    }, 'mixed');
    expect(rtdbRows.every((r) => r.enforcement === 'gateway only' && r.predicate === undefined)).toBe(true);
    expect(rtdbRows.every((r) => r.diagnostics.some((d) => d.code === 'UNSUPPORTED_EXPRESSION'))).toBe(true);
  });

  test('matches in shared-runtime mode via emitSharedRuntime, runtimeImport, and nsMath', async () => {
    const rtSrc = emitSharedRuntime().moduleSource;
    const rtFile = join(tempDir, 'shared-runtime.mjs');
    writeFileSync(rtFile, rtSrc, 'utf8');
    const src = `
      use extension bounded;
      export function trig(x) { return { s: math.sin(x), c: math.cos(x), l: math.log1p(x) }; }
      export function lits() { return [math.sin(0.5576500000000001), math.cos(0.13707), math.log1p(0.42158), math.sin(1), math.cos(1), math.log1p(2)]; }
    `;
    const compiled = compileBoundedModule(src, { runtimeImport: './shared-runtime.mjs' });
    const mod = await loadStandalone(compiled.moduleSource);
    const rtMod = await import(pathToFileURL(rtFile).href);
    const interp = interpretModule(src);
    for (const x of [-0, 0, 1, 2, -0.5, 0.5576500000000001, 1.25, -1, -2, NaN, Infinity, -Infinity, 1e100, Number.MAX_VALUE]) {
      const m = mod.trig(x) as { s: number; c: number; l: number };
      const i = interp.trig(x) as { s: number; c: number; l: number };
      expectSameIEEE(m.s, i.s);
      expectSameIEEE(m.c, i.c);
      expectSameIEEE(m.l, i.l);
      expectSameIEEE(rtMod.nsMath('sin', x), i.s);
      expectSameIEEE(rtMod.nsMath('cos', x), i.c);
      expectSameIEEE(rtMod.nsMath('log1p', x), i.l);
    }
    const mLits = mod.lits() as number[];
    const iLits = interp.lits() as number[];
    mLits.forEach((v, idx) => expectSameIEEE(v, iLits[idx]));
    expectSameIEEE(mod.trig(-0).s, -0);
    expectSameIEEE(mod.trig(-0).l, -0);
    // Modules without sin/cos/log1p do not import the portable helpers in shared-runtime mode.
    const plain = compileBoundedModule('use extension bounded; export function f(x) { return math.floor(math.sqrt(x)); }', { runtimeImport: './shared-runtime.mjs' });
    expect(plain.moduleSource).not.toMatch(/\bfM(?:sin|cos|log1p)\b/);
  });

});

describe('portable math determinism and accuracy', () => {
  test('emits no host Math.sin/cos/log1p, keeps TS/runtime tokens equal, and pins 20,000-input SHA-256', async () => {
    const src = `use extension bounded;
      export function sinOf(x) { return math.sin(x); }
      export function cosOf(x) { return math.cos(x); }
      export function log1pOf(x) { return math.log1p(x); }
      export function fast() { return [math.sin(0.5), math.cos(0.5), math.log1p(0.5), math.sin(1), math.cos(1), math.log1p(2)]; }`;
    const { mod, interp, moduleSource } = await loadBoth(src);
    const sharedRt = emitSharedRuntime().moduleSource;
    const sharedMod = compileBoundedModule(src, { runtimeImport: './shared-runtime.mjs' }).moduleSource;
    for (const code of [moduleSource, sharedRt, sharedMod]) {
      expect(code.match(/\bMath\.(?:sin|cos|log1p)\b/)).toBeNull();
    }
    expect(boundedMathRuntime.match(/\bMath\.(?:sin|cos|tan|log|log1p|log2|exp|pow)\b|\*\*|new Function|\beval\(/)).toBeNull();
    expect(moduleSource).toContain(boundedMathRuntime);
    expect(sharedRt).toContain(boundedMathRuntime);
    expect(sharedRt).toContain('_pmDv = /*#__PURE__*/ new DataView(/*#__PURE__*/ new ArrayBuffer(8))');

    // Enforce token-identical arithmetic between portable-math.ts and boundedMathRuntime.
    const tsFile = readFileSync(new URL('../../src/policy/portable-math.ts', import.meta.url), 'utf8');
    const tsBody = tsFile.slice(tsFile.indexOf('// BEGIN_PORTABLE_MATH') + 22, tsFile.indexOf('// END_PORTABLE_MATH'));
    const rtBody = boundedMathRuntime.slice(boundedMathRuntime.indexOf('function _pmKSin'));
    const norm = (s: string) => s.replace(/:\s*number/g, '').replace(/\s+/g, ' ').replace(/ ?([=+\-*/<>!&|^?:;,(){}[\]]) ?/g, '$1').replace(/ ?([=+\-*/<>!&|^?:;,(){}[\]]) ?/g, '$1').trim();
    expect(norm(rtBody)).toBe(norm(tsBody));

    // Pinned big-endian IEEE-754 SHA-256 over i * 0.01237 + 0.001 (i = 0..19999), shared across Node/Bun/Chrome.
    const expected = {
      sin: 'ce267f9f3fc606f2960410f0a41a5b0aa2b63d918360e6f8a1ec21240b903987',
      cos: '2ae97aeb69cea70bdad48d3586ae577661696c8da1ee10a051bc757a34ec2231',
      log1p: '59b32ac6dd669ec648dd0876cbcfdc76e234784d166d208e407b8201f2f69577',
    };
    expect(gridSha256(mod.sinOf)).toBe(expected.sin);
    expect(gridSha256(mod.cosOf)).toBe(expected.cos);
    expect(gridSha256(mod.log1pOf)).toBe(expected.log1p);
    expect(gridSha256(interp.sinOf as (x: number) => number)).toBe(expected.sin);
    expect(gridSha256(interp.cosOf as (x: number) => number)).toBe(expected.cos);
    expect(gridSha256(interp.log1pOf as (x: number) => number)).toBe(expected.log1p);
  });

  test('matches 100-digit-verified IEEE-754 goldens (<= 1 ULP) and 100,000-input TS/emitted parity', async () => {
    const rtFile = join(tempDir, 'shared-runtime-parity.mjs');
    writeFileSync(rtFile, emitSharedRuntime().moduleSource, 'utf8');
    const rt = await import(pathToFileURL(rtFile).href) as Record<'fMsin' | 'fMcos' | 'fMlog1p', (x: number) => number>;
    // [x, sin, cos, log1p] big-endian IEEE-754 hex from 100-digit Decimal (1600-bit pi reduction).
    const goldens: ReadonlyArray<readonly [string, string, string, string]> = [
      ['3fe1d844d013a92b', '3fe0ef27977cf8fb', '3feb26ebb0d02ffe', '3fdc5d086999d0d2'], // 0.5576500000000001
      ['3fc18b827fa1a0cf', '3fc17d755a9bad51', '3fefb329fc75b29b', '3fc07134c81d3d84'], // 0.13707
      ['3fdafb2aae297397', '3fda306033e6341e', '3fed32bccb1e2901', '3fd68361d3901f8f'], // 0.42158
      ['3fdc9081c2e33f00', '3fdba022ebfe81c1', '3fecdd86809d4ed3', '3fd79e10203838cd'], // 0.44632000000000005
      ['3ffb86e19b90ea9e', '3fefa475e8c77e90', 'bfc314eb5d228c03', '3ff0033c54364d63'], // 1.72043
      ['40301e7dfe32a067', 'bfd9940ab6c073cd', 'bfed554de6355996', '4006b8b85b6ef8b9'], // 16.119110000000003
      ['3ff0000000000000', '3feaed548f090cee', '3fe14a280fb5068c', '3fe62e42fefa39ef'], // 1
      ['4000000000000000', '3fed18f6ead1b446', 'bfdaa22657537205', '3ff193ea7aad030b'], // 2
      ['bfe0000000000000', 'bfdeaee8744b05f0', '3fec1528065b7d50', 'bfe62e42fefa39ef'], // -0.5
      ['bfefffffffffffff', 'bfeaed548f090ced', '3fe14a280fb5068c', 'c0425e4f7b2737fa'], // -1 + 2^-53
      ['bfd2bec333018867', 'bfd27a71da430229', '3feea31fa181b607', 'bfd62e42fefa39ef'], // sqrt(2)/2 - 1
      ['3fda827999fcef32', '3fd9c2120ce8a147', '3fed4b3a66a78bd2', '3fd62e42fefa39ef'], // sqrt(2) - 1
      ['3fe921fb54442d18', '3fe6a09e667f3bcc', '3fe6a09e667f3bcd', '3fe28c6c3a79fe29'], // pi/4
      ['bfe921fb54442d18', 'bfe6a09e667f3bcc', '3fe6a09e667f3bcd', 'bff89f9ff0c761bc'], // -pi/4
      ['3ff921fb54442d18', '3ff0000000000000', '3c91a62633145c07', '3fee3703db0ab11a'], // pi/2
      ['bff921fb54442d18', 'bff0000000000000', '3c91a62633145c07', '7ff8000000000000'], // -pi/2
      ['400921fb54442d18', '3ca1a62633145c07', 'bff0000000000000', '3ff6bcbed09f00af'], // pi
      ['c00921fb54442d18', 'bca1a62633145c07', 'bff0000000000000', '7ff8000000000000'], // -pi
      ['3d719799812dea11', '3d719799812dea11', '3ff0000000000000', '3d719799812de065'], // 1e-12
      ['3bc79ca10c924223', '3bc79ca10c924223', '3ff0000000000000', '3bc79ca10c924223'], // 1e-20
      ['01a56e1fc2f8f359', '01a56e1fc2f8f359', '3ff0000000000000', '01a56e1fc2f8f359'], // 1e-300
      ['0000000000000001', '0000000000000001', '3ff0000000000000', '0000000000000001'], // MIN_VALUE
      ['4120000000000000', '3fc57481ec90fde3', '3fef8c1986ca67fa', '402a56efcec920cc'], // 524288
      ['412e848000000000', 'bfd6664b2568d867', '3fedf9df9906d32c', '402ba18abb1dedc8'], // 1e6
      ['4202a05f20000000', 'bfdf334c7896a4e3', '3febf098901c931a', '4037069e2aa3184e'], // 1e10
      ['4341c37937e08000', '3fe8f334432ebba5', 'bfe40991e398dbfc', '40426bb1bbb55516'], // 1e16
      ['54b249ad2594c37d', 'bfd85c5e5b929359', '3fed9757496841f5', '406cc845b54b54f2'], // 1e100
      ['7e37e43c8800759c', 'bfea2c16b010e385', 'bfe2699022adc4c1', '4085963447f87fb5'], // 1e300
      ['7506ac5b262ca1ff', '3ff0000000000000', 'bc214ae72e6ba22f', '408266a4f98a7d3f'], // 6381956970095103*2^797
      ['7fefffffffffffff', '3f7452fc98b34e97', 'bfefffe62ecfab75', '40862e42fefa39ef'], // MAX_VALUE
    ];
    for (const [xh, sh, ch, lh] of goldens) {
      const x = fromHex(xh);
      for (const [got, refHex] of [[rt.fMsin(x), sh], [rt.fMcos(x), ch], [rt.fMlog1p(x), lh]] as const) {
        expectWithinUlp(got, fromHex(refHex), 1n);
        expect(toHex(got)).toBe(refHex);
      }
      expectSameIEEE(portableSin(x), rt.fMsin(x));
      expectSameIEEE(portableCos(x), rt.fMcos(x));
      expectSameIEEE(portableLog1p(x), rt.fMlog1p(x));
    }

    let seed = 0x9e3779b9;
    const rnd = () => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return (t ^ (t >>> 14)) >>> 0;
    };
    const rnd01 = () => (rnd() * 4294967296 + rnd()) / 18446744073709551616;
    let mismatches = 0;
    let maxHostUlp = 0n;
    for (let i = 0; i < 100_000; i++) {
      let x: number;
      if (i < 40_000) {
        f64View.setUint32(0, (((rnd() & 1) << 31) | ((rnd() % 2047) << 20) | (rnd() & 0xfffff)) >>> 0, false);
        f64View.setUint32(4, rnd(), false);
        x = f64View.getFloat64(0, false);
      } else if (i < 65_000) x = -1 + rnd01() * 3;
      else if (i < 90_000) x = (rnd01() - 0.5) * 2e6;
      else x = (1 + (rnd() % 333772)) * (Math.PI / 2) + (rnd01() - 0.5) * 0.004;
      const ps = portableSin(x), pc = portableCos(x), pl = portableLog1p(x);
      if (!Object.is(ps, rt.fMsin(x)) || !Object.is(pc, rt.fMcos(x)) || !Object.is(pl, rt.fMlog1p(x))) mismatches++;
      if (!Object.is(ps, -portableSin(-x)) || !Object.is(pc, portableCos(-x))) mismatches++;
      for (const d of [ulpDistance(ps, Math.sin(x)), ulpDistance(pc, Math.cos(x)), ulpDistance(pl, Math.log1p(x))]) {
        if (d > maxHostUlp) maxHostUlp = d;
      }
    }
    expect(mismatches).toBe(0);
    expect(maxHostUlp <= 2n).toBe(true);
  });
});
