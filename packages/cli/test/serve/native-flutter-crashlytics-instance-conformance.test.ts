/**
 * Live-host Crashlytics conformance harness for the Flutter client SDK's
 * Instance Scoping & Collection Configuration slice
 * (`packages/flutter-client/lib/pyric_crashlytics.dart`).
 *
 * Boots isolated loopback `HostedRuntime` WebSocket hosts (including optional
 * IPv6 loopback and a second host for emulator switching) with auto-attach
 * bridge env vars omitted so Flutter instances start genuinely offline before
 * calling `useCrashlyticsEmulator` / `useEmulator` or `registerWith`.
 */
import { describe, expect, test } from 'bun:test';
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

const INSTANCE_MARKERS = [
  'PYRIC_FLUTTER_CRASHLYTICS_EMU_OFFLINE_VERIFIED=1',
  'PYRIC_FLUTTER_CRASHLYTICS_EMU_SWITCH_VERIFIED=1',
  'PYRIC_FLUTTER_CRASHLYTICS_COLLECTION_VERIFIED=1',
  'PYRIC_FLUTTER_CRASHLYTICS_SCOPING_VERIFIED=1',
  'PYRIC_FLUTTER_CRASHLYTICS_LIFECYCLE_VERIFIED=1',
] as const;

interface CrashlyticsStateView {
  collectionEnabled?: boolean;
  userId?: string | null;
  didCrashOnPreviousExecution?: boolean;
  customKeys?: Record<string, unknown>;
  logs?: Array<{ message: string; timestampMs: number }>;
  reports?: Array<{ appId?: string; message?: string; flushed?: boolean; fatal?: boolean }>;
  unsentReports?: Array<{ appId?: string; message?: string; flushed?: boolean }>;
}

function opsForMethod(
  opsByAppId: Map<string, Array<Record<string, unknown>>>,
  appId: string,
  method: string,
): Array<Record<string, unknown>> {
  const list = opsByAppId.get(appId) ?? [];
  return list.filter((op) => op.method === method);
}

function logMessages(
  opsByAppId: Map<string, Array<Record<string, unknown>>>,
  appId: string,
): unknown[] {
  return opsForMethod(opsByAppId, appId, 'crashlytics.log').map((op) => op.message);
}

