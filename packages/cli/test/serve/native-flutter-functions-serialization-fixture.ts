/**
 * Isolated `HostedRuntime` + `createFunctionsHttpGateway` + `spawnFunctionsChild`
 * fixture for `native-flutter-functions-serialization-conformance.test.ts`.
 *
 * Every function request (v2 `onCall`, v1 `https.onCall`, grouped, regional,
 * streaming, and `onRequest` raw-envelope probes) routes through the real
 * Functions HTTP gateway into a real `firebase-functions` child process.
 */
import { expect } from 'bun:test';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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
  type FunctionsHttpRecord,
} from '../../src/functions/http/gateway.js';
import {
  spawnFunctionsChild,
  type FunctionsChildHandle,
} from '../../src/functions/spawn.js';
import type { HostedPersistence } from '../../src/serve/hosted/persistence.js';
import { createHostedRuntime } from '../../src/serve/hosted/runtime.js';
import { isAlive } from '../functions-http/children.js';
import { trackTempDirs } from '../use-temp-dirs.js';
import {
  buildDart2JsSerializerDriver,
  SERIALIZATION_FUNCTIONS_INDEX_CJS,
} from './native-flutter-functions-serialization-codebase.js';
import { resolveNodeExecutable } from './require-node-on-path.js';

const REPO_ROOT = resolve(import.meta.dir, '../../../..');
const CLI_ROOT = resolve(import.meta.dir, '../..');
const FLUTTER_CLIENT_DIR = join(REPO_ROOT, 'packages/flutter-client');

export const SERIALIZATION_PROJECT_ID = 'demo-flutter-functions-ser';

