import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { resolve } from 'node:path';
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

const REPO_ROOT = resolve(import.meta.dir, '../../../..');
const KT_CLIENT_DIR = resolve(REPO_ROOT, 'packages/kt-client');
const PROJECT_ID = 'demo-kotlin-appcheck';
const FAULT_PROJECT_ID = 'demo-fault-appcheck-throttled';
const ANDROID_APP_ID = '1:424242424242:android:kotlinliveapp';
const AUTOREFRESH_APP_ID = '1:424242424242:android:autorefreshlive';
const SHARED_SERVICES_APP_ID = '1:424242424242:android:sharedservices';
const PLACEHOLDER_APP_ID = '1:424242424242:android:placeholderapp';
const APP_CHECK_PLACEHOLDER_TOKEN = 'eyJlcnJvciI6IlVOS05PV05fRVJST1IifQ==';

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

interface ObservedAppCheckTraffic {
  mintedStandardTokens: string[];
  mintedLimitedUseTokens: string[];
  attachedTokensByMethod: Map<string, string[]>;
  aiAppCheckClaimsByMethod: Map<string, string[]>;
  injectedFaults: string[];
}

function recordObservedToken(target: Map<string, string[]>, method: string, token: string): void {
  let existing = target.get(method);
  if (existing === undefined) {
    existing = [];
    target.set(method, existing);
  }
  existing.push(token);
}

async function startLiveAppCheckBridgeHost() {
  const bridge = createBridge({ serverLabel: 'kotlin-appcheck-live-host' });
  const sockets = new Set<Socket>();
  const wss = new WebSocketServer({ noServer: true });
  let baseOrigin = 'http://127.0.0.1:0';

  const traffic: ObservedAppCheckTraffic = {
    mintedStandardTokens: [],
    mintedLimitedUseTokens: [],
    attachedTokensByMethod: new Map(),
    aiAppCheckClaimsByMethod: new Map(),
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
      projectKey: 'kotlin-appcheck-live-host',
      permissive: false,
      appOptions: {
        projectId: PROJECT_ID,
        appId: ANDROID_APP_ID,
        databaseURL: `https://${PROJECT_ID}-default-rtdb.firebaseio.com`,
      },
      aiEngine: {
        kind: 'scripted',
        script: [{ text: 'app-check-verified' }],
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
          opRecord.projectId === FAULT_PROJECT_ID
        ) {
          traffic.injectedFaults.push(`${method}:${FAULT_PROJECT_ID}`);
          bridge.handleSandboxMessage({
            type: 'worker-res',
            id: inbound.id,
            ok: false,
            error: {
              code: 'appCheck/throttled',
              message: 'Too many attestation attempts.',
            },
          });
          return;
        }
        if (method === 'appCheck.getToken') {
          pendingMintKindById.set(inbound.id, 'standard');
        } else if (method === 'appCheck.getLimitedUseToken') {
          pendingMintKindById.set(inbound.id, 'limited');
        }
        const attached = opRecord.appCheckToken;
        if (typeof method === 'string' && typeof attached === 'string') {
          recordObservedToken(traffic.attachedTokensByMethod, method, attached);
        }
        if (typeof method === 'string' && method.startsWith('ai.')) {
          const claim = opRecord.appCheck as { token?: unknown } | undefined;
          let aiToken: string | undefined;
          if (typeof claim?.token === 'string') {
            aiToken = claim.token;
          } else if (typeof attached === 'string') {
            aiToken = attached;
          }
          if (aiToken !== undefined) {
            recordObservedToken(traffic.aiAppCheckClaimsByMethod, method, aiToken);
          }
        }
      } else if (inbound.type === 'worker-sub') {
        const subRecord = inbound.sub as Record<string, unknown>;
        const target = subRecord.target as { service?: unknown; op?: unknown } | undefined;
        if (target?.service === 'ai' && target?.op === 'streamGenerateContent') {
          const claim = subRecord.appCheck as { token?: unknown } | undefined;
          let streamToken: string | undefined;
          if (typeof claim?.token === 'string') {
            streamToken = claim.token;
          } else if (typeof subRecord.appCheckToken === 'string') {
            streamToken = subRecord.appCheckToken;
          }
          if (streamToken !== undefined) {
            recordObservedToken(traffic.aiAppCheckClaimsByMethod, 'ai.streamGenerateContent', streamToken);
          }
        }
      }
      hostedRuntime.receive(inbound);
    },
    [],
    'kotlin-appcheck-sandbox-peer',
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

function detectCompatibleJavaMajor(): number | null {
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
  if (match === null) {
    return null;
  }
  const majorRaw = match[1];
  if (majorRaw === undefined) {
    return null;
  }
  const major = Number.parseInt(majorRaw, 10);
  if (Number.isNaN(major)) {
    return null;
  }
  return major;
}

