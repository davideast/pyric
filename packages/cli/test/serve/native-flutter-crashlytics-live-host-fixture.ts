/**
 * Loopback `HostedRuntime` WebSocket fixture and `flutter test --machine`
 * runner for `native-flutter-crashlytics-conformance.test.ts`.
 */
import 'fake-indexeddb/auto';
import { expect } from 'bun:test';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { createMemoryBackend } from 'pyric/sandbox';
import {
  DOC_VALUE_ENCODING_CAPABILITY,
  MAX_BRIDGE_FRAME_BYTES,
  WORKER_PORT_CAPABILITY,
  WORKER_RELAY_CAPABILITY,
} from '../../src/bridge/protocol.js';
import { createBridge } from '../../src/bridge/server/bridge.js';
import { attachPeer } from '../../src/bridge/server/peer.js';
import type { HostedPersistence } from '../../src/serve/hosted/persistence.js';
import { createHostedRuntime } from '../../src/serve/hosted/runtime.js';
import type { InitPayload } from '../../src/serve/init-payload.js';

const REPO_ROOT = resolve(import.meta.dir, '../../../..');
const FLUTTER_CLIENT_DIR = join(REPO_ROOT, 'packages/flutter-client');
const PROJECT_ID = 'demo-flutter-crashlytics-live';

export const ALL_CRASHLYTICS_METHODS = [
  'crashlytics.setUserId',
  'crashlytics.setCustomKeys',
  'crashlytics.log',
  'crashlytics.recordError',
  'crashlytics.setCollectionEnabled',
  'crashlytics.checkForUnsentReports',
  'crashlytics.sendUnsentReports',
  'crashlytics.deleteUnsentReports',
  'crashlytics.flush',
  'crashlytics.getState',
] as const;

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

