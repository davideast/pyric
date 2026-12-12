import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkOidcPublishAccess,
  escapePackageName,
  parseNpmVersion,
  parseOidcAccessArgs,
  versionAtLeast,
} from './lib/check-oidc-publish-access.mjs';
import { parseArgs as parseVerifyArgs, selectAutoRun, validateCiRunProof } from './lib/verify-ci-release-run.mjs';
import { REAL_NODE, REPO_ROOT, runPublish, TempDirTracker } from './lib/publish-test-harness.ts';

const tracker = new TempDirTracker();
afterEach(() => tracker.cleanup());

const HEAD = '1'.repeat(40);

function goodMainRun(overrides: Record<string, unknown> = {}) {
  return {
    databaseId: 48862085870,
    headSha: HEAD,
    headBranch: 'main',
    event: 'push',
    workflowName: 'Build & Test',
    status: 'completed',
    conclusion: 'success',
    jobs: [
      { name: 'Select required proof', conclusion: 'success' },
      { name: 'Build workspace packages', conclusion: 'success' },
      { name: 'Pack the published packages', conclusion: 'success' },
      { name: 'Build all packages + run tests (1/3)', conclusion: 'success' },
      { name: 'Run library + UI tests (pyric-1)', conclusion: 'success' },
      { name: 'Conformance suite', conclusion: 'success' },
      { name: 'Conformance gates', conclusion: 'success' },
      { name: 'Packaging gate (pack + install + subpath resolution)', conclusion: 'success' },
      { name: 'App scenarios (1/7)', conclusion: 'success' },
      { name: 'CI / required', conclusion: 'success' },
      { name: 'Docs content tests', conclusion: 'skipped' },
    ],
    ...overrides,
  };
}

