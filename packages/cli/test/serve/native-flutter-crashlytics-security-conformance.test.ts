/**
 * Live-host Crashlytics conformance harness for the Flutter client SDK's
 * Transport Security, App Check & Live-Mode Guards slice
 * (`packages/flutter-client/lib/pyric_crashlytics.dart`).
 *
 * Boots isolated loopback `HostedRuntime` WebSocket hosts (sandbox with
 * bounded operation budget and scoped wire faults, live-mode `ownWriteRefusal`,
 * and unhealthy persistence), verifies real host rejections and RS256 App Check
 * JWTs via `pyric-admin/app-check`, and runs the Flutter live-host suites.
 */
import { describe, expect, test } from 'bun:test';
import { initializeSandbox } from 'pyric/sandbox';
import { deleteApp, initializeApp } from 'pyric-admin/app';
import { getAppCheck } from 'pyric-admin/app-check';
import {
  ALL_CRASHLYTICS_METHODS,
  detectFlutterBinary,
  openAttachedCrashlyticsSocket,
  runFlutterCrashlyticsMachineTest,
  shouldSkipLiveFlutterRun,
  summarizeFlutterMachineOutput,
  type AttachedCrashlyticsSocket,
} from './native-flutter-crashlytics-live-host-fixture.js';
import {
  assertValidRs256AppCheckJwt,
  makeLiveWriteRefusal,
  MUTATING_CRASHLYTICS_METHODS,
  SECURITY_PROJECT_ID,
  startSecurityCrashlyticsHost,
} from './native-flutter-crashlytics-security-fixture.js';

const DETECTED_FLUTTER_BINARY = detectFlutterBinary();
const SKIPS_FLUTTER_SUBPROCESS = shouldSkipLiveFlutterRun(
  DETECTED_FLUTTER_BINARY,
  process.env,
);

const SECURITY_MARKERS = [
  'PYRIC_FLUTTER_CRASHLYTICS_HOST_ERRORS_VERIFIED=1',
  'PYRIC_FLUTTER_CRASHLYTICS_WIRE_ERRORS_VERIFIED=1',
  'PYRIC_FLUTTER_CRASHLYTICS_DISPOSE_VERIFIED=1',
  'PYRIC_FLUTTER_CRASHLYTICS_APPCHECK_ALL_OPS_VERIFIED=1',
  'PYRIC_FLUTTER_CRASHLYTICS_APPCHECK_SCOPING_VERIFIED=1',
] as const;

const APP_ID_DEFAULT = '1:777777777777:android:flsecdefault';
const APP_ID_SECONDARY = '1:777777777777:ios:flsecsecondary';
const APP_ID_REFRESH = '1:777777777777:android:flsecrefresh';
const APP_ID_LATE = '1:777777777777:android:flseclate';
const APP_ID_ROOT_DEFAULT = '1:777777777777:android:flsecrootdef';
const APP_ID_ROOT_SECONDARY = '1:777777777777:android:flsecrootsec';
const APP_ID_BORROWED = '1:777777777777:android:flsecborrowed';
const APP_ID_CUSTOM = '1:777777777777:android:flseccustom';

function sampleMutatingOps(appId: string): Array<Record<string, unknown>> {
  return [
    { method: 'crashlytics.setCollectionEnabled', appId, enabled: false },
    { method: 'crashlytics.setUserId', appId, userId: 'users/u-1' },
    { method: 'crashlytics.setCustomKeys', appId, keys: { item: 'items/item-1' } },
    { method: 'crashlytics.log', appId, message: 'crumb-1' },
    { method: 'crashlytics.recordError', appId, message: 'err-1', sdkPlatform: 'flutter' },
    { method: 'crashlytics.sendUnsentReports', appId },
    { method: 'crashlytics.deleteUnsentReports', appId },
    { method: 'crashlytics.flush', appId },
  ];
}

function opsFor(
  opsByAppId: Map<string, Array<Record<string, unknown>>>,
  appId: string,
): Array<Record<string, unknown>> {
  return opsByAppId.get(appId) ?? [];
}

function logOpByMessage(
  ops: ReadonlyArray<Record<string, unknown>>,
  message: string,
): Record<string, unknown> {
  const found = ops.find((op) => op.method === 'crashlytics.log' && op.message === message);
  expect(found, `missing crashlytics.log(${message})`).toBeDefined();
  return found!;
}

