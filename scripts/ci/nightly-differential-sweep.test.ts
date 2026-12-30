import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildNightlySweepInvocation,
  computeNightlySoakSeed,
  computeNightlySweepWindow,
  runNightlySweepCli,
} from './nightly-differential-sweep.ts';

const REPO_ROOT = resolve(import.meta.dir, '../..');

describe('nightly-differential-sweep UTC seed rotation', () => {
  test('derives deterministic disjoint windows per target from the UTC calendar date', () => {
    const jan1Morning = computeNightlySweepWindow(new Date('2026-01-01T00:05:00.000Z'));
    const jan1Evening = computeNightlySweepWindow(new Date('2026-01-01T23:59:59.999Z'));
    expect(jan1Morning).toEqual({
      utcDate: '2026-01-01',
      dayOffset: 0,
      start: 1000,
      count: 2000,
      steps: 40,
      chunks: 2,
    });
    expect(jan1Evening.start).toBe(jan1Morning.start);

    const jan2 = computeNightlySweepWindow(new Date('2026-01-02T09:17:00.000Z'));
    expect(jan2.utcDate).toBe('2026-01-02');
    expect(jan2.start).toBe(3000);
    expect(jan2.start).toBe(jan1Morning.start + jan1Morning.count);

    const nov17 = computeNightlySweepWindow(new Date('2026-11-17T09:17:00.000Z'));
    expect(nov17.utcDate).toBe('2026-11-17');
    expect(nov17.dayOffset).toBe(320);
    expect(nov17.start).toBe(641000);

    const authDay0 = computeNightlySweepWindow(new Date('2026-01-01T09:17:00.000Z'), undefined, 'auth');
    const authDay1 = computeNightlySweepWindow(new Date('2026-01-02T09:17:00.000Z'), undefined, 'auth');
    expect(authDay0.start).toBe(1000);
    expect(authDay0.count).toBe(600);
    expect(authDay1.start).toBe(1600);

    const storageDay1 = computeNightlySweepWindow(new Date('2026-01-02T09:17:00.000Z'), undefined, 'storage');
    expect(storageDay1.start).toBe(1600);
    expect(storageDay1.count).toBe(600);

    const policyDay0 = computeNightlySweepWindow(new Date('2026-01-01T09:17:00.000Z'), undefined, 'policy');
    const policyDay1 = computeNightlySweepWindow(new Date('2026-01-02T09:17:00.000Z'), undefined, 'policy');
    expect(policyDay0.start).toBe(100_000);
    expect(policyDay0.count).toBe(16);
    expect(policyDay1.start).toBe(100_100);
  });

  test('builds exact invocations for rtdb, firestore, auth, storage, and policy and rejects unknown targets', () => {
    const nov17 = new Date('2026-11-17T09:17:00.000Z');
    const rtdbWin = computeNightlySweepWindow(nov17, undefined, 'rtdb');
    const rtdbInv = buildNightlySweepInvocation('rtdb', rtdbWin);
    expect(rtdbInv.script).toBe('packages/cli/test/serve/rtdb-differential/differential.ts');
    expect(rtdbInv.args).toEqual(['--start=641000', '--count=2000', '--steps=40', '--chunks=2']);
    expect(rtdbInv.replayCommand).toBe(
      'bun packages/cli/test/serve/rtdb-differential/differential.ts --start=641000 --count=2000 --steps=40 --chunks=2',
    );

    const fsInv = buildNightlySweepInvocation('firestore', rtdbWin);
    expect(fsInv.script).toBe('packages/cli/test/serve/firestore-differential/differential.ts');
    expect(fsInv.args).toEqual(['--start=641000', '--count=2000', '--steps=40', '--chunks=2']);

    const authWin = computeNightlySweepWindow(nov17, undefined, 'auth');
    const authInv = buildNightlySweepInvocation('auth', authWin);
    expect(authInv.script).toBe('packages/cli/test/serve/auth-differential/differential.ts');
    expect(authInv.args).toEqual(['--start=193000', '--count=600', '--steps=30', '--chunks=2']);

    const storageWin = computeNightlySweepWindow(nov17, undefined, 'storage');
    const storageInv = buildNightlySweepInvocation('storage', storageWin);
    expect(storageInv.script).toBe('packages/cli/test/serve/storage-differential/differential.ts');
    expect(storageInv.args).toEqual(['--start=193000', '--count=600', '--steps=30', '--chunks=2']);

    const policyWin = computeNightlySweepWindow(nov17, undefined, 'policy');
    const policyInv = buildNightlySweepInvocation('policy', policyWin);
    expect(policyInv.script).toBe('packages/rules/test/policy/nightly-policy-fuzz.ts');
    expect(policyInv.args).toEqual(['--seed=132000', '--rounds=16']);
    expect(policyInv.replayCommand).toBe(
      'bun packages/rules/test/policy/nightly-policy-fuzz.ts --seed=132000 --rounds=16',
    );

    expect(() => buildNightlySweepInvocation('unknown', rtdbWin)).toThrow(
      /expected 'rtdb', 'firestore', 'auth', 'storage', or 'policy'/,
    );
  });

  test('computes deterministic YYYYMMDD soak seed and emits GITHUB_OUTPUT and summary', () => {
    const soak = computeNightlySoakSeed(new Date('2026-11-17T09:47:00.000Z'));
    expect(soak).toEqual({
      utcDate: '2026-11-17',
      seed: '20261117',
      replayCommand: 'SOAK_SEED=20261117 SOAK_MINUTES=60 bun test/apps/run.ts long-session-soak',
    });

    const dir = mkdtempSync(join(tmpdir(), 'nightly-soak-seed-test-'));
    const outputPath = join(dir, 'output.txt');
    const summaryPath = join(dir, 'summary.md');
    const logs: string[] = [];
    try {
      const code = runNightlySweepCli({
        argv: ['soak-seed'],
        env: {
          NIGHTLY_SWEEP_DATE: '2026-11-17',
          GITHUB_OUTPUT: outputPath,
          GITHUB_STEP_SUMMARY: summaryPath,
        },
        log: (line) => logs.push(line),
      });
      expect(code).toBe(0);
      expect(readFileSync(outputPath, 'utf8')).toBe('seed=20261117\n');
      expect(readFileSync(summaryPath, 'utf8')).toContain('20261117');
      expect(logs.join('\n')).toContain('SOAK_SEED=20261117');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('prints start seed and replay command, writes GITHUB_STEP_SUMMARY, and honors env overrides', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nightly-sweep-test-'));
    const summaryPath = join(dir, 'summary.md');
    const logs: string[] = [];
    const spawned: Array<{ cmd: string; args: string[] }> = [];

    try {
      const code = runNightlySweepCli({
        argv: ['rtdb'],
        env: {
          NIGHTLY_SWEEP_DATE: '2026-11-17',
          GITHUB_STEP_SUMMARY: summaryPath,
        },
        log: (line) => logs.push(line),
        spawnRunner: (cmd, args) => {
          spawned.push({ cmd, args });
          return 0;
        },
      });

      expect(code).toBe(0);
      expect(spawned).toEqual([
        {
          cmd: 'bun',
          args: [
            'packages/cli/test/serve/rtdb-differential/differential.ts',
            '--start=641000',
            '--count=2000',
            '--steps=40',
            '--chunks=2',
          ],
        },
      ]);
      const joinedLogs = logs.join('\n');
      expect(joinedLogs).toContain('start=641000');
      expect(joinedLogs).toContain(
        'bun packages/cli/test/serve/rtdb-differential/differential.ts --start=641000 --count=2000 --steps=40 --chunks=2',
      );
      const summary = readFileSync(summaryPath, 'utf8');
      expect(summary).toContain('641000');
      expect(summary).toContain('rtdb-differential/differential.ts');

      const policySpawned: Array<{ cmd: string; args: string[] }> = [];
      const policyCode = runNightlySweepCli({
        argv: ['policy'],
        env: {
          NIGHTLY_SWEEP_DATE: '2026-11-17',
          NIGHTLY_SWEEP_ROUNDS: '4',
        },
        log: () => {},
        spawnRunner: (cmd, args) => {
          policySpawned.push({ cmd, args });
          return 0;
        },
      });
      expect(policyCode).toBe(0);
      expect(policySpawned).toEqual([
        {
          cmd: 'bun',
          args: ['packages/rules/test/policy/nightly-policy-fuzz.ts', '--seed=132000', '--rounds=4'],
        },
      ]);

      for (const badDate of ['2026-02-99', '2026-02-31', 'not-a-timestamp']) {
        expect(() =>
          runNightlySweepCli({
            argv: ['rtdb'],
            env: { NIGHTLY_SWEEP_DATE: badDate },
            log: () => {},
            spawnRunner: () => 0,
          }),
        ).toThrow(/Invalid NIGHTLY_SWEEP_DATE/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('wires scheduled nightly sweeps in build.yml and rotated soak seed in slow-scenarios.yml', () => {
    const raw = readFileSync(join(REPO_ROOT, '.github/workflows/build.yml'), 'utf8');
    const parsed = Bun.YAML.parse(raw) as {
      jobs: Record<string, { steps?: Array<{ name?: string; if?: string; run?: string }> }>;
    };

    const expectedSweeps: Array<[string, string]> = [
      ['rtdb-differential', 'bun scripts/ci/nightly-differential-sweep.ts rtdb'],
      ['firestore-differential', 'bun scripts/ci/nightly-differential-sweep.ts firestore'],
      ['auth-differential', 'bun scripts/ci/nightly-differential-sweep.ts auth'],
      ['storage-differential', 'bun scripts/ci/nightly-differential-sweep.ts storage'],
      ['policy-oracle', 'bun scripts/ci/nightly-differential-sweep.ts policy'],
    ];

    for (const [jobId, expectedRun] of expectedSweeps) {
      const sweep = parsed.jobs[jobId]?.steps?.find((s) => s.name === 'Nightly sweep');
      expect(sweep?.if, jobId).toBe("github.event_name == 'schedule'");
      expect(sweep?.run, jobId).toBe(expectedRun);
    }

    const planTests = parsed.jobs.plan?.steps?.find(
      (s) => s.name === 'Test fail-closed selection policy',
    );
    expect(planTests?.run).toContain('scripts/ci/nightly-differential-sweep.test.ts');

    const slowRaw = readFileSync(join(REPO_ROOT, '.github/workflows/slow-scenarios.yml'), 'utf8');
    const slowParsed = Bun.YAML.parse(slowRaw) as {
      jobs: Record<string, {
        if?: string;
        'timeout-minutes'?: number;
        steps?: Array<{ id?: string; name?: string; if?: string; run?: string; env?: Record<string, string> }>;
      }>;
    };
    const soakJob = slowParsed.jobs.soak;
    expect(soakJob?.if).toContain("github.event_name == 'schedule'");
    expect(soakJob?.['timeout-minutes']).toBeGreaterThanOrEqual(90);
    const seedStep = soakJob?.steps?.find((s) => s.id === 'soak-seed');
    expect(seedStep?.if).toBe("github.event_name == 'schedule' && !inputs.soak_seed");
    expect(seedStep?.run).toBe('bun scripts/ci/nightly-differential-sweep.ts soak-seed');
    const runStep = soakJob?.steps?.find((s) => s.name === 'Long-session soak');
    expect(runStep?.env?.SOAK_SEED).toBe('${{ inputs.soak_seed || steps.soak-seed.outputs.seed }}');
  });
});
