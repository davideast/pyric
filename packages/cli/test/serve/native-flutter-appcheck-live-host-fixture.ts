import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import { createMemoryBackend } from 'pyric/sandbox';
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
export const FLUTTER_CLIENT_DIR = join(REPO_ROOT, 'packages/flutter-client');
export const PROJECT_ID = 'demo-flutter-appcheck-live';
export const FLUTTER_ANDROID_APP_ID = '1:424242424242:android:flutterappcheck';
export const FLUTTER_APPLE_APP_ID = '1:424242424242:ios:flutterappcheckios';

export function makeInMemoryHostedPersistence(): HostedPersistence {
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
  } as unknown as HostedPersistence;
}

export interface ObservedOpRecord {
  method: string;
  appCheckToken: string | undefined;
  appCheckClaimToken: string | null | undefined;
  promptHint: string | undefined;
  actAsMode: string | undefined;
}

export interface ObservedCallableRecord {
  pathname: string;
  appCheckToken: string | undefined;
  acceptsEventStream: boolean;
}

export interface ObservedMintRequest {
  method: 'appCheck.getToken' | 'appCheck.getLimitedUseToken';
  provider: string | undefined;
  appId: string | undefined;
  forceRefresh: boolean | undefined;
  hasSecretField: boolean;
}

export interface ObservedFlutterAppCheckTraffic {
  mintedStandardTokens: string[];
  mintedLimitedUseTokens: string[];
  standardMintRequests: number;
  limitedMintRequests: number;
  mintRequests: ObservedMintRequest[];
  attachedTokensByMethod: Map<string, string[]>;
  observedOps: ObservedOpRecord[];
  observedSubs: ObservedOpRecord[];
  callableRequests: ObservedCallableRecord[];
  injectedFaults: string[];
  openedSockets: number;
  closedSockets: number;
}

function readClaimToken(record: Record<string, unknown>): string | null | undefined {
  const claim = record.appCheck;
  if (claim === null || typeof claim !== 'object' || Array.isArray(claim)) {
    return undefined;
  }
  const token = (claim as { token?: unknown }).token;
  if (token === null) return null;
  if (typeof token === 'string') return token;
  return undefined;
}

function readPromptHint(record: Record<string, unknown>): string | undefined {
  const request = record.request;
  if (request === null || typeof request !== 'object') return undefined;
  const contents = (request as { contents?: unknown }).contents;
  if (!Array.isArray(contents) || contents.length === 0) return undefined;
  const first = contents[0];
  if (first === null || typeof first !== 'object') return undefined;
  const parts = (first as { parts?: unknown }).parts;
  if (!Array.isArray(parts) || parts.length === 0) return undefined;
  const firstPart = parts[0];
  if (firstPart === null || typeof firstPart !== 'object') return undefined;
  const text = (firstPart as { text?: unknown }).text;
  if (typeof text === 'string') return text;
  return undefined;
}

function readActAsMode(record: Record<string, unknown>): string | undefined {
  const actAs = record.actAs;
  if (actAs === null || typeof actAs !== 'object') return undefined;
  const mode = (actAs as { mode?: unknown }).mode;
  if (typeof mode === 'string') return mode;
  return undefined;
}

type FaultReply =
  | { kind: 'ok'; value: unknown }
  | { kind: 'error'; code: string; message: string }
  | { kind: 'malformed-res' };

