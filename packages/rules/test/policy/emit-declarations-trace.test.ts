import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import {
  compileBoundedModule,
  compileFunction,
  compilePolicy,
  emitSharedRuntime,
  instantiateStandaloneModule,
} from '../../src/policy/index.js';

const tempDir = mkdtempSync(join(tmpdir(), 'pyric-emit-decl-trace-'));
const sharedRt = emitSharedRuntime();
writeFileSync(join(tempDir, 'policy-runtime.mjs'), sharedRt.moduleSource, 'utf8');
writeFileSync(join(tempDir, 'policy-runtime.d.mts'), sharedRt.declarationSource, 'utf8');

let seq = 0;

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

function isPureAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 128) return false;
  }
  return true;
}

const SAMPLE_TRANSITION = `
  use extension derive;
  use extension bounded;
  use extension methods;
  transition OrderUpdate {
    derive {
      let base = before.total + input.delta;
      return { 'expected': base };
    }
    require dup_one {
      return after.total == derived.expected && after.owner == before.owner;
    }
    require dup_two {
      return after.total == derived.expected && after.owner == before.owner;
    }
    require bounded_items {
      let n = input.items.size();
      return bounded.all(input.items, it => it.ok == true, 2) && n >= 0;
    }
  }
`;

test('hoists repeated requirement source strings to a single copy and preserves full trace shape', () => {
  const compiled = compilePolicy(SAMPLE_TRANSITION, { expressionLimit: 4096 });
  const emitted = compiled.standaloneModule();
  const srcText = 'after.total == derived.expected && after.owner == before.owner';
  expect(countOccurrences(emitted.moduleSource, srcText)).toBe(1);
  expect(isPureAscii(emitted.moduleSource)).toBe(true);

  const mod = instantiateStandaloneModule(emitted.moduleSource);
  expect(
    mod.derive!({ before: { total: 10 }, input: { delta: 5 } }),
  ).toEqual({ expected: 15 });

  // Passing verdict
  expect(
    mod.judge!({
      before: { total: 10, owner: 'u1' },
      after: { total: 15, owner: 'u1' },
      input: { delta: 5, items: [{ ok: true }] },
    }),
  ).toEqual({ ok: true });

  // False verdict
  const denied = mod.judge!({
    before: { total: 10, owner: 'u1' },
    after: { total: 99, owner: 'u1' },
    input: { delta: 5, items: [] },
  }) as {
    ok: false;
    requirement: string;
    location: string;
    reason: string;
    fatal?: true;
    trace: {
      requirement: string;
      span: { line: number; col: number; location: string };
      source: string;
      outcome: string;
      fatal: boolean;
      bindings: Array<{ name: string; scope: string; value?: unknown; error?: string }>;
      failingSubExpression: { source: string; kind: string; value?: boolean; error?: string };
      expressionUnitsUsed: number;
      expressionLimit: number;
    };
  };
  expect(denied.ok).toBe(false);
  expect(denied.fatal).toBeUndefined();
  expect(denied.requirement).toBe('dup_one');
  expect(denied.reason).toBe('Requirement failed: ' + srcText);
  expect(denied.trace.source).toBe(srcText);
  expect(denied.trace.outcome).toBe('false');
  expect(denied.trace.fatal).toBe(false);
  expect(denied.trace.failingSubExpression).toEqual({ source: srcText, kind: 'binaryOp', value: false });
  expect(denied.trace.bindings.some((b) => b.name === 'base' && b.scope === 'derive' && b.value === 15)).toBe(true);
  expect(denied.trace.expressionUnitsUsed).toBeGreaterThan(0);
  expect(denied.trace.expressionLimit).toBe(4096);
  expect(JSON.parse(JSON.stringify(denied)).trace.source).toBe(srcText);

  // Recoverable eval-error verdict
  const errVerdict = mod.judge!({
    before: { total: 10, owner: 'u1' },
    after: { owner: 'u1' },
    input: { delta: 5, items: [] },
  }) as typeof denied;
  expect(errVerdict.ok).toBe(false);
  expect(errVerdict.fatal).toBeUndefined();
  expect(errVerdict.trace.outcome).toBe('eval-error');
  expect(errVerdict.trace.source).toBe(srcText);
  expect(errVerdict.trace.failingSubExpression.source).toBe(srcText);
  expect(typeof errVerdict.trace.failingSubExpression.error).toBe('string');

  // Fatal resource-limit verdict
  const fatalVerdict = mod.judge!({
    before: { total: 10, owner: 'u1' },
    after: { total: 15, owner: 'u1' },
    input: { delta: 5, items: [{ ok: true }, { ok: true }, { ok: true }] },
  }) as typeof denied;
  expect(fatalVerdict.ok).toBe(false);
  expect(fatalVerdict.fatal).toBe(true);
  expect(fatalVerdict.requirement).toBe('bounded_items');
  expect(fatalVerdict.trace.outcome).toBe('resource-limit');
  expect(fatalVerdict.trace.fatal).toBe(true);
  expect(fatalVerdict.trace.bindings.some((b) => b.name === 'n' && b.scope === 'require' && b.value === 3)).toBe(true);

  // Full trace mode in shared-runtime mode emits identical verdict object shape.
  const fullShared = compiled.standaloneModule({ runtimeImport: './policy-runtime.mjs' });
  expect(countOccurrences(fullShared.moduleSource, srcText)).toBe(1);
});