describe('verify-ci-release-run hybrid main-push checks', () => {
  test('accepts green main push and workflow_dispatch runs and rejects pull_request/schedule/other-branch/other-workflow', () => {
    expect(validateCiRunProof(goodMainRun(), HEAD, { requireMainPush: true })).toEqual([]);
    expect(validateCiRunProof(goodMainRun({ event: 'workflow_dispatch' }), HEAD, { requireMainPush: true })).toEqual([]);
    expect(validateCiRunProof(goodMainRun({ event: 'pull_request' }), HEAD, { requireMainPush: true }).join('\n')).toContain('expected push');
    expect(validateCiRunProof(goodMainRun({ event: 'schedule' }), HEAD, { requireMainPush: true }).join('\n')).toContain('expected push');
    expect(validateCiRunProof(goodMainRun({ headBranch: 'release-base/v0.1.0-alpha.9' }), HEAD, { requireMainPush: true }).join('\n')).toContain('expected "main"');
    expect(validateCiRunProof(goodMainRun({ workflowName: 'Slow app scenarios' }), HEAD, { requireMainPush: true }).join('\n')).toContain('expected "Build & Test"');
  });

  test('requires conformance and library/build shards under requireMainPush', () => {
    const missingConformance = goodMainRun({
      jobs: goodMainRun().jobs.filter((j) => j.name !== 'Conformance suite' && !j.name.startsWith('Run library')),
    });
    const out = validateCiRunProof(missingConformance, HEAD, { requireMainPush: true }).join('\n');
    expect(out).toContain('Conformance suite');
    expect(out).toContain('Run library + UI tests (');
  });

  test('selectAutoRun prefers push over workflow_dispatch and ignores schedule or red runs', () => {
    const runs = [
      { databaseId: 3, headSha: HEAD, headBranch: 'main', event: 'schedule', workflowName: 'Build & Test', status: 'completed', conclusion: 'success' },
      { databaseId: 2, headSha: HEAD, headBranch: 'main', event: 'workflow_dispatch', workflowName: 'Build & Test', status: 'completed', conclusion: 'success' },
      { databaseId: 1, headSha: HEAD, headBranch: 'main', event: 'push', workflowName: 'Build & Test', status: 'completed', conclusion: 'success' },
    ];
    expect(selectAutoRun(runs, HEAD)?.databaseId).toBe(1);
    expect(selectAutoRun(runs.slice(0, 2), HEAD)?.databaseId).toBe(2);
    expect(selectAutoRun([runs[0]], HEAD)).toBeNull();
  });

  test('parseArgs supports verify-only and rejects missing out-dir in download mode', () => {
    expect(parseVerifyArgs(['--verify-only', '--require-main-push', '--print-run-id', 'auto', '/repo'])).toEqual({
      verifyOnly: true,
      requireMainPush: true,
      printRunId: true,
      runSpec: 'auto',
      repoRootArg: '/repo',
      outDirArg: undefined,
    });
    expect(parseVerifyArgs(['auto', '/repo']).error).toContain('usage:');
    expect(parseVerifyArgs(['--bogus', 'auto', '/repo', '/out']).error).toContain('unknown flag');
  });

  test('CLI rejects unmerged commits before contacting gh in --require-main-push mode', () => {
    const repo = tracker.create('verify-unmerged');
    const git = (...args: string[]) => {
      const r = spawnSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', ...args], { cwd: repo, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    git('add', 'a.txt');
    git('commit', '-q', '-m', 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('checkout', '-q', '-b', 'release-base/v0.1.0-alpha.9');
    writeFileSync(join(repo, 'a.txt'), 'off-main\n');
    git('commit', '-q', '-am', 'off main');

    const res = spawnSync(REAL_NODE, [
      join(REPO_ROOT, 'scripts/lib/verify-ci-release-run.mjs'),
      '--verify-only', '--require-main-push', '123', repo,
    ], { cwd: repo, encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('not merged to origin/main');
    expect(res.stderr).toContain('release-base/*');
  });
});

describe('check-oidc-publish-access', () => {
  function fakeNpm(opts: { npmVersion?: string; missing?: Set<string>; published?: Set<string> } = {}) {
    return (args: string[]) => {
      if (args[0] === '--version') return { status: 0, stdout: `${opts.npmVersion ?? '12.2.3'}\n`, stderr: '' };
      if (args[0] === 'view' && args[2] === 'name') {
        if (opts.missing?.has(args[1]!)) return { status: 1, stdout: '', stderr: 'npm error code E404' };
        return { status: 0, stdout: `${args[1]}\n`, stderr: '' };
      }
      if (args[0] === 'view' && args[2] === 'version') {
        if (opts.published?.has(args[1]!)) {
          const at = args[1]!.lastIndexOf('@');
          return { status: 0, stdout: `${args[1]!.slice(at + 1)}\n`, stderr: '' };
        }
        return { status: 1, stdout: '', stderr: 'npm error code E404' };
      }
      return { status: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
    };
  }

  test('helpers parse versions and escape scoped package names', () => {
    expect(escapePackageName('@pyric/cli')).toBe('@pyric%2fcli');
    expect(escapePackageName('pyric')).toBe('pyric');
    expect(parseNpmVersion('12.2.3')).toEqual([12, 2, 3]);
    expect(versionAtLeast([11, 13, 0], [12, 0, 0])).toBe(false);
    expect(versionAtLeast([11, 13, 0], [11, 5, 1])).toBe(true);
    expect(parseOidcAccessArgs(['--allow-published-version', '--version', '1.0.0', 'pyric']).error).toContain('--dry-run');
  });

  test('unauthenticated dry-run passes without id-token env and accepts npm 11.13', async () => {
    const result = await checkOidcPublishAccess(
      { dryRun: true, allowPublishedVersion: false, version: '0.1.0-alpha.99', packages: ['pyric', '@pyric/live'] },
      { env: {}, npmRunner: fakeNpm({ npmVersion: '11.13.0' }), fetchImpl: async () => { throw new Error('should not fetch'); } },
    );
    expect(result.refusals).toEqual([]);
    expect(result.notes.join('\n')).toContain('unauthenticated dry-run');
  });

  test('real publish rejects static tokens, old npm, missing id-token env, missing or already-published packages', async () => {
    const bad = await checkOidcPublishAccess(
      { dryRun: false, allowPublishedVersion: false, version: '0.1.0-alpha.42', packages: ['pyric', '@pyric/new'] },
      {
        env: { NPM_TOKEN: 'leaked-placeholder' },
        npmRunner: fakeNpm({ npmVersion: '11.13.0', missing: new Set(['@pyric/new']), published: new Set(['pyric@0.1.0-alpha.42']) }),
        fetchImpl: async () => { throw new Error('should not fetch'); },
      },
    );
    const joined = bad.refusals.join('\n');
    expect(joined).toContain('NPM_TOKEN is set');
    expect(joined).toContain('older than required 12.0.0');
    expect(joined).toContain('already published on npm');
    expect(joined).toContain('@pyric/new: not found');
    expect(joined).toContain('id-token: write');
  });

  test('probes exchange endpoint per package and reports misconfigured subset without leaking tokens', async () => {
    const calls: string[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method} ${url}`);
      if (url.startsWith('https://actions.example/token')) {
        expect(url).toContain('audience=npm%3Aregistry.npmjs.org');
        return new Response(JSON.stringify({ value: 'eyJfake.jwt.payload' }), { status: 200 });
      }
      if (url.endsWith('/@pyric%2flive')) {
        return new Response(JSON.stringify({ message: 'unauthorized Bearer eyJfake.jwt.payload' }), { status: 401 });
      }
      return new Response(JSON.stringify({ token: 'short-lived-placeholder' }), { status: 201 });
    };
    const res = await checkOidcPublishAccess(
      { dryRun: false, allowPublishedVersion: false, version: '0.1.0-alpha.99', packages: ['pyric', '@pyric/live'] },
      {
        env: { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://actions.example/token?api=1', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-placeholder' },
        npmRunner: fakeNpm(),
        fetchImpl,
      },
    );
    expect(calls).toHaveLength(4);
    expect(res.refusals).toHaveLength(1);
    expect(res.refusals[0]).toContain('@pyric/live');
    expect(res.refusals[0]).toContain('HTTP 401');
    expect(res.refusals[0]).not.toContain('eyJfake');
    expect(res.refusals[0]).not.toContain('short-lived-placeholder');
  });

  test('advisory probe failure warns in dry-run but refuses when PYRIC_PUBLISH_REQUIRE_OIDC_PROBE=1', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ message: 'unauthorized' }), { status: 401 });
    const baseOpts = { dryRun: true, allowPublishedVersion: true, version: '0.1.0-alpha.42', packages: ['pyric'] };
    const advisory = await checkOidcPublishAccess(baseOpts, { env: { NPM_ID_TOKEN: 'fake-id' }, npmRunner: fakeNpm(), fetchImpl });
    expect(advisory.refusals).toEqual([]);
    expect(advisory.warnings).toHaveLength(1);

    const strict = await checkOidcPublishAccess(baseOpts, {
      env: { NPM_ID_TOKEN: 'fake-id', PYRIC_PUBLISH_REQUIRE_OIDC_PROBE: '1' },
      npmRunner: fakeNpm(),
      fetchImpl,
    });
    expect(strict.refusals).toHaveLength(1);
  });
});

describe('publish-alpha.sh --oidc orchestration', () => {
  test('rejects invalid flag combinations and bad dist-tags closed', () => {
    expect(runPublish(tracker, { oidc: true, fromCi: 'auto' }).result.status).toBe(2);
    expect(runPublish(tracker, { ciRun: 'auto' }).result.status).toBe(2);
    expect(runPublish(tracker, { oidc: true, skip: true, publishTag: 'exp' }).result.status).toBe(2);
    expect(runPublish(tracker, { oidc: true, skipCiProof: true, publishTag: 'exp' }).result.status).toBe(2);
    expect(runPublish(tracker, { oidc: true, allowPublishedVersion: true, publishTag: 'exp' }).result.status).toBe(2);
    expect(runPublish(tracker, { oidc: true, dryRun: true, skipCiProof: true, ciRun: '123', publishTag: 'exp' }).result.status).toBe(2);
    expect(runPublish(tracker, { oidc: true, publishTag: 'beta' }).result.status).toBe(2);
  });

  test('lockstep exp: verifies CI, rebuilds/packs/gates/smokes in-job, skips bun test + apps + whoami + compat + dist-tag add, and publishes with provenance', () => {
    const { result, commands } = runPublish(tracker, { oidc: true, ciRun: '48862085870', publishTag: 'exp' });
    expect(result.status).toBe(0);
    expect(commands.some((c) => c.includes('check-oidc-publish-access.mjs --version 0.1.0-alpha.9 pyric'))).toBe(true);
    expect(commands.some((c) => c.includes('check-publish-access.mjs'))).toBe(false);
    const verify = commands.findIndex((c) => c.includes('verify-ci-release-run.mjs --verify-only --require-main-push 48862085870'));
    const pw = commands.findIndex((c) => c.includes('check-playwright-browsers.mjs'));
    const pack = commands.indexOf('bash scripts/pack-packages.sh');
    const packedDrift = commands.findIndex((c) => c.includes('check-publish-version.mjs --packed'));
    const packaging = commands.indexOf('bash scripts/packaging-test.sh --packages dist/packages');
    const smoke = commands.indexOf('bash scripts/release-smoke.sh 0.1.0-alpha.9');
    const stamp = commands.findIndex((c) => c.includes('proven-stamp.mjs write'));
    expect(verify).toBeGreaterThanOrEqual(0);
    expect(verify).toBeLessThan(pw);
    expect(pw).toBeLessThan(pack);
    expect(pack).toBeLessThan(packedDrift);
    expect(packedDrift).toBeLessThan(packaging);
    expect(packaging).toBeLessThan(smoke);
    expect(smoke).toBeLessThan(stamp);

    expect(commands).not.toContain('bun run test');
    expect(commands.some((c) => c.includes('test/apps/run.ts'))).toBe(false);
    expect(commands.some((c) => c.startsWith('npm whoami'))).toBe(false);
    expect(commands).not.toContain('bun run compat:check');
    expect(commands.some((c) => c.startsWith('npm dist-tag add '))).toBe(false);

    const publishes = commands.filter((c) => c.startsWith('npm publish '));
    expect(publishes).toHaveLength(12);
    expect(publishes.slice(0, 6).every((c) => c.endsWith('--tag exp --access public --provenance --dry-run'))).toBe(true);
    expect(publishes.slice(6).every((c) => c.endsWith('--tag exp --access public --provenance'))).toBe(true);
    expect(result.stdout).toContain('does not poll or retry uploads');
  });

  test('lockstep latest: runs compat:check before uploads and moves alpha + fb; compat failure blocks upload', () => {
    const { result, commands } = runPublish(tracker, { oidc: true, publishTag: 'latest' });
    expect(result.status).toBe(0);
    // --ci-run defaults to auto.
    expect(commands.some((c) => c.includes('--verify-only --require-main-push auto'))).toBe(true);
    const compat = commands.indexOf('bun run compat:check');
    const firstPub = commands.findIndex((c) => c.startsWith('npm publish '));
    expect(compat).toBeGreaterThanOrEqual(0);
    expect(compat).toBeLessThan(firstPub);
    const adds = commands.filter((c) => c.startsWith('npm dist-tag add '));
    expect(adds.some((c) => c.endsWith(' latest'))).toBe(false);
    expect(adds.filter((c) => c.endsWith(' alpha'))).toHaveLength(6);
    expect(adds.filter((c) => c.endsWith(' fb12.13'))).toHaveLength(4);

    const failed = runPublish(tracker, { oidc: true, publishTag: 'latest', failBunCommand: 'run compat:check', githubActions: true });
    expect(failed.result.status).toBe(1);
    expect(failed.result.stderr).toContain('::error::compat:check FAILED');
    expect(failed.commands.some((c) => c.startsWith('npm publish '))).toBe(false);
  });

  test('rules hybrid: skips full proof in favour of CI + typecheck + tarball + rules-standalone', () => {
    const { result, commands } = runPublish(tracker, { oidc: true, ciRun: '99', packageTarget: 'rules', publishTag: 'exp', version: '0.1.4' });
    expect(result.status).toBe(0);
    expect(commands.some((c) => c.includes('--verify-only --require-main-push 99'))).toBe(true);
    expect(commands).toContain('bun run --cwd packages/rules typecheck');
    expect(commands).not.toContain('bun scripts/lib/rules-release-gate.ts proof');
    expect(commands).toContain('bash scripts/pack-packages.sh --package rules');
    expect(commands.some((c) => c.includes('rules-release-gate.ts tarball') && c.endsWith('pyric-rules-0.1.4.tgz'))).toBe(true);
    expect(commands).toContain('bun test/apps/run.ts --packages dist/packages rules-standalone');
    expect(commands.filter((c) => c.startsWith('npm publish '))).toHaveLength(2);
    expect(commands.some((c) => c.startsWith('npm dist-tag add '))).toBe(false);
  });

  test('PR rehearsal dry-run with skip-ci-proof + allow-published-version skips verify/publish but stamps and copies', () => {
    const { result, commands } = runPublish(tracker, {
      oidc: true, dryRun: true, skipCiProof: true, allowPublishedVersion: true, publishTag: 'exp',
    });
    expect(result.status).toBe(0);
    expect(commands.filter((c) => c.includes('--skip-registry-checks'))).toHaveLength(2);
    expect(commands.some((c) => c.includes('check-oidc-publish-access.mjs --version 0.1.0-alpha.9 --dry-run --allow-published-version'))).toBe(true);
    expect(commands.some((c) => c.includes('verify-ci-release-run.mjs'))).toBe(false);
    expect(commands.some((c) => c.startsWith('npm publish '))).toBe(false);
    expect(commands.some((c) => c.startsWith('npm whoami'))).toBe(false);
    expect(commands.some((c) => c.includes('proven-stamp.mjs write'))).toBe(true);
    expect(commands.some((c) => c.includes('proven-stamp.mjs verify'))).toBe(true);
    expect(result.stdout).toContain('No packages or dist-tags were published or changed');
  });

  test('standard OIDC dry-run runs dry-run provenance publish without whoami', () => {
    const { result, commands } = runPublish(tracker, { oidc: true, dryRun: true, publishTag: 'exp' });
    expect(result.status).toBe(0);
    expect(commands.some((c) => c.includes('--skip-registry-checks'))).toBe(false);
    expect(commands.some((c) => c.startsWith('npm whoami'))).toBe(false);
    const pubs = commands.filter((c) => c.startsWith('npm publish '));
    expect(pubs).toHaveLength(6);
    expect(pubs.every((c) => c.endsWith('--provenance --dry-run'))).toBe(true);
  });

  test('aborts remaining uploads and reports partial success loudly when a real publish fails', () => {
    const work = tracker.create('partial-abort');
    const bin = join(work, 'bin');
    const log = join(work, 'commands.log');
    mkdirSync(bin, { recursive: true });
    const stub = `#!/bin/bash
set -eu
name="$(basename "$0")"
echo "$name $*" >> "${log}"
if [ "$name" = "npm" ] && [ "$1" = "publish" ]; then
  case "$*" in
    *--dry-run*) exit 0 ;;
    */create-pyric-0.1.0-alpha.9.tgz*) echo "simulated network/auth failure" >&2; exit 1 ;;
  esac
fi
`;
    for (const cmd of ['node', 'bun', 'npm', 'bash', 'cp']) {
      writeFileSync(join(bin, cmd), stub);
      chmodSync(join(bin, cmd), 0o755);
    }
    const res = spawnSync('/bin/bash', [join(REPO_ROOT, 'scripts/publish-alpha.sh'), '--oidc', '--ci-run', '1', '0.1.0-alpha.9'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PYRIC_PUBLISH_TAG: 'exp', GITHUB_ACTIONS: 'true' },
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('::error::npm publish failed for create-pyric-0.1.0-alpha.9.tgz');
    expect(res.stderr).toContain('Succeeded before failure: pyric pyric-admin.');
    expect(res.stderr).toContain('Do NOT retry uploaded versions');
    const realPubs = readFileSync(log, 'utf8').trim().split('\n').filter((l) => l.startsWith('npm publish ') && !l.includes('--dry-run'));
    expect(realPubs).toHaveLength(3);
  });
});
