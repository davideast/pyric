import { afterAll, expect, test } from 'bun:test';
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
} from '../../src/policy/index.js';

const tempDir = mkdtempSync(join(tmpdir(), 'pyric-runtime-hoist-'));
let seq = 0;

const sharedRuntime = emitSharedRuntime();
const sharedRuntimePath = join(tempDir, 'policy-runtime.mjs');
writeFileSync(sharedRuntimePath, sharedRuntime.moduleSource, 'utf8');

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function loadMjs(source: string, tag: string): Promise<Record<string, (...args: unknown[]) => unknown>> {
  const file = join(tempDir, `${tag}-${seq++}.mjs`);
  writeFileSync(file, source, 'utf8');
  return import(pathToFileURL(file).href) as Promise<Record<string, (...args: unknown[]) => unknown>>;
}

function isPureAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 128) return false;
  }
  return true;
}

test('hoists classes, WeakMap, RE2, and ops outside function runtime() with no dynamic dispatch loop', () => {
  const { moduleSource } = compileBoundedModule('use extension bounded; export function add(a, b) { return a + b; }');
  expect(isPureAscii(moduleSource)).toBe(true);
  const rtStart = moduleSource.indexOf('function runtime(');
  expect(rtStart).toBeGreaterThan(0);
  const rtEndMatch = /\n\}\n/.exec(moduleSource.slice(rtStart));
  expect(rtEndMatch).not.toBeNull();
  const rtBody = moduleSource.slice(rtStart, rtStart + rtEndMatch!.index + 2);
  expect(rtBody).not.toContain('class RuleError');
  expect(rtBody).not.toContain('class FloatVal');
  expect(rtBody).not.toContain('new WeakMap');
  expect(rtBody).not.toContain('Object.keys(operations)');
  expect(moduleSource).not.toContain('for (const name of Object.keys(operations))');
  expect(rtBody.length).toBeLessThan(120);

  // In-process instantiation remains compatible for default self-contained modules.
  const inProc = instantiateStandaloneModule(moduleSource);
  expect(inProc.add!(2, 3)).toBe(5);
});

