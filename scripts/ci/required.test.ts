import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { requiredFailures } from './required.ts';

const success = {
  'build-packages': 'success',
  'build-and-test': 'success',
  'library-tests': 'success',
  'conformance-suite': 'success',
  'browser-conformance': 'success',
  'conformance-gates': 'success',
  'native-conformance': 'success',
  'release-contract': 'skipped',
  packaging: 'skipped',
  'install-matrix': 'skipped',
  standalone: 'skipped',
};

describe('required CI result', () => {
  test('the aggregate job receives every result its packaging policy requires', () => {
    const workflow = readFileSync(resolve(import.meta.dir, '../../.github/workflows/build.yml'), 'utf8');
    const requiredJob = workflow.slice(workflow.indexOf('\n  required:'));
    const needsLine = requiredJob.match(/\n    needs: \[([^\]]+)\]/)?.[1] ?? '';
    expect(needsLine.split(',').map((job) => job.trim())).toEqual(
      expect.arrayContaining(['packaging', 'install-matrix', 'standalone']),
    );
  });

  test('every native SDK conformance matrix entry is blocking with no step-level continue-on-error', () => {
    const workflow = readFileSync(resolve(import.meta.dir, '../../.github/workflows/build.yml'), 'utf8');
    const nativeJob = workflow.slice(workflow.indexOf('\n  native-conformance:'), workflow.indexOf('\n  required:'));
    expect(nativeJob).toContain('continue-on-error: ${{ matrix.blocking == false }}');
    const entries = [...nativeJob.matchAll(/- sdk: (\w+)\n\s+os: [\w-]+\n\s+blocking: (true|false)/g)]
      .map(([, sdk, blocking]) => [sdk, blocking]);
    expect(Object.fromEntries(entries)).toEqual({ kotlin: 'true', flutter: 'true', swift: 'true' });
    const nativeSteps = nativeJob.slice(nativeJob.indexOf('\n    steps:'));
    expect(nativeSteps).not.toContain('continue-on-error: true');
    expect(nativeSteps).toContain('bun test packages/cli/test/serve/native-kotlin-conformance.test.ts');
    expect(nativeSteps).toContain('bun test packages/cli/test/serve/native-swift*conformance.test.ts');
    const swiftSuites = [...new Bun.Glob('packages/cli/test/serve/native-swift*conformance.test.ts').scanSync({ cwd: resolve(import.meta.dir, '../..') })].sort();
    expect(swiftSuites).toEqual(expect.arrayContaining([
      'packages/cli/test/serve/native-swift-conformance.test.ts',
      'packages/cli/test/serve/native-swift-messaging-conformance.test.ts',
      'packages/cli/test/serve/native-swift-storage-conformance.test.ts',
    ]));
    expect(swiftSuites.length).toBeGreaterThanOrEqual(7);
  });

  test('accepts skipped jobs only when their check set did not select them', () => {
    expect(requiredFailures({ checkSet: 'full', requirePackaging: false, results: success })).toEqual([]);
    expect(requiredFailures({
      checkSet: 'release-only',
      requirePackaging: false,
      results: { ...success, 'build-packages': 'skipped', 'build-and-test': 'skipped', 'library-tests': 'skipped', 'conformance-suite': 'skipped', 'browser-conformance': 'skipped', 'conformance-gates': 'skipped', 'native-conformance': 'skipped', 'release-contract': 'success' },
    })).toEqual([]);
  });

  test('requires the RTDB differential gate only when the plan selected it', () => {
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requireRtdbDifferential: false,
      results: { ...success, 'rtdb-differential': 'skipped' },
    })).toEqual([]);
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requireRtdbDifferential: true,
      results: { ...success, 'rtdb-differential': 'skipped' },
    })).toEqual(['rtdb-differential: skipped']);
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requireRtdbDifferential: true,
      results: { ...success, 'rtdb-differential': 'success' },
    })).toEqual([]);
  });

  test('the aggregate job receives the RTDB differential result and the plan\'s selection', () => {
    const workflow = readFileSync(resolve(import.meta.dir, '../../.github/workflows/build.yml'), 'utf8');
    const requiredJob = workflow.slice(workflow.indexOf('\n  required:'));
    const needsLine = requiredJob.match(/\n    needs: \[([^\]]+)\]/)?.[1] ?? '';
    expect(needsLine.split(',').map((job) => job.trim())).toContain('rtdb-differential');
    expect(requiredJob).toContain('CI_REQUIRE_RTDB_DIFFERENTIAL: ${{ needs.plan.outputs.rtdb-differential }}');
  });

  test('requires the Firestore differential gate only when the plan selected it', () => {
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requireFirestoreDifferential: false,
      results: { ...success, 'firestore-differential': 'skipped' },
    })).toEqual([]);
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requireFirestoreDifferential: true,
      results: { ...success, 'firestore-differential': 'skipped' },
    })).toEqual(['firestore-differential: skipped']);
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requireFirestoreDifferential: true,
      results: { ...success, 'firestore-differential': 'success' },
    })).toEqual([]);
  });

  test('the aggregate job receives the Firestore differential result and the plan\'s selection', () => {
    const workflow = readFileSync(resolve(import.meta.dir, '../../.github/workflows/build.yml'), 'utf8');
    const requiredJob = workflow.slice(workflow.indexOf('\n  required:'));
    const needsLine = requiredJob.match(/\n    needs: \[([^\]]+)\]/)?.[1] ?? '';
    expect(needsLine.split(',').map((job) => job.trim())).toContain('firestore-differential');
    expect(requiredJob).toContain('CI_REQUIRE_FIRESTORE_DIFFERENTIAL: ${{ needs.plan.outputs.firestore-differential }}');
  });

  test('requires Auth and Storage differential gates only when selected and wires both into required', () => {
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requireAuthDifferential: false, requireStorageDifferential: false,
      results: { ...success, 'auth-differential': 'skipped', 'storage-differential': 'skipped' },
    })).toEqual([]);
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requireAuthDifferential: true, requireStorageDifferential: true,
      results: { ...success, 'auth-differential': 'skipped', 'storage-differential': 'failure' },
    })).toEqual(['auth-differential: skipped', 'storage-differential: failure']);
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requireAuthDifferential: true, requireStorageDifferential: true,
      results: { ...success, 'auth-differential': 'success', 'storage-differential': 'success' },
    })).toEqual([]);

    const workflow = readFileSync(resolve(import.meta.dir, '../../.github/workflows/build.yml'), 'utf8');
    const requiredJob = workflow.slice(workflow.indexOf('\n  required:'));
    const needsLine = requiredJob.match(/\n    needs: \[([^\]]+)\]/)?.[1] ?? '';
    const needed = needsLine.split(',').map((job) => job.trim());
    expect(needed).toContain('auth-differential');
    expect(needed).toContain('storage-differential');
    expect(requiredJob).toContain('CI_REQUIRE_AUTH_DIFFERENTIAL: ${{ needs.plan.outputs.auth-differential }}');
    expect(requiredJob).toContain('CI_REQUIRE_STORAGE_DIFFERENTIAL: ${{ needs.plan.outputs.storage-differential }}');
  });

  test('requires the policy oracle gate only when the plan selected it', () => {
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requirePolicyOracle: false,
      results: { ...success, 'policy-oracle': 'skipped' },
    })).toEqual([]);
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requirePolicyOracle: true,
      results: { ...success, 'policy-oracle': 'skipped' },
    })).toEqual(['policy-oracle: skipped']);
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requirePolicyOracle: true,
      results: { ...success, 'policy-oracle': 'success' },
    })).toEqual([]);
  });

  test('the aggregate job receives the policy oracle result and the plan\'s selection', () => {
    const workflow = readFileSync(resolve(import.meta.dir, '../../.github/workflows/build.yml'), 'utf8');
    const requiredJob = workflow.slice(workflow.indexOf('\n  required:'));
    const needsLine = requiredJob.match(/\n    needs: \[([^\]]+)\]/)?.[1] ?? '';
    expect(needsLine.split(',').map((job) => job.trim())).toContain('policy-oracle');
    expect(requiredJob).toContain('CI_REQUIRE_POLICY_ORACLE: ${{ needs.plan.outputs.policy-oracle }}');
    const parsed = parsedWorkflow();
    const oracleJob = parsed.jobs['policy-oracle'] as { if?: string; needs?: string[]; steps?: Step[] } | undefined;
    expect(oracleJob?.if).toBe("needs.plan.outputs.policy-oracle == 'true'");
    expect(oracleJob?.needs).toEqual(['plan', 'build-packages']);
    const restoreStep = oracleJob?.steps?.find((step) => step.uses === './.github/actions/restore-dist');
    expect(restoreStep?.with?.flavor).toBe('packages');
  });

  test('requires the app scenarios only when the plan selected them', () => {
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requireAppScenarios: false,
      results: { ...success, 'app-scenarios': 'skipped' },
    })).toEqual([]);
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requireAppScenarios: true,
      results: { ...success, 'pack-packages': 'success', 'app-scenarios': 'failure', 'node-24-stop': 'success' },
    })).toEqual(['app-scenarios: failure']);
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requireAppScenarios: true,
      results: { ...success, 'pack-packages': 'success', 'app-scenarios': 'success', 'node-24-stop': 'success' },
    })).toEqual([]);
  });

  test('requires the Node 24.16 stop job with the app scenarios (#1906)', () => {
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requireAppScenarios: false,
      results: { ...success, 'node-24-stop': 'skipped' },
    })).toEqual([]);
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requireAppScenarios: true,
      results: { ...success, 'pack-packages': 'success', 'app-scenarios': 'success', 'node-24-stop': 'skipped' },
    })).toEqual(['node-24-stop: skipped']);
    const workflow = readFileSync(resolve(import.meta.dir, '../../.github/workflows/build.yml'), 'utf8');
    const requiredJob = workflow.slice(workflow.indexOf('\n  required:'));
    const needsLine = requiredJob.match(/\n    needs: \[([^\]]+)\]/)?.[1] ?? '';
    expect(needsLine.split(',').map((job) => job.trim())).toContain('node-24-stop');
  });

  test('requires the one pack whenever the app scenarios or the packaging proof are selected', () => {
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requireAppScenarios: false,
      results: { ...success, 'pack-packages': 'skipped' },
    })).toEqual([]);
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: false, requireAppScenarios: true,
      results: { ...success, 'pack-packages': 'failure', 'app-scenarios': 'success', 'node-24-stop': 'success' },
    })).toEqual(['pack-packages: failure']);
    const packaged = { ...success, packaging: 'success', 'install-matrix': 'success', standalone: 'success', 'release-contract': 'success' };
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: true, results: packaged,
    })).toEqual(['pack-packages: missing']);
    expect(requiredFailures({
      checkSet: 'full', requirePackaging: true, results: { ...packaged, 'pack-packages': 'success' },
    })).toEqual([]);
  });

  type Step = { name?: string; run?: string; uses?: string; with?: Record<string, string>; env?: Record<string, string> };
  const parsedWorkflow = () => Bun.YAML.parse(readFileSync(resolve(import.meta.dir, '../../.github/workflows/build.yml'), 'utf8')) as {
    env?: Record<string, string>;
    jobs: Record<string, { needs?: string | string[]; steps?: Step[] }>;
  };
  const CHECK = 'node scripts/lib/proven-stamp.mjs check dist/packages .';

  test('the pack job is the only pack, and every tarball consumer checks its manifest', () => {
    const workflow = parsedWorkflow();
    const needsOf = (job: string) => [workflow.jobs[job]?.needs ?? []].flat();
    const runs = (job: string) => (workflow.jobs[job]?.steps ?? []).map((step) => step.run ?? '').join('\n');
    const packers = Object.keys(workflow.jobs).filter((job) => runs(job).includes('scripts/pack-packages.sh'));
    expect(packers).toEqual(['pack-packages']);
    expect(runs('pack-packages')).toContain('bash scripts/pack-packages.sh --skip-build');
    expect(needsOf('required')).toContain('pack-packages');
    expect(needsOf('app-scenarios')).toContain('pack-packages');
    expect(needsOf('packaging')).toContain('pack-packages');
    for (const job of ['app-scenarios', 'node-24-stop', 'packaging', 'install-matrix']) {
      const steps = workflow.jobs[job]?.steps ?? [];
      const download = steps.findIndex((step) => step.uses?.startsWith('actions/download-artifact') && step.with?.name === 'packed-packages');
      const check = steps.findIndex((step) => step.run === CHECK);
      const firstUse = steps.findIndex((step) => /dist\/packages|PYRIC_PACKAGE_ARTIFACT_DIR/.test(`${step.run ?? ''}`) && !step.run?.includes('proven-stamp.mjs check'));
      expect(download).toBeGreaterThanOrEqual(0);
      expect(check).toBeGreaterThan(download);
      expect(firstUse === -1 || firstUse > check).toBe(true);
    }
  });

  test('each consumer tests the downloaded tarballs, with no fallback to a pack of its own', () => {
    const workflow = parsedWorkflow();
    const steps = (job: string) => workflow.jobs[job]?.steps ?? [];
    const indexOf = (job: string, match: (step: Step) => boolean) => steps(job).findIndex(match);
    const checkAt = (job: string) => indexOf(job, (step) => step.run === CHECK);

    // packaging-test.sh without --packages builds and packs on its own.
    const gateRuns = steps('packaging').filter((step) => step.run?.includes('scripts/packaging-test.sh'));
    expect(gateRuns.map((step) => step.run)).toEqual(['bash scripts/packaging-test.sh --packages dist/packages']);
    expect(indexOf('packaging', (step) => step.run === gateRuns[0]?.run)).toBeGreaterThan(checkAt('packaging'));

    const appRuns = steps('app-scenarios').filter((step) => step.run?.includes('test/apps/run.ts'));
    expect(appRuns).toHaveLength(1);
    expect(appRuns[0]?.run).toContain('--packages dist/packages');
    expect(indexOf('app-scenarios', (step) => step.run === appRuns[0]?.run)).toBeGreaterThan(checkAt('app-scenarios'));

    // install-matrix.sh without PYRIC_PACKAGE_ARTIFACT_DIR packs when dist/packages has no manifest.
    const install = indexOf('install-matrix', (step) => step.run?.includes('scripts/install-matrix.sh') ?? false);
    expect(install).toBeGreaterThanOrEqual(0);
    expect(steps('install-matrix')[install]?.env?.PYRIC_PACKAGE_ARTIFACT_DIR).toBe('dist/packages');
    expect(install).toBeGreaterThan(checkAt('install-matrix'));
  });

  test('the packed build is keyed on the pinned toolchain, restored on pull requests and main, and built fresh nightly', () => {
    const workflow = parsedWorkflow();
    const action = readFileSync(resolve(import.meta.dir, '../../.github/actions/restore-dist/action.yml'), 'utf8');
    expect(workflow.env?.BUN_VERSION).toBeTruthy();
    expect(workflow.env?.NODE_VERSION).toBeTruthy();
    // One pin: every job reads the versions from the workflow env.
    const raw = readFileSync(resolve(import.meta.dir, '../../.github/workflows/build.yml'), 'utf8');
    for (const line of raw.split('\n').filter((text) => /^\s+(bun|node)-version:/.test(text))) {
      expect(line).toMatch(/: \$\{\{ env\.(BUN|NODE|NODE_24)_VERSION \}\}$/);
    }
    const studioKeys = action.match(/key: dist-studio-.*$/gm) ?? [];
    expect(studioKeys).toHaveLength(2);
    for (const key of studioKeys) expect(key).toContain('steps.toolchain.outputs.toolchain');
    expect(action).toContain("if: inputs.flavor == 'studio' && inputs.fresh != 'true'");
    const build = (workflow.jobs['pack-packages']?.steps ?? []).find((step) => step.uses === './.github/actions/restore-dist');
    expect(build?.with?.flavor).toBe('studio');
    expect(build?.with?.fresh).toBe("${{ github.event_name == 'schedule' }}");
  });

  test('the aggregate job receives the app scenario result and the plan\'s selection', () => {
    const workflow = readFileSync(resolve(import.meta.dir, '../../.github/workflows/build.yml'), 'utf8');
    const requiredJob = workflow.slice(workflow.indexOf('\n  required:'));
    const needsLine = requiredJob.match(/\n    needs: \[([^\]]+)\]/)?.[1] ?? '';
    expect(needsLine.split(',').map((job) => job.trim())).toContain('app-scenarios');
    expect(requiredJob).toContain('CI_REQUIRE_APP_SCENARIOS: ${{ needs.plan.outputs.app-scenarios }}');
  });

  test('requires the removal guard on every pull request, whatever the check set', () => {
    for (const checkSet of ['full', 'release-only', 'docs-only'] as const) {
      expect(requiredFailures({
        checkSet, requirePackaging: false, requireDeletionGuard: true,
        results: { 'deletion-guard': 'failure' },
      })).toContain('deletion-guard: failure');
    }
    expect(requiredFailures({
      checkSet: 'docs-only', requirePackaging: false, requireDeletionGuard: true,
      results: { 'deletion-guard': 'success', 'docs-tests': 'success' },
    })).toEqual([]);
    expect(requiredFailures({
      checkSet: 'docs-only', requirePackaging: false, requireDeletionGuard: false,
      results: { 'deletion-guard': 'skipped', 'docs-tests': 'success' },
    })).toEqual([]);
  });

  test('the aggregate job receives the removal guard result, required on pull requests', () => {
    const workflow = readFileSync(resolve(import.meta.dir, '../../.github/workflows/build.yml'), 'utf8');
    const requiredJob = workflow.slice(workflow.indexOf('\n  required:'));
    const needsLine = requiredJob.match(/\n    needs: \[([^\]]+)\]/)?.[1] ?? '';
    expect(needsLine.split(',').map((job) => job.trim())).toContain('deletion-guard');
    expect(requiredJob).toContain("CI_REQUIRE_DELETION_GUARD: ${{ github.event_name == 'pull_request' }}");
  });

  test('requires privacy-generic on every pull request, whatever the check set', () => {
    for (const checkSet of ['full', 'release-only', 'docs-only'] as const) {
      expect(requiredFailures({
        checkSet, requirePackaging: false, requirePrivacyGeneric: true,
        results: { 'privacy-generic': 'failure' },
      })).toContain('privacy-generic: failure');
    }
    expect(requiredFailures({
      checkSet: 'docs-only', requirePackaging: false, requirePrivacyGeneric: true,
      results: { 'privacy-generic': 'success', 'docs-tests': 'success' },
    })).toEqual([]);
    expect(requiredFailures({
      checkSet: 'docs-only', requirePackaging: false, requirePrivacyGeneric: false,
      results: { 'privacy-generic': 'skipped', 'docs-tests': 'success' },
    })).toEqual([]);
  });

  test('the aggregate job receives the privacy-generic result, required on pull requests', () => {
    const workflow = readFileSync(resolve(import.meta.dir, '../../.github/workflows/build.yml'), 'utf8');
    const requiredJob = workflow.slice(workflow.indexOf('\n  required:'));
    const needsLine = requiredJob.match(/\n    needs: \[([^\]]+)\]/)?.[1] ?? '';
    expect(needsLine.split(',').map((job) => job.trim())).toContain('privacy-generic');
    expect(requiredJob).toContain("CI_REQUIRE_PRIVACY_GENERIC: ${{ github.event_name == 'pull_request' }}");
  });

  test('rejects a skipped conformance-gates job on the full check set', () => {
    expect(requiredFailures({
      checkSet: 'full',
      requirePackaging: false,
      results: { ...success, 'conformance-gates': 'skipped' },
    })).toEqual(['conformance-gates: skipped']);
  });

  test('ignores a missing or failed independent Playground result', () => {
    expect(requiredFailures({
      checkSet: 'full',
      requirePackaging: false,
      results: success,
    })).toEqual([]);
    expect(requiredFailures({
      checkSet: 'full',
      requirePackaging: false,
      results: { ...success, 'playground-caniuse': 'failure' },
    })).toEqual([]);
  });

  test('requires docs-tests on docs-only changes so a broken docs pin fails CI without requiring full suite jobs (#2111)', () => {
    expect(requiredFailures({
      checkSet: 'docs-only',
      requirePackaging: false,
      results: { 'docs-tests': 'success' },
    })).toEqual([]);
    expect(requiredFailures({
      checkSet: 'docs-only',
      requirePackaging: false,
      results: { 'docs-tests': 'failure' },
    })).toEqual(['docs-tests: failure']);
    expect(requiredFailures({
      checkSet: 'docs-only',
      requirePackaging: false,
      results: {},
    })).toEqual(['docs-tests: missing']);

    const workflow = parsedWorkflow();
    const needsOfRequired = [workflow.jobs.required?.needs ?? []].flat();
    expect(needsOfRequired).toContain('docs-tests');
    const docsJob = workflow.jobs['docs-tests'] as { if?: string; steps?: Step[] } | undefined;
    expect(docsJob?.if).toBe("needs.plan.outputs.check-set == 'docs-only'");
    const restoreStep = docsJob?.steps?.find((step) => step.uses === './.github/actions/restore-dist');
    expect(restoreStep?.with?.flavor).toBe('packages');
    const testStep = docsJob?.steps?.find((step) => step.run?.includes('scripts/ci/docs-tests.ts'));
    expect(testStep?.run).toBe('bun scripts/ci/docs-tests.ts');
  });

  test('requires every packaging consumer (incl. the standalone smoke) when the packaging policy is active', () => {
    expect(requiredFailures({
      checkSet: 'full',
      requirePackaging: true,
      results: success,
    })).toEqual(['packaging: skipped', 'install-matrix: skipped', 'standalone: skipped', 'release-contract: skipped', 'pack-packages: missing']);
  });

  test('requires the packaging gate and pack job when diff-selected or on main, without requiring standalone', () => {
    expect(requiredFailures({
      checkSet: 'full',
      requirePackaging: false,
      requirePackagingGate: true,
      results: { ...success, 'pack-packages': 'success', packaging: 'failure' },
    })).toEqual(['packaging: failure']);
    expect(requiredFailures({
      checkSet: 'full',
      requirePackaging: false,
      requirePackagingGate: true,
      results: { ...success, 'pack-packages': 'success', packaging: 'success' },
    })).toEqual([]);
    expect(requiredFailures({
      checkSet: 'full',
      requirePackaging: false,
      requirePackagingGate: true,
      requireInstallMatrix: true,
      results: { ...success, 'pack-packages': 'success', packaging: 'success', 'install-matrix': 'failure' },
    })).toEqual(['install-matrix: failure']);
    const workflow = readFileSync(resolve(import.meta.dir, '../../.github/workflows/build.yml'), 'utf8');
    const requiredJob = workflow.slice(workflow.indexOf('\n  required:'));
    expect(requiredJob).toContain('CI_REQUIRE_PACKAGING_GATE: ${{ needs.plan.outputs.packaging }}');
    expect(requiredJob).toContain("CI_REQUIRE_INSTALL_MATRIX: ${{ needs.plan.outputs.packaging == 'true' && github.event_name == 'pull_request' }}");
  });
});
