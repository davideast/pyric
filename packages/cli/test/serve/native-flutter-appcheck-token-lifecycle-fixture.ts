import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { WebSocketServer } from 'ws';
import {
  WORKER_PORT_CAPABILITY,
  WORKER_RELAY_CAPABILITY,
  type BridgeMessage,
  type WorkerResFrame,
} from '../../src/bridge/protocol.js';
import { createBridge } from '../../src/bridge/server/bridge.js';
import { attachPeer } from '../../src/bridge/server/peer.js';
import { createHostedRuntime } from '../../src/serve/hosted/runtime.js';
import {
  makeInMemoryHostedPersistence,
  PROJECT_ID,
  REPO_ROOT,
} from './native-flutter-appcheck-live-host-fixture.js';

type AppCheckMintMethod = 'appCheck.getToken' | 'appCheck.getLimitedUseToken';

export interface LifecycleMintRequest {
  method: AppCheckMintMethod;
  appId: string | undefined;
  projectId: string | undefined;
  provider: string | undefined;
  forceRefresh: boolean | undefined;
  hasForceRefreshKey: boolean;
  hasSecretField: boolean;
  receivedAtMs: number;
}

interface LifecycleMintedReply {
  method: AppCheckMintMethod;
  appId: string | undefined;
  projectId: string | undefined;
  token: string;
  expireTimeMillis: number;
}

interface LifecycleTraffic {
  mintRequests: LifecycleMintRequest[];
  standardReplies: LifecycleMintedReply[];
  limitedReplies: LifecycleMintedReply[];
  injectedFailures: Array<{ method: AppCheckMintMethod; appId: string; code: string }>;
  replayedReplies: Array<{ appId: string; token: string; expireTimeMillis: number }>;
  attachedTokens: Array<{ method: string; appCheckToken: string }>;
  openedSockets: number;
  closedSockets: number;
}

interface PendingMint {
  method: AppCheckMintMethod;
  appId: string | undefined;
  projectId: string | undefined;
  hold: boolean;
  seq: number;
}

interface HeldReply {
  appId: string;
  seq: number;
  deliver: () => void;
}

interface HeldWaiter {
  appId: string;
  count: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (seqs: number[]) => void;
  reject: (error: Error) => void;
}

interface ArmedFailure {
  code: string;
  message: string;
}

function pendingKey(clientSessionId: string | undefined, id: string): string {
  return `${clientSessionId ?? ''}\0${id}`;
}

function faultKey(method: AppCheckMintMethod, appId: string): string {
  return `${method}\0${appId}`;
}

function isMintMethod(value: unknown): value is AppCheckMintMethod {
  return value === 'appCheck.getToken' || value === 'appCheck.getLimitedUseToken';
}

function readOptionalString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  return undefined;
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
  });
  res.end(encoded);
}

/**
 * Boots a real `HostedRuntime` WebSocket bridge for native App Check
 * token-lifecycle conformance, with loopback-only `/__test/*` routes that hold
 * or reorder outbound `worker-res` frames, arm single-shot error replies, and
 * drive the host sandbox clock via `hostedRuntime.runMethod`.
 */
