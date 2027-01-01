/**
 * Loopback `HostedRuntime` WebSocket and control fixture for
 * `native-swift-crashlytics-error-recording-conformance.test.ts`.
 */
import { expect } from 'bun:test';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { resolve } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { createMemoryBackend } from 'pyric/sandbox';
import {
  DOC_VALUE_ENCODING_CAPABILITY,
  MAX_BRIDGE_FRAME_BYTES,
  WORKER_PORT_CAPABILITY,
  WORKER_RELAY_CAPABILITY,
  type BridgeMessage,
  type WorkerResFrame,
} from '../../src/bridge/protocol.js';
import { createBridge } from '../../src/bridge/server/bridge.js';
import { attachPeer } from '../../src/bridge/server/peer.js';
import { isLoopbackHostHeader } from '../../src/serve/guard-policy.js';
import type { HostedPersistence } from '../../src/serve/hosted/persistence.js';
import { createHostedRuntime } from '../../src/serve/hosted/runtime.js';

export const REPO_ROOT = resolve(import.meta.dir, '../../../..');
export const SWIFT_CLIENT_DIR = resolve(REPO_ROOT, 'packages/swift-client');
export const PROJECT_ID = 'demo-swift-crashlytics-err';
export const IOS_APP_ID = '1:888888888888:ios:swiftcrasherr01';

type MemoryBackend = ReturnType<typeof createMemoryBackend>;

function makeInMemoryHostedPersistence(backend: MemoryBackend): HostedPersistence {
  const storageStub = {
    scoped: () => storageStub,
    reset: async () => {},
    close: async () => {},
    objectFile: async () => undefined,
    uploadProgress: async () => undefined,
    appendUpload: async () => ({ received: 0, size: 0 }),
  };
  return {
    backend,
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

interface PendingCrashlyticsOp {
  readonly method: string;
  readonly appId: string;
  readonly holdReply: boolean;
}

interface HeldReply {
  readonly appId: string;
  deliver(): void;
}

interface HeldWaiter {
  readonly appId: string;
  readonly count: number;
  readonly timer: ReturnType<typeof setTimeout>;
  resolve(held: number): void;
  reject(error: Error): void;
}

interface CrashlyticsReplyRecord {
  readonly method: string;
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: unknown;
}

interface ErrorRecordingTraffic {
  readonly methodsByAppId: Map<string, string[]>;
  readonly opsByAppId: Map<string, Array<Record<string, unknown>>>;
  readonly repliesByAppId: Map<string, CrashlyticsReplyRecord[]>;
  readonly failedCrashlyticsOps: Array<{ method: string; appId: string; error: unknown }>;
  readonly protocolErrorCloses: number[];
  readonly observedHostHeaders: string[];
  heldGetStateCount: number;
  heldOpCount: number;
}

const ALLOWED_CONTROL_METHODS = new Set<string>([
  'crashlytics.clear',
  'crashlytics.deleteUnsentReports',
  'crashlytics.sendUnsentReports',
  'crashlytics.setCollectionEnabled',
  'crashlytics.inspect',
]);

function holdKey(appId: string, method: string): string {
  return `${appId}\0${method}`;
}

function pendingKey(clientSessionId: unknown, id: string): string {
  if (typeof clientSessionId === 'string') {
    return `${clientSessionId}\0${id}`;
  }
  return `\0${id}`;
}

function resolveAppId(raw: unknown): string {
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  return 'default';
}

function appendEntry<T>(map: Map<string, T[]>, key: string, item: T): void {
  const existing = map.get(key);
  if (existing === undefined) {
    map.set(key, [item]);
    return;
  }
  existing.push(item);
}

function cloneJsonRecord(record: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(record)) as Record<string, unknown>;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    if (Buffer.isBuffer(chunk)) {
      chunks.push(chunk);
    } else {
      chunks.push(Buffer.from(chunk as Uint8Array));
    }
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw.length === 0) {
    return {};
  }
  const parsed = JSON.parse(raw) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected JSON object request body');
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const encoded = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(encoded)),
    connection: 'close',
  });
  res.end(encoded);
}

