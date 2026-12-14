import { describe, expect, it } from 'bun:test';
import {
  isStorageUnauthorizedError,
  retryOnStorageUnauthorized,
  STORAGE_RULES_PROPAGATION_DEFAULTS,
  waitForStorageRulesPropagation,
} from '../../src/storage-rules-propagation.ts';

function storageError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.name = 'FirebaseError';
  err.code = code;
  return err;
}

function createFakeClock() {
  let nowMs = 0;
  const sleeps: number[] = [];
  return {
    now: () => nowMs,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      nowMs += ms;
    },
    sleeps,
    elapsed: () => nowMs,
  };
}

describe('storage-rules-propagation helpers (#1804)', () => {
  it('waits across the full default 60s settle window with repeated passing canaries', async () => {
    const clock = createFakeClock();
    const summary = await waitForStorageRulesPropagation(async () => {}, {
      label: 'storage-test-probe',
      now: clock.now,
      sleep: clock.sleep,
    });

    expect(STORAGE_RULES_PROPAGATION_DEFAULTS.minSettleMs).toBe(60_000);
    expect(STORAGE_RULES_PROPAGATION_DEFAULTS.requiredConsecutivePasses).toBe(5);
    expect(summary).toEqual({
      attempts: 11,
      consecutivePasses: 11,
      unauthorizedFailures: 0,
      elapsedMs: 60_000,
    });
    expect(clock.sleeps[0]).toBe(10_000);
    expect(clock.sleeps.slice(1)).toEqual(Array.from({ length: 10 }, () => 5_000));
  });

  it('resets consecutive passes when a late stale-server storage/unauthorized occurs mid-window', async () => {
    const clock = createFakeClock();
    let call = 0;
    const summary = await waitForStorageRulesPropagation(
      async () => {
        call += 1;
        // Fail early at 10s, pass through 45s, then hit a stale backend at 50s (attempt 9).
        if (call === 1 || call === 9) {
          throw storageError('storage/unauthorized', 'stale rules server');
        }
      },
      {
        label: 'storage-late-stale',
        now: clock.now,
        sleep: clock.sleep,
      },
    );

    // Must require 5 consecutive passes AFTER the 50s failure (55s, 60s, 65s, 70s, 75s).
    expect(summary).toEqual({
      attempts: 14,
      consecutivePasses: 5,
      unauthorizedFailures: 2,
      elapsedMs: 75_000,
    });
  });

  it('fails fast on non-authorization canary errors without waiting out the settle window', async () => {
    const clock = createFakeClock();
    let attempts = 0;
    await expect(
      waitForStorageRulesPropagation(
        async () => {
          attempts += 1;
          throw storageError('storage/retry-limit-exceeded', 'transport outage');
        },
        {
          label: 'storage-transport-error',
          now: clock.now,
          sleep: clock.sleep,
        },
      ),
    ).rejects.toThrow('transport outage');

    expect(attempts).toBe(1);
    expect(clock.elapsed()).toBe(10_000);
  });

  it('throws a diagnostic timeout error preserving cause when storage/unauthorized persists past maxWaitMs', async () => {
    const clock = createFakeClock();
    const unauthorized = storageError('storage/unauthorized', 'still 403');
    let caught: unknown = null;
    try {
      await waitForStorageRulesPropagation(
        async () => {
          throw unauthorized;
        },
        {
          label: 'storage-timeout',
          now: clock.now,
          sleep: clock.sleep,
        },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    const err = caught as Error & { cause?: unknown };
    expect(err.message).toContain('Timed out waiting for storage-timeout Storage rules propagation');
    expect(err.message).toContain('120000ms');
    expect(err.message).toContain('0/5 consecutive passes');
    expect(err.cause).toBe(unauthorized);
  });

  it('retries seed operations on storage/unauthorized up to maxAttempts and rethrows other errors immediately', async () => {
    const clock = createFakeClock();
    let calls = 0;
    const value = await retryOnStorageUnauthorized(
      async () => {
        calls += 1;
        if (calls < 3) {
          throw storageError('storage/unauthorized', `transient 403 #${calls}`);
        }
        return 'ok';
      },
      { sleep: clock.sleep },
    );
    expect(value).toBe('ok');
    expect(calls).toBe(3);
    expect(clock.sleeps).toEqual([3_000, 3_000]);

    const boundedClock = createFakeClock();
    let boundedCalls = 0;
    await expect(
      retryOnStorageUnauthorized(
        async () => {
          boundedCalls += 1;
          throw storageError('storage/unauthorized', 'persistent 403');
        },
        { maxAttempts: 4, retryDelayMs: 1_500, sleep: boundedClock.sleep },
      ),
    ).rejects.toThrow('persistent 403');
    expect(boundedCalls).toBe(4);
    expect(boundedClock.sleeps).toEqual([1_500, 1_500, 1_500]);

    const fastFailClock = createFakeClock();
    let nonAuthCalls = 0;
    await expect(
      retryOnStorageUnauthorized(
        async () => {
          nonAuthCalls += 1;
          throw storageError('storage/object-not-found', 'missing object');
        },
        { sleep: fastFailClock.sleep },
      ),
    ).rejects.toThrow('missing object');
    expect(nonAuthCalls).toBe(1);
    expect(fastFailClock.sleeps).toEqual([]);
    expect(isStorageUnauthorizedError(storageError('storage/unauthorized', 'denied'))).toBe(true);
    expect(isStorageUnauthorizedError(new Error('plain'))).toBe(false);
  });
});
