import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Expression, FunctionDef } from '../../src/grammar/FirestoreAST.js';
import { EvalError, ExpressionLimitError, ResourceLimitError } from '../../src/simulator/eval-error.js';
import { ExpressionBudget } from '../../src/simulator/expression-budget.js';
import { classifyPlacementProblems } from '../../src/policy/diagnostics.js';
import { analyzeExpr } from '../../src/policy/emit-analyze.js';
import { evalBoundedConcat } from '../../src/policy/list-concat.js';
import {
  collectBoundedOps,
  compileBoundedModule,
  compileFunction,
  compilePolicy,
  compileProjections,
  compileStorageProjections,
  emitPureFunctionModule,
  emitRtdbFunctionPredicate,
  emitSharedRuntime,
  instantiateStandaloneModule,
  interpretModule,
  irChildren,
  isPureRulesExpr,
  lowerFirestore,
  lowerRtdbExpression,
  lowerStorage,
  parsePolicyIR,
  provePolicy,
  type IRBoundedConcatOp,
  type Transition,
  type Verdict,
} from '../../src/policy/index.js';
import { captureCall } from './fuzz-oracle.js';

type Mod = Record<string, (...args: unknown[]) => unknown>;

const tempDirs: Array<{ dir: string; files: string[] }> = [];
let sharedDir: { dir: string; files: string[]; rtUrl: string } | undefined;
let modSeq = 0;

function ensureSharedDir() {
  if (sharedDir) return sharedDir;
  const dir = mkdtempSync(join(tmpdir(), 'pyric-list-concat-'));
  const rtFile = join(dir, 'policy-runtime.mjs');
  writeFileSync(rtFile, emitSharedRuntime().moduleSource, 'utf8');
  const entry = { dir, files: [rtFile], rtUrl: pathToFileURL(rtFile).href };
  tempDirs.push(entry);
  sharedDir = entry;
  return entry;
}

afterAll(() => {
  for (const entry of tempDirs) {
    for (const file of entry.files) unlinkSync(file);
    rmdirSync(entry.dir);
  }
});

async function loadAll(source: string, expressionLimit?: number): Promise<Array<[string, Mod]>> {
  const opts = expressionLimit === undefined ? {} : { expressionLimit };
  const interp = interpretModule(source, opts);
  const standalone = instantiateStandaloneModule(compileBoundedModule(source, opts).moduleSource) as Mod;
  const sharedOpts: { runtimeImport: string; expressionLimit?: number } = {
    runtimeImport: './policy-runtime.mjs',
  };
  if (expressionLimit !== undefined) sharedOpts.expressionLimit = expressionLimit;
  const sharedCompiled = compileBoundedModule(source, sharedOpts);
  const holder = ensureSharedDir();
  const modFile = join(holder.dir, `mod-${modSeq++}.mjs`);
  writeFileSync(modFile, sharedCompiled.moduleSource, 'utf8');
  holder.files.push(modFile);
  const shared = (await import(pathToFileURL(modFile).href)) as Mod;
  return [
    ['interp', interp],
    ['standalone', standalone],
    ['shared', shared],
  ];
}

function captureMessage(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error('Expected call to throw');
}

function parseModuleExpr(exprSource: string): Expression {
  const src = `use extension bounded; export function f(before, after) { return ${exprSource}; }`;
  return parsePolicyIR(src, 'module').functions[0]!.body as Expression;
}

