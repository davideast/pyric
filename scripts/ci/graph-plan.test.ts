import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { discoverScenarios } from '../../test/apps/shard-plan.ts';
import {
  buildWorkspaceGraph,
  forwardClosure,
  isEveryAppPipelineInput,
  matchesAuthDifferentialGraph,
  matchesFirestoreDifferentialGraph,
  matchesPolicyOracleGraph,
  matchesRtdbDifferentialGraph,
  matchesStorageDifferentialGraph,
  selectGraphAppSignals,
} from './graph-plan.ts';
import {
  CREATE_PYRIC_TEMPLATE_SCENARIOS,
  determineAuthDifferential,
  determineFirestoreDifferential,
  determineRtdbDifferential,
  determineStorageDifferential,
  selectAppScenarios,
  SMOKE_SCENARIOS,
} from './plan.ts';

const ROOT = resolve(import.meta.dir, '../..');
const scenarios = discoverScenarios(ROOT);

describe('workspace manifest and module import graph selector', () => {
  test('discovers published workspace manifests and maps export/bin entries to src/', () => {
    const graph = buildWorkspaceGraph(ROOT);
    const published = graph.packages.filter((pkg) => !pkg.private).map((pkg) => pkg.name).sort();
    expect(published).toEqual([
      '@pyric/cli',
      '@pyric/live',
      '@pyric/rules',
      '@pyric/studio',
      '@pyric/ui',
      'create-pyric',
      'pyric',
      'pyric-admin',
    ]);
    const cli = graph.packages.find((pkg) => pkg.name === '@pyric/cli')!;
    expect(cli.entrySources).toContain('packages/cli/src/vite.ts');
    expect(cli.entrySources).toContain('packages/cli/src/register/index.ts');
    expect(cli.entrySources).toContain('packages/cli/src/cli/index.ts');
  });

  test('closes historical app-scenario gaps (#1498/#1480 pyric auth, #1449 rules engine) via transitive import closure', () => {
    const smoke = [...SMOKE_SCENARIOS].sort();
    for (const path of [
      'packages/pyric/src/auth/providers.ts',
      'packages/rules/src/simulator/handler.ts',
      'packages/pyric/src/firestore/transactions.ts',
    ]) {
      expect(selectAppScenarios({
        event: 'pull_request',
        labels: [],
        paths: [{ path }],
        body: '',
        scenarios,
      })).toEqual({ kind: 'some', apps: smoke });
    }
  });

  test('unplaced CI, workflow, lockfile, and published package manifest files fail closed to every app', () => {
    for (const path of [
      '.github/workflows/build.yml',
      '.github/workflows/slow-scenarios.yml',
      '.github/actions/restore-dist/action.yml',
      'scripts/ci/plan.ts',
      'scripts/ci/graph-plan.ts',
      'scripts/ci/required.ts',
      'scripts/ci/check-set.ts',
      'scripts/fixtures/cli-release-contract.json',
      'package.json',
      'bun.lock',
      'packages/rules/package.json',
      'packages/ui/package.json',
    ]) {
      expect(isEveryAppPipelineInput(path, ROOT)).toBe(true);
      expect(selectAppScenarios({
        event: 'pull_request',
        labels: [],
        paths: [{ path }],
        body: '',
        scenarios,
      })).toEqual({ kind: 'all' });
    }
    expect(isEveryAppPipelineInput('packages/site-docs/package.json', ROOT)).toBe(false);
    expect(isEveryAppPipelineInput('packages/cli/package.json', ROOT)).toBe(true);
    expect(isEveryAppPipelineInput('packages/cli/src/rules/eval.ts', ROOT)).toBe(false);
  });

  test('non-code fixtures under differential directories trigger their gate via owned directory placement', () => {
    expect(determineRtdbDifferential({
      event: 'pull_request',
      paths: [{ path: 'packages/cli/test/serve/rtdb-differential/fixtures/new-seed.json' }],
    })).toBe(true);
    expect(determineFirestoreDifferential({
      event: 'pull_request',
      paths: [{ path: 'packages/cli/test/serve/firestore-differential/fixtures/new-seed.json' }],
    })).toBe(true);
    expect(determineAuthDifferential({
      event: 'pull_request',
      paths: [{ path: 'packages/cli/test/serve/auth-differential/fixtures/new-seed.json' }],
    })).toBe(true);
    expect(determineStorageDifferential({
      event: 'pull_request',
      paths: [{ path: 'packages/cli/test/serve/storage-differential/fixtures/new-seed.json' }],
    })).toBe(true);
  });

  test('differential graphs isolate unrelated sibling service adapters while catching transitive deps', () => {
    // Transitive deps imported through service entries and pyric/sandbox/internal
    expect(matchesRtdbDifferentialGraph([{ path: 'packages/pyric/src/database/replay.ts' }], ROOT)).toBe(true);
    expect(matchesFirestoreDifferentialGraph([{ path: 'packages/pyric/src/sandbox/internal/index.ts' }], ROOT)).toBe(true);
    expect(matchesAuthDifferentialGraph([{ path: 'packages/pyric/src/auth/providers.ts' }], ROOT)).toBe(true);
    expect(matchesStorageDifferentialGraph([{ path: 'packages/pyric/src/storage/metadata.ts' }], ROOT)).toBe(true);
    // Sibling service adapters remain isolated
    expect(matchesRtdbDifferentialGraph([{ path: 'packages/pyric/src/storage/index.ts' }], ROOT)).toBe(false);
    expect(matchesFirestoreDifferentialGraph([{ path: 'packages/pyric/src/storage/index.ts' }], ROOT)).toBe(false);
    expect(matchesAuthDifferentialGraph([{ path: 'packages/pyric/src/storage/index.ts' }], ROOT)).toBe(false);
    expect(matchesStorageDifferentialGraph([{ path: 'packages/pyric/src/database/index.ts' }], ROOT)).toBe(false);
  });

  test('policy oracle graph covers @pyric/rules exports, grammars, stdlib, and oracle files while isolating unrelated packages', () => {
    for (const path of [
      'experiments/policy-oracle/core/oracle.py',
      'experiments/policy-oracle/suites/real-world/multi-tenant-rbac/claims/role-hierarchy-access/v1/claim.json',
      'packages/rules/src/policy/prove.ts',
      'packages/rules/src/modules/stdlib-content.ts',
      'packages/rules/src/modules/stdlib/auth.rules',
      'packages/rules/scripts/inline-stdlib.ts',
      'packages/rules/src/grammar/FirestoreRules.ohm',
      'packages/rules/src/rtdb/grammar/RtdbExpr.ohm',
      'packages/rules/src/internal/node.ts',
      'packages/rules/src/internal/storage.ts',
      'packages/rules/package.json',
      'scripts/ci/policy-oracle.sh',
      'bun.lock',
    ]) {
      expect(matchesPolicyOracleGraph([{ path }], ROOT), path).toBe(true);
    }
    for (const path of [
      'packages/pyric/src/storage/index.ts',
      'packages/cli/src/serve/server.ts',
      'packages/rules/test/policy/prove.test.ts',
      'packages/site-docs/src/content/build/rules.md',
    ]) {
      expect(matchesPolicyOracleGraph([{ path }], ROOT), path).toBe(false);
    }
  });

  test('targeted create-pyric, remote/cli, and verify selectors agree with graph signals', () => {
    expect(selectGraphAppSignals(['packages/create-pyric/src/templates.ts'], ROOT)).toEqual({
      everyApp: false,
      smoke: false,
      createPyric: true,
      remoteCli: false,
      verify: false,
    });
    const slow = new Set(scenarios.filter((s) => s.slow).map((s) => s.name));
    const expectedTemplates = CREATE_PYRIC_TEMPLATE_SCENARIOS.filter((name) => !slow.has(name)).sort();
    expect(selectAppScenarios({
      event: 'pull_request',
      labels: [],
      paths: [{ path: 'packages/create-pyric/src/templates.ts' }],
      body: '',
      scenarios,
    })).toEqual({ kind: 'some', apps: expectedTemplates });

    expect(selectGraphAppSignals(['packages/cli/src/bridge/surface/methods/sandbox/inspect.ts'], ROOT)).toEqual({
      everyApp: false,
      smoke: false,
      createPyric: false,
      remoteCli: false,
      verify: false,
    });

    expect(selectGraphAppSignals(['packages/cli/src/verify/index.ts'], ROOT)).toEqual({
      everyApp: false,
      smoke: false,
      createPyric: false,
      remoteCli: false,
      verify: true,
    });
  });

  test('forwardClosure follows relative .js -> .ts and workspace subpath edges', () => {
    const graph = buildWorkspaceGraph(ROOT);
    const closure = forwardClosure(graph, ['packages/cli/src/serve/entries/auth.ts']);
    expect(closure.has('packages/pyric/src/auth/index.ts')).toBe(true);
    expect(closure.has('packages/pyric/src/auth/providers.ts')).toBe(true);
  });
});