const STATIC_FAULTS: Readonly<Record<string, FaultReply>> = {
  'demo-fault-appcheck-throttled': {
    kind: 'error',
    code: 'appCheck/throttled',
    message: 'Too many attestation attempts.',
  },
  'demo-fault-app-check-fetch-status': {
    kind: 'error',
    code: 'app-check/fetch-status-error',
    message: 'Backend exchange returned HTTP 503.',
  },
  'demo-fault-app-check-underscore-denied': {
    kind: 'error',
    code: 'app_check/PERMISSION_DENIED',
    message: 'Attestation provider rejected by project policy.',
  },
  'demo-fault-trailing-slash-code': {
    kind: 'error',
    code: 'appCheck/',
    message: 'Empty App Check subcode.',
  },
  'demo-fault-malformed-null': { kind: 'ok', value: null },
  'demo-fault-malformed-string': { kind: 'ok', value: 'not-an-object' },
  'demo-fault-malformed-missing-token': { kind: 'ok', value: { expireTimeMillis: 1700000000000 } },
  'demo-fault-malformed-empty-token': { kind: 'ok', value: { token: '' } },
  'demo-fault-malformed-whitespace-token': { kind: 'ok', value: { token: 'bad token' } },
  'demo-fault-malformed-expire-string': {
    kind: 'ok',
    value: { token: 'ok.but.bad.expire', expireTimeMillis: 'soon' },
  },
  'demo-fault-malformed-expire-negative': {
    kind: 'ok',
    value: { token: 'ok.but.neg.expire', expireTimeMillis: -1 },
  },
  'demo-fault-malformed-expire-overflow': {
    kind: 'ok',
    value: { token: 'ok.but.huge.expire', expireTimeMillis: 9000000000000000 },
  },
  'demo-fault-omitted-expire': {
    kind: 'ok',
    value: { token: 'fallback-expiry-token' },
  },
  'demo-fault-malformed-res-envelope': { kind: 'malformed-res' },
};

function buildFaultFrame(
  id: string,
  clientSessionId: string | undefined,
  fault: FaultReply,
): BridgeMessage {
  if (fault.kind === 'ok') {
    const frame: WorkerResFrame = { type: 'worker-res', id, clientSessionId, ok: true, value: fault.value };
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

async function handleCallableEcho(
  req: IncomingMessage,
  res: ServerResponse,
  traffic: ObservedFlutterAppCheckTraffic,
): Promise<boolean> {
  const url = req.url ?? '';
  if (req.method !== 'POST' || !url.includes('/echoAppCheck')) {
    return false;
  }
  for await (const _chunk of req) {
    // Drain request body before responding.
  }
  const rawHeader = req.headers['x-firebase-appcheck'];
  let appCheckToken: string | undefined;
  if (typeof rawHeader === 'string' && rawHeader.length > 0) {
    appCheckToken = rawHeader;
  } else if (Array.isArray(rawHeader) && typeof rawHeader[0] === 'string' && rawHeader[0].length > 0) {
    appCheckToken = rawHeader[0];
  }
  const acceptHeader = req.headers.accept ?? '';
  const acceptsEventStream = acceptHeader.includes('text/event-stream');
  const pathname = url.split('?')[0] ?? url;
  traffic.callableRequests.push({ pathname, appCheckToken, acceptsEventStream });

  const payload = {
    appCheckPresent: appCheckToken !== undefined,
    appCheckToken: appCheckToken ?? null,
    pathname,
  };
  if (acceptsEventStream) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write(`data: ${JSON.stringify({ message: { appCheckPresent: payload.appCheckPresent } })}\n\n`);
    res.write(`data: ${JSON.stringify({ result: payload })}\n\n`);
    res.end();
    return true;
  }
  const body = JSON.stringify({ result: payload });
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
  });
  res.end(body);
  return true;
}

