import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { estimateIRExprUnits } from '../../src/policy/diagnostics.js';
import { collectModuleShapes } from '../../src/policy/emit-shapes.js';
import { createPolicyContext, evalBoundedOp, type Scope } from '../../src/policy/eval-ir.js';
import { inferPolicyFuzzHints } from '../../src/policy/fuzz-infer.js';
import {
  checkPolicyIR,
  collectBoundedOps,
  compileBoundedModule,
  compileFunction,
  compilePolicy,
  emitSharedRuntime,
  instantiateStandaloneModule,
  interpretModule,
  irChildren,
  isPureRulesExpr,
  parsePolicyIR,
  provePolicy,
  type BoundedOpCostDetail,
  type DiagnosticsMode,
  type IRBoundedUnaryOp,
  type Transition,
  type Verdict,
} from '../../src/policy/index.js';

type Mod = Record<string, (...args: unknown[]) => unknown>;

interface TempHolder {
  dir: string;
  files: string[];
}

let holder: TempHolder | undefined;
let modSeq = 0;

function ensureTempHolder(): TempHolder {
  if (holder) return holder;
  const dir = mkdtempSync(join(tmpdir(), 'pyric-unary-arrow-let-'));
  const rtFile = join(dir, 'policy-runtime.mjs');
  writeFileSync(rtFile, emitSharedRuntime().moduleSource, 'utf8');
  holder = { dir, files: [rtFile] };
  return holder;
}

async function importTempModule(moduleSource: string): Promise<Mod> {
  const current = ensureTempHolder();
  const file = join(current.dir, `mod-${modSeq++}.mjs`);
  writeFileSync(file, moduleSource, 'utf8');
  current.files.push(file);
  return (await import(pathToFileURL(file).href)) as Mod;
}

afterAll(() => {
  if (!holder) return;
  for (const file of holder.files) unlinkSync(file);
  rmdirSync(holder.dir);
});

async function loadAll(source: string): Promise<Array<[string, Mod]>> {
  const interp = interpretModule(source);
  const standaloneCompiled = compileBoundedModule(source);
  const standalone = instantiateStandaloneModule(standaloneCompiled.moduleSource) as Mod;
  const standaloneEsm = await importTempModule(standaloneCompiled.moduleSource);
  const sharedCompiled = compileBoundedModule(source, { runtimeImport: './policy-runtime.mjs' });
  const sharedEsm = await importTempModule(sharedCompiled.moduleSource);
  return [
    ['interpreter', interp],
    ['standalone', standalone],
    ['standalone-esm', standaloneEsm],
    ['shared-esm', sharedEsm],
  ];
}

async function loadEmittedPair(source: string, diagnostics: DiagnosticsMode): Promise<Array<[string, Mod]>> {
  const standaloneCompiled = compileBoundedModule(source, { diagnostics });
  const sharedCompiled = compileBoundedModule(source, {
    runtimeImport: './policy-runtime.mjs',
    diagnostics,
  });
  return [
    ['standalone', instantiateStandaloneModule(standaloneCompiled.moduleSource) as Mod],
    ['shared-esm', await importTempModule(sharedCompiled.moduleSource)],
  ];
}

function captureError(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    if (err instanceof Error) return err;
    throw new Error(`Expected Error, got ${String(err)}`);
  }
  throw new Error('Expected call to throw');
}

function locOfSubstring(source: string, needle: string, offset = 0): { line: number; col: number } {
  const idx = source.indexOf(needle);
  if (idx < 0) throw new Error(`Missing substring: ${needle}`);
  const target = idx + offset;
  let line = 1;
  let col = 1;
  for (let i = 0; i < target; i++) {
    if (source[i] === '\n') {
      line++;
      col = 1;
    } else {
      col++;
    }
  }
  return { line, col };
}

