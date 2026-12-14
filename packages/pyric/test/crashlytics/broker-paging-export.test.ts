import { describe, expect, test } from 'bun:test';
import {
  buildCrashlyticsExportAppBundle,
  buildCrashlyticsExportPayload,
  clampRetentionCap,
  filterCrashlyticsReports,
  getCrashlyticsBroker,
  MAX_CRASHLYTICS_LOGS,
  MAX_CRASHLYTICS_REPORTS,
  MAX_CRASHLYTICS_RETENTION_CAP,
  MIN_CRASHLYTICS_RETENTION_CAP,
  pageCrashlyticsApps,
  pageCrashlyticsLogs,
  pageCrashlyticsReports,
  parseCrashlyticsCursor,
} from '../../src/crashlytics/internal.js';
import { hasCrashlyticsSnapshotData, isCrashlyticsSnapshot } from '../../src/crashlytics/persistence.js';
import {
  applyFullState,
  captureFullState,
  diff,
  discard,
  fork,
  initializeSandbox,
  promote,
  type ServiceMutationEventOf,
} from '../../src/sandbox/index.js';

function crashlyticsEvents(
  sandbox: ReturnType<typeof initializeSandbox>,
): Array<ServiceMutationEventOf<'crashlytics'>> {
  return sandbox
    .history()
    .filter(
      (event): event is ServiceMutationEventOf<'crashlytics'> =>
        event.kind === 'service_mutation' && event.service === 'crashlytics',
    );
}

