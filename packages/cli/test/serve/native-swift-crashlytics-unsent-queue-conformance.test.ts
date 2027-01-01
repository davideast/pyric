/**
 * Live-host conformance suite for `crashlytics-swift` Unsent Report Queue, Flush & State Inspection:
 * - `crashlytics-swift#unsent-reports-check-update-send-and-delete`
 * - `crashlytics-swift#flush-and-state-snapshot`
 * - `crashlytics-swift#completion-handler-overloads-and-nullable-reset`
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { initializeSandbox } from 'pyric/sandbox';
import { deleteApp, initializeApp } from 'pyric-admin/app';
import { getAppCheck } from 'pyric-admin/app-check';
import { isLoopbackHostHeader } from '../../src/serve/guard-policy.js';
import {
  openAttachedSwiftSocket,
  REPO_ROOT,
  startErrorRecordingLiveHost,
  SWIFT_CLIENT_DIR,
} from './native-swift-crashlytics-error-recording-fixture.ts';
import {
  SWIFT_LIVE_HOST_SCRATCH_SUBPATH,
  SWIFT_LIVE_HOST_TEST_TIMEOUT_MS,
  SWIFT_TEST_TIMEOUT_MS,
  buildSwiftLiveHostTests,
  collectProcessEnv,
  formatSubprocessFailure,
  probeSwiftLiveToolchain,
  runManagedSubprocess,
} from './swift-live-host-subprocess.ts';

const PROJECT_ID = 'demo-swift-crashlytics-unsent';
const IOS_APP_ID = '1:888888888888:ios:swiftcrashunsent01';
const PROJECT_KEY = 'swift-crashlytics-unsent-queue-host';

const APP_PRIMARY = 'swift-unsent-primary';
const APP_SIBLING_PERSIST = 'swift-unsent-sibling-persist';
const APP_SEEDED_ORDER = 'swift-unsent-seeded-order';
const APP_SEEDED_SNAPSHOT = 'swift-unsent-seeded-snapshot';
const APP_EMPTY_READONLY = 'swift-unsent-empty-readonly';
const APP_FLUSH_FIFO = 'swift-unsent-flush-fifo';
const APP_CALLBACKS_FIFO = 'swift-unsent-callbacks-fifo';
const APP_RESET_PRIMARY = 'swift-unsent-reset-primary';
const APP_RESET_SIBLING = 'swift-unsent-reset-sibling';
const APP_RESET_EMPTY = 'swift-unsent-reset-empty';

const SWIFT_TOOLCHAIN = probeSwiftLiveToolchain();

interface WireReport {
  reportId: string;
  message: string;
  fatal: boolean;
  flushed: boolean;
  userId: string | null;
  customKeys: Record<string, unknown>;
  breadcrumbs: Array<{ message: string; timestampMs: number; attributes?: Record<string, unknown> }>;
}

interface WireState {
  collectionEnabled: boolean;
  userId: string | null;
  customKeys: Record<string, unknown>;
  logs: Array<{ message: string }>;
  reports: WireReport[];
  unsentReports: WireReport[];
}

function assertOkState(res: { ok: boolean; value?: unknown }): WireState {
  expect(res.ok).toBe(true);
  if (!res.ok) {
    throw new Error('Expected crashlytics.getState to succeed');
  }
  return res.value as WireState;
}

type AttachedSocket = Awaited<ReturnType<typeof openAttachedSwiftSocket>>;

async function sendOk(client: AttachedSocket, op: Record<string, unknown>): Promise<unknown> {
  const res = await client.sendOp(op);
  expect(res.ok).toBe(true);
  return res.value;
}

async function seedSwiftHostFixtures(bridgeUrl: string): Promise<void> {
  const seeder = await openAttachedSwiftSocket(bridgeUrl);
  try {
    await sendOk(seeder, {
      method: 'crashlytics.setCollectionEnabled',
      appId: APP_SEEDED_ORDER,
      enabled: false,
    });
    const seededUnsent: ReadonlyArray<{ message: string; timestampMs: number; fatal: boolean }> = [
      { message: 'oldest', timestampMs: 1_700_000_001_000, fatal: false },
      { message: 'tie-first', timestampMs: 1_700_000_005_000, fatal: false },
      { message: 'tie-second', timestampMs: 1_700_000_005_000, fatal: true },
      { message: 'backdated', timestampMs: 1_700_000_002_000, fatal: false },
    ];
    for (const item of seededUnsent) {
      await sendOk(seeder, {
        method: 'crashlytics.recordError',
        appId: APP_SEEDED_ORDER,
        name: 'SeededUnsent',
        message: item.message,
        timestampMs: item.timestampMs,
        fatal: item.fatal,
        deferred: true,
        sdkPlatform: 'ios',
      });
    }
    await sendOk(seeder, {
      method: 'crashlytics.setUserId',
      appId: APP_SEEDED_SNAPSHOT,
      userId: 'user-seeded',
    });
    await sendOk(seeder, {
      method: 'crashlytics.log',
      appId: APP_SEEDED_SNAPSHOT,
      message: 'seeded-log',
      timestampMs: 1_700_000_010_250,
      attributes: { route: 'items/item-1', step: 3, ok: true, ratio: 0.5, omitted: null },
    });
    await sendOk(seeder, {
      method: 'crashlytics.recordError',
      appId: APP_SEEDED_SNAPSHOT,
      name: 'Error',
      message: 'seeded',
      code: 'E_ITEM',
      cause: 'Error: root',
      stack: 'Error: seeded\n  at run (app.js:1:1)',
      appVersion: '3.4.5',
      region: 'europe-west1',
      sdkPlatform: 'web',
      fatal: false,
      timestampMs: 1_700_000_010_500,
      attributes: { scope: 'docs/doc-1', cleared: null },
      breadcrumbs: [
        { message: 'seeded-crumb', timestampMs: 1_700_000_010_200, attributes: { idx: 1, empty: null } },
      ],
    });
  } finally {
    await seeder.close();
  }
}

describe('native Swift Crashlytics unsent-queue, flush, and state live-host conformance', () => {
  test('scopes reportId annotations to pending unsent reports, validates wire fields, and persists resets across restart', async () => {
    const host = await startErrorRecordingLiveHost({ projectId: PROJECT_ID, projectKey: PROJECT_KEY });
    const backend = host.backend;
    let client: Awaited<ReturnType<typeof openAttachedSwiftSocket>> | undefined;
    let targetId = '';
    try {
      client = await openAttachedSwiftSocket(host.bridgeUrl);

      // Empty-app read/no-op calls and unmatched reportId writes must not create an app entry.
      await sendOk(client, { method: 'crashlytics.getState', appId: 'empty-app' });
      expect(await sendOk(client, { method: 'crashlytics.checkForUnsentReports', appId: 'empty-app' }))
        .toEqual({ hasUnsentReports: false, count: 0 });
      expect(await sendOk(client, { method: 'crashlytics.flush', appId: 'empty-app' }))
        .toEqual({ flushedCount: 0 });
      expect(await sendOk(client, { method: 'crashlytics.sendUnsentReports', appId: 'empty-app' }))
        .toEqual({ sentCount: 0 });
      expect(await sendOk(client, { method: 'crashlytics.deleteUnsentReports', appId: 'empty-app' }))
        .toEqual({ deletedCount: 0 });
      const missingLog = await sendOk(client, {
        method: 'crashlytics.log', appId: 'empty-app', message: 'missing', reportId: 'crash-999',
      });
      expect(missingLog).toEqual({ logged: false, logCount: 0 });
      const listEmpty = await host.runMethod('crashlytics.list', {});
      expect(listEmpty.ok).toBe(true);
      expect((listEmpty.data as { apps: unknown[] }).apps).toEqual([]);

      // Queue two unsent reports and annotate only the second.
      await sendOk(client, { method: 'crashlytics.setUserId', appId: 'items-app', userId: 'user-1' });
      await sendOk(client, {
        method: 'crashlytics.setCustomKeys', appId: 'items-app', keys: { scope: 'items/item-1', drop: 'old' },
      });
      await sendOk(client, { method: 'crashlytics.setCollectionEnabled', appId: 'items-app', enabled: false });
      await sendOk(client, {
        method: 'crashlytics.recordError', appId: 'items-app', message: 'older', sdkPlatform: 'ios',
      });
      const targetVal = await sendOk(client, {
        method: 'crashlytics.recordError', appId: 'items-app', message: 'target', fatal: true, sdkPlatform: 'ios',
      });
      targetId = (targetVal as { reportId: string }).reportId;

      const scopedLog = await sendOk(client, {
        method: 'crashlytics.log', appId: 'items-app', message: 'post-crash',
        timestampMs: 1_700_000_000_123, reportId: targetId,
      });
      expect(scopedLog).toEqual({ logged: true, logCount: 1 });
      await sendOk(client, {
        method: 'crashlytics.setUserId', appId: 'items-app', userId: 'user-2', reportId: targetId,
      });
      await sendOk(client, {
        method: 'crashlytics.setCustomKeys',
        appId: 'items-app',
        keys: { drop: null, ['__proto__']: 'proto-v', constructor: 'ctor-v', toString: 'str-v' },
        reportId: targetId,
      });

      // setCollectionEnabled(null) and omitted enabled reset to true without promoting unsentReports.
      expect(await sendOk(client, { method: 'crashlytics.setCollectionEnabled', appId: 'items-app', enabled: null }))
        .toEqual({ enabled: true });
      await sendOk(client, {
        method: 'crashlytics.recordError', appId: 'items-app', message: 'active-after-reset', sdkPlatform: 'ios',
      });
      expect(await sendOk(client, { method: 'crashlytics.flush', appId: 'items-app' })).toEqual({ flushedCount: 1 });
      expect(await sendOk(client, { method: 'crashlytics.flush', appId: 'items-app' })).toEqual({ flushedCount: 0 });

      // Empty app toggled false -> omitted enabled (null reset) persists true across restart.
      await sendOk(client, { method: 'crashlytics.setCollectionEnabled', appId: 'docs-app', enabled: false });
      expect(await sendOk(client, { method: 'crashlytics.setCollectionEnabled', appId: 'docs-app' }))
        .toEqual({ enabled: true });

      // Inbound validation rejects malformed reportId and setCollectionEnabled.enabled.
      for (const badReportId of ['', 123, null]) {
        const badOps = [
          { method: 'crashlytics.log', appId: 'items-app', message: 'x', reportId: badReportId },
          { method: 'crashlytics.setUserId', appId: 'items-app', userId: 'u', reportId: badReportId },
          { method: 'crashlytics.setCustomKeys', appId: 'items-app', keys: { k: 'v' }, reportId: badReportId },
        ];
        for (const badOp of badOps) {
          const res = await client.sendOp(badOp);
          expect(res.ok).toBe(false);
          expect(res.error?.code).toBe('invalid-argument');
        }
      }
      for (const badEnabled of ['true', 0, {}]) {
        const res = await client.sendOp({
          method: 'crashlytics.setCollectionEnabled', appId: 'items-app', enabled: badEnabled,
        });
        expect(res.ok).toBe(false);
        expect(res.error?.code).toBe('invalid-argument');
      }
    } finally {
      await client?.close();
      await host.close();
    }

    const restarted = await startErrorRecordingLiveHost({
      backend,
      projectId: PROJECT_ID,
      projectKey: PROJECT_KEY,
    });
    let restartedClient: Awaited<ReturnType<typeof openAttachedSwiftSocket>> | undefined;
    try {
      restartedClient = await openAttachedSwiftSocket(restarted.bridgeUrl);
      const items = assertOkState(
        await restartedClient.sendOp({ method: 'crashlytics.getState', appId: 'items-app' }),
      );
      expect(items.collectionEnabled).toBe(true);
      expect(items.userId).toBe('user-1');
      expect(items.logs).toEqual([]);
      expect(items.customKeys).toEqual({ scope: 'items/item-1', drop: 'old' });
      expect(items.reports.map((r) => [r.message, r.flushed])).toEqual([['active-after-reset', true]]);
      expect(items.unsentReports).toHaveLength(2);
      expect(items.unsentReports[0]?.userId).toBe('user-1');
      const persisted = items.unsentReports[1]!;
      expect(persisted.reportId).toBe(targetId);
      expect(persisted.flushed).toBe(false);
      expect(persisted.userId).toBe('user-2');
      expect(persisted.breadcrumbs.map((b) => b.message)).toEqual(['post-crash']);
      expect(Object.getPrototypeOf(persisted.customKeys)).toBe(Object.prototype);
      expect(Object.hasOwn(persisted.customKeys, 'drop')).toBe(false);
      expect(persisted.customKeys['__proto__']).toBe('proto-v');
      expect(Object.getOwnPropertyDescriptor(persisted.customKeys, 'constructor')?.value).toBe('ctor-v');
      expect(Object.getOwnPropertyDescriptor(persisted.customKeys, 'toString')?.value).toBe('str-v');

      expect(
        (await restartedClient.sendOp({ method: 'crashlytics.sendUnsentReports', appId: 'items-app' })).value,
      ).toEqual({ sentCount: 2 });
      expect(
        (
          await restartedClient.sendOp({
            method: 'crashlytics.log',
            appId: 'items-app',
            message: 'late',
            reportId: targetId,
          })
        ).value,
      ).toEqual({ logged: false, logCount: 0 });

      const docs = assertOkState(
        await restartedClient.sendOp({ method: 'crashlytics.getState', appId: 'docs-app' }),
      );
      expect(docs.collectionEnabled).toBe(true);
    } finally {
      await restartedClient?.close();
      await restarted.close();
    }
  });

  test.skipIf(SWIFT_TOOLCHAIN.skip)(
    'runs CrashlyticsUnsentQueueLiveHostTests against live HostedRuntime and verifies wire frames, replies, and persistence',
    async () => {
      if (SWIFT_TOOLCHAIN.swiftBinary === null) {
        throw new Error('PYRIC_REQUIRE_SWIFT_LIVE=1 requires a runnable swift test toolchain.');
      }
      const swiftScratchDir = join(SWIFT_CLIENT_DIR, SWIFT_LIVE_HOST_SCRATCH_SUBPATH);
      const baseEnv = collectProcessEnv();
      const buildRun = await buildSwiftLiveHostTests({
        swiftBinary: SWIFT_TOOLCHAIN.swiftBinary,
        repoRoot: REPO_ROOT,
        swiftPackageDir: SWIFT_CLIENT_DIR,
        swiftScratchDir,
        env: baseEnv,
      });
      const buildDetails = formatSubprocessFailure('build', buildRun.attempt, buildRun.result);
      expect(buildRun.result.timedOut, buildDetails).toBe(false);
      expect(buildRun.result.exitCode, buildDetails).toBe(0);

      const host = await startErrorRecordingLiveHost({ projectId: PROJECT_ID, projectKey: PROJECT_KEY });
      const refusalHost = await startErrorRecordingLiveHost({
        projectId: PROJECT_ID,
        projectKey: `${PROJECT_KEY}-refusal`,
        refuseOwnWrites: true,
      });
      const backend = host.backend;
      const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
      const adminApp = initializeApp(
        { sandbox: verifySandbox, projectId: PROJECT_ID },
        `swift-crashlytics-unsent-verify-${Date.now()}`,
      );
      try {
        await seedSwiftHostFixtures(host.bridgeUrl);
        host.resetTraffic();

        const childEnv: Record<string, string> = {
          ...baseEnv,
          PYRIC_LIVE_CRASHLYTICS_UNSENT_QUEUE_URL: host.bridgeUrl,
          PYRIC_LIVE_CRASHLYTICS_UNSENT_REFUSAL_URL: refusalHost.bridgeUrl,
          PYRIC_REQUIRE_CRASHLYTICS_UNSENT_QUEUE_LIVE: '1',
          PYRIC_LIVE_PROJECT_ID: PROJECT_ID,
          PYRIC_LIVE_IOS_APP_ID: IOS_APP_ID,
        };
        delete childEnv.PYRIC_LIVE_CRASHLYTICS_BRIDGE_URL;
        delete childEnv.PYRIC_REQUIRE_CRASHLYTICS_LIVE;
        delete childEnv.PYRIC_LIVE_CRASHLYTICS_ERROR_RECORDING_URL;
        delete childEnv.PYRIC_REQUIRE_CRASHLYTICS_ERROR_RECORDING_LIVE;

        const testResult = await runManagedSubprocess({
          command: SWIFT_TOOLCHAIN.swiftBinary,
          args: [
            'test',
            '--skip-build',
            '--disable-xctest',
            '--disable-index-store',
            '-Xswiftc',
            '-gnone',
            '--no-parallel',
            '--package-path',
            SWIFT_CLIENT_DIR,
            '--scratch-path',
            swiftScratchDir,
            '--filter',
            'CrashlyticsUnsentQueueLiveHostTests',
          ],
          cwd: REPO_ROOT,
          env: childEnv,
          timeoutMs: SWIFT_TEST_TIMEOUT_MS,
        });
        const combined = `${testResult.stdout}\n${testResult.stderr}`;
        const testDetails = formatSubprocessFailure('test', 1, testResult);
        expect(testResult.timedOut, testDetails).toBe(false);
        expect(testResult.exitCode, testDetails).toBe(0);
        expect(combined, testDetails).not.toContain('with 0 tests');
        for (const marker of [
          'PYRIC_SWIFT_CRASHLYTICS_UNSENT_LIFECYCLE_VERIFIED=1',
          'PYRIC_SWIFT_CRASHLYTICS_UNSENT_NEWEST_AND_RACE_VERIFIED=1',
          'PYRIC_SWIFT_CRASHLYTICS_FLUSH_AND_STATE_VERIFIED=1',
          'PYRIC_SWIFT_CRASHLYTICS_COMPLETION_HANDLERS_VERIFIED=1',
          'PYRIC_SWIFT_CRASHLYTICS_NULLABLE_RESET_VERIFIED=1',
        ]) {
          expect(combined, testDetails).toContain(marker);
        }

        expect(host.traffic.protocolErrorCloses).toEqual([]);
        expect(host.traffic.failedCrashlyticsOps).toEqual([]);
        expect(host.traffic.heldOpCount).toBe(3);
        expect(host.traffic.observedHostHeaders.length).toBeGreaterThan(0);
        for (const hostHeader of host.traffic.observedHostHeaders) {
          expect(isLoopbackHostHeader(hostHeader)).toBe(true);
        }

        // Primary unsent ops: no empty setCustomKeys, reportId-scoped logs include 2 late no-ops.
        const primaryOps = host.traffic.opsByAppId.get(APP_PRIMARY) ?? [];
        const primaryKeyOps = primaryOps.filter((op) => op.method === 'crashlytics.setCustomKeys');
        for (const op of primaryKeyOps) {
          expect(Object.keys(op.keys as Record<string, unknown>).length).toBeGreaterThan(0);
        }
        const primaryReplies = host.traffic.repliesByAppId.get(APP_PRIMARY) ?? [];
        expect(
          primaryReplies.filter((r) => r.method === 'crashlytics.sendUnsentReports').map((r) => r.value),
        ).toEqual([{ sentCount: 0 }, { sentCount: 2 }]);
        expect(
          primaryReplies.filter((r) => r.method === 'crashlytics.deleteUnsentReports').map((r) => r.value),
        ).toEqual([{ deletedCount: 0 }, { deletedCount: 1 }]);
        expect(
          primaryReplies.filter((r) => r.method === 'crashlytics.log').map((r) => r.value),
        ).toEqual([
          { logged: true, logCount: 1 },
          { logged: true, logCount: 2 },
          { logged: true, logCount: 3 },
          { logged: true, logCount: 4 },
          { logged: false, logCount: 0 },
          { logged: false, logCount: 0 },
        ]);

        // Flush FIFO order, exact flushedCount replies, and RS256 App Check token verification.
        expect(host.traffic.methodsByAppId.get(APP_FLUSH_FIFO)).toEqual([
          'crashlytics.setUserId',
          'crashlytics.setCustomKeys',
          'crashlytics.log',
          'crashlytics.recordError',
          'crashlytics.setCollectionEnabled',
          'crashlytics.recordError',
          'crashlytics.flush',
          'crashlytics.flush',
          'crashlytics.getState',
          'crashlytics.setUserId',
          'crashlytics.getState',
        ]);
        const flushReplies = (host.traffic.repliesByAppId.get(APP_FLUSH_FIFO) ?? [])
          .filter((r) => r.method === 'crashlytics.flush')
          .map((r) => r.value);
        expect(flushReplies).toEqual([{ flushedCount: 1 }, { flushedCount: 0 }]);
        const adminAppCheck = getAppCheck(adminApp);
        for (const op of host.traffic.opsByAppId.get(APP_FLUSH_FIFO) ?? []) {
          expect(typeof op.appCheckToken).toBe('string');
          const verified = await adminAppCheck.verifyToken(String(op.appCheckToken));
          expect(verified.appId).toBe(IOS_APP_ID);
          expect(verified.token.aud).toContain(`projects/${PROJECT_ID}`);
        }

        // Exact synchronous FIFO wire order for completion-handler interleaving.
        expect(host.traffic.methodsByAppId.get(APP_CALLBACKS_FIFO)).toEqual([
          'crashlytics.setCollectionEnabled',
          'crashlytics.recordError',
          'crashlytics.checkForUnsentReports',
          'crashlytics.checkForUnsentReports',
          'crashlytics.getState',
          'crashlytics.recordError',
          'crashlytics.checkForUnsentReports',
          'crashlytics.getState',
          'crashlytics.deleteUnsentReports',
          'crashlytics.checkForUnsentReports',
          'crashlytics.setCollectionEnabled',
          'crashlytics.recordError',
          'crashlytics.flush',
          'crashlytics.recordError',
          'crashlytics.getState',
          'crashlytics.log',
          'crashlytics.flush',
          'crashlytics.setCollectionEnabled',
          'crashlytics.recordError',
          'crashlytics.checkForUnsentReports',
          'crashlytics.flush',
        ]);

        // Explicit wire enabled: null (never omitted) and deferred routing.
        const resetOps = (host.traffic.opsByAppId.get(APP_RESET_PRIMARY) ?? []).filter(
          (op) => op.method === 'crashlytics.setCollectionEnabled',
        );
        expect(resetOps.every((op) => Object.hasOwn(op, 'enabled'))).toBe(true);
        expect(resetOps.map((op) => op.enabled)).toEqual([false, null, false, true, false, null]);
        const resetRecords = (host.traffic.opsByAppId.get(APP_RESET_PRIMARY) ?? []).filter(
          (op) => op.method === 'crashlytics.recordError',
        );
        expect(resetRecords[0]?.deferred).toBe(true);
        expect(Object.hasOwn(resetRecords[1]!, 'deferred')).toBe(false);
        const siblingResetOps = (host.traffic.opsByAppId.get(APP_RESET_SIBLING) ?? []).filter(
          (op) => op.method === 'crashlytics.setCollectionEnabled',
        );
        expect(siblingResetOps.map((op) => op.enabled)).toEqual([false]);

        for (const plistApp of ['swift-unsent-plist-false', 'swift-unsent-plist-no-str']) {
          const ops = host.traffic.opsByAppId.get(plistApp) ?? [];
          const toggles = ops.filter((op) => op.method === 'crashlytics.setCollectionEnabled');
          expect(toggles.every((op) => Object.hasOwn(op, 'enabled'))).toBe(true);
          expect(toggles.map((op) => op.enabled)).toEqual([true, null]);
          const records = ops.filter((op) => op.method === 'crashlytics.recordError');
          expect(records).toHaveLength(3);
          expect(records[0]?.deferred).toBe(true);
          expect(Object.hasOwn(records[1]!, 'deferred')).toBe(false);
          expect(records[2]?.deferred).toBe(true);
        }

        // Read-only empty app never created a broker entry; inspect shows annotated promoted report.
        const listRes = await host.runMethod('crashlytics.list', {});
        expect(listRes.ok).toBe(true);
        const listedIds = (listRes.data as { apps: Array<{ appId: string }> }).apps.map((a) => a.appId);
        expect(listedIds).not.toContain(APP_EMPTY_READONLY);

        const inspectRes = await host.runMethod('crashlytics.inspect', {
          appId: APP_PRIMARY,
          fatalOnly: true,
          platform: 'ios',
        });
        expect(inspectRes.ok, inspectRes.summary).toBe(true);
        const inspected = (inspectRes.data as { reports: WireReport[] }).reports;
        expect(inspected).toHaveLength(1);
        expect(inspected[0]?.userId).toBe('user-2');
        expect(inspected[0]?.customKeys.status).toBe('approved');
        expect(inspected[0]?.breadcrumbs).toHaveLength(4);

        // Refusal host refused the two flush ops with PYRIC_LIVE_REFUSED and nothing else.
        expect(refusalHost.traffic.failedCrashlyticsOps.map((f) => f.method)).toEqual([
          'crashlytics.flush',
          'crashlytics.flush',
        ]);
      } finally {
        await deleteApp(adminApp);
        verifySandbox.dispose();
        await refusalHost.close();
        await host.close();
      }

      // Restart HostedRuntime on the same backend to verify annotated unsent report & nil reset persist.
      const restarted = await startErrorRecordingLiveHost({
        backend,
        projectId: PROJECT_ID,
        projectKey: PROJECT_KEY,
      });
      let restartedClient: Awaited<ReturnType<typeof openAttachedSwiftSocket>> | undefined;
      try {
        restartedClient = await openAttachedSwiftSocket(restarted.bridgeUrl);
        const sibling = assertOkState(
          await restartedClient.sendOp({ method: 'crashlytics.getState', appId: APP_SIBLING_PERSIST }),
        );
        expect(sibling.userId).toBe('user-sibling');
        expect(sibling.unsentReports).toHaveLength(1);
        expect(sibling.unsentReports[0]?.userId).toBe('user-sibling-annotated');
        expect(sibling.unsentReports[0]?.customKeys).toEqual({ target: 'docs/doc-9' });
        expect(sibling.unsentReports[0]?.breadcrumbs.map((b) => b.message)).toEqual([
          'sibling-post-crash',
        ]);

        const emptyReset = assertOkState(
          await restartedClient.sendOp({ method: 'crashlytics.getState', appId: APP_RESET_EMPTY }),
        );
        expect(emptyReset.collectionEnabled).toBe(true);
        const resetSibling = assertOkState(
          await restartedClient.sendOp({ method: 'crashlytics.getState', appId: APP_RESET_SIBLING }),
        );
        expect(resetSibling.collectionEnabled).toBe(false);
      } finally {
        await restartedClient?.close();
        await restarted.close();
      }
    },
    SWIFT_LIVE_HOST_TEST_TIMEOUT_MS,
  );
});
