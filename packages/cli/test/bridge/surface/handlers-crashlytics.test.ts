/**
 * Crashlytics CLI/MCP surface handlers (`crashlytics.list`, `inspect`, `clear`)
 * and worker `callTool` dispatch + Studio issuer provenance.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, describe, expect, it } from 'bun:test';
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

      const cleared = await callTool(clientDb, 'crashlytics.clear', { appId: 'studio-app' });
      expect(cleared.ok).toBe(true);

      const clearEvent = sandbox
        .history()
        .find(
          (e) =>
            e.kind === 'service_mutation' && e.service === 'crashlytics' && e.op === 'app_cleared',
        );
      expect(clearEvent?.caller).toEqual({ kind: 'studio' });

      channel.port1.close();
      channel.port2.close();
    } finally {
      sandbox.dispose();
    }
  });
});
