// Drives the packed `pyric policy` CLI (check, prove, and emit) in a project
// that installs only `@pyric/cli`, verifying lazy resolution of
// `@pyric/rules/experimental/policy`, structured JSON exit codes, and a real
// Node import of the emitted standalone ES module.
import assert from 'node:assert/strict';
import { scenario } from '../driver.ts';

interface CheckReport {
  schema: string;
  ok: boolean;
  exitCode: number;
  kind: string;
  staticCheck: {
    ok: boolean;
    requirements: string[];
    warnings?: Array<{ code: string; span?: { location: string } }>;
  };
  diagnostics?: Array<{ severity: string; code: string }>;
  cost?: {
    boundedOps: Array<{ op: string; limit: number; estimatedWorstCaseUnits: number }>;
  };
}

interface ProveReport {
  schema: string;
  ok: boolean;
  exitCode: number;
  diagnostics?: Array<{ severity: string; code: string; target?: string; message: string }>;
  standalone: { ok: boolean; esmVerified: boolean };
  split?: Record<string, { ok: boolean; checked: number; passed: number; skippedUnsupported: number }>;
  targetErrors?: Record<string, string>;
  scenarios: { total: number; passed: number; failed: number };
  fuzz: { casesRun: number; failed: number; divergences: unknown[] };
  counterexamples: Array<{ name?: string; requirement?: string }>;
}

interface EmitReport {
  schema: string;
  ok: boolean;
  exitCode: number;
  artifacts: Array<{ path: string }>;
}

