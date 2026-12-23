import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';
import {
  compileBoundedModule,
  compilePolicy,
  emitSharedRuntime,
  instantiateStandaloneModule,
  interpretModule,
} from '@pyric/rules/experimental/policy';

const GRID_COUNT = 20_000;
const EXPECTED_GRID_SHA256 = {
  sin: 'ce267f9f3fc606f2960410f0a41a5b0aa2b63d918360e6f8a1ec21240b903987',
  cos: '2ae97aeb69cea70bdad48d3586ae577661696c8da1ee10a051bc757a34ec2231',
  log1p: '59b32ac6dd669ec648dd0876cbcfdc76e234784d166d208e407b8201f2f69577',
};

const TRIG_SOURCE = `
use extension bounded;
export function sinOf(x) { return math.sin(x); }
export function cosOf(x) { return math.cos(x); }
export function log1pOf(x) { return math.log1p(x); }
export function literals() {
  return {
    'sinFloat': math.sin(0.5576500000000001),
    'cosFloat': math.cos(0.13707),
    'log1pFloat': math.log1p(0.42158),
    'sinInt': math.sin(1),
    'cosInt': math.cos(1),
    'log1pInt': math.log1p(2),
    'sinNegZero': math.sin(-0.0),
    'log1pNegZero': math.log1p(-0.0),
  };
}
`;

const dv = new DataView(new ArrayBuffer(8));
function toHex(value) {
  if (Number.isNaN(value)) return '7ff8000000000000';
  dv.setFloat64(0, value, false);
  return dv.getBigUint64(0, false).toString(16).padStart(16, '0');
}
function fromHex(hex) {
  dv.setBigUint64(0, BigInt(`0x${hex}`), false);
  return dv.getFloat64(0, false);
}

function gridSha256(fn) {
  const buf = Buffer.alloc(GRID_COUNT * 8);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; i < GRID_COUNT; i++) {
    const value = fn(i * 0.01237 + 0.001);
    if (Number.isNaN(value)) view.setBigUint64(i * 8, 0x7ff8000000000000n, false);
    else view.setFloat64(i * 8, value, false);
  }
  return createHash('sha256').update(buf).digest('hex');
}

