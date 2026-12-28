import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { createMemoryBackend, initializeSandbox } from 'pyric/sandbox';
import { deleteApp, initializeApp } from 'pyric-admin/app';
import { getAppCheck } from 'pyric-admin/app-check';
import {
  WORKER_PORT_CAPABILITY,
  WORKER_RELAY_CAPABILITY,
  type BridgeMessage,
  type WorkerResFrame,
} from '../../src/bridge/protocol.js';
import { createBridge } from '../../src/bridge/server/bridge.js';
import { attachPeer } from '../../src/bridge/server/peer.js';
import { createHostedRuntime } from '../../src/serve/hosted/runtime.js';
import type { RtdbRulesJson } from '../../src/serve/init-payload.js';
import {
  SWIFT_LIVE_HOST_SCRATCH_SUBPATH,
  SWIFT_LIVE_HOST_TEST_TIMEOUT_MS,
  SWIFT_TEST_TIMEOUT_MS,
  buildSwiftLiveHostTests,
  collectProcessEnv,
  formatSubprocessFailure,
  runManagedSubprocess,
} from './swift-live-host-subprocess.ts';

const REPO_ROOT = resolve(import.meta.dir, '../../../..');
const SWIFT_CLIENT_DIR = resolve(REPO_ROOT, 'packages/swift-client');
const PROJECT_ID = 'demo-swift-appcheck';
const IOS_APP_ID = '1:424242424242:ios:swiftliveapp';
const SHARED_SERVICES_IOS_APP_ID = '1:424242424242:ios:sharedservices';

const FAULT_ERROR_BY_PROJECT_ID: ReadonlyMap<string, { code: string; message: string }> = new Map([
  ['demo-fault-appcheck-throttled', { code: 'appCheck/throttled', message: 'Too many attestation attempts.' }],
  ['demo-fault-appcheck-unreachable', { code: 'unavailable', message: 'App Check backend unavailable.' }],
  [
    'demo-fault-appcheck-invalid-config',
    { code: 'appCheck/invalid-configuration', message: 'Invalid App Check project configuration.' },
  ],
  ['demo-fault-appcheck-keychain', { code: 'appCheck/keychain', message: 'Keychain store locked.' }],
  ['demo-fault-appcheck-unsupported', { code: 'appCheck/unsupported', message: 'Attestation provider unsupported on host.' }],
]);

async function reserveClosedLoopbackWsUrl(): Promise<string> {
  const probe = createServer();
  await new Promise<void>((resolveListen) => {
    probe.listen(0, '127.0.0.1', () => resolveListen());
  });
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolveClose) => probe.close(() => resolveClose()));
  return `ws://127.0.0.1:${port}/__pyric/sandbox`;
}

function makeInMemoryHostedPersistence() {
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
  };
}

