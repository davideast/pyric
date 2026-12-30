#!/usr/bin/env bun
/**
 * Nightly randomized Rules/Policy differential + `provePolicy` sweep runner.
 *
 * Exercises fresh seeds beyond the fixed PR seeds (`0x5eed1001`..`0x5eed5001`)
 * across standalone functions, helper DAG / derive policies, RE2 Unicode parity,
 * Firestore/RTDB/Storage lowerings, split-enforcement parity, and `provePolicy`
 * guided fuzzing. Any failure prints the exact failing seed and a one-liner
 * replay command.
 *
 *   bun packages/rules/test/policy/nightly-policy-fuzz.ts \
 *     [--seed=100000] [--rounds=12] [--suite=all] [--scale=1]
 */

import { createModuleLoader } from './fuzz-oracle.js';
import { createRng } from './fuzz-prng.js';
import {
  PolicyFuzzFailure,
  runDagRound,
  runFirestoreRound,
  runProvePolicyRound,
  runRe2Round,
  runRtdbRound,
  runSplitRound,
  runStandaloneRound,
  runStorageRound,
  type PolicyFuzzSuiteName,
} from './nightly-policy-fuzz-suites.js';

export const ALL_SUITES: readonly PolicyFuzzSuiteName[] = [
  'standalone',
  'dag',
  're2',
  'firestore',
  'rtdb',
  'storage',
  'split',
  'prove',
];

export interface NightlyPolicyFuzzOptions {
  baseSeed: number;
  rounds: number;
  suite: 'all' | PolicyFuzzSuiteName;
  scale: number;
}

export interface NightlyPolicyFuzzResult {
  baseSeed: number;
  rounds: number;
  totalCases: number;
  proveRuns: number;
  elapsedMs: number;
}

export function replayCommandForPolicySeed(seed: number, suite: 'all' | PolicyFuzzSuiteName = 'all'): string {
  const suiteFlag = suite === 'all' ? '' : ` --suite=${suite}`;
  return `bun packages/rules/test/policy/nightly-policy-fuzz.ts --seed=${seed} --rounds=1${suiteFlag}`;
}

export function formatPolicyFuzzFailure(failure: PolicyFuzzFailure): string {
  return [
    `[policy-nightly-fuzz] FAIL seed=${failure.roundSeed} suite=${failure.suite} case=${failure.caseId}`,
    `  replay: ${replayCommandForPolicySeed(failure.roundSeed, failure.suite)}`,
    `  detail: ${failure.message.slice(0, 2000)}`,
  ].join('\n');
}

export function parsePolicyFuzzArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): NightlyPolicyFuzzOptions {
  const parsed: Record<string, string> = {};
  for (const arg of argv) {
    const clean = arg.replace(/^--/, '');
    const eq = clean.indexOf('=');
    if (eq === -1) {
      if (clean.length > 0) parsed[clean] = 'true';
    } else {
      const k = clean.slice(0, eq);
      const v = clean.slice(eq + 1);
      if (k.length > 0) parsed[k] = v;
    }
  }

  const rawSeed = parsed.seed ?? env.PYRIC_POLICY_FUZZ_SEED ?? '100000';
  const baseSeed = Number(rawSeed);
  if (!Number.isInteger(baseSeed) || baseSeed < 1) {
    throw new Error(`Invalid --seed '${rawSeed}': expected positive integer`);
  }

  const rawRounds = parsed.rounds ?? env.PYRIC_POLICY_FUZZ_ROUNDS ?? '12';
  const rounds = Number(rawRounds);
  if (!Number.isInteger(rounds) || rounds < 1) {
    throw new Error(`Invalid --rounds '${rawRounds}': expected positive integer`);
  }

  const rawSuite = parsed.suite ?? env.PYRIC_POLICY_FUZZ_SUITE ?? 'all';
  if (rawSuite !== 'all' && !(ALL_SUITES as readonly string[]).includes(rawSuite)) {
    throw new Error(`Invalid --suite '${rawSuite}': expected 'all' or one of ${ALL_SUITES.join(', ')}`);
  }

  const rawScale = parsed.scale ?? env.PYRIC_POLICY_FUZZ_SCALE ?? '1';
  const scale = Number(rawScale);
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new Error(`Invalid --scale '${rawScale}': expected positive number`);
  }

  return {
    baseSeed: baseSeed >>> 0,
    rounds,
    suite: rawSuite as 'all' | PolicyFuzzSuiteName,
    scale,
  };
}

