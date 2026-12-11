import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { resolve } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { createMemoryBackend } from 'pyric/sandbox';
import {
  WORKER_PORT_CAPABILITY,
  WORKER_RELAY_CAPABILITY,
  type BridgeMessage,
  type WorkerResFrame,
  type WorkerSnapFrame,
} from '../../src/bridge/protocol.js';
import { createBridge } from '../../src/bridge/server/bridge.js';
import { attachPeer } from '../../src/bridge/server/peer.js';
import { createHostedRuntime } from '../../src/serve/hosted/runtime.js';
import { buildSwiftAiScript } from './native-swift-ai-live-host-script.ts';

export const REPO_ROOT = resolve(import.meta.dir, '../../../..');
export const SWIFT_CLIENT_DIR = resolve(REPO_ROOT, 'packages/swift-client');
export const PROJECT_ID = 'demo-swift-ai';
export const IOS_APP_ID = '1:424242424242:ios:swiftaiclient';
export const FORGED_APP_CHECK_TOKEN = 'forged.invalid.jwt';

const TIMEOUT_HOLD_MARKER = 'LIVE_TIMEOUT_HOLD_';
const TIMEOUT_HOLD_DELAY_MS = 1_500;

interface RawRequestShape {
  contents?: Array<{
    parts?: Array<{
      text?: string;
    }>;
  }>;
}

function makeInMemoryHostedPersistence() {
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
    repairedObjects: [],
    sweep: Promise.resolve({ removed: 0, bytesRemoved: 0 }),
    close: () => {},
    status: () => ({ state: 'healthy' as const }),
    onFailure: () => () => {},
    markUnhealthy: () => {},
  };
}

function requestContainsMarker(rawRequest: unknown, marker: string): boolean {
  if (rawRequest === null || typeof rawRequest !== 'object') {
    return false;
  }
  const contents = (rawRequest as RawRequestShape).contents;
  if (!Array.isArray(contents)) {
    return false;
  }
  for (const turn of contents) {
    const parts = turn?.parts;
    if (!Array.isArray(parts)) {
      continue;
    }
    for (const part of parts) {
      if (typeof part?.text === 'string' && part.text.includes(marker)) {
        return true;
      }
    }
  }
  return false;
}

function extractClaimToken(record: Record<string, unknown>): string | null | undefined {
  const appCheckObj = record.appCheck;
  if (appCheckObj !== undefined && appCheckObj !== null && typeof appCheckObj === 'object') {
    const token = (appCheckObj as { token?: unknown }).token;
    if (typeof token === 'string' || token === null) {
      return token;
    }
  }
  if (typeof record.appCheckToken === 'string') {
    return record.appCheckToken;
  }
  return undefined;
}

function extractEngineRecord(record: Record<string, unknown>): Record<string, unknown> | undefined {
  const engine = record.engine;
  if (engine !== undefined && engine !== null && typeof engine === 'object' && !Array.isArray(engine)) {
    return engine as Record<string, unknown>;
  }
  return undefined;
}

function extractRequestRecord(record: Record<string, unknown>): Record<string, unknown> | undefined {
  const request = record.request;
  if (
    request !== undefined &&
    request !== null &&
    typeof request === 'object' &&
    !Array.isArray(request)
  ) {
    return request as Record<string, unknown>;
  }
  return undefined;
}

export interface ObservedSwiftAiTraffic {
  mintedStandardTokens: string[];
  mintedLimitedUseTokens: string[];
  unaryModels: string[];
  streamModels: string[];
  unaryEngines: Array<Record<string, unknown>>;
  streamEngines: Array<Record<string, unknown>>;
  unaryRequests: Array<Record<string, unknown>>;
  streamRequests: Array<Record<string, unknown>>;
  unaryAppCheckClaims: Array<string | null>;
  streamAppCheckClaims: Array<string | null>;
  unsubIds: string[];
  disconnectedClientSessionIds: string[];
  closedWebSocketCount: number;
  delayedTimeoutOpCount: number;
  delayedTimeoutStreamSubIds: string[];
}

export interface StartLiveSwiftAiHostOptions {
  readonly includeDefaultScript?: boolean;
}

