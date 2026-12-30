/**
 * Fast deterministic PR gate for the seeded Storage differential runner:
 * runs saved regression fixtures plus a fixed seed slice across in-process
 * `pyric/storage` (`sandbox`) and the hosted `@pyric/cli` HTTP byte route +
 * WebSocket serve plane (`hosted`).
 *
 * Replay any single seed or custom sweep via environment variables:
 *   PYRIC_STORAGE_DIFF_SEED=42 bun test --cwd packages/cli ./test/serve/storage-differential/storage-differential.gate.ts
 *   PYRIC_STORAGE_DIFF_SEED=1 PYRIC_STORAGE_DIFF_SEEDS=200 bun test --cwd packages/cli ./test/serve/storage-differential/storage-differential.gate.ts
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import {
  createPlaneRunner,
  formatFailureReport,
  readFixtures,
  runAll,
  shrink,
  type PlaneRunner,
  type Verdict,
} from './differential.js';
import { generateSequence, type GenerateOptions } from './generator.js';
import { KNOWN_DIVERGENCES } from './known-divergences.js';
import type { PlaneName } from './planes.js';
import type { Sequence } from './sequence.js';

const PLANES: readonly PlaneName[] = ['sandbox', 'hosted'];

const DEFAULT_PR_START = 1;
const DEFAULT_PR_COUNT = 32;

function resolveSeedConfig(): { start: number; count: number; fixedSteps?: number; singleReplay: boolean } {
  const envSeed = process.env.PYRIC_STORAGE_DIFF_SEED;
  const envCount = process.env.PYRIC_STORAGE_DIFF_SEEDS;
  const envSteps = process.env.PYRIC_STORAGE_DIFF_STEPS;

  const start = envSeed !== undefined ? Number(envSeed) : DEFAULT_PR_START;
  let count = DEFAULT_PR_COUNT;
  if (envCount !== undefined) {
    count = Number(envCount);
  } else if (envSeed !== undefined) {
    count = 1;
  }

  const out: { start: number; count: number; fixedSteps?: number; singleReplay: boolean } = {
    start,
    count,
    singleReplay: envSeed !== undefined,
  };
  if (envSteps !== undefined) {
    out.fixedSteps = Number(envSteps);
  }
  return out;
}

const CONFIG = resolveSeedConfig();
let runner: PlaneRunner;
let fixtureVerdicts: Verdict[] = [];
let seedVerdicts: Verdict[] = [];

beforeAll(async () => {
  const chunks = Number(process.env.PYRIC_STORAGE_DIFF_CHUNKS ?? 2);
  runner = await createPlaneRunner({ chunks });

  const fixtureSequences: Sequence[] = CONFIG.singleReplay
    ? []
    : readFixtures(join(import.meta.dir, 'fixtures'));

  const genOpts: GenerateOptions = {};
  if (CONFIG.fixedSteps !== undefined) {
    genOpts.minSteps = CONFIG.fixedSteps;
    genOpts.maxSteps = CONFIG.fixedSteps;
  }
  const seedSequences = Array.from(
    { length: CONFIG.count },
    (_, index) => generateSequence(CONFIG.start + index, genOpts),
  );

  const combined = await runAll(runner, PLANES, [...fixtureSequences, ...seedSequences]);
  fixtureVerdicts = combined.slice(0, fixtureSequences.length);
  seedVerdicts = combined.slice(fixtureSequences.length);
}, 120_000);

afterAll(() => {
  runner?.dispose();
});

async function collectFailures(verdicts: readonly Verdict[], fixedSteps?: number): Promise<string[]> {
  const failures: string[] = [];
  for (const verdict of verdicts) {
    if (verdict.mismatch === null) continue;
    const shrunk = await shrink(runner, PLANES, verdict);
    failures.push(formatFailureReport(verdict, shrunk, fixedSteps));
  }
  return failures;
}

describe('Storage differential', () => {
  test('every saved fixture agrees on sandbox and hosted planes', async () => {
    if (fixtureVerdicts.length === 0) return;
    const failures = await collectFailures(fixtureVerdicts);
    expect(failures).toEqual([]);
    const reproduced = new Set(fixtureVerdicts.flatMap((verdict) => verdict.tolerated));
    const unreproduced = KNOWN_DIVERGENCES
      .map((divergence) => divergence.name)
      .filter((name) => !reproduced.has(name));
    expect(unreproduced).toEqual([]);
  }, 60_000);

  test(`seeds ${CONFIG.start} to ${CONFIG.start + CONFIG.count - 1} agree on sandbox and hosted planes`, async () => {
    const failures = await collectFailures(seedVerdicts, CONFIG.fixedSteps);
    expect(failures).toEqual([]);
  }, 120_000);
});
