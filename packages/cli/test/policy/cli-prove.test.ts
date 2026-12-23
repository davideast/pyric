import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from '../../src/cli/parse-args.js';
import {
  POLICY_EXIT_OK,
  POLICY_EXIT_PLACEMENT,
  POLICY_EXIT_PROOF,
  POLICY_EXIT_STATIC,
  runPolicy,
  type PolicyCliDeps,
  type PolicyProveReport,
} from '../../src/cli/policy/index.js';
import { loadPolicyExperimentalApi } from '../../src/cli/policy/loader.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pyric-policy-prove-'));
  tempDirs.push(dir);
  return dir;
}

async function runProve(argv: string[], extra: Partial<PolicyCliDeps> = {}) {
  let out = '';
  let err = '';
  const code = await runPolicy(parseArgs(['policy', 'prove', ...argv]), {
    stdout: { write(s: string) { out += s; } },
    stderr: { write(s: string) { err += s; } },
    ...extra,
  });
  return { code, out, err };
}

const ORDER_POLICY = `use extension derive;
use extension bounded;

transition checkout {
  derive {
    let itemTotal = bounded.fold(input.items, 0, (acc, item) => acc + item.price, 4);
    let tax = itemTotal / 10;
    return {'subtotal': itemTotal, 'total': itemTotal + tax};
  }
  require positiveItems {
    let allPos = bounded.all(input.items, item => item.price > 0, 4);
    return allPos;
  }
  require totalMatches {
    let expected = derived.total;
    return after.total == expected && after.owner == before.owner;
  }
}
`;

const COUNTER_POLICY = `transition nextStep {
  require increment {
    return before.count is int
      && before.count >= 0
      && before.count <= 9007199254740991
      && after.count is int
      && after.count >= 0
      && after.count <= 9007199254740991
      && after.count == before.count + 1;
  }
}
`;