describe('bounded.concat(lists, limit)', () => {
  test('joins any number of lists one level deep with parity across all three engines', async () => {
    const src = `
      use extension bounded;
      export function build(added, removed, expanded, done) {
        return bounded.concat([
          bounded.map(added, item => {'type': 'added', 'id': item.id}, 8),
          bounded.map(removed, item => {'type': 'removed', 'id': item.id}, 8),
          when(expanded, {'type': 'expanded'}),
          when(done, {'type': 'done'}),
        ], 18);
      }
      export function buildNested(added, removed, expanded, done) {
        return bounded.append(
          bounded.append(
            bounded.map(added, item => {'type': 'added', 'id': item.id}, 8),
            bounded.map(removed, item => {'type': 'removed', 'id': item.id}, 8),
            16
          ),
          bounded.append(expanded ? [{'type': 'expanded'}] : [], done ? [{'type': 'done'}] : [], 2),
          18
        );
      }
      export function empty() { return bounded.concat([], 1); }
      export function manyEmpty() { return bounded.concat([[], [], [], []], 1); }
      export function oneOfMany(x) { return bounded.concat([[], [x], []], 1); }
      export function five(a, b, c, d, e) { return bounded.concat([a, b, c, d, e], 10); }
      export function dynamic(groups) { return bounded.concat(groups, 6); }
      export function shallow() { return bounded.concat([[[1, 2]], [[3], []]], 3); }
      export function orderedValues() {
        let items = bounded.concat([[{'2': 'first', '1': 'second', 'a': 'third'}], []], 2);
        return items[0].values();
      }
      export function specialValues(bytes) {
        return bounded.concat([
          [null, false, -0.0, []],
          when(true, bytes),
          when(true, timestamp.value(1000)),
          when(true, duration.value(5, 's')),
          when(true, [1, 2].toSet()),
        ], 8);
      }
      export function shadowedListMethod(bounded) {
        return bounded.concat([2, 3]);
      }
    `;
    expect(compileBoundedModule(src).warnings).toEqual([]);
    const engines = await loadAll(src);
    const added = [{ id: 'a1' }, { id: 'a2' }];
    const removed = [{ id: 'r1' }];
    const groups = [[1, 2], [], [3, 4, 5], [6]];

    for (const [name, mod] of engines) {
      const actual = mod.build!(added, removed, true, false);
      expect(actual, name).toEqual(mod.buildNested!(added, removed, true, false));
      expect(mod.build!([], [], false, false), name).toEqual([]);
      expect(mod.empty!(), name).toEqual([]);
      expect(mod.manyEmpty!(), name).toEqual([]);
      expect(mod.oneOfMany!('ok'), name).toEqual(['ok']);
      expect(mod.five!([1], [2, 3], [], [4], [5, 6]), name).toEqual([1, 2, 3, 4, 5, 6]);
      expect(mod.dynamic!(groups), name).toEqual([1, 2, 3, 4, 5, 6]);
      expect(mod.shallow!(), name).toEqual([[1, 2], [3], []]);
      expect(mod.orderedValues!(), name).toEqual(['first', 'second', 'third']);
      const special = mod.specialValues!(new Uint8Array([7, 8])) as unknown[];
      expect(special[0], name).toBeNull();
      expect(special[1], name).toBe(false);
      expect(Object.is(special[2], -0), name).toBe(true);
      expect(special[3], name).toEqual([]);
      expect(special[4], name).toEqual(new Uint8Array([7, 8]));
      expect(special[5], name).toEqual({ __type: 'timestamp', seconds: 1, nanos: 0 });
      expect(special[6], name).toEqual({ __type: 'duration', seconds: 5, nanos: 0 });
      expect(special[7], name).toEqual([1, 2]);
      expect(mod.shadowedListMethod!([1]), name).toEqual([1, 2, 3]);
    }
    expect(groups).toEqual([[1, 2], [], [3, 4, 5], [6]]);
  });

  test('fails closed on overflow and preserves fatal vs recoverable error ordering', async () => {
    const src = `
      use extension bounded;
      export function join(groups) { return bounded.concat(groups, 3); }
      export function overflowOrTrue(groups) { return (bounded.concat(groups, 3).size() >= 0) || true; }
      export function overflowAndFalse(groups) { return (bounded.concat(groups, 3).size() >= 0) && false; }
      export function innerFatalAfterErr(d, ys) {
        return bounded.concat([int(1) / d, bounded.map(ys, y => y, 2)], 10);
      }
      export function listErrInline(xs, d) { return bounded.concat([xs, int(1) / d], 2); }
      export function listErrBound(xs, d) {
        let parts = [xs, int(1) / d];
        return bounded.concat(parts, 2);
      }
    `;
    const engines = await loadAll(src);
    for (const [name, mod] of engines) {
      expect(captureMessage(() => mod.join!([[1, 2], [3, 4], [5]])), name).toBe(
        'Concat exceeds declared limit 3: 5 items',
      );
      expect(captureCall(() => mod.overflowOrTrue!([[1, 2], [3, 4]])).kind, name).toBe('resource-limit');
      expect(captureCall(() => mod.overflowAndFalse!([[1, 2], [3, 4]])).kind, name).toBe('resource-limit');

      // Fatal limit overflow is never hidden behind a recoverable non-list part.
      for (const hostile of [
        [[1, 2, 3, 4], 'bad'],
        ['bad', [1, 2, 3, 4]],
        [[1, 2], 'bad', [3, 4]],
      ]) {
        expect(captureCall(() => mod.overflowOrTrue!(hostile)).kind, name).toBe('resource-limit');
        expect(captureMessage(() => mod.join!(hostile)), name).toBe('Concat exceeds declared limit 3: 4 items');
      }

      // Fatal inner error is never hidden behind an earlier recoverable element error.
      expect(captureCall(() => mod.innerFatalAfterErr!(0, [1, 2, 3])).kind, name).toBe('resource-limit');

      // Recoverable non-list errors remain absorbable by || true and && false.
      for (const bad of ['nope', 42, null, {}, [[1], 'bad'], [null, [1]]]) {
        expect(captureCall(() => mod.join!(bad)).kind, name).toBe('eval-error');
        expect(captureMessage(() => mod.join!(bad)), name).toBe('Expected a list');
        expect(mod.overflowOrTrue!(bad), name).toBe(true);
        expect(mod.overflowAndFalse!(bad), name).toBe(false);
      }

      // A failing list-literal argument behaves identically inline and via a let binding.
      expect(captureCall(() => mod.listErrInline!([1, 2, 3], 0)).kind, name).toBe('eval-error');
      expect(captureCall(() => mod.listErrBound!([1, 2, 3], 0)).kind, name).toBe('eval-error');
    }
  });

  test('enforces 4096 list bounds, expression budget, and direct runtime/interpreter parity', async () => {
    const budgetSrc = 'use extension bounded;\nexport function join(groups) { return bounded.concat(groups, 400); }';
    const tight = await loadAll(budgetSrc, 40);
    const manyEmpty = Array.from({ length: 80 }, () => []);
    const manyItems = [Array.from({ length: 60 }, (_, i) => i)];
    for (const [name, mod] of tight) {
      expect(captureCall(() => mod.join!(manyEmpty)).kind, name).toBe('resource-limit');
      expect(captureCall(() => mod.join!(manyItems)).kind, name).toBe('resource-limit');
    }

    const fn = compileFunction('use extension bounded;\nfunction f(groups) { return bounded.concat(groups, 10); }');
    const hugeOuter = Array.from({ length: 4097 }, () => []);
    const hugeInner = [new Array<number>(4097).fill(0)];
    expect(() => fn(hugeOuter)).toThrow('List bound exceeded');
    expect(() => fn(hugeInner)).toThrow('List bound exceeded');

    const makeBudget = (n = 1000) => new ExpressionBudget(() => new ExpressionLimitError('budget'), n);
    const innerErr = new EvalError('boom');
    expect(() => evalBoundedConcat([[1], innerErr], 5, makeBudget())).toThrow('boom');
    expect(() => evalBoundedConcat([[1, 2, 3], innerErr], 2, makeBudget())).toThrow(ResourceLimitError);
    const input = [1, 2];
    const copied = evalBoundedConcat([input], 4, makeBudget());
    expect(copied).toEqual([1, 2]);
    expect(copied).not.toBe(input);

    const holder = ensureSharedDir();
    const rt = (await import(holder.rtUrl)) as {
      concat: (st: unknown, lists: unknown, bound: unknown) => unknown;
      createBudget: (n?: number) => unknown;
      RuleError: new (msg: string) => Error;
      ResourceLimitError: new (msg: string) => Error;
    };
    const rtErr = new rt.RuleError('boom');
    expect(rt.concat(rt.createBudget(), [[1], rtErr], 5)).toBe(rtErr);
    expect(rt.concat(rt.createBudget(), rtErr, 5)).toBe(rtErr);
    expect(rt.concat(rt.createBudget(), [[1]], rtErr)).toBe(rtErr);
    expect(() => rt.concat(rt.createBudget(), [[1, 2, 3], rtErr], 2)).toThrow(rt.ResourceLimitError);
    expect(() => rt.concat(rt.createBudget(), hugeOuter, 10)).toThrow('List bound exceeded');
    expect(() => rt.concat(rt.createBudget(), hugeInner, 10)).toThrow('List bound exceeded');
  });

  test('validates bounds, IR helpers, and transition/function compilation and placement', () => {
    const ir = parsePolicyIR('use extension bounded;\nexport function f(a, b) { return bounded.concat([a, b], 8); }', 'module');
    const body = ir.functions[0]!.body as IRBoundedConcatOp;
    expect(body.type).toBe('boundedOp');
    expect(body.op).toBe('concat');
    expect(body.limit).toBe(8);
    expect(irChildren(body)).toEqual([body.list]);
    expect(collectBoundedOps(body)).toEqual(['concat']);
    expect(isPureRulesExpr(body)).toBe(false);
    expect(analyzeExpr(body, new Map(), new Map())).toEqual({ kind: 'list', mayFail: true });

    expect(() => compileBoundedModule('use extension bounded; export function f(a) { return bounded.concat([a], 0); }'))
      .toThrow('Invalid traversal bound');
    expect(() => compileBoundedModule('use extension bounded; export function f(a) { return bounded.concat([a], 4096); }'))
      .not.toThrow();
    expect(() => compileBoundedModule('use extension bounded; export function f(a) { return bounded.concat([a], 4097); }'))
      .toThrow('Invalid traversal bound');
    expect(() => compileBoundedModule('use extension bounded; export function f(a) { return bounded.concat([a], 999999999999999999999); }'))
      .toThrow('Invalid traversal bound');
    for (const bad of ['bounded.concat([a], -1)', 'bounded.concat([a], 1.5)', 'bounded.concat([a])', 'bounded.concat(a, [1], 4)']) {
      expect(() => compileBoundedModule(`use extension bounded; export function f(a) { return ${bad}; }`))
        .toThrow(/Invalid bounded\.concat call or bound/);
    }
    expect(() => compileFunction('use extension bounded; function f(a) { return bounded.concat([a], 400); }')).not.toThrow();
    expect(() => compileFunction('use extension bounded; function f(a) { return bounded.concat([a], 401); }'))
      .toThrow('Collection limit must be 1..400');
    expect(() => compilePolicy('use extension bounded; transition t { require ok { return bounded.concat([input.a], 0) == []; } }'))
      .toThrow('Collection limit must be 1..400');

    const fn = compileFunction('use extension bounded; function f(a, b) { return bounded.concat([a, b], 4); }');
    expect(fn([1, 2], [3])).toEqual([1, 2, 3]);
    expect(fn.placement().firestoreLowerable).toBe(false);
    expect(fn.placement().cost.boundedOps).toEqual([
      { op: 'bounded.concat', limit: 4, estimatedWorstCaseUnits: 7 },
    ]);

    const txSrc = `
      use extension bounded;
      use extension derive;
      transition mergeItems {
        derive {
          return {'items': bounded.concat([before.items, input.extra, input.flag ? ['end'] : []], 4)};
        }
        require sameOwner {
          return after.owner == before.owner;
        }
        require matches {
          return after.items == derived.items;
        }
      }
    `;
    const policy = compilePolicy(txSrc);
    const txMod = instantiateStandaloneModule(policy.standaloneModule().moduleSource) as {
      derive: (s: { before: unknown; input?: unknown }) => unknown;
      judge: (t: Transition) => Verdict;
    };
    expect(policy.derive({ before: { items: ['a'] }, input: { extra: ['b'], flag: true } })).toEqual({
      items: ['a', 'b', 'end'],
    });
    expect(txMod.derive({ before: { items: ['a'] }, input: { extra: ['b'], flag: true } })).toEqual({
      items: ['a', 'b', 'end'],
    });
    const over: Transition = {
      before: { owner: 'u1', items: ['a', 'b'] },
      after: { owner: 'u1', items: ['a', 'b', 'c', 'd', 'end'] },
      input: { extra: ['c', 'd'], flag: true },
    };
    const interpVerdict = policy.judge(over);
    const modVerdict = txMod.judge(over);
    expect(interpVerdict).toMatchObject({ ok: false, fatal: true, trace: { outcome: 'resource-limit' } });
    expect(modVerdict).toMatchObject({ ok: false, fatal: true, trace: { outcome: 'resource-limit' } });

    const directTx = compilePolicy(
      'use extension bounded; transition t { require ok { return bounded.concat([before.a, input.b], 4) == after.c; } }',
    );
    const fsRow = directTx.firestore({ 'before.a': 'resource.data.a', 'after.c': 'request.resource.data.c' }, 'mixed')[0]!;
    expect(fsRow.diagnostics.some((d) => d.code === 'USES_BOUNDED_OP')).toBe(true);
    const stRow = directTx.storage({ 'before.a': 'resource.metadata.a', 'after.c': 'request.resource.metadata.c' }, 'mixed')[0]!;
    expect(stRow.predicate).toBeUndefined();
    const rtdbRow = directTx.rtdb({ before: 'data', after: 'newData' }, 'mixed')[0]!;
    expect(rtdbRow.diagnostics.some((d) => d.code === 'USES_BOUNDED_OP')).toBe(true);
  });
});

