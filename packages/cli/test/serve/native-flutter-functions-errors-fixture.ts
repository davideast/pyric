/**
 * Isolated `HostedRuntime` + WebSocket bridge + `spawnFunctionsChild` +
 * real Node.js `createFunctionsHttpGateway` fixture for
 * `native-flutter-functions-errors-conformance.test.ts`.
 *
 * The HTTP gateway runs in a real Node.js subprocess importing the built
 * `dist/functions/http/gateway.js` and `dist/functions/http/request-guard.js`
 * (matching `pyric sandbox`'s Node.js runtime and `ai-proxy-disconnect.test.ts`),
 * because Bun's `node:http` `createServer` does not emit `res` `close` when a
 * client drops a socket before the response finishes.
 */
import { expect } from 'bun:test';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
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
import type { FunctionsChildHttpReady } from '../../src/functions/child-protocol.js';
import type { FunctionsHttpRecord } from '../../src/functions/http/gateway.js';
import {
  spawnFunctionsChild,
  type FunctionsChildHandle,
} from '../../src/functions/spawn.js';
import type { HostedPersistence } from '../../src/serve/hosted/persistence.js';
import { createHostedRuntime } from '../../src/serve/hosted/runtime.js';
import { isAlive } from '../functions-http/children.js';
import { trackTempDirs } from '../use-temp-dirs.js';
import { ERRORS_FUNCTIONS_INDEX_CJS } from './native-flutter-functions-errors-codebase.js';
import { resolveNodeExecutable } from './require-node-on-path.js';

const REPO_ROOT = resolve(import.meta.dir, '../../../..');
const CLI_ROOT = resolve(import.meta.dir, '../..');
const FLUTTER_CLIENT_DIR = join(REPO_ROOT, 'packages/flutter-client');

export const ERRORS_PROJECT_ID = 'demo-flutter-functions-err';
export const ERRORS_UNAVAILABLE_PROJECT_ID = 'demo-flutter-functions-err-unavail';

interface ObservedErrorsRequest {
  readonly method: string;
  readonly rawUrl: string;
  readonly pathname: string;
  readonly hasAuthBearer: boolean;
  readonly hasAppCheck: boolean;
  readonly rawBody: string;
  readonly statusCode: number | null;
  readonly closedBeforeFinish: boolean;
}

interface GatewayTelemetry {
  readonly observedRequests: ObservedErrorsRequest[];
  readonly servedRecords: FunctionsHttpRecord[];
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

function stageErrorsCodebase(makeTempDir: (prefix?: string) => string): {
  cwd: string;
  entry: string;
} {
  const firebaseFunctionsDir = join(
    REPO_ROOT,
    'packages/conformance/node_modules/firebase-functions',
  );
  if (!existsSync(firebaseFunctionsDir)) {
    throw new Error(`Missing firebase-functions at ${firebaseFunctionsDir}`);
  }
  const cwd = makeTempDir('pyric-flutter-fn-err-');
  mkdirSync(join(cwd, 'node_modules'), { recursive: true });
  symlinkSync(firebaseFunctionsDir, join(cwd, 'node_modules/firebase-functions'));
  writeFileSync(
    join(cwd, 'package.json'),
    JSON.stringify({ name: 'pyric-flutter-fn-err-fixture', private: true, main: 'index.cjs' }),
  );
  const entry = join(cwd, 'index.cjs');
  writeFileSync(entry, ERRORS_FUNCTIONS_INDEX_CJS, 'utf8');
  return { cwd, entry };
}

function buildNodeGatewayScript(input: {
  gatewayModuleUrl: string;
  guardModuleUrl: string;
  httpReady: FunctionsChildHttpReady | null;
}): string {
  return `import { createServer } from 'node:http';
import { createFunctionsHttpGateway } from ${JSON.stringify(input.gatewayModuleUrl)};
import {
  attachFunctionsRequestGuard,
  createFunctionsGuardPolicy,
  parseGuardRequestUrl,
} from ${JSON.stringify(input.guardModuleUrl)};

const httpReady = ${JSON.stringify(input.httpReady)};
const observedRequests = [];
const servedRecords = [];
const sockets = new Set();

const readyGateway = createFunctionsHttpGateway({
  projectId: ${JSON.stringify(ERRORS_PROJECT_ID)},
  initial: { kind: 'ready', http: httpReady },
  plane: 'pyric-sandbox',
  onServed: (record) => servedRecords.push(record),
});
const reloadingGateway = createFunctionsHttpGateway({
  projectId: ${JSON.stringify(ERRORS_UNAVAILABLE_PROJECT_ID)},
  initial: { kind: 'reloading' },
  plane: 'pyric-sandbox',
});

let guardPolicy = createFunctionsGuardPolicy({ boundHost: '127.0.0.1' });
const server = createServer((req, res) => {
  const rawUrl = req.url ?? '/';
  const reqUrl = new URL(rawUrl, 'http://127.0.0.1');
  if (req.method === 'GET' && reqUrl.pathname === '/__pyric/test-telemetry') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ observedRequests, servedRecords }));
    return;
  }

  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : null;
  const appCheckHeader = typeof req.headers['x-firebase-appcheck'] === 'string' ? req.headers['x-firebase-appcheck'] : null;
  const entry = {
    method: req.method ?? 'GET',
    rawUrl,
    pathname: reqUrl.pathname,
    hasAuthBearer: authHeader !== null && authHeader.startsWith('Bearer '),
    hasAppCheck: appCheckHeader !== null && appCheckHeader.length > 0,
    rawBody: '',
    statusCode: null,
    closedBeforeFinish: false,
  };
  observedRequests.push(entry);

  const chunks = [];
  req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
  req.once('end', () => {
    entry.rawBody = Buffer.concat(chunks).toString('utf8');
  });
  res.once('finish', () => {
    entry.statusCode = res.statusCode;
  });
  res.once('close', () => {
    if (!res.writableFinished) {
      entry.closedBeforeFinish = true;
    }
  });

  const detachGuard = attachFunctionsRequestGuard(req, {
    policy: guardPolicy,
    url: parseGuardRequestUrl(req),
  });
  void (async () => {
    if (await readyGateway.handle(req, res, () => true)) return;
    if (await reloadingGateway.handle(req, res, () => true)) return;
    if (!res.headersSent) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  })().finally(detachGuard);
});

server.on('connection', (socket) => {
  sockets.add(socket);
  socket.once('close', () => sockets.delete(socket));
});

const shutdown = () => {
  readyGateway.update({ kind: 'stopped' });
  reloadingGateway.update({ kind: 'stopped' });
  for (const socket of sockets) socket.destroy();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  guardPolicy = createFunctionsGuardPolicy({ boundHost: '127.0.0.1', boundPort: addr.port });
  process.stdout.write(JSON.stringify({ port: addr.port }) + '\\n');
});
`;
}

async function readFirstLine(stream: ReadableStream<Uint8Array>, timeoutMs: number): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  const deadline = setTimeout(() => {
    void reader.cancel();
  }, timeoutMs);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        throw new Error(`Node gateway exited before reporting port (stdout=${buffered})`);
      }
      buffered += decoder.decode(value, { stream: true });
      const newline = buffered.indexOf('\n');
      if (newline >= 0) {
        return buffered.slice(0, newline).trim();
      }
    }
  } finally {
    clearTimeout(deadline);
    reader.releaseLock();
  }
}

