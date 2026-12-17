import { expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { resolve } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { createMemoryBackend } from 'pyric/sandbox';
import type { AppCheck } from 'pyric-admin/app-check';
import {
  WORKER_PORT_CAPABILITY,
  WORKER_RELAY_CAPABILITY,
  type BridgeMessage,
  type WorkerResFrame,
} from '../../src/bridge/protocol.js';
import { createBridge } from '../../src/bridge/server/bridge.js';
import { attachPeer } from '../../src/bridge/server/peer.js';
import type { HostedPersistence } from '../../src/serve/hosted/persistence.js';
import { createHostedRuntime } from '../../src/serve/hosted/runtime.js';

export const REPO_ROOT = resolve(import.meta.dir, '../../../..');
export const KT_CLIENT_DIR = resolve(REPO_ROOT, 'packages/kt-client');
export const PROJECT_ID = 'demo-kotlin-crashlytics';
export const ANDROID_APP_ID = '1:777777777777:android:kotlincrashlytics';

function makeInMemoryHostedPersistence(): HostedPersistence {
  const storageStub = {
    scoped: () => storageStub,
    reset: async () => {},
    close: async () => {},
    objectFile: async () => undefined,
    uploadProgress: async () => undefined,
    appendUpload: async () => ({ received: 0, size: 0 }),
  } as unknown as HostedPersistence['storage'];
  const seedFn = async () => false;
  return {
    backend: {
      ...createMemoryBackend(),
      retryFailedFlush: false,
    } as unknown as HostedPersistence['backend'],
    storage: storageStub,
    checkpoints: {} as HostedPersistence['checkpoints'],
    state: { seed: seedFn } as unknown as HostedPersistence['state'],
    repairedObjects: [],
    sweep: Promise.resolve({ removed: 0, bytesRemoved: 0 }),
    close: () => {},
    status: () => ({
      state: 'healthy' as const,
      commits: 0,
      lastCommitMs: 0,
      maxCommitMs: 0,
      failedAt: null,
    }),
    onFailure: () => () => {},
    markUnhealthy: () => {},
    seed: seedFn as unknown as HostedPersistence['seed'],
  };
}

export interface AttachedAppCheckTokenRecord {
  appId: string;
  method: string;
  token: string;
}

export interface ObservedCrashlyticsTraffic {
  attachedAppCheckMethods: Set<string>;
  attachedAppCheckTokens: AttachedAppCheckTokenRecord[];
  unattachedCrashlyticsMethodsByAppId: Map<string, string[]>;
  protocolErrorCloses: number[];
  failedCrashlyticsOps: Array<{ method: string; error: unknown }>;
  recordErrorOps: Array<Record<string, unknown>>;
  setCustomKeysOps: Array<Record<string, unknown>>;
  setCollectionEnabledOpsByAppId: Map<string, Array<boolean | null | undefined>>;
  methodsByAppId: Map<string, string[]>;
}

function appendToMapArray<T>(map: Map<string, T[]>, key: string, item: T): void {
  const existing = map.get(key);
  if (existing === undefined) {
    map.set(key, [item]);
  } else {
    existing.push(item);
  }
}

function recordCrashlyticsInboundOp(
  traffic: ObservedCrashlyticsTraffic,
  pendingMethods: Map<string, string>,
  id: string,
  opRecord: Record<string, unknown>,
): void {
  const method = opRecord.method;
  if (typeof method !== 'string' || !method.startsWith('crashlytics.')) {
    return;
  }
  pendingMethods.set(id, method);
  const appId = typeof opRecord.appId === 'string' ? opRecord.appId : 'default';
  const attached = opRecord.appCheckToken;
  if (typeof attached === 'string' && attached.length > 0) {
    traffic.attachedAppCheckMethods.add(method);
    traffic.attachedAppCheckTokens.push({ appId, method, token: attached });
  } else {
    appendToMapArray(traffic.unattachedCrashlyticsMethodsByAppId, appId, method);
  }
  appendToMapArray(traffic.methodsByAppId, appId, method);
  if (method === 'crashlytics.recordError') {
    traffic.recordErrorOps.push(opRecord);
  } else if (method === 'crashlytics.setCustomKeys') {
    traffic.setCustomKeysOps.push(opRecord);
  } else if (method === 'crashlytics.setCollectionEnabled') {
    const enabledValue = opRecord.enabled as boolean | null | undefined;
    appendToMapArray(traffic.setCollectionEnabledOpsByAppId, appId, enabledValue);
  }
}

export function assertCleanJUnitXml(fileName: string, expectedMinTests: number): string {
  const xmlPath = resolve(KT_CLIENT_DIR, 'build/test-results/test', fileName);
  expect(existsSync(xmlPath)).toBe(true);
  const xml = readFileSync(xmlPath, 'utf8');
  const testsMatch = /\btests="(\d+)"/.exec(xml);
  expect(testsMatch).not.toBeNull();
  let executedTests = 0;
  if (testsMatch !== null && testsMatch[1] !== undefined) {
    executedTests = Number.parseInt(testsMatch[1], 10);
  }
  expect(executedTests).toBeGreaterThanOrEqual(expectedMinTests);
  expect(xml).toContain('skipped="0"');
  expect(xml).toContain('failures="0"');
  expect(xml).toContain('errors="0"');
  return xml;
}

export async function assertValidRs256AppCheckJwt(
  token: string,
  adminAppCheck: AppCheck,
  expectedAppId: string,
  expectedProjectId: string,
): Promise<void> {
  const segments = token.split('.');
  expect(segments.length).toBe(3);
  const headerSegment = segments[0];
  expect(headerSegment).toBeDefined();
  const header = JSON.parse(Buffer.from(headerSegment!, 'base64url').toString('utf8')) as {
    alg?: unknown;
    typ?: unknown;
  };
  expect(header.alg).toBe('RS256');
  expect(header.typ).toBe('JWT');
  const verified = await adminAppCheck.verifyToken(token);
  expect(verified.appId).toBe(expectedAppId);
  expect(verified.token.aud).toContain(`projects/${expectedProjectId}`);
}

export async function startLiveCrashlyticsBridgeHost() {
  const bridge = createBridge({ version: '0.0.0-test', project: PROJECT_ID });
  const sockets = new Set<Socket>();
  const wss = new WebSocketServer({ noServer: true });
  let baseOrigin = 'http://127.0.0.1:0';
  const pendingMethods = new Map<string, string>();
  const traffic: ObservedCrashlyticsTraffic = {
    attachedAppCheckMethods: new Set(),
    attachedAppCheckTokens: [],
    unattachedCrashlyticsMethodsByAppId: new Map(),
    protocolErrorCloses: [],
    failedCrashlyticsOps: [],
    recordErrorOps: [],
    setCustomKeysOps: [],
    setCollectionEnabledOpsByAppId: new Map(),
    methodsByAppId: new Map(),
  };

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
      projectKey: 'kotlin-crashlytics-live-host',
      permissive: true,
    },
    () => baseOrigin,
    (message) => {
      if (message.type === 'worker-res') {
        const method = pendingMethods.get(message.id);
        if (method !== undefined) {
          pendingMethods.delete(message.id);
          if (!message.ok) {
            traffic.failedCrashlyticsOps.push({ method, error: message.error });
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
        recordCrashlyticsInboundOp(traffic, pendingMethods, inbound.id, opRecord);
      }
      hostedRuntime.receive(inbound);
    },
    [],
    'kotlin-crashlytics-sandbox-peer',
    [WORKER_RELAY_CAPABILITY, WORKER_PORT_CAPABILITY],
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
        ws.on('close', (code) => {
          if (code === 1002 || code === 1008) {
            traffic.protocolErrorCloses.push(code);
          }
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

export function detectCompatibleJavaMajor(): number | null {
  let javaBin = 'java';
  const javaHome = process.env.JAVA_HOME;
  if (typeof javaHome === 'string' && javaHome.length > 0) {
    const candidate = resolve(javaHome, 'bin/java');
    if (existsSync(candidate)) {
      javaBin = candidate;
    }
  }
  const probe = spawnSync(javaBin, ['-version'], { encoding: 'utf8' });
  if (probe.error !== undefined) {
    return null;
  }
  let combined = '';
  if (typeof probe.stderr === 'string') {
    combined += probe.stderr;
  }
  if (typeof probe.stdout === 'string') {
    combined += `\n${probe.stdout}`;
  }
  const match = /version "(\d+)(?:[."]|$)/.exec(combined);
  if (match === null || match[1] === undefined) {
    return null;
  }
  const major = Number.parseInt(match[1], 10);
  if (Number.isNaN(major)) {
    return null;
  }
  return major;
}

export const requireKotlinLive = process.env.PYRIC_REQUIRE_KOTLIN_LIVE === '1';
const isGenericCiShard = process.env.CI === 'true' && !requireKotlinLive;
export const detectedJavaMajor = detectCompatibleJavaMajor();
export const hasCompatibleJdk =
  detectedJavaMajor !== null && detectedJavaMajor >= 11 && detectedJavaMajor <= 24;
export const shouldSkipGradleRun = !requireKotlinLive && (isGenericCiShard || !hasCompatibleJdk);

export async function openAttachedClient(bridgeUrl: string, idPrefix: string) {
  const ws = new WebSocket(bridgeUrl);
  const replies = new Map<string, (frame: WorkerResFrame) => void>();
  await once(ws, 'open');
  await new Promise<void>((resolveAck) => {
    const onMsg = (raw: WebSocket.RawData) => {
      const frame = JSON.parse(String(raw)) as BridgeMessage;
      if (frame.type === 'attach-ack') {
        ws.off('message', onMsg);
        resolveAck();
      }
    };
    ws.on('message', onMsg);
    ws.send(JSON.stringify({ type: 'attach', protocol: 1, capabilities: [] }));
  });
  ws.on('message', (raw) => {
    const frame = JSON.parse(String(raw)) as BridgeMessage;
    if (frame.type === 'worker-res') {
      const handler = replies.get(frame.id);
      if (handler !== undefined) {
        replies.delete(frame.id);
        handler(frame);
      }
    }
  });
  let seq = 0;
  const sendOp = (op: Record<string, unknown>): Promise<WorkerResFrame> => {
    seq += 1;
    const id = `${idPrefix}-${seq}`;
    return new Promise((resolveRes) => {
      replies.set(id, resolveRes);
      ws.send(JSON.stringify({ type: 'worker-op', id, op }));
    });
  };
  return { ws, sendOp };
}