export function detectFlutterBinary(): string | null {
  const fromPath = Bun.which('flutter');
  if (fromPath !== null) return fromPath;
  const home = homedir();
  for (const rel of ['.local/bin/flutter', '.local/flutter/bin/flutter']) {
    const candidate = join(home, rel);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function shouldSkipLiveFlutterRun(
  flutterBinary: string | null,
  env: NodeJS.ProcessEnv,
): boolean {
  if (env.PYRIC_REQUIRE_FLUTTER_LIVE === '1') return false;
  if (env.CI === 'true') return true;
  return flutterBinary === null;
}

interface ObservedCrashlyticsTraffic {
  readonly observedOps: string[];
  readonly attachedAppCheckMethods: Set<string>;
  readonly protocolErrorCloses: number[];
  readonly failedCrashlyticsOps: Array<{ method: string; error: unknown }>;
  readonly methodsByAppId: Map<string, string[]>;
  readonly opsByAppId: Map<string, Array<Record<string, unknown>>>;
  ipv6Connections: number;
}

interface LoopbackCrashlyticsHost {
  readonly wsUrl: string;
  readonly ipv6WsUrl: string | null;
  readonly traffic: ObservedCrashlyticsTraffic;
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

function recordInboundOp(
  traffic: ObservedCrashlyticsTraffic,
  pendingMethods: Map<string, string>,
  clientSessionId: unknown,
  id: string,
  opRecord: Record<string, unknown>,
): void {
  const method = opRecord.method;
  if (typeof method !== 'string') {
    return;
  }
  traffic.observedOps.push(method);
  if (!method.startsWith('crashlytics.')) {
    return;
  }
  pendingMethods.set(pendingKey(clientSessionId, id), method);
  const attached = opRecord.appCheckToken;
  if (typeof attached === 'string' && attached.length > 0) {
    traffic.attachedAppCheckMethods.add(method);
  }
  let appId = 'default';
  if (typeof opRecord.appId === 'string' && opRecord.appId.length > 0) {
    appId = opRecord.appId;
  }
  appendToMapList(traffic.methodsByAppId, appId, method);
  appendToMapList(traffic.opsByAppId, appId, structuredClone(opRecord));
}

async function closeWebSocketServer(
  wss: WebSocketServer,
  sockets: Set<WebSocket>,
): Promise<void> {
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

async function tryBindIpv6WebSocketServer(): Promise<{ wss: WebSocketServer; wsUrl: string } | null> {
  const ipv6Wss = new WebSocketServer({
    port: 0,
    host: '::1',
    path: '/__pyric/sandbox',
    maxPayload: MAX_BRIDGE_FRAME_BYTES,
  });
  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: NodeJS.ErrnoException) => {
        ipv6Wss.off('listening', onListening);
        rejectListen(err);
      };
      const onListening = () => {
        ipv6Wss.off('error', onError);
        resolveListen();
      };
      ipv6Wss.once('error', onError);
      ipv6Wss.once('listening', onListening);
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    await closeWebSocketServer(ipv6Wss, new Set());
    if (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT' || code === 'EACCES') return null;
    throw err;
  }
  const address = ipv6Wss.address();
  if (address === null || typeof address !== 'object') {
    await closeWebSocketServer(ipv6Wss, new Set());
    throw new Error('Expected bound IPv6 AddressInfo for Crashlytics WebSocketServer.');
  }
  return { wss: ipv6Wss, wsUrl: `ws://[::1]:${(address as AddressInfo).port}/__pyric/sandbox` };
}

export async function startLoopbackCrashlyticsHost(
  options: { readonly enableIpv6?: boolean } = {},
): Promise<LoopbackCrashlyticsHost> {
  const sockets = new Set<WebSocket>();
  const ipv6Sockets = new Set<WebSocket>();
  const pendingMethods = new Map<string, string>();
  const traffic: ObservedCrashlyticsTraffic = {
    observedOps: [],
    attachedAppCheckMethods: new Set<string>(),
    protocolErrorCloses: [],
    failedCrashlyticsOps: [],
    methodsByAppId: new Map<string, string[]>(),
    opsByAppId: new Map<string, Array<Record<string, unknown>>>(),
    ipv6Connections: 0,
  };
  const wss = new WebSocketServer({
    port: 0,
    host: '127.0.0.1',
    path: '/__pyric/sandbox',
    maxPayload: MAX_BRIDGE_FRAME_BYTES,
  });
  await once(wss, 'listening');
  const address = wss.address();
  const hasBoundPort = address !== null && typeof address === 'object';
  if (!hasBoundPort) {
    await closeWebSocketServer(wss, sockets);
    throw new Error('Expected bound IPv4 AddressInfo for Crashlytics WebSocketServer.');
  }
  const port = (address as AddressInfo).port;
  const wsUrl = `ws://127.0.0.1:${port}/__pyric/sandbox`;
  const baseUrl = `http://127.0.0.1:${port}`;
  const bridge = createBridge({
    mode: 'sandbox',
    project: PROJECT_ID,
    projectKey: REPO_ROOT,
    version: '0.0.0-test',
  });

  let runtime: Awaited<ReturnType<typeof createHostedRuntime>> | undefined;
  let disconnectHosted: (() => void) | undefined;
  let ipv6Binding: { wss: WebSocketServer; wsUrl: string } | null = null;
  try {
    const payload: InitPayload = {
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
      bridgeUrl: wsUrl,
      seed: null,
      capture: false,
      hosted: true,
      permissive: true,
      projectKey: REPO_ROOT,
    };
    runtime = await createHostedRuntime(
      payload,
      baseUrl,
      (message) => {
        if (message.type === 'worker-res') {
          const key = pendingKey(message.clientSessionId, message.id);
          const method = pendingMethods.get(key);
          if (method !== undefined) {
            pendingMethods.delete(key);
            if (!message.ok) {
              traffic.failedCrashlyticsOps.push({ method, error: message.error });
            }
          }
        }
        bridge.handleSandboxMessage(message);
      },
      REPO_ROOT,
      { persistence: makeInMemoryHostedPersistence(), record: false },
    );
    const activeRuntime = runtime;
    disconnectHosted = bridge.registerSandboxPeer(
      (inbound) => {
        if (inbound.type === 'worker-op') {
          recordInboundOp(
            traffic,
            pendingMethods,
            inbound.clientSessionId,
            inbound.id,
            inbound.op as Record<string, unknown>,
          );
        }
        activeRuntime.receive(inbound);
      },
      [...activeRuntime.toolNames],
      activeRuntime.instanceId,
      [
        WORKER_PORT_CAPABILITY,
        WORKER_RELAY_CAPABILITY,
        DOC_VALUE_ENCODING_CAPABILITY,
      ],
    );
    const registerConnection = (ws: WebSocket, bucket: Set<WebSocket>, isIpv6: boolean): void => {
      if (isIpv6) traffic.ipv6Connections += 1;
      bucket.add(ws);
      ws.on('close', (code) => {
        bucket.delete(ws);
        if (code === 1002 || code === 1008) traffic.protocolErrorCloses.push(code);
      });
      attachPeer(bridge, ws, false);
    };
    wss.on('connection', (ws) => registerConnection(ws, sockets, false));
    if (options.enableIpv6 === true) {
      ipv6Binding = await tryBindIpv6WebSocketServer();
      ipv6Binding?.wss.on('connection', (ws) => registerConnection(ws, ipv6Sockets, true));
    }
  } catch (error) {
    disconnectHosted?.();
    if (ipv6Binding !== null) await closeWebSocketServer(ipv6Binding.wss, ipv6Sockets);
    await closeWebSocketServer(wss, sockets);
    await runtime?.close();
    throw error;
  }

  const hostedRuntime = runtime;
  const unregisterPeer = disconnectHosted;
  const activeIpv6 = ipv6Binding;
  return {
    wsUrl,
    ipv6WsUrl: activeIpv6 !== null ? activeIpv6.wsUrl : null,
    traffic,
    async close(): Promise<void> {
      try {
        if (activeIpv6 !== null) await closeWebSocketServer(activeIpv6.wss, ipv6Sockets);
        await closeWebSocketServer(wss, sockets);
      } finally {
        unregisterPeer?.();
        await hostedRuntime.close();
      }
    },
  };
}

interface WireFrame {
  readonly type?: string;
  readonly id?: string;
  readonly ok?: boolean;
  readonly peerConnected?: boolean;
  readonly value?: unknown;
  readonly error?: { readonly code?: string; readonly message?: string };
}

export interface AttachedCrashlyticsSocket {
  readonly ws: WebSocket;
  sendOp(op: Record<string, unknown>): Promise<WireFrame>;
  close(): Promise<void>;
}

export async function openAttachedCrashlyticsSocket(
  wsUrl: string,
): Promise<AttachedCrashlyticsSocket> {
  const ws = new WebSocket(wsUrl);
  const waiters = new Map<string, (frame: WireFrame) => void>();
  let attachWaiter: ((frame: WireFrame) => void) | null = null;
  let sequence = 0;

  ws.on('message', (raw) => {
    const parsed = JSON.parse(String(raw)) as WireFrame;
    if (parsed.type === 'attach-ack' && attachWaiter !== null) {
      const resume = attachWaiter;
      attachWaiter = null;
      resume(parsed);
      return;
    }
    if (parsed.type === 'worker-res' && typeof parsed.id === 'string') {
      const waiter = waiters.get(parsed.id);
      if (waiter !== undefined) {
        waiters.delete(parsed.id);
        waiter(parsed);
      }
    }
  });

  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.once('open', () => resolveOpen());
    ws.once('error', rejectOpen);
  });

  const attachAck = await new Promise<WireFrame>((resolveAck, rejectAck) => {
    const timer = setTimeout(
      () => rejectAck(new Error('Timed out waiting for attach-ack')),
      5_000,
    );
    attachWaiter = (frame) => {
      clearTimeout(timer);
      resolveAck(frame);
    };
    ws.send(
      JSON.stringify({
        type: 'attach',
        protocol: 1,
        clientInfo: { platform: 'flutter' },
        capabilities: [DOC_VALUE_ENCODING_CAPABILITY],
      }),
    );
  });
  expect(attachAck.peerConnected).toBe(true);

  return {
    ws,
    async sendOp(op: Record<string, unknown>): Promise<WireFrame> {
      sequence += 1;
      const id = `rop-${sequence}`;
      return await new Promise<WireFrame>((resolveRes, rejectRes) => {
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

interface FlutterMachineSummary {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}

export function summarizeFlutterMachineOutput(stdout: string): FlutterMachineSummary {
  const namesById = new Map<number, string>();
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  for (const rawLine of stdout.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('{')) {
      continue;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (
      parsed.type === 'testStart' &&
      typeof parsed.test === 'object' &&
      parsed.test !== null
    ) {
      const testObj = parsed.test as { id?: unknown; name?: unknown };
      if (typeof testObj.id === 'number' && typeof testObj.name === 'string') {
        namesById.set(testObj.id, testObj.name);
      }
      continue;
    }
    if (parsed.type !== 'testDone' || parsed.hidden === true) {
      continue;
    }
    let testName = '';
    if (typeof parsed.testID === 'number') {
      const recorded = namesById.get(parsed.testID);
      if (recorded !== undefined) {
        testName = recorded;
      }
    }
    if (testName.startsWith('loading ')) {
      continue;
    }
    if (parsed.skipped === true) {
      skipped += 1;
    } else if (parsed.result === 'success') {
      passed += 1;
    } else {
      failed += 1;
    }
  }
  return { passed, failed, skipped };
}

interface FlutterMachineRunOptions {
  readonly omitAutoBridgeEnv?: boolean;
  readonly extraEnv?: Readonly<Record<string, string>>;
}

function buildFlutterChildEnv(
  wsUrl: string,
  options: FlutterMachineRunOptions,
): Record<string, string> {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      childEnv[key] = value;
    }
  }
  const localBin = join(homedir(), '.local/bin');
  let existingPath = '';
  if (typeof childEnv.PATH === 'string') {
    existingPath = childEnv.PATH;
  }
  if (existingPath.length > 0 && !existingPath.includes(localBin)) {
    childEnv.PATH = `${localBin}:${existingPath}`;
  } else if (existingPath.length === 0) {
    childEnv.PATH = localBin;
  }
  if (options.omitAutoBridgeEnv === true) {
    delete childEnv.PYRIC_LIVE_CRASHLYTICS_BRIDGE_URL;
    delete childEnv.PYRIC_LIVE_BRIDGE_URL;
    delete childEnv.PYRIC_BRIDGE_URL;
  } else {
    childEnv.PYRIC_LIVE_CRASHLYTICS_BRIDGE_URL = wsUrl;
  }
  childEnv.PYRIC_LIVE_PROJECT_ID = PROJECT_ID;
  childEnv.PYRIC_REQUIRE_CRASHLYTICS_LIVE = '1';
  if (options.extraEnv !== undefined) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      childEnv[key] = value;
    }
  }
  return childEnv;
}

export async function runFlutterCrashlyticsMachineTest(
  flutterBinary: string,
  wsUrl: string,
  testPaths: readonly string[],
  options: FlutterMachineRunOptions = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const childEnv = buildFlutterChildEnv(wsUrl, options);
  const packageConfigPath = join(
    FLUTTER_CLIENT_DIR,
    '.dart_tool/package_config.json',
  );
  if (!existsSync(packageConfigPath)) {
    const pubGet = Bun.spawn([flutterBinary, 'pub', 'get'], {
      cwd: FLUTTER_CLIENT_DIR,
      env: childEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [pubExit, pubOut, pubErr] = await Promise.all([
      pubGet.exited,
      new Response(pubGet.stdout).text(),
      new Response(pubGet.stderr).text(),
    ]);
    expect(pubExit, `${pubOut}\n${pubErr}`).toBe(0);
  }

  const child = Bun.spawn(
    [flutterBinary, 'test', '--no-pub', '--machine', ...testPaths],
    {
      cwd: FLUTTER_CLIENT_DIR,
      env: childEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const killTimer = setTimeout(() => child.kill(), 150_000);
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(killTimer);
    child.kill();
  }
}
