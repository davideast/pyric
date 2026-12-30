import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  discoverPlannedApps,
  discoverScenarios,
  planShards,
  selectPlannedApps,
  type Scenario,
} from '../../test/apps/shard-plan.ts';
import {
  appSelectionFile,
  CREATE_PYRIC_TEMPLATE_SCENARIOS,
  determineAuthDifferential,
  determineFirestoreDifferential,
  determinePackaging,
  determinePolicyOracle,
  determineReleaseProof,
  determineRtdbDifferential,
  determineStorageDifferential,
  parseNameStatus,
  scenariosNamedIn,
  selectAppScenarios,
  shadowSummary,
  SMOKE_SCENARIOS,
  type AppScenarioSelection,
} from './plan.ts';

const scenarios: Scenario[] = [
  { name: 'foo', slow: false },
  { name: 'bar', slow: false },
  { name: 'baz-2', slow: false },
  { name: 'sleepy', slow: true },
];

function pullRequest(input: { paths?: string[]; body?: string; labels?: string[]; renames?: Array<[string, string]> }): AppScenarioSelection {
  return selectAppScenarios({
    event: 'pull_request',
    labels: input.labels ?? [],
    paths: [
      ...(input.paths ?? []).map((path) => ({ path })),
      ...(input.renames ?? []).map(([previousPath, path]) => ({ path, previousPath })),
    ],
    body: input.body ?? '',
    scenarios,
  });
}