export async function startTokenLifecycleLiveHost(
  options: { projectId?: string; projectKey?: string } = {},
) {
  const projectId = options.projectId ?? PROJECT_ID;
  const projectKey = options.projectKey ?? 'flutter-appcheck-token-lifecycle-host';
  const bridge = createBridge({
    mode: 'sandbox',
    project: projectId,
    projectKey: REPO_ROOT,
    version: '0.0.0-test',
  });
  const sockets = new Set<Socket>();
  const wss = new WebSocketServer({ noServer: true });
  const clockConnection = {};
  let baseOrigin = 'http://127.0.0.1:0';
  let closed = false;

  const traffic: LifecycleTraffic = {
    mintRequests: [],
    standardReplies: [],
    limitedReplies: [],
    injectedFailures: [],
    replayedReplies: [],
    attachedTokens: [],
    openedSockets: 0,
    closedSockets: 0,
  };

  const pendingByKey = new Map<string, PendingMint>();
  const heldStandardAppIds = new Set<string>();
  const heldSeqCounter = new Map<string, number>();
  const heldTotalArrived = new Map<string, number>();
  const heldReplies = new Map<string, HeldReply>();
  const heldWaiters = new Set<HeldWaiter>();
  const armedFailures = new Map<string, ArmedFailure[]>();
  const lastStandardReplyByAppId = new Map<string, LifecycleMintedReply>();
  const armedReplays = new Map<string, Array<{ expireTimeMillis: number | undefined }>>();

  function heldKey(appId: string, seq: number): string {
    return `${appId}\0${seq}`;
  }

  function nextHeldSeq(appId: string): number {
    const next = heldSeqCounter.get(appId) ?? 0;
    heldSeqCounter.set(appId, next + 1);
    return next;
  }

  function activeHeldSeqs(appId: string): number[] {
    const seqs: number[] = [];
    for (const entry of heldReplies.values()) {
      if (entry.appId === appId) {
        seqs.push(entry.seq);
      }
    }
    return seqs.sort((a, b) => a - b);
  }

  function recordHeldReply(appId: string, seq: number, deliver: () => void): void {
    heldReplies.set(heldKey(appId, seq), { appId, seq, deliver });
    const arrived = (heldTotalArrived.get(appId) ?? 0) + 1;
    heldTotalArrived.set(appId, arrived);
    for (const waiter of [...heldWaiters]) {
      if (waiter.appId === appId && arrived >= waiter.count) {
        heldWaiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(activeHeldSeqs(appId));
      }
    }
  }

  function waitForHeld(appId: string, count: number): Promise<number[]> {
    const arrived = heldTotalArrived.get(appId) ?? 0;
    if (arrived >= count) {
      return Promise.resolve(activeHeldSeqs(appId));
    }
    return new Promise<number[]>((resolve, reject) => {
      const waiter: HeldWaiter = {
        appId,
        count,
        timer: setTimeout(() => {
          heldWaiters.delete(waiter);
          reject(new Error(`Timed out waiting for ${count} held replies for ${appId}`));
        }, 10_000),
        resolve,
        reject,
      };
      heldWaiters.add(waiter);
    });
  }

  function popArmedFailure(method: AppCheckMintMethod, appId: string): ArmedFailure | undefined {
    const key = faultKey(method, appId);
    const queue = armedFailures.get(key);
    if (queue === undefined || queue.length === 0) {
      return undefined;
    }
    const next = queue.shift();
    if (queue.length === 0) {
      armedFailures.delete(key);
    }
    return next;
  }

  function popArmedReplay(appId: string): { expireTimeMillis: number | undefined } | undefined {
    const queue = armedReplays.get(appId);
    if (queue === undefined || queue.length === 0) {
      return undefined;
    }
    const next = queue.shift();
    if (queue.length === 0) {
      armedReplays.delete(appId);
    }
    return next;
  }

  function sendReplayFrame(
    id: string,
    clientSessionId: string | undefined,
    token: string,
    expireTimeMillis: number,
  ): void {
    if (closed) return;
    const frame: WorkerResFrame = {
      type: 'worker-res',
      id,
      clientSessionId,
      ok: true,
      value: { token, expireTimeMillis },
    };
    bridge.handleSandboxMessage(frame);
  }

  function sendErrorFrame(
    id: string,
    clientSessionId: string | undefined,
    failure: ArmedFailure,
  ): void {
    if (closed) return;
    const frame: WorkerResFrame = {
      type: 'worker-res',
      id,
      clientSessionId,
      ok: false,
      error: { code: failure.code, message: failure.message },
    };
    bridge.handleSandboxMessage(frame);
  }

  const hostedRuntime = await createHostedRuntime(
    {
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
      projectKey,
      permissive: true,
    },
    () => baseOrigin,
    (message: BridgeMessage) => {
      if (message.type === 'worker-res') {
        const key = pendingKey(message.clientSessionId, message.id);
        const pending = pendingByKey.get(key);
        if (pending !== undefined) {
          pendingByKey.delete(key);
          if (message.ok) {
            const payload = message.value as { token?: unknown; expireTimeMillis?: unknown } | null;
            const hasToken =
              payload !== null &&
              typeof payload === 'object' &&
              typeof payload.token === 'string' &&
              typeof payload.expireTimeMillis === 'number';
            if (hasToken) {
              const reply: LifecycleMintedReply = {
                method: pending.method,
                appId: pending.appId,
                projectId: pending.projectId,
                token: payload.token as string,
                expireTimeMillis: payload.expireTimeMillis as number,
              };
              if (pending.method === 'appCheck.getToken') {
                traffic.standardReplies.push(reply);
                if (pending.appId !== undefined) {
                  lastStandardReplyByAppId.set(pending.appId, reply);
                }
              } else {
                traffic.limitedReplies.push(reply);
              }
            }
          }
          if (pending.hold && pending.appId !== undefined) {
            recordHeldReply(pending.appId, pending.seq, () => {
              if (!closed) {
                bridge.handleSandboxMessage(message);
              }
            });
            return;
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
        if (typeof method === 'string' && !isMintMethod(method)) {
          const attached = opRecord.appCheckToken;
          if (typeof attached === 'string') {
            traffic.attachedTokens.push({ method, appCheckToken: attached });
          }
        }
        if (isMintMethod(method)) {
          const appId = readOptionalString(opRecord.appId);
          const projectId = readOptionalString(opRecord.projectId);
          const provider = readOptionalString(opRecord.provider);
          let forceRefresh: boolean | undefined;
          if (typeof opRecord.forceRefresh === 'boolean') {
            forceRefresh = opRecord.forceRefresh;
          }
          traffic.mintRequests.push({
            method,
            appId,
            projectId,
            provider,
            forceRefresh,
            hasForceRefreshKey: 'forceRefresh' in opRecord,
            hasSecretField: 'debugToken' in opRecord || 'siteKey' in opRecord,
            receivedAtMs: Date.now(),
          });

          const appKey = appId ?? '';
          const shouldHold = method === 'appCheck.getToken' && heldStandardAppIds.has(appKey);
          const failure = popArmedFailure(method, appKey);
          if (failure !== undefined) {
            traffic.injectedFailures.push({ method, appId: appKey, code: failure.code });
            if (shouldHold) {
              const seq = nextHeldSeq(appKey);
              recordHeldReply(appKey, seq, () => {
                sendErrorFrame(inbound.id, inbound.clientSessionId, failure);
              });
            } else {
              queueMicrotask(() => {
                sendErrorFrame(inbound.id, inbound.clientSessionId, failure);
              });
            }
            return;
          }

          if (method === 'appCheck.getToken') {
            const replay = popArmedReplay(appKey);
            const previous = lastStandardReplyByAppId.get(appKey);
            if (replay !== undefined && previous !== undefined) {
              const expireTimeMillis = replay.expireTimeMillis ?? previous.expireTimeMillis;
              traffic.replayedReplies.push({ appId: appKey, token: previous.token, expireTimeMillis });
              if (shouldHold) {
                const seq = nextHeldSeq(appKey);
                recordHeldReply(appKey, seq, () => {
                  sendReplayFrame(inbound.id, inbound.clientSessionId, previous.token, expireTimeMillis);
                });
              } else {
                queueMicrotask(() => {
                  sendReplayFrame(inbound.id, inbound.clientSessionId, previous.token, expireTimeMillis);
                });
              }
              return;
            }
          }

          const seq = shouldHold ? nextHeldSeq(appKey) : -1;
          pendingByKey.set(pendingKey(inbound.clientSessionId, inbound.id), {
            method,
            appId,
            projectId,
            hold: shouldHold,
            seq,
          });
        }
      }
      hostedRuntime.receive(inbound);
    },
    [],
    hostedRuntime.instanceId,
    [WORKER_RELAY_CAPABILITY, WORKER_PORT_CAPABILITY],
  );

  function runClockMethod(key: string, args: Record<string, unknown>) {
    return hostedRuntime.runMethod(
      {
        instanceId: hostedRuntime.instanceId,
        projectDir: REPO_ROOT,
        key,
        args,
        allowProduction: false,
      },
      clockConnection,
    );
  }

  async function handleControlRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = (req.url ?? '').split('?')[0] ?? '';
    if (req.method !== 'POST') {
      sendJson(res, 404, { ok: false, error: 'not found' });
      return;
    }
    const body = await readJsonBody(req);
    if (pathname === '/__test/hold') {
      const appId = String(body.appId ?? '');
      if (body.enabled === true) {
        heldStandardAppIds.add(appId);
      } else {
        heldStandardAppIds.delete(appId);
      }
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === '/__test/wait-held') {
      const appId = String(body.appId ?? '');
      const count = Number(body.count ?? 1);
      const seqs = await waitForHeld(appId, count);
      sendJson(res, 200, { ok: true, seqs });
      return;
    }
    if (pathname === '/__test/release') {
      const appId = String(body.appId ?? '');
      const seq = Number(body.seq);
      const key = heldKey(appId, seq);
      const entry = heldReplies.get(key);
      if (entry === undefined) {
        sendJson(res, 404, { ok: false, error: `No held reply for ${appId} seq ${seq}` });
        return;
      }
      heldReplies.delete(key);
      entry.deliver();
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === '/__test/fail-next') {
      const method = body.method;
      if (!isMintMethod(method)) {
        sendJson(res, 400, { ok: false, error: 'Invalid mint method' });
        return;
      }
      const appId = String(body.appId ?? '');
      const code = typeof body.code === 'string' ? body.code : 'appCheck/throttled';
      const message = typeof body.message === 'string' ? body.message : 'Injected test failure.';
      const key = faultKey(method, appId);
      const queue = armedFailures.get(key) ?? [];
      queue.push({ code, message });
      armedFailures.set(key, queue);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === '/__test/replay-last') {
      const appId = String(body.appId ?? '');
      if (!lastStandardReplyByAppId.has(appId)) {
        sendJson(res, 404, { ok: false, error: `No prior standard reply for ${appId}` });
        return;
      }
      let expireTimeMillis: number | undefined;
      if (typeof body.expireTimeMillis === 'number' && Number.isFinite(body.expireTimeMillis)) {
        expireTimeMillis = body.expireTimeMillis;
      }
      const queue = armedReplays.get(appId) ?? [];
      queue.push({ expireTimeMillis });
      armedReplays.set(appId, queue);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === '/__test/clock/set') {
      const outcome = await runClockMethod('sandbox.setClock', {
        isoTime: String(body.isoTime ?? ''),
      });
      sendJson(res, outcome.ok ? 200 : 400, { ok: outcome.ok, summary: outcome.summary, data: outcome.data });
      return;
    }
    if (pathname === '/__test/clock/advance') {
      const outcome = await runClockMethod('sandbox.advanceClock', { ms: Number(body.ms) });
      sendJson(res, outcome.ok ? 200 : 400, { ok: outcome.ok, summary: outcome.summary, data: outcome.data });
      return;
    }
    if (pathname === '/__test/clock/reset') {
      const outcome = await runClockMethod('sandbox.resetClock', {});
      sendJson(res, outcome.ok ? 200 : 400, { ok: outcome.ok, summary: outcome.summary, data: outcome.data });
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
    if (req.url === '/__pyric/sandbox') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        traffic.openedSockets += 1;
        ws.on('close', () => {
          traffic.closedSockets += 1;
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
    baseOrigin,
    runClockMethod,
    traffic,
    async close() {
      closed = true;
      for (const waiter of heldWaiters) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('Lifecycle live host closed'));
      }
      heldWaiters.clear();
      heldReplies.clear();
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
