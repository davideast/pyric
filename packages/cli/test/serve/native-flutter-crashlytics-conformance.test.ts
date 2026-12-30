/**
 * Live-host Crashlytics conformance harness for the Flutter client SDK
 * (`packages/flutter-client/lib/pyric_crashlytics.dart`).
 *
 * Boots an in-memory loopback Pyric bridge host (`createHostedRuntime` +
 * `host-crashlytics.ts`), verifies all 10 `crashlytics.*` WebSocket operations
 * plus breadcrumb/custom-key wire contracts directly, and executes
 * `flutter test` against the Flutter Crashlytics live-host suites with inbound
 * wire-traffic and App Check token verification.
 */
import { describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { assertCrashlyticsArguments } from '../../src/serve/worker/inbound-validation/crashlytics.js';
import {
  ALL_CRASHLYTICS_METHODS,
  detectFlutterBinary,
  openAttachedCrashlyticsSocket,
  runFlutterCrashlyticsMachineTest,
  shouldSkipLiveFlutterRun,
  startLoopbackCrashlyticsHost,
  summarizeFlutterMachineOutput,
  type AttachedCrashlyticsSocket,
} from './native-flutter-crashlytics-live-host-fixture.js';

const DETECTED_FLUTTER_BINARY = detectFlutterBinary();
const SKIPS_FLUTTER_SUBPROCESS = shouldSkipLiveFlutterRun(
  DETECTED_FLUTTER_BINARY,
  process.env,
);

const LIVE_MARKERS = [
  'PYRIC_FLUTTER_CRASHLYTICS_LIVE_VERIFIED=1',
  'PYRIC_FLUTTER_CRASHLYTICS_LOG_USER_VERIFIED=1',
  'PYRIC_FLUTTER_CRASHLYTICS_FIFO_ORDER_VERIFIED=1',
  'PYRIC_FLUTTER_CRASHLYTICS_KEYS_VERIFIED=1',
  'PYRIC_FLUTTER_CRASHLYTICS_RING_CAP_VERIFIED=1',
  'PYRIC_FLUTTER_CRASHLYTICS_VALIDATE_VERIFIED=1',
] as const;

interface CrashlyticsStateView {
  userId?: string | null;
  didCrashOnPreviousExecution?: boolean;
  customKeys?: Record<string, unknown>;
  logs?: Array<{ message: string; timestampMs: number }>;
  reports?: Array<{
    userId?: string | null;
    sdkPlatform?: string;
    flushed?: boolean;
    customKeys?: Record<string, unknown>;
    attributes?: Record<string, unknown>;
    breadcrumbs?: Array<{ message: string; timestampMs: number }>;
  }>;
  unsentReports?: unknown[];
}

function opsForMethod(
  opsByAppId: Map<string, Array<Record<string, unknown>>>,
  appId: string,
  method: string,
): Array<Record<string, unknown>> {
  const list = opsByAppId.get(appId) ?? [];
  return list.filter((op) => op.method === method);
}

describe('Flutter Crashlytics live-host conformance', () => {
  test('loopback WebSocket bridge routes all 10 crashlytics.* operations with sdkPlatform flutter', async () => {
    const host = await startLoopbackCrashlyticsHost();
    let client: AttachedCrashlyticsSocket | undefined;
    try {
      client = await openAttachedCrashlyticsSocket(host.wsUrl);

      expect(
        (await client.sendOp({ method: 'crashlytics.setUserId', userId: 'u-flutter-smoke' })).ok,
      ).toBe(true);
      expect(
        (
          await client.sendOp({
            method: 'crashlytics.setCustomKeys',
            keys: { screen: 'home', attempt: 1, online: true },
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await client.sendOp({
            method: 'crashlytics.log',
            message: 'flutter-wire-crumb',
            timestampMs: 1_500,
          })
        ).ok,
      ).toBe(true);

      const recRes = await client.sendOp({
        method: 'crashlytics.recordError',
        name: 'StateError',
        message: 'Bad state: empty cart',
        stack: '#0 main (file:///app/main.dart:10:5)',
        sdkPlatform: 'flutter',
        fatal: false,
      });
      expect(recRes.ok).toBe(true);

      expect(
        (await client.sendOp({ method: 'crashlytics.setCollectionEnabled', enabled: false })).ok,
      ).toBe(true);
      expect(
        (
          await client.sendOp({
            method: 'crashlytics.recordError',
            name: 'StateError',
            message: 'discarded-unsent',
            sdkPlatform: 'flutter',
            deferred: true,
          })
        ).ok,
      ).toBe(true);
      expect((await client.sendOp({ method: 'crashlytics.deleteUnsentReports' })).ok).toBe(true);

      expect(
        (
          await client.sendOp({
            method: 'crashlytics.recordError',
            name: 'CrashlyticsSimulatedCrashError',
            message: 'promoted-fatal',
            sdkPlatform: 'flutter',
            fatal: true,
            deferred: true,
          })
        ).ok,
      ).toBe(true);

      const unsentRes = await client.sendOp({ method: 'crashlytics.checkForUnsentReports' });
      expect(unsentRes.ok).toBe(true);
      const unsentVal = unsentRes.value as { hasUnsentReports?: boolean } | undefined;
      expect(unsentVal?.hasUnsentReports).toBe(true);

      expect((await client.sendOp({ method: 'crashlytics.sendUnsentReports' })).ok).toBe(true);
      expect((await client.sendOp({ method: 'crashlytics.flush' })).ok).toBe(true);

      const stateRes = await client.sendOp({ method: 'crashlytics.getState' });
      expect(stateRes.ok).toBe(true);
      const stateVal = stateRes.value as CrashlyticsStateView;
      expect(stateVal.userId).toBe('u-flutter-smoke');
      expect(stateVal.didCrashOnPreviousExecution).toBe(true);
      expect(stateVal.reports?.length).toBe(2);
      expect(stateVal.reports?.[0]?.sdkPlatform).toBe('flutter');
      expect(stateVal.reports?.[0]?.flushed).toBe(true);
      expect(stateVal.unsentReports?.length).toBe(0);
    } finally {
      await client?.close();
      await host.close();
    }
  });

  test('preserves 64-entry and empty breadcrumbs, non-finite strings, and own prototype keys while rejecting invalid payloads', async () => {
    for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() =>
        assertCrashlyticsArguments('crashlytics.setCustomKeys', { keys: { bad: nonFinite } }),
      ).toThrow(/Invalid sandbox operation field: keys/);
    }

    const host = await startLoopbackCrashlyticsHost();
    let client: AttachedCrashlyticsSocket | undefined;
    try {
      client = await openAttachedCrashlyticsSocket(host.wsUrl);
      const appId = 'items-app';

      expect(
        (await client.sendOp({ method: 'crashlytics.setUserId', appId, userId: 'users/u-1' })).ok,
      ).toBe(true);
      expect(
        (await client.sendOp({ method: 'crashlytics.setUserId', appId: 'docs-app', userId: 'users/u-2' })).ok,
      ).toBe(true);

      const initialKeys = JSON.parse(
        JSON.stringify({
          scope: 'items/item-1',
          count: 3,
          ratio: 0.25,
          active: true,
          nanVal: 'NaN',
          posInf: 'Infinity',
          negInf: '-Infinity',
          largePos: 1e20,
          largeNeg: -1e20,
          constructor: 'ctor-val',
          toString: 'str-val',
          ['__proto__']: 'proto-val',
        }),
      ) as Record<string, unknown>;
      expect(
        (await client.sendOp({ method: 'crashlytics.setCustomKeys', appId, keys: initialKeys })).ok,
      ).toBe(true);

      for (let i = 0; i < 70; i += 1) {
        const logRes = await client.sendOp({
          method: 'crashlytics.log',
          appId,
          message: `crumb-${i}`,
          timestampMs: 1_000 + i,
        });
        expect(logRes.ok).toBe(true);
      }

      const rollingWindow = Array.from({ length: 64 }, (_, idx) => ({
        message: `crumb-${idx + 6}`,
        timestampMs: 1_006 + idx,
      }));
      expect(
        (
          await client.sendOp({
            method: 'crashlytics.recordError',
            appId,
            name: 'StateError',
            message: 'rolling-64',
            sdkPlatform: 'flutter',
            attributes: { ['__proto__']: 'proto-attr', nanVal: 'NaN' },
            breadcrumbs: rollingWindow,
          })
        ).ok,
      ).toBe(true);

      for (const badKeys of [
        { bad: [1] },
        { bad: { nested: true } },
        { shouldNotLeak: 'ok', bad: ['x'] },
        [],
        null,
        'not-a-record',
      ]) {
        const res = await client.sendOp({
          method: 'crashlytics.setCustomKeys',
          appId,
          keys: badKeys,
        });
        expect(res.ok).toBe(false);
        expect(res.error?.code).toBe('invalid-argument');
      }

      const badCrumbs = await client.sendOp({
        method: 'crashlytics.recordError',
        appId,
        message: 'bad-crumbs',
        sdkPlatform: 'flutter',
        breadcrumbs: [{ message: 'x', timestampMs: 'bad' }],
      });
      expect(badCrumbs.ok).toBe(false);
      expect(badCrumbs.error?.code).toBe('invalid-argument');

      expect(
        (
          await client.sendOp({
            method: 'crashlytics.setCustomKeys',
            appId,
            keys: { ['__proto__']: null, constructor: null, toString: null, missing: null },
          })
        ).ok,
      ).toBe(true);
      expect(
        (await client.sendOp({ method: 'crashlytics.setUserId', appId, userId: '' })).ok,
      ).toBe(true);
      expect(
        (
          await client.sendOp({
            method: 'crashlytics.recordError',
            appId,
            name: 'StateError',
            message: 'fresh-empty',
            sdkPlatform: 'flutter',
            breadcrumbs: [],
          })
        ).ok,
      ).toBe(true);

      const stateRes = await client.sendOp({ method: 'crashlytics.getState', appId });
      expect(stateRes.ok).toBe(true);
      const state = stateRes.value as CrashlyticsStateView;
      expect(state.userId).toBe('');
      expect(state.logs?.length).toBe(70);
      expect(state.reports?.length).toBe(2);

      const firstReport = state.reports?.[0];
      expect(firstReport?.userId).toBe('users/u-1');
      expect(firstReport?.breadcrumbs).toEqual(rollingWindow);
      expect(Object.getPrototypeOf(firstReport?.customKeys)).toBe(Object.prototype);
      expect(Object.hasOwn(firstReport?.customKeys ?? {}, '__proto__')).toBe(true);
      expect(firstReport?.customKeys?.['__proto__']).toBe('proto-val');
      expect(Object.getOwnPropertyDescriptor(firstReport?.customKeys ?? {}, 'constructor')?.value).toBe('ctor-val');
      expect(Object.getOwnPropertyDescriptor(firstReport?.customKeys ?? {}, 'toString')?.value).toBe('str-val');
      expect(Object.hasOwn(firstReport?.attributes ?? {}, '__proto__')).toBe(true);
      expect(firstReport?.attributes?.['__proto__']).toBe('proto-attr');

      const secondReport = state.reports?.[1];
      expect(secondReport?.userId).toBe('');
      expect(secondReport?.breadcrumbs).toEqual([]);
      expect(Object.getPrototypeOf(state.customKeys)).toBe(Object.prototype);
      for (const absent of ['__proto__', 'constructor', 'toString', 'missing', 'shouldNotLeak', 'bad']) {
        expect(Object.hasOwn(state.customKeys ?? {}, absent)).toBe(false);
      }
      expect(state.customKeys).toEqual({
        scope: 'items/item-1',
        count: 3,
        ratio: 0.25,
        active: true,
        nanVal: 'NaN',
        posInf: 'Infinity',
        negInf: '-Infinity',
        largePos: 1e20,
        largeNeg: -1e20,
      });

      const otherState = (
        await client.sendOp({ method: 'crashlytics.getState', appId: 'docs-app' })
      ).value as CrashlyticsStateView;
      expect(otherState.userId).toBe('users/u-2');
      expect(otherState.customKeys).toEqual({});
      expect(otherState.logs).toEqual([]);

      const closePromise = once(client.ws, 'close') as Promise<[number, Buffer]>;
      client.ws.send(
        '{"type":"worker-op","id":"bad-nan","op":{"method":"crashlytics.setCustomKeys","keys":{"x":NaN}}}',
      );
      const [closeCode] = await closePromise;
      expect(closeCode).toBe(1002);
    } finally {
      await client?.close();
      await host.close();
    }
  });

  test.skipIf(SKIPS_FLUTTER_SUBPROCESS)(
    'Flutter pyric_crashlytics live-host suites pass against HostedRuntime CrashlyticsBroker',
    async () => {
      const flutterBinary = detectFlutterBinary();
      if (flutterBinary === null) {
        throw new Error(
          'PYRIC_REQUIRE_FLUTTER_LIVE=1 is set, but `flutter` was not found.',
        );
      }

      const host = await startLoopbackCrashlyticsHost();
      try {
        const { exitCode, stdout, stderr } = await runFlutterCrashlyticsMachineTest(
          flutterBinary,
          host.wsUrl,
          [
            'test/crashlytics/crashlytics_live_host_test.dart',
            'test/crashlytics/crashlytics_breadcrumbs_and_context_live_host_test.dart',
          ],
        );
        const combinedOutput = `${stdout}\n${stderr}`;
        expect(exitCode, combinedOutput).toBe(0);
        for (const marker of LIVE_MARKERS) {
          expect(combinedOutput).toContain(marker);
        }

        const summary = summarizeFlutterMachineOutput(stdout);
        expect(summary.failed, combinedOutput).toBe(0);
        expect(summary.skipped, combinedOutput).toBe(0);
        expect(summary.passed, combinedOutput).toBe(6);

        const { traffic } = host;
        expect(traffic.protocolErrorCloses).toEqual([]);
        expect(traffic.failedCrashlyticsOps).toEqual([]);

        for (const expectedMethod of ALL_CRASHLYTICS_METHODS) {
          expect(traffic.observedOps).toContain(expectedMethod);
          expect(traffic.attachedAppCheckMethods.has(expectedMethod)).toBe(true);
        }

        const defaultOps = traffic.opsByAppId.get('default') ?? [];
        expect(defaultOps.length).toBeGreaterThan(0);
        expect(defaultOps.every((op) => !Object.hasOwn(op, 'appId'))).toBe(true);

        const logAUsers = opsForMethod(traffic.opsByAppId, 'fl-bc-log-a', 'crashlytics.setUserId')
          .map((op) => op.userId);
        expect(logAUsers).toEqual([
          'users/u-1',
          'users/u-2',
          '',
          'u'.repeat(1023),
          'v'.repeat(1024),
        ]);
        expect(
          opsForMethod(traffic.opsByAppId, 'fl-bc-log-b', 'crashlytics.setUserId')
            .map((op) => op.userId),
        ).toEqual(['users/u-other']);

        expect(traffic.methodsByAppId.get('fl-bc-order-a')).toEqual([
          'crashlytics.log',
          'crashlytics.setCustomKeys',
          'crashlytics.setUserId',
          'crashlytics.log',
          'crashlytics.log',
          'crashlytics.setCustomKeys',
          'crashlytics.setCustomKeys',
          'crashlytics.recordError',
          'crashlytics.flush',
          'crashlytics.getState',
        ]);
        const burstMethods = traffic.methodsByAppId.get('fl-bc-order-b') ?? [];
        expect(burstMethods).toEqual([
          ...Array.from({ length: 70 }, () => 'crashlytics.log'),
          'crashlytics.recordError',
          'crashlytics.getState',
        ]);
        const burstRecord = opsForMethod(traffic.opsByAppId, 'fl-bc-order-b', 'crashlytics.recordError');
        expect(burstRecord).toHaveLength(1);
        const burstCrumbs = burstRecord[0]?.breadcrumbs as Array<{ message: string }>;
        expect(burstCrumbs.map((c) => c.message)).toEqual(
          Array.from({ length: 64 }, (_, i) => `burst-${i + 6}`),
        );

        const keyOps = opsForMethod(traffic.opsByAppId, 'fl-bc-keys', 'crashlytics.setCustomKeys');
        expect(keyOps).toHaveLength(23);
        for (const op of keyOps) {
          expect(Object.keys(op.keys as Record<string, unknown>).length).toBeGreaterThan(0);
        }

        const capKeyOps = opsForMethod(traffic.opsByAppId, 'fl-bc-keys-cap', 'crashlytics.setCustomKeys');
        expect(capKeyOps).toHaveLength(3);
        expect(Object.keys(capKeyOps[0]?.keys as Record<string, unknown>)).toHaveLength(64);
        expect(capKeyOps[1]?.keys).toEqual({ 'k-0': 'updated' });
        expect(capKeyOps[2]?.keys).toEqual({ 'k-1': null, 'k-64': 'inserted' });

        const ringRecords = opsForMethod(traffic.opsByAppId, 'fl-bc-ring', 'crashlytics.recordError');
        expect(
          ringRecords.map((op) => {
            expect(Array.isArray(op.breadcrumbs)).toBe(true);
            return (op.breadcrumbs as unknown[]).length;
          }),
        ).toEqual([64, 64, 64, 0, 1]);

        const validateKeyOps = opsForMethod(
          traffic.opsByAppId,
          'fl-bc-validate',
          'crashlytics.setCustomKeys',
        );
        expect(validateKeyOps).toHaveLength(8);
        const seenNonFinite = new Set<string>();
        for (const op of validateKeyOps) {
          const keys = op.keys as Record<string, unknown>;
          for (const [key, value] of Object.entries(keys)) {
            expect(key.trim().length).toBeGreaterThan(0);
            expect(key).not.toBe('shouldNotLeak');
            expect(key).not.toBe('badScalar');
            expect(value).not.toBeNull();
            if (value === 'NaN' || value === 'Infinity' || value === '-Infinity') {
              seenNonFinite.add(value);
            }
          }
        }
        expect([...seenNonFinite].sort()).toEqual(['-Infinity', 'Infinity', 'NaN']);
      } finally {
        await host.close();
      }
    },
    180_000,
  );
});