async function spawnNodeGateway(
  nodeBin: string,
  cwd: string,
  gatewayModulePath: string,
  guardModulePath: string,
  httpReady: FunctionsChildHttpReady | null,
): Promise<{ origin: string; pid: number; stop: () => Promise<void> }> {
  const scriptPath = join(cwd, 'gateway-host.mjs');
  writeFileSync(
    scriptPath,
    buildNodeGatewayScript({
      gatewayModuleUrl: pathToFileURL(gatewayModulePath).href,
      guardModuleUrl: pathToFileURL(guardModulePath).href,
      httpReady,
    }),
    'utf8',
  );
  const proc = Bun.spawn([nodeBin, scriptPath], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const stderrPromise = new Response(proc.stderr).text();
  const stop = async (): Promise<void> => {
    if (isAlive(proc.pid)) {
      proc.kill('SIGTERM');
    }
    const forceTimer = setTimeout(() => {
      if (isAlive(proc.pid)) {
        proc.kill('SIGKILL');
      }
    }, 1_500);
    try {
      await proc.exited;
    } finally {
      clearTimeout(forceTimer);
    }
  };
  try {
    const line = await readFirstLine(proc.stdout, 15_000);
    const parsed = JSON.parse(line) as { port: number };
    return { origin: `http://127.0.0.1:${parsed.port}`, pid: proc.pid, stop };
  } catch (error) {
    await stop();
    const stderr = await stderrPromise;
    throw new Error(`Failed to start Node Functions gateway: ${String(error)}\n${stderr}`);
  }
}

function listenLoopback(server: Server): Promise<number> {
  return new Promise<number>((resolveListen, rejectListen) => {
    const onError = (err: NodeJS.ErrnoException): void => {
      server.off('listening', onListening);
      rejectListen(err);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolveListen((server.address() as AddressInfo).port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });
}

export async function startErrorsFunctionsHost() {
  const nodeBin = resolveNodeExecutable();
  const childModulePath = join(CLI_ROOT, 'dist/functions/child.js');
  const registerPath = join(CLI_ROOT, 'dist/register/index.js');
  const gatewayModulePath = join(CLI_ROOT, 'dist/functions/http/gateway.js');
  const guardModulePath = join(CLI_ROOT, 'dist/functions/http/request-guard.js');
  for (const artifact of [childModulePath, registerPath, gatewayModulePath, guardModulePath]) {
    if (!existsSync(artifact)) {
      throw new Error(`CLI dist artifact missing (${artifact}); run packages/cli build first.`);
    }
  }

  const tempDirs = trackTempDirs('pyric-flutter-fn-err-');
  const staged = stageErrorsCodebase(tempDirs.makeTempDir);

  const bridge = createBridge({
    mode: 'sandbox',
    project: ERRORS_PROJECT_ID,
    projectKey: staged.cwd,
    version: '0.0.0-test',
  });
  const sockets = new Set<Socket>();
  const wss = new WebSocketServer({ noServer: true });
  let bridgeOrigin = 'http://127.0.0.1:0';
  const observedBridgeOps: string[] = [];
  const healthMethods: string[] = [];

  const hostedRuntime = await createHostedRuntime(
    {
      rules: null,
      rulesHash: null,
      databaseRules: null,
      databaseRulesHash: null,
      databaseInstances: {
        defaultInstance: `${ERRORS_PROJECT_ID}-default-rtdb`,
        projectId: ERRORS_PROJECT_ID,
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
    () => bridgeOrigin,
    (message) => bridge.handleSandboxMessage(message),
    staged.cwd,
    { persistence: makeInMemoryHostedPersistence(), record: false },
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

  const bridgeServer = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/__pyric/health') {
      healthMethods.push(req.method ?? 'GET');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          mode: 'sandbox',
          sandboxConnected: true,
          instanceId: hostedRuntime.instanceId,
        }),
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });
  bridgeServer.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  bridgeServer.on('upgrade', (req, socket, head) => {
    if (req.url === '/__pyric/sandbox') {
      wss.handleUpgrade(req, socket, head, (ws) => attachPeer(bridge, ws, false));
      return;
    }
    socket.destroy();
  });

  const bridgePort = await listenLoopback(bridgeServer);
  bridgeOrigin = `http://127.0.0.1:${bridgePort}`;
  const bridgeUrl = `ws://127.0.0.1:${bridgePort}/__pyric/sandbox`;

  const childEnv = buildChildEnv(process.env, {
    serveUrl: bridgeOrigin,
    registerUrl: pathToFileURL(registerPath).href,
    instanceId: hostedRuntime.instanceId,
  });
  const functionsChild = spawnFunctionsChild({
    cwd: staged.cwd,
    entry: staged.entry,
    env: childEnv,
    instance: ERRORS_PROJECT_ID,
    location: 'us-central1',
    projectId: ERRORS_PROJECT_ID,
    childModuleUrl: childModulePath,
  });

  let nodeGateway: { origin: string; pid: number; stop: () => Promise<void> } | null = null;
  const teardown = async (): Promise<void> => {
    if (nodeGateway !== null) {
      await nodeGateway.stop();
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
    for (const client of wss.clients) client.terminate();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolveWss) => wss.close(() => resolveWss()));
    bridgeServer.close();
    unregisterPeer();
    await hostedRuntime.close();
    tempDirs.cleanupTempDirs();
  };

  try {
    const readyResult: Awaited<FunctionsChildHandle['ready']> = await functionsChild.ready;
    nodeGateway = await spawnNodeGateway(
      nodeBin,
      staged.cwd,
      gatewayModulePath,
      guardModulePath,
      readyResult.http ?? null,
    );
  } catch (error) {
    await teardown();
    throw error;
  }

  const baseOrigin = nodeGateway.origin;
  const readTelemetry = async (): Promise<GatewayTelemetry> => {
    const res = await fetch(`${baseOrigin}/__pyric/test-telemetry`);
    expect(res.status).toBe(200);
    return (await res.json()) as GatewayTelemetry;
  };

  return {
    baseOrigin,
    bridgeUrl,
    gatewayPid: nodeGateway.pid,
    observedBridgeOps,
    healthMethods,
    readTelemetry,
    close: teardown,
  };
}

function buildFlutterErrorsEnv(baseOrigin: string, bridgeUrl: string): Record<string, string> {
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
  childEnv.PYRIC_TEST_FUNCTIONS_ERRORS_URL = baseOrigin;
  childEnv.PYRIC_TEST_FUNCTIONS_ERRORS_BRIDGE_URL = bridgeUrl;
  childEnv.PYRIC_TEST_FUNCTIONS_ERRORS_PROJECT_ID = ERRORS_PROJECT_ID;
  childEnv.PYRIC_TEST_FUNCTIONS_ERRORS_UNAVAILABLE_PROJECT_ID =
    ERRORS_UNAVAILABLE_PROJECT_ID;
  childEnv.PYRIC_REQUIRE_FUNCTIONS_ERRORS_LIVE = '1';
  return childEnv;
}

export async function runFlutterErrorsMachineTest(
  flutterBinary: string,
  baseOrigin: string,
  bridgeUrl: string,
  testPaths: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const childEnv = buildFlutterErrorsEnv(baseOrigin, bridgeUrl);
  const packageConfigPath = join(FLUTTER_CLIENT_DIR, '.dart_tool/package_config.json');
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
    { cwd: FLUTTER_CLIENT_DIR, env: childEnv, stdout: 'pipe', stderr: 'pipe' },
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
