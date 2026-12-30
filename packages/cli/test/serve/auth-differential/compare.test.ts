import { describe, expect, test } from 'bun:test';
import { firstMismatch, normalizeTrace, type Trace } from './compare.js';
import { formatFailureReport, replayCommandFor, type Verdict } from './differential.js';
import { generateSequence } from './generator.js';

function emptyTrace(overrides: Partial<Trace> = {}): Trace {
  return {
    seed: 1,
    steps: [],
    events: {},
    currentUser: null,
    adminUsers: [],
    bundleUsers: [],
    generatedUids: [],
    ...overrides,
  };
}

describe('Auth differential generator and trace comparison', () => {
  test('generateSequence is deterministic for a fixed seed and exercises core Auth ops', () => {
    const a = generateSequence(42, { minSteps: 30, maxSteps: 30 });
    const b = generateSequence(42, { minSteps: 30, maxSteps: 30 });
    expect(a).toEqual(b);
    expect(a.steps.length).toBe(30);

    const seenOps = new Set<string>();
    for (let seed = 1; seed <= 40; seed++) {
      for (const step of generateSequence(seed).steps) {
        seenOps.add(step.op);
      }
    }
    for (const requiredOp of [
      'createUser',
      'signInEmail',
      'signInAnon',
      'signInCustom',
      'updateProfile',
      'updateEmail',
      'updatePassword',
      'reauthenticate',
      'linkEmail',
      'unlinkProvider',
      'getTokenResult',
      'reload',
      'signOut',
      'deleteUser',
      'adminSetClaims',
      'adminSetDisabled',
      'adminRevokeTokens',
    ]) {
      expect(seenOps.has(requiredOp), `missing op ${requiredOp}`).toBe(true);
    }
  });

  test('normalizes per-plane minted UIDs in order while catching real divergences', () => {
    const sandbox = normalizeTrace(emptyTrace({
      steps: [{ ok: { uid: 'sbx-uid-1', email: 'alice@example.test' } }],
      events: { 'L0 authState': [{ uid: 'sbx-uid-1' }] },
      currentUser: { uid: 'sbx-uid-1' },
      adminUsers: [{ uid: 'sbx-uid-1', email: 'alice@example.test', customClaims: { role: 'admin' } }],
      bundleUsers: [{ uid: 'sbx-uid-1', email: 'alice@example.test', customClaims: { role: 'admin' } }],
      generatedUids: ['sbx-uid-1'],
    }));
    const hosted = normalizeTrace(emptyTrace({
      steps: [{ ok: { uid: 'hst-uid-9', email: 'alice@example.test' } }],
      events: { 'L0 authState': [{ uid: 'hst-uid-9' }] },
      currentUser: { uid: 'hst-uid-9' },
      adminUsers: [{ uid: 'hst-uid-9', email: 'alice@example.test', customClaims: { role: 'admin' } }],
      bundleUsers: [{ uid: 'hst-uid-9', email: 'alice@example.test', customClaims: { role: 'admin' } }],
      generatedUids: ['hst-uid-9'],
    }));
    expect(firstMismatch({ sandbox, hosted })).toBeNull();

    const badBundle = normalizeTrace(emptyTrace({
      adminUsers: [{ uid: 'ct-alice', customClaims: { role: 'admin' } }],
      bundleUsers: [{ uid: 'ct-alice', customClaims: {} }],
    }));
    expect(firstMismatch({ sandbox: badBundle })?.where).toBe('bundleRoundTrip.sandbox');
  });

  test('formats copy-pastable seed replay diagnostics on mismatch', () => {
    const seq = generateSequence(77, { minSteps: 4, maxSteps: 4 });
    const verdict: Verdict = {
      sequence: seq,
      mismatch: { where: 'steps[0]', kind: 'step createUser', stepIndex: 0, values: { sandbox: 'a', hosted: 'b' } },
      tolerated: [],
    };
    const report = formatFailureReport(verdict, verdict, 30);
    expect(report).toContain('seed 77: steps[0]');
    expect(report).toContain(replayCommandFor(77, 30));
    expect(report).toContain('auth-differential/differential.ts --start=77 --count=1 --steps=30');
  });
});