function toDataUrl(source) {
  return `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
}

describe('@pyric/rules/experimental/policy portable math', () => {
  test('emits no host Math.sin/cos/log1p calls and matches pinned 20,000-input digests', () => {
    const compiled = compileBoundedModule(TRIG_SOURCE);
    const sharedRt = emitSharedRuntime();
    const shared = compileBoundedModule(TRIG_SOURCE, { runtimeImport: './policy-runtime.mjs' });
    for (const src of [compiled.moduleSource, sharedRt.moduleSource, shared.moduleSource]) {
      assert.equal(src.match(/\bMath\.(?:sin|cos|log1p)\b/)?.[0], undefined);
    }

    const mod = instantiateStandaloneModule(compiled.moduleSource);
    const interp = interpretModule(TRIG_SOURCE);
    assert.equal(gridSha256(mod.sinOf), EXPECTED_GRID_SHA256.sin);
    assert.equal(gridSha256(mod.cosOf), EXPECTED_GRID_SHA256.cos);
    assert.equal(gridSha256(mod.log1pOf), EXPECTED_GRID_SHA256.log1p);
    assert.equal(gridSha256(interp.sinOf), EXPECTED_GRID_SHA256.sin);
    assert.equal(gridSha256(interp.cosOf), EXPECTED_GRID_SHA256.cos);
    assert.equal(gridSha256(interp.log1pOf), EXPECTED_GRID_SHA256.log1p);
  });

  test('matches pinned IEEE-754 bits on literals, large angles, and transition checks', () => {
    const mod = instantiateStandaloneModule(compileBoundedModule(TRIG_SOURCE).moduleSource);
    const interp = interpretModule(TRIG_SOURCE);
    const mLit = mod.literals();
    const iLit = interp.literals();
    for (const key of Object.keys(mLit)) {
      assert.ok(Object.is(mLit[key], iLit[key]), `literal mismatch for ${key}`);
    }
    assert.equal(toHex(mLit.sinFloat), '3fe0ef27977cf8fb');
    assert.equal(toHex(mLit.cosFloat), '3fefb329fc75b29b');
    assert.equal(toHex(mLit.log1pFloat), '3fd68361d3901f8f');
    assert.equal(toHex(mLit.log1pInt), '3ff193ea7aad030b');
    assert.ok(Object.is(mLit.sinNegZero, -0));
    assert.ok(Object.is(mLit.log1pNegZero, -0));

    // 6381956970095103 * 2^797 (closest binary64 to a multiple of pi/2) and MAX_VALUE.
    const worst = fromHex('7506ac5b262ca1ff');
    assert.equal(toHex(mod.sinOf(worst)), '3ff0000000000000');
    assert.equal(toHex(mod.cosOf(worst)), 'bc214ae72e6ba22f');
    assert.equal(toHex(mod.log1pOf(worst)), '408266a4f98a7d3f');
    assert.equal(toHex(mod.sinOf(Number.MAX_VALUE)), '3f7452fc98b34e97');
    assert.equal(toHex(mod.cosOf(Number.MAX_VALUE)), 'bfefffe62ecfab75');
    assert.equal(toHex(mod.log1pOf(Number.MAX_VALUE)), '40862e42fefa39ef');

    const policy = compilePolicy(`
      use extension methods;
      transition CheckItem {
        require exactSin { return after.s == math.sin(before.x); }
        require exactLog { return after.l == math.log1p(before.n); }
      }
    `);
    const pMod = instantiateStandaloneModule(policy.standaloneModule().moduleSource);
    const tx = {
      before: { x: 0.5576500000000001, n: 2 },
      after: { s: fromHex('3fe0ef27977cf8fb'), l: fromHex('3ff193ea7aad030b') },
      input: {},
    };
    assert.deepEqual(policy.judge(tx), { ok: true });
    assert.deepEqual(pMod.judge(tx), { ok: true });
  });

  test('preserves IEEE-754 special values and parity across interpreter, standalone, and shared runtime', async () => {
    const mod = instantiateStandaloneModule(compileBoundedModule(TRIG_SOURCE).moduleSource);
    const interp = interpretModule(TRIG_SOURCE);
    const rtUrl = toDataUrl(emitSharedRuntime().moduleSource);
    const sharedSrc = compileBoundedModule(TRIG_SOURCE, { runtimeImport: rtUrl }).moduleSource;
    const shared = await import(toDataUrl(sharedSrc));

    const samples = [
      0, -0, Number.NaN, Infinity, -Infinity,
      -1, -2, fromHex('bfefffffffffffff'), fromHex('bff0000000000001'),
      Number.MIN_VALUE, -Number.MIN_VALUE, fromHex('000fffffffffffff'),
      1e-300, -1e-300, 1e-20, -1e-20,
      -Math.PI / 4, Math.PI / 4, -Math.PI / 2, Math.PI / 2, -Math.PI, Math.PI,
      524288, 1e6, 1e16, 1e100, -1e100, Number.MAX_VALUE, -Number.MAX_VALUE,
      9223372036854775807n, -9223372036854775808n,
    ];
    for (const x of samples) {
      for (const fn of ['sinOf', 'cosOf', 'log1pOf']) {
        const mv = mod[fn](x);
        assert.ok(Object.is(mv, interp[fn](x)), `${fn}(${String(x)}) interp mismatch`);
        assert.ok(Object.is(mv, shared[fn](x)), `${fn}(${String(x)}) shared mismatch`);
      }
    }

    assert.ok(Object.is(mod.sinOf(-0), -0));
    assert.ok(Object.is(mod.sinOf(0), 0));
    assert.ok(Number.isNaN(mod.sinOf(Number.NaN)));
    assert.ok(Number.isNaN(mod.sinOf(Infinity)));
    assert.ok(Number.isNaN(mod.sinOf(-Infinity)));
    assert.ok(Object.is(mod.cosOf(-0), 1));
    assert.ok(Object.is(mod.cosOf(0), 1));
    assert.ok(Number.isNaN(mod.cosOf(Number.NaN)));
    assert.ok(Number.isNaN(mod.cosOf(Infinity)));
    assert.ok(Number.isNaN(mod.cosOf(-Infinity)));
    assert.ok(Object.is(mod.log1pOf(-0), -0));
    assert.ok(Object.is(mod.log1pOf(0), 0));
    assert.ok(Object.is(mod.log1pOf(-1), -Infinity));
    assert.ok(Number.isNaN(mod.log1pOf(-2)));
    assert.ok(Object.is(mod.log1pOf(Infinity), Infinity));
    assert.ok(Number.isNaN(mod.log1pOf(-Infinity)));
    assert.ok(Number.isNaN(mod.log1pOf(Number.NaN)));
    assert.ok(Object.is(mod.sinOf(Number.MIN_VALUE), Number.MIN_VALUE));
    assert.ok(Object.is(mod.sinOf(-Number.MIN_VALUE), -Number.MIN_VALUE));
    assert.ok(Object.is(mod.cosOf(Number.MIN_VALUE), 1));
    assert.ok(Object.is(mod.log1pOf(Number.MIN_VALUE), Number.MIN_VALUE));
    assert.ok(Object.is(mod.log1pOf(-Number.MIN_VALUE), -Number.MIN_VALUE));
  });
});
