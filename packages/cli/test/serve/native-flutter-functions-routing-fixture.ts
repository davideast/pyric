/**
 * Isolated `HostedRuntime` + `createFunctionsHttpGateway` + `hostingRewrites` +
 * `createFunctionsGuardPolicy` + `spawnFunctionsChild` fixture for
 * `native-flutter-functions-routing-conformance.test.ts`.
 */
import { expect } from 'bun:test';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { createMemoryBackend } from 'pyric/sandbox';
import {
  WORKER_PORT_CAPABILITY,
  WORKER_RELAY_CAPABILITY,
} from '../../src/bridge/protocol.js';
import { createBridge } from '../../src/bridge/server/bridge.js';
import { attachPeer } from '../../src/bridge/server/peer.js';
import { buildChildEnv } from '../../src/cli/sandbox-runner.js';
import {
  createFunctionsHttpGateway,
  type FunctionsHttpGateway,
  type FunctionsHttpRecord,
} from '../../src/functions/http/gateway.js';
import {
  attachFunctionsRequestGuard,
  createFunctionsGuardPolicy,
  parseGuardRequestUrl,
} from '../../src/functions/http/request-guard.js';
import { hostingRewrites } from '../../src/functions/http/rewrites.js';
import {
  spawnFunctionsChild,
  type FunctionsChildHandle,
} from '../../src/functions/spawn.js';
import type { RequestGuardPolicy } from '../../src/serve/guard-policy.js';
import type { HostedPersistence } from '../../src/serve/hosted/persistence.js';
import { createHostedRuntime } from '../../src/serve/hosted/runtime.js';
import { isAlive } from '../functions-http/children.js';
import { trackTempDirs } from '../use-temp-dirs.js';
import {
  buildRoutingFunctionsIndexCjs,
  ROUTING_FIREBASE_JSON,
  ROUTING_STATIC_SHADOW_PATH,
} from './native-flutter-functions-routing-codebase.js';
import { resolveNodeExecutable } from './require-node-on-path.js';

const REPO_ROOT = resolve(import.meta.dir, '../../../..');
const CLI_ROOT = resolve(import.meta.dir, '../..');
const FLUTTER_CLIENT_DIR = join(REPO_ROOT, 'packages/flutter-client');

export const ROUTING_PROJECT_ID = 'demo-flutter-functions-rt';
export const ROUTING_SECONDARY_PROJECT_ID = 'demo-flutter-functions-rt-b';

type ListenerKind = 'primary' | 'hosting' | 'ipv6';

interface ObservedRoutingRequest {
  readonly listener: ListenerKind;
  readonly method: string;
  readonly rawUrl: string;
  readonly pathname: string;
  readonly search: string;
  readonly hostHeader: string | null;
  readonly hasAuthBearer: boolean;
  readonly hasAppCheck: boolean;
  readonly acceptsEventStream: boolean;
  rawBody: string;
  statusCode: number | null;
}

interface StartRoutingHostOptions {
  readonly projectId: string;
  readonly hostLabel: string;
  readonly extraProjectIds?: readonly string[];
  readonly enableHostingListener?: boolean;
  readonly enableIpv6?: boolean;
}

interface RoutingFlutterEnvInput {
  readonly primaryUrl: string;
  readonly primaryBridgeUrl: string;
  readonly hostingUrl: string;
  readonly ipv6Url: string | null;
  readonly ipv6BridgeUrl: string | null;
  readonly secondaryUrl: string;
  readonly secondaryBridgeUrl: string;
}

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

function stageRoutingCodebase(
  makeTempDir: (prefix?: string) => string,
  hostLabel: string,
): { cwd: string; entry: string } {
  const firebaseFunctionsDir = join(
    REPO_ROOT,
    'packages/conformance/node_modules/firebase-functions',
  );
  if (!existsSync(firebaseFunctionsDir)) {
    throw new Error(`Missing firebase-functions at ${firebaseFunctionsDir}`);
  }
  const cwd = makeTempDir('pyric-flutter-fn-rt-');
  mkdirSync(join(cwd, 'node_modules'), { recursive: true });
  symlinkSync(firebaseFunctionsDir, join(cwd, 'node_modules/firebase-functions'));
  writeFileSync(
    join(cwd, 'package.json'),
    JSON.stringify({
      name: 'pyric-flutter-fn-rt-fixture',
      private: true,
      main: 'index.cjs',
    }),
  );
  const entry = join(cwd, 'index.cjs');
  writeFileSync(entry, buildRoutingFunctionsIndexCjs(hostLabel), 'utf8');
  return { cwd, entry };
}