describe('Flutter Crashlytics transport security and error mapping live-host conformance', () => {
  test('enforces live-mode refusal, live capture subset, unhealthy persistence, budget, and appCheckToken validation', async () => {
    const sandboxHost = await startSecurityCrashlyticsHost({ maxFrameBytes: 16_384 });
    const liveHost = await startSecurityCrashlyticsHost({ ownWriteRefusal: makeLiveWriteRefusal() });
    const captureHost = await startSecurityCrashlyticsHost({
      ownWriteRefusal: makeLiveWriteRefusal(),
      liveCrashlyticsCapture: true,
    });
    const unhealthyHost = await startSecurityCrashlyticsHost({ unhealthyPersistence: true });
    const verifySandbox = initializeSandbox({ projectId: SECURITY_PROJECT_ID });
    const adminApp = initializeApp(
      { sandbox: verifySandbox, projectId: SECURITY_PROJECT_ID },
      `flutter-crashlytics-wire-verify-${Date.now()}`,
    );
    const clients: AttachedCrashlyticsSocket[] = [];
    try {
      const sandboxClient = await openAttachedCrashlyticsSocket(sandboxHost.wsUrl);
      const liveClient = await openAttachedCrashlyticsSocket(liveHost.wsUrl);
      const captureClient = await openAttachedCrashlyticsSocket(captureHost.wsUrl);
      const unhealthyClient = await openAttachedCrashlyticsSocket(unhealthyHost.wsUrl);
      clients.push(sandboxClient, liveClient, captureClient, unhealthyClient);

      // Valid RS256 App Check token is accepted on crashlytics.* without leaking into state.
      const mintRes = await sandboxClient.sendOp({
        method: 'appCheck.getToken',
        provider: 'debug',
        appId: APP_ID_DEFAULT,
        projectId: SECURITY_PROJECT_ID,
      });
      expect(mintRes.ok).toBe(true);
      const token = (mintRes.value as { token: string }).token;
      await assertValidRs256AppCheckJwt(token, getAppCheck(adminApp), APP_ID_DEFAULT);

      for (const op of sampleMutatingOps('items-app')) {
        const res = await sandboxClient.sendOp({ ...op, appCheckToken: token });
        expect(res.ok).toBe(true);
      }
      const stateRes = await sandboxClient.sendOp({
        method: 'crashlytics.getState',
        appId: 'items-app',
        appCheckToken: token,
      });
      expect(stateRes.ok).toBe(true);
      expect(JSON.stringify(stateRes.value)).not.toContain(token);

      // Non-string appCheckToken, unknown method, and oversized op are refused by HostedRuntime.
      for (const badToken of [null, 123, true, {}, []]) {
        const res = await sandboxClient.sendOp({
          method: 'crashlytics.log',
          appId: 'items-app',
          message: 'bad-token',
          appCheckToken: badToken,
        });
        expect(res.ok).toBe(false);
        expect(res.error?.code).toBe('invalid-argument');
        expect(res.error?.message).toContain('appCheckToken');
      }
      const unknownRes = await sandboxClient.sendOp({ method: 'crashlytics.unknownOp' });
      expect(unknownRes.ok).toBe(false);
      expect(unknownRes.error?.code).toBe('invalid-argument');

      const oversizedRes = await sandboxClient.sendOp({
        method: 'crashlytics.log',
        appId: 'items-app',
        message: 'x'.repeat(40_000),
      });
      expect(oversizedRes.ok).toBe(false);
      expect(oversizedRes.error?.code).toBe('resource-exhausted');

      // Live-mode host refuses all 8 mutating ops and appCheck.getToken, allowing both reads.
      for (const op of sampleMutatingOps('docs-app')) {
        const res = await liveClient.sendOp(op);
        expect(res.ok).toBe(false);
        expect(res.error?.code).toBe('PYRIC_LIVE_REFUSED');
      }
      const liveMint = await liveClient.sendOp({ method: 'appCheck.getToken', provider: 'debug' });
      expect(liveMint.ok).toBe(false);
      expect(liveMint.error?.code).toBe('PYRIC_LIVE_REFUSED');
      expect(
        (await liveClient.sendOp({ method: 'crashlytics.checkForUnsentReports', appId: 'docs-app' })).ok,
      ).toBe(true);
      const liveState = await liveClient.sendOp({ method: 'crashlytics.getState', appId: 'docs-app' });
      expect(liveState.ok).toBe(true);
      expect(liveState.value).toMatchObject({
        collectionEnabled: true,
        userId: null,
        customKeys: {},
        logs: [],
        reports: [],
        unsentReports: [],
      });

      // Live-mode capture allows only log, recordError, and flush; other 5 writes stay refused.
      const capturedAllowed = new Set([
        'crashlytics.log',
        'crashlytics.recordError',
        'crashlytics.flush',
      ]);
      for (const op of sampleMutatingOps('docs-app')) {
        const res = await captureClient.sendOp(op);
        if (capturedAllowed.has(op.method as string)) {
          expect(res.ok).toBe(true);
        } else {
          expect(res.ok).toBe(false);
          expect(res.error?.code).toBe('PYRIC_LIVE_REFUSED');
        }
      }

      // Unhealthy persistence refuses all 8 mutating ops while allowing reads.
      for (const op of sampleMutatingOps('docs-app')) {
        const res = await unhealthyClient.sendOp(op);
        expect(res.ok).toBe(false);
        expect(res.error?.code).toBe('persistence-unhealthy');
      }
      expect(
        (await unhealthyClient.sendOp({ method: 'crashlytics.checkForUnsentReports', appId: 'docs-app' })).ok,
      ).toBe(true);
      expect(
        (await unhealthyClient.sendOp({ method: 'crashlytics.getState', appId: 'docs-app' })).ok,
      ).toBe(true);
    } finally {
      for (const client of clients) await client.close();
      await deleteApp(adminApp);
      verifySandbox.dispose();
      await unhealthyHost.close();
      await captureHost.close();
      await liveHost.close();
      await sandboxHost.close();
    }
  });

  test.skipIf(SKIPS_FLUTTER_SUBPROCESS)(
    'Flutter pyric_crashlytics error mapping, dispose, and RS256 App Check suites pass against HostedRuntime',
    async () => {
      const flutterBinary = detectFlutterBinary();
      if (flutterBinary === null) {
        throw new Error('PYRIC_REQUIRE_FLUTTER_LIVE=1 is set, but `flutter` was not found.');
      }

      const primaryHost = await startSecurityCrashlyticsHost({
        enableFaults: true,
        maxFrameBytes: 16_384,
      });
      const liveHost = await startSecurityCrashlyticsHost({
        ownWriteRefusal: makeLiveWriteRefusal(),
      });
      const unhealthyHost = await startSecurityCrashlyticsHost({
        unhealthyPersistence: true,
      });
      const verifySandbox = initializeSandbox({ projectId: SECURITY_PROJECT_ID });
      const adminApp = initializeApp(
        { sandbox: verifySandbox, projectId: SECURITY_PROJECT_ID },
        `flutter-crashlytics-sec-verify-${Date.now()}`,
      );
      let inspectClient: AttachedCrashlyticsSocket | undefined;
      try {
        const { exitCode, stdout, stderr } = await runFlutterCrashlyticsMachineTest(
          flutterBinary,
          primaryHost.wsUrl,
          [
            'test/crashlytics/crashlytics_errors_and_dispose_live_host_test.dart',
            'test/crashlytics/crashlytics_app_check_live_host_test.dart',
          ],
          {
            omitAutoBridgeEnv: true,
            extraEnv: {
              PYRIC_TEST_CRASHLYTICS_SECURITY_URL: primaryHost.wsUrl,
              PYRIC_TEST_CRASHLYTICS_LIVE_MODE_URL: liveHost.wsUrl,
              PYRIC_TEST_CRASHLYTICS_UNHEALTHY_URL: unhealthyHost.wsUrl,
            },
          },
        );
        const combinedOutput = `${stdout}\n${stderr}`;
        expect(exitCode, combinedOutput).toBe(0);
        for (const marker of SECURITY_MARKERS) {
          expect(combinedOutput).toContain(marker);
        }
        const summary = summarizeFlutterMachineOutput(stdout);
        expect(summary.failed, combinedOutput).toBe(0);
        expect(summary.skipped, combinedOutput).toBe(0);
        expect(summary.passed, combinedOutput).toBe(5);

        await Promise.all([
          primaryHost.waitForSocketsClosed(),
          liveHost.waitForSocketsClosed(),
          unhealthyHost.waitForSocketsClosed(),
        ]);
        for (const host of [primaryHost, liveHost, unhealthyHost]) {
          expect(host.traffic.protocolErrorCloses).toEqual([]);
          expect(host.traffic.openedSockets).toBeGreaterThan(0);
          expect(host.traffic.closedSockets).toBe(host.traffic.openedSockets);
        }

        // Real live-mode and unhealthy-persistence hosts rejected all 8 mutating ops.
        const liveRefusedMethods = new Set(
          liveHost.traffic.failedOps
            .filter((entry) => entry.code === 'PYRIC_LIVE_REFUSED')
            .map((entry) => entry.method),
        );
        for (const method of MUTATING_CRASHLYTICS_METHODS) {
          expect(liveRefusedMethods.has(method)).toBe(true);
        }
        expect(liveRefusedMethods.has('appCheck.getToken')).toBe(true);
        expect(liveRefusedMethods.has('crashlytics.checkForUnsentReports')).toBe(false);
        expect(liveRefusedMethods.has('crashlytics.getState')).toBe(false);

        const unhealthyMethods = new Set(
          unhealthyHost.traffic.failedOps
            .filter((entry) => entry.code === 'persistence-unhealthy')
            .map((entry) => entry.method),
        );
        for (const method of MUTATING_CRASHLYTICS_METHODS) {
          expect(unhealthyMethods.has(method)).toBe(true);
        }

        // Primary host saw only the 4 intentional real HostedRuntime rejections.
        const primary = primaryHost.traffic;
        expect(primary.failedOps.map((e) => `${e.method}:${String(e.code)}`).sort()).toEqual([
          'crashlytics.log:invalid-argument',
          'crashlytics.log:resource-exhausted',
          'crashlytics.setUserId:invalid-argument',
          'crashlytics.unknownOp:invalid-argument',
        ]);

        // Zero post-dispose wire frames leaked onto the host.
        expect(primary.methodsByAppId.get('fl-sec-disp-shared')).toEqual([
          'crashlytics.setCollectionEnabled',
        ]);
        const drainLogs = opsFor(primary.opsByAppId, 'fl-sec-fault-delay-ok')
          .filter((op) => op.method === 'crashlytics.log')
          .map((op) => op.message);
        expect(drainLogs).toEqual(['drain-crumb']);

        // Every crashlytics.* op on fl-sec-fault-prefix-lower covered all 10 methods.
        const prefixLowerMethods = new Set(
          primary.methodsByAppId.get('fl-sec-fault-prefix-lower') ?? [],
        );
        for (const method of ALL_CRASHLYTICS_METHODS) {
          expect(prefixLowerMethods.has(method)).toBe(true);
        }

        // App Check mint hygiene: standard only, never recursive, cached across ops.
        expect(primary.mintRequests.every((m) => m.method === 'appCheck.getToken')).toBe(true);
        expect(primary.mintRequests.every((m) => !m.hasAppCheckToken)).toBe(true);
        const mintsFor = (appId: string) =>
          primary.mintRequests.filter((m) => m.appId === appId);
        expect(mintsFor(APP_ID_DEFAULT)).toHaveLength(1);
        expect(mintsFor(APP_ID_DEFAULT)[0]?.forceRefresh).toBe(false);
        expect(mintsFor(APP_ID_SECONDARY)).toHaveLength(1);
        expect(mintsFor(APP_ID_SECONDARY)[0]?.forceRefresh).toBe(false);
        expect(mintsFor(APP_ID_REFRESH).map((m) => m.forceRefresh)).toEqual([false, true]);

        // Every single envelope on [DEFAULT] and secondary carries a verified RS256 JWT.
        const adminAppCheck = getAppCheck(adminApp);
        const defaultOps = opsFor(primary.opsByAppId, 'default');
        expect(defaultOps.every((op) => !Object.hasOwn(op, 'appId'))).toBe(true);
        const defaultMethods = new Set(defaultOps.map((op) => op.method));
        for (const method of ALL_CRASHLYTICS_METHODS) {
          expect(defaultMethods.has(method)).toBe(true);
        }
        const defaultRootLog = logOpByMessage(defaultOps, 'root-default-unact-root');
        await assertValidRs256AppCheckJwt(
          defaultRootLog.appCheckToken,
          adminAppCheck,
          APP_ID_ROOT_DEFAULT,
        );
        const primaryDefaultOps = defaultOps.filter((op) => op !== defaultRootLog);
        expect(primaryDefaultOps.length).toBeGreaterThanOrEqual(15);
        for (const op of primaryDefaultOps) {
          await assertValidRs256AppCheckJwt(op.appCheckToken, adminAppCheck, APP_ID_DEFAULT);
        }

        const secondaryOps = opsFor(primary.opsByAppId, 'fl-sec-ac-secondary');
        const secondaryMethods = new Set(secondaryOps.map((op) => op.method));
        for (const method of ALL_CRASHLYTICS_METHODS) {
          expect(secondaryMethods.has(method)).toBe(true);
        }
        for (const op of secondaryOps) {
          await assertValidRs256AppCheckJwt(op.appCheckToken, adminAppCheck, APP_ID_SECONDARY);
        }

        // Force-refresh rotates the attached RS256 JWT (distinct jti).
        const refreshOps = opsFor(primary.opsByAppId, 'fl-sec-ac-refresh');
        const jtiBefore = await assertValidRs256AppCheckJwt(
          logOpByMessage(refreshOps, 'before-refresh').appCheckToken,
          adminAppCheck,
          APP_ID_REFRESH,
        );
        const jtiAfter = await assertValidRs256AppCheckJwt(
          logOpByMessage(refreshOps, 'after-refresh').appCheckToken,
          adminAppCheck,
          APP_ID_REFRESH,
        );
        expect(jtiAfter).not.toBe(jtiBefore);

        // Late activation omits before activate() and auto-mints after activate().
        const lateOps = opsFor(primary.opsByAppId, 'fl-sec-ac-late');
        expect(Object.hasOwn(logOpByMessage(lateOps, 'before-activate'), 'appCheckToken')).toBe(
          false,
        );
        await assertValidRs256AppCheckJwt(
          logOpByMessage(lateOps, 'after-activate').appCheckToken,
          adminAppCheck,
          APP_ID_LATE,
        );

        // registerWith(appCheck: root) scopes delegates per app; explicit unactivated suppresses.
        const rootSecOps = opsFor(primary.opsByAppId, 'fl-sec-ac-root-sec');
        for (const msg of ['root-sec-unact-root', 'root-sec-act-root', 'cross-self']) {
          await assertValidRs256AppCheckJwt(
            logOpByMessage(rootSecOps, msg).appCheckToken,
            adminAppCheck,
            APP_ID_ROOT_SECONDARY,
          );
        }
        expect(
          Object.hasOwn(logOpByMessage(rootSecOps, 'explicit-unact-override'), 'appCheckToken'),
        ).toBe(false);

        // Borrowed bridge attaches while active, omits after App Check delegate disposal.
        const borrowedOps = opsFor(primary.opsByAppId, 'fl-sec-ac-borrowed');
        for (const msg of ['borrowed-bridge', 'borrowed-delegate-bridge']) {
          await assertValidRs256AppCheckJwt(
            logOpByMessage(borrowedOps, msg).appCheckToken,
            adminAppCheck,
            APP_ID_BORROWED,
          );
        }
        expect(
          Object.hasOwn(logOpByMessage(borrowedOps, 'after-appcheck-dispose'), 'appCheckToken'),
        ).toBe(false);

        // Custom non-Pyric global FirebaseAppCheckPlatform attaches its token.
        const customOps = opsFor(primary.opsByAppId, 'fl-sec-ac-custom');
        await assertValidRs256AppCheckJwt(
          logOpByMessage(customOps, 'custom-global').appCheckToken,
          adminAppCheck,
          APP_ID_CUSTOM,
        );

        // Unactivated, cross-app, throttled, blank/whitespace, and MethodChannel omit appCheckToken.
        const expectedUnattachedCounts: ReadonlyArray<readonly [string, number]> = [
          ['fl-sec-ac-unactivated', 4],
          ['fl-sec-ac-root-unact', 2],
          ['fl-sec-ac-cross-unact', 1],
          ['fl-sec-ac-throttled', 1],
          ['fl-sec-ac-blank', 5],
          ['fl-sec-ac-method-channel', 1],
        ];
        for (const [appId, expectedCount] of expectedUnattachedCounts) {
          const ops = opsFor(primary.opsByAppId, appId);
          expect(ops, appId).toHaveLength(expectedCount);
          for (const op of ops) {
            expect(Object.hasOwn(op, 'appCheckToken'), `${appId}:${String(op.message)}`).toBe(
              false,
            );
          }
        }

        // No minted App Check JWT leaked into stored CrashlyticsBroker state.
        inspectClient = await openAttachedCrashlyticsSocket(primaryHost.wsUrl);
        const storedDefault = await inspectClient.sendOp({ method: 'crashlytics.getState' });
        const storedSecondary = await inspectClient.sendOp({
          method: 'crashlytics.getState',
          appId: 'fl-sec-ac-secondary',
        });
        const serialized = JSON.stringify([storedDefault.value, storedSecondary.value]);
        expect(primary.mintedTokens.length).toBeGreaterThan(0);
        for (const minted of primary.mintedTokens) {
          expect(serialized).not.toContain(minted);
        }
      } finally {
        await inspectClient?.close();
        await deleteApp(adminApp);
        verifySandbox.dispose();
        await unhealthyHost.close();
        await liveHost.close();
        await primaryHost.close();
      }
    },
    180_000,
  );
});