describe('CrashlyticsBroker bounded retention, cursor paging, search, and export', () => {
  test('clamps retention caps within [1..2048], trims oldest entries on shrink, and persists caps + evictions', () => {
    expect(clampRetentionCap(0, 256)).toBe(MIN_CRASHLYTICS_RETENTION_CAP);
    expect(clampRetentionCap(99_999, 256)).toBe(MAX_CRASHLYTICS_RETENTION_CAP);
    expect(clampRetentionCap(Number.NaN, 256)).toBe(256);

    const sandbox = initializeSandbox();
    try {
      const broker = getCrashlyticsBroker(sandbox);
      expect(broker.getRetention()).toEqual({
        reportsCap: MAX_CRASHLYTICS_REPORTS,
        logsCap: MAX_CRASHLYTICS_LOGS,
        maxCap: MAX_CRASHLYTICS_RETENTION_CAP,
        defaultReportsCap: MAX_CRASHLYTICS_REPORTS,
        defaultLogsCap: MAX_CRASHLYTICS_LOGS,
      });

      // Raise retention above 256 so 300 reports and 280 logs are retained without eviction.
      const raised = broker.setRetention({ reportsCap: 512, logsCap: 512 });
      expect(raised.reportsCap).toBe(512);
      expect(raised.logsCap).toBe(512);
      expect(raised.changed).toBe(true);
      expect(raised.trimmedReports).toBe(0);

      for (let i = 1; i <= 300; i += 1) {
        broker.recordError({ appId: 'app-cap', message: `err-${i}`, timestampMs: 1000 + i });
      }
      for (let i = 1; i <= 280; i += 1) {
        broker.log({ appId: 'app-cap', message: `log-${i}`, timestampMs: 2000 + i });
      }
      expect(broker.getState('app-cap').reports).toHaveLength(300);
      expect(broker.getState('app-cap').logs).toHaveLength(280);
      expect(broker.getState('app-cap').evictedReports).toBeUndefined();

      // Lower retention: oldest reports/logs are evicted and eviction counts are tracked.
      const shrunk = broker.setRetention({ reportsCap: 50, logsCap: 20 });
      expect(shrunk.trimmedReports).toBe(250);
      expect(shrunk.trimmedLogs).toBe(260);
      const afterShrink = broker.getState('app-cap');
      expect(afterShrink.reports).toHaveLength(50);
      expect(afterShrink.reports[0]?.message).toBe('err-251');
      expect(afterShrink.reports[49]?.message).toBe('err-300');
      expect(afterShrink.logs).toHaveLength(20);
      expect(afterShrink.logs[0]?.message).toBe('log-261');
      expect(afterShrink.evictedReports).toBe(250);
      expect(afterShrink.evictedLogs).toBe(260);

      const summary = broker.listApps().find((a) => a.appId === 'app-cap')!;
      expect(summary.reportsCap).toBe(50);
      expect(summary.logsCap).toBe(20);
      expect(summary.evictedReports).toBe(250);
      expect(summary.evictedLogs).toBe(260);

      // Emits retention_updated mutation events on changes and skips no-op updates.
      const retentionEvents = crashlyticsEvents(sandbox).filter((e) => e.op === 'retention_updated');
      expect(retentionEvents).toHaveLength(2);
      expect(broker.setRetention({ reportsCap: 50, logsCap: 20 }).changed).toBe(false);
      expect(crashlyticsEvents(sandbox).filter((e) => e.op === 'retention_updated')).toHaveLength(2);

      // Snapshot round-trip preserves custom retention caps and eviction counts.
      const snap = broker.snapshot();
      expect(isCrashlyticsSnapshot(snap)).toBe(true);
      expect(snap.reportsCap).toBe(50);
      expect(snap.logsCap).toBe(20);

      const restoredSandbox = initializeSandbox();
      try {
        const restored = getCrashlyticsBroker(restoredSandbox);
        restored.restore(snap);
        expect(restored.getRetention().reportsCap).toBe(50);
        expect(restored.getRetention().logsCap).toBe(20);
        expect(restored.getState('app-cap').evictedReports).toBe(250);
        expect(restored.getState('app-cap').reports).toHaveLength(50);

        // Legacy v1 snapshots without reportsCap/logsCap restore cleanly with default 256 caps.
        restored.restore({ version: 1, nextSequence: 5, apps: [] });
        expect(restored.getRetention().reportsCap).toBe(MAX_CRASHLYTICS_REPORTS);
        expect(restored.getRetention().logsCap).toBe(MAX_CRASHLYTICS_LOGS);
      } finally {
        restoredSandbox.dispose();
      }

      // Custom retention alone counts as persistable snapshot data even when apps is empty.
      broker.clearAll('all');
      expect(hasCrashlyticsSnapshotData(broker.snapshot())).toBe(true);
    } finally {
      sandbox.dispose();
    }
  });

  test('pages reports stably under live arrivals with before:<reportId> cursors and sequence fallback', () => {
    const sandbox = initializeSandbox();
    try {
      const broker = getCrashlyticsBroker(sandbox);
      for (let i = 1; i <= 6; i += 1) {
        broker.recordError({ appId: 'app-page', message: `m-${i}`, timestampMs: 100 + i });
      }

      const p1 = pageCrashlyticsReports(broker.getState('app-page').reports, { limit: 2 });
      expect(p1.items.map((r) => r.reportId)).toEqual(['crash-5', 'crash-6']);
      expect(p1.page).toEqual({
        returned: 2,
        total: 6,
        hasMore: true,
        nextCursor: 'before:crash-5',
        nextOffset: 2,
      });

      // Two brand-new reports arrive before the caller requests page 2.
      broker.recordError({ appId: 'app-page', message: 'm-7', timestampMs: 200 });
      broker.recordError({ appId: 'app-page', message: 'm-8', timestampMs: 201 });

      const cursor2 = parseCrashlyticsCursor(p1.page.nextCursor!);
      expect('cursor' in cursor2 && cursor2.cursor).toEqual({
        kind: 'before',
        reportId: 'crash-5',
      });
      const p2 = pageCrashlyticsReports(broker.getState('app-page').reports, {
        limit: 2,
        cursor: 'cursor' in cursor2 ? cursor2.cursor : null,
      });
      // No duplicates or skipped reports despite crash-7 and crash-8 arriving.
      expect(p2.items.map((r) => r.reportId)).toEqual(['crash-3', 'crash-4']);
      expect(p2.page.hasMore).toBe(true);
      expect(p2.page.nextCursor).toBe('before:crash-3');

      // Evicted anchor falls back to sequence order cleanly instead of failing.
      const filteredWithoutAnchor = broker
        .getState('app-page')
        .reports.filter((r) => r.reportId !== 'crash-3');
      const p3 = pageCrashlyticsReports(filteredWithoutAnchor, {
        limit: 2,
        cursor: { kind: 'before', reportId: 'crash-3' },
      });
      expect(p3.items.map((r) => r.reportId)).toEqual(['crash-1', 'crash-2']);
      expect(p3.page.hasMore).toBe(false);
      expect(p3.page.nextCursor).toBeNull();

      // Malformed cursors are rejected cleanly.
      expect('error' in parseCrashlyticsCursor('bad-cursor')).toBe(true);
      expect('error' in parseCrashlyticsCursor('offset:-1')).toBe(true);
      expect('error' in parseCrashlyticsCursor('before:')).toBe(true);
    } finally {
      sandbox.dispose();
    }
  });

  test('pages logs and apps with offset cursors, filters by query/platform/fatal, and builds export payloads', () => {
    const sandbox = initializeSandbox();
    try {
      const broker = getCrashlyticsBroker(sandbox);
      for (let i = 1; i <= 5; i += 1) {
        broker.log({ appId: 'app-1', message: `step-${i}`, timestampMs: 1000 + i });
      }
      broker.recordError({
        appId: 'app-1',
        name: 'TimeoutError',
        message: 'checkout timed out',
        fatal: true,
        sdkPlatform: 'ios',
        attributes: { feature: 'billing' },
      });
      broker.recordError({
        appId: 'app-1',
        name: 'TypeError',
        message: 'null ref',
        fatal: false,
        sdkPlatform: 'web',
      });
      broker.recordError({ appId: 'app-2', message: 'android crash', sdkPlatform: 'android' });
      broker.recordError({ appId: 'app-3', message: 'flutter crash', sdkPlatform: 'flutter' });

      const logP1 = pageCrashlyticsLogs(broker.getState('app-1').logs, { limit: 2 });
      expect(logP1.items.map((l) => l.message)).toEqual(['step-4', 'step-5']);
      expect(logP1.page.nextCursor).toBe('offset:2');
      const logP2 = pageCrashlyticsLogs(broker.getState('app-1').logs, {
        limit: 2,
        cursor: { kind: 'offset', offset: 2 },
      });
      expect(logP2.items.map((l) => l.message)).toEqual(['step-2', 'step-3']);

      const appP1 = pageCrashlyticsApps(broker.listApps(), { limit: 2 });
      expect(appP1.items.map((a) => a.appId)).toEqual(['app-1', 'app-2']);
      expect(appP1.page.nextCursor).toBe('offset:2');

      const iosBilling = filterCrashlyticsReports(broker.getState('app-1').reports, {
        platform: 'ios',
        fatalOnly: true,
        query: 'billing',
      });
      expect(iosBilling).toHaveLength(1);
      expect(iosBilling[0]?.name).toBe('TimeoutError');

      const bundle = buildCrashlyticsExportAppBundle('app-1', broker.getState('app-1'), {
        fatalOnly: true,
        includeLogs: false,
      });
      expect(bundle.counts.reports).toBe(1);
      expect(bundle.counts.logs).toBe(0);
      const payload = buildCrashlyticsExportPayload({
        scope: 'app',
        retention: broker.getRetention(),
        exportedAt: '2026-12-13T00:00:00.000Z',
        filters: { fatalOnly: true, includeLogs: false },
        app: bundle,
      });
      expect(payload.schemaVersion).toBe(1);
      expect(payload.kind).toBe('pyric.crashlytics.export');
      expect(payload.app?.reports[0]?.message).toBe('checkout timed out');
    } finally {
      sandbox.dispose();
    }
  });

  test('preserves custom retention caps across full-state capture, branch diff, and promote', async () => {
    const source = initializeSandbox();
    const target = initializeSandbox();
    try {
      const sourceBroker = getCrashlyticsBroker(source);
      sourceBroker.setRetention({ reportsCap: 512, logsCap: 64 });

      const captured = await captureFullState(source);
      expect(captured.crashlytics).toEqual({
        version: 1,
        nextSequence: 1,
        reportsCap: 512,
        logsCap: 64,
        apps: [],
      });

      await applyFullState(target, captured);
      expect(getCrashlyticsBroker(target).getRetention().reportsCap).toBe(512);
      expect(getCrashlyticsBroker(target).getRetention().logsCap).toBe(64);

      const branch = await fork(captured);
      try {
        const branchBroker = getCrashlyticsBroker(branch.sandbox);
        expect(branchBroker.getRetention().reportsCap).toBe(512);
        branchBroker.setRetention({ reportsCap: 300 });
        for (let i = 0; i < 270; i += 1) {
          branchBroker.recordError({ appId: 'web', message: `err-${i}`, timestampMs: 1000 + i });
        }

        const divergences = await diff(branch, captured);
        expect(
          divergences.some(
            (d) =>
              d.service === 'crashlytics' &&
              d.path === 'retention' &&
              d.field === 'reportsCap' &&
              d.before === 512 &&
              d.after === 300,
          ),
        ).toBe(true);

        await promote(branch, source);
        expect(sourceBroker.getRetention().reportsCap).toBe(300);
        expect(sourceBroker.getRetention().logsCap).toBe(64);
        expect(sourceBroker.getState('web').reports.length).toBe(270);
      } finally {
        if (!branch.discarded) discard(branch);
      }

      const resetBase = await captureFullState(source);
      const resetBranch = await fork(resetBase);
      try {
        getCrashlyticsBroker(resetBranch.sandbox).setRetention({
          reportsCap: MAX_CRASHLYTICS_REPORTS,
          logsCap: MAX_CRASHLYTICS_LOGS,
        });
        await promote(resetBranch, source);
        expect(sourceBroker.getRetention().reportsCap).toBe(MAX_CRASHLYTICS_REPORTS);
        expect(sourceBroker.getRetention().logsCap).toBe(MAX_CRASHLYTICS_LOGS);
        expect(sourceBroker.getState('web').reports.length).toBe(MAX_CRASHLYTICS_REPORTS);
      } finally {
        if (!resetBranch.discarded) discard(resetBranch);
      }
    } finally {
      source.dispose();
      target.dispose();
    }
  });
});