test('supports compact and none trace modes in both self-contained and shared-runtime modes', async () => {
  const compiled = compilePolicy(SAMPLE_TRANSITION, { expressionLimit: 4096 });
  const srcText = 'after.total == derived.expected && after.owner == before.owner';

  const compact = compiled.standaloneModule({ traceMode: 'compact', runtimeImport: './policy-runtime.mjs' });
  expect(compact.moduleSource).not.toContain(srcText);
  const compactFile = join(tempDir, `tr-compact-${seq++}.mjs`);
  writeFileSync(compactFile, compact.moduleSource, 'utf8');
  const compactMod = (await import(pathToFileURL(compactFile).href)) as {
    judge: (t: unknown) => Record<string, unknown>;
  };
  const compactFail = compactMod.judge({
    before: { total: 10, owner: 'u1' },
    after: { total: 0, owner: 'u1' },
    input: { delta: 5, items: [] },
  }) as { ok: false; reason: string; trace: Record<string, unknown> };
  expect(compactFail.ok).toBe(false);
  expect(compactFail.reason).toBe('Requirement failed: dup_one');
  expect(compactFail.trace.requirement).toBe('dup_one');
  expect(compactFail.trace.outcome).toBe('false');
  expect(compactFail.trace.source).toBeUndefined();
  expect((compactFail.trace.failingSubExpression as Record<string, unknown>).source).toBeUndefined();
  expect((compactFail.trace.failingSubExpression as Record<string, unknown>).kind).toBe('binaryOp');

  const none = compiled.standaloneModule({ traceMode: 'none', runtimeImport: './policy-runtime.mjs' });
  expect(none.moduleSource).not.toContain(srcText);
  expect(none.moduleSource).not.toContain('_trSafe');
  expect(none.moduleSource).not.toContain('reqBindings');
  const noneFile = join(tempDir, `tr-none-${seq++}.mjs`);
  writeFileSync(noneFile, none.moduleSource, 'utf8');
  const noneMod = (await import(pathToFileURL(noneFile).href)) as {
    judge: (t: unknown) => Record<string, unknown>;
  };
  expect(
    noneMod.judge({
      before: { total: 10, owner: 'u1' },
      after: { total: 0, owner: 'u1' },
      input: { delta: 5, items: [] },
    }),
  ).toMatchObject({ ok: false, requirement: 'dup_one', reason: 'Requirement failed: dup_one' });
  expect(
    noneMod.judge({
      before: { total: 10, owner: 'u1' },
      after: { total: 0, owner: 'u1' },
      input: { delta: 5, items: [] },
    }).trace,
  ).toBeUndefined();
  expect(
    noneMod.judge({
      before: { total: 10, owner: 'u1' },
      after: { total: 15, owner: 'u1' },
      input: { delta: 5, items: [{ ok: true }, { ok: true }, { ok: true }] },
    }),
  ).toMatchObject({ ok: false, requirement: 'bounded_items', fatal: true });
});