describe('unary bounded arrow let blocks', () => {
  test('evaluates all six unary ops with parity across interpreter, standalone, and shared runtime', async () => {
    const source = [
      'use extension bounded;',
      'export function mapOne(l) {',
      '  return bounded.map(l, x => { let q = x * 2; return q + 1; }, 8);',
      '}',
      'export function mapReturnOnly(l) {',
      '  return bounded.map(l, x => { /* no lets */ return x + 10; }, 8);',
      '}',
      'export function mapReuse(items, idxs) {',
      '  return bounded.map(idxs, i => {',
      '    // Reuse one indexed lookup across two fields.',
      '    let entry = items[(i + 1) % 3];',
      '    let doubled = entry.v * 2;',
      "    return {'k': entry.k, 'v': doubled, 'next': doubled + 1};",
      '  }, 8);',
      '}',
      'export function selectOp(l) {',
      '  return bounded.select(l, x => { let q = x * 2; let ok = q >= 6; return ok; }, 8);',
      '}',
      'export function anyOp(l) {',
      '  return bounded.any(l, x => { let q = x * x; return q == 9; }, 8);',
      '}',
      'export function allOp(l) {',
      '  return bounded.all(l, x => { let q = x + 1; return q > 0; }, 8);',
      '}',
      'export function countOp(l) {',
      '  return bounded.count(l, x => { let q = x * 3; return q % 2 == 0; }, 8);',
      '}',
      'export function flatMapOp(l) {',
      '  return bounded.flatMap(l, x => { let q = x * 2; let extra = when(q > 4, q + 1); return bounded.append([q], extra, 2); }, 8);',
      '}',
      'export function nestedTemps(rows, flag) {',
      '  return {',
      "    'first': 1,",
      "    'grid': bounded.map(rows, row => {",
      "      let m = {'items': bounded.map(row, y => { let n = {'b': y + 1}; return n; }, 4), 'tag': 'ok'};",
      "      let other = {'c': m.items.size()};",
      "      return {'m': m, 'c': other.c};",
      '    }, 4),',
      "    'gate': flag && bounded.any(rows, row => { let ok = (row.size() > 0) && (row.size() < 4); return ok; }, 4),",
      "    'last': 2,",
      '  };',
      '}',
      'export function fastPathLets(l) {',
      '  return bounded.map(l, x => { let f = 1.5; let b = true; return !b ? 0.0 : f + 2.5 + float(x); }, 4);',
      '}',
      'export function jsKeywordNames(l) {',
      '  return bounded.map(l, x => { let const = x + 1; let class = const * 2; let default = class + 3; let __proto__ = default; return __proto__; }, 4);',
      '}',
    ].join('\n');

    const engines = await loadAll(source);
    const items = [
      { k: 'a', v: 1 },
      { k: 'b', v: 2 },
      { k: 'c', v: 3 },
    ];
    for (const [label, mod] of engines) {
      expect(mod.mapOne!([1]), label).toEqual([3]);
      expect(mod.mapOne!([1, 2, 3]), label).toEqual([3, 5, 7]);
      expect(mod.mapOne!([]), label).toEqual([]);
      expect(mod.mapReturnOnly!([2, 5]), label).toEqual([12, 15]);
      expect(mod.mapReuse!(items, [0, 2]), label).toEqual([
        { k: 'b', v: 4, next: 5 },
        { k: 'a', v: 2, next: 3 },
      ]);
      expect(mod.selectOp!([1, 2, 3, 4]), label).toEqual([3, 4]);
      expect(mod.anyOp!([1, 2, 3]), label).toBe(true);
      expect(mod.anyOp!([1, 2, 4]), label).toBe(false);
      expect(mod.allOp!([0, 1, 2]), label).toBe(true);
      expect(mod.allOp!([0, -1, 2]), label).toBe(false);
      expect(mod.countOp!([1, 2, 3, 4]), label).toBe(2);
      expect(mod.flatMapOp!([1, 3]), label).toEqual([2, 6, 7]);
      expect(mod.nestedTemps!([[10, 20], []], true), label).toEqual({
        first: 1,
        grid: [
          { m: { items: [{ b: 11 }, { b: 21 }], tag: 'ok' }, c: 2 },
          { m: { items: [], tag: 'ok' }, c: 0 },
        ],
        gate: true,
        last: 2,
      });
      expect(mod.fastPathLets!([1, 2]), label).toEqual([5, 6]);
      expect(mod.jsKeywordNames!([1]), label).toEqual([7]);
    }

    // Expression-bodied and return-only arrows keep the unwrapped JS arrow body.
    const exprOnly = compileBoundedModule('use extension bounded;\nexport function f(l) { return bounded.map(l, x => x + 1, 8); }');
    const retOnly = compileBoundedModule('use extension bounded;\nexport function f(l) { return bounded.map(l, x => { return x + 1; }, 8); }');
    expect(exprOnly.moduleSource).toBe(retOnly.moduleSource);
    expect(exprOnly.moduleSource).toContain('$.traverse("map",v0,v1 => fAdd(v1,1n),8)');
  });

  test('keeps map-literal arrow bodies and postfix/comparison map expressions intact', async () => {
    const source = [
      'use extension bounded;',
      'export function maps(l) {',
      '  return {',
      "    'single': bounded.map(l, x => {'a': x}, 8),",
      '    "double": bounded.map(l, x => {"a": x}, 8),',
      "    'empty': bounded.map(l, x => {}, 8),",
      "    'ident': bounded.map(l, x => {a: x}, 8),",
      "    'trailing': bounded.map(l, x => {'a': x,}, 8),",
      "    'quotedKw': bounded.map(l, x => {'let': x, 'return': x + 1}, 8),",
      "    'prefixed': bounded.map(l, x => {letter: x, returned: x + 1}, 8),",
      "    'commented': bounded.map(l, x => { /* map */ 'a': x }, 8),",
      "    'dot': bounded.map(l, x => {'a': x}.a, 8),",
      "    'bracket': bounded.map(l, x => {'a': x}['a'], 8),",
      "    'selected': bounded.select(l, x => {'a': x} == {'a': 2}, 8),",
      "    'anyEq': bounded.any(l, x => {'a': x} == {'a': 2}, 8),",
      '  };',
      '}',
    ].join('\n');

    for (const [label, mod] of await loadAll(source)) {
      expect(mod.maps!([1, 2]), label).toEqual({
        single: [{ a: 1 }, { a: 2 }],
        double: [{ a: 1 }, { a: 2 }],
        empty: [{}, {}],
        ident: [{ a: 1 }, { a: 2 }],
        trailing: [{ a: 1 }, { a: 2 }],
        quotedKw: [{ let: 1, return: 2 }, { let: 2, return: 3 }],
        prefixed: [{ letter: 1, returned: 2 }, { letter: 2, returned: 3 }],
        commented: [{ a: 1 }, { a: 2 }],
        dot: [1, 2],
        bracket: [1, 2],
        selected: [2],
        anyEq: true,
      });
    }
  });

  test('enforces lexical scoping, namespace shadowing, bounded diagnostics, and syntax errors', async () => {
    const scopeErrors: Array<[string, RegExp]> = [
      ['export function f(l) { let out = bounded.map(l, x => { let q = x * 2; return q + 1; }, 8); return q; }', /Undeclared binding: q/],
      ['export function f(l) { return [bounded.map(l, x => { let q = x; return q; }, 8), q]; }', /Undeclared binding: q/],
      ['export function f(l) { return [bounded.map(l, x => { let q = x; return q; }, 8), bounded.map(l, y => q, 8)]; }', /Undeclared binding: q/],
      ['export function f(l) { return bounded.map(l, x => { let q = q + 1; return q; }, 8); }', /Undeclared binding: q/],
      ['export function f(l) { return bounded.map(l, x => { let a = b; let b = 1; return a; }, 8); }', /Undeclared binding: b/],
      ['export function f(l) { let q = 1; return bounded.map(l, x => { let q = x; return q; }, 8); }', /Duplicate binding: q/],
      ['export function f(l, q) { return bounded.select(l, x => { let q = x; return q > 0; }, 8); }', /Duplicate binding: q/],
      ['export function f(l) { return bounded.any(l, x => { let x = 1; return x > 0; }, 8); }', /Duplicate binding: x/],
      ['export function f(l) { return bounded.all(l, x => { let q = 1; let q = 2; return q > 0; }, 8); }', /Duplicate binding: q/],
      ['export function f(l) { return bounded.map(l, x => { let q = 1; return bounded.count(x, y => { let q = 2; return y == q; }, 4); }, 4); }', /Duplicate binding: q/],
      ['export function f(l) { return bounded.map(l, x => { let q = x * 2; }, 8); }', /Expected "return" or "let"/],
      ['export function f(l) { return bounded.map(l, x => { let q = x * 2 return q; }, 8); }', /Expected/],
      ['export function f(l) { return bounded.map(l, x => { return x; let q = 1; }, 8); }', /Expected "}"/],
      ['export function f(l) { return bounded.map(l, (x) => { return x; }, 8); }', /Expected/],
    ];
    for (const [body, pattern] of scopeErrors) {
      const src = `use extension bounded;\n${body}`;
      expect(() => compileBoundedModule(src), body).toThrow(pattern);
      expect(() => interpretModule(src), body).toThrow(pattern);
    }

    expect(() =>
      compileFunction('use extension bounded;\nfunction f(l) { let a = bounded.map(l, x => { let q = x; return q; }, 4); return q; }'),
    ).toThrow(/Undeclared binding: q/);
    expect(() =>
      compilePolicy('use extension bounded;\ntransition t { require r { let a = bounded.map(input.xs, x => { let q = x; return q; }, 4); return q == 1; } }'),
    ).toThrow(/Undeclared binding: q/);
    expect(() =>
      compilePolicy('use extension bounded;\nuse extension derive;\ntransition t { derive { return {\'n\': 1}; } require r { return bounded.all(input.xs, x => { let derived = x; return derived > 0; }, 4); } }'),
    ).toThrow(/Duplicate binding: derived/);
    for (const root of ['before', 'after', 'input']) {
      expect(() =>
        compilePolicy(`use extension bounded;\ntransition t { require r { return bounded.all(input.xs, x => { let ${root} = x; return ${root} > 0; }, 4); } }`),
      ).toThrow(new RegExp(`Duplicate binding: ${root}`));
    }

    // Sibling reuse, later outer reuse, and block-local namespace shadowing.
    const reuseSrc = [
      'use extension bounded;',
      'export function scoped(l) {',
      '  let a = bounded.map(l, x => { let q = x * 2; return q; }, 8);',
      '  let b = bounded.map(l, x => { let q = x + 5; return q; }, 8);',
      "  let m = bounded.map(l, x => { let math = {'v': x}; return math.size(); }, 8);",
      '  let s = bounded.map(l, x => { let bounded = [x, x]; return bounded.size(); }, 8);',
      '  let q = math.abs(-9);',
      "  return {'a': a, 'b': b, 'm': m, 's': s, 'q': q};",
      '}',
    ].join('\n');
    for (const [label, mod] of await loadAll(reuseSrc)) {
      expect(mod.scoped!([1, 2]), label).toEqual({ a: [2, 4], b: [6, 7], m: [1, 1], s: [2, 2], q: 9 });
    }

    // Direct evalBoundedOp never mutates the caller scope.
    const parsed = parsePolicyIR('use extension bounded;\nexport function f(l) { return bounded.map(l, x => { let q = x * 2; return q + 1; }, 8); }', 'module');
    const op = parsed.functions[0]!.body as IRBoundedUnaryOp;
    const callerScope: Scope = Object.assign(Object.create(null), { l: [1n, 2n] });
    const ctx = createPolicyContext(1024, undefined, true);
    expect((evalBoundedOp(op, ctx, callerScope) as unknown[]).map(Number)).toEqual([3, 5]);
    expect(Object.keys(callerScope)).toEqual(['l']);

    // Unknown bounded.* diagnostics inside and after unary arrow blocks.
    const unknownInLet = 'use extension bounded;\nexport function f(xs) { return bounded.map(xs, l => { let q = bounded.filter(l, x => x < 2, 4); return q; }, 8); }';
    const inLetLoc = locOfSubstring(unknownInLet, 'bounded.filter', 'bounded.'.length);
    expect(captureError(() => compileBoundedModule(unknownInLet)).message).toBe(
      `Line ${inLetLoc.line}, col ${inLetLoc.col}: Unknown bounded.filter operation; did you mean bounded.select?`,
    );
    const shadowedInLet = 'use extension bounded;\nexport function f(xs) { return bounded.map(xs, x => { let bounded = x; return bounded.removeAll([1], ); }, 8); }';
    expect(captureError(() => compileBoundedModule(shadowedInLet)).message).not.toContain('Unknown bounded.');
    const shadowedParam = 'use extension bounded;\nexport function f(xs) { return bounded.map(xs, bounded => { let q = [1, 2]; return bounded.removeAll([2], ); }, 8); }';
    expect(captureError(() => compileBoundedModule(shadowedParam)).message).not.toContain('Unknown bounded.');
    const afterShadow = 'use extension bounded;\nexport function f(xs) { let a = bounded.map(xs, x => { let bounded = [x]; return bounded.size(); }, 8); return bounded.filter(a, y => y > 0, 8); }';
    const afterLoc = locOfSubstring(afterShadow, 'bounded.filter', 'bounded.'.length);
    expect(captureError(() => compileBoundedModule(afterShadow)).message).toBe(
      `Line ${afterLoc.line}, col ${afterLoc.col}: Unknown bounded.filter operation; did you mean bounded.select?`,
    );
  });

  test('preserves recoverable error absorption, fatal limits, and source-location diagnostics', async () => {
    const source = [
      'use extension bounded;',
      'export function unusedErr(l) {',
      '  return bounded.map(l, x => { let bad = int(1) / 0; let miss = x.absent; return x.v; }, 4);',
      '}',
      'export function innerAbsorb(l) {',
      '  return bounded.map(l, x => { let bad = int(1) / 0; return [((bad == 1) || true), ((bad == 1) && false)]; }, 4);',
      '}',
      'export function returnErr(l) {',
      '  return bounded.map(l, x => { let bad = int(10) / x; return bad; }, 4);',
      '}',
      'export function anyAbsorb(l) {',
      '  return bounded.any(l, x => { let q = int(10) / x; return q == 5; }, 4);',
      '}',
      'export function allAbsorb(l) {',
      '  return bounded.all(l, x => { let q = int(10) / x; return q == 99; }, 4);',
      '}',
      'export function selectErr(l) {',
      '  return bounded.select(l, x => { let q = int(10) / x; return q == 5; }, 4);',
      '}',
      'export function countErr(l) {',
      '  return bounded.count(l, x => { let q = int(10) / x; return q == 5; }, 4);',
      '}',
      'export function flatMapErr(l) {',
      '  return bounded.flatMap(l, x => { let q = int(10) / x; return [q]; }, 4);',
      '}',
      'export function badPredAbsorb(l) {',
      '  return bounded.any(l, x => { let q = x; return q; }, 4) || true;',
      '}',
      'export function badFlatAbsorb(l) {',
      '  return (bounded.flatMap(l, x => { let q = x; return q; }, 4).size() >= 0) || true;',
      '}',
      'export function fatalUnusedAny(rows) {',
      '  return bounded.any(rows, row => { let inner = bounded.map(row, y => y, 1); return row.size() == 1; }, 4) || true;',
      '}',
      'export function fatalUnusedAll(rows) {',
      '  return bounded.all(rows, row => { let inner = bounded.map(row, y => y, 1); return true; }, 4) && false;',
      '}',
      'export function fatalRange(l) {',
      '  return bounded.map(l, x => { let big = range(300); return x; }, 4);',
      '}',
      'export function explicitFail(l) {',
      "  return bounded.any(l, x => { let stop = fail('boom'); return true; }, 4) || true;",
      '}',
    ].join('\n');

    for (const [label, mod] of await loadAll(source)) {
      expect(mod.unusedErr!([{ v: 7 }]), label).toEqual([7]);
      expect(mod.innerAbsorb!([1]), label).toEqual([[true, false]]);
      expect(() => mod.returnErr!([0, 2]), label).toThrow(/zero/i);
      expect(mod.anyAbsorb!([0, 2]), label).toBe(true);
      expect(() => mod.anyAbsorb!([0, 5]), label).toThrow(/zero/i);
      expect(mod.allAbsorb!([0, 2]), label).toBe(false);
      expect(() => mod.allAbsorb!([0]), label).toThrow(/zero/i);
      expect(() => mod.selectErr!([0, 2]), label).toThrow(/zero/i);
      expect(() => mod.countErr!([0, 2]), label).toThrow(/zero/i);
      expect(() => mod.flatMapErr!([0, 2]), label).toThrow(/zero/i);
      expect(mod.badPredAbsorb!([1]), label).toBe(true);
      expect(mod.badFlatAbsorb!([1]), label).toBe(true);
      expect(captureError(() => mod.fatalUnusedAny!([[1, 2]])).constructor.name, label).toBe('ResourceLimitError');
      expect(mod.fatalUnusedAny!([[1], [1, 2]]), label).toBe(true);
      expect(captureError(() => mod.fatalUnusedAll!([[1, 2]])).constructor.name, label).toBe('ResourceLimitError');
      expect(mod.fatalRange!([]), label).toEqual([]);
      expect(captureError(() => mod.fatalRange!([1])).constructor.name, label).toBe('ResourceLimitError');
      expect(captureError(() => mod.explicitFail!([1])).message, label).toBe('boom');
    }

    const locatedSrc = [
      'use extension bounded;',
      'export function readScore(items) {',
      '  return bounded.map(items, item => {',
      '    let val = item.score;',
      '    return val + 1;',
      '  }, 4);',
      '}',
      'export function ignoreMissing(items) {',
      '  return bounded.map(items, item => {',
      '    let val = item.score;',
      '    return 42;',
      '  }, 4);',
      '}',
    ].join('\n');
    for (const [label, mod] of await loadEmittedPair(locatedSrc, 'source')) {
      expect(captureError(() => mod.readScore!([{}])).message, label).toBe(
        'Missing own data value: score (at line 4, col 15)',
      );
      expect(mod.ignoreMissing!([{}]), label).toEqual([42]);
    }
  });

  test('propagates unary arrow lets through IR traversal, checks, shapes, cost, warnings, and fuzzing', async () => {
    const irSrc = [
      'use extension bounded;',
      'export function expr(l) { return bounded.map(l, x => x + 1, 8); }',
      'export function ret(l) { return bounded.map(l, x => { return x + 1; }, 8); }',
      'export function block(l) { return bounded.map(l, x => { let q = x * 2; return q + 1; }, 8); }',
      'export function nested(rows) { return bounded.map(rows, row => { let inner = bounded.select(row, y => y > 0, 4); return inner; }, 2); }',
    ].join('\n');
    const ir = parsePolicyIR(irSrc, 'module');
    expect((ir.functions[0]!.body as IRBoundedUnaryOp).lets).toEqual([]);
    expect((ir.functions[1]!.body as IRBoundedUnaryOp).lets).toEqual([]);
    const blockOp = ir.functions[2]!.body as IRBoundedUnaryOp;
    expect(blockOp.lets.map((b) => b.name)).toEqual(['q']);
    expect(irChildren(blockOp)).toEqual([blockOp.list, blockOp.lets[0]!.value, blockOp.body]);
    expect(isPureRulesExpr(blockOp)).toBe(false);
    const nestedOp = ir.functions[3]!.body as IRBoundedUnaryOp;
    expect(collectBoundedOps(nestedOp)).toEqual(['map', 'select']);

    // Cost estimation includes unary let bindings and nested bounded ops inside them.
    const blockCosts: BoundedOpCostDetail[] = [];
    expect(estimateIRExprUnits(blockOp, blockCosts)).toBe(65);
    expect(blockCosts).toEqual([{ op: 'bounded.map', limit: 8, estimatedWorstCaseUnits: 65 }]);
    const nestedCosts: BoundedOpCostDetail[] = [];
    expect(estimateIRExprUnits(nestedOp, nestedCosts)).toBe(41);
    expect(nestedCosts).toEqual([
      { op: 'bounded.select', limit: 4, estimatedWorstCaseUnits: 17 },
      { op: 'bounded.map', limit: 2, estimatedWorstCaseUnits: 41 },
    ]);

    // int64 literal bounds and call-graph DAG checks inside unused unary arrow lets.
    expect(() =>
      compileBoundedModule('use extension bounded;\nexport function f(l) { return bounded.map(l, x => { let bad = 9223372036854775808; return x; }, 4); }'),
    ).toThrow(/Invalid number literal 9223372036854775808/);
    expect(() =>
      compileBoundedModule('use extension bounded;\nexport function f(l) { return bounded.map(l, x => { let ok = -9223372036854775808; return ok; }, 4); }'),
    ).not.toThrow();
    const dag = checkPolicyIR(
      parsePolicyIR('use extension bounded;\nfunction helper(v) { return v + 1; }\nexport function top(l) { return bounded.map(l, x => { let q = helper(x); return q; }, 4); }', 'module'),
    );
    expect(dag.topoOrder).toEqual(['helper', 'top']);
    expect(() =>
      compileBoundedModule('use extension bounded;\nexport function f(l) { return bounded.map(l, x => { let q = f(l); return x; }, 4); }'),
    ).toThrow(/Recursive calls/);

    // Static 20-key record shapes declared inside a unary arrow let are registered.
    const keys = Array.from({ length: 20 }, (_, i) => `k${i}`);
    const fields = keys.map((k, i) => `'${k}': x + ${i}`).join(', ');
    const shapeSrc = `use extension bounded;\nexport function f(l) { return bounded.map(l, x => { let rec = {${fields}}; return rec; }, 4); }`;
    expect(collectModuleShapes(checkPolicyIR(parsePolicyIR(shapeSrc, 'module'))).size).toBe(1);
    expect(compileBoundedModule(shapeSrc).moduleSource).toContain('new _S0(');
    const expectedRec = Object.fromEntries(keys.map((k, i) => [k, 10 + i]));
    for (const [label, mod] of await loadAll(shapeSrc)) {
      expect(mod.f!([10]), label).toEqual([expectedRec]);
    }

    // Warnings: AMBIGUOUS_DIVISION and BOUNDED_LIMIT_TOO_SMALL inside and across unary arrow lets.
    const warnSrc = [
      'use extension bounded;',
      'export function f(a, n) {',
      '  let r1 = bounded.map(a, x => { let fl = x + 0.0; return fl / 2; }, 4);',
      '  let r2 = bounded.map(a, x => { let q = x / 2; return q; }, 4);',
      '  let fl = n;',
      '  let r3 = fl / 2;',
      '  let r4 = bounded.map(a, x => { let p = [x, x]; return bounded.append(p, [1], 2); }, 4);',
      '  let r5 = bounded.concat([bounded.flatMap(a, x => { let parts = [[x], [x]]; return bounded.concat(parts, 4); }, 3), [1]], 6);',
      "  return {'r1': r1, 'r2': r2, 'r3': r3, 'r4': r4, 'r5': r5};",
      '}',
    ].join('\n');
    const warnings = compileBoundedModule(warnSrc).warnings;
    expect(warnings.map((w) => [w.code, w.span?.line])).toEqual([
      ['AMBIGUOUS_DIVISION', 4],
      ['AMBIGUOUS_DIVISION', 6],
      ['BOUNDED_LIMIT_TOO_SMALL', 7],
      ['BOUNDED_LIMIT_TOO_SMALL', 8],
    ]);
    expect(warnings[3]!.message).toBe("bounded.concat limit 6 is smaller than the sum of its parts' known limits (7).");

    // Transition reads, usesDerived, profile restrictions, function placement, fuzz hints, and provePolicy.
    const txSrc = [
      'use extension bounded;',
      'use extension derive;',
      'transition checkItems {',
      '  derive {',
      '    let scaled = bounded.map(input.items, it => { let q = it.qty * 2; return q; }, 4);',
      "    return {'scaled': scaled, 'minQty': 1};",
      '  }',
      '  require positive {',
      '    return bounded.all(input.items, it => { let q = it.qty; let floor = derived.minQty; return q >= floor && q > 0; }, 4);',
      '  }',
      '  require ownerSame {',
      '    return after.owner == before.owner;',
      '  }',
      '}',
    ].join('\n');
    const checkedTx = checkPolicyIR(parsePolicyIR(txSrc, 'transition'));
    expect(checkedTx.usesDerived.has('positive')).toBe(true);
    expect(checkedTx.reads.get('positive')?.has('derived.minQty')).toBe(true);
    const hints = inferPolicyFuzzHints(checkedTx);
    const qtyShape = hints.transitionRoots.input.fields.get('items')?.item?.fields.get('qty');
    expect(qtyShape?.kinds.has('int')).toBe(true);
    expect(qtyShape?.literals.has(0)).toBe(true);

    const policy = compilePolicy(txSrc);
    const txMod = instantiateStandaloneModule(policy.standaloneModule().moduleSource) as {
      judge: (t: Transition) => Verdict;
      derive: (t: Pick<Transition, 'before' | 'input'>) => Record<string, unknown>;
    };
    const okTx: Transition = { before: { owner: 'u1' }, after: { owner: 'u1' }, input: { items: [{ qty: 2 }] } };
    const badTx: Transition = { before: { owner: 'u1' }, after: { owner: 'u1' }, input: { items: [{ qty: 0 }] } };
    expect(policy.judge(okTx)).toEqual({ ok: true });
    expect(txMod.judge(okTx)).toEqual({ ok: true });
    expect((policy.derive(okTx).scaled as unknown[]).map(Number)).toEqual([4]);
    expect(txMod.derive(okTx)).toEqual({ scaled: [4], minQty: 1 });
    expect(policy.judge(badTx).ok).toBe(false);
    expect(txMod.judge(badTx).ok).toBe(false);

    const proof = provePolicy(txSrc, {
      firestore: { 'before.owner': 'resource.data.owner', 'after.owner': 'request.resource.data.owner' },
      verifySplit: true,
      scenarios: [
        { name: 'allow positive', transition: okTx, expectOk: true },
        { name: 'deny zero qty', transition: badTx, expectOk: false, expectRequirement: 'positive' },
      ],
      fuzz: { seed: 1337, cases: 48, includeAdversarial: true },
    });
    expect(proof.ok).toBe(true);
    expect(proof.fuzz.divergences).toEqual([]);

    expect(() =>
      compilePolicy("use extension bounded;\ntransition t { require r { return bounded.all(input.xs, x => { let w = when(true, x); return true; }, 4); } }"),
    ).toThrow(/when\(\).*cannot be lowered/);
    expect(() =>
      compilePolicy("use extension bounded;\ntransition t { require r { return bounded.all(input.xs, x => { let w = with(x, {'a': 1}); return true; }, 4); } }"),
    ).toThrow(/with\(\).*cannot be lowered/);
    expect(() =>
      compilePolicy('use extension bounded;\ntransition t { require r { return bounded.all(input.xs, x => { let v = x[0]; return true; }, 4); } }'),
    ).toThrow(/bracketAccess is outside/);

    const fn = compileFunction('use extension bounded;\nfunction f(l) { return bounded.map(l, x => { let q = x * 2; return q + 1; }, 8); }');
    expect((fn([1]) as unknown[]).map(Number)).toEqual([3]);
    expect(fn.placement().cost.boundedOps).toEqual([{ op: 'bounded.map', limit: 8, estimatedWorstCaseUnits: 65 }]);
    expect(() => fn.firestoreModule()).toThrow(/no Firestore module lowering/);
    expect(() => fn.rtdbPredicate({ l: 'data' })).toThrow(/no RTDB lowering/);
  });
});
