import { describe, expect, test } from 'bun:test';
import {
  formatPolicyFuzzFailure,
  parsePolicyFuzzArgs,
  replayCommandForPolicySeed,
  runNightlyPolicyFuzz,
} from './nightly-policy-fuzz.js';
import { PolicyFuzzFailure } from './nightly-policy-fuzz-suites.js';

describe('nightly policy differential and provePolicy fuzzer', () => {
  test('parses CLI and env options and rejects invalid inputs', () => {
    expect(parsePolicyFuzzArgs(['--seed=202612', '--rounds=4', '--suite=firestore', '--scale=0.5'], {})).toEqual({
      baseSeed: 202612,
      rounds: 4,
      suite: 'firestore',
      scale: 0.5,
    });
    expect(parsePolicyFuzzArgs([], { PYRIC_POLICY_FUZZ_SEED: '777', PYRIC_POLICY_FUZZ_ROUNDS: '2' })).toEqual({
      baseSeed: 777,
      rounds: 2,
      suite: 'all',
      scale: 1,
    });
    expect(() => parsePolicyFuzzArgs(['--seed=0'], {})).toThrow(/Invalid --seed/);
    expect(() => parsePolicyFuzzArgs(['--rounds=-1'], {})).toThrow(/Invalid --rounds/);
    expect(() => parsePolicyFuzzArgs(['--suite=bogus'], {})).toThrow(/Invalid --suite/);
  });

  test('formats copy-pastable seed replay diagnostics on mismatch', () => {
    const err = new PolicyFuzzFailure(424242, 'rtdb', 'rtdb-sim#1.2', 'sim=DENY interp=ALLOW');
    const report = formatPolicyFuzzFailure(err);
    expect(report).toContain('FAIL seed=424242 suite=rtdb case=rtdb-sim#1.2');
    expect(report).toContain(replayCommandForPolicySeed(424242, 'rtdb'));
    expect(report).toContain('sim=DENY interp=ALLOW');
  });

  test('executes all 8 suites cleanly on a deterministic bounded seed slice', async () => {
    const result = await runNightlyPolicyFuzz({
      baseSeed: 314159,
      rounds: 1,
      suite: 'all',
      scale: 0.25,
    });
    expect(result.rounds).toBe(1);
    expect(result.proveRuns).toBe(6);
    expect(result.totalCases).toBeGreaterThan(200);
  }, 60_000);

  test('normalizes empty RTDB write roots and handles known polymorphic + fail-closed cases on seed 136301', async () => {
    const result = await runNightlyPolicyFuzz({
      baseSeed: 136301,
      rounds: 1,
      suite: 'rtdb',
      scale: 1,
    });
    expect(result.rounds).toBe(1);
    expect(result.totalCases).toBeGreaterThanOrEqual(80);
  }, 60_000);
});