test('emitSharedRuntime emits pure isomorphic ESM with static named exports and zero Node imports', async () => {
  expect(sharedRuntime.target).toBe('shared-runtime');
  expect(isPureAscii(sharedRuntime.moduleSource)).toBe(true);
  expect(sharedRuntime.moduleSource).not.toContain('node:');
  expect(sharedRuntime.moduleSource).not.toContain('Object.keys(operations)');
  expect(sharedRuntime.moduleSource).toContain('if (_re2St === null) limit(');
  expect(sharedRuntime.moduleSource).toMatch(/export\s*\{/);
  const mod = (await import(pathToFileURL(sharedRuntimePath).href)) as Record<string, unknown>;
  for (const name of sharedRuntime.exports) {
    expect(mod[name]).toBeDefined();
  }
});

test('shared-runtime mode omits unused RE2, temporal, set, and map-diff imports for numeric modules', async () => {
  const src = `
    use extension bounded;
    export function step(p, dt) {
      let nx = p.x + p.vx * dt;
      let s = math.floor(math.sqrt(math.abs(nx)));
      return { x: nx, s: s, ok: nx > 0.0 && dt > 0.0 };
    }
  `;
  const shared = compileBoundedModule(src, { runtimeImport: './policy-runtime.mjs' });
  expect(shared.runtimeImport).toBe('./policy-runtime.mjs');
  expect(shared.moduleSource).toContain('from "./policy-runtime.mjs";');
  expect(shared.moduleSource).not.toContain('function runtime(');
  for (const unused of [
    'strMatches',
    'strSplit',
    'strReplace',
    'nsTimestamp',
    'nsDuration',
    'temporalMethod',
    'listToSet',
    'setOp',
    'mapDiff',
    'mapDiffMethod',
    'withRecord',
    'concat',
    'method ',
    'runtime ',
  ]) {
    expect(shared.moduleSource).not.toContain(unused);
  }
  const mod = await loadMjs(shared.moduleSource, 'numeric-shared');
  expect(mod.step!({ x: 1.5, vx: 2.0 }, 0.5)).toEqual({ x: 2.5, s: 1, ok: true });
});

test('self-contained and shared-runtime modes match across values, equality, methods, and helpers', async () => {
  const src = `
    use extension bounded;
    export function eqMatrix(a, b) {
      return {
        eq: a == b,
        neq: a != b,
        listEq: [a] == [b],
        inList: a in [b],
        setEq: [a].toSet() == [b].toSet(),
      };
    }
    export function arith(a, b) {
      return {
        add: a + b,
        sub: a - b,
        mul: a * b,
        div: a / b,
        mod: a % b,
        neg: -a,
        abs: abs(a),
        sign: sign(a),
        pow: math.pow(2.0, 3.0),
        roundHalf: math.round(-1.5),
        floorF: math.floor(2.9) is float,
        ceilF: math.ceil(2.1),
        isNan: math.isNaN(0.0 / 0.0),
      };
    }
    export function collections(xs, m) {
      let d = m.diff({ a: 1, b: 2 });
      let s1 = [1, 2, 2].toSet();
      let s2 = [2, 3].toSet();
      return {
        sz: xs.size(),
        helperSz: size(xs),
        concat: xs.concat([9]),
        join: xs.join('-'),
        removed: xs.removeAll([2]),
        hasAll: xs.hasAll([1, 2]),
        hasAny: xs.hasAny([9, 2]),
        hasOnly: xs.hasOnly([1, 2, 3]),
        sliced: xs[0:2],
        rep: replaceAt(xs, 0, 99),
        rng: range(3),
        loc: locate(xs, 2),
        srt: sorted(['b', 'a']),
        chn: chain([1], [2]),
        om: omit('a-b-c', '-'),
        knd: kind(xs),
        keys: m.keys(),
        vals: { b: 1, a: 2 }.values(),
        idxVals: { "2": 'x', "1": 'y', a: 'z' }.values(),
        got: m.get('missing', 42),
        deep: m.get(['nested', 'k'], 'none'),
        added: d.addedKeys().size(),
        removedK: d.removedKeys().size(),
        changed: d.changedKeys().size(),
        affected: d.affectedKeys().size(),
        unchanged: d.unchangedKeys().size(),
        sUnion: s1.union(s2).size(),
        sDiff: s1.difference(s2).size(),
        sInter: s1.intersection(s2).size(),
        sHasAll: s1.hasAll([1, 2]),
        sHasOnly: s1.hasOnly([1, 2]),
        folded: bounded.fold(xs, 0, (acc, x) => acc + x, 8),
        mapped: bounded.map(xs, x => x * 2, 8),
        selected: bounded.select(xs, x => x > 1, 8),
        counted: bounded.count(xs, x => x > 1, 8),
        flat: bounded.flatMap(xs, x => [x], 8),
        appended: bounded.append(xs, [4], 8),
      };
    }
    export function stringsAndTemporal(s, raw) {
      let ts = timestamp.date(2026, 3, 15);
      let dur = duration.value(90, 's');
      let ts2 = ts + dur;
      let dTime = duration.time(0, 1, 30, 0);
      let diff = ts2 - ts;
      let utf = s.toUtf8();
      return {
        lo: s.lower(),
        up: s.upper(),
        tr: '  hi  '.trim(),
        hex: raw.toHexString(),
        b64: raw.toBase64(),
        bsz: utf.size(),
        m: s.matches('[A-Za-z]+'),
        sp: 'a,b,c'.split(','),
        rp: 'foo1bar2'.replace('[0-9]', '#'),
        yr: ts.year(),
        mo: ts.month(),
        dy: ts.day(),
        dow: ts.dayOfWeek(),
        doy: ts.dayOfYear(),
        sec: ts2.seconds(),
        min: ts2.minutes(),
        durSec: diff.seconds(),
        durAbs: duration.abs(-dTime).seconds(),
        durEq: diff == dTime,
        tsOrd: ts2 > ts,
        isTs: ts is timestamp,
        isDur: dur is duration,
        isBytes: raw is bytes,
        intStr: int('42'),
        fltStr: float('3.5'),
        strFlt: string(-0.0),
      };
    }
  `;
  const selfRes = compileBoundedModule(src);
  const sharedRes = compileBoundedModule(src, { runtimeImport: './policy-runtime.mjs' });
  const selfMod = await loadMjs(selfRes.moduleSource, 'parity-self');
  const sharedMod = await loadMjs(sharedRes.moduleSource, 'parity-shared');

  // Signed zero, NaN, int vs float equality matrix (including [NaN] == [NaN] -> false!).
  const pairs: Array<[unknown, unknown]> = [
    [-0, 0],
    [-0, -0],
    [Number.NaN, Number.NaN],
    [1, 1.0],
    [0, -0],
    [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
  ];
  for (const [a, b] of pairs) {
    expect(sharedMod.eqMatrix!(a, b)).toEqual(selfMod.eqMatrix!(a, b));
  }
  expect(selfMod.eqMatrix!(Number.NaN, Number.NaN)).toEqual({
    eq: false,
    neq: true,
    listEq: false,
    inList: false,
    setEq: true,
  });
  expect(selfMod.eqMatrix!(-0, 0)).toEqual({
    eq: true,
    neq: false,
    listEq: false,
    inList: true,
    setEq: true,
  });
  expect(selfMod.eqMatrix!(-0, -0)).toEqual({
    eq: true,
    neq: false,
    listEq: true,
    inList: true,
    setEq: true,
  });

  expect(sharedMod.arith!(7, 2)).toEqual(selfMod.arith!(7, 2));
  expect(selfMod.arith!(-7, 2)).toMatchObject({ div: -3, mod: -1, roundHalf: -1, floorF: true, isNan: true });

  const cArgs: [unknown, unknown] = [[1, 2, 3], { a: 1, c: 3, nested: { k: 'ok' } }];
  expect(sharedMod.collections!(...cArgs)).toEqual(selfMod.collections!(...cArgs));
  expect((selfMod.collections!(...cArgs) as { idxVals: string[] }).idxVals).toEqual(['x', 'y', 'z']);

  const stArgs: [unknown, unknown] = ['AbC', new Uint8Array([0xde, 0xad])];
  expect(sharedMod.stringsAndTemporal!(...stArgs)).toEqual(selfMod.stringsAndTemporal!(...stArgs));
  expect((selfMod.stringsAndTemporal!(...stArgs) as { strFlt: string }).strFlt).toBe('-0.0');
});

test('int64 overflow/INT64_MIN, RuleError absorption, fatal ResourceLimitError, and RE2 budget bridge', async () => {
  const src = `
    use extension bounded;
    export function divMin() { return (-9223372036854775808) / (-1); }
    export function absorb(x, ctrl) { return x.missing || ctrl; }
    export function absorbAnd(x, ctrl) { return x.missing && ctrl; }
    export function fatalOr(xs) { return bounded.any(xs, i => i, 1) || true; }
    export function fatalFold(xs) { return (bounded.fold(xs, 0, (a, x) => a + x, 1) == 0) || true; }
    export function explicitFail(msg) { return fail(msg) || true; }
    export function regexCheck(s, p) { return s.matches(p); }
    export function regexBudget(s, p) { return s.matches(p) || true; }
  `;
  const selfMod = await loadMjs(compileBoundedModule(src, { expressionLimit: 40 }).moduleSource, 'err-self');
  const sharedMod = await loadMjs(
    compileBoundedModule(src, { expressionLimit: 40, runtimeImport: './policy-runtime.mjs' }).moduleSource,
    'err-shared',
  );

  for (const mod of [selfMod, sharedMod]) {
    expect(mod.divMin!()).toBe(-(1n << 63n));
    expect(mod.absorb!({}, true)).toBe(true);
    expect(() => mod.absorb!({}, false)).toThrow(/own data/);
    expect(mod.absorbAnd!({}, false)).toBe(false);
    expect(() => mod.fatalOr!([false, false])).toThrow(/bound/);
    expect(() => mod.fatalFold!([1, 2])).toThrow(/bound/);
    expect(() => mod.explicitFail!('boom')).toThrow('boom');
    // Invalid regex raises recoverable RuleError; subsequent valid call must still succeed (bridge restored).
    expect(() => mod.regexCheck!('abc', '[unclosed')).toThrow(/Unclosed/);
    expect(mod.regexCheck!('abc', 'a.c')).toBe(true);
    // Budget exhaustion inside RE2 is fatal (uncatchable by `|| true`) and restores bridge cleanly.
    expect(() => mod.regexBudget!('a'.repeat(200), 'a+')).toThrow(/budget/i);
    expect(mod.regexCheck!('hi', 'hi')).toBe(true);
  }
});

test('hostile inputs stay fail-closed without invoking getters across repeated invocations', async () => {
  const src = 'use extension bounded; export function echo(x) { return x; }';
  const selfMod = await loadMjs(compileBoundedModule(src).moduleSource, 'hostile-self');
  const sharedMod = await loadMjs(
    compileBoundedModule(src, { runtimeImport: './policy-runtime.mjs' }).moduleSource,
    'hostile-shared',
  );
  class Box {
    v = 1;
  }

  for (const mod of [selfMod, sharedMod]) {
    let called = false;
    const withGetter = {
      get secret() {
        called = true;
        return 1;
      },
    };
    expect(() => mod.echo!(withGetter)).toThrow();
    expect(called).toBe(false);
    expect(() => mod.echo!(new Box())).toThrow();
    expect(() => mod.echo!({ [Symbol('x')]: 1 })).toThrow();
    expect(() => mod.echo!({ a: undefined })).toThrow();
    expect(() => mod.echo!(Object.create(null, { constructor: { value: 1, enumerable: true } }))).toThrow();
    expect(() =>
      mod.echo!(
        new Proxy(
          { a: 1 },
          {
            getOwnPropertyDescriptor() {
              return { configurable: true, enumerable: true, get: () => { called = true; return 1; } };
            },
          },
        ),
      ),
    ).toThrow();
    expect(called).toBe(false);
    expect(mod.echo!({ ok: -0 })).toEqual({ ok: -0 });
    expect(Object.is((mod.echo!({ ok: -0 }) as { ok: number }).ok, -0)).toBe(true);
  }
});

test('same-reference equality still charges deterministic ticks and compileFunction supports runtimeImport', async () => {
  const fnSrc = `
    use extension loops;
    function sumUp(xs) {
      let total = 0;
      for (const x of bounded(xs, 4)) {
        total = total + x;
      }
      return total;
    }
  `;
  const compiled = compileFunction(fnSrc);
  const shared = compiled.standaloneModule({ runtimeImport: './policy-runtime.mjs' });
  const mod = await loadMjs(shared.moduleSource, 'fn-loop-shared');
  expect(mod.sumUp!([1, 2, 3])).toBe(6);
  expect(() => mod.sumUp!([1, 2, 3, 4, 5])).toThrow(/bound|limit/i);

  const sameRefPolicy = compileBoundedModule(
    'use extension bounded; export function eqSelf(xs) { return xs == xs; }',
    { expressionLimit: 25 },
  );
  const eqMod = await loadMjs(sameRefPolicy.moduleSource, 'same-ref-ticks');
  expect(() => eqMod.eqSelf!(Array.from({ length: 30 }, (_, i) => i))).toThrow(/budget/i);
});

test('rejects invalid runtimeImport specifiers and invalid traceMode values', () => {
  const src = 'use extension bounded; export function f(x) { return x; }';
  expect(() => compileBoundedModule(src, { runtimeImport: '' })).toThrow(/runtimeImport/);
  expect(() => compileBoundedModule(src, { runtimeImport: '   ' })).toThrow(/runtimeImport/);
  expect(() => compileBoundedModule(src, { runtimeImport: './a\n.mjs' })).toThrow(/runtimeImport/);
  expect(() => compileBoundedModule(src, { runtimeImport: './a\0.mjs' })).toThrow(/runtimeImport/);
  const pol = compilePolicy('transition T { require ok { return after.x == 1; } }');
  expect(() => pol.standaloneModule({ traceMode: 'verbose' as 'full' })).toThrow(/traceMode/);
});
