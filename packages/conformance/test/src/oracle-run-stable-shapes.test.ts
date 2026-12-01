import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'bun:test';
import { referenceStringShape } from '../../src/capture/rtdb-climb/probe-runtime.ts';
import {
  createAuthUserSlotTracker,
  describeAuthFireSequence,
  describeAuthUid,
  describeFencedAuthFireSequence,
  describeFirestoreQueryFires,
  describeRtdbServerTimestampReadBack,
  describeUserUid,
  isDecimalDigitString,
  isFirebaseAuthUid,
  isFirestoreAutoId,
  isNanosecondsInRange,
  isOracleProbeEmail,
  isPositiveSafeInteger,
  isRtdbPushKey,
  scrubOracleRunToken,
  scrubOracleRunTokenList,
  waitForCondition,
} from '../../src/oracle-run-stable-shapes.ts';

describe('oracle-run-stable-shapes (Auth)', () => {
  test('describes 28-char Firebase Auth UIDs deterministically across distinct runs', () => {
    const runAUid = 'muqpqfndMZYInBNdfS6T5GNpStz1';
    const runBUid = 'doTpMeHIwmXngXmB73jf1Ccql083';

    expect(isFirebaseAuthUid(runAUid)).toBe(true);
    expect(isFirebaseAuthUid(runBUid)).toBe(true);
    expect(isFirebaseAuthUid(null)).toBe(false);
    expect(isFirebaseAuthUid('short')).toBe(false);

    expect(describeAuthUid(runAUid)).toEqual({
      present: true,
      uidLength: 28,
      uidMatchesPattern: true,
    });
    expect(describeAuthUid(runBUid)).toEqual(describeAuthUid(runAUid));
    expect(describeUserUid({ uid: runBUid })).toEqual(describeAuthUid(runAUid));
    expect(describeUserUid(null)).toEqual({
      present: false,
      uidLength: null,
      uidMatchesPattern: false,
    });
  });

  test('validates throwaway oracle probe email pattern without recording timestamp nonces', () => {
    expect(isOracleProbeEmail('oracle-create-1793357167206-7hlsdi@oracle.test')).toBe(true);
    expect(isOracleProbeEmail('oracle-never-registered-1794968068213-ef1tqq@oracle.test')).toBe(true);
    expect(isOracleProbeEmail('not-an-email')).toBe(false);
    expect(isOracleProbeEmail(null)).toBe(false);
  });

  test('preserves same-user vs distinct-user transitions and strips wall-clock fire latencies', () => {
    const run1 = [
      { uid: null, ts: 1 },
      { uid: 'OYGvvsqzHZRgrRyiwVYPgD7T2dz1', ts: 678 },
      { uid: null, ts: 1082 },
      { uid: 'OYGvvsqzHZRgrRyiwVYPgD7T2dz1', ts: 1410 },
      { uid: 'Wd76FkTp21RnmJP57L1Fum8ADH32', ts: 1853 },
    ];
    const run2 = [
      { uid: null, ts: 0 },
      { uid: '4KsvrZZj0vZNJGYMQBmYQtA0RKr2', ts: 657 },
      { uid: null, ts: 1058 },
      { uid: '4KsvrZZj0vZNJGYMQBmYQtA0RKr2', ts: 1399 },
      { uid: 'BjbMcv8f0ANCz8QlauOl6gwg8cj1', ts: 1807 },
    ];

    const shape1 = describeAuthFireSequence(run1);
    const shape2 = describeAuthFireSequence(run2);
    expect(shape2).toEqual(shape1);
    expect(shape1.map((entry) => entry.userSlot)).toEqual([null, 1, null, 1, 2]);
  });

  test('normalizes signed-out initial fires across 0ms/1ms jitter and keeps auth-row-40 free of raw ts arrays', () => {
    const zeroMs: Array<{ uid: string | null; ts: number }> = [{ uid: null, ts: 0 }];
    const oneMs: Array<{ uid: string | null; ts: number }> = [{ uid: null, ts: 1 }];
    expect(describeAuthFireSequence(zeroMs)).toEqual(
      describeAuthFireSequence(oneMs),
    );
    expect(describeAuthFireSequence(oneMs)).toEqual([
      { userSlot: null, uidLength: null, uidMatchesPattern: false },
    ]);

    const runTsPath = join(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      'src',
      'run.ts',
    );
    const source = readFileSync(runTsPath, 'utf8');
    const marker = "name: 'auth-row-40-onidtokenchanged-matches-onauthstatechanged-initial-fire'";
    const startIdx = source.indexOf(marker);
    expect(startIdx).toBeGreaterThan(-1);
    const nextProbeIdx = source.indexOf("name: 'auth-row-10-onauthstatechanged-one-per-transition'", startIdx);
    expect(nextProbeIdx).toBeGreaterThan(startIdx);
    const block = source.slice(startIdx, nextProbeIdx);
    expect(block).toContain('authFires: describeAuthFireSequence(authFires)');
    expect(block).toContain('idTokenFires: describeAuthFireSequence(idTokenFires)');
  });

  test('tracks shared user slots across multi-subscriber and fenced Auth fire sequences', () => {
    const slots = createAuthUserSlotTracker();
    const uid = 'PnU2ChRKatSX6lfMkUuUq3qTvTw1';
    const seqA = slots.describeSequence([
      { uid: null },
      { uid },
      { uid: null },
    ]);
    const seqB = slots.describeSequence([
      { uid: null },
      { uid },
      { uid: null },
    ]);
    expect(seqA).toEqual(seqB);
    expect(seqA[1]).toEqual({
      userSlot: 1,
      uidLength: 28,
      uidMatchesPattern: true,
    });

    expect(
      describeFencedAuthFireSequence([{ uid: 'L8SZfsLuotU1cUeSXElPSzNIqjl2', fence: 'microtask' }]),
    ).toEqual([
      {
        userSlot: 1,
        uidLength: 28,
        uidMatchesPattern: true,
        fence: 'microtask',
      },
    ]);
  });

  test('normalizes Firestore and Storage run tokens, auto-IDs, timestamps, and generations deterministically', () => {
    const runA = '1793367358513-tulcp8';
    const runB = '1794967912343-z59mlf';
    expect(
      scrubOracleRunToken(
        `Firebase Storage: Object 'pyric_oracle/${runA}/delete-missing/never-existed.bin' does not exist.`,
        runA,
      ),
    ).toBe(
      scrubOracleRunToken(
        `Firebase Storage: Object 'pyric_oracle/${runB}/delete-missing/never-existed.bin' does not exist.`,
        runB,
      ),
    );
    expect(scrubOracleRunTokenList([`pyric_oracle/${runA}/listall/a.bin`], runA)).toEqual([
      'pyric_oracle/<runId>/listall/a.bin',
    ]);

    expect(isFirestoreAutoId('6spENGYxU5BA1u6yyrTQ')).toBe(true);
    expect(isFirestoreAutoId('short')).toBe(false);

    // Ordering stays identical regardless of whether random autoId sorts before or after 'known-id'.
    const earlyAutoId = 'A5D561LqHmjWGPmO8Af6';
    const lateAutoId = 'z5D561LqHmjWGPmO8Af6';
    const earlyFires = describeFirestoreQueryFires(
      [{ size: 2, ids: [earlyAutoId, 'known-id'] }],
      earlyAutoId,
    );
    const lateFires = describeFirestoreQueryFires(
      [{ size: 2, ids: ['known-id', lateAutoId] }],
      lateAutoId,
    );
    expect(earlyFires).toEqual(lateFires);
    expect(earlyFires).toEqual([{ size: 2, ids: ['<autoId>', 'known-id'] }]);

    expect(isPositiveSafeInteger(1794968091)).toBe(true);
    expect(isPositiveSafeInteger(0)).toBe(false);
    expect(isNanosecondsInRange(353000000)).toBe(true);
    expect(isNanosecondsInRange(1_000_000_000)).toBe(false);
    expect(isDecimalDigitString('1794968123452973')).toBe(true);
    expect(isDecimalDigitString('12a')).toBe(false);
  });

  test('normalizes RTDB push keys, serverTimestamp readbacks, and instance-independent reference URLs', () => {
    expect(isRtdbPushKey('-P6gR0yP6rm64lELQx-5')).toBe(true);
    expect(isRtdbPushKey('P6gR0yP6rm64lELQx-5')).toBe(false);

    expect(
      describeRtdbServerTimestampReadBack({ label: 'hello', createdAt: 1794968131936 }),
    ).toEqual({
      label: 'hello',
      createdAtIsPositiveInteger: true,
    });

    const defaultInstanceShape = referenceStringShape(
      'https://demo-project-default-rtdb.firebaseio.com/parent/child',
      'parent/child',
      'demo-project',
    );
    const dedicatedInstanceShape = referenceStringShape(
      'https://demo-project-oracle.firebaseio.com/parent/child',
      'parent/child',
      'demo-project',
    );
    expect(defaultInstanceShape).toEqual({
      protocol: 'https:',
      hostIsProjectScoped: true,
      endsWithFirebaseio: true,
      pathMatches: true,
    });
    expect(dedicatedInstanceShape).toEqual(defaultInstanceShape);
  });

  test('waitForCondition resolves once predicate turns true and stops at timeout bound', async () => {
    let count = 0;
    setTimeout(() => {
      count = 2;
    }, 15);
    await waitForCondition(() => count >= 2, 500, 5);
    expect(count).toBe(2);

    const start = Date.now();
    await waitForCondition(() => false, 25, 5);
    expect(Date.now() - start).toBeGreaterThanOrEqual(20);
  });
});
