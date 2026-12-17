import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT_PATH = resolve(import.meta.dir, 'conformance-gates.sh');

interface FixtureRepo {
  readonly dir: string;
  readonly binDir: string;
  readonly shas: { readonly good: string; readonly bad1: string; readonly bad2: string; readonly head: string };
  readonly cleanup: () => void;
}

function makeFixtureRepo(): FixtureRepo {
  const root = mkdtempSync(join(tmpdir(), 'pyric-conformance-gates-'));
  const dir = join(root, 'repo');
  const binDir = join(root, 'bin');
  mkdirSync(join(dir, 'scripts', 'ci'), { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const git = (...args: string[]): string =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();

  git('init', '-b', 'main');

  const commit = (buildOk: boolean, tag: string): string => {
    writeFileSync(
      join(dir, 'scripts', 'build.sh'),
      buildOk ? `#!/usr/bin/env bash\necho "build ok (${tag})"\n` : `#!/usr/bin/env bash\necho "build failed (${tag})" >&2\nexit 1\n`,
    );
    chmodSync(join(dir, 'scripts', 'build.sh'), 0o755);
    writeFileSync(join(dir, 'state.txt'), `${tag}\n`);
    git('add', '.');
    git('commit', '-m', tag);
    return git('rev-parse', 'HEAD');
  };

  const good = commit(true, 'good-base');
  const bad1 = commit(false, 'broken-1');
  const bad2 = commit(false, 'broken-2');
  const head = commit(true, 'head-fix');

  // Fake `bun` stub that records compat:coverage arguments and emits minimal JSON for coverage.ts.
  const fakeBun = join(binDir, 'bun');
  writeFileSync(
    fakeBun,
    `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  *"packages/conformance/src/coverage.ts --json"*)
    state="$(tr -d '\\n' < state.txt)"
    printf '{"state":"%s"}\\n' "$state"
    ;;
  *"compat:coverage"*)
    printf '%s\\n' "$*" > "$FAKE_COVERAGE_ARGS_FILE"
    echo "coverage ok"
    ;;
  *)
    exit 0
    ;;
esac
`,
  );
  chmodSync(fakeBun, 0o755);

  return {
    dir,
    binDir,
    shas: { good, bad1, bad2, head },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function runGate(repo: FixtureRepo, envExtra: Record<string, string>) {
  const scratch = mkdtempSync(join(tmpdir(), 'pyric-cg-scratch-'));
  const argsFile = join(scratch, 'coverage-args.txt');
  try {
    const res = spawnSync('bash', [SCRIPT_PATH], {
      cwd: repo.dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${repo.binDir}:${process.env.PATH ?? ''}`,
        RUNNER_TEMP: scratch,
        FAKE_COVERAGE_ARGS_FILE: argsFile,
        ...envExtra,
      },
    });
    const coverageArgs = (() => {
      try {
        return readFileSync(argsFile, 'utf8').trim();
      } catch {
        return '';
      }
    })();
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, coverageArgs };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

describe('scripts/ci/conformance-gates.sh base-commit fallback', () => {
  test('uses exact base commit with no fallback warning when base builds cleanly', () => {
    const repo = makeFixtureRepo();
    try {
      const res = runGate(repo, { COVERAGE_BASE_SHA: repo.shas.good });
      expect(res.status).toBe(0);
      expect(res.coverageArgs).toContain(`--base-commit ${repo.shas.good}`);
      expect(res.stdout).not.toContain('::warning::');
    } finally {
      repo.cleanup();
    }
  });

  test('walks back first-parent ancestors to last buildable commit when base fails to build', () => {
    const repo = makeFixtureRepo();
    try {
      const res = runGate(repo, { COVERAGE_BASE_SHA: repo.shas.bad2 });
      expect(res.status).toBe(0);
      expect(res.coverageArgs).toContain(`--base-commit ${repo.shas.good}`);
      expect(res.stdout).toContain(
        `::warning::Coverage base commit ${repo.shas.bad2} failed to build; comparing against last buildable first-parent ancestor ${repo.shas.good} (2 commit(s) earlier).`,
      );
    } finally {
      repo.cleanup();
    }
  });

  test('fails closed when no ancestor builds within COVERAGE_BASE_FALLBACK_DEPTH', () => {
    const repo = makeFixtureRepo();
    try {
      const res = runGate(repo, {
        COVERAGE_BASE_SHA: repo.shas.bad2,
        COVERAGE_BASE_FALLBACK_DEPTH: '1',
      });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain(`Could not compute the coverage report for the base commit ${repo.shas.bad2}`);
      expect(res.coverageArgs).toBe('');
    } finally {
      repo.cleanup();
    }
  });

  test('uses restored cached base report directly without building a worktree', () => {
    const repo = makeFixtureRepo();
    const cacheDir = mkdtempSync(join(tmpdir(), 'pyric-cg-cache-'));
    try {
      const cached = join(cacheDir, 'report.json');
      writeFileSync(cached, '{"cached":true}\n');
      const res = runGate(repo, {
        COVERAGE_BASE_SHA: repo.shas.bad2,
        COVERAGE_BASE_REPORT: cached,
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain(`Coverage base report for ${repo.shas.bad2} restored from the cache.`);
      expect(res.coverageArgs).toContain(`--base-commit ${repo.shas.bad2}`);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
      repo.cleanup();
    }
  });
});