const requireKotlinLive = process.env.PYRIC_REQUIRE_KOTLIN_LIVE === '1';
const isGenericCiShard = process.env.CI === 'true' && !requireKotlinLive;
const detectedJavaMajor = detectCompatibleJavaMajor();
const hasCompatibleJdk = detectedJavaMajor !== null && detectedJavaMajor >= 21;
const shouldSkipGradleRun = !requireKotlinLive && (isGenericCiShard || !hasCompatibleJdk);

describe('native Kotlin App Check live-host conformance', () => {
  test('mints standard and limited-use App Check JWTs over WebSocket verifiable by pyric-admin', async () => {
    const host = await startLiveAppCheckBridgeHost();
    const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
    const adminApp = initializeApp(
      { sandbox: verifySandbox, projectId: PROJECT_ID },
      `appcheck-smoke-${Date.now()}`,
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
          clientSessionId: 'kotlin-appcheck-smoke',
          clientInfo: { platform: 'kotlin' },
        } satisfies BridgeMessage),
      );
      await ackPromise;

      let seq = 0;
      const sendOp = async (op: Record<string, unknown>): Promise<WorkerResFrame> => {
        seq += 1;
        const id = `appcheck-op-${seq}`;
        const replyPromise = new Promise<WorkerResFrame>((resolveReply) => {
          replies.set(id, resolveReply);
        });
        socket.send(JSON.stringify({ type: 'worker-op', id, op } as BridgeMessage));
        return replyPromise;
      };

      const firstRes = await sendOp({
        method: 'appCheck.getToken',
        appId: ANDROID_APP_ID,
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
        appId: ANDROID_APP_ID,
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
        appId: ANDROID_APP_ID,
        projectId: PROJECT_ID,
        provider: 'play-integrity',
        forceRefresh: true,
      });
      expect(refreshedRes.ok).toBe(true);
      if (!refreshedRes.ok) {
        throw new Error('Expected forced appCheck.getToken to succeed');
      }
      const refreshedVal = refreshedRes.value as { token: string };
      expect(refreshedVal.token).not.toBe(firstVal.token);

      const verifiedStandard = await adminAppCheck.verifyToken(refreshedVal.token);
      expect(verifiedStandard.appId).toBe(ANDROID_APP_ID);
      expect(verifiedStandard.token.sub).toBe(ANDROID_APP_ID);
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
        appId: ANDROID_APP_ID,
        projectId: PROJECT_ID,
        provider: 'play-integrity',
      });
      expect(limitedRes.ok).toBe(true);
      if (!limitedRes.ok) {
        throw new Error('Expected appCheck.getLimitedUseToken to succeed');
      }
      const limitedVal = limitedRes.value as { token: string; expireTimeMillis: number };
      expect(limitedVal.expireTimeMillis).toBeLessThanOrEqual(Date.now() + 360_000);

      const firstConsume = await adminAppCheck.verifyToken(limitedVal.token, { consume: true });
      expect(firstConsume.appId).toBe(ANDROID_APP_ID);
      expect(firstConsume.alreadyConsumed).toBe(false);

      const secondConsume = await adminAppCheck.verifyToken(limitedVal.token, { consume: true });
      expect(secondConsume.alreadyConsumed).toBe(true);
    } finally {
      socket.terminate();
      await deleteApp(adminApp);
      verifySandbox.dispose();
      await host.close();
    }
  });

  test.skipIf(shouldSkipGradleRun)(
    'runs packages/kt-client AppCheckLiveBridgeTest over OkHttp and verifies minted + attached JWTs via pyric-admin',
    async () => {
      if (!hasCompatibleJdk) {
        throw new Error(
          `PYRIC_REQUIRE_KOTLIN_LIVE=1 requires JDK >= 21, detected: ${String(detectedJavaMajor)}`,
        );
      }
      const host = await startLiveAppCheckBridgeHost();
      const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
      const adminApp = initializeApp(
        { sandbox: verifySandbox, projectId: PROJECT_ID },
        `appcheck-kt-live-${Date.now()}`,
      );

      try {
        const gradlew = resolve(KT_CLIENT_DIR, 'gradlew');
        const proc = Bun.spawn(
          [
            gradlew,
            '-p',
            KT_CLIENT_DIR,
            ':cleanTest',
            ':test',
            '--tests',
            'dev.pyric.e2e.AppCheckLiveBridgeTest',
            '--stacktrace',
            '--no-daemon',
          ],
          {
            cwd: REPO_ROOT,
            env: {
              ...process.env,
              PYRIC_LIVE_APPCHECK_BRIDGE_URL: host.bridgeUrl,
            },
            stdout: 'pipe',
            stderr: 'pipe',
          },
        );
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        if (exitCode !== 0) {
          throw new Error(
            `Gradle AppCheckLiveBridgeTest exited ${exitCode}:\n${stdout}\n${stderr}`,
          );
        }

        const xmlReport = resolve(
          KT_CLIENT_DIR,
          'build/test-results/test/TEST-dev.pyric.e2e.AppCheckLiveBridgeTest.xml',
        );
        expect(existsSync(xmlReport)).toBe(true);
        const xml = readFileSync(xmlReport, 'utf8');
        expect(xml).toContain('tests="5"');
        expect(xml).toContain('skipped="0"');
        expect(xml).toContain('failures="0"');
        expect(xml).toContain('errors="0"');

        expect(host.traffic.injectedFaults).toContain(`appCheck.getToken:${FAULT_PROJECT_ID}`);
        expect(host.traffic.injectedFaults).toContain(`appCheck.getLimitedUseToken:${FAULT_PROJECT_ID}`);

        // Verify every JWT minted by the Kotlin client with pyric-admin getAppCheck().verifyToken().
        const adminAppCheck = getAppCheck(adminApp);
        expect(host.traffic.mintedStandardTokens.length).toBeGreaterThanOrEqual(10);
        const verifiedAppIds: string[] = [];
        for (const jwt of host.traffic.mintedStandardTokens) {
          const verified = await adminAppCheck.verifyToken(jwt);
          expect([
            ANDROID_APP_ID,
            AUTOREFRESH_APP_ID,
            SHARED_SERVICES_APP_ID,
            PLACEHOLDER_APP_ID,
          ]).toContain(verified.appId);
          expect(verified.token.aud).toContain(`projects/${PROJECT_ID}`);
          verifiedAppIds.push(verified.appId);
        }
        const autoRefreshMints = verifiedAppIds.filter((id) => id === AUTOREFRESH_APP_ID);
        expect(autoRefreshMints.length).toBe(4);

        expect(host.traffic.mintedLimitedUseTokens.length).toBe(1);
        const limitedJwt = host.traffic.mintedLimitedUseTokens[0];
        if (limitedJwt === undefined) {
          throw new Error('Expected one limited-use token from Kotlin live-host suite');
        }
        const consumeFirst = await adminAppCheck.verifyToken(limitedJwt, { consume: true });
        expect(consumeFirst.appId).toBe(ANDROID_APP_ID);
        expect(consumeFirst.alreadyConsumed).toBe(false);
        const consumeReplay = await adminAppCheck.verifyToken(limitedJwt, { consume: true });
        expect(consumeReplay.alreadyConsumed).toBe(true);

        // Verify shared FirebaseApp Auth, Firestore, and RTDB operations carried valid App Check JWTs automatically.
        for (const expectedMethod of [
          'auth.createUser',
          'setDoc',
          'getDoc',
          'rtdb.set',
          'rtdb.get',
        ]) {
          const attachedList = host.traffic.attachedTokensByMethod.get(expectedMethod);
          expect(attachedList, `missing attached appCheckToken on ${expectedMethod}`).toBeDefined();
          if (attachedList === undefined || attachedList.length === 0) {
            throw new Error(`Expected non-empty attached token list on ${expectedMethod}`);
          }
          const jwtList = attachedList.filter((tok) => tok !== APP_CHECK_PLACEHOLDER_TOKEN);
          expect(jwtList.length).toBeGreaterThanOrEqual(1);
          for (const attachedJwt of jwtList) {
            const verifiedAttached = await adminAppCheck.verifyToken(attachedJwt);
            expect(verifiedAttached.appId).toBe(SHARED_SERVICES_APP_ID);
          }
        }

        // Verify placeholder fallback substituted APP_CHECK_PLACEHOLDER_TOKEN across Auth, Firestore, RTDB, and AI.
        for (const expectedMethod of [
          'auth.signInAnonymously',
          'setDoc',
          'rtdb.set',
        ]) {
          const attachedList = host.traffic.attachedTokensByMethod.get(expectedMethod) ?? [];
          expect(attachedList).toContain(APP_CHECK_PLACEHOLDER_TOKEN);
        }
        for (const aiMethod of [
          'ai.generateContent',
          'ai.countTokens',
          'ai.streamGenerateContent',
        ]) {
          const aiTokens = host.traffic.aiAppCheckClaimsByMethod.get(aiMethod) ?? [];
          expect(aiTokens).toContain(APP_CHECK_PLACEHOLDER_TOKEN);
        }
      } finally {
        await deleteApp(adminApp);
        verifySandbox.dispose();
        await host.close();
      }
    },
    180_000,
  );
});