describe('Flutter Crashlytics instance scoping and collection live-host conformance', () => {
  test('isolates default and secondary apps, gates collection overrides, and rejects invalid appId/enabled', async () => {
    const host = await startLoopbackCrashlyticsHost({ enableIpv6: true });
    let client: AttachedCrashlyticsSocket | undefined;
    let ipv6Client: AttachedCrashlyticsSocket | undefined;
    try {
      client = await openAttachedCrashlyticsSocket(host.wsUrl);

      expect(
        (await client.sendOp({ method: 'crashlytics.setUserId', userId: 'users/u-default' })).ok,
      ).toBe(true);
      expect(
        (await client.sendOp({ method: 'crashlytics.setCustomKeys', keys: { doc: 'docs/d' } })).ok,
      ).toBe(true);
      expect(
        (await client.sendOp({ method: 'crashlytics.log', message: 'default-crumb' })).ok,
      ).toBe(true);

      const disableRes = await client.sendOp({
        method: 'crashlytics.setCollectionEnabled',
        enabled: false,
      });
      expect(disableRes.ok).toBe(true);
      expect(disableRes.value).toEqual({ enabled: false });

      for (const badEnabled of ['true', 'false', 1, 0, {}, []]) {
        const badRes = await client.sendOp({
          method: 'crashlytics.setCollectionEnabled',
          enabled: badEnabled,
        });
        expect(badRes.ok).toBe(false);
        expect(badRes.error?.code).toBe('invalid-argument');
      }
      for (const badAppId of [null, 123, true, {}, []]) {
        const badRes = await client.sendOp({
          method: 'crashlytics.getState',
          appId: badAppId,
        });
        expect(badRes.ok).toBe(false);
        expect(badRes.error?.code).toBe('invalid-argument');
      }

      // Broker-side collectionEnabled=false still defers even when deferred=false.
      expect(
        (
          await client.sendOp({
            method: 'crashlytics.recordError',
            message: 'broker-gated',
            sdkPlatform: 'flutter',
            deferred: false,
          })
        ).ok,
      ).toBe(true);

      // Secondary apps stay isolated from default queue and flush mutations.
      expect(
        (
          await client.sendOp({
            method: 'crashlytics.setUserId',
            appId: 'items-app',
            userId: 'users/u-items',
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await client.sendOp({
            method: 'crashlytics.recordError',
            appId: 'items-app',
            message: 'items-active',
            sdkPlatform: 'flutter',
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await client.sendOp({
            method: 'crashlytics.recordError',
            appId: 'items-app',
            message: 'items-deferred',
            sdkPlatform: 'flutter',
            deferred: true,
          })
        ).ok,
      ).toBe(true);

      const defaultUnsent = await client.sendOp({ method: 'crashlytics.checkForUnsentReports' });
      expect(defaultUnsent.value).toEqual({ hasUnsentReports: true, count: 1 });
      expect((await client.sendOp({ method: 'crashlytics.deleteUnsentReports' })).ok).toBe(true);

      const enableRes = await client.sendOp({
        method: 'crashlytics.setCollectionEnabled',
        enabled: true,
      });
      expect(enableRes.value).toEqual({ enabled: true });

      expect(
        (await client.sendOp({ method: 'crashlytics.setCollectionEnabled', enabled: false })).ok,
      ).toBe(true);
      const nullReset = await client.sendOp({
        method: 'crashlytics.setCollectionEnabled',
        enabled: null,
      });
      expect(nullReset.value).toEqual({ enabled: true });

      // Client-side deferred=true still queues after null reset when app default is false.
      expect(
        (
          await client.sendOp({
            method: 'crashlytics.recordError',
            message: 'client-app-default-false',
            sdkPlatform: 'flutter',
            deferred: true,
            fatal: true,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await client.sendOp({
            method: 'crashlytics.recordError',
            message: 'client-app-default-true',
            sdkPlatform: 'flutter',
            deferred: false,
          })
        ).ok,
      ).toBe(true);
      expect((await client.sendOp({ method: 'crashlytics.sendUnsentReports' })).ok).toBe(true);
      expect((await client.sendOp({ method: 'crashlytics.flush' })).ok).toBe(true);

      expect(
        (await client.sendOp({ method: 'crashlytics.setCollectionEnabled', enabled: false })).ok,
      ).toBe(true);
      const omittedReset = await client.sendOp({ method: 'crashlytics.setCollectionEnabled' });
      expect(omittedReset.value).toEqual({ enabled: true });

      const defState = (await client.sendOp({ method: 'crashlytics.getState' }))
        .value as CrashlyticsStateView;
      expect(defState.collectionEnabled).toBe(true);
      expect(defState.didCrashOnPreviousExecution).toBe(true);
      expect(defState.reports?.map((r) => r.message)).toEqual([
        'client-app-default-true',
        'client-app-default-false',
      ]);
      expect(defState.reports?.every((r) => r.appId === 'default' && r.flushed === true)).toBe(
        true,
      );
      expect(defState.unsentReports).toEqual([]);

      const itemsState = (
        await client.sendOp({ method: 'crashlytics.getState', appId: 'items-app' })
      ).value as CrashlyticsStateView;
      expect(itemsState.userId).toBe('users/u-items');
      expect(itemsState.collectionEnabled).toBe(true);
      expect(itemsState.didCrashOnPreviousExecution).toBe(false);
      expect(itemsState.reports?.map((r) => r.flushed)).toEqual([false]);
      expect(itemsState.unsentReports?.map((r) => r.message)).toEqual(['items-deferred']);

      if (host.ipv6WsUrl !== null) {
        ipv6Client = await openAttachedCrashlyticsSocket(host.ipv6WsUrl);
        const viaIpv6 = (
          await ipv6Client.sendOp({ method: 'crashlytics.getState', appId: 'items-app' })
        ).value as CrashlyticsStateView;
        expect(viaIpv6.userId).toBe('users/u-items');
        expect(host.traffic.ipv6Connections).toBe(1);
      }
    } finally {
      await ipv6Client?.close();
      await client?.close();
      await host.close();
    }
  });

  test.skipIf(SKIPS_FLUTTER_SUBPROCESS)(
    'Flutter pyric_crashlytics instance, collection, and emulator suite passes against HostedRuntime',
    async () => {
      const flutterBinary = detectFlutterBinary();
      if (flutterBinary === null) {
        throw new Error('PYRIC_REQUIRE_FLUTTER_LIVE=1 is set, but `flutter` was not found.');
      }

      const primaryHost = await startLoopbackCrashlyticsHost({ enableIpv6: true });
      const secondaryHost = await startLoopbackCrashlyticsHost();
      try {
        const extraEnv: Record<string, string> = {
          PYRIC_TEST_CRASHLYTICS_EMULATOR_URL: primaryHost.wsUrl,
          PYRIC_TEST_CRASHLYTICS_SECONDARY_URL: secondaryHost.wsUrl,
        };
        if (primaryHost.ipv6WsUrl !== null) {
          extraEnv.PYRIC_TEST_CRASHLYTICS_EMULATOR_IPV6_URL = primaryHost.ipv6WsUrl;
        }

        const { exitCode, stdout, stderr } = await runFlutterCrashlyticsMachineTest(
          flutterBinary,
          primaryHost.wsUrl,
          [
            'test/crashlytics/crashlytics_emulator_and_offline_live_host_test.dart',
            'test/crashlytics/crashlytics_instance_and_collection_live_host_test.dart',
          ],
          { omitAutoBridgeEnv: true, extraEnv },
        );
        const combinedOutput = `${stdout}\n${stderr}`;
        expect(exitCode, combinedOutput).toBe(0);
        for (const marker of INSTANCE_MARKERS) {
          expect(combinedOutput).toContain(marker);
        }

        const summary = summarizeFlutterMachineOutput(stdout);
        expect(summary.failed, combinedOutput).toBe(0);
        expect(summary.skipped, combinedOutput).toBe(0);
        expect(summary.passed, combinedOutput).toBe(5);

        const primary = primaryHost.traffic;
        const secondary = secondaryHost.traffic;
        expect(primary.protocolErrorCloses).toEqual([]);
        expect(primary.failedCrashlyticsOps).toEqual([]);
        expect(secondary.protocolErrorCloses).toEqual([]);
        expect(secondary.failedCrashlyticsOps).toEqual([]);

        // Offline-only and post-clear instances never touch either live host.
        for (const offlineApp of ['fl-ic-offline', 'fl-ic-after-clear']) {
          expect(primary.opsByAppId.has(offlineApp)).toBe(false);
          expect(secondary.opsByAppId.has(offlineApp)).toBe(false);
        }

        // [DEFAULT] omits appId across all 10 crashlytics.* methods.
        expect(primary.opsByAppId.has('[DEFAULT]')).toBe(false);
        const defaultOps = primary.opsByAppId.get('default') ?? [];
        expect(defaultOps.every((op) => !Object.hasOwn(op, 'appId'))).toBe(true);
        const defaultMethods = new Set(defaultOps.map((op) => op.method));
        for (const method of ALL_CRASHLYTICS_METHODS) {
          expect(defaultMethods.has(method)).toBe(true);
        }

        for (const scopedApp of ['fl-ic-scope-a', 'fl-ic-scope-b']) {
          const scopedOps = primary.opsByAppId.get(scopedApp) ?? [];
          expect(scopedOps.length).toBeGreaterThan(0);
          expect(scopedOps.every((op) => op.appId === scopedApp)).toBe(true);
        }

        // Emulator IPv4, trimmed alias, and optional IPv6 routing.
        const expectedEmuLogs = ['emu-ipv4', 'emu-trimmed-alias'];
        if (primaryHost.ipv6WsUrl !== null) {
          expectedEmuLogs.push('emu-ipv6-bare', 'emu-ipv6-bracketed');
          expect(primary.ipv6Connections).toBe(2);
        }
        expect(logMessages(primary.opsByAppId, 'fl-ic-emu')).toEqual(expectedEmuLogs);
        const emuRecords = opsForMethod(primary.opsByAppId, 'fl-ic-emu', 'crashlytics.recordError');
        expect(emuRecords.map((op) => op.message)).toEqual(['Bad state: emu-report-1']);

        // FIFO host switch, shared-bridge preservation, and fail-closed recovery.
        expect(logMessages(primary.opsByAppId, 'fl-ic-emu-switch')).toEqual(['before-host-switch']);
        expect(logMessages(secondary.opsByAppId, 'fl-ic-emu-switch')).toEqual(['after-host-switch']);
        expect(logMessages(primary.opsByAppId, 'fl-ic-emu-shared')).toEqual(['on-shared-primary']);
        expect(logMessages(secondary.opsByAppId, 'fl-ic-emu-shared')).toEqual([
          'on-dedicated-secondary',
        ]);
        expect(logMessages(primary.opsByAppId, 'fl-ic-emu-fail')).toEqual(['recovered']);

        // Collection override wire frames keep explicit enabled: null and deferred flags.
        const colToggles = opsForMethod(
          primary.opsByAppId,
          'fl-ic-col',
          'crashlytics.setCollectionEnabled',
        );
        expect(colToggles.every((op) => Object.hasOwn(op, 'enabled'))).toBe(true);
        expect(colToggles.map((op) => op.enabled)).toEqual([false, true, false, null, true, null]);
        const colRecords = opsForMethod(primary.opsByAppId, 'fl-ic-col', 'crashlytics.recordError');
        expect(colRecords.map((op) => op.deferred)).toEqual([
          true,
          false,
          false,
          false,
          true,
          false,
        ]);

        expect(primary.methodsByAppId.get('fl-ic-col-fifo')).toEqual([
          'crashlytics.setCollectionEnabled',
          'crashlytics.recordError',
          'crashlytics.setCollectionEnabled',
          'crashlytics.recordError',
          'crashlytics.setCollectionEnabled',
          'crashlytics.recordError',
          'crashlytics.getState',
        ]);
        const fifoRecords = opsForMethod(
          primary.opsByAppId,
          'fl-ic-col-fifo',
          'crashlytics.recordError',
        );
        expect(fifoRecords.map((op) => op.deferred)).toEqual([true, false, false]);

        // registerWith attaches then clears the registered App Check token.
        const regLogs = opsForMethod(primary.opsByAppId, 'fl-ic-reg-appcheck', 'crashlytics.log');
        expect(regLogs.map((op) => op.message)).toEqual([
          'with-registered-appcheck',
          'without-registered-appcheck',
          'standalone-still-alive',
        ]);
        const firstToken = regLogs[0]?.appCheckToken;
        expect(typeof firstToken).toBe('string');
        expect((firstToken as string).split('.')).toHaveLength(3);
        expect(Object.hasOwn(regLogs[1] ?? {}, 'appCheckToken')).toBe(false);
        expect(Object.hasOwn(regLogs[2] ?? {}, 'appCheckToken')).toBe(false);
      } finally {
        await secondaryHost.close();
        await primaryHost.close();
      }
    },
    180_000,
  );
});
