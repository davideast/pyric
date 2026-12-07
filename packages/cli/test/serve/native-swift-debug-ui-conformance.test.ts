/**
 * Live-host conformance harness for `PyricDebugUI` real Auth session switching
 * (`packages/swift-client/Sources/PyricDebugUI`).
 *
 * Boots an in-memory loopback Pyric bridge host with Firestore and Realtime
 * Database rules and runs `swift test --filter PyricDebugUITests` against the
 * live `HostedRuntime` over WebSocket.
 */
import 'fake-indexeddb/auto';
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import { createMemoryBackend } from 'pyric/sandbox';
import { openStorageBackend } from '../../../pyric/src/storage/persistence.js';
import {
  MAX_BRIDGE_FRAME_BYTES,
  STORAGE_BYTE_ROUTE_CAPABILITY,
  WORKER_PORT_CAPABILITY,
  WORKER_RELAY_CAPABILITY,
} from '../../src/bridge/protocol.js';
import { createBridge } from '../../src/bridge/server/bridge.js';
import { attachPeer } from '../../src/bridge/server/peer.js';
import { createHostedRuntime } from '../../src/serve/hosted/runtime.js';
import type { InitPayload } from '../../src/serve/init-payload.js';
import {
  SWIFT_LIVE_HOST_SCRATCH_SUBPATH,
  SWIFT_LIVE_HOST_TEST_TIMEOUT_MS,
  SWIFT_TEST_TIMEOUT_MS,
  buildSwiftLiveHostTests,
  collectProcessEnv,
  formatSubprocessFailure,
  probeSwiftLiveToolchain,
  runManagedSubprocess,
} from './swift-live-host-subprocess.ts';

const REPO_ROOT = resolve(import.meta.dir, '../../../..');
const PROJECT_ID = 'demo-swift-debug-ui-live';
const DEFAULT_RTDB_INSTANCE = `${PROJECT_ID}-default-rtdb`;

const FIRESTORE_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /role_items/{role}/items/{itemId} {
      allow read, write: if request.auth != null && request.auth.token.role == role;
    }
  }
}`;

const DATABASE_RULES = {
  rules: {
    role_items: {
      $role: {
        '.read': 'auth != null && auth.token.role === $role',
        '.write': 'auth != null && auth.token.role === $role',
      },
    },
  },
};

const SWIFT_TOOLCHAIN = probeSwiftLiveToolchain();
const SKIPS_SWIFT_SUBPROCESS = SWIFT_TOOLCHAIN.skip;
if (SWIFT_TOOLCHAIN.skip && SWIFT_TOOLCHAIN.skipReason !== null) {
  console.warn(`[native-swift-debug-ui-conformance] skipping PyricDebugUITests: ${SWIFT_TOOLCHAIN.skipReason}`);
}

interface LoopbackDebugUIHost {
  readonly wsUrl: string;
  readonly observedAuthMethods: string[];
  close(): Promise<void>;
}

function settleCallback(register: (done: () => void) => void, fallbackMs = 200): Promise<void> {
  return new Promise<void>((resolveSettle) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveSettle();
    };
    const timer = setTimeout(done, fallbackMs);
    timer.unref();
    try {
      register(done);
    } catch {
      done();
    }
  });
}

async function closeUpgradeServer(
  server: Server,
  wss: WebSocketServer,
  sockets: Set<Socket>,
): Promise<void> {
  let serverClosed = Promise.resolve();
  if (server.listening) {
    serverClosed = settleCallback((done) => {
      server.close(() => done());
      server.closeAllConnections?.();
    });
  }
  for (const clientSocket of wss.clients) {
    clientSocket.terminate();
  }
  for (const socket of sockets) {
    socket.destroy();
  }
  sockets.clear();
  await settleCallback((done) => {
    wss.close(() => done());
  });
  await serverClosed;
}

async function startLoopbackDebugUIHost(): Promise<LoopbackDebugUIHost> {
  const sockets = new Set<Socket>();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_BRIDGE_FRAME_BYTES,
  });
  const server = createServer((_req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain' }).end('Upgrade Required');
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (req, socket, head) => {
    sockets.add(socket as Socket);
    socket.once('close', () => sockets.delete(socket as Socket));
    let requestPath = '/';
    if (req.url !== undefined) {
      requestPath = req.url;
    }
    const parsed = new URL(requestPath, 'http://127.0.0.1');
    if (parsed.pathname !== '/__pyric/sandbox') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });
  const address = server.address();
  if (address === null || typeof address !== 'object') {
    await closeUpgradeServer(server, wss, sockets);
    throw new Error('Expected bound IPv4 AddressInfo for loopback DebugUI WebSocketServer.');
  }
  const port = (address as AddressInfo).port;
  const wsUrl = `ws://127.0.0.1:${port}/__pyric/sandbox`;
  const baseUrl = `http://127.0.0.1:${port}`;
  const observedAuthMethods: string[] = [];

  const bridge = createBridge({
    mode: 'sandbox',
    project: PROJECT_ID,
    projectKey: REPO_ROOT,
    version: '0.0.0-test',
  });

  let runtime: Awaited<ReturnType<typeof createHostedRuntime>> | undefined;
  let disconnectHosted: (() => void) | undefined;
  try {
    const persistence = {
      backend: createMemoryBackend(),
      storage: await openStorageBackend(`mem-swift-debugui-${randomUUID()}`),
      checkpoints: {},
      state: { seed: async () => false },
      repairedObjects: [],
      sweep: Promise.resolve({ removed: 0, bytesRemoved: 0 }),
      close() {},
      status: () => ({ state: 'healthy' as const }),
      onFailure: () => () => {},
      markUnhealthy() {},
    };
    const payload: InitPayload = {
      rules: FIRESTORE_RULES,
      rulesHash: null,
      databaseRules: DATABASE_RULES,
      databaseRulesHash: null,
      databaseInstances: {
        defaultInstance: DEFAULT_RTDB_INSTANCE,
        projectId: PROJECT_ID,
        rules: { [DEFAULT_RTDB_INSTANCE]: DATABASE_RULES },
      },
      storageRules: null,
      storageRulesHash: null,
      bridgeUrl: wsUrl,
      seed: null,
      capture: false,
      hosted: true,
      permissive: false,
      projectKey: REPO_ROOT,
      appOptions: { projectId: PROJECT_ID },
    };
    runtime = await createHostedRuntime(
      payload,
      baseUrl,
      (message) => bridge.handleSandboxMessage(message),
      REPO_ROOT,
      { persistence: persistence as never, record: false },
    );
    const activeRuntime = runtime;
    disconnectHosted = bridge.registerSandboxPeer(
      (message) => {
        if (message.type === 'worker-op') {
          const op = message.op as Record<string, unknown>;
          if (typeof op.method === 'string' && op.method.startsWith('auth.')) {
            observedAuthMethods.push(op.method);
          }
        }
        activeRuntime.receive(message);
      },
      [...activeRuntime.toolNames],
      activeRuntime.instanceId,
      [WORKER_PORT_CAPABILITY, WORKER_RELAY_CAPABILITY, STORAGE_BYTE_ROUTE_CAPABILITY],
    );
    await activeRuntime.deployRules('firestore', FIRESTORE_RULES);
    wss.on('connection', (ws) => {
      attachPeer(bridge, ws, false);
    });
  } catch (error) {
    disconnectHosted?.();
    await closeUpgradeServer(server, wss, sockets);
    await runtime?.close();
    throw error;
  }

  const hostedRuntime = runtime;
  const unregisterPeer = disconnectHosted;
  return {
    wsUrl,
    observedAuthMethods,
    async close(): Promise<void> {
      try {
        await closeUpgradeServer(server, wss, sockets);
      } finally {
        unregisterPeer?.();
        await hostedRuntime.close();
      }
    },
  };
}