function readSingleHeader(value: string | string[] | undefined): string | null {
  if (typeof value === 'string') {
    return value;
  }
  return null;
}

function listenOn(server: Server, host: string): Promise<number> {
  return new Promise<number>((resolveListen, rejectListen) => {
    const onError = (err: NodeJS.ErrnoException): void => {
      server.off('listening', onListening);
      rejectListen(err);
    };
    const onListening = (): void => {
      server.off('error', onError);
      const addr = server.address() as AddressInfo;
      resolveListen(addr.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, host);
  });
}

async function tryListenIpv6(server: Server): Promise<number | null> {
  try {
    return await listenOn(server, '::1');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    server.close();
    if (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT' || code === 'EACCES') {
      return null;
    }
    throw err;
  }
}

async function dispatchThroughGateways(
  gateways: readonly FunctionsHttpGateway[],
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  for (const gateway of gateways) {
    const handled = await gateway.handle(req, res, () => true);
    if (handled) {
      return true;
    }
  }
  return false;
}

export async function startRoutingFunctionsHost(options: StartRoutingHostOptions) {
  resolveNodeExecutable();
  const childModulePath = join(CLI_ROOT, 'dist/functions/child.js');
  const registerPath = join(CLI_ROOT, 'dist/register/index.js');
  if (!existsSync(childModulePath) || !existsSync(registerPath)) {
    throw new Error(
      `CLI dist artifacts missing (${childModulePath}); run packages/cli build first.`,
    );
  }

  const tempDirs = trackTempDirs('pyric-flutter-fn-rt-');
  const staged = stageRoutingCodebase(tempDirs.makeTempDir, options.hostLabel);

  const bridge = createBridge({
    mode: 'sandbox',
    project: options.projectId,
    projectKey: staged.cwd,
    version: '0.0.0-test',
  });
  const sockets = new Set<Socket>();
  const servers: Server[] = [];
  const wss = new WebSocketServer({ noServer: true });
  let baseOrigin = 'http://127.0.0.1:0';
  const observedRequests: ObservedRoutingRequest[] = [];
  const observedBridgeOps: string[] = [];
  const servedRecords: FunctionsHttpRecord[] = [];
  const warnings: string[] = [];
  const healthMethods: string[] = [];

  const hostedRuntime = await createHostedRuntime(
    {
      rules: null,
      rulesHash: null,
      databaseRules: null,
      databaseRulesHash: null,
      databaseInstances: {
        defaultInstance: `${options.projectId}-default-rtdb`,
        projectId: options.projectId,
        rules: {},
      },
      storageRules: null,
      storageRulesHash: null,
      bridgeUrl: null,
      seed: null,
      capture: false,
      hosted: true,
      projectKey: staged.cwd,
      permissive: true,
    },
    () => baseOrigin,
    (message) => {
      bridge.handleSandboxMessage(message);
    },
    staged.cwd,
    {
      persistence: makeInMemoryHostedPersistence(),
      record: false,
    },
  );

  const unregisterPeer = bridge.registerSandboxPeer(
    (inbound) => {
      if (inbound.type === 'worker-op') {
        const opRecord = inbound.op as Record<string, unknown>;
        if (typeof opRecord.method === 'string') {
          observedBridgeOps.push(opRecord.method);
        }
      }
      hostedRuntime.receive(inbound);
    },
    [...hostedRuntime.toolNames],
    hostedRuntime.instanceId,
    [WORKER_RELAY_CAPABILITY, WORKER_PORT_CAPABILITY],
  );

  const rewrites = hostingRewrites(ROUTING_FIREBASE_JSON, (msg) => warnings.push(msg));
  const primaryGateway = createFunctionsHttpGateway({
    projectId: options.projectId,
    initial: { kind: 'starting' },
    rewrites,
    staticFileExists: (pathname) => pathname === ROUTING_STATIC_SHADOW_PATH,
    plane: 'pyric-sandbox',
    onServed: (record) => servedRecords.push(record),
    onWarning: (msg) => warnings.push(msg),
  });
  const gateways: FunctionsHttpGateway[] = [primaryGateway];
  for (const extraProjectId of options.extraProjectIds ?? []) {
    gateways.push(
      createFunctionsHttpGateway({
        projectId: extraProjectId,
        initial: { kind: 'starting' },
        plane: 'pyric-sandbox',
        onServed: (record) => servedRecords.push(record),
        onWarning: (msg) => warnings.push(msg),
      }),
    );
  }

  const createListener = (
    listener: ListenerKind,
    allowUpgrade: boolean,
    readPolicy: () => RequestGuardPolicy,
  ): Server => {
    const server = createServer((req, res) => {
      const rawUrl = req.url ?? '/';
      const reqUrl = new URL(rawUrl, 'http://127.0.0.1');
      if (reqUrl.pathname === '/__pyric/health') {
        healthMethods.push(req.method ?? 'GET');
        const body = JSON.stringify({
          ok: true,
          mode: 'sandbox',
          sandboxConnected: true,
          instanceId: hostedRuntime.instanceId,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
        return;
      }

      const authHeader = readSingleHeader(req.headers.authorization);
      const appCheckHeader = readSingleHeader(req.headers['x-firebase-appcheck']);
      const acceptHeader = readSingleHeader(req.headers.accept);
      const entry: ObservedRoutingRequest = {
        listener,
        method: req.method ?? 'GET',
        rawUrl,
        pathname: reqUrl.pathname,
        search: reqUrl.search,
        hostHeader: readSingleHeader(req.headers.host),
        hasAuthBearer: authHeader !== null && authHeader.startsWith('Bearer '),
        hasAppCheck: appCheckHeader !== null && appCheckHeader.length > 0,
        acceptsEventStream:
          acceptHeader !== null && acceptHeader.includes('text/event-stream'),
        rawBody: '',
        statusCode: null,
      };
      observedRequests.push(entry);

      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer | Uint8Array) => {
        if (Buffer.isBuffer(chunk)) {
          chunks.push(chunk);
        } else {
          chunks.push(Buffer.from(chunk));
        }
      });
      req.once('end', () => {
        entry.rawBody = Buffer.concat(chunks).toString('utf8');
      });
      res.once('finish', () => {
        entry.statusCode = res.statusCode;
      });

      const detachGuard = attachFunctionsRequestGuard(req, {
        policy: readPolicy(),
        url: parseGuardRequestUrl(req),
      });
      void dispatchThroughGateways(gateways, req, res)
        .then((handled) => {
          if (!handled && !res.headersSent) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({ error: { status: 'NOT_FOUND', message: 'not-found' } }),
            );
          }
        })
        .finally(detachGuard);
    });

    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    if (allowUpgrade) {
      server.on('upgrade', (req, socket, head) => {
        if (req.url === '/__pyric/sandbox') {
          wss.handleUpgrade(req, socket, head, (ws) => {
            attachPeer(bridge, ws, false);
          });
          return;
        }
        socket.destroy();
      });
    }
    return server;
  };

  let primaryPolicy = createFunctionsGuardPolicy({ boundHost: '127.0.0.1' });
  const primaryServer = createListener('primary', true, () => primaryPolicy);
  const primaryPort = await listenOn(primaryServer, '127.0.0.1');
  servers.push(primaryServer);
  primaryPolicy = createFunctionsGuardPolicy({
    boundHost: '127.0.0.1',
    boundPort: primaryPort,
  });
  baseOrigin = `http://127.0.0.1:${primaryPort}`;
  const bridgeUrl = `ws://127.0.0.1:${primaryPort}/__pyric/sandbox`;

  let hostingOrigin: string | null = null;
  if (options.enableHostingListener === true) {
    let hostingPolicy = createFunctionsGuardPolicy({ boundHost: '127.0.0.1' });
    const hostingServer = createListener('hosting', false, () => hostingPolicy);
    const hostingPort = await listenOn(hostingServer, '127.0.0.1');
    servers.push(hostingServer);
    hostingPolicy = createFunctionsGuardPolicy({
      boundHost: '127.0.0.1',
      boundPort: hostingPort,
    });
    hostingOrigin = `http://127.0.0.1:${hostingPort}`;
  }

  let ipv6Origin: string | null = null;
  let ipv6BridgeUrl: string | null = null;
  if (options.enableIpv6 === true) {
    let ipv6Policy = createFunctionsGuardPolicy({ boundHost: '::1' });
    const ipv6Server = createListener('ipv6', true, () => ipv6Policy);
    const ipv6Port = await tryListenIpv6(ipv6Server);
    if (ipv6Port !== null) {
      servers.push(ipv6Server);
      ipv6Policy = createFunctionsGuardPolicy({
        boundHost: '::1',
        boundPort: ipv6Port,
      });
      ipv6Origin = `http://[::1]:${ipv6Port}`;
      ipv6BridgeUrl = `ws://[::1]:${ipv6Port}/__pyric/sandbox`;
    }
  }

  const childEnv = buildChildEnv(process.env, {
    serveUrl: baseOrigin,
    registerUrl: pathToFileURL(registerPath).href,
    instanceId: hostedRuntime.instanceId,
  });

  const functionsChild = spawnFunctionsChild({
    cwd: staged.cwd,
    entry: staged.entry,
    env: childEnv,
    instance: options.projectId,
    location: 'us-central1',
    projectId: options.projectId,
    childModuleUrl: childModulePath,
  });

  const teardown = async (): Promise<void> => {
    for (const gateway of gateways) {
      gateway.update({ kind: 'stopped' });
    }
    const childPid = functionsChild.child.pid;
    await functionsChild.stop().catch(() => 0);
    if (childPid !== undefined && isAlive(childPid)) {
      try {
        process.kill(childPid, 'SIGKILL');
      } catch {
        // Process exited between liveness check and signal.
      }
    }
    for (const client of wss.clients) {
      client.terminate();
    }
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolveWss) => wss.close(() => resolveWss()));
    for (const server of servers) {
      server.close();
    }
    unregisterPeer();
    await hostedRuntime.close();
    tempDirs.cleanupTempDirs();
  };

  let readyResult: Awaited<FunctionsChildHandle['ready']>;
  try {
    readyResult = await functionsChild.ready;
  } catch (error) {
    await teardown();
    throw error;
  }
  for (const gateway of gateways) {
    gateway.update({ kind: 'ready', http: readyResult.http ?? null });
  }

  return {
    baseOrigin,
    bridgeUrl,
    hostingOrigin,
    ipv6Origin,
    ipv6BridgeUrl,
    observedRequests,
    observedBridgeOps,
    servedRecords,
    warnings,
    healthMethods,
    close: teardown,
  };
}