describe('app scenario selection', () => {
  test('a change to any file of a scenario selects that scenario', () => {
    for (const path of ['test/apps/foo/scenario.ts', 'test/apps/foo/package.json', 'test/apps/foo/src/deep/main.js']) {
      expect(pullRequest({ paths: [path] })).toEqual({ kind: 'some', apps: ['foo'] });
    }
  });

  test('each repository scenario is selected by a change to its own files', () => {
    const root = resolve(import.meta.dir, '../..');
    const real = discoverScenarios(root);
    expect(real.length).toBeGreaterThan(0);
    for (const { name, slow } of real) {
      const selection = selectAppScenarios({
        event: 'pull_request', labels: [], body: '', scenarios: real,
        paths: [{ path: `test/apps/${name}/scenario.ts` }],
      });
      expect(selection).toEqual(slow ? { kind: 'none' } : { kind: 'some', apps: [name] });
    }
  });

  test('a body naming test/apps/<name> selects that scenario', () => {
    expect(pullRequest({ body: 'Integration test: `test/apps/foo` drives the dev server.' })).toEqual({ kind: 'some', apps: ['foo'] });
    expect(pullRequest({ body: 'See test/apps/baz-2/scenario.ts and test/apps/bar.' })).toEqual({ kind: 'some', apps: ['bar', 'baz-2'] });
  });

  test('changed and named scenarios add up, each once', () => {
    expect(pullRequest({ paths: ['test/apps/bar/scenario.ts'], body: 'test/apps/foo and test/apps/bar' }))
      .toEqual({ kind: 'some', apps: ['bar', 'foo'] });
  });

  test('a body naming a path under test/apps that is no scenario selects nothing for it', () => {
    expect(pullRequest({ body: 'test/apps/run.ts, test/apps/README.md, test/apps/unknown, test/apps/' })).toEqual({ kind: 'none' });
  });

  test('a pull request that changes and names no scenario, and no code the scenarios run, selects none, so the jobs skip', () => {
    expect(pullRequest({ paths: ['packages/pyric/src/index.ts', 'packages/cli/src/rules/eval.ts', 'docs/x.md'] })).toEqual({ kind: 'none' });
    expect(pullRequest({ paths: [] })).toEqual({ kind: 'none' });
  });

  test('a change to the packing and install path selects every app, whatever the body says', () => {
    for (const path of [
      'scripts/pack-packages.sh',
      'scripts/lib/rewrite-workspace-deps.mjs',
      'scripts/build.sh',
      'bun.lock',
      'packages/cli/package.json',
      'packages/pyric/package.json',
      '.github/actions/restore-dist/action.yml',
      'scripts/ci/build-input-key.sh',
    ]) {
      expect(pullRequest({ paths: [path], body: 'No runtime path.' })).toEqual({ kind: 'all' });
    }
  });

  test('a change to code the scenarios run selects the smoke set, plus changed and named scenarios', () => {
    const smoke = [...SMOKE_SCENARIOS].sort();
    for (const path of [
      'packages/cli/src/serve/vite-plugin.ts',
      'packages/cli/src/register/index.ts',
      'packages/cli/src/next/with-pyric.ts',
      'packages/cli/src/bundler/edge-runtime.ts',
      'packages/cli/src/functions/runtime.ts',
      'packages/live/src/vite.ts',
      'packages/pyric-admin/src/database/index.ts',
      'packages/pyric/src/ai/broker/gemini-engine.ts',
    ]) {
      expect(pullRequest({ paths: [path], body: 'No runtime path.' })).toEqual({ kind: 'some', apps: smoke });
    }
    expect(pullRequest({ paths: ['packages/live/src/vite.ts', 'test/apps/foo/scenario.ts'], body: 'test/apps/bar' }))
      .toEqual({ kind: 'some', apps: [...smoke, 'bar', 'foo'].sort() });
  });

  test('a change to CLI commands or remote sandbox discovery also selects remote-sandbox-discovery', () => {
    const cliApps = [...SMOKE_SCENARIOS, 'remote-sandbox-discovery'].sort();
    for (const path of [
      'packages/cli/src/cli/serve.ts',
      'packages/cli/src/cli/sandbox-word-guard.ts',
      'packages/cli/src/remote/index.ts',
    ]) {
      expect(pullRequest({ paths: [path], body: 'No runtime path.' })).toEqual({ kind: 'some', apps: cliApps });
    }
    const real = discoverScenarios(resolve(import.meta.dir, '../..'));
    expect(real.find((scenario) => scenario.name === 'remote-sandbox-discovery')).toEqual({
      name: 'remote-sandbox-discovery',
      slow: false,
    });
  });

  test('a change under packages/create-pyric/ selects the template scenarios and the scenario harness unit tests (#2062)', () => {
    const root = resolve(import.meta.dir, '../..');
    const real = discoverScenarios(root);
    const expectedFast = [
      'create-pyric-chat-app-check',
      'create-pyric-chat-node-host',
      'create-pyric-node-template',
      'create-pyric-web-env',
      'nextjs-template',
      'run-names-hosted-for-in-page-vite',
    ];

    for (const path of [
      'packages/create-pyric/templates/chat/package.json',
      'packages/create-pyric/templates/chat/src/App.tsx',
      'packages/create-pyric/src/templates.ts',
      'packages/create-pyric/src/bin.ts',
    ]) {
      const selection = selectAppScenarios({
        event: 'pull_request',
        labels: [],
        paths: [{ path }],
        body: 'No runtime path.',
        scenarios: real,
      });
      expect(selection).toEqual({ kind: 'some', apps: expectedFast });
      if (selection.kind !== 'some') {
        throw new Error('expected targeted template scenario selection');
      }
      const shardPlan = planShards(
        selectPlannedApps(discoverPlannedApps(root), selection.apps),
        {},
        { scope: 'selected' },
      );
      expect(shardPlan.apps).toEqual(expectedFast);
      expect(shardPlan.shards.filter((shard) => shard.runnerTests)).toHaveLength(1);
    }

    const workflowText = readFileSync(resolve(root, '.github/workflows/build.yml'), 'utf8');
    expect(workflowText).toContain('test/apps/dependency-store.test.ts');

    const chatHelperUsers = new Set<string>();
    const segmentedBin = /['"]create-pyric['"]\s*,\s*['"]dist['"]\s*,\s*['"]bin\.js['"]/;
    for (const { name } of real) {
      const scenarioSource = readFileSync(resolve(root, 'test/apps', name, 'scenario.ts'), 'utf8');
      const scaffoldsDirectly = scenarioSource.includes('create-pyric/dist/bin.js') || segmentedBin.test(scenarioSource);
      const usesChatHelper = scenarioSource.includes('../chat-template.ts') || scenarioSource.includes('../chat-template.js');
      if (scaffoldsDirectly || usesChatHelper) {
        chatHelperUsers.add(name);
      }
    }
    expect([...chatHelperUsers].sort()).toEqual([...CREATE_PYRIC_TEMPLATE_SCENARIOS].sort());
  });

  test('a change to session-capture, verify, rules-host, or reset/restore paths selects multi-service verify scenarios', () => {
    const verifyScenarios = ['rtdb-verify-reads-and-denials', 'storage-per-bucket-rules'];
    const smokeAndVerify = [...SMOKE_SCENARIOS, ...verifyScenarios].sort();

    for (const path of [
      'packages/cli/src/verify/index.ts',
      'packages/cli/src/verify/fixture.ts',
      'packages/cli/src/verify/staging/session.ts',
      'packages/cli/src/bridge/surface/fixture.ts',
      'packages/cli/src/bridge/surface/seed-apply.ts',
      'packages/cli/src/bridge/surface/methods/sandbox/reset.ts',
      'packages/cli/src/bridge/surface/methods/sandbox/restore.ts',
      'packages/cli/src/bridge/surface/methods/sandbox/saveCapture.ts',
      'packages/cli/src/bridge/surface/methods/sandbox/openCapture.ts',
      'packages/cli/src/bridge/surface/methods/sandbox/exportFixture.ts',
      'packages/cli/src/bridge/surface/methods/sandbox/seedFromFixture.ts',
    ]) {
      expect(pullRequest({ paths: [path], body: 'No runtime path.' })).toEqual({ kind: 'some', apps: verifyScenarios });
    }

    for (const path of [
      'packages/cli/src/serve/session-capture-fixture.ts',
      'packages/cli/src/serve/capture-store.ts',
      'packages/cli/src/serve/state-capture-route.ts',
      'packages/cli/src/serve/storage-rules-install.ts',
      'packages/cli/src/serve/database-instance-rules-host.ts',
      'packages/cli/src/serve/hosted/capture-preservation.ts',
      'packages/cli/src/serve/hosted/runtime.ts',
      'packages/cli/src/serve/worker/serve-init.ts',
      'packages/cli/src/serve/worker/worker-boot.ts',
      'packages/cli/src/serve/worker/entry.ts',
      'packages/cli/src/serve/worker/host/rules.ts',
      'packages/cli/src/serve/entries/runtime.ts',
    ]) {
      expect(pullRequest({ paths: [path], body: 'No runtime path.' })).toEqual({ kind: 'some', apps: smokeAndVerify });
    }

    const smokeOnly = [...SMOKE_SCENARIOS].sort();
    for (const path of [
      'packages/cli/src/serve/vite-plugin.ts',
      'packages/cli/src/serve/worker/host/clock.ts',
      'packages/cli/src/serve/entries/init.ts',
    ]) {
      expect(pullRequest({ paths: [path], body: 'No runtime path.' })).toEqual({ kind: 'some', apps: smokeOnly });
    }

    for (const path of [
      'packages/cli/src/bridge/surface/methods/sandbox/inspect.ts',
      'packages/cli/src/bridge/surface/methods/sandbox/events.ts',
      'packages/cli/src/rules/eval.ts',
      'packages/pyric/src/index.ts',
    ]) {
      expect(pullRequest({ paths: [path], body: 'No runtime path.' })).toEqual({ kind: 'none' });
    }

    const real = discoverScenarios(resolve(import.meta.dir, '../..'));
    for (const name of verifyScenarios) {
      expect(real.find((scenario) => scenario.name === name)).toEqual({ name, slow: false });
    }
  });

  test('the smoke set is 3 to 5 scenarios of this repository that are not slow, including split-port Next.js', () => {
    const real = discoverScenarios(resolve(import.meta.dir, '../..'));
    expect(SMOKE_SCENARIOS.length).toBeGreaterThanOrEqual(3);
    expect(SMOKE_SCENARIOS.length).toBeLessThanOrEqual(5);
    expect(SMOKE_SCENARIOS).toContain('nextjs-template');
    expect(SMOKE_SCENARIOS).toContain('nextjs16-firebase-imports');
    for (const name of SMOKE_SCENARIOS) {
      expect(real.find((scenario) => scenario.name === name)).toEqual({ name, slow: false });
    }
  });

  test('a slow scenario is left to the Slow app scenarios workflow', () => {
    expect(pullRequest({ paths: ['test/apps/sleepy/scenario.ts'], body: 'test/apps/sleepy' })).toEqual({ kind: 'none' });
    expect(pullRequest({ paths: ['test/apps/sleepy/scenario.ts', 'test/apps/foo/x.ts'] })).toEqual({ kind: 'some', apps: ['foo'] });
  });

  test('a rename selects the scenario on either side', () => {
    expect(pullRequest({ renames: [['test/apps/foo/a.ts', 'test/other/a.ts']] })).toEqual({ kind: 'some', apps: ['foo'] });
    expect(pullRequest({ renames: [['test/other/a.ts', 'test/apps/bar/a.ts']] })).toEqual({ kind: 'some', apps: ['bar'] });
  });

  test('a change to the runner or any other shared file under test/apps selects every app', () => {
    for (const path of ['test/apps/run.ts', 'test/apps/driver.ts', 'test/apps/shard-plan.ts', 'test/apps/replay/replay.test.ts', 'test/apps/README.md']) {
      expect(pullRequest({ paths: [path] })).toEqual({ kind: 'all' });
    }
  });

  test('a scenario directory this checkout no longer has counts as shared, so every app runs', () => {
    expect(pullRequest({ paths: ['test/apps/removed-app/scenario.ts'] })).toEqual({ kind: 'all' });
  });

  test('a change to the workflow that runs the scenarios selects every app', () => {
    expect(pullRequest({ paths: ['.github/workflows/build.yml'] })).toEqual({ kind: 'all' });
  });

  test('the ci-full and ci-slow-scenarios labels select every app', () => {
    for (const label of ['ci-full', 'ci-slow-scenarios']) {
      expect(pullRequest({ labels: [label] })).toEqual({ kind: 'all' });
    }
    expect(pullRequest({ labels: ['ci-packaging'] })).toEqual({ kind: 'none' });
  });

  test('every app runs outside pull requests: main, the nightly run, a merge group, a manual run', () => {
    for (const event of ['push', 'schedule', 'merge_group', 'workflow_dispatch'] as const) {
      expect(selectAppScenarios({ event, labels: [], paths: [], body: '', scenarios })).toEqual({ kind: 'all' });
    }
  });

  test('the planner file names the selected apps, or every app otherwise', () => {
    expect(appSelectionFile({ kind: 'some', apps: ['bar', 'foo'] })).toBe('{"apps":["bar","foo"]}\n');
    expect(appSelectionFile({ kind: 'all' })).toBe('{"apps":"all"}\n');
    expect(appSelectionFile({ kind: 'none' })).toBe('{"apps":"all"}\n');
  });

  test('the plan job hands the body to plan.ts and its selection to the shard planner', () => {
    type Step = { id?: string; run?: string; env?: Record<string, string> };
    const workflow = Bun.YAML.parse(readFileSync(resolve(import.meta.dir, '../../.github/workflows/build.yml'), 'utf8')) as {
      jobs: Record<string, { steps?: Step[] }>;
    };
    const steps = workflow.jobs.plan?.steps ?? [];
    const select = steps.findIndex((step) => step.id === 'plan');
    const shards = steps.findIndex((step) => step.id === 'app-plan');
    expect(steps[select]?.env?.CI_PR_BODY).toBe('${{ github.event.pull_request.body }}');
    expect(steps[select]?.run).toBe('bun scripts/ci/plan.ts');
    expect(steps[shards]?.run).toContain('--apps test-results/app-selection.json');
    expect(shards).toBeGreaterThan(select);
  });

  test('names come from every test/apps/<name> mention, punctuation left off', () => {
    expect(scenariosNamedIn('`test/apps/foo`, test/apps/bar. (test/apps/baz-2)')).toEqual(['foo', 'bar', 'baz-2']);
  });

  test('graph selection catches transitive published runtime changes in pyric auth and rules engine', () => {
    const smoke = [...SMOKE_SCENARIOS].sort();
    expect(pullRequest({ paths: ['packages/pyric/src/auth/providers.ts'] })).toEqual({ kind: 'some', apps: smoke });
    expect(pullRequest({ paths: ['packages/rules/src/simulator/handler.ts'] })).toEqual({ kind: 'some', apps: smoke });
  });
});

