import { describe, expect, test } from 'bun:test';
import { FirestoreQueryTimeoutError } from '../../src/firestore-probe-outcomes.ts';
import {
  buildScopedFirestoreRulesTarget,
  captureFirestoreOutcome,
  firestoreErrorCodeOf,
  isNonRecordableFirestoreError,
  scrubScopedFirestoreRunPath,
  seedFirestoreRestDocument,
  waitForFirestoreAuthReady,
  waitForFirestoreRulesReady,
  withFirestoreProbeTimeout,
} from '../../src/firestore-scoped-rules-probe-guards.ts';

function codedError(code: string, message = code): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

describe('firestore-scoped-rules-probe-guards', () => {
  test('builds a scoped cloud.firestore rules target and scrubs dynamic run paths', () => {
    const block = '      match /__pyric_fs_probe/sbf_1 { allow read: if false; }';
    const target = buildScopedFirestoreRulesTarget({
      marker: '@pyric/oracle-sbf-sbf_1',
      block,
    });
    expect(target.service).toBe('Firestore');
    expect(target.release).toBe('cloud.firestore');
    expect(target.rulesFileName).toBe('firestore.rules');
    expect(target.marker).toBe('@pyric/oracle-sbf-sbf_1');
    expect(target.freshRules).toContain(block);
    expect(target.freshRules).toContain('match /{document=**} { allow read, write: if false; }');
    expect(target.insertAfter.test('match /databases/{database}/documents {')).toBe(true);
    expect(target.block).toBe(`\n${block}\n`);

    expect(
      scrubScopedFirestoreRunPath('denied at __pyric_fs_probe/atb_m1_9z/users/u1/docs/a'),
    ).toBe('denied at __pyric_fs_probe/<runId>/users/u1/docs/a');
    expect(scrubScopedFirestoreRunPath('Provided document reference is from a different Firestore instance.')).toBe(
      'Provided document reference is from a different Firestore instance.',
    );
  });

  test('classifies deterministic vs non-recordable Firestore and Auth errors', async () => {
    expect(firestoreErrorCodeOf(codedError('permission-denied'))).toBe('permission-denied');
    expect(firestoreErrorCodeOf({ code: '' })).toBe('unknown');
    expect(firestoreErrorCodeOf(null)).toBe('unknown');

    expect(isNonRecordableFirestoreError(codedError('permission-denied'))).toBe(false);
    expect(isNonRecordableFirestoreError(codedError('invalid-argument'))).toBe(false);
    expect(isNonRecordableFirestoreError(codedError('cancelled'))).toBe(false);
    expect(isNonRecordableFirestoreError(codedError('unauthenticated'))).toBe(false);
    expect(isNonRecordableFirestoreError(codedError('unavailable'))).toBe(true);
    expect(isNonRecordableFirestoreError(codedError('deadline-exceeded'))).toBe(true);
    expect(isNonRecordableFirestoreError(codedError('internal'))).toBe(true);
    expect(isNonRecordableFirestoreError(codedError('resource-exhausted'))).toBe(true);
    expect(isNonRecordableFirestoreError(codedError('auth/too-many-requests'))).toBe(true);
    expect(isNonRecordableFirestoreError(new Error('wrapped auth/network-request-failed'))).toBe(true);
    expect(isNonRecordableFirestoreError(new FirestoreQueryTimeoutError(50, 'op'))).toBe(true);

    expect(await captureFirestoreOutcome(async () => 'ok')).toBe('allowed');
    expect(
      await captureFirestoreOutcome(async () => {
        throw codedError('permission-denied');
      }),
    ).toBe('error:permission-denied');
    expect(
      await captureFirestoreOutcome(() => {
        throw codedError('invalid-argument');
      }),
    ).toBe('error:invalid-argument');
    await expect(
      captureFirestoreOutcome(async () => {
        throw codedError('unavailable');
      }),
    ).rejects.toThrow('unavailable');
    await expect(
      withFirestoreProbeTimeout(new Promise(() => undefined), 20, 'hung read'),
    ).rejects.toBeInstanceOf(FirestoreQueryTimeoutError);
  });

  test('waitForFirestoreRulesReady resets streak on failure, settles, and fails closed on deadline', async () => {
    const outcomes = [false, true, true, false, true, true, true];
    const sleeps: number[] = [];
    let clock = 0;
    let calls = 0;

    await waitForFirestoreRulesReady({
      label: 'demo',
      requiredConsecutive: 3,
      timeoutMs: 10_000,
      pollMs: 100,
      settleMs: 500,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      check: async () => {
        const ok = outcomes[calls] ?? true;
        calls += 1;
        if (!ok) throw codedError('permission-denied');
      },
    });
    expect(calls).toBe(7);
    expect(sleeps[sleeps.length - 1]).toBe(500);

    let failClock = 0;
    await expect(
      waitForFirestoreRulesReady({
        label: 'stuck',
        requiredConsecutive: 2,
        timeoutMs: 250,
        pollMs: 100,
        settleMs: 0,
        now: () => failClock,
        sleep: async (ms) => {
          failClock += ms;
        },
        check: async () => {
          throw codedError('permission-denied');
        },
      }),
    ).rejects.toThrow(/Timed out waiting for stuck rules propagation.*permission-denied/);
  });

  test('waitForFirestoreAuthReady handles sync id-token callback, retries canary, and rethrows fatal errors', async () => {
    let unsubscribed = false;
    let canaryCalls = 0;
    let clock = 0;

    await waitForFirestoreAuthReady({
      expectedUid: 'bob-uid',
      label: 'switch to bob',
      timeoutMs: 5_000,
      pollMs: 50,
      settleMs: 10,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      subscribeIdToken: (listener) => {
        listener('alice-uid');
        listener('bob-uid');
        return () => {
          unsubscribed = true;
        };
      },
      readCanary: async () => {
        canaryCalls += 1;
        if (canaryCalls === 1) throw codedError('permission-denied');
        if (canaryCalls === 2) throw codedError('unavailable');
      },
    });
    expect(unsubscribed).toBe(true);
    expect(canaryCalls).toBe(3);

    await expect(
      waitForFirestoreAuthReady({
        expectedUid: null,
        label: 'sign-out',
        timeoutMs: 1_000,
        pollMs: 10,
        settleMs: 0,
        subscribeIdToken: (listener) => {
          listener(null);
          return () => undefined;
        },
        readCanary: async () => {
          throw new Error("Missing seeded auth canary document 'anon_only/auth_ready'");
        },
      }),
    ).rejects.toThrow(/Missing seeded auth canary document/);

    let timeoutClock = 0;
    await expect(
      waitForFirestoreAuthReady({
        expectedUid: 'bob-uid',
        label: 'slow switch',
        timeoutMs: 100,
        pollMs: 50,
        settleMs: 0,
        now: () => timeoutClock,
        sleep: async (ms) => {
          timeoutClock += ms;
        },
        subscribeIdToken: (listener) => {
          listener('bob-uid');
          return () => undefined;
        },
        readCanary: async () => {
          throw codedError('permission-denied');
        },
      }),
    ).rejects.toThrow(/Timed out waiting for Firestore slow switch canary.*permission-denied/);

    await expect(
      waitForFirestoreAuthReady({
        expectedUid: 'never-uid',
        label: 'missing token',
        timeoutMs: 25,
        settleMs: 0,
        subscribeIdToken: () => () => undefined,
        readCanary: async () => undefined,
      }),
    ).rejects.toBeInstanceOf(FirestoreQueryTimeoutError);
  });

  test('seedFirestoreRestDocument PATCHes, verifies doubleValue, redacts tokens before truncation, and times out', async () => {
    const seen: Array<{ url: string; method: string; auth: string | undefined; body: string }> = [];
    const fields = { nested: { mapValue: { fields: { price: { doubleValue: 2 } } } } };

    await seedFirestoreRestDocument({
      projectId: 'demo-proj',
      documentPath: '__pyric_fs_probe/sbf_1/float_cases/nested',
      accessToken: 'fake-bearer-token-value',
      fields,
      expectedDoubles: [{ path: ['nested', 'price'], value: 2 }],
      fetchImpl: async (url, init) => {
        seen.push({
          url,
          method: init.method,
          auth: init.headers.Authorization,
          body: init.body,
        });
        return new Response(JSON.stringify({ fields }), { status: 200 });
      },
    });
    expect(seen).toEqual([
      {
        url: 'https://firestore.googleapis.com/v1/projects/demo-proj/databases/(default)/documents/__pyric_fs_probe/sbf_1/float_cases/nested',
        method: 'PATCH',
        auth: 'Bearer fake-bearer-token-value',
        body: JSON.stringify({ fields }),
      },
    ]);

    await expect(
      seedFirestoreRestDocument({
        projectId: 'demo-proj',
        documentPath: '__pyric_fs_probe/sbf_1/float_cases/whole',
        accessToken: 'fake-token',
        fields: { value: { doubleValue: 2 } },
        expectedDoubles: [{ path: ['value'], value: 2 }],
        fetchImpl: async () =>
          new Response(JSON.stringify({ fields: { value: { integerValue: '2' } } }), { status: 200 }),
      }),
    ).rejects.toThrow(/did not store 'value' as doubleValue/);

    const secret = 'FAKE_TOKEN_SPANNING_BOUNDARY_0123456789';
    const paddedBody = `${'x'.repeat(290)}${secret}`;
    let caughtMessage = '';
    try {
      await seedFirestoreRestDocument({
        projectId: 'demo-proj',
        documentPath: '__pyric_fs_probe/sbf_1/float_cases/whole',
        accessToken: secret,
        fields: { value: { doubleValue: 2 } },
        fetchImpl: async () => new Response(paddedBody, { status: 403 }),
      });
    } catch (err) {
      caughtMessage = (err as Error).message;
    }
    expect(caughtMessage).toContain('HTTP 403');
    expect(caughtMessage).toContain('<redacted>');
    expect(caughtMessage).not.toContain('FAKE_TOKEN');

    await expect(
      seedFirestoreRestDocument({
        projectId: 'demo-proj',
        documentPath: '__pyric_fs_probe/sbf_1/float_cases/slow',
        accessToken: 'fake-token',
        fields: { value: { doubleValue: 2 } },
        timeoutMs: 20,
        fetchImpl: (_url, init) =>
          new Promise((_, reject) => {
            init.signal.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      }),
    ).rejects.toBeInstanceOf(FirestoreQueryTimeoutError);
  });
});