function buildFlutterRoutingEnv(input: RoutingFlutterEnvInput): Record<string, string> {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      childEnv[key] = value;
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
  delete childEnv.PYRIC_LIVE_FUNCTIONS_URL;
  delete childEnv.PYRIC_LIVE_BRIDGE_URL;
  delete childEnv.PYRIC_BRIDGE_URL;
  delete childEnv.PYRIC_LIVE_PROJECT_ID;
  delete childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_IPV6_URL;
  delete childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_IPV6_BRIDGE_URL;
  childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_URL = input.primaryUrl;
  childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_BRIDGE_URL = input.primaryBridgeUrl;
  childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_HOSTING_URL = input.hostingUrl;
  childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_SECONDARY_URL = input.secondaryUrl;
  childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_SECONDARY_BRIDGE_URL = input.secondaryBridgeUrl;
  childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_PROJECT_ID = ROUTING_PROJECT_ID;
  childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_SECONDARY_PROJECT_ID = ROUTING_SECONDARY_PROJECT_ID;
  childEnv.PYRIC_REQUIRE_FUNCTIONS_ROUTING_LIVE = '1';
  if (input.ipv6Url !== null) {
    childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_IPV6_URL = input.ipv6Url;
  }
  if (input.ipv6BridgeUrl !== null) {
    childEnv.PYRIC_TEST_FUNCTIONS_ROUTING_IPV6_BRIDGE_URL = input.ipv6BridgeUrl;
  }
  return childEnv;
}

export async function runFlutterRoutingMachineTest(
  flutterBinary: string,
  envInput: RoutingFlutterEnvInput,
  testPaths: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const childEnv = buildFlutterRoutingEnv(envInput);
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
    const [pubOut, pubErr, pubExit] = await Promise.all([
      new Response(pubGet.stdout).text(),
      new Response(pubGet.stderr).text(),
      pubGet.exited,
    ]);
    expect(pubExit, `${pubOut}\n${pubErr}`).toBe(0);
  }

  const proc = Bun.spawn(
    [flutterBinary, 'test', '--no-pub', '--concurrency=1', '--machine', ...testPaths],
    {
      cwd: FLUTTER_CLIENT_DIR,
      env: childEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const killTimer = setTimeout(() => proc.kill(), 180_000);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(killTimer);
    proc.kill();
  }
}