describe('pyric policy prove', () => {
  it('proves transition policy across interpreter, standalone ESM, Firestore, and RTDB', async () => {
    const dir = makeTempDir();
    const pol = join(dir, 'counter.policy');
    const fsFile = join(dir, 'fs.json');
    const rtdbFile = join(dir, 'rtdb.json');
    const scenariosFile = join(dir, 'scenarios.json');
    writeFileSync(pol, COUNTER_POLICY);
    writeFileSync(
      fsFile,
      JSON.stringify({
        'before.count': 'resource.data.count',
        'after.count': 'request.resource.data.count',
      }),
    );
    writeFileSync(
      rtdbFile,
      JSON.stringify({
        'before.count': { snapshot: 'data', path: 'count', type: 'number' },
        'after.count': { snapshot: 'newData', path: 'count', type: 'number' },
      }),
    );
    writeFileSync(
      scenariosFile,
      JSON.stringify([
        {
          name: 'valid increment',
          transition: { before: { count: 1 }, after: { count: 2 }, input: {} },
          expectOk: true,
        },
        {
          name: 'reject skip',
          transition: { before: { count: 1 }, after: { count: 3 }, input: {} },
          expectOk: false,
          expectRequirement: 'increment',
        },
      ]),
    );

    const res = await runProve([
      pol,
      '--firestore-bindings',
      fsFile,
      '--rtdb-bindings',
      rtdbFile,
      '--scenarios',
      scenariosFile,
      '--mode',
      'complete',
      '--seed',
      '42',
      '--fuzz-cases',
      '20',
      '--json',
    ]);
    expect(res.code).toBe(POLICY_EXIT_OK);
    const report = JSON.parse(res.out) as PolicyProveReport;
    expect(report.schema).toBe('pyric.policy.prove.v1');
    expect(report.ok).toBe(true);
    expect(report.standalone.esmVerified).toBe(true);
    expect(report.scenarios.total).toBe(2);
    expect(report.scenarios.passed).toBe(2);
    expect(report.scenarios.failed).toBe(0);
    // Intentional denial still hoists failureTrace for auditing without creating a counterexample.
    expect(report.scenarios.results[1]?.failureTrace?.requirement).toBe('increment');
    expect(report.counterexamples).toEqual([]);
    expect(report.fuzz.enabled).toBe(true);
    expect(report.fuzz.seed).toBe(42);
    expect(report.fuzz.casesRun).toBe(20);
    expect(report.fuzz.passed).toBe(20);
    expect(report.fuzz.failed).toBe(0);
    expect(report.placement.firestore?.complete).toBe(true);
    expect(report.placement.rtdb?.complete).toBe(true);
    expect(report.split?.firestore?.ok).toBe(true);
    expect(report.split?.rtdb?.ok).toBe(true);
    expect(report.targetErrors).toBeUndefined();
  });

  it('hoists rich failure traces and counterexamples on scenario failure (exit 4)', async () => {
    const dir = makeTempDir();
    const pol = join(dir, 'order.policy');
    const scenariosFile = join(dir, 'scenarios.json');
    writeFileSync(pol, ORDER_POLICY);
    writeFileSync(
      scenariosFile,
      JSON.stringify({
        scenarios: [
          {
            name: 'understated total fails',
            transition: {
              before: { owner: 'u1' },
              after: { owner: 'u1', total: 99 },
              input: { items: [{ price: 50 }, { price: 50 }] },
            },
            expectOk: true,
          },
          {
            name: 'valid checkout expected deny (too permissive)',
            transition: {
              before: { owner: 'u1' },
              after: { owner: 'u1', total: 110 },
              input: { items: [{ price: 50 }, { price: 50 }] },
            },
            expectOk: false,
          },
          {
            name: 'bounded limit exceeded is fatal',
            transition: {
              before: { owner: 'u1' },
              after: { owner: 'u1', total: 5 },
              input: { items: [{ price: 1 }, { price: 1 }, { price: 1 }, { price: 1 }, { price: 1 }] },
            },
            expectOk: false,
          },
          {
            name: 'missing field is non-fatal eval-error',
            transition: {
              before: { owner: 'u1' },
              after: { owner: 'u1' },
              input: { items: [{ price: 20 }] },
            },
            expectOk: false,
          },
        ],
      }),
    );

    const res = await runProve([pol, '--scenarios', scenariosFile, '--no-fuzz', '--json']);
    expect(res.code).toBe(POLICY_EXIT_PROOF);
    const report = JSON.parse(res.out) as PolicyProveReport;
    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(4);
    expect(report.fuzz.enabled).toBe(false);
    expect(report.fuzz.casesRun).toBe(0);
    expect(report.scenarios.passed).toBe(2);
    expect(report.scenarios.failed).toBe(2);
    expect(report.counterexamples).toHaveLength(2);

    const ce0 = report.counterexamples[0]!;
    expect(ce0.source).toBe('scenario');
    expect(ce0.name).toBe('understated total fails');
    expect(ce0.requirement).toBe('totalMatches');
    expect(ce0.reason).toContain('99');
    expect(ce0.reason).toContain('110');
    expect(ce0.span?.line).toBe(14);
    expect(ce0.trace?.derived).toEqual({ subtotal: 100, total: 110 });
    expect(ce0.trace?.bindings.map((b) => [b.scope, b.name, b.value])).toEqual([
      ['derive', 'itemTotal', 100],
      ['derive', 'tax', 10],
      ['require', 'expected', 110],
    ]);
    expect(ce0.trace?.failingSubExpression?.operator).toBe('==');
    expect(ce0.trace?.failingSubExpression?.operands).toEqual([
      { source: 'after.total', value: 99 },
      { source: 'expected', value: 110 },
    ]);

    const ce1 = report.counterexamples[1]!;
    expect(ce1.name).toBe('valid checkout expected deny (too permissive)');
    expect(ce1.mismatch).toContain('Expected ok=false');

    expect(report.scenarios.results[2]?.failureTrace?.outcome).toBe('resource-limit');
    expect(report.scenarios.results[2]?.failureTrace?.fatal).toBe(true);
    expect(report.scenarios.results[3]?.failureTrace?.outcome).toBe('eval-error');
    expect(report.scenarios.results[3]?.failureTrace?.fatal).toBe(false);
  });

  it('proves function and module policies and fails with exit 4 on wrong expectValue', async () => {
    const dir = makeTempDir();
    const modFile = join(dir, 'math.policy');
    const scenariosFile = join(dir, 'mod-scenarios.json');
    writeFileSync(
      modFile,
      [
        'use extension bounded;',
        'export function total(xs) {',
        '  return bounded.fold(xs, 0, (acc, v) => acc + v, 8);',
        '}',
        '',
      ].join('\n'),
    );
    writeFileSync(
      scenariosFile,
      JSON.stringify([
        { name: 'sum ok', functionName: 'total', args: [[10, 20, 5]], expectValue: 35 },
      ]),
    );

    const okRes = await runProve([
      modFile,
      '--scenarios',
      scenariosFile,
      '--fuzz-cases',
      '10',
      '--no-adversarial',
      '--json',
    ]);
    expect(okRes.code).toBe(POLICY_EXIT_OK);
    expect(JSON.parse(okRes.out).standalone.esmVerified).toBe(true);

    writeFileSync(
      scenariosFile,
      JSON.stringify([
        { name: 'sum mismatch', functionName: 'total', args: [[10, 20]], expectValue: 99 },
      ]),
    );
    const badRes = await runProve([modFile, '--scenarios', scenariosFile, '--no-fuzz', '--no-esm-verify', '--json']);
    expect(badRes.code).toBe(POLICY_EXIT_PROOF);
    const badReport = JSON.parse(badRes.out) as PolicyProveReport;
    expect(badReport.standalone.esmVerified).toBe(false);
    expect(badReport.counterexamples[0]?.mismatch).toContain('Expected 99');
  });

  it('exits 3 on complete-mode residuals or ESM verification failure, and 2 on static error', async () => {
    const dir = makeTempDir();
    const orderFile = join(dir, 'order.policy');
    const fsFile = join(dir, 'fs.json');
    writeFileSync(orderFile, ORDER_POLICY);
    writeFileSync(fsFile, JSON.stringify({ 'before.owner': 'resource.data.owner' }));

    const residual = await runProve([
      orderFile,
      '--firestore-bindings',
      fsFile,
      '--mode',
      'complete',
      '--no-fuzz',
      '--json',
    ]);
    expect(residual.code).toBe(POLICY_EXIT_PLACEMENT);
    expect(JSON.parse(residual.out).diagnostics.some((d: { code: string }) => d.code === 'TARGET_LOWERING_ERROR')).toBe(
      true,
    );

    const esmFail = await runProve([orderFile, '--no-fuzz', '--json'], {
      verifyStandaloneEsm: async () => {
        throw new Error('broken export');
      },
    });
    expect(esmFail.code).toBe(POLICY_EXIT_PLACEMENT);
    const esmReport = JSON.parse(esmFail.out) as PolicyProveReport;
    expect(esmReport.standalone.ok).toBe(false);
    expect(esmReport.diagnostics[0]?.code).toBe('STANDALONE_EMIT_ERROR');

    const badSyntax = join(dir, 'bad.policy');
    writeFileSync(badSyntax, 'transition { }\n');
    const synRes = await runProve([badSyntax, '--json']);
    expect(synRes.code).toBe(POLICY_EXIT_STATIC);
    expect(JSON.parse(synRes.out).diagnostics[0].span).not.toBeNull();
  });

  it('surfaces fuzz divergences as PARITY_DIVERGENCE counterexamples with exit 4', async () => {
    const dir = makeTempDir();
    const pol = join(dir, 'counter.policy');
    writeFileSync(pol, COUNTER_POLICY);
    const realApi = await loadPolicyExperimentalApi();

    const res = await runProve([pol, '--fuzz-cases', '5', '--json'], {
      loadPolicyApi: async () => ({
        ...realApi,
        provePolicy(source, opts) {
          const base = realApi.provePolicy(source, opts);
          return {
            ...base,
            ok: false,
            fuzz: {
              ...base.fuzz,
              passed: base.fuzz.casesRun - 1,
              divergences: [
                {
                  caseIndex: 3,
                  input: { before: { count: 1 }, after: { count: 2 }, input: {} },
                  interpreter: { kind: 'verdict', ok: true, fatal: false },
                  standalone: { kind: 'verdict', ok: false, requirement: 'increment', fatal: false },
                },
              ],
            },
          };
        },
      }),
    });
    expect(res.code).toBe(POLICY_EXIT_PROOF);
    const report = JSON.parse(res.out) as PolicyProveReport;
    expect(report.fuzz.failed).toBe(1);
    expect(report.counterexamples[0]?.source).toBe('fuzz');
    expect(report.counterexamples[0]?.caseIndex).toBe(3);
    expect(report.diagnostics[0]?.code).toBe('PARITY_DIVERGENCE');
  });

  it('fails closed on bare-wildcard Firestore split proof unless --no-verify-split is set', async () => {
    const dir = makeTempDir();
    const pol = join(dir, 'scoped.policy');
    const fsFile = join(dir, 'fs.json');
    writeFileSync(
      pol,
      'transition itemScopeUpdate {\n  require sameTenant { return input.pathTenant == before.tenantId && after.tenantId == before.tenantId; }\n}\n',
    );
    writeFileSync(fsFile, JSON.stringify({
      'input.pathTenant': 'tenantId',
      'before.tenantId': 'resource.data.tenantId',
      'after.tenantId': 'request.resource.data.tenantId',
    }));
    const baseArgs = [pol, '--firestore-bindings', fsFile, '--seed', '101', '--fuzz-cases', '20'];

    const jsonRes = await runProve([...baseArgs, '--json']);
    expect(jsonRes.code).toBe(POLICY_EXIT_PROOF);
    const report = JSON.parse(jsonRes.out) as PolicyProveReport;
    expect(report).toMatchObject({ ok: false, exitCode: 4, scenarios: { failed: 0 }, fuzz: { divergences: [] } });
    expect(report.split?.firestore).toMatchObject({ ok: false, checked: 0, passed: 0, skippedUnsupported: 20 });
    expect(report.targetErrors).toBeUndefined();
    const splitDiag = report.diagnostics.find((d) => d.code === 'SPLIT_PROOF_FAILURE');
    expect(splitDiag).toMatchObject({ severity: 'error', stage: 'split', target: 'firestore' });
    expect(splitDiag?.message).toContain('skipped all 20 cases as unsupported');
    expect(splitDiag?.message).toContain('--no-verify-split');

    const textRes = await runProve([...baseArgs, '--no-esm-verify']);
    expect(textRes.code).toBe(POLICY_EXIT_PROOF);
    expect(textRes.out).toContain('pyric policy prove: FAILED');
    expect(textRes.out).toContain('split firestore: FAILED (0/0 passed, mode=complete, divergences=0, skippedUnsupported=20)');
    expect(textRes.out).toContain('[ERROR SPLIT_PROOF_FAILURE]');
    expect(/^[\x00-\x7f]*$/.test(textRes.out)).toBe(true);

    const realApi = await loadPolicyExperimentalApi();
    let seenVerifySplit: boolean | undefined;
    const skippedRes = await runProve(['--no-verify-split', ...baseArgs, '--json'], {
      loadPolicyApi: async () => ({
        ...realApi,
        provePolicy(source, opts) {
          seenVerifySplit = opts?.verifySplit;
          return realApi.provePolicy(source, opts);
        },
      }),
    });
    expect(seenVerifySplit).toBe(false);
    expect(skippedRes.code).toBe(POLICY_EXIT_OK);
    const skippedReport = JSON.parse(skippedRes.out) as PolicyProveReport;
    expect(skippedReport.ok).toBe(true);
    expect(skippedReport.split).toBeUndefined();
    expect(skippedReport.diagnostics).toEqual([]);

    const explicitFalse = await runProve([...baseArgs, '--no-verify-split=false', '--no-esm-verify', '--json']);
    expect(explicitFalse.code).toBe(POLICY_EXIT_PROOF);
  });

  it('fails closed and surfaces targetErrors (exit 4), ignoring empty or undefined entries', async () => {
    const dir = makeTempDir();
    const pol = join(dir, 'builtin.policy');
    const fsFile = join(dir, 'fs.json');
    writeFileSync(pol, 'transition get { require one { return after.count == 1; } }\n');
    writeFileSync(fsFile, JSON.stringify({ 'after.count': 'request.resource.data.count' }));

    const jsonRes = await runProve([pol, '--firestore-bindings', fsFile, '--no-fuzz', '--json']);
    expect(jsonRes.code).toBe(POLICY_EXIT_PROOF);
    const report = JSON.parse(jsonRes.out) as PolicyProveReport;
    expect(report).toMatchObject({ ok: false, exitCode: 4 });
    expect(report.targetErrors?.firestore).toMatch(/builtin/);
    const diag = report.diagnostics.find((d) => d.code === 'TARGET_EVALUATOR_ERROR');
    expect(diag).toMatchObject({ severity: 'error', stage: 'proof', target: 'firestore' });
    expect(diag?.message).toMatch(/builtin/);

    // --no-verify-split must not mask target evaluator errors.
    const textRes = await runProve([pol, '--firestore-bindings', fsFile, '--no-fuzz', '--no-verify-split', '--no-esm-verify']);
    expect(textRes.code).toBe(POLICY_EXIT_PROOF);
    expect(textRes.out).toContain('pyric policy prove: FAILED');
    expect(textRes.out).toContain('target error (firestore):');
    expect(textRes.out).toContain('[ERROR TARGET_EVALUATOR_ERROR]');
    expect(/^[\x00-\x7f]*$/.test(textRes.out)).toBe(true);

    const okPol = join(dir, 'counter.policy');
    writeFileSync(okPol, COUNTER_POLICY);
    const realApi = await loadPolicyExperimentalApi();
    const patchApi = (extra: Partial<ReturnType<typeof realApi.provePolicy>>): Partial<PolicyCliDeps> => ({
      loadPolicyApi: async () => ({
        ...realApi,
        provePolicy: (source, opts) => ({ ...realApi.provePolicy(source, opts), ...extra }),
      }),
    });

    const emptyMsg = await runProve([okPol, '--no-fuzz', '--no-esm-verify', '--json'], patchApi({ ok: true, targetErrors: { rtdb: '' } }));
    expect(emptyMsg.code).toBe(POLICY_EXIT_PROOF);
    const emptyMsgReport = JSON.parse(emptyMsg.out) as PolicyProveReport;
    expect(emptyMsgReport.diagnostics[0]).toMatchObject({ code: 'TARGET_EVALUATOR_ERROR', target: 'rtdb' });
    expect(emptyMsgReport.diagnostics[0]?.message).toContain('unknown error');

    const emptyMaps = await runProve([okPol, '--no-fuzz', '--no-esm-verify', '--json'], patchApi({ split: {}, targetErrors: { firestore: undefined } }));
    expect(emptyMaps.code).toBe(POLICY_EXIT_OK);
    const emptyMapsReport = JSON.parse(emptyMaps.out) as PolicyProveReport;
    expect(emptyMapsReport.split).toBeUndefined();
    expect(emptyMapsReport.targetErrors).toBeUndefined();
  });

  it('fails closed on split divergences and rawProof.ok=false while preserving static/standalone exits', async () => {
    const dir = makeTempDir();
    const pol = join(dir, 'counter.policy');
    const fsFile = join(dir, 'fs.json');
    writeFileSync(pol, COUNTER_POLICY);
    writeFileSync(fsFile, JSON.stringify({ 'before.count': 'resource.data.count', 'after.count': 'request.resource.data.count' }));
    const realApi = await loadPolicyExperimentalApi();
    const withPatch = (patch: (base: ReturnType<typeof realApi.provePolicy>) => ReturnType<typeof realApi.provePolicy>): Partial<PolicyCliDeps> => ({
      loadPolicyApi: async () => ({ ...realApi, provePolicy: (source, opts) => patch(realApi.provePolicy(source, opts)) }),
    });
    const fast = [pol, '--no-fuzz', '--no-esm-verify', '--json'];

    const splitDiv = await runProve(
      [pol, '--firestore-bindings', fsFile, '--no-fuzz', '--no-esm-verify', '--json'],
      withPatch((base) => ({
        ...base,
        ok: true,
        split: {
          firestore: {
            ...base.split!.firestore!,
            ok: false,
            checked: 2,
            passed: 1,
            divergences: [{
              source: 'fuzz',
              nameOrIndex: 0,
              input: { before: { count: 1 }, after: { count: 3 }, input: {} },
              outcome: {
                target: 'firestore',
                parityOk: false,
                dbDecision: 'ALLOW',
                residual: { kind: 'verdict', ok: true, outcome: 'allow', fatal: false },
                composed: { decision: 'ALLOW', fatal: false },
                fullStandalone: { kind: 'verdict', ok: false, requirement: 'increment', outcome: 'false', fatal: false },
                mismatch: 'Fail-open divergence',
              },
            }],
          },
        },
      })),
    );
    expect(splitDiv.code).toBe(POLICY_EXIT_PROOF);
    const splitDivDiag = (JSON.parse(splitDiv.out) as PolicyProveReport).diagnostics[0];
    expect(splitDivDiag?.code).toBe('SPLIT_PROOF_FAILURE');
    expect(splitDivDiag?.message).toContain('1/2 passed');
    expect(splitDivDiag?.message).toContain('Fail-open divergence');

    const bareFalse = await runProve(fast, withPatch((base) => ({ ...base, ok: false })));
    expect(bareFalse.code).toBe(POLICY_EXIT_PROOF);
    expect((JSON.parse(bareFalse.out) as PolicyProveReport).diagnostics).toMatchObject([
      { severity: 'error', code: 'PROOF_FAILURE', stage: 'proof' },
    ]);

    const standFail = await runProve(fast, withPatch((base) => ({
      ...base,
      ok: false,
      standalone: { ok: false, exports: [], moduleBytes: 0, error: 'instantiation boom' },
    })));
    expect(standFail.code).toBe(POLICY_EXIT_PLACEMENT);
    expect((JSON.parse(standFail.out) as PolicyProveReport).diagnostics.map((d) => d.code)).toEqual(['STANDALONE_EMIT_ERROR']);

    const staticFail = await runProve(fast, withPatch((base) => ({
      ...base,
      ok: false,
      staticCheck: { ...base.staticCheck, ok: false, error: 'late static failure' },
      standalone: { ok: false, exports: [], moduleBytes: 0, error: 'Skipped due to static check failure' },
    })));
    expect(staticFail.code).toBe(POLICY_EXIT_STATIC);
    const staticReport = JSON.parse(staticFail.out) as PolicyProveReport;
    expect(staticReport.staticCheck.ok).toBe(false);
    expect(staticReport.diagnostics.map((d) => d.code)).toEqual(['STATIC_CHECK_ERROR']);
  });

  it('supports --storage-bindings placement reporting and ASCII human output', async () => {
    const dir = makeTempDir();
    const pol = join(dir, 'upload.policy');
    const storageFile = join(dir, 'storage.json');
    writeFileSync(pol, 'transition up { require small { return after.size <= 1024; } }\n');
    writeFileSync(storageFile, JSON.stringify({ 'after.size': 'request.resource.size' }));

    const res = await runProve([pol, '--storage-bindings', storageFile, '--no-fuzz']);
    expect(res.code).toBe(POLICY_EXIT_OK);
    expect(res.out).toContain('pyric policy prove: OK');
    expect(res.out).toContain('storage: 1/1 lowered (complete)');
    expect(/^[\x00-\x7f]*$/.test(res.out)).toBe(true);
  });

  it('surfaces AMBIGUOUS_DIVISION in prove JSON and text output with exit 0', async () => {
    const dir = makeTempDir();
    const pol = join(dir, 'step.policy');
    writeFileSync(
      pol,
      "use extension bounded;\nexport function step(s) { return {'x': s.x + 0.5, 'share': s.x / s.parts}; }\n",
    );

    const jsonRes = await runProve([pol, '--no-fuzz', '--json']);
    expect(jsonRes.code).toBe(POLICY_EXIT_OK);
    const report = JSON.parse(jsonRes.out) as PolicyProveReport;
    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(0);
    expect(report.staticCheck.warnings.map((w) => w.code)).toEqual(['AMBIGUOUS_DIVISION']);
    expect(report.diagnostics.map((d) => [d.severity, d.code])).toEqual([['warning', 'AMBIGUOUS_DIVISION']]);

    const textRes = await runProve([pol, '--no-fuzz', '--no-esm-verify']);
    expect(textRes.code).toBe(POLICY_EXIT_OK);
    expect(textRes.out).toContain('pyric policy prove: OK');
    expect(textRes.out).toContain('[WARNING AMBIGUOUS_DIVISION] (2:64)');
    expect(/^[\x00-\x7f]*$/.test(textRes.out)).toBe(true);
  });
});
