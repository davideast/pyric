import { afterEach, describe, expect, test } from 'bun:test';
import { deleteApp, getApps, initializeApp } from '../../src/app/index.js';
import { bindAppRegistrySandbox, resetAppRegistryForTests } from '../../src/app/internal.js';
import { getCrashlytics } from '../../src/crashlytics/index.js';
import {
  getCrashlyticsBroker,
  MAX_CRASHLYTICS_LOGS,
  MAX_CRASHLYTICS_REPORTS,
} from '../../src/crashlytics/internal.js';
import { initializeSandbox, type ServiceMutationEventOf } from '../../src/sandbox/index.js';

afterEach(async () => {
  for (const app of [...getApps()]) {
    await deleteApp(app).catch(() => undefined);
  }
  resetAppRegistryForTests();
});

function crashlyticsMutations(
  sandbox: ReturnType<typeof initializeSandbox>,
): Array<ServiceMutationEventOf<'crashlytics'>> {
  return sandbox
    .history()
    .filter(
      (event): event is ServiceMutationEventOf<'crashlytics'> =>
        event.kind === 'service_mutation' && event.service === 'crashlytics',
    );
}

describe('CrashlyticsBroker observability, events, and per-app clearing', () => {
  test('listApps returns sorted per-app summaries with caps and emits no events', () => {
    const sandbox = initializeSandbox();
    try {
      const broker = getCrashlyticsBroker(sandbox);
      expect(broker.listApps()).toEqual([]);

      broker.log({ appId: 'app-b', message: 'boot', timestampMs: 100 });
      broker.recordError({
        appId: 'app-b',
        name: 'TypeError',
        message: 'bad-prop',
        fatal: true,
        appVersion: '1.2.0',
        region: 'us-east1',
        timestampMs: 200,
      });
      broker.setUserId('app-b', 'user-1');
      broker.setCustomKeys('app-b', { plan: 'pro', tier: 2 });

      broker.setCollectionEnabled('app-a', false);
      broker.recordError({
        appId: 'app-a',
        message: 'deferred-err',
        timestampMs: 350,
      });

      const countBeforeReads = crashlyticsMutations(sandbox).length;
      const apps = broker.listApps();
      broker.getState('app-b');
      broker.checkForUnsentReports('app-a');
      broker.snapshot();
      expect(crashlyticsMutations(sandbox).length).toBe(countBeforeReads);

      expect(apps).toEqual([
        {
          appId: 'app-a',
          appVersion: null,
          region: null,
          collectionEnabled: false,
          userId: null,
          customKeyCount: 0,
          reportCount: 0,
          fatalCount: 0,
          unsentCount: 1,
          logCount: 0,
          latestReportAtMs: 350,
          reportsCap: MAX_CRASHLYTICS_REPORTS,
          logsCap: MAX_CRASHLYTICS_LOGS,
        },
        {
          appId: 'app-b',
          appVersion: '1.2.0',
          region: 'us-east1',
          collectionEnabled: true,
          userId: 'user-1',
          customKeyCount: 2,
          reportCount: 1,
          fatalCount: 1,
          unsentCount: 0,
          logCount: 1,
          latestReportAtMs: 200,
          reportsCap: MAX_CRASHLYTICS_REPORTS,
          logsCap: MAX_CRASHLYTICS_LOGS,
        },
      ]);
    } finally {
      sandbox.dispose();
    }
  });

  test('clearApp isolates per-app state across reports, logs, and all scopes', () => {
    const sandbox = initializeSandbox();
    try {
      const broker = getCrashlyticsBroker(sandbox);
      let notifications = 0;
      broker.onChange(() => {
        notifications += 1;
      });

      broker.log({ appId: 'app-1', message: 'log-1' });
      broker.recordError({
        appId: 'app-1',
        message: 'err-1',
        fatal: true,
        appVersion: '2.0.0',
        region: 'global',
      });
      broker.recordError({ appId: 'app-1', message: 'unsent-1', deferred: true });

      broker.log({ appId: 'app-2', message: 'log-2' });
      broker.recordError({ appId: 'app-2', message: 'err-2' });

      const notifyBefore = notifications;
      expect(broker.clearApp('app-1', 'logs')).toEqual({
        appIds: ['app-1'],
        clearedReports: 0,
        clearedUnsentReports: 0,
        clearedLogs: 1,
      });
      expect(notifications).toBe(notifyBefore + 1);
      expect(broker.getState('app-1').logs).toHaveLength(0);
      expect(broker.getState('app-1').reports).toHaveLength(1);
      expect(broker.getState('app-1').unsentReports).toHaveLength(1);
      expect(broker.getState('app-2').logs).toHaveLength(1);

      expect(broker.clearApp('app-1', 'reports')).toEqual({
        appIds: ['app-1'],
        clearedReports: 1,
        clearedUnsentReports: 1,
        clearedLogs: 0,
      });
      const app1After = broker.getState('app-1');
      expect(app1After.reports).toHaveLength(0);
      expect(app1After.unsentReports).toHaveLength(0);
      expect(app1After.didCrashOnPreviousExecution).toBe(false);
      // Preserves non-default appVersion/region configuration.
      expect(app1After.appVersion).toBe('2.0.0');
      expect(app1After.region).toBe('global');

      // Re-clearing already empty configured app is a no-op with no extra notification/event.
      const eventsBeforeNoop = crashlyticsMutations(sandbox).length;
      const notifyBeforeNoop = notifications;
      expect(broker.clearApp('app-1', 'all')).toEqual({
        appIds: [],
        clearedReports: 0,
        clearedUnsentReports: 0,
        clearedLogs: 0,
      });
      expect(notifications).toBe(notifyBeforeNoop);
      expect(crashlyticsMutations(sandbox).length).toBe(eventsBeforeNoop);

      // Clearing default-config app with scope 'all' removes the empty entry.
      expect(broker.clearApp('app-2', 'all')).toEqual({
        appIds: ['app-2'],
        clearedReports: 1,
        clearedUnsentReports: 0,
        clearedLogs: 1,
      });
      expect(broker.listApps().map((entry) => entry.appId)).toEqual(['app-1']);

      // Unknown app returns zero counts and emits nothing.
      expect(broker.clearApp('missing-app')).toEqual({
        appIds: [],
        clearedReports: 0,
        clearedUnsentReports: 0,
        clearedLogs: 0,
      });
    } finally {
      sandbox.dispose();
    }
  });

  test('clearAll clears every app once and emits per-app app_cleared events', () => {
    const sandbox = initializeSandbox();
    try {
      const broker = getCrashlyticsBroker(sandbox);
      broker.recordError({ appId: 'app-z', message: 'z-err' });
      broker.log({ appId: 'app-a', message: 'a-log' });
      broker.recordError({ appId: 'app-a', message: 'a-unsent', deferred: true });

      const result = broker.clearAll('all');
      expect(result).toEqual({
        appIds: ['app-a', 'app-z'],
        clearedReports: 1,
        clearedUnsentReports: 1,
        clearedLogs: 1,
      });
      expect(broker.listApps()).toEqual([]);

      const clearedEvents = crashlyticsMutations(sandbox).filter((e) => e.op === 'app_cleared');
      expect(clearedEvents.map((e) => e.path)).toEqual(['app-a', 'app-z']);
    } finally {
      sandbox.dispose();
    }
  });

  test('clearApp and clearAll notify and emit app_cleared when resetting a lingering didCrashOnPreviousExecution flag', () => {
    const sandbox = initializeSandbox();
    try {
      const broker = getCrashlyticsBroker(sandbox);
      let notifications = 0;
      broker.onChange(() => {
        notifications += 1;
      });

      broker.setCollectionEnabled('items-app', false);
      broker.recordError({
        appId: 'items-app',
        name: 'DeferredFatal',
        message: 'queued fatal',
        fatal: true,
        deferred: true,
        sdkPlatform: 'ios',
      });
      broker.deleteUnsentReports('items-app');
      expect(broker.getState('items-app').didCrashOnPreviousExecution).toBe(true);

      const beforeLogs = notifications;
      expect(broker.clearApp('items-app', 'logs').appIds).toEqual([]);
      expect(notifications).toBe(beforeLogs);
      expect(broker.getState('items-app').didCrashOnPreviousExecution).toBe(true);

      expect(broker.clearApp('items-app', 'reports')).toEqual({
        appIds: ['items-app'],
        clearedReports: 0,
        clearedUnsentReports: 0,
        clearedLogs: 0,
      });
      expect(notifications).toBe(beforeLogs + 1);
      expect(broker.getState('items-app').didCrashOnPreviousExecution).toBe(false);

      // Second clear is a no-op once the flag is already false.
      expect(broker.clearApp('items-app', 'reports').appIds).toEqual([]);
      expect(notifications).toBe(beforeLogs + 1);

      broker.recordError({
        appId: 'docs-app',
        name: 'DeferredFatal',
        message: 'queued fatal',
        fatal: true,
        deferred: true,
        sdkPlatform: 'ios',
      });
      broker.deleteUnsentReports('docs-app');
      const beforeAll = notifications;
      expect(broker.clearAll('reports')).toEqual({
        appIds: ['docs-app'],
        clearedReports: 0,
        clearedUnsentReports: 0,
        clearedLogs: 0,
      });
      expect(notifications).toBe(beforeAll + 1);
      expect(broker.getState('docs-app').didCrashOnPreviousExecution).toBe(false);

      const clearedEvents = crashlyticsMutations(sandbox).filter((e) => e.op === 'app_cleared');
      expect(clearedEvents.map((e) => e.path)).toEqual(['items-app', 'docs-app']);
    } finally {
      sandbox.dispose();
    }
  });

  test('emits typed service_mutation events for every mutating broker operation', () => {
    const sandbox = initializeSandbox();
    try {
      const broker = getCrashlyticsBroker(sandbox);
      const appId = '1:500:web:events01';

      broker.log({ appId, message: 'hello' });
      broker.recordError({
        appId,
        name: 'RangeError',
        message: 'out-of-bounds',
        fatal: true,
        sdkPlatform: 'web',
        appVersion: '4.0.0',
      });
      broker.flush(appId);
      broker.flush(appId); // no-op: no second flush event
      broker.setUserId(appId, 'uid-9');
      broker.setCustomKeys(appId, { env: 'dev' });
      broker.setCollectionEnabled(appId, false);
      broker.recordError({ appId, message: 'deferred-send' });
      broker.sendUnsentReports(appId);
      broker.recordError({ appId, message: 'deferred-delete' });
      broker.deleteUnsentReports(appId);
      broker.clearApp(appId, 'all');

      const events = crashlyticsMutations(sandbox);
      expect(events.map((e) => e.op)).toEqual([
        'log_recorded',
        'error_recorded',
        'reports_flushed',
        'user_id_set',
        'custom_keys_set',
        'collection_enabled_changed',
        'error_recorded',
        'unsent_reports_sent',
        'error_recorded',
        'unsent_reports_deleted',
        'app_cleared',
      ]);
      expect(events.every((e) => e.path === appId)).toBe(true);
      expect(events[1]?.detail).toEqual({
        reportId: 'crash-1',
        name: 'RangeError',
        message: 'out-of-bounds',
        fatal: true,
        sdkPlatform: 'web',
        appVersion: '4.0.0',
        deferred: false,
      });
      expect(events[6]?.detail?.deferred).toBe(true);
    } finally {
      sandbox.dispose();
    }
  });

  test('window error events with missing or null error preserve filename:lineno:colno and strip listener frames', async () => {
    const windowListeners = new Map<string, Set<(ev: unknown) => void>>();
    const fakeWindow = {
      location: { pathname: '/' },
      addEventListener(type: string, fn: (ev: unknown) => void) {
        let bucket = windowListeners.get(type);
        if (bucket === undefined) {
          bucket = new Set();
          windowListeners.set(type, bucket);
        }
        bucket.add(fn);
      },
      removeEventListener(type: string, fn: (ev: unknown) => void) {
        windowListeners.get(type)?.delete(fn);
      },
    };
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals.window;
    globals.window = fakeWindow;

    const sandbox = initializeSandbox();
    bindAppRegistrySandbox(sandbox);
    try {
      const appId = '1:600:web:errorevent01';
      const app = initializeApp({ projectId: 'demo-error-event', appId }, 'error-event-app');
      getCrashlytics(app);

      const listeners = [...(windowListeners.get('error') ?? [])];
      for (const listener of listeners) {
        listener({
          error: undefined,
          message: 'String error with location',
          filename: 'https://example.test/assets/app.js',
          lineno: 42,
          colno: 17,
        });
        listener({
          error: null,
          message: 'Null error with line only',
          filename: 'https://example.test/assets/chunk.js',
          lineno: 88,
          colno: 0,
        });
        listener({
          error: null,
          message: 'Script error.',
        });
      }

      const reports = getCrashlyticsBroker(sandbox).getState(appId).reports;
      expect(reports).toHaveLength(3);
      expect(reports[0]?.stack).toBe(
        'Error: String error with location\n    at https://example.test/assets/app.js:42:17',
      );
      expect(reports[1]?.stack).toBe(
        'Error: Null error with line only\n    at https://example.test/assets/chunk.js:88',
      );
      expect(reports[2]?.stack).toBe('Error: Script error.');
      expect(reports[2]?.stack).not.toContain('onWindowError');
    } finally {
      if (prevWindow === undefined) {
        delete globals.window;
      } else {
        globals.window = prevWindow;
      }
      sandbox.dispose();
    }
  });

  test('reportId-scoped log, setUserId, and setCustomKeys annotate only the matching pending unsent report', () => {
    const sandbox = initializeSandbox();
    try {
      const broker = getCrashlyticsBroker(sandbox);
      let notifications = 0;
      broker.onChange(() => {
        notifications += 1;
      });

      // Unknown app with reportId is a strict no-op and must not allocate an app bucket.
      expect(broker.log({ appId: 'missing-app', message: 'noop', reportId: 'crash-99' })).toEqual({
        logged: false,
        logCount: 0,
      });
      expect(broker.setUserId('missing-app', 'user-x', 'crash-99')).toBeNull();
      expect(broker.setCustomKeys('missing-app', { scope: 'items/x' }, 'crash-99')).toBeNull();
      expect(broker.listApps()).toEqual([]);
      expect(notifications).toBe(0);
      expect(crashlyticsMutations(sandbox)).toEqual([]);

      const appId = 'items-app';
      broker.setUserId(appId, 'user-1');
      broker.setCustomKeys(appId, { scope: 'items/item-1', dropMe: 'old' });
      broker.log({ appId, message: 'session-log-1', timestampMs: 100 });
      const sent = broker.recordError({ appId, message: 'already-sent', sdkPlatform: 'ios' });

      broker.setCollectionEnabled(appId, false);
      const older = broker.recordError({ appId, message: 'unsent-older', sdkPlatform: 'ios' });
      const target = broker.recordError({
        appId,
        message: 'unsent-target',
        fatal: true,
        sdkPlatform: 'ios',
      });

      const notifyBefore = notifications;
      const eventsBefore = crashlyticsMutations(sandbox).length;

      expect(
        broker.log({
          appId,
          message: 'post-crash-note',
          attributes: { step: 2, ['__proto__']: 'attr-proto' },
          timestampMs: 250,
          reportId: target.reportId,
        }),
      ).toEqual({ logged: true, logCount: 2 });
      expect(broker.setUserId(appId, 'user-2', target.reportId)).toBeNull();
      expect(
        broker.setCustomKeys(
          appId,
          {
            dropMe: null,
            note: 'approved',
            ['__proto__']: 'proto-v',
            constructor: 'ctor-v',
            toString: 'str-v',
          },
          target.reportId,
        ),
      ).toBeNull();
      expect(notifications).toBe(notifyBefore + 3);

      const scopedEvents = crashlyticsMutations(sandbox).slice(eventsBefore);
      expect(scopedEvents.map((e) => [e.op, e.detail?.reportId])).toEqual([
        ['log_recorded', target.reportId],
        ['user_id_set', target.reportId],
        ['custom_keys_set', target.reportId],
      ]);

      // Session-level writes without reportId must still leave queued unsent reports untouched.
      broker.setUserId(appId, 'user-session-next');
      broker.setCustomKeys(appId, { scope: 'items/item-2' });

      const pending = broker.getState(appId);
      expect(pending.userId).toBe('user-session-next');
      expect(pending.customKeys).toEqual({ scope: 'items/item-2', dropMe: 'old' });
      expect(pending.logs.map((entry) => entry.message)).toEqual(['session-log-1']);
      expect(pending.evictedLogs).toBeUndefined();

      const olderReport = pending.unsentReports.find((r) => r.reportId === older.reportId)!;
      expect(olderReport.userId).toBe('user-1');
      expect(olderReport.customKeys).toEqual({ scope: 'items/item-1', dropMe: 'old' });
      expect(olderReport.breadcrumbs.map((b) => b.message)).toEqual(['session-log-1']);

      const targetReport = pending.unsentReports.find((r) => r.reportId === target.reportId)!;
      expect(targetReport.userId).toBe('user-2');
      expect(targetReport.breadcrumbs.map((b) => b.message)).toEqual([
        'session-log-1',
        'post-crash-note',
      ]);
      expect(Object.hasOwn(targetReport.breadcrumbs[1]?.attributes ?? {}, '__proto__')).toBe(true);
      expect(Object.getPrototypeOf(targetReport.customKeys)).toBe(Object.prototype);
      expect(Object.hasOwn(targetReport.customKeys, 'dropMe')).toBe(false);
      expect(targetReport.customKeys.note).toBe('approved');
      expect(targetReport.customKeys['__proto__']).toBe('proto-v');
      expect(Object.getOwnPropertyDescriptor(targetReport.customKeys, 'constructor')?.value).toBe('ctor-v');
      expect(Object.getOwnPropertyDescriptor(targetReport.customKeys, 'toString')?.value).toBe('str-v');

      // Deleting own prototype-named key and bounding report breadcrumbs by logsCap.
      broker.setCustomKeys(appId, { ['__proto__']: null }, target.reportId);
      broker.setRetention({ logsCap: 2 });
      expect(
        broker.log({ appId, message: 'post-crash-2', timestampMs: 300, reportId: target.reportId }),
      ).toEqual({ logged: true, logCount: 2 });
      expect(broker.getState(appId).evictedLogs).toBeUndefined();

      // Already-sent, empty, and unknown reportIds are no-ops.
      const noopNotify = notifications;
      const noopEvents = crashlyticsMutations(sandbox).length;
      for (const staleId of [sent.reportId, '', 'crash-missing']) {
        expect(broker.log({ appId, message: 'late', reportId: staleId })).toEqual({
          logged: false,
          logCount: 0,
        });
        broker.setUserId(appId, 'user-late', staleId);
        broker.setCustomKeys(appId, { late: true }, staleId);
      }
      expect(notifications).toBe(noopNotify);
      expect(crashlyticsMutations(sandbox).length).toBe(noopEvents);

      // Promote and verify annotations survive while post-send and post-delete writes are ignored.
      expect(broker.sendUnsentReports(appId)).toEqual({ sentCount: 2 });
      const postSendNotify = notifications;
      expect(broker.log({ appId, message: 'after-send', reportId: target.reportId })).toEqual({
        logged: false,
        logCount: 0,
      });
      broker.setUserId(appId, 'user-after-send', target.reportId);
      broker.setCustomKeys(appId, { afterSend: true }, target.reportId);
      expect(notifications).toBe(postSendNotify);

      const promoted = broker.getState(appId).reports.find((r) => r.reportId === target.reportId)!;
      expect(promoted.flushed).toBe(true);
      expect(promoted.userId).toBe('user-2');
      expect(Object.hasOwn(promoted.customKeys, '__proto__')).toBe(false);
      expect(Object.hasOwn(promoted.customKeys, 'afterSend')).toBe(false);
      expect(promoted.breadcrumbs.map((b) => b.message)).toEqual([
        'post-crash-note',
        'post-crash-2',
      ]);

      const discarded = broker.recordError({ appId, message: 'to-delete', sdkPlatform: 'ios' });
      expect(broker.deleteUnsentReports(appId)).toEqual({ deletedCount: 1 });
      const postDeleteNotify = notifications;
      expect(broker.log({ appId, message: 'after-del', reportId: discarded.reportId })).toEqual({
        logged: false,
        logCount: 0,
      });
      expect(notifications).toBe(postDeleteNotify);
    } finally {
      sandbox.dispose();
    }
  });
});