describe('RTDB differential selection', () => {
  test('runs for a pull request touching the served hosts, the RTDB engine, or the rules engine', () => {
    for (const path of [
      'packages/cli/src/serve/worker/host/rtdb.ts',
      'packages/pyric/src/database/listeners.ts',
      'packages/pyric/src/rules/internal/rtdb.ts',
      'packages/rules/src/internal/rtdb.ts',
      'packages/cli/test/serve/rtdb-differential/generator.ts',
    ]) {
      expect(determineRtdbDifferential({ event: 'pull_request', paths: [{ path }] })).toBe(true);
    }
  });

  test('runs for a rename out of a selected directory', () => {
    expect(determineRtdbDifferential({
      event: 'pull_request',
      paths: [{ path: 'packages/cli/src/other.ts', previousPath: 'packages/cli/src/serve/other.ts' }],
    })).toBe(true);
  });

  test('skips a pull request that touches none of them', () => {
    expect(determineRtdbDifferential({ event: 'pull_request', paths: [{ path: 'packages/pyric/src/storage/index.ts' }] })).toBe(false);
  });

  test('always runs outside pull requests', () => {
    expect(determineRtdbDifferential({ event: 'schedule', paths: [] })).toBe(true);
    expect(determineRtdbDifferential({ event: 'push', paths: [] })).toBe(true);
    expect(determineRtdbDifferential({ event: 'merge_group', paths: [] })).toBe(true);
  });
});