export async function startLiveFlutterAppCheckHost() {
  const bridge = createBridge({
    mode: 'sandbox',
    project: PROJECT_ID,
    projectKey: REPO_ROOT,
    version: '0.0.0-test',
  });
  const sockets = new Set<Socket>();
  const wss = new WebSocketServer({ noServer: true });
  let baseOrigin = 'http://127.0.0.1:0';
  let closed = false;
  const deferredTimers = new Set<ReturnType<typeof setTimeout>>();
  const secondFaultSeen = new Set<string>();

  const traffic: ObservedFlutterAppCheckTraffic = {
    mintedStandardTokens: [],
    mintedLimitedUseTokens: [],
    standardMintRequests: 0,
    limitedMintRequests: 0,
    mintRequests: [],
    attachedTokensByMethod: new Map<string, string[]>(),
    observedOps: [],
    observedSubs: [],
    callableRequests: [],
    injectedFaults: [],
    openedSockets: 0,
    closedSockets: 0,
  };
  const pendingMintKindById = new Map<string, 'standard' | 'limited'>();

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
      projectKey: 'flutter-appcheck-live-host',
      permissive: true,
      appOptions: {
        projectId: PROJECT_ID,
        appId: FLUTTER_ANDROID_APP_ID,
      },
    },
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
      } else if (message.type === 'worker-res') {
        pendingMintKindById.delete(message.id);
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
      if (inbound.type === 'worker-sub') {
        const subRecord = inbound.sub as Record<string, unknown>;
        const target = subRecord.target;
        let subMethod = typeof target === 'string' ? `sub:${target}` : 'sub:object';
        if (target !== null && typeof target === 'object' && !Array.isArray(target)) {
          const targetRec = target as { service?: unknown; op?: unknown };
          if (typeof targetRec.service === 'string' && typeof targetRec.op === 'string') {
            subMethod = `${targetRec.service}.${targetRec.op}`;
          }
        }
        const attached = subRecord.appCheckToken;
        traffic.observedSubs.push({
          method: subMethod,
          appCheckToken: typeof attached === 'string' ? attached : undefined,
          appCheckClaimToken: readClaimToken(subRecord),
          promptHint: readPromptHint(subRecord),
          actAsMode: readActAsMode(subRecord),
        });
      }

      if (inbound.type === 'worker-op') {
        const opRecord = inbound.op as Record<string, unknown>;
        const method = opRecord.method;
        const attached = opRecord.appCheckToken;
        const attachedStr = typeof attached === 'string' ? attached : undefined;
        if (typeof method === 'string') {
          traffic.observedOps.push({
            method,
            appCheckToken: attachedStr,
            appCheckClaimToken: readClaimToken(opRecord),
            promptHint: readPromptHint(opRecord),
            actAsMode: readActAsMode(opRecord),
          });
          if (attachedStr !== undefined) {
            let existing = traffic.attachedTokensByMethod.get(method);
            if (existing === undefined) {
              existing = [];
              traffic.attachedTokensByMethod.set(method, existing);
            }
            existing.push(attachedStr);
          }
        }

        const isMint = method === 'appCheck.getToken' || method === 'appCheck.getLimitedUseToken';
        if (isMint) {
          traffic.mintRequests.push({
            method,
            provider: typeof opRecord.provider === 'string' ? opRecord.provider : undefined,
            appId: typeof opRecord.appId === 'string' ? opRecord.appId : undefined,
            forceRefresh: typeof opRecord.forceRefresh === 'boolean' ? opRecord.forceRefresh : undefined,
            hasSecretField: 'debugToken' in opRecord || 'siteKey' in opRecord,
          });
          if (method === 'appCheck.getToken') {
            traffic.standardMintRequests += 1;
          } else {
            traffic.limitedMintRequests += 1;
          }
          const requestedProject = typeof opRecord.projectId === 'string' ? opRecord.projectId : '';
          const staticFault = STATIC_FAULTS[requestedProject];
          if (staticFault !== undefined) {
            traffic.injectedFaults.push(`${method}:${requestedProject}`);
            queueMicrotask(() => {
              if (!closed) {
                bridge.handleSandboxMessage(buildFaultFrame(inbound.id, inbound.clientSessionId, staticFault));
              }
            });
            return;
          }
          if (requestedProject === 'demo-fault-fail-second-refresh') {
            const seenKey = `${inbound.clientSessionId ?? ''}:${String(opRecord.appId ?? '')}`;
            if (secondFaultSeen.has(seenKey)) {
              traffic.injectedFaults.push(`${method}:${requestedProject}`);
              queueMicrotask(() => {
                if (!closed) {
                  bridge.handleSandboxMessage(
                    buildFaultFrame(inbound.id, inbound.clientSessionId, {
                      kind: 'error',
                      code: 'appCheck/throttled',
                      message: 'Second refresh throttled.',
                    }),
                  );
                }
              });
              return;
            }
            secondFaultSeen.add(seenKey);
          }

          if (method === 'appCheck.getToken') {
            pendingMintKindById.set(inbound.id, 'standard');
          } else {
            pendingMintKindById.set(inbound.id, 'limited');
          }

          if (requestedProject === 'demo-fault-delayed-mint') {
            traffic.injectedFaults.push(`${method}:${requestedProject}`);
            const timer = setTimeout(() => {
              deferredTimers.delete(timer);
              if (!closed) {
                hostedRuntime.receive(inbound);
              }
            }, 150);
            deferredTimers.add(timer);
            return;
          }
        }
      }
      hostedRuntime.receive(inbound);
    },
    [],
    'flutter-appcheck-sandbox-peer',
    [WORKER_RELAY_CAPABILITY, WORKER_PORT_CAPABILITY],
    undefined,
    hostedRuntime.instanceId,
  );

  const server = createServer((req, res) => {
    void handleCallableEcho(req, res, traffic).then(
      (handled) => {
        if (!handled && !res.headersSent) {
          res.writeHead(404).end();
        }
      },
      () => {
        if (!res.headersSent) {
          res.writeHead(500).end();
        }
      },
    );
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
    traffic,
    async close() {
      closed = true;
      for (const timer of deferredTimers) {
        clearTimeout(timer);
      }
      deferredTimers.clear();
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

export function detectFlutterBinary(): string | null {
  const fromPath = Bun.which('flutter');
  if (fromPath !== null) {
    return fromPath;
  }
  const home = homedir();
  const localBinCandidate = join(home, '.local/bin/flutter');
  if (existsSync(localBinCandidate)) {
    return localBinCandidate;
  }
  const localFlutterCandidate = join(home, '.local/flutter/bin/flutter');
  if (existsSync(localFlutterCandidate)) {
    return localFlutterCandidate;
  }
  return null;
}

export function buildFlutterChildEnv(bridgeUrl: string): Record<string, string> {
  const childEnv: Record<string, string> = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (val !== undefined) {
      childEnv[key] = val;
    }
  }
  const localBin = join(homedir(), '.local/bin');
  let currentPath = '';
  if (typeof childEnv.PATH === 'string') {
    currentPath = childEnv.PATH;
  }
  if (currentPath.length > 0 && !currentPath.includes(localBin)) {
    childEnv.PATH = `${localBin}:${currentPath}`;
  } else if (currentPath.length === 0) {
    childEnv.PATH = localBin;
  }
  childEnv.PYRIC_LIVE_BRIDGE_URL = bridgeUrl;
  childEnv.PYRIC_LIVE_PROJECT_ID = PROJECT_ID;
  childEnv.PYRIC_LIVE_APPCHECK_FAULTS = '1';
  return childEnv;
}

export async function runFlutterLiveTest(
  flutterBin: string,
  childEnv: Record<string, string>,
  testPath: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const packageConfigPath = join(FLUTTER_CLIENT_DIR, '.dart_tool/package_config.json');
  if (!existsSync(packageConfigPath)) {
    const pubGet = Bun.spawn([flutterBin, 'pub', 'get'], {
      cwd: FLUTTER_CLIENT_DIR,
      env: childEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [pubOut, pubErr, pubExit] = await Promise.all([
      new Response(pubGet.stdout).text(),
      new Response(pubGet.stderr).text(),
      pubGet.exited,
    ]);
    if (pubExit !== 0) {
      throw new Error(`flutter pub get failed (${pubExit}):\n${pubOut}\n${pubErr}`);
    }
  }

  const proc = Bun.spawn([flutterBin, 'test', '--no-pub', testPath], {
    cwd: FLUTTER_CLIENT_DIR,
    env: childEnv,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const killTimer = setTimeout(() => proc.kill(), 180_000);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  } finally {
    clearTimeout(killTimer);
    proc.kill();
  }
}