export async function startLiveSwiftAiBridgeHost(options: StartLiveSwiftAiHostOptions = {}) {
  let includeDefaultScript = true;
  if (options.includeDefaultScript !== undefined) {
    includeDefaultScript = options.includeDefaultScript;
  }
  const bridge = createBridge({ serverLabel: 'swift-ai-live-host' });
  const sockets = new Set<Socket>();
  const wss = new WebSocketServer({ noServer: true });
  let baseOrigin = 'http://127.0.0.1:0';

  const traffic: ObservedSwiftAiTraffic = {
    mintedStandardTokens: [],
    mintedLimitedUseTokens: [],
    unaryModels: [],
    streamModels: [],
    unaryEngines: [],
    streamEngines: [],
    unaryRequests: [],
    streamRequests: [],
    unaryAppCheckClaims: [],
    streamAppCheckClaims: [],
    unsubIds: [],
    disconnectedClientSessionIds: [],
    closedWebSocketCount: 0,
    delayedTimeoutOpCount: 0,
    delayedTimeoutStreamSubIds: [],
  };
  const pendingMintKindById = new Map<string, 'standard' | 'limited'>();
  const pendingDelayTimers = new Set<ReturnType<typeof setTimeout>>();
  const pendingStreamTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const runtimePayload: Parameters<typeof createHostedRuntime>[0] = {
    rules: null,
    rulesHash: null,
    databaseRules: null,
    databaseRulesHash: null,
    storageRules: null,
    storageRulesHash: null,
    bridgeUrl: null,
    seed: null,
    capture: false,
    hosted: true,
    projectKey: 'swift-ai-live-host',
    permissive: true,
    appOptions: {
      projectId: PROJECT_ID,
      appId: IOS_APP_ID,
    },
  };
  if (includeDefaultScript) {
    runtimePayload.ai = {
      engine: {
        kind: 'scripted',
        script: buildSwiftAiScript(),
      },
    };
  }

  const hostedRuntime = await createHostedRuntime(
    runtimePayload,
    () => baseOrigin,
    (message) => {
      if (message.type === 'worker-res' && message.ok) {
        const mintKind = pendingMintKindById.get(message.id);
        if (mintKind !== undefined) {
          pendingMintKindById.delete(message.id);
          const payload = message.value as { token?: unknown } | null;
          if (payload !== null && typeof payload === 'object' && typeof payload.token === 'string') {
            if (mintKind === 'standard') {
              traffic.mintedStandardTokens.push(payload.token);
            } else {
              traffic.mintedLimitedUseTokens.push(payload.token);
            }
          }
        }
      }
      bridge.handleSandboxMessage(message);
    },
    REPO_ROOT,
    {
      persistence: makeInMemoryHostedPersistence(),
      record: false,
    },
  );

  const unregisterPeer = bridge.registerSandboxPeer(
    (inbound) => {
      if (inbound.type === 'worker-op') {
        const opRecord = inbound.op as Record<string, unknown>;
        const method = opRecord.method;
        if (method === 'appCheck.getToken') {
          pendingMintKindById.set(inbound.id, 'standard');
        } else if (method === 'appCheck.getLimitedUseToken') {
          pendingMintKindById.set(inbound.id, 'limited');
        } else if (method === 'ai.generateContent' || method === 'ai.countTokens') {
          if (typeof opRecord.model === 'string') {
            traffic.unaryModels.push(opRecord.model);
          }
          const engine = extractEngineRecord(opRecord);
          if (engine !== undefined) {
            traffic.unaryEngines.push(engine);
          }
          const requestRecord = extractRequestRecord(opRecord);
          if (requestRecord !== undefined) {
            traffic.unaryRequests.push(requestRecord);
          }
          const claim = extractClaimToken(opRecord);
          if (claim !== undefined) {
            traffic.unaryAppCheckClaims.push(claim);
          }
          if (requestContainsMarker(opRecord.request, TIMEOUT_HOLD_MARKER)) {
            traffic.delayedTimeoutOpCount += 1;
            const timer = setTimeout(() => {
              pendingDelayTimers.delete(timer);
              hostedRuntime.receive(inbound);
            }, TIMEOUT_HOLD_DELAY_MS);
            pendingDelayTimers.add(timer);
            return;
          }
        }
      } else if (inbound.type === 'worker-sub') {
        const subRecord = inbound.sub as Record<string, unknown>;
        const target = subRecord.target as { service?: unknown; op?: unknown } | undefined;
        if (target !== undefined && target.service === 'ai') {
          if (typeof subRecord.model === 'string') {
            traffic.streamModels.push(subRecord.model);
          }
          const engine = extractEngineRecord(subRecord);
          if (engine !== undefined) {
            traffic.streamEngines.push(engine);
          }
          const requestRecord = extractRequestRecord(subRecord);
          if (requestRecord !== undefined) {
            traffic.streamRequests.push(requestRecord);
          }
          const claim = extractClaimToken(subRecord);
          if (claim !== undefined) {
            traffic.streamAppCheckClaims.push(claim);
          }
          if (requestContainsMarker(subRecord.request, TIMEOUT_HOLD_MARKER)) {
            traffic.delayedTimeoutStreamSubIds.push(inbound.subId);
            const timer = setTimeout(() => {
              pendingDelayTimers.delete(timer);
              pendingStreamTimers.delete(inbound.subId);
              hostedRuntime.receive(inbound);
            }, TIMEOUT_HOLD_DELAY_MS);
            pendingDelayTimers.add(timer);
            pendingStreamTimers.set(inbound.subId, timer);
            return;
          }
        }
      } else if (inbound.type === 'worker-unsub') {
        traffic.unsubIds.push(inbound.subId);
        const heldTimer = pendingStreamTimers.get(inbound.subId);
        if (heldTimer !== undefined) {
          clearTimeout(heldTimer);
          pendingStreamTimers.delete(inbound.subId);
          pendingDelayTimers.delete(heldTimer);
          return;
        }
      } else if (
        inbound.type === 'worker-client-disconnect' ||
        inbound.type === 'worker-client-interrupted'
      ) {
        traffic.disconnectedClientSessionIds.push(inbound.clientSessionId);
      }
      hostedRuntime.receive(inbound);
    },
    [],
    'swift-ai-sandbox-peer',
    [WORKER_RELAY_CAPABILITY, WORKER_PORT_CAPABILITY],
    undefined,
    hostedRuntime.instanceId,
  );

  const server = createServer((_req, res) => {
    res.writeHead(404).end();
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (req, socket, head) => {
    if (req.url === '/__pyric/sandbox') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('close', () => {
          traffic.closedWebSocketCount += 1;
        });
        attachPeer(bridge, ws, false);
      });
      return;
    }
    socket.destroy();
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const port = (server.address() as AddressInfo).port;
  baseOrigin = `http://127.0.0.1:${port}`;
  const bridgeUrl = `ws://127.0.0.1:${port}/__pyric/sandbox`;

  return {
    bridgeUrl,
    traffic,
    async close() {
      for (const timer of pendingDelayTimers) {
        clearTimeout(timer);
      }
      pendingDelayTimers.clear();
      pendingStreamTimers.clear();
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

export interface LiveSwiftAiClient {
  sendOp(op: Record<string, unknown>): Promise<WorkerResFrame>;
  runStream(subId: string, sub: Record<string, unknown>): Promise<Array<Record<string, unknown>>>;
  mintStandardAppCheckToken(): Promise<string>;
  close(): Promise<void>;
}

export async function connectLiveSwiftAiClient(
  bridgeUrl: string,
  sessionId: string,
): Promise<LiveSwiftAiClient> {
  const socket = new WebSocket(bridgeUrl);
  const replies = new Map<string, (frame: WorkerResFrame) => void>();
  const snapsBySub = new Map<string, Array<Record<string, unknown>>>();
  const doneWaiters = new Map<string, () => void>();

  socket.on('message', (raw) => {
    const frame = JSON.parse(String(raw)) as BridgeMessage;
    if (frame.type === 'worker-res') {
      const handler = replies.get(frame.id);
      if (handler !== undefined) {
        replies.delete(frame.id);
        handler(frame);
      }
    } else if (frame.type === 'worker-snap') {
      const snap = frame as WorkerSnapFrame;
      let list = snapsBySub.get(snap.subId);
      if (list === undefined) {
        list = [];
        snapsBySub.set(snap.subId, list);
      }
      const val = snap.value as Record<string, unknown>;
      list.push(val);
      if (val.done === true || val.__error !== undefined) {
        const finish = doneWaiters.get(snap.subId);
        if (finish !== undefined) {
          doneWaiters.delete(snap.subId);
          finish();
        }
      }
    }
  });

  await once(socket, 'open');
  const ackPromise = once(socket, 'message');
  socket.send(
    JSON.stringify({
      type: 'attach',
      protocol: 1,
      clientSessionId: sessionId,
      clientInfo: { platform: 'swift', deviceLabel: 'pyric-ai' },
    } satisfies BridgeMessage),
  );
  await ackPromise;

  let seq = 0;
  const sendOp = async (op: Record<string, unknown>): Promise<WorkerResFrame> => {
    seq += 1;
    const id = `${sessionId}-op-${seq}`;
    const replyPromise = new Promise<WorkerResFrame>((resolveReply) => {
      replies.set(id, resolveReply);
    });
    socket.send(JSON.stringify({ type: 'worker-op', id, op } as BridgeMessage));
    return replyPromise;
  };

  const runStream = async (
    subId: string,
    sub: Record<string, unknown>,
  ): Promise<Array<Record<string, unknown>>> => {
    const streamDone = new Promise<void>((resolveDone) => {
      doneWaiters.set(subId, resolveDone);
    });
    socket.send(JSON.stringify({ type: 'worker-sub', subId, sub } as BridgeMessage));
    await streamDone;
    return snapsBySub.get(subId) ?? [];
  };

  const mintStandardAppCheckToken = async (): Promise<string> => {
    const res = await sendOp({
      method: 'appCheck.getToken',
      appId: IOS_APP_ID,
      projectId: PROJECT_ID,
      provider: 'debug',
      forceRefresh: false,
    });
    if (!res.ok) {
      throw new Error('Expected appCheck.getToken to succeed');
    }
    return (res.value as { token: string }).token;
  };

  const close = async (): Promise<void> => {
    if (socket.readyState === WebSocket.CLOSED) {
      return;
    }
    const closed = once(socket, 'close');
    socket.close(1000, 'AI client disconnect');
    await closed;
  };

  return { sendOp, runStream, mintStandardAppCheckToken, close };
}

export async function readHttpJsonBody(req: NodeJS.ReadableStream): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}