describe('Firestore differential selection', () => {
  test('runs for a pull request touching served hosts, remote bridge, Firestore, sandbox, or rules', () => {
    for (const path of [
      'packages/cli/src/serve/worker/host/firestore-writes.ts',
      'packages/cli/src/remote/index.ts',
      'packages/cli/src/bridge/protocol.ts',
      'packages/cli/src/register/client/firestore.ts',
      'packages/pyric/src/firestore/transactions.ts',
      'packages/pyric/src/sandbox/admin-firestore/remote/value-codec.ts',
      'packages/pyric/src/rules/index.ts',
      'packages/rules/src/simulator/evaluator.ts',
      'packages/cli/test/serve/firestore-differential/generator.ts',
    ]) {
      expect(determineFirestoreDifferential({ event: 'pull_request', paths: [{ path }] })).toBe(true);
    }
  });

  test('runs for a rename out of a selected directory', () => {
    expect(determineFirestoreDifferential({
      event: 'pull_request',
      paths: [{ path: 'packages/cli/src/other.ts', previousPath: 'packages/cli/src/serve/other.ts' }],
    })).toBe(true);
  });

  test('skips a pull request that touches none of them', () => {
    expect(determineFirestoreDifferential({
      event: 'pull_request',
      paths: [{ path: 'packages/pyric/src/storage/index.ts' }],
    })).toBe(false);
  });

  test('always runs outside pull requests', () => {
    expect(determineFirestoreDifferential({ event: 'schedule', paths: [] })).toBe(true);
    expect(determineFirestoreDifferential({ event: 'push', paths: [] })).toBe(true);
    expect(determineFirestoreDifferential({ event: 'merge_group', paths: [] })).toBe(true);
  });
});