const FIRESTORE_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /items/{itemId} {
      allow read, write: if request.auth != null;
    }
  }
}`;

const MAIN_RTDB_RULES: RtdbRulesJson = {
  rules: {
    users: {
      $uid: {
        profile: {
          '.read': 'auth != null && auth.uid === $uid',
          '.write': 'auth != null && auth.uid === $uid',
        },
      },
    },
  },
};

interface ObservedSwiftAppCheckTraffic {
  mintedStandardTokens: string[];
  mintedLimitedUseTokens: string[];
  mintedStandardProviders: Set<string>;
  mintedLimitedProviders: Set<string>;
  attachedTokensByMethod: Map<string, string[]>;
  injectedFaults: string[];
}

async function startLiveSwiftAppCheckBridgeHost() {
  const bridge = createBridge({ serverLabel: 'swift-appcheck-live-host' });
  const sockets = new Set<Socket>();
  const wss = new WebSocketServer({ noServer: true });
  let baseOrigin = 'http://127.0.0.1:0';

  const traffic: ObservedSwiftAppCheckTraffic = {
    mintedStandardTokens: [],
    mintedLimitedUseTokens: [],
    mintedStandardProviders: new Set(),
    mintedLimitedProviders: new Set(),
    attachedTokensByMethod: new Map(),
    injectedFaults: [],
  };
  const pendingMintKindById = new Map<string, 'standard' | 'limited'>();

  const hostedRuntime = await createHostedRuntime(
    {
      rules: FIRESTORE_RULES,
      rulesHash: null,
      databaseRules: MAIN_RTDB_RULES,
      databaseRulesHash: null,
      storageRules: null,
      storageRulesHash: null,
      bridgeUrl: null,
      seed: null,
      capture: false,
      hosted: true,
      projectKey: 'swift-appcheck-live-host',
      permissive: false,
      appOptions: {
        projectId: PROJECT_ID,
        appId: IOS_APP_ID,
        databaseURL: `https://${PROJECT_ID}-default-rtdb.firebaseio.com`,
      },
      aiEngine: {
        kind: 'scripted',
        script: [{ text: 'swift-app-check-verified' }],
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
      }
      bridge.handleSandboxMessage(message);
    },
    REPO_ROOT,
    {
      persistence: makeInMemoryHostedPersistence(),
      record: false,
    },
  );

  await hostedRuntime.deployRules('database', JSON.stringify(MAIN_RTDB_RULES));

  const unregisterPeer = bridge.registerSandboxPeer(
    (inbound) => {
      if (inbound.type === 'worker-op') {
        const opRecord = inbound.op as Record<string, unknown>;
        const method = opRecord.method;
        if (
          (method === 'appCheck.getToken' || method === 'appCheck.getLimitedUseToken') &&
          typeof opRecord.projectId === 'string'
        ) {
          const fault = FAULT_ERROR_BY_PROJECT_ID.get(opRecord.projectId);
          if (fault !== undefined) {
            traffic.injectedFaults.push(`${method}:${opRecord.projectId}`);
            bridge.handleSandboxMessage({
              type: 'worker-res',
              id: inbound.id,
              ok: false,
              error: fault,
            });
            return;
          }
        }
        if (method === 'appCheck.getToken') {
          pendingMintKindById.set(inbound.id, 'standard');
          if (typeof opRecord.provider === 'string') {
            traffic.mintedStandardProviders.add(opRecord.provider);
          }
        } else if (method === 'appCheck.getLimitedUseToken') {
          pendingMintKindById.set(inbound.id, 'limited');
          if (typeof opRecord.provider === 'string') {
            traffic.mintedLimitedProviders.add(opRecord.provider);
          }
        }
        const attached = opRecord.appCheckToken;
        if (typeof method === 'string' && typeof attached === 'string') {
          let existing = traffic.attachedTokensByMethod.get(method);
          if (existing === undefined) {
            existing = [];
            traffic.attachedTokensByMethod.set(method, existing);
          }
          existing.push(attached);
        }
      }
      hostedRuntime.receive(inbound);
    },
    [],
    'swift-appcheck-sandbox-peer',
    [WORKER_RELAY_CAPABILITY, WORKER_PORT_CAPABILITY],
    undefined,
    hostedRuntime.instanceId,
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

function detectRunnableSwiftBinary(): string | null {
  const swiftBin = Bun.which('swift');
  if (swiftBin === null) {
    return null;
  }
  const probe = spawnSync(swiftBin, ['test', '--version'], { encoding: 'utf8' });
  if (probe.error !== undefined || probe.status !== 0) {
    return null;
  }
  return swiftBin;
}

const requireSwiftLive = process.env.PYRIC_REQUIRE_SWIFT_LIVE === '1';
const isGenericCiShard = process.env.CI === 'true' && !requireSwiftLive;
const detectedSwiftBinary = detectRunnableSwiftBinary();
const shouldSkipSwiftSubprocess =
  !requireSwiftLive && (isGenericCiShard || detectedSwiftBinary === null);

describe('native Swift App Check live-host conformance', () => {
  test('mints standard and limited-use iOS App Check JWTs over WebSocket verifiable by pyric-admin', async () => {
    const host = await startLiveSwiftAppCheckBridgeHost();
    const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
    const adminApp = initializeApp(
      { sandbox: verifySandbox, projectId: PROJECT_ID },
      `swift-appcheck-smoke-${Date.now()}`,
    );
    const socket = new WebSocket(host.bridgeUrl);

    try {
      const adminAppCheck = getAppCheck(adminApp);
      const replies = new Map<string, (frame: WorkerResFrame) => void>();
      socket.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as BridgeMessage;
        if (frame.type === 'worker-res') {
          const handler = replies.get(frame.id);
          if (handler !== undefined) {
            handler(frame);
          }
        }
      });

      await once(socket, 'open');
      const ackPromise = once(socket, 'message');
      socket.send(
        JSON.stringify({
          type: 'attach',
          protocol: 1,
          clientSessionId: 'swift-appcheck-smoke',
          clientInfo: { platform: 'swift' },
        } satisfies BridgeMessage),
      );
      await ackPromise;

      let seq = 0;
      const sendOp = async (op: Record<string, unknown>): Promise<WorkerResFrame> => {
        seq += 1;
        const id = `swift-appcheck-op-${seq}`;
        const replyPromise = new Promise<WorkerResFrame>((resolveReply) => {
          replies.set(id, resolveReply);
        });
        socket.send(JSON.stringify({ type: 'worker-op', id, op } as BridgeMessage));
        return replyPromise;
      };

      const firstRes = await sendOp({
        method: 'appCheck.getToken',
        appId: IOS_APP_ID,
        projectId: PROJECT_ID,
        provider: 'debug',
        forceRefresh: false,
      });
      expect(firstRes.ok).toBe(true);
      if (!firstRes.ok) {
        throw new Error('Expected appCheck.getToken to succeed');
      }
      const firstVal = firstRes.value as { token: string; expireTimeMillis: number };
      expect(firstVal.expireTimeMillis).toBeGreaterThan(Date.now() + 3_000_000);

      const cachedRes = await sendOp({
        method: 'appCheck.getToken',
        appId: IOS_APP_ID,
        projectId: PROJECT_ID,
        provider: 'debug',
        forceRefresh: false,
      });
      expect(cachedRes.ok).toBe(true);
      if (!cachedRes.ok) {
        throw new Error('Expected cached appCheck.getToken to succeed');
      }
      const cachedVal = cachedRes.value as { token: string };
      expect(cachedVal.token).toBe(firstVal.token);

      const refreshedRes = await sendOp({
        method: 'appCheck.getToken',
        appId: IOS_APP_ID,
        projectId: PROJECT_ID,
        provider: 'app-attest',
        forceRefresh: true,
      });
      expect(refreshedRes.ok).toBe(true);
      if (!refreshedRes.ok) {
        throw new Error('Expected forced appCheck.getToken to succeed');
      }
      const refreshedVal = refreshedRes.value as { token: string };
      expect(refreshedVal.token).not.toBe(firstVal.token);

      const verifiedStandard = await adminAppCheck.verifyToken(refreshedVal.token);
      expect(verifiedStandard.appId).toBe(IOS_APP_ID);
      expect(verifiedStandard.token.sub).toBe(IOS_APP_ID);
      expect(verifiedStandard.token.aud).toContain(`projects/${PROJECT_ID}`);

      // Attached appCheckToken satisfies AI Logic App Check gating on the worker host.
      const aiRes = await sendOp({
        method: 'ai.generateContent',
        model: 'gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
        appCheckToken: refreshedVal.token,
      });
      expect(aiRes.ok).toBe(true);

      const limitedRes = await sendOp({
        method: 'appCheck.getLimitedUseToken',
        appId: IOS_APP_ID,
        projectId: PROJECT_ID,
        provider: 'device-check',
      });
      expect(limitedRes.ok).toBe(true);
      if (!limitedRes.ok) {
        throw new Error('Expected appCheck.getLimitedUseToken to succeed');
      }
      const limitedVal = limitedRes.value as { token: string; expireTimeMillis: number };
      expect(limitedVal.expireTimeMillis).toBeLessThanOrEqual(Date.now() + 360_000);

      const firstConsume = await adminAppCheck.verifyToken(limitedVal.token, { consume: true });
      expect(firstConsume.appId).toBe(IOS_APP_ID);
      expect(firstConsume.alreadyConsumed).toBe(false);

      const secondConsume = await adminAppCheck.verifyToken(limitedVal.token, { consume: true });
      expect(secondConsume.alreadyConsumed).toBe(true);

      const faultRes = await sendOp({
        method: 'appCheck.getToken',
        appId: IOS_APP_ID,
        projectId: 'demo-fault-appcheck-unsupported',
        provider: 'device-check',
        forceRefresh: false,
      });
      expect(faultRes.ok).toBe(false);
      if (!faultRes.ok) {
        expect(faultRes.error.code).toBe('appCheck/unsupported');
      }
    } finally {
      socket.terminate();
      await deleteApp(adminApp);
      verifySandbox.dispose();
      await host.close();
    }
  });

  test.skipIf(shouldSkipSwiftSubprocess)(
    'runs packages/swift-client PyricAppCheckTests over live WebSocket and verifies minted + attached JWTs via pyric-admin',
    async () => {
      if (detectedSwiftBinary === null) {
        throw new Error('PYRIC_REQUIRE_SWIFT_LIVE=1 requires a runnable swift test toolchain.');
      }
      const swiftScratchDir = join(SWIFT_CLIENT_DIR, SWIFT_LIVE_HOST_SCRATCH_SUBPATH);
      const baseEnv = collectProcessEnv();
      const buildRun = await buildSwiftLiveHostTests({
        swiftBinary: detectedSwiftBinary,
        repoRoot: REPO_ROOT,
        swiftPackageDir: SWIFT_CLIENT_DIR,
        swiftScratchDir,
        env: baseEnv,
      });
      const buildDetails = formatSubprocessFailure('build', buildRun.attempt, buildRun.result);
      expect(buildRun.result.timedOut, buildDetails).toBe(false);
      expect(buildRun.result.exitCode, buildDetails).toBe(0);

      const host = await startLiveSwiftAppCheckBridgeHost();
      const closedUrl = await reserveClosedLoopbackWsUrl();
      const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
      const adminApp = initializeApp(
        { sandbox: verifySandbox, projectId: PROJECT_ID },
        `appcheck-swift-live-${Date.now()}`,
      );

      try {
        const childEnv: Record<string, string> = {
          ...baseEnv,
          PYRIC_LIVE_APPCHECK_BRIDGE_URL: host.bridgeUrl,
          PYRIC_LIVE_APPCHECK_CLOSED_URL: closedUrl,
        };
        delete childEnv.AppCheckDebugToken;
        delete childEnv.FIRAAppCheckDebugToken;
        delete childEnv.PYRIC_EXPECT_DEBUG_TOKEN;

        const testResult = await runManagedSubprocess({
          command: detectedSwiftBinary,
          args: [
            'test',
            '--skip-build',
            '--disable-xctest',
            '--disable-index-store',
            '-Xswiftc',
            '-gnone',
            '--no-parallel',
            '--package-path',
            SWIFT_CLIENT_DIR,
            '--scratch-path',
            swiftScratchDir,
            '--filter',
            'PyricAppCheckTests',
          ],
          cwd: REPO_ROOT,
          env: childEnv,
          timeoutMs: SWIFT_TEST_TIMEOUT_MS,
        });
        const combined = `${testResult.stdout}\n${testResult.stderr}`;
        const testDetails = formatSubprocessFailure('test', 1, testResult);
        expect(testResult.timedOut, testDetails).toBe(false);
        expect(testResult.exitCode, testDetails).toBe(0);
        expect(combined, testDetails).not.toContain('with 0 tests');

        // Verify every standard RS256 JWT minted by the Swift client with pyric-admin verifyToken().
        const adminAppCheck = getAppCheck(adminApp);
        expect(host.traffic.mintedStandardTokens.length).toBeGreaterThanOrEqual(5);
        for (const jwt of host.traffic.mintedStandardTokens) {
          const verified = await adminAppCheck.verifyToken(jwt);
          expect([IOS_APP_ID, SHARED_SERVICES_IOS_APP_ID]).toContain(verified.appId);
          expect(verified.token.aud).toContain(`projects/${PROJECT_ID}`);
        }

        // Verify limited-use tokens minted by Swift client enforce single-use replay protection.
        expect(host.traffic.mintedLimitedUseTokens.length).toBeGreaterThanOrEqual(2);
        for (const limitedJwt of host.traffic.mintedLimitedUseTokens) {
          const consumeFirst = await adminAppCheck.verifyToken(limitedJwt, { consume: true });
          expect(consumeFirst.appId).toBe(IOS_APP_ID);
          expect(consumeFirst.alreadyConsumed).toBe(false);
          const consumeReplay = await adminAppCheck.verifyToken(limitedJwt, { consume: true });
          expect(consumeReplay.alreadyConsumed).toBe(true);
        }

        // Verify built-in, default DeviceCheck, and custom providers all minted over the live host.
        for (const provider of ['debug', 'app-attest', 'device-check', 'custom-fallback']) {
          expect(host.traffic.mintedStandardProviders.has(provider)).toBe(true);
        }
        expect(host.traffic.mintedLimitedProviders.has('custom-override')).toBe(true);

        // Verify AI and shared Auth/Firestore/RTDB operations carried valid App Check JWTs.
        const aiAttached = host.traffic.attachedTokensByMethod.get('ai.generateContent');
        expect(aiAttached).toBeDefined();
        if (aiAttached === undefined || aiAttached.length < 4) {
          throw new Error('Expected attached appCheckToken on all Swift ai.generateContent calls');
        }
        for (const attachedJwt of aiAttached) {
          const verifiedAttached = await adminAppCheck.verifyToken(attachedJwt);
          expect([IOS_APP_ID, SHARED_SERVICES_IOS_APP_ID]).toContain(verifiedAttached.appId);
        }

        for (const sharedMethod of ['auth.createUser', 'setDoc', 'getDoc', 'rtdb.set', 'rtdb.get']) {
          const tokens = host.traffic.attachedTokensByMethod.get(sharedMethod) ?? [];
          expect(tokens.length).toBeGreaterThanOrEqual(1);
          const verifiedShared = await adminAppCheck.verifyToken(tokens[0]!);
          expect(verifiedShared.appId).toBe(SHARED_SERVICES_IOS_APP_ID);
        }

        // Verify live host error bridging exercised every injected fault project ID.
        for (const faultProjectId of FAULT_ERROR_BY_PROJECT_ID.keys()) {
          expect(host.traffic.injectedFaults).toContain(`appCheck.getToken:${faultProjectId}`);
          expect(host.traffic.injectedFaults).toContain(`appCheck.getLimitedUseToken:${faultProjectId}`);
        }

        // Verify process-environment debug token precedence (AppCheckDebugToken > FIRAAppCheckDebugToken).
        for (const envRun of [
          {
            extraEnv: { FIRAAppCheckDebugToken: 'live-legacy-debug-token' },
            expectedToken: 'live-legacy-debug-token',
          },
          {
            extraEnv: {
              AppCheckDebugToken: 'live-primary-debug-token',
              FIRAAppCheckDebugToken: 'live-legacy-debug-token',
            },
            expectedToken: 'live-primary-debug-token',
          },
        ]) {
          const envRunRes = await runManagedSubprocess({
            command: detectedSwiftBinary,
            args: [
              'test',
              '--skip-build',
              '--disable-xctest',
              '--disable-index-store',
              '-Xswiftc',
              '-gnone',
              '--no-parallel',
              '--package-path',
              SWIFT_CLIENT_DIR,
              '--scratch-path',
              swiftScratchDir,
              '--filter',
              'debugProviderProcessEnvironmentResolution',
            ],
            cwd: REPO_ROOT,
            env: {
              ...childEnv,
              ...envRun.extraEnv,
              PYRIC_EXPECT_DEBUG_TOKEN: envRun.expectedToken,
            },
            timeoutMs: SWIFT_TEST_TIMEOUT_MS,
          });
          const envDetails = formatSubprocessFailure('env-test', 1, envRunRes);
          expect(envRunRes.timedOut, envDetails).toBe(false);
          expect(envRunRes.exitCode, envDetails).toBe(0);
          expect(`${envRunRes.stdout}\n${envRunRes.stderr}`, envDetails).not.toContain('with 0 tests');
        }
      } finally {
        await deleteApp(adminApp);
        verifySandbox.dispose();
        await host.close();
      }
    },
    SWIFT_LIVE_HOST_TEST_TIMEOUT_MS,
  );
});
