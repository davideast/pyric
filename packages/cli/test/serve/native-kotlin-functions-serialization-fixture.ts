/**
 * Isolated `HostedRuntime` + `createFunctionsHttpGateway` + `spawnFunctionsChild`
 * fixture for `native-kotlin-functions-serialization-conformance.test.ts`.
 *
 * Every function request (v2 `onCall`, v1 `https.onCall`, grouped, regional,
 * streaming, and `onRequest` raw-envelope probes) routes through the real
 * Functions HTTP gateway into a real `firebase-functions` child process.
 */
import { expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { createMemoryBackend } from 'pyric/sandbox';
import {
  createPrivateJobTmpDir,
  removePrivateJobTmpDir,
} from '../../../../scripts/lib/private-job-tmpdir.ts';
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
import { BEACON_PATH, BEACON_TOKEN_HEADER } from '../../src/register/beacon.js';
import { handleBeacon } from '../../src/serve/beacon-route.js';
import type { HostedPersistence } from '../../src/serve/hosted/persistence.js';
import { createHostedRuntime } from '../../src/serve/hosted/runtime.js';
import { isAlive } from '../functions-http/children.js';
import { KOTLIN_SERIALIZATION_FUNCTIONS_INDEX_CJS } from './native-kotlin-functions-serialization-codebase.js';
import { resolveNodeExecutable } from './require-node-on-path.js';

const REPO_ROOT = resolve(import.meta.dir, '../../../..');
const CLI_ROOT = resolve(import.meta.dir, '../..');
const KT_CLIENT_DIR = join(REPO_ROOT, 'packages/kt-client');

export const KOTLIN_SERIALIZATION_PROJECT_ID = 'demo-kotlin-functions-ser';

interface ObservedWireRequest {
  readonly method: string;
  readonly pathname: string;
  readonly search: string;
  readonly contentType: string | null;
  readonly contentLength: string | null;
  readonly hasAppCheck: boolean;
  readonly appCheckToken: string | null;
  readonly hasAuthorization: boolean;
  readonly acceptsEventStream: boolean;
  rawBody: string;
  rawBodyByteLength: number;
  bodyEnded: boolean;
  responseStatus: number | null;
}

export function detectJavaMajor(): number | null {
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

export function isCompatibleGradleJdk(javaMajor: number | null): boolean {
  return javaMajor !== null && javaMajor >= 17 && javaMajor <= 24;
}

export function shouldSkipKotlinSerializationGradleRun(
  env: Record<string, string | undefined>,
  javaMajor: number | null,
): boolean {
  if (env.PYRIC_REQUIRE_KOTLIN_LIVE === '1') {
    return false;
  }
  const isGenericCi = env.CI === 'true';
  return isGenericCi || !isCompatibleGradleJdk(javaMajor);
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

function stageSerializationCodebase(tmpPrefix: string): { cwd: string; entry: string } {
  const firebaseFunctionsDir = join(
    REPO_ROOT,
    'packages/conformance/node_modules/firebase-functions',
  );
  if (!existsSync(firebaseFunctionsDir)) {
    throw new Error(`Missing firebase-functions at ${firebaseFunctionsDir}`);
  }
  const cwd = createPrivateJobTmpDir(tmpPrefix);
  try {
    mkdirSync(join(cwd, 'node_modules'), { recursive: true });
    symlinkSync(firebaseFunctionsDir, join(cwd, 'node_modules/firebase-functions'));
    writeFileSync(
      join(cwd, 'package.json'),
      JSON.stringify({
        name: 'pyric-kotlin-fn-ser-fixture',
        private: true,
        main: 'index.cjs',
      }),
    );
    const entry = join(cwd, 'index.cjs');
    writeFileSync(entry, KOTLIN_SERIALIZATION_FUNCTIONS_INDEX_CJS, 'utf8');
    return { cwd, entry };
  } catch (error) {
    removePrivateJobTmpDir(cwd);
    throw error;
  }
}

function readSingleHeader(value: string | string[] | undefined): string | null {
  if (typeof value === 'string') {
    return value;
  }
  return null;
}

interface SerializationFunctionsHostOptions {
  readonly projectId?: string;
  readonly tmpPrefix?: string;
}

export async function startKotlinSerializationFunctionsHost(
  options: SerializationFunctionsHostOptions = {},
) {
  let projectId = KOTLIN_SERIALIZATION_PROJECT_ID;
  if (options.projectId !== undefined) {
    projectId = options.projectId;
  }
  let tmpPrefix = 'kt-fn-ser';
  if (options.tmpPrefix !== undefined) {
    tmpPrefix = options.tmpPrefix;
  }
  resolveNodeExecutable();
  const childModulePath = join(CLI_ROOT, 'dist/functions/child.js');
  const registerPath = join(CLI_ROOT, 'dist/register/index.js');
  if (!existsSync(childModulePath) || !existsSync(registerPath)) {
    throw new Error(
      `CLI dist artifacts missing (${childModulePath}); run packages/cli build first.`,
    );
  }

  const staged = stageSerializationCodebase(tmpPrefix);
  const bridge = createBridge({
    mode: 'sandbox',
    project: projectId,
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

  let hostedRuntime: Awaited<ReturnType<typeof createHostedRuntime>>;
  try {
    hostedRuntime = await createHostedRuntime(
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
  } catch (error) {
    removePrivateJobTmpDir(staged.cwd);
    throw error;
  }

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
    projectId,
    initial: { kind: 'starting' },
    plane: 'pyric-sandbox',
    onServed: (record) => {
      servedRecords.push(record);
    },
  });

  const beaconToken = randomBytes(24).toString('base64url');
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
    if (
      reqUrl.pathname === BEACON_PATH &&
      req.method === 'POST' &&
      readSingleHeader(req.headers[BEACON_TOKEN_HEADER]) === beaconToken
    ) {
      // @pyric/cli/register posts a fire-and-forget handshake beacon from the
      // spawned functions child; handle authenticated beacons here instead of
      // recording them as client callable traffic.
      void handleBeacon({ token: beaconToken }, req, res);
      return;
    }

    const appCheckHeader = readSingleHeader(req.headers['x-firebase-appcheck']);
    const authHeader = readSingleHeader(req.headers.authorization);
    const acceptHeader = readSingleHeader(req.headers.accept);
    const entry: ObservedWireRequest = {
      method: req.method ?? 'GET',
      pathname: reqUrl.pathname,
      search: reqUrl.search,
      contentType: readSingleHeader(req.headers['content-type']),
      contentLength: readSingleHeader(req.headers['content-length']),
      hasAppCheck: appCheckHeader !== null && appCheckHeader.length > 0,
      appCheckToken: appCheckHeader !== null && appCheckHeader.length > 0 ? appCheckHeader : null,
      hasAuthorization: authHeader !== null && authHeader.length > 0,
      acceptsEventStream:
        acceptHeader !== null && acceptHeader.includes('text/event-stream'),
      rawBody: '',
      rawBodyByteLength: 0,
      bodyEnded: false,
      responseStatus: null,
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
      entry.bodyEnded = true;
    });
    res.once('finish', () => {
      entry.responseStatus = res.statusCode;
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
    beaconToken,
  });

  const functionsChild = spawnFunctionsChild({
    cwd: staged.cwd,
    entry: staged.entry,
    env: childEnv,
    instance: projectId,
    location: 'us-central1',
    projectId,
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
    removePrivateJobTmpDir(staged.cwd);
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
    beaconToken,
    observedRequests,
    observedBridgeOps,
    servedRecords,
    healthMethods,
    close: teardown,
  };
}

function buildGradleEnv(baseOrigin: string, bridgeUrl: string): Record<string, string> {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      childEnv[key] = value;
    }
  }
  delete childEnv.PYRIC_FUNCTIONS_BASE_URL;
  delete childEnv.PYRIC_BRIDGE_URL;
  delete childEnv.PYRIC_REQUIRE_FUNCTIONS_LIVE;
  childEnv.PYRIC_LIVE_BRIDGE_URL = bridgeUrl;
  childEnv.PYRIC_TEST_FUNCTIONS_SERIALIZATION_URL = baseOrigin;
  childEnv.PYRIC_LIVE_PROJECT_ID = KOTLIN_SERIALIZATION_PROJECT_ID;
  childEnv.PYRIC_REQUIRE_FUNCTIONS_SERIALIZATION_LIVE = '1';
  return childEnv;
}

export async function runKotlinSerializationGradleTests(
  baseOrigin: string,
  bridgeUrl: string,
  testClasses: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const gradlew = resolve(KT_CLIENT_DIR, 'gradlew');
  const args = [gradlew, '-p', KT_CLIENT_DIR, ':cleanTest', ':test'];
  for (const testClass of testClasses) {
    args.push('--tests', testClass);
  }
  args.push('--stacktrace', '--no-daemon');

  const proc = Bun.spawn(args, {
    cwd: REPO_ROOT,
    env: buildGradleEnv(baseOrigin, bridgeUrl),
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
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(killTimer);
    proc.kill();
  }
}

export function assertExactJUnitXml(
  testClass: string,
  expectedTests: number,
  expectedMarkers: readonly string[],
): void {
  const xmlPath = join(
    KT_CLIENT_DIR,
    'build/test-results/test',
    `TEST-${testClass}.xml`,
  );
  expect(existsSync(xmlPath), `missing JUnit report ${xmlPath}`).toBe(true);
  const xml = readFileSync(xmlPath, 'utf8');
  const testsMatch = /\btests="(\d+)"/.exec(xml);
  expect(testsMatch, `missing tests attribute in ${testClass}`).not.toBeNull();
  let executedTests = 0;
  if (testsMatch !== null && testsMatch[1] !== undefined) {
    executedTests = Number.parseInt(testsMatch[1], 10);
  }
  expect(executedTests, testClass).toBe(expectedTests);
  expect(xml, testClass).toContain('skipped="0"');
  expect(xml, testClass).toContain('failures="0"');
  expect(xml, testClass).toContain('errors="0"');
  for (const marker of expectedMarkers) {
    expect(xml, `missing marker ${marker} in ${testClass}`).toContain(marker);
  }
}