describe('Auth and Storage differential selection', () => {
  test('selects Auth differential on Auth, served host, or harness changes and skips unrelated services', () => {
    for (const path of [
      'packages/pyric/src/auth/sandbox-backend.ts',
      'packages/cli/src/serve/worker/host-auth.ts',
      'packages/cli/src/register/client/auth.ts',
      'packages/cli/test/serve/auth-differential/generator.ts',
    ]) {
      expect(determineAuthDifferential({ event: 'pull_request', paths: [{ path }] }), path).toBe(true);
    }
    expect(determineAuthDifferential({ event: 'pull_request', paths: [{ path: 'packages/pyric/src/storage/index.ts' }] })).toBe(false);
    expect(determineAuthDifferential({ event: 'schedule', paths: [] })).toBe(true);
    expect(determineAuthDifferential({ event: 'push', paths: [] })).toBe(true);
    expect(determineAuthDifferential({ event: 'merge_group', paths: [] })).toBe(true);
  });

  test('selects Storage differential on Storage, served host, rules, or harness changes and skips unrelated services', () => {
    for (const path of [
      'packages/pyric/src/storage/metadata.ts',
      'packages/cli/src/serve/worker/host/storage.ts',
      'packages/cli/src/register/client/storage.ts',
      'packages/rules/src/simulator/evaluator.ts',
      'packages/cli/test/serve/storage-differential/generator.ts',
    ]) {
      expect(determineStorageDifferential({ event: 'pull_request', paths: [{ path }] }), path).toBe(true);
    }
    expect(determineStorageDifferential({ event: 'pull_request', paths: [{ path: 'packages/pyric/src/database/index.ts' }] })).toBe(false);
    expect(determineStorageDifferential({ event: 'schedule', paths: [] })).toBe(true);
    expect(determineStorageDifferential({ event: 'push', paths: [] })).toBe(true);
    expect(determineStorageDifferential({ event: 'merge_group', paths: [] })).toBe(true);
  });
});