describe('Swift PyricDebugUI live-host Auth session conformance', () => {
  test.skipIf(SKIPS_SWIFT_SUBPROCESS)(
    'PyricDebugUITests pass against live HostedRuntime with real session switching and custom claims',
    async () => {
      const swiftBinary = SWIFT_TOOLCHAIN.swiftBinary;
      if (swiftBinary === null) {
        throw new Error('PYRIC_REQUIRE_SWIFT_LIVE=1 is set, but `swift` was not found in PATH.');
      }

      const swiftPackageDir = join(REPO_ROOT, 'packages/swift-client');
      const swiftScratchDir = join(swiftPackageDir, SWIFT_LIVE_HOST_SCRATCH_SUBPATH);
      const baseEnv = collectProcessEnv();

      const buildRun = await buildSwiftLiveHostTests({
        swiftBinary,
        repoRoot: REPO_ROOT,
        swiftPackageDir,
        swiftScratchDir,
        env: baseEnv,
      });
      const buildDetails = formatSubprocessFailure('build', buildRun.attempt, buildRun.result);
      expect(buildRun.result.timedOut, buildDetails).toBe(false);
      expect(buildRun.result.exitCode, buildDetails).toBe(0);

      const host = await startLoopbackDebugUIHost();
      try {
        const childEnv: Record<string, string> = {
          ...baseEnv,
          PYRIC_LIVE_BRIDGE_URL: host.wsUrl,
        };
        const testResult = await runManagedSubprocess({
          command: swiftBinary,
          args: [
            'test',
            '--skip-build',
            '--disable-xctest',
            '--disable-index-store',
            '-Xswiftc',
            '-gnone',
            '--no-parallel',
            '--package-path',
            swiftPackageDir,
            '--scratch-path',
            swiftScratchDir,
            '--filter',
            'PyricDebugUITests',
          ],
          cwd: REPO_ROOT,
          env: childEnv,
          timeoutMs: SWIFT_TEST_TIMEOUT_MS,
        });
        const combinedOutput = `${testResult.stdout}\n${testResult.stderr}`;
        const testDetails = formatSubprocessFailure('test', 1, testResult);
        expect(testResult.timedOut, testDetails).toBe(false);
        expect(testResult.exitCode, testDetails).toBe(0);
        expect(combinedOutput, testDetails).not.toContain('with 0 tests');
        expect(host.observedAuthMethods).toContain('auth.adminCreateUser');
        expect(host.observedAuthMethods).toContain('auth.restorePortSession');
        expect(host.observedAuthMethods).toContain('auth.listUsers');
        expect(host.observedAuthMethods).toContain('auth.getIdToken');
        expect(host.observedAuthMethods).toContain('auth.getIdTokenResult');
        expect(host.observedAuthMethods).toContain('auth.signOut');
      } finally {
        await host.close();
      }
    },
    SWIFT_LIVE_HOST_TEST_TIMEOUT_MS,
  );
});