export async function startErrorRecordingLiveHost(
  options: {
    readonly backend?: MemoryBackend;
    readonly projectId?: string;
    readonly projectKey?: string;
    readonly refuseOwnWrites?: boolean;
  } = {},
) {
  const backend = options.backend ?? createMemoryBackend();
  const projectId = options.projectId ?? PROJECT_ID;
  const runtimeProjectKey = options.projectKey ?? 'swift-crashlytics-error-recording-host';
  const bridge = createBridge({
    mode: 'sandbox',
    project: projectId,
    projectKey: REPO_ROOT,
    version: '0.0.0-test',
  });
  const sockets = new Set<Socket>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BRIDGE_FRAME_BYTES });
  const controlConnection = {};
  const pendingOps = new Map<string, PendingCrashlyticsOp>();
  const armedHolds = new Map<string, number>();
  const heldReplies: HeldReply[] = [];
  const heldWaiters: HeldWaiter[] = [];
  const traffic: ErrorRecordingTraffic = {
    methodsByAppId: new Map<string, string[]>(),
    opsByAppId: new Map<string, Array<Record<string, unknown>>>(),
    repliesByAppId: new Map<string, CrashlyticsReplyRecord[]>(),
    failedCrashlyticsOps: [],
    protocolErrorCloses: [],
    observedHostHeaders: [],
    heldGetStateCount: 0,
    heldOpCount: 0,
  };
  let baseOrigin = 'http://127.0.0.1:0';
  let closed = false;

  const countHeldFor = (appId: string): number =>
    heldReplies.filter((entry) => entry.appId === appId).length;

  const flushHeldWaiters = (appId: string): void => {
    const held = countHeldFor(appId);
    for (let i = heldWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = heldWaiters[i]!;
      if (waiter.appId === appId && held >= waiter.count) {
        heldWaiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(held);
      }
    }
  };

  const runtimeOptions: Parameters<typeof createHostedRuntime>[4] = {
    persistence: makeInMemoryHostedPersistence(backend),
    record: false,
  };
  if (options.refuseOwnWrites === true) {
    runtimeOptions.ownWriteRefusal = (write) =>
      Object.assign(new Error(`Refused live write: ${write.action}`), {
        code: 'PYRIC_LIVE_REFUSED',
      });
  }

  const hostedRuntime = await createHostedRuntime(
    {
      rules: null,
      rulesHash: null,
      databaseRules: null,
      databaseRulesHash: null,
      databaseInstances: {
        defaultInstance: `${projectId}-default-rtdb`,
        projectId,
        rules: {},
      },
      storageRules: null,
      storageRulesHash: null,
      bridgeUrl: null,
      seed: null,
      capture: false,
      hosted: true,
      projectKey: runtimeProjectKey,
      permissive: true,
    },
    () => baseOrigin,
    (message) => {
      if (message.type === 'worker-res') {
        const key = pendingKey(message.clientSessionId, message.id);
        const pending = pendingOps.get(key);
        if (pending !== undefined) {
          pendingOps.delete(key);
          let replyRecord: CrashlyticsReplyRecord;
          if (message.ok) {
            replyRecord = { method: pending.method, ok: true, value: message.value };
          } else {
            replyRecord = { method: pending.method, ok: false, error: message.error };
          }
          appendEntry(traffic.repliesByAppId, pending.appId, replyRecord);
          if (!message.ok) {
            traffic.failedCrashlyticsOps.push({
              method: pending.method,
              appId: pending.appId,
              error: message.error,
            });
          }
          if (pending.holdReply && !closed) {
            traffic.heldOpCount += 1;
            if (pending.method === 'crashlytics.getState') {
              traffic.heldGetStateCount += 1;
            }
            heldReplies.push({
              appId: pending.appId,
              deliver: () => bridge.handleSandboxMessage(message),
            });
            flushHeldWaiters(pending.appId);
            return;
          }
        }
      }
      bridge.handleSandboxMessage(message);
    },
    REPO_ROOT,
    runtimeOptions,
  );

  const unregisterPeer = bridge.registerSandboxPeer(
    (inbound) => {
      if (inbound.type === 'worker-op') {
        const opRecord = inbound.op as Record<string, unknown>;
        const method = opRecord.method;
        if (typeof method === 'string' && method.startsWith('crashlytics.')) {
          const appId = resolveAppId(opRecord.appId);
          let holdReply = false;
          const key = holdKey(appId, method);
          const remaining = armedHolds.get(key) ?? 0;
          if (remaining > 0) {
            armedHolds.set(key, remaining - 1);
            holdReply = true;
          }
          pendingOps.set(pendingKey(inbound.clientSessionId, inbound.id), {
            method,
            appId,
            holdReply,
          });
          appendEntry(traffic.methodsByAppId, appId, method);
          appendEntry(traffic.opsByAppId, appId, cloneJsonRecord(opRecord));
        }
      }
      hostedRuntime.receive(inbound);
    },
    [...hostedRuntime.toolNames],
    hostedRuntime.instanceId,
    [WORKER_RELAY_CAPABILITY, WORKER_PORT_CAPABILITY, DOC_VALUE_ENCODING_CAPABILITY],
  );

  function runMethod(key: string, args: Record<string, unknown>) {
    return hostedRuntime.runMethod(
      {
        instanceId: hostedRuntime.instanceId,
        projectDir: REPO_ROOT,
        key,
        args,
        allowProduction: false,
      },
      controlConnection,
    );
  }

  async function handleControlRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLoopbackHostHeader(req.headers.host)) {
      sendJson(res, 403, { ok: false, error: 'forbidden host' });
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return;
    }
    const pathname = (req.url ?? '').split('?')[0] ?? '';
    const body = await readJsonBody(req);
    const appId = resolveAppId(body.appId);

    if (pathname === '/__test/hold-get-state' || pathname === '/__test/hold-op') {
      let targetMethod = 'crashlytics.getState';
      if (pathname === '/__test/hold-op' && typeof body.method === 'string') {
        targetMethod = body.method;
      }
      const key = holdKey(appId, targetMethod);
      const next = (armedHolds.get(key) ?? 0) + 1;
      armedHolds.set(key, next);
      sendJson(res, 200, { ok: true, armed: next });
      return;
    }
    if (pathname === '/__test/wait-held') {
      const target = typeof body.count === 'number' && body.count > 0 ? body.count : 1;
      const current = countHeldFor(appId);
      if (current >= target) {
        sendJson(res, 200, { ok: true, held: current });
        return;
      }
      const held = await new Promise<number>((resolveWait, rejectWait) => {
        const timer = setTimeout(() => {
          const idx = heldWaiters.findIndex((item) => item.timer === timer);
          if (idx >= 0) heldWaiters.splice(idx, 1);
          rejectWait(new Error(`Timed out waiting for held getState on ${appId}`));
        }, 10_000);
        heldWaiters.push({ appId, count: target, timer, resolve: resolveWait, reject: rejectWait });
      });
      sendJson(res, 200, { ok: true, held });
      return;
    }
    if (pathname === '/__test/release-held') {
      const toDeliver: HeldReply[] = [];
      for (let i = 0; i < heldReplies.length; ) {
        const entry = heldReplies[i]!;
        if (entry.appId === appId) {
          heldReplies.splice(i, 1);
          toDeliver.push(entry);
        } else {
          i += 1;
        }
      }
      for (const entry of toDeliver) {
        entry.deliver();
      }
      sendJson(res, 200, { ok: true, released: toDeliver.length });
      return;
    }
    if (pathname === '/__test/clear') {
      const args: Record<string, unknown> = { appId };
      if (typeof body.scope === 'string') {
        args.scope = body.scope;
      }
      const outcome = await runMethod('crashlytics.clear', args);
      const status = outcome.ok ? 200 : 400;
      sendJson(res, status, { ok: outcome.ok, summary: outcome.summary, data: outcome.data });
      return;
    }
    if (pathname === '/__test/method') {
      const methodKey = typeof body.key === 'string' ? body.key : '';
      if (!ALLOWED_CONTROL_METHODS.has(methodKey)) {
        sendJson(res, 400, { ok: false, error: `disallowed method: ${methodKey}` });
        return;
      }
      const rawArgs = body.args;
      let args: Record<string, unknown> = {};
      if (rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
        args = rawArgs as Record<string, unknown>;
      }
      const outcome = await runMethod(methodKey, args);
      const status = outcome.ok ? 200 : 400;
      sendJson(res, status, { ok: outcome.ok, summary: outcome.summary, data: outcome.data });
      return;
    }
    sendJson(res, 404, { ok: false, error: 'not found' });
  }

  const server = createServer((req, res) => {
    void handleControlRequest(req, res).catch((error: unknown) => {
      if (!res.headersSent) {
        const detail = error instanceof Error ? error.message : String(error);
        sendJson(res, 500, { ok: false, error: detail });
      }
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/__pyric/sandbox') {
      socket.destroy();
      return;
    }
    if (!isLoopbackHostHeader(req.headers.host)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    if (typeof req.headers.host === 'string') {
      traffic.observedHostHeaders.push(req.headers.host);
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('close', (code) => {
        if (code === 1002 || code === 1008) {
          traffic.protocolErrorCloses.push(code);
        }
      });
      attachPeer(bridge, ws, false);
    });
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const port = (server.address() as AddressInfo).port;
  baseOrigin = `http://127.0.0.1:${port}`;
  const bridgeUrl = `ws://127.0.0.1:${port}/__pyric/sandbox`;

  return {
    bridgeUrl,
    backend,
    traffic,
    runMethod,
    resetTraffic(): void {
      traffic.methodsByAppId.clear();
      traffic.opsByAppId.clear();
      traffic.repliesByAppId.clear();
      traffic.failedCrashlyticsOps.length = 0;
      traffic.protocolErrorCloses.length = 0;
      traffic.observedHostHeaders.length = 0;
      traffic.heldGetStateCount = 0;
      traffic.heldOpCount = 0;
    },
    async close(): Promise<void> {
      closed = true;
      for (const waiter of heldWaiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('Live host closed while waiting for held getState'));
      }
      heldReplies.length = 0;
      for (const client of wss.clients) {
        client.terminate();
      }
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolveWss) => wss.close(() => resolveWss()));
      server.close();
      unregisterPeer();
      await hostedRuntime.close();
    },
  };
}

