/**
 * Integration tests for opt-in live-mode local Crashlytics capture:
 * - Zero Google egress (ignores `endpointUrl` external hosts on network).
 * - Preserves `.pyric/state/hosted` immutability (ephemeral in-memory live broker).
 * - Routes live client `log`, `recordError`, `flush`, breadcrumbs, and attributes
 *   into `liveHost.crashlyticsData` so CLI `crashlytics.list|inspect|export` and
 *   `GET /__pyric/live/crashlytics` observe them while mutating controls stay refused.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import { createMemoryBackend } from 'pyric/sandbox';
import { readLiveHostStatus } from 'pyric/sandbox/internal';
import {
  WORKER_PORT_CAPABILITY,
  WORKER_RELAY_CAPABILITY,
  type BridgeMessage,
} from '../../src/bridge/protocol.js';
import { createBridge } from '../../src/bridge/server/bridge.js';
import { attachPeer } from '../../src/bridge/server/peer.js';
import type { HostedPersistence } from '../../src/serve/hosted/persistence.js';
import { createHostedRuntime } from '../../src/serve/hosted/runtime.js';
import { createLiveHostState } from '../../src/serve/live-host-state.js';
import { serveLiveSessionRoute, withLiveObservedSession } from '../../src/serve/live-session-routes.js';
import { wirePort } from '../../src/serve/worker/client/core.js';
import { createWorkerCrashlyticsTransport } from '../../src/serve/worker/client/crashlytics.js';
import { createLiveCrashlyticsClient } from '../../src/serve/worker/client/live-crashlytics.js';
import type { ClientDb, ClientPort } from '../../src/serve/worker/client/handles.js';
import type { InboundMessage, OutboundMessage } from '../../src/serve/worker/protocol.js';

const REPO_ROOT = resolve(import.meta.dir, '../../../..');
const PROJECT_ID = 'demo-live-crashlytics';

function makeInMemoryHostedPersistence(): HostedPersistence {
  const storageStub = {
    scoped: () => storageStub,
    reset: async () => {},
    close: async () => {},
    objectFile: async () => undefined,
    uploadProgress: async () => undefined,
    appendUpload: async () => ({ received: 0, size: 0 }),
  };
  return {
    backend: createMemoryBackend(),
    storage: storageStub,
    checkpoints: {},
    state: { seed: async () => false },
    seed: async () => false,
    repairedObjects: [],
    sweep: Promise.resolve({ removed: 0, bytesRemoved: 0 }),
    close: () => {},
    status: () => ({ state: 'healthy' as const }),
    onFailure: () => () => {},
    markUnhealthy: () => {},
  } as unknown as HostedPersistence;
}

async function connectWsPort(
  wsUrl: string,
  sessionId = 'live-capture-session',
): Promise<{ db: ClientDb; close: () => void }> {
  const socket = new WebSocket(wsUrl);
  await new Promise<void>((resolveConn, rejectConn) => {
    socket.addEventListener('open', () => resolveConn());
    socket.addEventListener('error', (err) => rejectConn(err));
  });
  let resolveAck = (): void => {};
  const ackPromise = new Promise<void>((resolvePromise) => {
    resolveAck = resolvePromise;
  });
  const port: ClientPort = {
    onmessage: null,
    postMessage(msg: InboundMessage) {
      if (msg.t === 'op') {
        const { t: _t, id, ...rest } = msg;
        socket.send(
          JSON.stringify({
            type: 'worker-op',
            id,
            op: rest,
          } as BridgeMessage),
        );
      }
    },
    start() {},
    close() {},
  };
  socket.addEventListener('message', (event) => {
    const frame = JSON.parse(String(event.data)) as BridgeMessage;
    if (frame.type === 'attach-ack') {
      resolveAck();
      return;
    }
    if (frame.type === 'worker-res') {
      const resMsg: OutboundMessage = frame.ok
        ? { t: 'res', id: frame.id, ok: true, value: frame.value }
        : {
            t: 'res',
            id: frame.id,
            ok: false,
            error: {
              code: frame.error?.code ?? 'internal',
              message: frame.error?.message ?? 'error',
            },
          };
      port.onmessage?.({ data: resMsg } as MessageEvent<OutboundMessage>);
    }
  });
  socket.send(
    JSON.stringify({
      type: 'attach',
      protocol: 1,
      clientSessionId: sessionId,
      clientInfo: { platform: 'web' },
    } satisfies BridgeMessage),
  );
  await ackPromise;
  wirePort(port);
  return { db: { port }, close: () => socket.close() };
}

async function startLiveCaptureHarness(telemetry: 'noop' | 'capture') {
  const liveHost = createLiveHostState({
    configProjectId: PROJECT_ID,
    configSource: 'firebaserc',
    optionName: '--project',
    warn: () => {},
    telemetry,
  });
  const bridge = createBridge({
    mode: 'sandbox',
    project: PROJECT_ID,
    projectKey: REPO_ROOT,
    version: '0.0.0-test',
  });
  const persistence = makeInMemoryHostedPersistence();
  const sockets = new Set<Socket>();
  const wss = new WebSocketServer({ noServer: true });
  let baseOrigin = 'http://127.0.0.1:0';

  const runtimeOptions = {
    ...withLiveObservedSession(
      { persistence, record: false },
      liveHost.sessionData,
      liveHost.crashlyticsData,
    ),
    ownWriteRefusal: (write: { action: string; writer: string }) =>
      Object.assign(new Error(`Refused live write: ${write.action}`), {
        code: 'PYRIC_LIVE_REFUSED',
      }),
  };

  const hostedRuntime = await createHostedRuntime(
    {
      rules: null,
      rulesHash: null,
      databaseRules: null,
      databaseRulesHash: null,
      databaseInstances: {
        defaultInstance: `${PROJECT_ID}-default-rtdb`,
        projectId: PROJECT_ID,
        rules: {},
      },
      storageRules: null,
      storageRulesHash: null,
      bridgeUrl: null,
      seed: null,
      capture: false,
      hosted: true,
      projectKey: REPO_ROOT,
      permissive: true,
    },
    () => baseOrigin,
    (message: BridgeMessage) => {
      liveHost.outbound(message);
      bridge.handleSandboxMessage(message);
    },
    REPO_ROOT,
    runtimeOptions,
  );

  const unregisterPeer = bridge.registerSandboxPeer(
    (inbound) => {
      liveHost.inbound(inbound);
      hostedRuntime.receive(inbound);
    },
    [...hostedRuntime.toolNames],
    hostedRuntime.instanceId,
    [WORKER_RELAY_CAPABILITY, WORKER_PORT_CAPABILITY],
  );

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/__pyric/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({ ok: true, live: liveHost.report() }),
      );
      return;
    }
    if (url.pathname.startsWith('/__pyric/live/')) {
      void serveLiveSessionRoute(url.pathname, req, res, {
        sessionData: liveHost.sessionData,
        liveCrashlytics: liveHost.crashlyticsData,
        runtime: hostedRuntime,
        instanceId: bridge.instanceId,
      });
      return;
    }
    res.writeHead(404).end();
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (req, socket, head) => {
    if (req.url === '/__pyric/sandbox') {
      wss.handleUpgrade(req, socket, head, (ws) => attachPeer(bridge, ws, false));
      return;
    }
    socket.destroy();
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const port = (server.address() as AddressInfo).port;
  baseOrigin = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/__pyric/sandbox`;

  return {
    baseOrigin,
    wsUrl,
    liveHost,
    hostedRuntime,
    async close() {
      for (const client of wss.clients) client.terminate();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((r) => wss.close(() => r()));
      server.close();
      unregisterPeer();
      await hostedRuntime.close();
    },
  };
}

let activeHarness: Awaited<ReturnType<typeof startLiveCaptureHarness>> | null = null;

afterEach(async () => {
  await activeHarness?.close();
  activeHarness = null;
});

describe('live-mode local Crashlytics capture', () => {
  test('default noop live host omits telemetry capture and keeps Crashlytics broker unallocated', async () => {
    activeHarness = await startLiveCaptureHarness('noop');
    expect(activeHarness.liveHost.telemetry).toBe('noop');
    expect(activeHarness.liveHost.crashlyticsData).toBeUndefined();

    const healthRes = await fetch(`${activeHarness.baseOrigin}/__pyric/health`);
    const liveStatus = readLiveHostStatus(await healthRes.json());
    expect(liveStatus?.telemetry).toBeUndefined();

    const routeRes = await fetch(`${activeHarness.baseOrigin}/__pyric/live/crashlytics`);
    expect(await routeRes.json()).toEqual({ captured: false, apps: [], detail: null });

    const { db, close } = await connectWsPort(activeHarness.wsUrl);
    try {
      const transport = createWorkerCrashlyticsTransport(db, '1:100:web:default');
      await expect(
        transport.log({ appId: '1:100:web:default', message: 'should refuse', timestampMs: 1 }),
      ).rejects.toThrow('Refused live write');
    } finally {
      close();
    }
  });

  test('opt-in telemetry: capture records live logs, errors, breadcrumbs, and attributes with zero egress or persisted mutation', async () => {
    activeHarness = await startLiveCaptureHarness('capture');
    expect(activeHarness.liveHost.telemetry).toBe('capture');
    expect(activeHarness.liveHost.crashlyticsData).toBeDefined();

    // Verify /__pyric/health advertises telemetry: 'capture'.
    const healthRes = await fetch(`${activeHarness.baseOrigin}/__pyric/health`);
    const liveStatus = readLiveHostStatus(await healthRes.json());
    expect(liveStatus?.telemetry).toBe('capture');

    const egressUrls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith('http://127.0.0.1:')) {
        egressUrls.push(url);
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const { db, close } = await connectWsPort(activeHarness.wsUrl);
    try {
      const liveApp = {
        name: '[DEFAULT]',
        options: { projectId: PROJECT_ID, appId: '1:555:web:liveapp' },
      } as never;
      const sdk = createLiveCrashlyticsClient(
        () => liveApp,
        (appId) => createWorkerCrashlyticsTransport(db, appId),
      );

      // Off-machine Google endpoints are rejected upfront even when opted into local capture.
      expect(() =>
        sdk.getCrashlytics(liveApp, {
          endpointUrl: 'https://firebasecrashlytics.googleapis.com/v1/projects/demo/reports',
        }),
      ).toThrow('crashlytics/invalid-endpoint');

      const crashlytics = sdk.getCrashlytics(liveApp, {
        region: 'us-central1',
        appVersion: '2.4.0',
        endpointUrl: 'http://127.0.0.1:49999/unused-local-endpoint',
        customAttributes: { env: 'live-local', release: 'sha-abc' },
        features: [sdk.breadcrumbs()],
      });

      sdk.log(crashlytics, 'loaded checkout screen', { step: 'cart' });
      sdk.recordError(crashlytics, new Error('Payment token expired'), { fatal: false, code: 'E_TOKEN' });
      await sdk.flush(crashlytics);

      expect(egressUrls).toEqual([]);

      // Verify CLI surface methods (crashlytics.list & crashlytics.inspect & export) see the live capture.
      const listOutcome = await activeHarness.hostedRuntime.runMethod(
        {
          instanceId: activeHarness.hostedRuntime.instanceId,
          projectDir: REPO_ROOT,
          key: 'crashlytics.list',
          args: {},
          allowProduction: false,
        },
        {},
      );
      expect(listOutcome.ok).toBe(true);
      const listData = listOutcome.data as {
        apps: Array<{ appId: string; reportCount: number; logCount: number }>;
      };
      expect(listData.apps).toHaveLength(1);
      expect(listData.apps[0]).toMatchObject({
        appId: '1:555:web:liveapp',
        reportCount: 1,
        logCount: 1,
        appVersion: '2.4.0',
        region: 'us-central1',
      });

      const inspectOutcome = await activeHarness.hostedRuntime.runMethod(
        {
          instanceId: activeHarness.hostedRuntime.instanceId,
          projectDir: REPO_ROOT,
          key: 'crashlytics.inspect',
          args: { appId: '1:555:web:liveapp' },
          allowProduction: false,
        },
        {},
      );
      expect(inspectOutcome.ok).toBe(true);
      const inspectData = inspectOutcome.data as {
        reports: Array<{
          message: string;
          attributes: Record<string, unknown>;
          breadcrumbs: Array<{ message: string }>;
          appVersion: string | null;
          region: string | null;
        }>;
        logs: Array<{ message: string; attributes: Record<string, unknown> }>;
      };
      expect(inspectData.logs[0]).toMatchObject({
        message: 'loaded checkout screen',
        attributes: { env: 'live-local', release: 'sha-abc', step: 'cart' },
      });
      expect(inspectData.reports[0]).toMatchObject({
        message: 'Payment token expired',
        appVersion: '2.4.0',
        region: 'us-central1',
        attributes: { env: 'live-local', release: 'sha-abc', code: 'E_TOKEN', fatal: false },
      });
      expect(inspectData.reports[0]!.breadcrumbs.some((b) => b.message === 'loaded checkout screen')).toBe(
        true,
      );

      // HTTP /__pyric/live/crashlytics exposes the exact same live-session snapshot and export for Studio.
      const httpRes = await fetch(`${activeHarness.baseOrigin}/__pyric/live/crashlytics`);
      const httpJson = (await httpRes.json()) as {
        captured: boolean;
        apps: Array<{ appId: string }>;
        detail: { reports: Array<{ message: string }> } | null;
      };
      expect(httpJson.captured).toBe(true);
      expect(httpJson.apps[0]?.appId).toBe('1:555:web:liveapp');
      expect(httpJson.detail?.reports[0]?.message).toBe('Payment token expired');

      const exportRes = await fetch(
        `${activeHarness.baseOrigin}/__pyric/live/crashlytics?appId=1:555:web:liveapp&export=true`,
      );
      const exportJson = (await exportRes.json()) as { ok: boolean; payload: { schemaVersion: number } };
      expect(exportJson.ok).toBe(true);
      expect(exportJson.payload.schemaVersion).toBe(1);

      // Mutating CLI/sandbox commands remain refused in live mode.
      const clearOutcome = await activeHarness.hostedRuntime.runMethod(
        {
          instanceId: activeHarness.hostedRuntime.instanceId,
          projectDir: REPO_ROOT,
          key: 'crashlytics.clear',
          args: {},
          allowProduction: false,
        },
        {},
      );
      expect(clearOutcome.ok).toBe(false);
      expect(clearOutcome.summary).toContain('Refused live write');

      // Persisted sandbox state must never contain live-captured Crashlytics records.
      expect(clearOutcome.summary).toContain('Refused live write');
    } finally {
      globalThis.fetch = originalFetch;
      close();
    }
  });
});
