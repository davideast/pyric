import { afterEach, describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ViteDevServer } from 'vite';
import { initializeSandbox } from 'pyric/sandbox';
import { processActivation } from 'pyric/sandbox/internal';
import { connectBridge } from '../../src/bridge/client/bridge.js';
import { deriveBridgeFrameLimits } from '../../src/bridge/frame-limits.js';
import { MAX_BRIDGE_FRAME_BYTES, type AttachAckFromBridge, type HelloFromBridge } from '../../src/bridge/protocol.js';
import { applySocketReceiverMaxPayload } from '../../src/register/client/node-realm.js';
import { createBridgeMount, type BridgeMount, type BridgeMountOptions } from '../../src/serve/bridge-mount.js';
import { injectServeTags } from '../../src/serve/html-injection.js';
import { workerInitPayload } from '../../src/serve/runtime/hosted-target.js';
import { createSandboxSession, type SandboxSession } from '../../src/serve/sandbox-session.js';
import { attachViteSsrActivation } from '../../src/serve/vite-ssr-activation.js';
import { relayWorkerOp } from '../../src/serve/worker/client.js';
import { wirePort } from '../../src/serve/worker/client/core.js';
import { getDeferredFirestore } from '../../src/serve/worker/client/deferred-connection.js';
import type { ClientDb, ClientPort } from '../../src/serve/worker/client/handles.js';
import { getHostedFirestore, type HostedSocketRealm } from '../../src/serve/worker/client/websocket-connection.js';
import { useTempDirs } from '../use-temp-dirs.js';

const MiB = 1024 * 1024;
const makeTempDir = useTempDirs('max-frame-client-caps-');

function fakeViteServer(address: AddressInfo, listening = true): ViteDevServer & { listen(): void } {
  const http = Object.assign(new EventEmitter(), { listening, address: () => address });
  return {
    httpServer: http,
    listen() {
      http.listening = true;
      http.emit('listening');
    },
  } as unknown as ViteDevServer & { listen(): void };
}

