import { describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { resolve } from 'node:path';
import type { WebSocket } from 'ws';
import { initializeSandbox } from 'pyric/sandbox';
import { deleteApp, initializeApp } from 'pyric-admin/app';
import { getAppCheck } from 'pyric-admin/app-check';
import {
  ANDROID_APP_ID,
  assertCleanJUnitXml,
  assertValidRs256AppCheckJwt,
  detectedJavaMajor,
  hasCompatibleJdk,
  KT_CLIENT_DIR,
  openAttachedClient,
  PROJECT_ID,
  REPO_ROOT,
  shouldSkipGradleRun,
  startLiveCrashlyticsBridgeHost,
} from './native-kotlin-crashlytics-live-host-fixture.js';

describe('native Kotlin Crashlytics live-host conformance', () => {
  test('routes Crashlytics logs, reports, custom keys, and unsent queue over HostedRuntime WebSocket bridge', async () => {
    const host = await startLiveCrashlyticsBridgeHost();
    let ws: WebSocket | undefined;
    try {
      const client = await openAttachedClient(host.bridgeUrl, 'crash-smoke');
      ws = client.ws;
      const { sendOp } = client;

      const cleanState = await sendOp({ method: 'crashlytics.getState' });
      expect(cleanState.ok).toBe(true);
      if (cleanState.ok) {
        expect(cleanState.value).toMatchObject({
          collectionEnabled: true,
          userId: null,
          customKeys: {},
          appVersion: null,
          region: null,
          didCrashOnPreviousExecution: false,
          logs: [],
          reports: [],
          unsentReports: [],
        });
      }
      const emptyFlush = await sendOp({ method: 'crashlytics.flush' });
      expect(emptyFlush.ok).toBe(true);
      if (emptyFlush.ok) {
        expect(emptyFlush.value).toEqual({ flushedCount: 0 });
      }
      const emptySend = await sendOp({ method: 'crashlytics.sendUnsentReports' });
      expect(emptySend.ok).toBe(true);
      if (emptySend.ok) {
        expect(emptySend.value).toEqual({ sentCount: 0 });
      }
      const emptyDelete = await sendOp({ method: 'crashlytics.deleteUnsentReports' });
      expect(emptyDelete.ok).toBe(true);
      if (emptyDelete.ok) {
        expect(emptyDelete.value).toEqual({ deletedCount: 0 });
      }

      expect((await sendOp({ method: 'crashlytics.setUserId', userId: 'u-smoke' })).ok).toBe(true);
      expect(
        (await sendOp({ method: 'crashlytics.setCustomKeys', keys: { env: 'ci', step: 1 } })).ok,
      ).toBe(true);
      expect(
        (await sendOp({ method: 'crashlytics.log', message: 'opening view', timestampMs: 1_000 }))
          .ok,
      ).toBe(true);

      const recRes = await sendOp({
        method: 'crashlytics.recordError',
        name: 'java.lang.RuntimeException',
        message: 'boom',
        sdkPlatform: 'android',
        fatal: false,
      });
      expect(recRes.ok).toBe(true);

      const preFlushState = await sendOp({ method: 'crashlytics.getState' });
      expect(preFlushState.ok).toBe(true);
      if (preFlushState.ok) {
        const val = preFlushState.value as {
          didCrashOnPreviousExecution: boolean;
          reports: Array<{ flushed: boolean }>;
        };
        expect(val.didCrashOnPreviousExecution).toBe(false);
        expect(val.reports.length).toBe(1);
        expect(val.reports[0]?.flushed).toBe(false);
      }

      expect(
        (await sendOp({ method: 'crashlytics.setCollectionEnabled', enabled: false })).ok,
      ).toBe(true);
      expect(
        (
          await sendOp({
            method: 'crashlytics.recordError',
            name: 'java.lang.RuntimeException',
            message: 'deferred-boom',
            sdkPlatform: 'android',
            deferred: true,
          })
        ).ok,
      ).toBe(true);

      // Flush marks reports[0] flushed without promoting unsentReports.
      const firstFlush = await sendOp({ method: 'crashlytics.flush' });
      expect(firstFlush.ok).toBe(true);
      if (firstFlush.ok) {
        expect(firstFlush.value).toEqual({ flushedCount: 1 });
      }
      const idempotentFlush = await sendOp({ method: 'crashlytics.flush' });
      expect(idempotentFlush.ok).toBe(true);
      if (idempotentFlush.ok) {
        expect(idempotentFlush.value).toEqual({ flushedCount: 0 });
      }

      const unsentCheck = await sendOp({ method: 'crashlytics.checkForUnsentReports' });
      expect(unsentCheck.ok).toBe(true);
      if (unsentCheck.ok) {
        expect(unsentCheck.value).toEqual({ hasUnsentReports: true, count: 1 });
      }

      const sendRes = await sendOp({ method: 'crashlytics.sendUnsentReports' });
      expect(sendRes.ok).toBe(true);
      if (sendRes.ok) {
        expect(sendRes.value).toEqual({ sentCount: 1 });
      }

      expect(
        (
          await sendOp({
            method: 'crashlytics.recordError',
            name: 'java.lang.IllegalStateException',
            message: 'fatal-deferred',
            sdkPlatform: 'android',
            fatal: true,
            deferred: true,
          })
        ).ok,
      ).toBe(true);
      const deleteRes = await sendOp({ method: 'crashlytics.deleteUnsentReports' });
      expect(deleteRes.ok).toBe(true);
      if (deleteRes.ok) {
        expect(deleteRes.value).toEqual({ deletedCount: 1 });
      }
      expect((await sendOp({ method: 'crashlytics.flush' })).ok).toBe(true);

      const stateRes = await sendOp({ method: 'crashlytics.getState' });
      expect(stateRes.ok).toBe(true);
      if (stateRes.ok) {
        const val = stateRes.value as {
          userId: string;
          didCrashOnPreviousExecution: boolean;
          reports: Array<{ flushed: boolean }>;
          unsentReports: unknown[];
        };
        expect(val.userId).toBe('u-smoke');
        expect(val.didCrashOnPreviousExecution).toBe(true);
        expect(val.reports.length).toBe(2);
        expect(val.reports.every((r) => r.flushed)).toBe(true);
        expect(val.unsentReports.length).toBe(0);
      }
    } finally {
      ws?.terminate();
      await host.close();
    }
  });

  test('preserves circular-cause markers, normalized non-finite strings, and large finite floats while rejecting raw NaN JSON', async () => {
    const host = await startLiveCrashlyticsBridgeHost();
    let ws: WebSocket | undefined;
    try {
      const client = await openAttachedClient(host.bridgeUrl, 'crash-err');
      ws = client.ws;
      const { sendOp } = client;

      const expectedKeys = {
        scope: 'users/u-1',
        nanVal: 'NaN',
        posInf: 'Infinity',
        negInf: '-Infinity',
        largePos: 1e20,
        largeNeg: -1e20,
      };
      const keysRes = await sendOp({
        method: 'crashlytics.setCustomKeys',
        appId: 'items-app',
        keys: expectedKeys,
      });
      expect(keysRes.ok).toBe(true);

      const cycleCause =
        'java.io.IOException: inner <- [CIRCULAR REFERENCE: java.lang.IllegalStateException]';
      expect(
        (
          await sendOp({
            method: 'crashlytics.recordError',
            appId: 'items-app',
            name: 'java.lang.IllegalStateException',
            message: 'outer',
            cause: cycleCause,
            stack: 'java.lang.IllegalStateException: outer\nCaused by: [CIRCULAR REFERENCE: java.lang.IllegalStateException: outer]',
            sdkPlatform: 'android',
            fatal: false,
            attributes: { scope: 'items/item-1', perNan: 'NaN' },
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await sendOp({
            method: 'crashlytics.recordError',
            appId: 'items-app',
            name: 'java.lang.RuntimeException',
            message: '',
            sdkPlatform: 'android',
            fatal: false,
          })
        ).ok,
      ).toBe(true);

      const stateRes = await sendOp({ method: 'crashlytics.getState', appId: 'items-app' });
      expect(stateRes.ok).toBe(true);
      if (stateRes.ok) {
        const val = stateRes.value as {
          customKeys: Record<string, unknown>;
          reports: Array<{
            message: string;
            cause: string | null;
            sdkPlatform: string;
            attributes: Record<string, unknown>;
            customKeys: Record<string, unknown>;
          }>;
        };
        expect(val.customKeys).toEqual(expectedKeys);
        expect(val.reports.length).toBe(2);
        expect(val.reports[0]?.cause).toBe(cycleCause);
        expect(val.reports[0]?.sdkPlatform).toBe('android');
        expect(val.reports[0]?.attributes).toEqual({ scope: 'items/item-1', perNan: 'NaN' });
        expect(val.reports[0]?.customKeys.scope).toBe('users/u-1');
        expect(val.reports[1]?.message).toBe('');
        expect(val.reports[1]?.cause).toBeNull();
        expect(val.reports[1]?.attributes).toEqual({});
      }

      const closePromise = once(ws, 'close') as Promise<[number, Buffer]>;
      ws.send('{"type":"worker-op","id":"bad-nan","op":{"method":"crashlytics.setCustomKeys","keys":{"x":NaN}}}');
      const [closeCode] = await closePromise;
      expect(closeCode).toBe(1002);
    } finally {
      ws?.terminate();
      await host.close();
    }
  });

  test.skipIf(shouldSkipGradleRun)(
    'runs CrashlyticsLiveHostConformanceTest and error-recording suite over OkHttp WebSocket against live HostedRuntime',
    async () => {
      if (!hasCompatibleJdk) {
        throw new Error(
          `PYRIC_REQUIRE_KOTLIN_LIVE=1 requires JDK 11..24 on PATH or JAVA_HOME (detected: ${String(detectedJavaMajor)})`,
        );
      }

      const host = await startLiveCrashlyticsBridgeHost();
      const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
      const adminApp = initializeApp(
        { sandbox: verifySandbox, projectId: PROJECT_ID },
        `crashlytics-appcheck-verify-${Date.now()}`,
      );
      try {
        const gradlew = resolve(KT_CLIENT_DIR, 'gradlew');
        const proc = Bun.spawn(
          [
            gradlew,
            '-p',
            KT_CLIENT_DIR,
            ':cleanTest',
            ':test',
            '--tests',
            'dev.pyric.e2e.CrashlyticsLiveHostConformanceTest',
            '--tests',
            'dev.pyric.e2e.CrashlyticsLiveHostErrorRecordingConformanceTest',
            '--tests',
            'dev.pyric.e2e.CrashlyticsLiveHostUnsentQueueAndStateConformanceTest',
            '--stacktrace',
            '--no-daemon',
          ],
          {
            cwd: REPO_ROOT,
            env: {
              ...process.env,
              PYRIC_LIVE_CRASHLYTICS_BRIDGE_URL: host.bridgeUrl,
              PYRIC_REQUIRE_CRASHLYTICS_LIVE: '1',
            },
            stdout: 'pipe',
            stderr: 'pipe',
          },
        );
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        if (exitCode !== 0) {
          throw new Error(
            `Gradle CrashlyticsLiveHostConformanceTest exited ${String(exitCode)}:\n${stdout}\n${stderr}`,
          );
        }

        const coreXml = assertCleanJUnitXml(
          'TEST-dev.pyric.e2e.CrashlyticsLiveHostConformanceTest.xml',
          2,
        );
        expect(coreXml).toContain('PYRIC_KT_CRASHLYTICS_LIVE_VERIFIED=1');
        expect(coreXml).toContain('PYRIC_KT_CRASHLYTICS_JVM_ABI_VERIFIED=1');

        const errorXml = assertCleanJUnitXml(
          'TEST-dev.pyric.e2e.CrashlyticsLiveHostErrorRecordingConformanceTest.xml',
          5,
        );
        for (const marker of [
          'PYRIC_KT_CRASHLYTICS_CYCLES_VERIFIED=1',
          'PYRIC_KT_CRASHLYTICS_NONFINITE_VERIFIED=1',
          'PYRIC_KT_CRASHLYTICS_LARGEFLOAT_VERIFIED=1',
          'PYRIC_KT_CRASHLYTICS_RECORD_VERIFIED=1',
          'PYRIC_KT_CRASHLYTICS_ORDER_VERIFIED=1',
        ]) {
          expect(errorXml).toContain(marker);
        }

        const unsentAndStateXml = assertCleanJUnitXml(
          'TEST-dev.pyric.e2e.CrashlyticsLiveHostUnsentQueueAndStateConformanceTest.xml',
          3,
        );
        for (const marker of [
          'PYRIC_KT_CRASHLYTICS_PREV_CRASH_VERIFIED=1',
          'PYRIC_KT_CRASHLYTICS_FLUSH_STATE_VERIFIED=1',
          'PYRIC_KT_CRASHLYTICS_UNSENT_QUEUE_VERIFIED=1',
        ]) {
          expect(unsentAndStateXml).toContain(marker);
        }

        expect(host.traffic.protocolErrorCloses).toEqual([]);
        expect(host.traffic.failedCrashlyticsOps).toEqual([]);

        const cycleOps = host.traffic.recordErrorOps.filter(
          (op) => typeof op.appId === 'string' && op.appId.startsWith('kt-live-crash-cycle-'),
        );
        expect(cycleOps.length).toBe(9);
        const cycleCauses = cycleOps
          .map((op) => op.cause)
          .filter((cause): cause is string => typeof cause === 'string' && cause.includes('[CIRCULAR REFERENCE: '));
        expect(cycleCauses.length).toBe(6);

        const nonFiniteKeyOps = host.traffic.setCustomKeysOps.filter(
          (op) => typeof op.appId === 'string' && op.appId.startsWith('kt-live-crash-nonfinite-'),
        );
        const observedNonFiniteValues = new Set<string>();
        for (const op of nonFiniteKeyOps) {
          const keys = op.keys as Record<string, unknown>;
          for (const value of Object.values(keys)) {
            if (value === 'NaN' || value === 'Infinity' || value === '-Infinity') {
              observedNonFiniteValues.add(value);
            }
            expect(value).not.toBeNull();
          }
        }
        expect([...observedNonFiniteValues].sort()).toEqual(['-Infinity', 'Infinity', 'NaN']);

        const bareOps = host.traffic.recordErrorOps.filter(
          (op) => typeof op.appId === 'string' && op.appId.startsWith('kt-live-crash-bare-'),
        );
        expect(bareOps.length).toBe(1);
        expect('cause' in bareOps[0]!).toBe(false);
        expect('attributes' in bareOps[0]!).toBe(false);
        expect(bareOps[0]?.sdkPlatform).toBe('android');

        const orderEntries = [...host.traffic.methodsByAppId.entries()].filter(([appId]) =>
          appId.startsWith('kt-live-crash-order-'),
        );
        expect(orderEntries.length).toBe(1);
        expect(orderEntries[0]?.[1]).toEqual([
          'crashlytics.setCustomKeys',
          'crashlytics.recordError',
          'crashlytics.recordError',
          'crashlytics.flush',
          'crashlytics.getState',
        ]);

        const flushEntries = [...host.traffic.methodsByAppId.entries()].filter(([appId]) =>
          appId.startsWith('kt-live-crash-flush-'),
        );
        expect(flushEntries.length).toBe(1);
        expect(flushEntries[0]?.[1]).toEqual([
          'crashlytics.getState',
          'crashlytics.setUserId',
          'crashlytics.setCustomKeys',
          'crashlytics.log',
          'crashlytics.recordError',
          'crashlytics.setCollectionEnabled',
          'crashlytics.recordError',
          'crashlytics.sendUnsentReports',
          'crashlytics.setCollectionEnabled',
          'crashlytics.flush',
          'crashlytics.getState',
        ]);

        const prevEntries = [...host.traffic.methodsByAppId.entries()].filter(([appId]) =>
          appId.startsWith('kt-live-crash-prev-'),
        );
        expect(prevEntries.length).toBe(2);

        const unsentEntries = [...host.traffic.methodsByAppId.entries()].filter(([appId]) =>
          appId.startsWith('kt-live-crash-unsent-a-'),
        );
        expect(unsentEntries.length).toBe(1);
        expect(unsentEntries[0]?.[1]).toContain('crashlytics.checkForUnsentReports');
        expect(unsentEntries[0]?.[1]).toContain('crashlytics.sendUnsentReports');
        expect(unsentEntries[0]?.[1]).toContain('crashlytics.deleteUnsentReports');

        // Verify primitive/boxed setCollectionEnabled overloads and FirebaseCrashlyticsKt wire ops.
        const jvmAbiEntries = [...host.traffic.setCollectionEnabledOpsByAppId.entries()].filter(([appId]) =>
          appId.startsWith('kt-live-crash-jvmabi-'),
        );
        expect(jvmAbiEntries.length).toBe(1);
        expect(jvmAbiEntries[0]?.[1]).toEqual([false, true, false, true, null, null]);

        // Verify App Check attachment on App-Check-protected apps (RS256 JWT verifiable by pyric-admin)
        // and verify that the [DEFAULT] app without App Check omits appCheckToken.
        const adminAppCheck = getAppCheck(adminApp);
        const appCheckProtectedTokens = host.traffic.attachedAppCheckTokens.filter(
          (entry) =>
            entry.appId.startsWith('kt-live-crashlytics-') ||
            entry.appId.startsWith('kt-live-crash-jvmabi-'),
        );
        expect(appCheckProtectedTokens.length).toBeGreaterThanOrEqual(20);
        for (const entry of appCheckProtectedTokens) {
          await assertValidRs256AppCheckJwt(entry.token, adminAppCheck, ANDROID_APP_ID, PROJECT_ID);
        }
        for (const [appId, unattachedMethods] of host.traffic.unattachedCrashlyticsMethodsByAppId.entries()) {
          if (appId.startsWith('kt-live-crashlytics-') || appId.startsWith('kt-live-crash-jvmabi-')) {
            throw new Error(`Expected RS256 appCheckToken on ${appId}, missing on: ${unattachedMethods.join(', ')}`);
          }
        }
        expect(host.traffic.unattachedCrashlyticsMethodsByAppId.get('default')).toContain('crashlytics.setUserId');

        for (const expectedMethod of [
          'crashlytics.setUserId',
          'crashlytics.setCustomKeys',
          'crashlytics.log',
          'crashlytics.recordError',
          'crashlytics.setCollectionEnabled',
          'crashlytics.checkForUnsentReports',
          'crashlytics.sendUnsentReports',
          'crashlytics.deleteUnsentReports',
          'crashlytics.flush',
          'crashlytics.getState',
        ]) {
          expect(host.traffic.attachedAppCheckMethods.has(expectedMethod)).toBe(true);
        }
      } finally {
        await deleteApp(adminApp);
        verifySandbox.dispose();
        await host.close();
      }
    },
    180_000,
  );
});