describe('policy oracle selection', () => {
  test('runs for a pull request touching @pyric/rules, the oracle, or planner inputs', () => {
    for (const path of [
      'packages/rules/src/policy/index.ts',
      'packages/rules/src/simulator/evaluator.ts',
      'packages/rules/package.json',
      'experiments/policy-oracle/arcade/replay',
      'experiments/policy-oracle/core/oracle.py',
      '.github/workflows/build.yml',
      'scripts/ci/plan.ts',
      'scripts/ci/graph-plan.ts',
    ]) {
      expect(determinePolicyOracle({ event: 'pull_request', paths: [{ path }] }), path).toBe(true);
    }
  });

  test('runs for a rename out of the oracle directory', () => {
    expect(determinePolicyOracle({
      event: 'pull_request',
      paths: [{ path: 'docs/moved.md', previousPath: 'experiments/policy-oracle/README.md' }],
    })).toBe(true);
  });

  test('skips a pull request that touches unrelated packages', () => {
    expect(determinePolicyOracle({
      event: 'pull_request',
      paths: [{ path: 'packages/pyric/src/storage/index.ts' }],
    })).toBe(false);
  });

  test('always runs outside pull requests', () => {
    expect(determinePolicyOracle({ event: 'schedule', paths: [] })).toBe(true);
    expect(determinePolicyOracle({ event: 'push', paths: [] })).toBe(true);
    expect(determinePolicyOracle({ event: 'merge_group', paths: [] })).toBe(true);
  });
});

