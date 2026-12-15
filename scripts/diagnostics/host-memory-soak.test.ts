import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DEFAULT_SOAK_CEILINGS,
  evaluateSoakVerdict,
  extractSamplesFromReport,
  summarizeAndEvaluateSoak,
  type SoakSample,
} from './soak-verdict.ts';
import { checkReportFile, parseCliArgs } from './host-memory-soak.ts';

const REPO_ROOT = resolve(import.meta.dir, '../..');
const SOAK_SCRIPT = resolve(import.meta.dir, 'host-memory-soak.ts');
const BASELINE_REPORT = resolve(import.meta.dir, 'soak-results.json');

function makeSamples(entries: Array<{ uptimeSeconds: number; rssMb: number; heapUsedMb: number }>): SoakSample[] {
  return entries.map((entry, idx) => ({
    timestamp: 1_790_000_000_000 + idx * 15_000,
    uptimeSeconds: entry.uptimeSeconds,
    rssMb: entry.rssMb,
    heapUsedMb: entry.heapUsedMb,
    heapTotalMb: entry.heapUsedMb + 20,
    writesTotal: (idx + 1) * 100,
    storageMbTotal: (idx + 1) * 12,
    authTotal: (idx + 1) * 4,
  }));
}

describe('host-memory-soak fail-closed ceilings (#1056)', () => {
  test('committed 30-minute soak baseline passes all documented ceilings', () => {
    const verdict = checkReportFile(BASELINE_REPORT);
    expect(verdict.passed).toBe(true);
    expect(verdict.failures).toEqual([]);
    expect(verdict.measured.peakRssMb).toBeLessThan(DEFAULT_SOAK_CEILINGS.maxRssMb);
    expect(verdict.measured.secondHalfMedianHeapMb).toBeLessThanOrEqual(DEFAULT_SOAK_CEILINGS.maxPlateauHeapMb);
    expect(verdict.measured.finalHeapMb).toBeLessThanOrEqual(DEFAULT_SOAK_CEILINGS.maxPlateauHeapMb);
    expect(verdict.measured.secondHalfSlopeMbPerHour).toBeLessThanOrEqual(
      DEFAULT_SOAK_CEILINGS.maxRetainedSlopeMbPerHour,
    );
  });

  test('fails closed on zero samples or fewer than minSamples', () => {
    const empty = evaluateSoakVerdict([]);
    expect(empty.passed).toBe(false);
    expect(empty.failures[0]).toContain('sample-count');

    const tooShort = evaluateSoakVerdict(
      makeSamples([
        { uptimeSeconds: 10, rssMb: 300, heapUsedMb: 48 },
        { uptimeSeconds: 20, rssMb: 305, heapUsedMb: 49 },
      ]),
    );
    expect(tooShort.passed).toBe(false);
    expect(tooShort.failures.some((f) => f.startsWith('sample-count:'))).toBe(true);
  });

  test('fails closed when RSS reaches or exceeds 400 MiB', () => {
    const atLimit = evaluateSoakVerdict(
      makeSamples([
        { uptimeSeconds: 30, rssMb: 340, heapUsedMb: 52 },
        { uptimeSeconds: 60, rssMb: 360, heapUsedMb: 54 },
        { uptimeSeconds: 90, rssMb: 400, heapUsedMb: 55 },
        { uptimeSeconds: 120, rssMb: 350, heapUsedMb: 55 },
      ]),
    );
    expect(atLimit.passed).toBe(false);
    expect(atLimit.failures.some((f) => f.startsWith('rss-ceiling:'))).toBe(true);
  });

  test('fails closed when second-half collected heap plateau or final heap exceeds 60 MiB', () => {
    const plateauOver = evaluateSoakVerdict(
      makeSamples([
        { uptimeSeconds: 300, rssMb: 320, heapUsedMb: 50 },
        { uptimeSeconds: 600, rssMb: 322, heapUsedMb: 55 },
        { uptimeSeconds: 900, rssMb: 325, heapUsedMb: 61.5 },
        { uptimeSeconds: 1200, rssMb: 325, heapUsedMb: 61.6 },
        { uptimeSeconds: 1500, rssMb: 325, heapUsedMb: 61.5 },
        { uptimeSeconds: 1800, rssMb: 325, heapUsedMb: 61.6 },
      ]),
    );
    expect(plateauOver.passed).toBe(false);
    expect(plateauOver.failures.some((f) => f.startsWith('plateau-heap-ceiling:'))).toBe(true);
    expect(plateauOver.failures.some((f) => f.startsWith('final-heap-ceiling:'))).toBe(true);
  });

  test('fails closed on monotonic second-half heap growth even below 60 MiB', () => {
    const leaking = evaluateSoakVerdict(
      makeSamples([
        { uptimeSeconds: 300, rssMb: 300, heapUsedMb: 25 },
        { uptimeSeconds: 600, rssMb: 305, heapUsedMb: 30 },
        { uptimeSeconds: 900, rssMb: 310, heapUsedMb: 36 },
        { uptimeSeconds: 1200, rssMb: 315, heapUsedMb: 42 },
        { uptimeSeconds: 1500, rssMb: 320, heapUsedMb: 48 },
        { uptimeSeconds: 1800, rssMb: 325, heapUsedMb: 54 },
      ]),
    );
    expect(leaking.passed).toBe(false);
    expect(leaking.measured.secondHalfSlopeMbPerHour).toBeGreaterThan(DEFAULT_SOAK_CEILINGS.maxRetainedSlopeMbPerHour);
    expect(leaking.failures.some((f) => f.startsWith('heap-growth-slope:'))).toBe(true);
  });

  test('fails closed on zero time span or excessive peak heap spike', () => {
    const stagnantTime = evaluateSoakVerdict(
      makeSamples([
        { uptimeSeconds: 60, rssMb: 300, heapUsedMb: 50 },
        { uptimeSeconds: 60, rssMb: 300, heapUsedMb: 50 },
        { uptimeSeconds: 60, rssMb: 300, heapUsedMb: 50 },
        { uptimeSeconds: 60, rssMb: 300, heapUsedMb: 50 },
      ]),
    );
    expect(stagnantTime.passed).toBe(false);
    expect(stagnantTime.failures.some((f) => f.startsWith('positive-duration:'))).toBe(true);

    const spike = summarizeAndEvaluateSoak(
      makeSamples([
        { uptimeSeconds: 300, rssMb: 320, heapUsedMb: 52 },
        { uptimeSeconds: 600, rssMb: 320, heapUsedMb: 82 },
        { uptimeSeconds: 900, rssMb: 320, heapUsedMb: 55 },
        { uptimeSeconds: 1200, rssMb: 320, heapUsedMb: 55 },
        { uptimeSeconds: 1500, rssMb: 320, heapUsedMb: 55 },
        { uptimeSeconds: 1800, rssMb: 320, heapUsedMb: 55 },
      ]),
      1800,
    );
    expect(spike.verdict.passed).toBe(false);
    expect(spike.verdict.failures.some((f) => f.startsWith('peak-heap-ceiling:'))).toBe(true);
  });

  test('rejects invalid CLI arguments and malformed report JSON fail-closed', () => {
    expect(() => parseCliArgs(['--duration', '0'])).toThrow();
    expect(() => parseCliArgs(['--interval', '-1'])).toThrow();
    expect(() => parseCliArgs(['--check-report'])).toThrow();
    expect(() => extractSamplesFromReport({ summary: {} })).toThrow();
    const parsedBaseline = JSON.parse(readFileSync(BASELINE_REPORT, 'utf8')) as unknown;
    expect(extractSamplesFromReport(parsedBaseline)).toHaveLength(60);
  });

  test('CLI --check-report runs under Node, emits structured JSON verdict, and exits non-zero on breach', () => {
    // Node 22.15 requires --experimental-strip-types to execute .ts directly; Node 24 accepts the flag as well.
    const nodeTsArgs = ['--experimental-strip-types', '--no-warnings'];
    const passStdout = execFileSync(
      'node',
      [...nodeTsArgs, SOAK_SCRIPT, '--check-report', BASELINE_REPORT],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const passLine = passStdout.split('\n').find((line) => line.startsWith('SOAK_VERDICT_JSON:'));
    expect(passLine).toBeDefined();
    const passVerdict = JSON.parse(passLine!.slice('SOAK_VERDICT_JSON:'.length)) as { passed: boolean };
    expect(passVerdict.passed).toBe(true);

    const tmp = mkdtempSync(join(tmpdir(), 'pyric-soak-test-'));
    try {
      const badReport = join(tmp, 'breach.json');
      writeFileSync(
        badReport,
        JSON.stringify({
          samples: makeSamples([
            { uptimeSeconds: 300, rssMb: 350, heapUsedMb: 55 },
            { uptimeSeconds: 600, rssMb: 370, heapUsedMb: 58 },
            { uptimeSeconds: 900, rssMb: 412, heapUsedMb: 62 },
            { uptimeSeconds: 1200, rssMb: 425, heapUsedMb: 63 },
          ]),
        }),
      );
      let exitStatus = 0;
      let stdout = '';
      let stderr = '';
      try {
        execFileSync('node', [...nodeTsArgs, SOAK_SCRIPT, '--check-report', badReport], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        const failed = err as { status?: number; stdout?: string; stderr?: string };
        exitStatus = failed.status ?? 0;
        stdout = failed.stdout ?? '';
        stderr = failed.stderr ?? '';
      }
      expect(exitStatus).toBe(1);
      const failLine = stdout.split('\n').find((line) => line.startsWith('SOAK_VERDICT_JSON:'));
      expect(failLine).toBeDefined();
      const failVerdict = JSON.parse(failLine!.slice('SOAK_VERDICT_JSON:'.length)) as {
        passed: boolean;
        failures: string[];
      };
      expect(failVerdict.passed).toBe(false);
      expect(failVerdict.failures.some((f) => f.startsWith('rss-ceiling:'))).toBe(true);
      expect(stderr).toContain('Soak memory ceiling verdict FAILED:');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
