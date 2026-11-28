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
  interpretModule,
} from '../../src/policy/index.js';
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

function expectSameIEEE(actual: unknown, expected: unknown) {
  expect(Object.is(actual, expected)).toBe(true);
}

describe('standalone-only math.sin, math.cos, and math.log1p parity', () => {
  test('matches JS IEEE-754 Math across ints, floats, -0.0, negative angles, NaN, and Infinity', async () => {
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
      0,
      -0,
      1,
      -1,
      -2,
      2,
      -7,
      0.5,
      1.5,
      1e-12,
      -1e-12,
      -0.25,
      -Math.PI / 6,
      -Math.PI / 2,
      -Math.PI,
      -2 * Math.PI,
      -100.5,
      Math.PI / 4,
      Math.PI / 2,
      Math.PI,
      2 ** 53,
      9007199254740993n,
      9223372036854775807n,
      -9223372036854775808n,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ];

    for (const sample of samples) {
      const asNum = typeof sample === 'bigint' ? Number(sample) : sample;
      const expectedSin = Math.sin(asNum);
      const expectedCos = Math.cos(asNum);
      const expectedLog1p = Math.log1p(asNum);

      const mSin = mod.sinOf(sample);
      const iSin = interp.sinOf(sample);
      expectSameIEEE(mSin, iSin);
      expectSameIEEE(mSin, expectedSin);

      const mCos = mod.cosOf(sample);
      const iCos = interp.cosOf(sample);
      expectSameIEEE(mCos, iCos);
      expectSameIEEE(mCos, expectedCos);

      const mLog = mod.log1pOf(sample);
      const iLog = interp.log1pOf(sample);
      expectSameIEEE(mLog, iLog);
      expectSameIEEE(mLog, expectedLog1p);
    }

    // Explicit edge checks for signed zeros, log1p(0), log1p(-1), and log1p(-2).
    expectSameIEEE(mod.sinOf(-0), -0);
    expectSameIEEE(mod.sinOf(0), 0);
    expectSameIEEE(mod.cosOf(-0), 1);
    expect(mod.log1pOf(0)).toBe(0);
    expectSameIEEE(mod.log1pOf(0), 0);
    expectSameIEEE(mod.log1pOf(-0), -0);
    expectSameIEEE(mod.log1pOf(-1), Number.NEGATIVE_INFINITY);
    expect(Number.isNaN(mod.log1pOf(-2))).toBe(true);
    expect(Number.isNaN(interp.log1pOf(-2))).toBe(true);

    const probe = mod.typeProbe(0);
    expect(probe).toEqual(interp.typeProbe(0));
    expect(probe).toEqual({
      sinIsFloat: true,
      sinIsInt: false,
      cosIsFloat: true,
      cosIsInt: false,
      log1pIsFloat: true,
      log1pIsInt: false,
      sinNegZeroLit: true,
      sinPosZeroLit: true,
      log1pNegZeroLit: true,
      log1pPosZeroLit: true,
      log1pNegOneInf: true,
      log1pNegTwoNaN: true,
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
      expectSameIEEE(mRes.sin, Math.sin(level));
      expectSameIEEE(mRes.cos, Math.cos(level));
      expectSameIEEE(mRes.log1p, Math.log1p(level));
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

    const fsRows = derivedPolicy.firestore(
      {
        'before.x': 'resource.data.x',
        'after.s': 'request.resource.data.s',
        'after.c': 'request.resource.data.c',
        'after.l': 'request.resource.data.l',
      },
      'mixed',
    );
    expect(fsRows.every((r) => r.enforcement === 'standalone only' && r.predicate === undefined)).toBe(true);
    expect(fsRows.every((r) => r.diagnostics.some((d) => d.code === 'UNSUPPORTED_EXPRESSION'))).toBe(true);

    const stRows = derivedPolicy.storage(
      {
        'before.x': 'resource.size',
        'after.s': 'request.resource.size',
        'after.c': 'request.resource.size',
        'after.l': 'request.resource.size',
      },
      'mixed',
    );
    expect(stRows.every((r) => r.enforcement === 'standalone only' && r.predicate === undefined)).toBe(true);

    const rtdbRows = derivedPolicy.rtdb(
      {
        'before.x': { snapshot: 'data', path: 'x', type: 'number' },
        'after.s': { snapshot: 'newData', path: 's', type: 'number' },
        'after.c': { snapshot: 'newData', path: 'c', type: 'number' },
        'after.l': { snapshot: 'newData', path: 'l', type: 'number' },
      },
      'mixed',
    );
    expect(rtdbRows.every((r) => r.enforcement === 'gateway only' && r.predicate === undefined)).toBe(true);
    expect(rtdbRows.every((r) => r.diagnostics.some((d) => d.code === 'UNSUPPORTED_EXPRESSION'))).toBe(true);
  });

  test('matches in shared-runtime mode via emitSharedRuntime and runtimeImport', async () => {
    const rtFile = join(tempDir, 'shared-runtime.mjs');
    writeFileSync(rtFile, emitSharedRuntime().moduleSource, 'utf8');
    const src = `
      use extension bounded;
      export function trig(x) {
        return { s: math.sin(x), c: math.cos(x), l: math.log1p(x) };
      }
    `;
    const compiled = compileBoundedModule(src, { runtimeImport: './shared-runtime.mjs' });
    const mod = await loadStandalone(compiled.moduleSource);
    const interp = interpretModule(src);
    for (const x of [-0, 0, 1, -0.5, 1.25]) {
      expect(mod.trig(x)).toEqual(interp.trig(x));
    }
    expectSameIEEE(mod.trig(-0).s, Math.sin(-0));
    expectSameIEEE(mod.trig(-0).l, Math.log1p(-0));
  });
});