describe('CI change input', () => {
  test('preserves both sides of renames and ordinary changed paths', () => {
    expect(parseNameStatus('M\0README.md\0R100\0docs/old.md\0docs/new.md\0D\0gone.txt\0')).toEqual([
      { path: 'README.md' },
      { path: 'docs/new.md', previousPath: 'docs/old.md' },
      { path: 'gone.txt' },
    ]);
  });

  test('forces packaging gate on push to main', () => {
    expect(determinePackaging({ event: 'push', labels: [], paths: [] })).toBe(true);
  });

  test('forces packaging gate when ci-packaging label is present', () => {
    expect(determinePackaging({ event: 'pull_request', labels: ['ci-packaging'], paths: [] })).toBe(true);
  });

  test('forces packaging gate when changed paths require packaging proof', () => {
    expect(determinePackaging({ event: 'pull_request', labels: [], paths: [{ path: 'packages/pyric/package.json' }] })).toBe(true);
  });

  test('skips packaging gate when no packaging proof required on PR', () => {
    expect(determinePackaging({ event: 'pull_request', labels: [], paths: [{ path: 'README.md' }] })).toBe(false);
  });

  test('forces packaging gate on a merge group, which carries no labels', () => {
    expect(determinePackaging({ event: 'merge_group', labels: [], paths: [] })).toBe(true);
  });

  test('forces packaging gate on merge-queue staging and main workflow dispatches, not arbitrary branch dispatches', () => {
    expect(determinePackaging({ event: 'workflow_dispatch', ref: 'refs/heads/merge-queue/staging', labels: [], paths: [] })).toBe(true);
    expect(determinePackaging({ event: 'workflow_dispatch', ref: 'refs/heads/main', labels: [], paths: [] })).toBe(true);
    expect(determinePackaging({ event: 'workflow_dispatch', ref: 'refs/heads/auto-revert/abc', labels: [], paths: [] })).toBe(false);
  });
});

describe('release proof selection (install matrix and standalone smoke)', () => {
  test('a pull request opts in with the ci-packaging label only', () => {
    expect(determineReleaseProof({ event: 'pull_request', labels: ['ci-packaging'] })).toBe(true);
    expect(determineReleaseProof({ event: 'pull_request', labels: [] })).toBe(false);
    expect(determineReleaseProof({ event: 'pull_request', labels: ['ci-full'] })).toBe(false);
  });

  test('a merge group always runs it, since one of its pull requests may carry the label', () => {
    expect(determineReleaseProof({ event: 'merge_group', labels: [] })).toBe(true);
  });

  test('push, schedule and default dispatch keep today\'s behavior, while dispatchReleaseProof opts a staged PR in', () => {
    for (const event of ['push', 'schedule', 'workflow_dispatch'] as const) {
      expect(determineReleaseProof({ event, labels: [] })).toBe(false);
    }
    expect(determineReleaseProof({ event: 'workflow_dispatch', labels: [], dispatchReleaseProof: true })).toBe(true);
  });
});

describe('shadow check set record', () => {
  type Job = { outputs?: Record<string, string> };
  const workflow = Bun.YAML.parse(readFileSync(resolve(import.meta.dir, '../../.github/workflows/build.yml'), 'utf8')) as { jobs: Record<string, Job> };

  test('the plan job exposes the shadow selection as an output', () => {
    expect(workflow.jobs.plan?.outputs?.['shadow-check-set']).toBe('${{ steps.plan.outputs.shadow-check-set }}');
  });

  test('nothing in the workflow reads the shadow selection, so it gates nothing', () => {
    const text = readFileSync(resolve(import.meta.dir, '../../.github/workflows/build.yml'), 'utf8');
    const uses = text.split('\n').filter((line) => line.includes('shadow-check-set') && !line.trimStart().startsWith('#'));
    expect(uses).toEqual(['      shadow-check-set: ${{ steps.plan.outputs.shadow-check-set }}']);
  });

  test('the job summary names the shadow selection and the set that gates', () => {
    const rulesOnly = shadowSummary({ shadowCheckSet: 'rules-only', checkSet: 'full' });
    expect(rulesOnly).toContain('`rules-only`');
    expect(rulesOnly).toContain('bun test --cwd packages/rules');
    expect(rulesOnly).toContain('`full`');
    expect(shadowSummary({ shadowCheckSet: 'none', checkSet: 'docs-only' })).not.toContain('packages/rules');
  });
});
