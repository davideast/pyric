/**
 * Crashlytics CLI/MCP surface handlers (`crashlytics.list`, `inspect`, `clear`)
 * and worker `callTool` dispatch + Studio issuer provenance.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { flush, getCrashlytics, recordError } from 'pyric/crashlytics';
import { getCrashlyticsBroker } from 'pyric/crashlytics/internal';
import { getFirestore } from 'pyric/firestore';
import { createMemoryBackend, initializeSandbox } from 'pyric/sandbox';
import { renderSurface } from '../../../src/bridge/surface/index.js';
import { callTool, setOpIssuer, wirePort, type ClientDb } from '../../../src/serve/worker/index.js';
import { handleMessage, type HostCtx, type PortLike } from '../../../src/serve/worker/host.js';
import type { InboundMessage } from '../../../src/serve/worker/protocol.js';
import { ctx, finishHandlerSuite, run } from './handler-harness.js';

afterEach(() => {
  setOpIssuer(undefined);
  getCrashlyticsBroker(ctx.sandbox).reset();
});

afterAll(() => finishHandlerSuite('crashlytics'));

describe('crashlytics surface handlers', () => {
  it('lists apps, auto-selects a single app, refuses ambiguous multi-app inspect, and filters reports', async () => {
    const emptyList = await run('crashlytics.list');
    expect(emptyList.ok).toBe(true);
    expect(emptyList.summary).toBe('0 apps, 0 reports, 0 logs');

    const emptyInspect = await run('crashlytics.inspect');
    expect(emptyInspect.ok).toBe(true);
    expect((emptyInspect.data as { appId: string | null }).appId).toBeNull();

    const broker = getCrashlyticsBroker(ctx.sandbox);
    broker.log({ appId: 'app-a', message: 'boot' });
    broker.recordError({ appId: 'app-a', name: 'Error', message: 'non-fatal', fatal: false });
    broker.recordError({ appId: 'app-a', name: 'TypeError', message: 'fatal-one', fatal: true });

    const single = await run('crashlytics.inspect');
    expect(single.ok).toBe(true);
    expect((single.data as { appId: string; reports: unknown[] }).appId).toBe('app-a');
    expect((single.data as { reports: unknown[] }).reports).toHaveLength(2);

    const fatalOnly = await run('crashlytics.inspect', {
      fatalOnly: true,
      includeLogs: false,
    });
    expect(fatalOnly.ok).toBe(true);
    expect(
      (fatalOnly.data as { reports: Array<{ message: string }> }).reports.map((r) => r.message),
    ).toEqual(['fatal-one']);
    expect((fatalOnly.data as { logs: unknown[] }).logs).toEqual([]);

    const limited = await run('crashlytics.inspect', { limit: 1 });
    expect(
      (limited.data as { reports: Array<{ message: string }> }).reports.map((r) => r.message),
    ).toEqual(['fatal-one']);

    broker.recordError({ appId: 'app-b', message: 'other-err' });
    const listed = await run('crashlytics.list');
    expect(listed.ok).toBe(true);
    expect(listed.summary).toBe('2 apps, 3 reports (1 fatal), 1 log');

    const ambiguous = await run('crashlytics.inspect');
    expect(ambiguous.ok).toBe(false);
    expect((ambiguous.data as { code: string }).code).toBe('invalid_arguments');
    expect(ambiguous.summary).toContain('app-a');
    expect(ambiguous.summary).toContain('app-b');
  });

  it('requires appId or all: true on clear and isolates per-app/scope clears', async () => {
    const missingTarget = await run('crashlytics.clear', {});
    expect(missingTarget.ok).toBe(false);
    expect((missingTarget.data as { code: string }).code).toBe('invalid_arguments');

    const bothTargets = await run('crashlytics.clear', { appId: 'app-a', all: true });
    expect(bothTargets.ok).toBe(false);
    expect((bothTargets.data as { code: string }).code).toBe('invalid_arguments');

    const broker = getCrashlyticsBroker(ctx.sandbox);
    broker.log({ appId: 'app-a', message: 'a-log' });
    broker.recordError({ appId: 'app-a', message: 'a-err', appVersion: '1.0.0' });
    broker.recordError({ appId: 'app-b', message: 'b-err' });

    const clearLogs = await run('crashlytics.clear', { appId: 'app-a', scope: 'logs' });
    expect(clearLogs.ok).toBe(true);
    expect(broker.getState('app-a').logs).toHaveLength(0);
    expect(broker.getState('app-a').reports).toHaveLength(1);
    expect(broker.getState('app-b').reports).toHaveLength(1);

    const clearAll = await run('crashlytics.clear', { all: true });
    expect(clearAll.ok).toBe(true);
    expect(broker.getState('app-a').reports).toHaveLength(0);
    expect(broker.getState('app-a').appVersion).toBe('1.0.0');
    expect(broker.getState('app-b').reports).toHaveLength(0);
  });

  it('exposes manage_crashlytics on the discriminator surface', () => {
    const surface = renderSurface('discriminator');
    const tool = surface.tools.find((candidate) => candidate.name === 'manage_crashlytics');
    expect(tool).toBeDefined();
  });

  it('toggles collectionEnabled and gates subsequent Web recordError calls into unsentReports until sent or deleted', async () => {
    const disabled = await run('crashlytics.setCollectionEnabled', { enabled: false });
    expect(disabled.ok).toBe(true);
    expect(disabled.data).toEqual({
      appId: 'default',
      enabled: false,
      collectionEnabled: false,
    });

    const webCrashlytics = getCrashlytics(ctx.sandbox);
    recordError(webCrashlytics, new Error('queued-while-disabled'));
    await flush(webCrashlytics);

    const broker = getCrashlyticsBroker(ctx.sandbox);
    expect(broker.getState('default').reports).toHaveLength(0);
    expect(broker.getState('default').unsentReports.map((r) => r.message)).toEqual([
      'queued-while-disabled',
    ]);

    const sent = await run('crashlytics.sendUnsentReports', {});
    expect(sent.ok).toBe(true);
    expect(sent.data).toEqual({
      appId: 'default',
      sentCount: 1,
      remainingUnsentCount: 0,
      reportCount: 1,
    });
    expect(broker.getState('default').reports[0]?.flushed).toBe(true);
    expect(broker.getState('default').unsentReports).toHaveLength(0);

    recordError(webCrashlytics, new Error('drop-while-disabled'));
    await flush(webCrashlytics);
    expect(broker.getState('default').unsentReports).toHaveLength(1);

    const dropped = await run('crashlytics.deleteUnsentReports', {});
    expect(dropped.ok).toBe(true);
    expect(dropped.data).toEqual({
      appId: 'default',
      deletedCount: 1,
      remainingUnsentCount: 0,
    });
    expect(broker.getState('default').unsentReports).toHaveLength(0);

    const reset = await run('crashlytics.setCollectionEnabled', { enabled: null });
    expect(reset.ok).toBe(true);
    expect(reset.data).toEqual({
      appId: 'default',
      enabled: true,
      collectionEnabled: true,
    });

    recordError(webCrashlytics, new Error('sent-after-reenable'));
    await flush(webCrashlytics);
    expect(broker.getState('default').reports.map((r) => r.message)).toEqual([
      'queued-while-disabled',
      'sent-after-reenable',
    ]);
    expect(broker.getState('default').unsentReports).toHaveLength(0);
  });

  it('refuses ambiguous multi-app calls on setCollectionEnabled, sendUnsentReports, and deleteUnsentReports', async () => {
    const broker = getCrashlyticsBroker(ctx.sandbox);
    broker.recordError({ appId: 'app-a', message: 'a' });
    broker.recordError({ appId: 'app-b', message: 'b' });

    for (const [method, args] of [
      ['crashlytics.setCollectionEnabled', { enabled: false }],
      ['crashlytics.sendUnsentReports', {}],
      ['crashlytics.deleteUnsentReports', {}],
    ] as const) {
      const res = await run(method, args);
      expect(res.ok).toBe(false);
      expect((res.data as { code: string }).code).toBe('invalid_arguments');
      expect(res.summary).toContain('app-a');
      expect(res.summary).toContain('app-b');
    }

    const emptySend = await (async () => {
      broker.reset();
      return run('crashlytics.sendUnsentReports', {});
    })();
    expect(emptySend.ok).toBe(true);
    expect(emptySend.data).toEqual({
      appId: null,
      sentCount: 0,
      remainingUnsentCount: 0,
      reportCount: 0,
    });

    const emptyDelete = await run('crashlytics.deleteUnsentReports', {});
    expect(emptyDelete.ok).toBe(true);
    expect(emptyDelete.data).toEqual({
      appId: null,
      deletedCount: 0,
      remainingUnsentCount: 0,
    });
  });

  it('executes set_collection_enabled, send_unsent_reports, and delete_unsent_reports via manage_crashlytics', async () => {
    const surface = renderSurface('discriminator');
    const tool = surface.tools.find((candidate) => candidate.name === 'manage_crashlytics')!;
    const broker = getCrashlyticsBroker(ctx.sandbox);

    const disableRes = await tool.execute(
      { action: 'set_collection_enabled', appId: 'app-mcp', enabled: false },
      ctx,
    );
    expect(disableRes.ok).toBe(true);
    expect(broker.getState('app-mcp').collectionEnabled).toBe(false);

    broker.recordError({ appId: 'app-mcp', message: 'unsent-1' });
    const sendRes = await tool.execute(
      { action: 'send_unsent_reports', appId: 'app-mcp' },
      ctx,
    );
    expect(sendRes.ok).toBe(true);
    expect((sendRes.data as { sentCount: number }).sentCount).toBe(1);

    broker.recordError({ appId: 'app-mcp', message: 'unsent-2' });
    const deleteRes = await tool.execute(
      { action: 'delete_unsent_reports', appId: 'app-mcp' },
      ctx,
    );
    expect(deleteRes.ok).toBe(true);
    expect((deleteRes.data as { deletedCount: number }).deletedCount).toBe(1);
    expect(broker.getState('app-mcp').unsentReports).toHaveLength(0);
  });

  it('routes crashlytics.* over worker callTool and stamps studio issuer', async () => {
    const sandbox = initializeSandbox();
    try {
      await sandbox.enablePersistence({
        key: `crashlytics-tool-${Math.random()}`,
        injectedBackend: createMemoryBackend(),
      });
      const hostCtx: HostCtx = { db: getFirestore(sandbox), sandbox, subs: new Map() };
      const channel = new MessageChannel();
      const hostPort: PortLike = {
        postMessage: (m) => channel.port2.postMessage(m),
      };
      channel.port2.onmessage = (ev) => {
        void handleMessage(hostCtx, hostPort, ev.data as InboundMessage);
      };
      channel.port2.start();
      wirePort(channel.port1);
      channel.port1.start();
      const clientDb: ClientDb = {
        __kind: 'client-db',
        type: 'firestore',
        port: channel.port1,
      };

      const broker = getCrashlyticsBroker(sandbox);
      broker.recordError({ appId: 'studio-app', message: 'boom' });

      setOpIssuer('studio');
      const listed = await callTool(clientDb, 'crashlytics.list', {});
      expect(listed.ok).toBe(true);
      expect((listed.data as { apps: Array<{ appId: string }> }).apps.map((a) => a.appId)).toEqual([
        'studio-app',
      ]);

      const toggled = await callTool(clientDb, 'crashlytics.setCollectionEnabled', {
        appId: 'studio-app',
        enabled: false,
      });
      expect(toggled.ok).toBe(true);
      broker.recordError({ appId: 'studio-app', message: 'queued-studio' });
      const sent = await callTool(clientDb, 'crashlytics.sendUnsentReports', {
        appId: 'studio-app',
      });
      expect(sent.ok).toBe(true);
      broker.recordError({ appId: 'studio-app', message: 'drop-studio' });
      const deleted = await callTool(clientDb, 'crashlytics.deleteUnsentReports', {
        appId: 'studio-app',
      });
      expect(deleted.ok).toBe(true);

      const cleared = await callTool(clientDb, 'crashlytics.clear', { appId: 'studio-app' });
      expect(cleared.ok).toBe(true);

      const ret = await callTool(clientDb, 'crashlytics.setRetention', {
        reportsCap: 512,
        logsCap: 512,
      });
      expect(ret.ok).toBe(true);
      const exported = await callTool(clientDb, 'crashlytics.export', { all: true });
      expect(exported.ok).toBe(true);
      expect((exported.data as { kind: string; schemaVersion: number }).kind).toBe(
        'pyric.crashlytics.export',
      );

      const studioOps = sandbox
        .history()
        .filter((e) => e.kind === 'service_mutation' && e.service === 'crashlytics')
        .filter((e) => e.caller?.kind === 'studio')
        .map((e) => e.op);
      expect(studioOps).toEqual([
        'collection_enabled_changed',
        'unsent_reports_sent',
        'unsent_reports_deleted',
        'app_cleared',
        'retention_updated',
      ]);

      channel.port1.close();
      channel.port2.close();
    } finally {
      sandbox.dispose();
    }
  });

  it('pages list and inspect with cursors, filters by query/platform, configures retention, and exports payloads', async () => {
    const broker = getCrashlyticsBroker(ctx.sandbox);

    const missingRetention = await run('crashlytics.setRetention', {});
    expect(missingRetention.ok).toBe(false);
    expect((missingRetention.data as { code: string }).code).toBe('invalid_arguments');

    const raised = await run('crashlytics.setRetention', { reportsCap: 512, logsCap: 300 });
    expect(raised.ok).toBe(true);
    expect((raised.data as { reportsCap: number; logsCap: number }).reportsCap).toBe(512);
    expect((raised.data as { logsCap: number }).logsCap).toBe(300);

    for (let i = 1; i <= 5; i += 1) {
      broker.recordError({
        appId: 'app-a',
        name: i % 2 === 0 ? 'TypeError' : 'RangeError',
        message: `err-${i}`,
        fatal: i % 2 === 0,
        sdkPlatform: i % 2 === 0 ? 'ios' : 'web',
        timestampMs: 1000 + i,
      });
      broker.log({ appId: 'app-a', message: `log-${i}`, timestampMs: 2000 + i });
    }
    broker.recordError({ appId: 'app-b', message: 'beta-crash' });
    broker.recordError({ appId: 'app-c', message: 'gamma-crash' });

    const listPage1 = await run('crashlytics.list', { limit: 2 });
    expect(listPage1.ok).toBe(true);
    const listData1 = listPage1.data as {
      apps: Array<{ appId: string }>;
      hasMore: boolean;
      nextCursor: string | null;
      reportsCap: number;
    };
    expect(listData1.apps.map((a) => a.appId)).toEqual(['app-a', 'app-b']);
    expect(listData1.hasMore).toBe(true);
    expect(listData1.nextCursor).toBe('offset:2');
    expect(listData1.reportsCap).toBe(512);

    const listPage2 = await run('crashlytics.list', { limit: 2, cursor: listData1.nextCursor! });
    expect((listPage2.data as { apps: Array<{ appId: string }> }).apps.map((a) => a.appId)).toEqual([
      'app-c',
    ]);

    const filteredList = await run('crashlytics.list', { query: 'app-b' });
    expect(
      (filteredList.data as { apps: Array<{ appId: string }> }).apps.map((a) => a.appId),
    ).toEqual(['app-b']);

    // Cursor paging on inspect reports bucket remains stable when a new report arrives.
    const inspectP1 = await run('crashlytics.inspect', {
      appId: 'app-a',
      bucket: 'reports',
      limit: 2,
    });
    expect(inspectP1.ok).toBe(true);
    const p1Data = inspectP1.data as {
      reports: Array<{ reportId: string; message: string }>;
      logs: unknown[];
      page: { reports: { hasMore: boolean; nextCursor: string | null } };
    };
    expect(p1Data.reports.map((r) => r.message)).toEqual(['err-4', 'err-5']);
    expect(p1Data.logs).toEqual([]);
    expect(p1Data.page.reports.hasMore).toBe(true);
    expect(p1Data.page.reports.nextCursor).toMatch(/^before:crash-/);

    broker.recordError({ appId: 'app-a', message: 'err-6', timestampMs: 1099 });
    const inspectP2 = await run('crashlytics.inspect', {
      appId: 'app-a',
      bucket: 'reports',
      limit: 2,
      cursor: p1Data.page.reports.nextCursor!,
    });
    expect(
      (inspectP2.data as { reports: Array<{ message: string }> }).reports.map((r) => r.message),
    ).toEqual(['err-2', 'err-3']);

    // Platform + query filtering and cursor validation errors.
    const iosOnly = await run('crashlytics.inspect', {
      appId: 'app-a',
      platform: 'ios',
      query: 'err-4',
    });
    expect(
      (iosOnly.data as { reports: Array<{ message: string }> }).reports.map((r) => r.message),
    ).toEqual(['err-4']);

    const badCursor = await run('crashlytics.inspect', {
      appId: 'app-a',
      cursor: 'bogus',
    });
    expect(badCursor.ok).toBe(false);
    const logsBeforeCursor = await run('crashlytics.inspect', {
      appId: 'app-a',
      bucket: 'logs',
      cursor: 'before:crash-1',
    });
    expect(logsBeforeCursor.ok).toBe(false);

    // Export single app, single report, and all apps via crashlytics.export and manage_crashlytics.
    const firstReportId = p1Data.reports[0]!.reportId;
    const singleReport = await run('crashlytics.export', { reportId: firstReportId });
    expect(singleReport.ok).toBe(true);
    expect(
      (singleReport.data as { scope: string; report: { reportId: string; bucket: string } }),
    ).toMatchObject({
      scope: 'report',
      report: { reportId: firstReportId, bucket: 'reports' },
    });

    const missingReport = await run('crashlytics.export', { reportId: 'crash-99999' });
    expect(missingReport.ok).toBe(false);
    expect((missingReport.data as { code: string }).code).toBe('not_found');

    const conflict = await run('crashlytics.export', { appId: 'app-a', all: true });
    expect(conflict.ok).toBe(false);

    const surface = renderSurface('discriminator');
    const tool = surface.tools.find((candidate) => candidate.name === 'manage_crashlytics')!;
    const retMcp = await tool.execute({ action: 'set_retention', reportsCap: 1024 }, ctx);
    expect(retMcp.ok).toBe(true);
    expect((retMcp.data as { reportsCap: number }).reportsCap).toBe(1024);

    const exportMcp = await tool.execute({ action: 'export', all: true, fatalOnly: true }, ctx);
    expect(exportMcp.ok).toBe(true);
    expect((exportMcp.data as { scope: string; apps: unknown[] }).scope).toBe('all');
    expect((exportMcp.data as { apps: unknown[] }).apps).toHaveLength(3);
  });
});
