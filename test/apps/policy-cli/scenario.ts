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
  staticCheck: { ok: boolean; requirements: string[] };
}

interface ProveReport {
  schema: string;
  ok: boolean;
  exitCode: number;
  standalone: { ok: boolean; esmVerified: boolean };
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
});
