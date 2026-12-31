/**
 * Loopback `HostedRuntime` WebSocket fixture and RS256 App Check JWT verifier
 * for `native-flutter-crashlytics-security-conformance.test.ts`.
 */
import 'fake-indexeddb/auto';
import { expect } from 'bun:test';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { createMemoryBackend } from 'pyric/sandbox';
import type { AppCheck } from 'pyric-admin/app-check';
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
import type { PyricWriteRefusal } from '../../src/serve/hosted/own-writes.js';
import type { HostedPersistence } from '../../src/serve/hosted/persistence.js';
import { createHostedRuntime } from '../../src/serve/hosted/runtime.js';
import type { InitPayload } from '../../src/serve/init-payload.js';

const REPO_ROOT = resolve(import.meta.dir, '../../../..');
export const SECURITY_PROJECT_ID = 'demo-flutter-crashlytics-live';
const THROTTLED_APPCHECK_PROJECT_ID = 'demo-fault-crashlytics-appcheck-throttled';

export const MUTATING_CRASHLYTICS_METHODS = [
  'crashlytics.setCollectionEnabled',
  'crashlytics.setUserId',
  'crashlytics.setCustomKeys',
  'crashlytics.log',
  'crashlytics.recordError',
  'crashlytics.sendUnsentReports',
  'crashlytics.deleteUnsentReports',
  'crashlytics.flush',
] as const;

type FaultReply =
  | { readonly kind: 'error'; readonly code: string; readonly message: string }
  | { readonly kind: 'ok'; readonly value: unknown }
  | { readonly kind: 'malformed-res' };

const STATIC_APP_FAULTS: Readonly<Record<string, FaultReply>> = {
  'fl-sec-fault-prefix-lower': {
    kind: 'error',
    code: 'crashlytics/live-refused',
    message: 'Blocked by live-mode policy.',
  },
  'fl-sec-fault-prefix-upper': {
    kind: 'error',
    code: 'CRASHLYTICS/PERMISSION_DENIED',
    message: 'Permission denied by host policy.',
  },
  'fl-sec-fault-prefix-plugin-snake': {
    kind: 'error',
    code: 'firebase_crashlytics/INVALID_ARGUMENT',
    message: 'Invalid Crashlytics payload.',
  },
  'fl-sec-fault-prefix-plugin-kebab': {
    kind: 'error',
    code: 'firebase-crashlytics/invalid-endpoint',
    message: 'Endpoint is not loopback.',
  },
  'fl-sec-fault-prefix-spaced': {
    kind: 'error',
    code: '  crashlytics / QUOTA_EXCEEDED  ',
    message: 'Report quota exceeded.',
  },
  'fl-sec-fault-trailing-slash': {
    kind: 'error',
    code: 'crashlytics/',
    message: 'Empty Crashlytics subcode.',
  },
  'fl-sec-fault-plugin-trailing-slash': {
    kind: 'error',
    code: 'firebase_crashlytics/   ',
    message: 'Blank plugin subcode.',
  },
  'fl-sec-fault-blank-code': {
    kind: 'error',
    code: '   ',
    message: 'Blank error code.',
  },
  'fl-sec-fault-foreign-prefix': {
    kind: 'error',
    code: 'app/app-deleted',
    message: 'Firebase App was deleted.',
  },
  'fl-sec-fault-malformed-res': { kind: 'malformed-res' },
  'fl-sec-fault-bad-count': { kind: 'ok', value: { count: 'not-a-number' } },
};

const FAIL_ONCE_METHODS = new Set<string>([
  'crashlytics.setCollectionEnabled',
  'crashlytics.setUserId',
  'crashlytics.setCustomKeys',
  'crashlytics.log',
  'crashlytics.recordError',
]);