function scaled(base: number, scale: number, min = 1): number {
  return Math.max(min, Math.round(base * scale));
}

export async function runNightlyPolicyFuzz(
  options: NightlyPolicyFuzzOptions,
): Promise<NightlyPolicyFuzzResult> {
  const started = Date.now();
  const loader = createModuleLoader('pyric-policy-nightly-');
  const suites = options.suite === 'all' ? ALL_SUITES : [options.suite];
  let totalCases = 0;
  let proveRuns = 0;

  try {
    for (let r = 0; r < options.rounds; r++) {
      const roundSeed = (options.baseSeed + r) >>> 0;
      const rootRng = createRng(roundSeed);

      if (suites.includes('standalone')) {
        totalCases += await runStandaloneRound(
          loader,
          rootRng.fork(0x1001),
          roundSeed,
          scaled(8, options.scale, 2),
          scaled(6, options.scale, 2),
        );
      }
      if (suites.includes('dag')) {
        totalCases += await runDagRound(
          loader,
          rootRng.fork(0x1002),
          roundSeed,
          scaled(4, options.scale, 1),
          scaled(8, options.scale, 2),
        );
      }
      if (suites.includes('re2')) {
        totalCases += await runRe2Round(
          loader,
          rootRng.fork(0x1003),
          roundSeed,
          scaled(120, options.scale, 20),
        );
      }
      if (suites.includes('firestore')) {
        totalCases += await runFirestoreRound(
          loader,
          rootRng.fork(0x2001),
          roundSeed,
          scaled(8, options.scale, 2),
          scaled(10, options.scale, 3),
        );
      }
      if (suites.includes('rtdb')) {
        totalCases += await runRtdbRound(
          loader,
          rootRng.fork(0x3001),
          roundSeed,
          scaled(8, options.scale, 2),
          scaled(10, options.scale, 4),
        );
      }
      if (suites.includes('storage')) {
        totalCases += await runStorageRound(
          loader,
          rootRng.fork(0x4001),
          roundSeed,
          scaled(8, options.scale, 2),
          scaled(10, options.scale, 3),
        );
      }
      if (suites.includes('split')) {
        totalCases += await runSplitRound(
          loader,
          rootRng.fork(0x5001),
          roundSeed,
          scaled(3, options.scale, 1),
          scaled(8, options.scale, 3),
        );
      }
      if (suites.includes('prove')) {
        const res = runProvePolicyRound(
          rootRng.fork(0x6001),
          roundSeed,
          scaled(120, options.scale, 25),
        );
        proveRuns += res.proveRuns;
        totalCases += res.casesExecuted;
      }
    }
  } finally {
    loader.cleanup();
  }

  return {
    baseSeed: options.baseSeed,
    rounds: options.rounds,
    totalCases,
    proveRuns,
    elapsedMs: Date.now() - started,
  };
}

async function main(): Promise<void> {
  const options = parsePolicyFuzzArgs(process.argv.slice(2));
  console.log(
    `[policy-nightly-fuzz] start baseSeed=${options.baseSeed} rounds=${options.rounds} suite=${options.suite} scale=${options.scale}`,
  );
  console.log(
    `[policy-nightly-fuzz] replay: bun packages/rules/test/policy/nightly-policy-fuzz.ts --seed=${options.baseSeed} --rounds=${options.rounds}${options.suite === 'all' ? '' : ` --suite=${options.suite}`}`,
  );
  try {
    const result = await runNightlyPolicyFuzz(options);
    console.log(
      `[policy-nightly-fuzz] PASS baseSeed=${result.baseSeed} rounds=${result.rounds} totalCases=${result.totalCases} proveRuns=${result.proveRuns} elapsedMs=${result.elapsedMs}`,
    );
  } catch (err) {
    if (err instanceof PolicyFuzzFailure) {
      console.error(formatPolicyFuzzFailure(err));
    } else {
      console.error(`[policy-nightly-fuzz] ERROR baseSeed=${options.baseSeed}:`, err);
    }
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