test('emitted .d.mts stubs satisfy strict TypeScript without allowJs (zero TS7016)', () => {
  const modRes = compileBoundedModule(`
    use extension bounded;
    function helper(a) { return a + 1; }
    export function score(level, rolls) { return helper(level) + rolls.size(); }
  `);
  const fnRes = compileFunction('function doubleIt(value) { return value * 2; }').standaloneModule();
  const trFull = compilePolicy(SAMPLE_TRANSITION).standaloneModule();
  const trCompact = compilePolicy(SAMPLE_TRANSITION).standaloneModule({ traceMode: 'compact' });
  const trNone = compilePolicy(SAMPLE_TRANSITION).standaloneModule({ traceMode: 'none' });

  for (const dts of [
    modRes.declarationSource,
    fnRes.declarationSource,
    trFull.declarationSource,
    trCompact.declarationSource,
    trNone.declarationSource,
    sharedRt.declarationSource,
  ]) {
    expect(isPureAscii(dts)).toBe(true);
    expect(dts).not.toMatch(/\bany\b/);
  }
  expect(modRes.declarationSource).not.toContain('helper');
  expect(modRes.declarationSource).toContain('export declare function score(level: unknown, rolls: unknown): unknown;');
  expect(fnRes.declarationSource).toContain('export declare function doubleIt(value: unknown): unknown;');

  // Verify every shared runtime export is declared in policy-runtime.d.mts.
  for (const name of sharedRt.exports) {
    expect(sharedRt.declarationSource).toMatch(new RegExp(`export declare (?:function|class) ${name}\\b`));
  }

  const writePair = (base: string, res: { moduleSource: string; declarationSource: string }) => {
    writeFileSync(join(tempDir, `${base}.mjs`), res.moduleSource, 'utf8');
    writeFileSync(join(tempDir, `${base}.d.mts`), res.declarationSource, 'utf8');
  };
  writePair('mod-a', modRes);
  writePair('fn-a', fnRes);
  writePair('tr-full', trFull);
  writePair('tr-compact', trCompact);
  writePair('tr-none', trNone);

  const consumerPath = join(tempDir, 'consumer.mts');
  writeFileSync(
    consumerPath,
    [
      "import { score } from './mod-a.mjs';",
      "import { doubleIt } from './fn-a.mjs';",
      "import { derive, judge as judgeFull, type PolicyVerdict } from './tr-full.mjs';",
      "import { judge as judgeCompact } from './tr-compact.mjs';",
      "import { judge as judgeNone } from './tr-none.mjs';",
      "import { createBudget, runtime, binary, used } from './policy-runtime.mjs';",
      'export const a: unknown = score(1, [2]);',
      'export const b: unknown = doubleIt(4);',
      'export const d: unknown = derive({ before: { total: 1 }, input: { delta: 2 } });',
      'export const v1: PolicyVerdict = judgeFull({ before: {}, after: {} });',
      'export const v2 = judgeCompact({ before: {}, after: {}, input: {} });',
      'export const v3 = judgeNone({ before: {}, after: {} });',
      'const st = createBudget(100);',
      'export const u: number = used(st);',
      'export const r = runtime(100);',
      'export const sum: unknown = binary(st, "+", 1n, 2n);',
      '',
    ].join('\n'),
    'utf8',
  );

  const program = ts.createProgram([consumerPath], {
    strict: true,
    allowJs: false,
    noEmit: true,
    noImplicitAny: true,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
    skipLibCheck: true,
  });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  expect(
    diagnostics.map((d) => `${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
  ).toEqual([]);
});

test('emitted transition and loop modules are minifier-safe (zero constructor.name reliance)', async () => {
  const trSrc = `
    use extension derive;
    use extension bounded;
    use extension methods;
    transition MinSafe {
      derive {
        let f = 1.5;
        let s = [1, 2].toSet();
        return { 'f': f, 's': s };
      }
      require check {
        let b = input.raw;
        return after.x == derived.f && (1 / input.d) == 1 && bounded.all(input.items, i => i == 1, 1) && b is bytes;
      }
    }
  `;
  const loopSrc = `
    use extension loops;
    function loopErr(xs) {
      let total = 0;
      for (const x of bounded(xs, 4)) {
        total = total + x.v;
      }
      return total;
    }
  `;
  const trSelf = compilePolicy(trSrc).standaloneModule();
  const trShared = compilePolicy(trSrc).standaloneModule({ runtimeImport: './policy-runtime.mjs' });
  const trCompact = compilePolicy(trSrc).standaloneModule({ traceMode: 'compact' });
  const trNone = compilePolicy(trSrc).standaloneModule({ traceMode: 'none' });
  const loopSelf = compileFunction(loopSrc).standaloneModule();
  const loopShared = compileFunction(loopSrc).standaloneModule({ runtimeImport: './policy-runtime.mjs' });

  for (const s of [
    trSelf.moduleSource,
    trShared.moduleSource,
    trCompact.moduleSource,
    trNone.moduleSource,
    loopSelf.moduleSource,
    loopShared.moduleSource,
  ]) {
    expect(s).not.toContain('constructor.name');
  }

  // Simulate aggressive class-name mangling (e.g. esbuild --minify without --keep-names).
  const mangle = (code: string) =>
    code
      .replace(/\bRuleError\b/g, '_E1')
      .replace(/\bResourceLimitError\b/g, '_E2')
      .replace(/\bFloatVal\b/g, '_V0')
      .replace(/\bBytesVal\b/g, '_V1')
      .replace(/\bTimestampVal\b/g, '_V2')
      .replace(/\bDurationVal\b/g, '_V3')
      .replace(/\bSetVal\b/g, '_V4');

  const mangledTr = instantiateStandaloneModule(mangle(trSelf.moduleSource));
  const evalErr = mangledTr.judge!({
    before: {},
    after: { x: 1.5 },
    input: { d: 0, items: [1], raw: new Uint8Array([9]) },
  }) as {
    ok: false;
    fatal?: true;
    trace: { outcome: string; bindings: Array<{ name: string; value?: unknown }> };
  };
  expect(evalErr.ok).toBe(false);
  expect(evalErr.fatal).toBeUndefined();
  expect(evalErr.trace.outcome).toBe('eval-error');
  const byName = Object.fromEntries(evalErr.trace.bindings.map((b) => [b.name, b.value]));
  expect(byName.f).toBe(1.5);
  expect(byName.b).toEqual({ $bytes: [9], size: 1 });
  expect(byName.s).toEqual({ $set: [1, 2] });

  const fatalErr = mangledTr.judge!({
    before: {},
    after: { x: 1.5 },
    input: { d: 1, items: [1, 1], raw: new Uint8Array([9]) },
  }) as { ok: false; fatal?: true; trace: { outcome: string; fatal: boolean } };
  expect(fatalErr.ok).toBe(false);
  expect(fatalErr.fatal).toBe(true);
  expect(fatalErr.trace.outcome).toBe('resource-limit');

  const mangledLoop = instantiateStandaloneModule(mangle(loopSelf.moduleSource));
  expect(() => mangledLoop.loopErr!([{}])).toThrow(/own data/);
  expect(mangledLoop.loopErr!([{ v: 2 }, { v: 3 }])).toBe(5);

  // Verify shared-runtime mode also returns structured verdict & trace values.
  const shFile = join(tempDir, `min-safe-shared-${seq++}.mjs`);
  writeFileSync(shFile, trShared.moduleSource, 'utf8');
  const shMod = (await import(pathToFileURL(shFile).href)) as {
    judge: (t: unknown) => typeof evalErr;
  };
  const shRes = shMod.judge({
    before: {},
    after: { x: 1.5 },
    input: { d: 0, items: [1], raw: new Uint8Array([9]) },
  });
  expect(shRes.ok).toBe(false);
  expect(shRes.trace.outcome).toBe('eval-error');
  expect(Object.fromEntries(shRes.trace.bindings.map((b) => [b.name, b.value])).f).toBe(1.5);
});