function makeControllablePersistence(): {
  readonly persistence: HostedPersistence;
  markUnhealthy(): void;
} {
  let state: 'healthy' | 'unhealthy' = 'healthy';
  let failedAt: number | null = null;
  const listeners = new Set<(status: unknown) => void>();
  const currentStatus = () => ({
    state,
    commits: 0,
    lastCommitMs: 0,
    maxCommitMs: 0,
    failedAt,
  });
  const markUnhealthy = (): void => {
    if (state === 'unhealthy') return;
    state = 'unhealthy';
    failedAt = Date.now();
    const snapshot = currentStatus();
    for (const listener of listeners) {
      listener(snapshot);
    }
  };
  const storageStub = {
    scoped: () => storageStub,
    reset: async () => {},
    close: async () => {},
    objectFile: async () => undefined,
    uploadProgress: async () => undefined,
    appendUpload: async () => ({ received: 0, size: 0 }),
  };
  const persistence = {
    backend: createMemoryBackend(),
    storage: storageStub,
    checkpoints: {},
    state: { seed: async () => false },
    seed: async () => false,
    repairedObjects: [],
    sweep: Promise.resolve({ removed: 0, bytesRemoved: 0 }),
    close: () => {},
    status: currentStatus,
    onFailure: (listener: (status: unknown) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    markUnhealthy,
  } as unknown as HostedPersistence;
  return { persistence, markUnhealthy };
}

function buildFaultFrame(
  id: string,
  clientSessionId: string | undefined,
  fault: FaultReply,
): BridgeMessage {
  if (fault.kind === 'ok') {
    const frame: WorkerResFrame = {
      type: 'worker-res',
      id,
      clientSessionId,
      ok: true,
      value: fault.value,
    };
    return frame;
  }
  if (fault.kind === 'error') {
    const frame: WorkerResFrame = {
      type: 'worker-res',
      id,
      clientSessionId,
      ok: false,
      error: { code: fault.code, message: fault.message },
    };
    return frame;
  }
  return {
    type: 'worker-res',
    id,
    clientSessionId,
    ok: false,
    error: undefined,
  } as unknown as BridgeMessage;
}

interface ObservedMintRequest {
  readonly method: 'appCheck.getToken' | 'appCheck.getLimitedUseToken';
  readonly appId: string | undefined;
  readonly projectId: string | undefined;
  readonly forceRefresh: boolean | undefined;
  readonly hasAppCheckToken: boolean;
}

interface ObservedSecurityTraffic {
  readonly opsByAppId: Map<string, Array<Record<string, unknown>>>;
  readonly methodsByAppId: Map<string, string[]>;
  readonly failedOps: Array<{ readonly method: string; readonly code: string | undefined }>;
  readonly mintRequests: ObservedMintRequest[];
  readonly mintedTokens: string[];
  readonly injectedFaults: string[];
  readonly protocolErrorCloses: number[];
  openedSockets: number;
  closedSockets: number;
}

interface SecurityHostOptions {
  readonly enableFaults?: boolean;
  readonly ownWriteRefusal?: PyricWriteRefusal;
  readonly liveCrashlyticsCapture?: boolean;
  readonly unhealthyPersistence?: boolean;
  readonly maxFrameBytes?: number;
}

interface SecurityCrashlyticsHost {
  readonly wsUrl: string;
  readonly traffic: ObservedSecurityTraffic;
  waitForSocketsClosed(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

function appendToMapList<T>(map: Map<string, T[]>, key: string, item: T): void {
  const existing = map.get(key);
  if (existing === undefined) {
    map.set(key, [item]);
    return;
  }
  existing.push(item);
}

function pendingKey(clientSessionId: unknown, id: string): string {
  if (typeof clientSessionId === 'string') {
    return `${clientSessionId}:${id}`;
  }
  return `:${id}`;
}

function readOptionalString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  return undefined;
}

function resolveAppBucket(opRecord: Record<string, unknown>): string {
  if (typeof opRecord.appId === 'string' && opRecord.appId.length > 0) {
    return opRecord.appId;
  }
  return 'default';
}

function recordInboundTraffic(
  traffic: ObservedSecurityTraffic,
  pendingMethods: Map<string, string>,
  clientSessionId: unknown,
  id: string,
  opRecord: Record<string, unknown>,
): string | null {
  const method = opRecord.method;
  if (typeof method !== 'string') return null;
  if (method === 'appCheck.getToken' || method === 'appCheck.getLimitedUseToken') {
    pendingMethods.set(pendingKey(clientSessionId, id), method);
    let forceRefresh: boolean | undefined;
    if (typeof opRecord.forceRefresh === 'boolean') {
      forceRefresh = opRecord.forceRefresh;
    }
    traffic.mintRequests.push({
      method,
      appId: readOptionalString(opRecord.appId),
      projectId: readOptionalString(opRecord.projectId),
      forceRefresh,
      hasAppCheckToken: Object.hasOwn(opRecord, 'appCheckToken'),
    });
    return method;
  }
  if (!method.startsWith('crashlytics.')) return method;
  pendingMethods.set(pendingKey(clientSessionId, id), method);
  const appId = resolveAppBucket(opRecord);
  appendToMapList(traffic.methodsByAppId, appId, method);
  appendToMapList(traffic.opsByAppId, appId, structuredClone(opRecord));
  return method;
}

async function closeServer(wss: WebSocketServer, sockets: Set<WebSocket>): Promise<void> {
  for (const socket of sockets) {
    socket.terminate();
  }
  sockets.clear();
  await new Promise<void>((resolveClose) => {
    const fallback = setTimeout(() => resolveClose(), 200);
    fallback.unref();
    wss.close(() => {
      clearTimeout(fallback);
      resolveClose();
    });
  });
}

export function makeLiveWriteRefusal(): PyricWriteRefusal {
  return (write) =>
    Object.assign(new Error(`Refused live write: ${write.action}`), {
      code: 'PYRIC_LIVE_REFUSED',
    });
}

export async function assertValidRs256AppCheckJwt(
  token: unknown,
  adminAppCheck: AppCheck,
  expectedAppId: string,
  expectedProjectId: string = SECURITY_PROJECT_ID,
): Promise<string> {
  expect(typeof token).toBe('string');
  const jwt = token as string;
  const segments = jwt.split('.');
  expect(segments).toHaveLength(3);
  const headerSegment = segments[0];
  expect(headerSegment).toBeDefined();
  const header = JSON.parse(Buffer.from(headerSegment!, 'base64url').toString('utf8')) as {
    alg?: unknown;
    typ?: unknown;
  };
  expect(header.alg).toBe('RS256');
  expect(header.typ).toBe('JWT');
  const verified = await adminAppCheck.verifyToken(jwt);
  expect(verified.appId).toBe(expectedAppId);
  expect(verified.token.sub).toBe(expectedAppId);
  expect(verified.token.aud).toContain(`projects/${expectedProjectId}`);
  expect(verified.token.exp - verified.token.iat).toBe(3600);
  const jti = (verified.token as { jti?: unknown }).jti;
  expect(typeof jti).toBe('string');
  return jti as string;
}

export async function startSecurityCrashlyticsHost(
  options: SecurityHostOptions = {},
): Promise<SecurityCrashlyticsHost> {
  const sockets = new Set<WebSocket>();
  const deferredTimers = new Set<ReturnType<typeof setTimeout>>();
  const pendingMethods = new Map<string, string>();
  const failOnceSeen = new Set<string>();
  let closed = false;
  const traffic: ObservedSecurityTraffic = {
    opsByAppId: new Map(),
    methodsByAppId: new Map(),
    failedOps: [],
    mintRequests: [],
    mintedTokens: [],
    injectedFaults: [],
    protocolErrorCloses: [],
    openedSockets: 0,
    closedSockets: 0,
  };

  const wss = new WebSocketServer({
    port: 0,
    host: '127.0.0.1',
    path: '/__pyric/sandbox',
    maxPayload: MAX_BRIDGE_FRAME_BYTES,
  });
  await once(wss, 'listening');
  const address = wss.address();
  if (address === null || typeof address !== 'object') {
    await closeServer(wss, sockets);
    throw new Error('Expected bound IPv4 AddressInfo for security Crashlytics host.');
  }
  const port = (address as AddressInfo).port;
  const wsUrl = `ws://127.0.0.1:${port}/__pyric/sandbox`;
  const bridge = createBridge({
    mode: 'sandbox',
    project: SECURITY_PROJECT_ID,
    projectKey: REPO_ROOT,
    version: '0.0.0-test',
  });

  const { persistence, markUnhealthy } = makeControllablePersistence();
  const runtimeOptions: Parameters<typeof createHostedRuntime>[4] = {
    persistence,
    record: false,
  };
  if (options.ownWriteRefusal !== undefined) {
    runtimeOptions.ownWriteRefusal = options.ownWriteRefusal;
  }
  if (options.liveCrashlyticsCapture === true) {
    runtimeOptions.liveCrashlyticsCapture = true;
  }
  if (options.maxFrameBytes !== undefined) {
    runtimeOptions.maxFrameBytes = options.maxFrameBytes;
  }

  const payload: InitPayload = {
    rules: null,
    rulesHash: null,
    databaseRules: null,
    databaseRulesHash: null,
    databaseInstances: {
      defaultInstance: `${SECURITY_PROJECT_ID}-default-rtdb`,
      projectId: SECURITY_PROJECT_ID,
      rules: {},
    },
    storageRules: null,
    storageRulesHash: null,
    bridgeUrl: wsUrl,
    seed: null,
    capture: false,
    hosted: true,
    permissive: true,
    projectKey: REPO_ROOT,
  };

  const schedule = (delayMs: number, fn: () => void): void => {
    const timer = setTimeout(() => {
      deferredTimers.delete(timer);
      if (!closed) fn();
    }, delayMs);
    timer.unref();
    deferredTimers.add(timer);
  };

  let runtime: Awaited<ReturnType<typeof createHostedRuntime>> | undefined;
  let disconnectHosted: (() => void) | undefined;
  try {
    runtime = await createHostedRuntime(
      payload,
      `http://127.0.0.1:${port}`,
      (message) => {
        if (message.type === 'worker-res') {
          const key = pendingKey(message.clientSessionId, message.id);
          const method = pendingMethods.get(key);
          if (method !== undefined) {
            pendingMethods.delete(key);
            if (!message.ok) {
              traffic.failedOps.push({ method, code: message.error?.code });
            } else if (method === 'appCheck.getToken') {
              const token = (message.value as { token?: unknown } | null)?.token;
              if (typeof token === 'string') traffic.mintedTokens.push(token);
            }
          }
        }
        bridge.handleSandboxMessage(message);
      },
      REPO_ROOT,
      runtimeOptions,
    );
    if (options.unhealthyPersistence === true) {
      markUnhealthy();
    }
    const activeRuntime = runtime;

    const handleFault = (
      inbound: Extract<BridgeMessage, { type: 'worker-op' }>,
      method: string,
      opRecord: Record<string, unknown>,
    ): boolean => {
      if (options.enableFaults !== true) return false;
      const replyFault = (label: string, fault: FaultReply, delayMs = 0): true => {
        pendingMethods.delete(pendingKey(inbound.clientSessionId, inbound.id));
        traffic.injectedFaults.push(label);
        const send = () => {
          bridge.handleSandboxMessage(buildFaultFrame(inbound.id, inbound.clientSessionId, fault));
        };
        if (delayMs > 0) {
          schedule(delayMs, send);
        } else {
          queueMicrotask(() => {
            if (!closed) send();
          });
        }
        return true;
      };

      if (method === 'appCheck.getToken' && opRecord.projectId === THROTTLED_APPCHECK_PROJECT_ID) {
        return replyFault(`${method}:${THROTTLED_APPCHECK_PROJECT_ID}`, {
          kind: 'error',
          code: 'appCheck/throttled',
          message: 'Too many attestation attempts.',
        });
      }
      if (!method.startsWith('crashlytics.')) return false;
      const appId = resolveAppBucket(opRecord);
      const staticFault = STATIC_APP_FAULTS[appId];
      if (staticFault !== undefined) {
        return replyFault(`${method}:${appId}`, staticFault);
      }
      if (appId === 'fl-sec-fault-once' && FAIL_ONCE_METHODS.has(method)) {
        const onceKey = `${inbound.clientSessionId ?? ''}:${method}`;
        if (!failOnceSeen.has(onceKey)) {
          failOnceSeen.add(onceKey);
          return replyFault(`${method}:${appId}`, {
            kind: 'error',
            code: 'crashlytics/unavailable',
            message: `Transient failure on ${method}.`,
          });
        }
      }
      if (appId === 'fl-sec-fault-delay-ok' && method === 'crashlytics.log') {
        traffic.injectedFaults.push(`${method}:${appId}`);
        schedule(120, () => activeRuntime.receive(inbound));
        return true;
      }
      if (appId === 'fl-sec-fault-delay-err' && method === 'crashlytics.log') {
        return replyFault(
          `${method}:${appId}`,
          { kind: 'error', code: 'crashlytics/unavailable', message: 'Delayed bridge failure.' },
          80,
        );
      }
      if (appId === 'fl-sec-fault-delay-timeout' && method === 'crashlytics.log') {
        return replyFault(
          `${method}:${appId}`,
          { kind: 'ok', value: { logged: true, logCount: 0 } },
          400,
        );
      }
      return false;
    };

    disconnectHosted = bridge.registerSandboxPeer(
      (inbound) => {
        if (inbound.type === 'worker-op') {
          const opRecord = inbound.op as Record<string, unknown>;
          const method = recordInboundTraffic(
            traffic,
            pendingMethods,
            inbound.clientSessionId,
            inbound.id,
            opRecord,
          );
          if (method !== null && handleFault(inbound, method, opRecord)) {
            return;
          }
        }
        activeRuntime.receive(inbound);
      },
      [...activeRuntime.toolNames],
      activeRuntime.instanceId,
      [WORKER_PORT_CAPABILITY, WORKER_RELAY_CAPABILITY, DOC_VALUE_ENCODING_CAPABILITY],
    );

    wss.on('connection', (ws) => {
      traffic.openedSockets += 1;
      sockets.add(ws);
      ws.on('close', (code) => {
        sockets.delete(ws);
        traffic.closedSockets += 1;
        if (code === 1002 || code === 1008) traffic.protocolErrorCloses.push(code);
      });
      attachPeer(bridge, ws, false);
    });
  } catch (error) {
    closed = true;
    disconnectHosted?.();
    await closeServer(wss, sockets);
    await runtime?.close();
    throw error;
  }

  const hostedRuntime = runtime;
  const unregisterPeer = disconnectHosted;
  return {
    wsUrl,
    traffic,
    async waitForSocketsClosed(timeoutMs = 1_000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (traffic.closedSockets < traffic.openedSockets && Date.now() < deadline) {
        await new Promise<void>((resolveTick) => setTimeout(resolveTick, 10));
      }
    },
    async close(): Promise<void> {
      closed = true;
      for (const timer of deferredTimers) clearTimeout(timer);
      deferredTimers.clear();
      try {
        await closeServer(wss, sockets);
      } finally {
        unregisterPeer?.();
        await hostedRuntime.close();
      }
    },
  };
}