interface FakeSocket {
  listeners: Map<string, Array<(e: unknown) => void>>;
  sent: string[];
  readyState: number;
  onopen: ((e: unknown) => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: ((e: { code: number; reason: string }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  addEventListener(type: string, fn: (e: unknown) => void): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  emit(type: string, event: unknown): void;
}

function createFakeSocket(): FakeSocket {
  const listeners = new Map<string, Array<(e: unknown) => void>>();
  return {
    listeners,
    sent: [],
    readyState: 1,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    send(data) {
      this.sent.push(data);
    },
    close() {
      this.readyState = 3;
    },
    emit(type, event) {
      for (const fn of listeners.get(type) ?? []) fn(event);
    },
  };
}

async function runNode(code: string, env: Record<string, string | undefined> = {}): Promise<{ status: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.env.PYRIC_TEST_NODE ?? 'node', '--input-type=module', '-e', code], {
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { status, stdout: stdout.trim(), stderr: stderr.trim() };
}

describe('client-side bridge.maxFrameMiB cap propagation', () => {
  const activations: Array<{ close(): void }> = [];
  const servers: Server[] = [];
  const mounts: BridgeMount[] = [];
  const sessions: SandboxSession[] = [];

  afterEach(async () => {
    for (const a of activations.splice(0).reverse()) a.close();
    await Promise.all(sessions.splice(0).map((s) => s.close()));
    await Promise.all(mounts.splice(0).map((m) => m.close()));
    await Promise.all(
      servers.splice(0).map((s) => {
        s.closeAllConnections();
        return new Promise<void>((done) => s.close(() => done()));
      }),
    );
  });

  async function startMount(opts: BridgeMountOptions): Promise<{ wsUrl: string }> {
    const projectDir = makeTempDir('proj-');
    const mount = createBridgeMount({ disableAuditLog: true, projectKey: projectDir, ...opts });
    mounts.push(mount);
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      void mount.handler(req, res, url).then((handled) => {
        if (!handled && !res.headersSent) res.writeHead(404).end();
      });
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
    const port = (server.address() as AddressInfo).port;
    mount.attachHost({ servers: [server], projectDir, origin: () => ({ host: '127.0.0.1', port }) });
    return { wsUrl: `ws://127.0.0.1:${port}/__pyric/sandbox` };
  }

  it('exposes Vite SSR activation maxFrameBytes per origin and updates across generations', () => {
    const serverA = fakeViteServer({ address: '127.0.0.1', family: 'IPv4', port: 6101 }, false);
    activations.push(attachViteSsrActivation(serverA, true, {}, { honorsCertificatePin: () => true, maxFrameBytes: 128 * MiB }));
    const activation = processActivation()!;
    expect(activation.maxFrameBytes?.('ws://127.0.0.1:6101/__pyric/sandbox')).toBeUndefined();

    serverA.listen();
    expect(activation.maxFrameBytes?.('ws://127.0.0.1:6101/__pyric/sandbox')).toBe(128 * MiB);
    expect(activation.maxFrameBytes?.('http://127.0.0.1:6101/__pyric/init.json')).toBe(128 * MiB);
    expect(activation.maxFrameBytes?.('ws://127.0.0.1:6102/__pyric/sandbox')).toBeUndefined();
    expect(activation.maxFrameBytes?.('ws://example.com:6101/__pyric/sandbox')).toBeUndefined();

    const serverB = fakeViteServer({ address: '127.0.0.1', family: 'IPv4', port: 6102 }, true);
    activations.push(attachViteSsrActivation(serverB, true, {}, { honorsCertificatePin: () => true, maxFrameBytes: 2 * MiB }));
    expect(activation.maxFrameBytes?.('ws://127.0.0.1:6101/__pyric/sandbox')).toBeUndefined();
    expect(activation.maxFrameBytes?.('ws://127.0.0.1:6102/__pyric/sandbox')).toBe(2 * MiB);

    activations.pop()!.close();
    expect(processActivation()).toBeUndefined();
  });

  it('reads in-process activation maxFrameBytes in bootstrap socketRealm and updates ws _receiver._maxPayload', async () => {
    const { wsUrl } = await startMount({ maxFrameMiB: 2 });
    const pyricInternalUrl = new URL('../../../pyric/dist/sandbox/internal/index.js', import.meta.url).href;
    const bootstrapUrl = new URL('../../dist/register/client/bootstrap.js', import.meta.url).href;
    const runtimeOriginUrl = new URL('../../dist/serve/entries/runtime-origin.js', import.meta.url).href;
    const ssrWorkerUrl = new URL('../../dist/serve/vite-ssr-worker-activation.js', import.meta.url).href;

    // 1. Bootstrap socketRealm consults in-process activation maxFrameBytes and passes it to ws.
    const bootstrapRes = await runNode(
      `import { installProcessActivation, clearProcessActivation } from ${JSON.stringify(pyricInternalUrl)};
       const act = {
         label: 'test-ssr',
         host: async () => ${JSON.stringify(wsUrl.replace(/^ws:/, 'http:').replace('/__pyric/sandbox', ''))},
         offHostError: (d) => new Error(d),
         adminSandbox: () => { throw new Error('unused'); },
         maxFrameBytes: (u) => u.includes('/__pyric/sandbox') ? ${2 * MiB} : undefined,
       };
       installProcessActivation(act);
       await import(${JSON.stringify(bootstrapUrl)});
       const { nodeRuntimeOrigin } = await import(${JSON.stringify(runtimeOriginUrl)});
       const realm = nodeRuntimeOrigin().socketRealm;
       const advertised = realm.maxFrameBytes(${JSON.stringify(wsUrl)});
       const ws = realm.createSocket(${JSON.stringify(wsUrl)});
       ws.addEventListener('open', () => {
         const before = ws._receiver?._maxPayload;
         realm.applyMaxPayload(ws, ${128 * MiB});
         const after = ws._receiver?._maxPayload;
         console.log(JSON.stringify({ advertised, before, after }));
         ws.close();
         clearProcessActivation(act);
         process.exit(0);
       });
       ws.addEventListener('error', (e) => { console.error(e.message ?? e); process.exit(1); });`,
      { PYRIC_SANDBOX: '' },
    );
    expect(bootstrapRes).toEqual({
      status: 0,
      stderr: '',
      stdout: JSON.stringify({ advertised: 2 * MiB, before: 2 * MiB, after: 128 * MiB }),
    });

    // 2. Worker-thread Vite SSR activation propagates maxFrameBytes from main thread snapshot.
    const workerRes = await runNode(
      `import { Worker } from 'node:worker_threads';
       import { publishMainViteSsrActivation, clearMainViteSsrActivation } from ${JSON.stringify(ssrWorkerUrl)};
       const gen = publishMainViteSsrActivation(true, async () => ({
         status: 'ready',
         generationId: 1,
         hosted: true,
         url: 'http://127.0.0.1:6150',
         maxFrameBytes: ${96 * MiB},
       }));
       const w = new Worker(\`
         import { parentPort } from 'node:worker_threads';
         import { processActivation } from ${JSON.stringify(pyricInternalUrl)};
         import { ensureWorkerViteSsrActivation } from ${JSON.stringify(ssrWorkerUrl)};
         await ensureWorkerViteSsrActivation({ PYRIC_SANDBOX: '' });
         const act = processActivation();
         await act.host();
         parentPort.postMessage({
           match: act.maxFrameBytes?.('ws://127.0.0.1:6150/__pyric/sandbox'),
           other: act.maxFrameBytes?.('ws://127.0.0.1:6151/__pyric/sandbox') ?? null,
         });
       \`, { eval: true });
       w.once('message', (msg) => {
         console.log(JSON.stringify(msg));
         clearMainViteSsrActivation(gen);
         process.exit(0);
       });
       w.once('error', (e) => { console.error(e); process.exit(1); });`,
      { PYRIC_SANDBOX: '' },
    );
    expect(workerRes).toEqual({
      status: 0,
      stderr: '',
      stdout: JSON.stringify({ match: 96 * MiB, other: null }),
    });

    // 3. applySocketReceiverMaxPayload ignores invalid values and missing receivers.
    const mockSock = { _receiver: { _maxPayload: 1024 } };
    applySocketReceiverMaxPayload(mockSock, 0);
    applySocketReceiverMaxPayload(mockSock, -5);
    applySocketReceiverMaxPayload(mockSock, 999 * MiB);
    expect(mockSock._receiver._maxPayload).toBe(1024);
    applySocketReceiverMaxPayload({}, 2 * MiB);
  }, 15_000);

  it('invokes realm.applyMaxPayload when attach-ack advertises maxFrameBytes', async () => {
    let sock: FakeSocket | undefined;
    const applied: number[] = [];
    const realm: HostedSocketRealm = {
      platform: 'node',
      createSocket() {
        sock = createFakeSocket();
        return sock as unknown as WebSocket;
      },
      releaseTimer() {},
      traffic() {},
      applyMaxPayload(_socket, bytes) {
        applied.push(bytes);
      },
    };
    const db = getHostedFirestore({ url: 'ws://127.0.0.1:6199/__pyric/sandbox', projectKey: 'proj', realm });
    sock!.emit('open', {});
    await Promise.resolve();
    const ack: AttachAckFromBridge = {
      type: 'attach-ack',
      protocol: 1,
      bridgeVersion: '0.0.0',
      peerConnected: true,
      clientSessionId: 'c1',
      projectKey: 'proj',
      capabilities: ['worker-port'],
      maxFrameBytes: 128 * MiB,
    };
    sock!.emit('message', { data: JSON.stringify(ack) });
    expect(applied).toEqual([128 * MiB]);
    expect(db.port.maxFrameBytes).toBe(128 * MiB);
    db.port.close();
  });

  it('includes non-default maxFrameBytes in InitPayload and WorkerInitPayload and omits default/remote-peer', async () => {
    const projectDir = makeTempDir('session-');
    const sdkDir = join(projectDir, 'sdk');
    mkdirSync(sdkDir, { recursive: true });

    const defaultSession = await createSandboxSession({
      projectDir,
      firebaseConfig: null,
      sdk: { dir: sdkDir },
      studio: false,
      maxFrameBytes: MAX_BRIDGE_FRAME_BYTES,
    });
    sessions.push(defaultSession);
    expect('maxFrameBytes' in defaultSession.payload()).toBe(false);

    const customSession = await createSandboxSession({
      projectDir,
      firebaseConfig: null,
      sdk: { dir: sdkDir },
      studio: false,
      maxFrameBytes: 128 * MiB,
    });
    sessions.push(customSession);
    expect(customSession.payload().maxFrameBytes).toBe(128 * MiB);

    expect(workerInitPayload('proj', undefined, undefined, undefined, { maxFrameBytes: MAX_BRIDGE_FRAME_BYTES })).toEqual({
      hosted: true,
      projectKey: 'proj',
      bridgeUrl: '/__pyric/sandbox',
    });
    expect(workerInitPayload('proj', undefined, undefined, undefined, { maxFrameBytes: 2 * MiB })).toEqual({
      hosted: true,
      projectKey: 'proj',
      bridgeUrl: '/__pyric/sandbox',
      maxFrameBytes: 2 * MiB,
    });
    expect(workerInitPayload(undefined, undefined, undefined, undefined, { hosted: true, maxFrameBytes: 2 * MiB })).toEqual({
      hosted: true,
      projectKey: null,
      bridgeUrl: null,
    });

    const remoteHtml = injectServeTags('<head></head>', {
      hosted: { projectKey: 'proj' },
      remotePeer: true,
      maxFrameBytes: 2 * MiB,
    });
    expect(remoteHtml).not.toContain('maxFrameBytes');
  });

  it('applies initial maxFrameBytes to detached and deferred hosted writes before attach-ack', async () => {
    const sockets: FakeSocket[] = [];
    const prevWs = globalThis.WebSocket;
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = function FakeWs() {
      const s = createFakeSocket();
      sockets.push(s);
      return s;
    };
    try {
      const db = getHostedFirestore({
        url: 'ws://127.0.0.1:6200/__pyric/sandbox',
        projectKey: 'proj',
        maxFrameBytes: 1 * MiB,
      });
      expect(db.port.maxFrameBytes).toBe(1 * MiB);
      expect(() =>
        db.port.postMessage({ t: 'appConfig', options: { projectId: 'p', pad: 'x'.repeat(MiB + 1024) } } as never),
      ).toThrow('Bridge request exceeds 1 MiB frame limit');

      // Deferred hosted DB seeds port.maxFrameBytes before replaying queued startup writes.
      let resolveTransport!: (fn: (port: ClientPort) => ClientDb) => void;
      const transport = new Promise<(port: ClientPort) => ClientDb>((resolve) => {
        resolveTransport = resolve;
      });
      const deferred = getDeferredFirestore(transport);
      deferred.port.postMessage({ t: 'appConfig', options: { projectId: 'p', pad: 'a'.repeat(512 * 1024) } } as never);
      resolveTransport((port) =>
        getHostedFirestore({ url: 'ws://127.0.0.1:6200/__pyric/sandbox', projectKey: 'proj', maxFrameBytes: 128 * MiB }, port),
      );
      await transport;
      expect(deferred.port.maxFrameBytes).toBe(128 * MiB);
      expect(deriveBridgeFrameLimits(deferred.port.maxFrameBytes).maxQueuedOperationBytes).toBe(256 * MiB);

      db.port.close();
      deferred.port.close();
    } finally {
      (globalThis as unknown as { WebSocket: typeof prevWs }).WebSocket = prevWs;
    }
  });

  it('notifies onMaxFrameBytes on hello-ack so SharedWorker relay ports adopt the bridge limit', async () => {
    const sockets: FakeSocket[] = [];
    const prevWs = globalThis.WebSocket;
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = function FakeWs() {
      const s = createFakeSocket();
      sockets.push(s);
      return s;
    };
    const sandbox = initializeSandbox();
    const port: ClientPort = {
      onmessage: null,
      postMessage() {},
      start() {},
      close() {},
    };
    wirePort(port);
    const wdb: ClientDb = { __kind: 'client-db', port };
    const seen: number[] = [];
    let connected: ReturnType<typeof connectBridge> | undefined;
    try {
      connected = connectBridge(sandbox as never, {
        url: 'ws://127.0.0.1:6201/__pyric/sandbox',
        noReconnect: true,
        onMaxFrameBytes: (bytes) => {
          seen.push(bytes);
          wdb.port.maxFrameBytes = bytes;
        },
        workerRelay: {
          op: async () => ({ ok: true }),
          subscribe: () => () => {},
        },
      });
      const sock = sockets[0]!;
      const ackLow: HelloFromBridge = { type: 'hello-ack', protocol: 1, bridgeVersion: '0.0.0', maxFrameBytes: 512 };
      sock.onmessage?.({ data: JSON.stringify(ackLow) });
      expect(seen).toEqual([512]);
      expect(wdb.port.maxFrameBytes).toBe(512);
      await expect(
        relayWorkerOp(wdb, { method: 'rtdb.get', instance: undefined, path: 'x'.repeat(1200) }),
      ).rejects.toThrow('queued operation byte limit');

      const ackHigh: HelloFromBridge = { type: 'hello-ack', protocol: 1, bridgeVersion: '0.0.0', maxFrameBytes: 128 * MiB };
      sock.onmessage?.({ data: JSON.stringify(ackHigh) });
      expect(wdb.port.maxFrameBytes).toBe(128 * MiB);

      const ackDefault: HelloFromBridge = { type: 'hello-ack', protocol: 1, bridgeVersion: '0.0.0' };
      sock.onmessage?.({ data: JSON.stringify(ackDefault) });
      expect(wdb.port.maxFrameBytes).toBe(MAX_BRIDGE_FRAME_BYTES);
    } finally {
      connected?.disconnect();
      (globalThis as unknown as { WebSocket: typeof prevWs }).WebSocket = prevWs;
    }
  });
});