describe('when(test, x)', () => {
  test('short-circuits like test ? [x] : [] across all three engines, loops, and source diagnostics', async () => {
    const src = `
      use extension bounded;
      use extension loops;
      export function first(items) { return when(items.size() > 0, items[0]); }
      export function missing(flag, doc) { return when(flag, doc.missing); }
      export function divZero(flag) { return when(flag, int(1) / 0); }
      export function skipFail(flag) { return when(flag, fail('boom')); }
      export function skipFatal(flag, xs) { return when(flag, bounded.map(xs, x => x, 1)); }
      export function boundErr(flag) { let bad = int(1) / 0; return when(flag, bad); }
      export function errCond(d) { return when(int(1) / d == 1, fail('unreachable')); }
      export function fatalCond(xs) { return when(bounded.any(xs, x => x, 1), 'ok'); }
      export function absorbCond(flag) { return (when(flag, fail('unreachable')).size() == 0) || true; }
      export function absorbVal() { return (when(true, int(1) / 0).size() == 0) && false; }
      export function nested(a, b, x) {
        return {
          'outer': when(a, when(b, x)),
          'constOk': when(true, 1),
          'constNo': when(false, fail('nope')),
          'listVal': when(a, [1, 2]),
          'inAnd': a && (when(b, x).size() == 1),
        };
      }
      export function loopGuard(xs) {
        for (const x of bounded(xs, 4)) {
          if (x > 2) return when(x == 3, {'v': x});
        }
        return [];
      }
      export function loopUpdate(xs) {
        let acc = [];
        for (const x of bounded(xs, 4)) {
          acc = chain(acc, when(x > 0, x));
        }
        return acc;
      }
      export function varNamedWhen(when) {
        return when(when, 'kept');
      }
    `;
    const engines = await loadAll(src);
    for (const [name, mod] of engines) {
      expect(mod.first!([]), name).toEqual([]);
      expect(mod.first!(['a', 'b']), name).toEqual(['a']);
      expect(mod.missing!(false, {}), name).toEqual([]);
      expect(captureCall(() => mod.missing!(true, {})).kind, name).toBe('eval-error');
      expect(mod.divZero!(false), name).toEqual([]);
      expect(captureCall(() => mod.divZero!(true)).kind, name).toBe('eval-error');
      expect(mod.skipFail!(false), name).toEqual([]);
      expect(captureMessage(() => mod.skipFail!(true)), name).toBe('boom');
      expect(mod.skipFatal!(false, [1, 2, 3]), name).toEqual([]);
      expect(captureCall(() => mod.skipFatal!(true, [1, 2, 3])).kind, name).toBe('resource-limit');
      expect(mod.boundErr!(false), name).toEqual([]);
      expect(captureCall(() => mod.boundErr!(true)).kind, name).toBe('eval-error');
      expect(captureCall(() => mod.errCond!(0)).kind, name).toBe('eval-error');
      expect(captureCall(() => mod.fatalCond!([true, true])).kind, name).toBe('resource-limit');
      for (const nonBool of [0, 1, null, '', [], {}]) {
        expect(captureCall(() => mod.skipFail!(nonBool)).kind, name).toBe('eval-error');
        expect(captureCall(() => mod.skipFatal!(nonBool, [1, 2, 3])).kind, name).toBe('eval-error');
        expect(mod.absorbCond!(nonBool), name).toBe(true);
      }
      expect(mod.absorbVal!(), name).toBe(false);
      expect(mod.nested!(true, true, 'z'), name).toEqual({
        outer: [['z']], constOk: [1], constNo: [], listVal: [[1, 2]], inAnd: true,
      });
      expect(mod.nested!(true, false, 'z'), name).toEqual({
        outer: [[]], constOk: [1], constNo: [], listVal: [[1, 2]], inAnd: false,
      });
      expect(mod.nested!(false, true, 'z'), name).toEqual({
        outer: [], constOk: [1], constNo: [], listVal: [], inAnd: false,
      });
      expect(mod.loopGuard!([1, 3, 4]), name).toEqual([{ v: 3 }]);
      expect(mod.loopGuard!([1, 4]), name).toEqual([]);
      expect(mod.loopUpdate!([-1, 2, 0, 5]), name).toEqual([2, 5]);
      expect(mod.varNamedWhen!(true), name).toEqual(['kept']);
      expect(mod.varNamedWhen!(false), name).toEqual([]);
    }

    const diagSrc = [
      'use extension bounded;',
      'export function badWhen(flag) { return when(flag, 1); }',
      'export function innerErr(doc) { return when(true, doc.missing); }',
      'export function over(a, b) { return bounded.concat([a, b], 2); }',
    ].join('\n');
    const plain = compileBoundedModule(diagSrc);
    expect(plain.moduleSource).not.toContain('function _at(');
    const withLoc = instantiateStandaloneModule(
      compileBoundedModule(diagSrc, { diagnostics: 'source' }).moduleSource,
    ) as Mod;
    expect(captureMessage(() => withLoc.badWhen!(1))).toBe('Expected a boolean (at line 2, col 40)');
    expect(captureMessage(() => withLoc.innerErr!({}))).toBe('Missing own data value: missing (at line 3, col 51)');
    expect(captureMessage(() => withLoc.over!([1, 2], [3]))).toBe(
      'Concat exceeds declared limit 2: 3 items (at line 4, col 37)',
    );
  });

  test('allows local function when() shadowing, enforces static checks, and refuses database lowering', async () => {
    const shadow2 = [
      'use extension bounded;',
      'export function when(a, b) { return [a, b, 0]; }',
      'export function call(a, b) { return when(a, b); }',
    ].join('\n');
    const compiled2 = compileBoundedModule(shadow2);
    expect(compiled2.declarationSource).toContain('export declare function when(a: unknown, b: unknown): unknown;');
    for (const [name, mod] of await loadAll(shadow2)) {
      expect(mod.when!(1, 2), name).toEqual([1, 2, 0]);
      expect(mod.call!(3, 4), name).toEqual([3, 4, 0]);
    }

    expect(() => compileBoundedModule(
      'use extension bounded; function when(a, b, c) { return [a, b, c]; } export function f() { return when(true, 1); }',
    )).toThrow('Invalid arity for when');
    expect(() => compileBoundedModule(
      'use extension bounded; function when(a) { return a; } function when(a, b) { return b; } export function f() { return 1; }',
    )).toThrow('Duplicate function when');
    expect(() => compileBoundedModule(
      'use extension bounded; export function when(a, b) { return when(a, b); }',
    )).toThrow('Recursive calls are unsupported at when');
    expect(() => compileBoundedModule(
      'use extension bounded; function with(a, b) { return a; } export function f(a) { return a; }',
    )).toThrow('Duplicate function with');
    for (const bad of ['when()', 'when(true)', 'when(true, 1, 2)']) {
      expect(() => compileBoundedModule(`use extension bounded; export function f() { return ${bad}; }`))
        .toThrow('Unknown function or invalid arity for when');
    }
    expect(() => compileBoundedModule('use extension bounded; export function f() { return when(false, 99999999999999999999); }'))
      .toThrow('Invalid number literal 99999999999999999999');

    expect(analyzeExpr(parseModuleExpr('when(true, 1)'), new Map(), new Map())).toEqual({ kind: 'list', mayFail: false });
    expect(analyzeExpr(parseModuleExpr('when(before, 1)'), new Map(), new Map())).toEqual({ kind: 'list', mayFail: true });
    expect(analyzeExpr(parseModuleExpr('when(true, before)'), new Map(), new Map())).toEqual({ kind: 'list', mayFail: true });
    const sharedRt = emitSharedRuntime();
    expect(sharedRt.exports).toContain('concat');
    expect(sharedRt.exports).not.toContain('when');

    const refused = /when\(\) is a standalone-only module helper and cannot be lowered to database rules/;
    expect(() => compilePolicy("transition t { require ok { return after.xs == when(before.ok, 'a'); } }")).toThrow(refused);
    expect(() => compilePolicy(
      "use extension derive; transition t { derive { return {'x': when(before.ok, 1)}; } require ok { return true; } }",
    )).toThrow(refused);
    expect(() => compileFunction("function f(ok) { return when(ok, 'a'); }")).toThrow(refused);

    const userTx = compilePolicy(
      'function when(x) { return x + 1; } transition t { require ok { return after.n == when(before.n); } }',
    );
    expect(userTx.judge({ before: { n: 2 }, after: { n: 3 }, input: {} })).toEqual({ ok: true });

    const expr = parseModuleExpr("when(before.ok, 'a') == after.xs");
    const fsRes = lowerFirestore(expr, compileProjections({ 'before.ok': 'resource.data.ok', 'after.xs': 'request.resource.data.xs' }));
    expect(fsRes.problems).toContain('Unsupported Firestore expression: standalone-only when() cannot be lowered to Firestore rules');
    expect(classifyPlacementProblems(fsRes.problems, false, '')[0]?.code).toBe('UNSUPPORTED_EXPRESSION');

    const stRes = lowerStorage(expr, compileStorageProjections({ 'before.ok': 'resource.metadata.ok', 'after.xs': 'request.resource.metadata.xs' }));
    expect(stRes.problems).toContain('Unsupported Storage expression: standalone-only when() cannot be lowered to Storage rules');
    expect(classifyPlacementProblems(stRes.problems, false, '')[0]?.code).toBe('UNSUPPORTED_EXPRESSION');

    const rtdbRes = lowerRtdbExpression(expr, { 'before.ok': 'data', 'after.xs': 'newData' });
    expect(rtdbRes.problems).toContain('Unsupported RTDB expression: standalone-only when() cannot be lowered to RTDB rules');
    expect(classifyPlacementProblems(rtdbRes.problems, false, '')[0]?.code).toBe('UNSUPPORTED_EXPRESSION');

    const fnDef: FunctionDef = {
      name: 'opt', parameters: ['before'], exported: true, lets: [],
      body: parseModuleExpr("when(before, 'a')"),
    };
    expect(() => emitPureFunctionModule(fnDef)).toThrow(/standalone-only when\(\) cannot be lowered to Firestore rules/);
    expect(() => emitRtdbFunctionPredicate(fnDef, { before: 'data' })).toThrow(/standalone-only when\(\) cannot be lowered to RTDB rules/);
  });

  test('passes provePolicy differential fuzzing and split enforcement with zero divergences', () => {
    const modSrc = `
      use extension bounded;
      export function combine(a, b, flag, item) {
        return bounded.concat([a, b, when(flag, item)], 4);
      }
      export function flatten(groups) {
        return bounded.concat(groups, 4);
      }
    `;
    const modReport = provePolicy(modSrc, {
      scenarios: [
        { name: 'combine on', functionName: 'combine', args: [[1], [2], true, 3], expectValue: [1, 2, 3] },
        { name: 'combine off', functionName: 'combine', args: [[1], [], false, 3], expectValue: [1] },
        { name: 'combine overflow', functionName: 'combine', args: [[1, 2], [3, 4], true, 5], expectError: true },
        { name: 'flatten ok', functionName: 'flatten', args: [[[1], [], [2, 3]]], expectValue: [1, 2, 3] },
      ],
      fuzz: { seed: 1337, cases: 64, includeAdversarial: true, requireOk: true },
    });
    expect(modReport.ok).toBe(true);
    expect(modReport.fuzz.divergences).toEqual([]);

    const txSrc = `
      use extension bounded;
      transition updateList {
        require sameOwner { return after.owner == before.owner; }
        require joined { return after.items == bounded.concat([before.items, input.extra], 4); }
      }
    `;
    const txReport = provePolicy(txSrc, {
      firestore: { 'before.owner': 'resource.data.owner', 'after.owner': 'request.resource.data.owner' },
      rtdb: { before: 'data', after: 'newData' },
      verifySplit: true,
      scenarios: [
        {
          name: 'allow join',
          transition: { before: { owner: 'u1', items: [1] }, after: { owner: 'u1', items: [1, 2] }, input: { extra: [2] } },
          expectOk: true,
        },
        {
          name: 'deny mismatch',
          transition: { before: { owner: 'u1', items: [1] }, after: { owner: 'u1', items: [9] }, input: { extra: [2] } },
          expectOk: false,
          expectRequirement: 'joined',
        },
      ],
      fuzz: { seed: 1337, cases: 32, includeAdversarial: true },
    });
    expect(txReport.ok).toBe(true);
    expect(txReport.fuzz.divergences).toEqual([]);
  });
});