interface ObservedWireRequest {
  readonly method: string;
  readonly pathname: string;
  readonly search: string;
  readonly contentType: string | null;
  readonly contentLength: string | null;
  readonly hasAppCheck: boolean;
  readonly acceptsEventStream: boolean;
  rawBody: string;
  rawBodyByteLength: number;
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

function stageSerializationCodebase(makeTempDir: (prefix?: string) => string): {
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
  const cwd = makeTempDir('pyric-flutter-fn-ser-');
  mkdirSync(join(cwd, 'node_modules'), { recursive: true });
  symlinkSync(firebaseFunctionsDir, join(cwd, 'node_modules/firebase-functions'));
  writeFileSync(
    join(cwd, 'package.json'),
    JSON.stringify({
      name: 'pyric-flutter-fn-ser-fixture',
      private: true,
      main: 'index.cjs',
    }),
  );
  const entry = join(cwd, 'index.cjs');
  writeFileSync(entry, SERIALIZATION_FUNCTIONS_INDEX_CJS, 'utf8');
  return { cwd, entry };
}

function readSingleHeader(value: string | string[] | undefined): string | null {
  if (typeof value === 'string') {
    return value;
  }
  return null;
}

export async function startSerializationFunctionsHost() {
  resolveNodeExecutable();
  const childModulePath = join(CLI_ROOT, 'dist/functions/child.js');
  const registerPath = join(CLI_ROOT, 'dist/register/index.js');
  if (!existsSync(childModulePath) || !existsSync(registerPath)) {
    throw new Error(
      `CLI dist artifacts missing (${childModulePath}); run packages/cli build first.`,
    );
  }

  const tempDirs = trackTempDirs('pyric-flutter-fn-ser-');
  const staged = stageSerializationCodebase(tempDirs.makeTempDir);

  const bridge = createBridge({
    mode: 'sandbox',
    project: SERIALIZATION_PROJECT_ID,
    projectKey: REPO_ROOT,
    version: '0.0.0-test',
  });
  const sockets = new Set<Socket>();
  const wss = new WebSocketServer({ noServer: true });
  let baseOrigin = 'http://127.0.0.1:0';
  const observedRequests: ObservedWireRequest[] = [];
  const observedBridgeOps: string[] = [];
  const servedRecords: FunctionsHttpRecord[] = [];
  const healthMethods: string[] = [];

  const hostedRuntime = await createHostedRuntime(
    {
      rules: null,
      rulesHash: null,
      databaseRules: null,
      databaseRulesHash: null,
      databaseInstances: {
        defaultInstance: `${SERIALIZATION_PROJECT_ID}-default-rtdb`,
        projectId: SERIALIZATION_PROJECT_ID,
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
    (message) => {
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

  const gateway = createFunctionsHttpGateway({
    projectId: SERIALIZATION_PROJECT_ID,
    initial: { kind: 'starting' },
    plane: 'pyric-sandbox',
    onServed: (record) => {
      servedRecords.push(record);
    },
  });

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', baseOrigin);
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

    const appCheckHeader = readSingleHeader(req.headers['x-firebase-appcheck']);
    const acceptHeader = readSingleHeader(req.headers.accept);
    const entry: ObservedWireRequest = {
      method: req.method ?? 'GET',
      pathname: reqUrl.pathname,
      search: reqUrl.search,
      contentType: readSingleHeader(req.headers['content-type']),
      contentLength: readSingleHeader(req.headers['content-length']),
      hasAppCheck: appCheckHeader !== null && appCheckHeader.length > 0,
      acceptsEventStream:
        acceptHeader !== null && acceptHeader.includes('text/event-stream'),
      rawBody: '',
      rawBodyByteLength: 0,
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
      const combined = Buffer.concat(chunks);
      entry.rawBodyByteLength = combined.byteLength;
      entry.rawBody = combined.toString('utf8');
    });

    void gateway.handle(req, res, () => true).then((handled) => {
      if (!handled && !res.headersSent) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ error: { status: 'NOT_FOUND', message: 'not-found' } }),
        );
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

  const childEnv = buildChildEnv(process.env, {
    serveUrl: baseOrigin,
    registerUrl: pathToFileURL(registerPath).href,
    instanceId: hostedRuntime.instanceId,
  });

  const functionsChild = spawnFunctionsChild({
    cwd: staged.cwd,
    entry: staged.entry,
    env: childEnv,
    instance: SERIALIZATION_PROJECT_ID,
    location: 'us-central1',
    projectId: SERIALIZATION_PROJECT_ID,
    childModuleUrl: childModulePath,
  });

  const teardown = async (): Promise<void> => {
    gateway.update({ kind: 'stopped' });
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
    server.close();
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
  gateway.update({ kind: 'ready', http: readyResult.http ?? null });

  return {
    baseOrigin,
    bridgeUrl,
    observedRequests,
    observedBridgeOps,
    servedRecords,
    healthMethods,
    close: teardown,
  };
}

function buildFlutterEnv(baseOrigin: string, bridgeUrl: string): Record<string, string> {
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
  delete childEnv.PYRIC_BRIDGE_URL;
  childEnv.PYRIC_LIVE_BRIDGE_URL = bridgeUrl;
  childEnv.PYRIC_TEST_FUNCTIONS_SERIALIZATION_URL = baseOrigin;
  childEnv.PYRIC_LIVE_PROJECT_ID = SERIALIZATION_PROJECT_ID;
  childEnv.PYRIC_REQUIRE_FUNCTIONS_SERIALIZATION_LIVE = '1';
  return childEnv;
}

export async function runFlutterSerializationMachineTest(
  flutterBinary: string,
  baseOrigin: string,
  bridgeUrl: string,
  testPaths: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const childEnv = buildFlutterEnv(baseOrigin, bridgeUrl);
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
    [flutterBinary, 'test', '--no-pub', '--machine', ...testPaths],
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

function resolveDartBinary(flutterBinary: string): string {
  const sibling = join(dirname(flutterBinary), 'dart');
  if (existsSync(sibling)) {
    return sibling;
  }
  const fromPath = Bun.which('dart');
  if (fromPath !== null) {
    return fromPath;
  }
  throw new Error(`Could not locate dart binary alongside ${flutterBinary}`);
}

export async function runDart2JsSerializerCheck(
  flutterBinary: string,
  liveResponses: {
    readonly liveMatrixJson: string;
    readonly liveOverflowPosJson: string;
    readonly liveOverflowNegJson: string;
  },
): Promise<{ failures: string[]; encodedWire: Record<string, unknown> }> {
  const dartBinary = resolveDartBinary(flutterBinary);
  const nodeBinary = resolveNodeExecutable();
  const tempDirs = trackTempDirs('pyric-flutter-fn-js-');
  try {
    const workDir = tempDirs.makeTempDir('pyric-flutter-fn-js-');
    const serializerPath = join(
      FLUTTER_CLIENT_DIR,
      'lib/src/functions/functions_serializer.dart',
    );
    const driverPath = join(workDir, 'driver.dart');
    const outJsPath = join(workDir, 'driver.js');
    writeFileSync(
      driverPath,
      buildDart2JsSerializerDriver({
        serializerImportUri: pathToFileURL(serializerPath).href,
        liveMatrixJson: liveResponses.liveMatrixJson,
        liveOverflowPosJson: liveResponses.liveOverflowPosJson,
        liveOverflowNegJson: liveResponses.liveOverflowNegJson,
      }),
      'utf8',
    );

    const compile = Bun.spawn(
      [dartBinary, 'compile', 'js', '-o', outJsPath, driverPath],
      { cwd: workDir, stdout: 'pipe', stderr: 'pipe' },
    );
    const [compOut, compErr, compExit] = await Promise.all([
      new Response(compile.stdout).text(),
      new Response(compile.stderr).text(),
      compile.exited,
    ]);
    expect(compExit, `dart compile js failed:\n${compOut}\n${compErr}`).toBe(0);

    const run = Bun.spawn([nodeBinary, outJsPath], {
      cwd: workDir,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [runOut, runErr, runExit] = await Promise.all([
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
      run.exited,
    ]);
    expect(runExit, `dart2js driver failed:\n${runOut}\n${runErr}`).toBe(0);
    return JSON.parse(runOut.trim()) as {
      failures: string[];
      encodedWire: Record<string, unknown>;
    };
  } finally {
    tempDirs.cleanupTempDirs();
  }
}
