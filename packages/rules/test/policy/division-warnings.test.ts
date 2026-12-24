import { describe, expect, it } from 'bun:test';
import {
  checkPolicyIR,
  compileBoundedModule,
  compileFunction,
  compilePolicy,
  emitStandaloneModule,
  instantiateStandaloneModule,
  interpretModule,
  parsePolicyIR,
  provePolicy,
  type IRExpr,
  type IRProgram,
  type PolicyWarning,
  type PolicyWarningCode,
} from '../../src/policy/index.js';
import { collectPolicyWarnings } from '../../src/policy/warnings.js';

const MODULE_MESSAGE =
  'Division may truncate when both operands are whole numbers; wrap an operand in float() for decimal division or int() for integer division.';
const PURE_MESSAGE =
  'Division may truncate when both operands are whole numbers; use a float literal (such as + 0.0) for decimal division (float() and int() are only available in module policies).';

const STEP_SOURCE = `use extension bounded;
export function step(s) { return {'x': s.x + 0.5, 'share': s.x / s.parts}; }`;

function moduleWarnings(body: string, params = 's'): PolicyWarning[] {
  return compileBoundedModule(`use extension bounded;\nexport function f(${params}) { ${body} }`).warnings;
}

describe('AMBIGUOUS_DIVISION compile-time warning', () => {
  it('warns on the moving-value division repro with exact span and preserves runtime truncation', () => {
    const expectedCode: PolicyWarningCode = 'AMBIGUOUS_DIVISION';
    const expected: PolicyWarning[] = [
      {
        code: expectedCode,
        message: MODULE_MESSAGE,
        span: { line: 2, col: 64, location: '2:64' },
      },
    ];

    const checked = checkPolicyIR(parsePolicyIR(STEP_SOURCE, 'module'));
    expect(checked.warnings).toEqual(expected);
    expect(/^[\x00-\x7f]*$/.test(checked.warnings[0]!.message)).toBe(true);

    const compiled = compileBoundedModule(STEP_SOURCE);
    expect(compiled.warnings).toEqual(expected);
    expect(emitStandaloneModule(checked).warnings).toEqual(expected);

    const standalone = instantiateStandaloneModule(compiled.moduleSource);
    const interpreted = interpretModule(STEP_SOURCE);
    const standShares: unknown[] = [];
    const interpShares: unknown[] = [];
    for (let x = 6, i = 0; i < 4; i++) {
      const rs = standalone.step!({ x, parts: 4 }) as { x: number; share: number };
      const ri = interpreted.step!({ x, parts: 4 }) as { x: number; share: number };
      expect(rs).toEqual(ri);
      standShares.push(rs.share);
      interpShares.push(ri.share);
      x = rs.x;
    }
    expect(standShares).toEqual([1, 1.625, 1, 1.875]);
    expect(interpShares).toEqual([1, 1.625, 1, 1.875]);
  });

  it('warns on s.x / 4, 1 / 2, and basis-point sums while keeping exact integer cents and ok: true', () => {
    expect(moduleWarnings('return s.x / 4;').map((w) => w.code)).toEqual(['AMBIGUOUS_DIVISION']);
    expect(moduleWarnings('return 1 / 2;').map((w) => w.code)).toEqual(['AMBIGUOUS_DIVISION']);

    const feeModule = `use extension bounded;
export function fee(amount, bps) { return (amount * bps) / 10000; }`;
    const compiled = compileBoundedModule(feeModule);
    expect(compiled.warnings).toHaveLength(1);
    expect(compiled.warnings[0]?.code).toBe('AMBIGUOUS_DIVISION');
    const stand = instantiateStandaloneModule(compiled.moduleSource);
    const interp = interpretModule(feeModule);
    expect(stand.fee!(1999, 250)).toBe(49);
    expect(interp.fee!(1999, 250)).toBe(49);

    const report = provePolicy(feeModule, {
      scenarios: [{ name: 'truncates cents', functionName: 'fee', args: [1999, 250], expectValue: 49 }],
      fuzz: { seed: 11, cases: 16 },
    });
    expect(report.ok).toBe(true);
    expect(report.staticCheck.ok).toBe(true);
    expect(report.staticCheck.warnings).toEqual(compiled.warnings);

    const txSource = `use extension derive;
transition charge {
  derive {
    let subtotal = input.subtotal;
    let fee = (subtotal * before.feeBps) / 10000;
    return {'feeCents': fee};
  }
  require exactFee {
    return after.feeCents == derived.feeCents;
  }
}`;
    const policy = compilePolicy(txSource);
    expect(policy.ir.warnings).toHaveLength(1);
    expect(policy.ir.warnings[0]?.code).toBe('AMBIGUOUS_DIVISION');
    expect(policy.ir.warnings[0]?.message).toBe(PURE_MESSAGE);
    expect(policy.judge({ before: { feeBps: 250 }, after: { feeCents: 49 }, input: { subtotal: 1999 } })).toEqual({
      ok: true,
    });
    const txProof = provePolicy(txSource, { fuzz: { seed: 13, cases: 16 } });
    expect(txProof.ok).toBe(true);
    expect(txProof.staticCheck.warnings).toEqual([...policy.ir.warnings]);
  });

  it('silences division when either operand is a known float or explicit int() call', () => {
    const silenced = [
      'return s.x / 4.0;',
      'return s.x / 4.;',
      'return s.x / .5;',
      'return s.x / -2.0;',
      'return 0.0 / s.parts;',
      'return float(s.x) / s.parts;',
      'return s.x / float(s.parts);',
      'return (s.x + 0.0) / s.parts;',
      'return (s.x * 1.0) / s.parts;',
      'return (s.x / 4.0) / s.parts;',
      'return (s.x % 2.0) / s.parts;',
      'return int(s.x) / s.parts;',
      'return s.x / int(s.parts);',
      'return math.sqrt(s.x) / s.parts;',
      'return math.sin(s.x) / s.parts;',
      'return math.cos(s.x) / s.parts;',
      'return math.log1p(s.x) / s.parts;',
      'return math.floor(s.x) / s.parts;',
      'return math.ceil(s.x) / s.parts;',
      'return math.pow(s.x, 2) / s.parts;',
      'return math.abs(float(s.x)) / s.parts;',
      'return abs(float(s.x)) / s.parts;',
      'return sign(float(s.x)) / s.parts;',
      'return (s.flag ? 1.0 : float(s.x)) / s.parts;',
      'let f = float(s.x); return f / s.parts;',
      'let f = s.x + 0.0; return f / s.parts;',
    ];
    for (const body of silenced) {
      expect(moduleWarnings(body), body).toEqual([]);
    }

    expect(
      moduleWarnings('return int(subtotal * before.feeBps) / 10000;', 'subtotal, before'),
    ).toEqual([]);
  });

  it('still warns on non-float math calls, outer casts, and mixed-branch ternaries', () => {
    const warned = [
      'return math.round(s.x) / s.parts;',
      'return math.abs(s.x) / s.parts;',
      'return abs(s.x) / s.parts;',
      'return float(s.x / s.parts);',
      'return int(s.x / s.parts);',
      'let n = int(s.x); return n / s.parts;',
      'return (s.x / s.parts) / 2.0;',
      'return (s.flag ? 1.0 : s.x) / 2;',
    ];
    for (const body of warned) {
      expect(moduleWarnings(body), body).toHaveLength(1);
    }
  });

  it('walks derive, require, bounded callbacks, and for...of loops across all program kinds', () => {
    const tx = compilePolicy(`use extension derive;
use extension bounded;
function half(v) { return v / 2; }
transition split {
  derive {
    let q = input.total / input.count;
    return {'q': q};
  }
  require ok {
    let mapped = bounded.map(input.xs, x => x / 2, 4);
    let folded = bounded.fold(input.xs, 0, (acc, x) => { let f = x + 0.0; return acc + f / 2 + x / 3; }, 4);
    let joined = bounded.append([input.a / 2], [input.b / 3], 4);
    return after.q == derived.q && after.r == half(input.total) && after.m == mapped && after.f == folded && after.j == joined;
  }
}`);
    expect(tx.ir.warnings.map((w) => w.span?.line)).toEqual([3, 6, 10, 11, 12, 12]);
    expect(tx.ir.warnings[4]!.span!.col).toBeLessThan(tx.ir.warnings[5]!.span!.col);

    const fn = compileFunction('function ratio(s) { return s.x / s.parts; }');
    expect(fn.ir.warnings).toHaveLength(1);
    expect(fn.ir.warnings[0]?.message).toBe(PURE_MESSAGE);
    expect(compileFunction('function ratio(s) { return (s.x + 0.0) / s.parts; }').ir.warnings).toEqual([]);

    const guardLoop = compileFunction(`use extension loops;
function first(xs, d) {
  for (const x of bounded(xs, 4)) {
    if (x / d > 1) return x / 2;
  }
  return 0;
}`);
    expect(guardLoop.ir.warnings.map((w) => w.span?.line)).toEqual([4, 4]);
    expect(guardLoop.ir.warnings[0]!.span!.col).toBeLessThan(guardLoop.ir.warnings[1]!.span!.col);

    const updateLoop = compileFunction(`use extension loops;
function run(xs, d) {
  let acc = 0;
  for (const x of [1 / 2, 3]) {
    acc = acc + x / d;
  }
  return acc / 2;
}`);
    expect(updateLoop.ir.warnings.map((w) => w.span?.line)).toEqual([4, 5, 7]);

    // A float accumulator overwritten with an unknown value loses its known-float status.
    const clobberedLoop = compileFunction(`use extension loops;
function last(xs) {
  let acc = 0.0;
  for (const x of bounded(xs, 4)) {
    acc = x;
  }
  return acc / 2;
}`);
    expect(clobberedLoop.ir.warnings.map((w) => w.span?.line)).toEqual([7]);

    // A float accumulator preserved by float arithmetic stays known-float.
    const preservedLoop = compileFunction(`use extension loops;
function avg(xs, n) {
  let acc = 0.0;
  for (const x of bounded(xs, 4)) {
    acc = acc + x;
  }
  return acc / n;
}`);
    expect(preservedLoop.ir.warnings).toEqual([]);

    const modLoop = compileBoundedModule(`use extension bounded;
use extension loops;
export function sumHalf(xs) {
  let acc = 0;
  for (const x of bounded(xs, 4)) {
    acc = acc + x / 2;
  }
  return acc;
}`);
    expect(modLoop.warnings.map((w) => w.span?.line)).toEqual([6]);
  });

  it('does not silence when float or int is shadowed by a local binding or user function', () => {
    expect(moduleWarnings('let float = 1; return float(x) / 2;', 'x')).toHaveLength(1);
    expect(moduleWarnings('let int = 1; return int(x) / 2;', 'x')).toHaveLength(1);
    expect(moduleWarnings('let float = 3; return float / 2;', 'x')).toHaveLength(1);
    expect(moduleWarnings('let int = 3; return int / 2;', 'x')).toHaveLength(1);

    const shadowedFloatTx = compilePolicy(`
function float(x) { return x; }
transition t {
  require r { return float(before.a) / 2 == after.b; }
}`);
    expect(shadowedFloatTx.ir.warnings).toHaveLength(1);
    expect(shadowedFloatTx.judge({ before: { a: 3 }, after: { b: 1 }, input: {} })).toEqual({ ok: true });

    const shadowedIntTx = compilePolicy(`
function int(x) { return x; }
transition t {
  require r { return int(before.a) / 2 == after.b; }
}`);
    expect(shadowedIntTx.ir.warnings).toHaveLength(1);
  });

  it('orders warnings in source order, deduplicates shared nodes, and preserves slashStartsPath', () => {
    const chained = compileBoundedModule('use extension bounded;\nexport function f(a, b, c, d) { return (a / b) / (c / d); }');
    expect(chained.warnings).toHaveLength(3);
    const cols = chained.warnings.map((w) => w.span!.col);
    expect(cols).toEqual([43, 48, 53]);

    const tightIr = parsePolicyIR('use extension bounded;\nexport function f() { return [4/2, 4 / 2]; }', 'module');
    const elements = (tightIr.functions[0]!.body as Extract<IRExpr, { type: 'listLiteral' }>).elements;
    expect((elements[0] as Extract<IRExpr, { type: 'binaryOp' }>).slashStartsPath).toBe(true);
    expect((elements[1] as Extract<IRExpr, { type: 'binaryOp' }>).slashStartsPath).toBeUndefined();

    // Synthetic IR: shared node emits once without span; unary +2.0 counts as float; empty raw int warns.
    const sharedDiv: IRExpr = {
      type: 'binaryOp',
      op: '/',
      left: { type: 'identifier', name: 'x' },
      right: { type: 'literal', value: 4, raw: '' },
    };
    const plusFloatDiv: IRExpr = {
      type: 'binaryOp',
      op: '/',
      left: { type: 'identifier', name: 'x' },
      right: { type: 'unaryOp', op: '+', operand: { type: 'literal', value: 2, raw: '2.0' } },
    };
    const synthetic: IRProgram = {
      kind: 'module',
      extensions: ['bounded'],
      functions: [
        {
          name: 'f',
          parameters: ['x'],
          exported: true,
          lets: [],
          body: { type: 'listLiteral', elements: [sharedDiv, sharedDiv, plusFloatDiv] },
        },
      ],
    };
    expect(collectPolicyWarnings(synthetic)).toEqual([{ code: 'AMBIGUOUS_DIVISION', message: MODULE_MESSAGE }]);
  });

  it('keeps provePolicy JSON deterministic and omits staticCheck.warnings when empty', () => {
    const opts = { fuzz: { seed: 42, cases: 24 } };
    const first = provePolicy(STEP_SOURCE, opts);
    const second = provePolicy(STEP_SOURCE, opts);
    expect(first.ok).toBe(true);
    expect(first.staticCheck.warnings).toHaveLength(1);
    const serialized = JSON.stringify(first);
    expect(serialized).toBe(JSON.stringify(second));
    expect(JSON.parse(serialized).staticCheck.warnings).toEqual(first.staticCheck.warnings);

    const clean = provePolicy('use extension bounded;\nexport function f(s) { return float(s.x) / s.parts; }', {
      fuzz: { enabled: false },
    });
    expect(clean.ok).toBe(true);
    expect('warnings' in clean.staticCheck).toBe(false);

    const broken = provePolicy('use extension bounded;\nexport function f(s) { return ; }', {
      fuzz: { enabled: false },
    });
    expect(broken.ok).toBe(false);
    expect('warnings' in broken.staticCheck).toBe(false);
  });

  it('keeps float and int modulo parity between interpreter and standalone module', () => {
    const cases: Array<{ expr: string; expected: unknown }> = [
      { expr: '2.64 % 2.0', expected: 0.6400000000000001 },
      { expr: '2.64 % 2', expected: 0.6400000000000001 },
      { expr: '5 % 2.0', expected: 1 },
      { expr: '-2.64 % 2.0', expected: -0.6400000000000001 },
      { expr: '2.0 % 0.0', expected: Number.NaN },
      { expr: '2.0 % 0', expected: Number.NaN },
      { expr: '2 % 0.0', expected: Number.NaN },
      { expr: '5 % 2', expected: 1 },
      { expr: '(2.64 % 2) is float', expected: true },
      { expr: '(math.floor(3.7) % 2) is float', expected: true },
      { expr: '(5 % 2) is int', expected: true },
    ];
    for (const { expr, expected } of cases) {
      const src = `use extension bounded;\nexport function m() { return ${expr}; }`;
      const stand = instantiateStandaloneModule(compileBoundedModule(src).moduleSource);
      const interp = interpretModule(src);
      const sv = stand.m!();
      const iv = interp.m!();
      expect(Object.is(sv, iv), expr).toBe(true);
      expect(Object.is(sv, expected), expr).toBe(true);
    }

    const intZero = 'use extension bounded;\nexport function m() { return 2 % 0; }';
    expect(() => instantiateStandaloneModule(compileBoundedModule(intZero).moduleSource).m!()).toThrow(
      /Divide by zero error\./,
    );
    expect(() => interpretModule(intZero).m!()).toThrow(/Divide by zero error\./);
  });
});