export async function openAttachedSwiftSocket(bridgeUrl: string) {
  const ws = new WebSocket(bridgeUrl);
  const waiters = new Map<string, (frame: WorkerResFrame) => void>();
  let sequence = 0;

  await once(ws, 'open');
  await new Promise<void>((resolveAck, rejectAck) => {
    const timer = setTimeout(
      () => rejectAck(new Error('Timed out waiting for attach-ack')),
      5_000,
    );
    const onAttachMsg = (raw: WebSocket.RawData): void => {
      const parsed = JSON.parse(String(raw)) as BridgeMessage;
      if (parsed.type === 'attach-ack') {
        clearTimeout(timer);
        ws.off('message', onAttachMsg);
        expect(parsed.peerConnected).toBe(true);
        resolveAck();
      }
    };
    ws.on('message', onAttachMsg);
    ws.send(
      JSON.stringify({
        type: 'attach',
        protocol: 1,
        clientInfo: { platform: 'swift', deviceLabel: 'pyric-crashlytics-error-recording' },
        capabilities: [DOC_VALUE_ENCODING_CAPABILITY],
      }),
    );
  });

  ws.on('message', (raw) => {
    const parsed = JSON.parse(String(raw)) as BridgeMessage;
    if (parsed.type === 'worker-res') {
      const waiter = waiters.get(parsed.id);
      if (waiter !== undefined) {
        waiters.delete(parsed.id);
        waiter(parsed);
      }
    }
  });

  return {
    ws,
    async sendOp(op: Record<string, unknown>): Promise<WorkerResFrame> {
      sequence += 1;
      const id = `swift-err-op-${sequence}`;
      return await new Promise<WorkerResFrame>((resolveRes, rejectRes) => {
        const timer = setTimeout(() => {
          waiters.delete(id);
          rejectRes(new Error(`Timed out waiting for ${id}`));
        }, 5_000);
        waiters.set(id, (frame) => {
          clearTimeout(timer);
          resolveRes(frame);
        });
        ws.send(JSON.stringify({ type: 'worker-op', id, op }));
      });
    },
    async close(): Promise<void> {
      if (ws.readyState === WebSocket.CLOSED) {
        return;
      }
      await new Promise<void>((resolveClosed) => {
        const fallback = setTimeout(() => resolveClosed(), 250);
        ws.once('close', () => {
          clearTimeout(fallback);
          resolveClosed();
        });
        ws.close(1000, 'done');
      });
    },
  };
}