export default scenario(async (app) => {
  await app.step('pyric policy check validates complete Firestore placement', async () => {
    const { code, output } = await app.pyric([
      'policy',
      'check',
      'policy.rules',
      '--firestore-bindings',
      'firestore.bindings.json',
      '--mode',
      'complete',
      '--json',
    ]);
    assert.equal(code, 0, output);
    const report = JSON.parse(output) as CheckReport;
    assert.equal(report.schema, 'pyric.policy.check.v1');
    assert.equal(report.ok, true);
    assert.equal(report.exitCode, 0);
    assert.equal(report.kind, 'transition');
    assert.deepEqual(report.staticCheck.requirements, ['nextCount', 'sameOwner']);
  });

  await app.step('pyric policy prove replays scenarios, verifies ESM, and fuzzes cleanly', async () => {
    const { code, output } = await app.pyric([
      'policy',
      'prove',
      'policy.rules',
      '--firestore-bindings',
      'firestore.bindings.json',
      '--scenarios',
      'scenarios.json',
      '--seed',
      '42',
      '--fuzz-cases',
      '16',
      '--json',
    ]);
    assert.equal(code, 0, output);
    const report = JSON.parse(output) as ProveReport;
    assert.equal(report.schema, 'pyric.policy.prove.v1');
    assert.equal(report.ok, true);
    assert.equal(report.standalone.esmVerified, true);
    assert.equal(report.scenarios.passed, 2);
    assert.equal(report.scenarios.failed, 0);
    assert.equal(report.fuzz.casesRun, 16);
    assert.deepEqual(report.fuzz.divergences, []);
    assert.equal(report.split?.firestore?.ok, true);
    assert.equal(report.targetErrors, undefined);
  });

  await app.step('pyric policy prove exits 4 with a counterexample on scenario mismatch', async () => {
    const { code, output } = await app.pyric([
      'policy',
      'prove',
      'policy.rules',
      '--scenarios',
      'failing-scenarios.json',
      '--no-fuzz',
      '--json',
    ]);
    assert.equal(code, 4, output);
    const report = JSON.parse(output) as ProveReport;
    assert.equal(report.ok, false);
    assert.equal(report.exitCode, 4);
    assert.equal(report.counterexamples[0]?.name, 'unexpected-skip');
    assert.equal(report.counterexamples[0]?.requirement, 'nextCount');
  });

  await app.step('pyric policy prove fails closed on unsupported split bindings and targetErrors', async () => {
    app.writeFile(
      'wildcard.rules',
      [
        'transition itemScopeUpdate {',
        '  require sameScope {',
        '    return input.pathOwner == before.ownerId && after.ownerId == before.ownerId;',
        '  }',
        '}',
        '',
      ].join('\n'),
    );
    app.writeFile(
      'wildcard.bindings.json',
      JSON.stringify({
        'input.pathOwner': 'ownerId',
        'before.ownerId': 'resource.data.ownerId',
        'after.ownerId': 'request.resource.data.ownerId',
      }),
    );

    const blocked = await app.pyric([
      'policy',
      'prove',
      'wildcard.rules',
      '--firestore-bindings',
      'wildcard.bindings.json',
      '--seed',
      '42',
      '--fuzz-cases',
      '16',
      '--json',
    ]);
    assert.equal(blocked.code, 4, blocked.output);
    const blockedReport = JSON.parse(blocked.output) as ProveReport;
    assert.equal(blockedReport.ok, false);
    assert.equal(blockedReport.exitCode, 4);
    assert.equal(blockedReport.split?.firestore?.ok, false);
    assert.equal(blockedReport.split?.firestore?.checked, 0);
    assert.equal(blockedReport.split?.firestore?.skippedUnsupported, 16);
    assert.ok(
      blockedReport.diagnostics?.some((d) => d.code === 'SPLIT_PROOF_FAILURE' && d.target === 'firestore'),
      blocked.output,
    );

    const skipped = await app.pyric([
      'policy',
      'prove',
      'wildcard.rules',
      '--firestore-bindings',
      'wildcard.bindings.json',
      '--seed',
      '42',
      '--fuzz-cases',
      '16',
      '--no-verify-split',
      '--json',
    ]);
    assert.equal(skipped.code, 0, skipped.output);
    const skippedReport = JSON.parse(skipped.output) as ProveReport;
    assert.equal(skippedReport.ok, true);
    assert.equal(skippedReport.exitCode, 0);
    assert.equal(skippedReport.split, undefined);

    app.writeFile('builtin-name.rules', 'transition get { require one { return after.count == 1; } }\n');
    app.writeFile('builtin-name.bindings.json', JSON.stringify({ 'after.count': 'request.resource.data.count' }));

    const targetErr = await app.pyric([
      'policy',
      'prove',
      'builtin-name.rules',
      '--firestore-bindings',
      'builtin-name.bindings.json',
      '--no-fuzz',
      '--json',
    ]);
    assert.equal(targetErr.code, 4, targetErr.output);
    const targetErrReport = JSON.parse(targetErr.output) as ProveReport;
    assert.equal(targetErrReport.ok, false);
    assert.equal(targetErrReport.exitCode, 4);
    assert.match(targetErrReport.targetErrors?.firestore ?? '', /builtin/);
    assert.ok(
      targetErrReport.diagnostics?.some((d) => d.code === 'TARGET_EVALUATOR_ERROR' && d.target === 'firestore'),
      targetErr.output,
    );
  });

  await app.step('pyric policy emit writes Firestore rules and a runnable standalone module', async () => {
    const { code, output } = await app.pyric([
      'policy',
      'emit',
      'policy.rules',
      '--out-dir',
      'out',
      '--name',
      'item-step',
      '--firestore-bindings',
      'firestore.bindings.json',
      '--json',
    ]);
    assert.equal(code, 0, output);
    const report = JSON.parse(output) as EmitReport;
    assert.equal(report.schema, 'pyric.policy.emit.v1');
    assert.equal(report.ok, true);
    assert.ok(report.artifacts.length >= 2, output);

    const emittedRules = app.readFile('out/item-step.firestore.rules');
    assert.match(emittedRules, /request\.resource\.data\.count/);
    assert.match(emittedRules, /request\.resource\.data\.ownerId/);

    const run = await app.command('node', ['verify-emitted.mjs']);
    assert.equal(run.code, 0, run.output);
    const line = run.output.trim().split('\n').at(-1) ?? '';
    assert.deepEqual(JSON.parse(line), {
      allowedOk: true,
      deniedOk: false,
      deniedRequirement: 'sameOwner',
    });
  });

  await app.step('pyric policy check reports AMBIGUOUS_DIVISION with exit 0 and silences float()', async () => {
    app.writeFile(
      'division.policy',
      "use extension bounded;\nexport function step(s) { return {'x': s.x + 0.5, 'share': s.x / s.parts}; }\n",
    );
    const warned = await app.pyric(['policy', 'check', 'division.policy', '--json']);
    assert.equal(warned.code, 0, warned.output);
    const report = JSON.parse(warned.output) as CheckReport;
    assert.equal(report.ok, true);
    assert.equal(report.exitCode, 0);
    assert.deepEqual(report.staticCheck.warnings?.map((w) => [w.code, w.span?.location]), [
      ['AMBIGUOUS_DIVISION', '2:64'],
    ]);
    assert.deepEqual(report.diagnostics?.map((d) => [d.severity, d.code]), [
      ['warning', 'AMBIGUOUS_DIVISION'],
    ]);

    app.writeFile(
      'division-clean.policy',
      'use extension bounded;\nexport function step(s) { return float(s.x) / s.parts; }\n',
    );
    const clean = await app.pyric(['policy', 'check', 'division-clean.policy', '--json']);
    assert.equal(clean.code, 0, clean.output);
    const cleanReport = JSON.parse(clean.output) as CheckReport;
    assert.equal(cleanReport.ok, true);
    assert.deepEqual(cleanReport.staticCheck.warnings, []);
    assert.deepEqual(cleanReport.diagnostics, []);
  });

  await app.step('pyric policy check reports BOUNDED_LIMIT_TOO_SMALL with exit 0 and clears when raised', async () => {
    app.writeFile(
      'concat-tight.policy',
      'use extension bounded;\nexport function join(a, b, flag) { return bounded.concat([bounded.map(a, x => x, 4), bounded.map(b, x => x, 4), when(flag, 1)], 8); }\n',
    );
    const warned = await app.pyric(['policy', 'check', 'concat-tight.policy', '--json']);
    assert.equal(warned.code, 0, warned.output);
    const report = JSON.parse(warned.output) as CheckReport;
    assert.equal(report.ok, true);
    assert.equal(report.exitCode, 0);
    assert.deepEqual(report.staticCheck.warnings?.map((w) => [w.code, w.span?.location]), [
      ['BOUNDED_LIMIT_TOO_SMALL', '2:43'],
    ]);
    assert.deepEqual(report.diagnostics?.map((d) => [d.severity, d.code]), [
      ['warning', 'BOUNDED_LIMIT_TOO_SMALL'],
    ]);

    app.writeFile(
      'concat-ok.policy',
      'use extension bounded;\nexport function join(a, b, flag) { return bounded.concat([bounded.map(a, x => x, 4), bounded.map(b, x => x, 4), when(flag, 1)], 9); }\n',
    );
    const clean = await app.pyric(['policy', 'check', 'concat-ok.policy', '--json']);
    assert.equal(clean.code, 0, clean.output);
    const cleanReport = JSON.parse(clean.output) as CheckReport;
    assert.equal(cleanReport.ok, true);
    assert.deepEqual(cleanReport.staticCheck.warnings, []);
    assert.deepEqual(cleanReport.diagnostics, []);
  });

  await app.step('pyric policy check accepts unary arrow let blocks and counts nested let cost', async () => {
    app.writeFile(
      'unary-let.policy',
      [
        'use extension bounded;',
        'export function nested(rows) {',
        '  return bounded.map(rows, row => { let inner = bounded.map(row, y => y + 1, 4); return inner; }, 2);',
        '}',
        '',
      ].join('\n'),
    );
    const res = await app.pyric(['policy', 'check', 'unary-let.policy', '--json']);
    assert.equal(res.code, 0, res.output);
    const report = JSON.parse(res.output) as CheckReport;
    assert.equal(report.ok, true);
    assert.deepEqual(
      report.cost?.boundedOps.map((b) => [b.op, b.limit, b.estimatedWorstCaseUnits]),
      [
        ['bounded.map', 4, 17],
        ['bounded.map', 2, 41],
      ],
    );
  });
});
