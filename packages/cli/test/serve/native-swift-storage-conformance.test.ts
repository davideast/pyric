import { describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { createMemoryBackend, initializeSandbox } from 'pyric/sandbox';
import { deleteApp, initializeApp } from 'pyric-admin/app';
import { getAppCheck } from 'pyric-admin/app-check';
import { createPrivateJobTmpDir, removePrivateJobTmpDir } from '../../../../scripts/lib/private-job-tmpdir.ts';
import {
  STORAGE_BYTE_ROUTE_CAPABILITY, WORKER_PORT_CAPABILITY, WORKER_RELAY_CAPABILITY,
  type BridgeMessage, type WorkerResFrame,
} from '../../src/bridge/protocol.js';
import { createBridge } from '../../src/bridge/server/bridge.js';
import { attachPeer } from '../../src/bridge/server/peer.js';
import { createHostedRuntime } from '../../src/serve/hosted/runtime.js';
import { makeInMemoryHostedStorage } from './native-swift-storage-live-host-fixture.ts';
import {
  SWIFT_LIVE_HOST_SCRATCH_SUBPATH, SWIFT_LIVE_HOST_TEST_TIMEOUT_MS, SWIFT_TEST_TIMEOUT_MS,
  buildSwiftLiveHostTests, collectProcessEnv, formatSubprocessFailure, probeSwiftLiveToolchain, runManagedSubprocess,
} from './swift-live-host-subprocess.ts';

const REPO_ROOT = resolve(import.meta.dir, '../../../..');
const SWIFT_CLIENT_DIR = resolve(REPO_ROOT, 'packages/swift-client');
const PROJECT_ID = 'demo-swift-storage';
const DEFAULT_STORAGE_BUCKET = 'demo-swift-storage.appspot.com';
const IOS_APP_ID = '1:424242424242:ios:swiftstorageapp';

const STORAGE_RULES = `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /users/{userId}/{allPaths=**} {
      allow read, write: if request.auth != null && request.auth.uid == userId;
    }
    match /validated/{userId}/{allPaths=**} {
      allow read: if request.auth != null && request.auth.uid == userId;
      allow write: if request.auth != null && request.auth.uid == userId
        && request.resource.size <= 4096 && request.resource.contentType.matches('application/.*');
    }
    match /public/{allPaths=**} {
      allow read: if true;
      allow write: if request.auth != null;
    }
  }
}`;

interface ObservedSwiftStorageTraffic {
  rpcMethods: string[];
  attachedBridgeAppCheckTokens: string[];
  httpRequests: Array<{ method: string; pathname: string; appCheckHeader: string | null }>;
}

async function startLiveSwiftStorageBridgeHost() {
  const scratchDir = createPrivateJobTmpDir('swift-storage-live');
  const storageBackend = makeInMemoryHostedStorage(scratchDir);
  const bridge = createBridge({ serverLabel: 'swift-storage-live-host' });
  const sockets = new Set<Socket>();
  const wss = new WebSocketServer({ noServer: true });
  let baseOrigin = 'http://127.0.0.1:0';
  const traffic: ObservedSwiftStorageTraffic = {
    rpcMethods: [],
    attachedBridgeAppCheckTokens: [],
    httpRequests: [],
  };

  const hostedRuntime = await createHostedRuntime(
    {
      rules: null,
      rulesHash: null,
      databaseRules: null,
      databaseRulesHash: null,
      storageRules: STORAGE_RULES,
      storageRulesHash: null,
      bridgeUrl: null,
      seed: null,
      capture: false,
      hosted: true,
      projectKey: 'swift-storage-live-host',
      permissive: false,
      appOptions: {
        projectId: PROJECT_ID,
        appId: IOS_APP_ID,
        storageBucket: DEFAULT_STORAGE_BUCKET,
      },
    },
    () => baseOrigin,
    (message) => {
      bridge.handleSandboxMessage(message);
    },
    REPO_ROOT,
    {
      persistence: {
        backend: createMemoryBackend(),
        storage: storageBackend,
        checkpoints: {},
        state: { seed: async () => false },
        repairedObjects: [],
        sweep: Promise.resolve({ removed: 0, bytesRemoved: 0 }),
        close: () => {},
        status: () => ({ state: 'healthy' as const }),
        onFailure: () => () => {},
        markUnhealthy: () => {},
        seed: async () => false,
      },
      record: false,
    },
  );

  await hostedRuntime.deployRules('storage', STORAGE_RULES);
  await hostedRuntime.deployRules('storage', STORAGE_RULES, { bucket: 'archive-vault' });

  const unregisterPeer = bridge.registerSandboxPeer(
    (inbound) => {
      if (inbound.type === 'worker-op') {
        const opRecord = inbound.op as Record<string, unknown>;
        if (typeof opRecord.method === 'string') {
          traffic.rpcMethods.push(opRecord.method);
          if (opRecord.method.startsWith('storage.') && typeof opRecord.appCheckToken === 'string') {
            traffic.attachedBridgeAppCheckTokens.push(opRecord.appCheckToken);
          }
        }
      }
      hostedRuntime.receive(inbound);
    },
    [],
    'swift-storage-sandbox-peer',
    [WORKER_RELAY_CAPABILITY, WORKER_PORT_CAPABILITY, STORAGE_BYTE_ROUTE_CAPABILITY],
    undefined,
    hostedRuntime.instanceId,
  );

  const server = createServer((req, res) => {
    let reqUrl = '/';
    if (req.url !== undefined) {
      reqUrl = req.url;
    }
    const parsed = new URL(reqUrl, baseOrigin);
    let method = 'GET';
    if (req.method !== undefined) {
      method = req.method;
    }
    const rawAppCheckHeader = req.headers['x-firebase-appcheck'];
    const appCheckHeader =
      typeof rawAppCheckHeader === 'string' && rawAppCheckHeader.length > 0 ? rawAppCheckHeader : null;
    traffic.httpRequests.push({ method, pathname: parsed.pathname, appCheckHeader });
    void hostedRuntime.storageHttp(req, res, parsed).then((handled) => {
      if (!handled) {
        res.writeHead(404).end();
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

  return {
    baseOrigin,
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
      removePrivateJobTmpDir(scratchDir);
    },
  };
}

const SWIFT_TOOLCHAIN = probeSwiftLiveToolchain();
const shouldSkipSwiftSubprocess = SWIFT_TOOLCHAIN.skip;
const detectedSwiftBinary = SWIFT_TOOLCHAIN.swiftBinary;
if (SWIFT_TOOLCHAIN.skip && SWIFT_TOOLCHAIN.skipReason !== null) {
  console.warn(`[native-swift-storage-conformance] skipping PyricStorageTests: ${SWIFT_TOOLCHAIN.skipReason}`);
}

describe('native Swift Cloud Storage live-host conformance', () => {
  test('enforces Storage Rules, byte-route upload/download, and downloadURL over WebSocket + HTTP', async () => {
    const host = await startLiveSwiftStorageBridgeHost();
    const socket = new WebSocket(host.bridgeUrl);

    try {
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
          clientSessionId: 'swift-storage-smoke',
          clientInfo: { platform: 'swift' },
        } satisfies BridgeMessage),
      );
      await ackPromise;

      let seq = 0;
      const sendOp = async (op: Record<string, unknown>): Promise<WorkerResFrame> => {
        seq += 1;
        const id = `swift-storage-op-${seq}`;
        const replyPromise = new Promise<WorkerResFrame>((resolveReply) => {
          replies.set(id, resolveReply);
        });
        socket.send(JSON.stringify({ type: 'worker-op', id, op } as BridgeMessage));
        return replyPromise;
      };

      const deniedRes = await sendOp({
        method: 'storage.beginUpload',
        path: 'users/uid-1/hello.txt',
        size: 5,
      });
      expect(deniedRes.ok).toBe(false);
      if (!deniedRes.ok) {
        expect(deniedRes.error.code).toBe('storage/unauthorized');
      }

      const payload = new TextEncoder().encode('swift-storage-smoke-payload');
      const beginRes = await sendOp({
        method: 'storage.beginUpload',
        path: 'users/uid-1/hello.txt',
        size: payload.byteLength,
        contentType: 'text/plain',
        metadata: { customMetadata: { sdk: 'swift' } },
        actAs: { mode: 'as', uid: 'uid-1' },
      });
      expect(beginRes.ok).toBe(true);
      if (!beginRes.ok) {
        throw new Error('Expected storage.beginUpload to succeed');
      }
      const begun = beginRes.value as { uploadId: string; uploadUrl: string };
      const putHttp = await fetch(new URL(begun.uploadUrl, host.baseOrigin), {
        method: 'PUT',
        headers: { 'content-range': `bytes 0-${payload.byteLength - 1}/${payload.byteLength}` },
        body: payload,
      });
      expect(putHttp.status).toBe(200);

      const finishRes = await sendOp({
        method: 'storage.finishUpload',
        uploadId: begun.uploadId,
        actAs: { mode: 'as', uid: 'uid-1' },
      });
      expect(finishRes.ok).toBe(true);

      const urlRes = await sendOp({
        method: 'storage.getDownloadURL',
        path: 'users/uid-1/hello.txt',
        actAs: { mode: 'as', uid: 'uid-1' },
      });
      expect(urlRes.ok).toBe(true);
      if (!urlRes.ok) {
        throw new Error('Expected storage.getDownloadURL to succeed');
      }
      const downloadPath = (urlRes.value as { path: string }).path;
      const fetched = await fetch(new URL(downloadPath, host.baseOrigin));
      expect(fetched.status).toBe(200);
      expect(await fetched.text()).toBe('swift-storage-smoke-payload');
    } finally {
      socket.terminate();
      await host.close();
    }
  });

  test.skipIf(shouldSkipSwiftSubprocess)(
    'runs packages/swift-client PyricStorageTests over live HostedRuntime WebSocket + HTTP byte route',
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

      const host = await startLiveSwiftStorageBridgeHost();
      try {
        const childEnv: Record<string, string> = { ...baseEnv, PYRIC_LIVE_STORAGE_BRIDGE_URL: host.bridgeUrl };

        const testResult = await runManagedSubprocess({
          command: detectedSwiftBinary,
          args: [
            'test', '--skip-build', '--disable-xctest', '--disable-index-store',
            '-Xswiftc', '-gnone', '--no-parallel',
            '--package-path', SWIFT_CLIENT_DIR,
            '--scratch-path', swiftScratchDir,
            '--filter', 'PyricStorageTests',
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

        expect(host.traffic.rpcMethods).toContain('storage.beginUpload');
        expect(host.traffic.rpcMethods).toContain('storage.finishUpload');
        expect(host.traffic.rpcMethods).toContain('storage.getMetadata');
        expect(host.traffic.rpcMethods).toContain('storage.getDownloadURL');
        expect(host.traffic.rpcMethods).toContain('storage.updateMetadata');
        expect(host.traffic.rpcMethods).not.toContain('storage.setMetadata');
        expect(host.traffic.rpcMethods).toContain('storage.listAll');
        expect(host.traffic.rpcMethods).toContain('storage.deleteObject');
        expect(host.traffic.httpRequests.filter((r) => r.method === 'PUT').length).toBeGreaterThanOrEqual(8);
        expect(host.traffic.httpRequests.filter((r) => r.method === 'GET').length).toBeGreaterThanOrEqual(8);
        expect(host.traffic.httpRequests.some((r) => r.pathname.includes('archive-vault'))).toBe(true);
        expect(host.traffic.httpRequests.some((r) => r.pathname.includes('%C3%A9'))).toBe(true);

        const httpAppCheckPuts = host.traffic.httpRequests.filter(
          (r) => r.method === 'PUT' && r.appCheckHeader !== null,
        );
        const httpAppCheckGets = host.traffic.httpRequests.filter(
          (r) => r.method === 'GET' && r.pathname.includes('protected.txt') && r.appCheckHeader !== null,
        );
        expect(httpAppCheckPuts.length).toBeGreaterThanOrEqual(1);
        expect(httpAppCheckGets.length).toBeGreaterThanOrEqual(1);
        expect(host.traffic.attachedBridgeAppCheckTokens.length).toBeGreaterThanOrEqual(1);

        const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
        const adminApp = initializeApp(
          { sandbox: verifySandbox, projectId: PROJECT_ID },
          `storage-appcheck-verify-${Date.now()}`,
        );
        try {
          const adminAppCheck = getAppCheck(adminApp);
          for (const token of [
            httpAppCheckPuts[0]!.appCheckHeader!,
            httpAppCheckGets[0]!.appCheckHeader!,
            host.traffic.attachedBridgeAppCheckTokens[0]!,
          ]) {
            const verified = await adminAppCheck.verifyToken(token);
            expect(verified.appId).toBe(IOS_APP_ID);
          }
        } finally {
          await deleteApp(adminApp);
          verifySandbox.dispose();
        }
      } finally {
        await host.close();
      }
    },
    SWIFT_LIVE_HOST_TEST_TIMEOUT_MS,
  );
});
