import { afterEach, describe, expect, it } from 'bun:test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket as NodeWebSocket } from 'ws';
import {
  MAX_PENDING_OBSERVATION_BYTES,
  assertValidBridgeMaxFrameMiB,
  bridgeBacklogCloseMessage,
  bridgeFrameLimitMessage,
  bridgeMaxFrameBytesFromMiB,
  bridgePresenceLimitMessage,
  bridgeQueuedOperationLimitMessage,
  bridgeRequestLimitError,
  deriveBridgeFrameLimits,
  normalizeAdvertisedMaxFrameBytes,
} from '../../src/bridge/frame-limits.js';
import {
  encodeBridgeMessage,
  prepareObservationBridgeFrame,
} from '../../src/bridge/frame-output.js';
import { createOperationBudget } from '../../src/bridge/operation-budget.js';
import {
  MAX_BRIDGE_FRAME_BYTES,
  type AttachAckFromBridge,
  type HelloFromBridge,
} from '../../src/bridge/protocol.js';
import { createConsumerRegistry } from '../../src/bridge/server/consumer-registry.js';
import { sendBridgeMessage } from '../../src/bridge/server/socket-message.js';
import { createBridgeMount, type BridgeMount, type BridgeMountOptions } from '../../src/serve/bridge-mount.js';
import { createViteGenerationBridge } from '../../src/serve/vite-generation-bridge.js';
import { connectRemoteSandbox } from '../../src/remote/connect.js';
import { createRemoteSandboxCore } from '../../src/remote/core.js';
import { createNodeSocketRealm } from '../../src/register/client/node-realm.js';
import { parseInboundBridgeFrame } from '../../src/serve/worker/client/inbound-bridge-frame.js';
import { getHostedFirestore } from '../../src/serve/worker/client/websocket-connection.js';
import { connectBridge } from '../../src/bridge/client/bridge.js';
import { initializeSandbox } from 'pyric/sandbox';
import { useTempDirs } from '../use-temp-dirs.js';

const MiB = 1024 * 1024;
const makeTempDir = useTempDirs('bridge-frame-limits-');

describe('configurable bridge frame limits', () => {
  const servers: Server[] = [];
  const mounts: BridgeMount[] = [];

  afterEach(async () => {
    await Promise.all(mounts.splice(0).map((m) => m.close()));
    await Promise.all(
      servers.splice(0).map((s) => {
        s.closeAllConnections();
        return new Promise<void>((done) => s.close(() => done()));
      }),
    );
  });

  async function startMount(opts: BridgeMountOptions): Promise<{ mount: BridgeMount; baseUrl: string; wsUrl: string }> {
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
    mount.attachHost({
      servers: [server],
      projectDir,
      origin: () => ({ host: '127.0.0.1', port }),
    });
    return {
      mount,
      baseUrl: `http://127.0.0.1:${port}`,
      wsUrl: `ws://127.0.0.1:${port}/__pyric/sandbox`,
    };
  }

  it('derives backlog, observation, and method-body limits from one knob', () => {
    expect(deriveBridgeFrameLimits(4 * MiB)).toEqual({
      maxFrameBytes: 4 * MiB,
      maxQueuedOperationBytes: 8 * MiB,
      maxObservationFrameBytes: 4 * MiB,
      hostedMethodBodyLimit: 4 * MiB,
    });
    expect(deriveBridgeFrameLimits(128 * MiB)).toEqual({
      maxFrameBytes: 128 * MiB,
      maxQueuedOperationBytes: 256 * MiB,
      maxObservationFrameBytes: MAX_PENDING_OBSERVATION_BYTES,
      hostedMethodBodyLimit: 128 * MiB,
    });
    expect(bridgeMaxFrameBytesFromMiB(undefined)).toBe(MAX_BRIDGE_FRAME_BYTES);
    expect(bridgeMaxFrameBytesFromMiB(2)).toBe(2 * MiB);
    expect(() => assertValidBridgeMaxFrameMiB(0)).toThrow('between 1 and 512');
    expect(() => assertValidBridgeMaxFrameMiB(513)).toThrow('between 1 and 512');
    expect(() => assertValidBridgeMaxFrameMiB(Number.NaN)).toThrow('between 1 and 512');
    expect(normalizeAdvertisedMaxFrameBytes(0)).toBeUndefined();
    expect(normalizeAdvertisedMaxFrameBytes(513 * MiB)).toBeUndefined();
    expect(normalizeAdvertisedMaxFrameBytes(128 * MiB)).toBe(128 * MiB);
  });

  it('formats dynamic error messages with hints and keeps WS close reasons <= 123 UTF-8 bytes', () => {
    for (const mib of [1, 1.5, 64, 128, 511.9, 512]) {
      const bytes = Math.round(mib * MiB);
      const responseMsg = bridgeFrameLimitMessage(bytes);
      const requestErr = bridgeRequestLimitError(bytes);
      const backlogMsg = bridgeBacklogCloseMessage(bytes * 2);
      const queuedMsg = bridgeQueuedOperationLimitMessage(bytes * 2);
      const presenceMsg = bridgePresenceLimitMessage(bytes);

      expect(Buffer.byteLength(responseMsg, 'utf8')).toBeLessThanOrEqual(123);
      expect(Buffer.byteLength(backlogMsg, 'utf8')).toBeLessThanOrEqual(123);
      for (const msg of [responseMsg, requestErr.message, backlogMsg, queuedMsg, presenceMsg]) {
        expect(msg).toContain('bridge.maxFrameMiB');
      }
      expect(responseMsg).toContain('pyric.json');
      expect(responseMsg).toContain('Vite plugin');
    }
  });

  it('enforces custom limits in encodeBridgeMessage, prepareObservationBridgeFrame, operation budget, registry, and sendBridgeMessage', () => {
    const limit = 2 * MiB;
    const encoded = encodeBridgeMessage({ type: 'worker-res', id: 'r1', ok: true, value: 'x'.repeat(limit) }, limit);
    expect(encoded).toBeDefined();
    expect(JSON.parse(encoded!)).toMatchObject({
      ok: false,
      error: { code: 'resource-exhausted', message: bridgeFrameLimitMessage(limit) },
    });

    const obs = prepareObservationBridgeFrame(
      {
        type: 'worker-message-result',
        clientSessionId: 'c1',
        message: {
          t: 'event',
          subId: 's1',
          events: [{ kind: 'snapshot_delivery', id: 'e1', at: 1, service: 'rtdb', path: '/items', sample: 's'.repeat(limit + 100) } as never],
        },
      },
      limit,
    );
    expect(obs?.kind).toBe('batch');
    if (obs?.kind === 'batch') expect(obs.payload).not.toContain('ssssss');

    const budget = createOperationBudget(1024);
    const over = budget.reserve({ data: 'x'.repeat(2048) });
    expect(over.accepted).toBe(false);
    if (!over.accepted) {
      expect(over.error.message).toContain('queued operation byte limit');
      expect(over.error.message).toContain('bridge.maxFrameMiB');
    }
    budget.setLimit(4096);
    const under = budget.reserve({ data: 'x'.repeat(2048) });
    expect(under.accepted).toBe(true);
    if (under.accepted) under.release();

    const registry = createConsumerRegistry(256);
    expect(() =>
      registry.register({
        clientSessionId: 'c1',
        platform: 'node',
        deviceLabel: 'd'.repeat(300),
        connectedAt: 1,
        lastSeen: 1,
        activeLens: { mode: 'app-session' },
        send: () => {},
      }),
    ).toThrow('bridge.maxFrameMiB');

    const refusals: unknown[] = [];
    const fakeWs = {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      send: () => {},
      close: () => {},
    } as unknown as NodeWebSocket;
    sendBridgeMessage(fakeWs, { type: 'worker-op', id: 'op1', op: { method: 'rtdb.get', instance: undefined, path: 'x'.repeat(2048) } }, (r) => refusals.push(r), 1024);
    expect(refusals).toHaveLength(1);
    expect((refusals[0] as { error?: { message: string } }).error?.message).toContain('bridge.maxFrameMiB');
  });

  it('applies Vite plugin > pyric.json > default precedence without force-enabling the bridge', () => {
    const fakeServer = { config: { server: { host: 'localhost', allowedHosts: [] } } } as never;
    const seen: Array<number | undefined> = [];
    const capture = (opts: BridgeMountOptions): BridgeMount => {
      seen.push(opts.maxFrameMiB);
      return createBridgeMount({ disableAuditLog: true, ...opts });
    };

    const disabled = createViteGenerationBridge({
      server: fakeServer,
      projectDir: '/tmp',
      hosted: false,
      options: null,
      defaultMaxFrameMiB: 128,
      functionsProject: null,
      functionsProjectId: null,
      createBridge: capture,
    });
    expect(disabled).toBeNull();
    expect(seen).toEqual([]);

    const fromConfig = createViteGenerationBridge({
      server: fakeServer,
      projectDir: '/tmp',
      hosted: true,
      options: null,
      defaultMaxFrameMiB: 128,
      functionsProject: null,
      functionsProjectId: null,
      createBridge: capture,
    });
    expect(fromConfig?.maxFrameBytes).toBe(128 * MiB);

    const fromPlugin = createViteGenerationBridge({
      server: fakeServer,
      projectDir: '/tmp',
      hosted: true,
      options: { maxFrameMiB: 256 },
      defaultMaxFrameMiB: 128,
      functionsProject: null,
      functionsProjectId: null,
      createBridge: capture,
    });
    expect(fromPlugin?.maxFrameBytes).toBe(256 * MiB);

    const fromDefault = createViteGenerationBridge({
      server: fakeServer,
      projectDir: '/tmp',
      hosted: true,
      options: null,
      functionsProject: null,
      functionsProjectId: null,
      createBridge: capture,
    });
    expect(fromDefault?.maxFrameBytes).toBe(64 * MiB);

    for (const m of [fromConfig, fromPlugin, fromDefault]) {
      if (m) mounts.push(m);
    }
  });

  it('advertises maxFrameBytes in health, hello-ack, and attach-ack, and enforces hosted method body limit', async () => {
    const { mount, baseUrl, wsUrl } = await startMount({ maxFrameMiB: 2 });
    const health = (await fetch(`${baseUrl}/__pyric/health`).then((r) => r.json())) as { maxFrameBytes?: number };
    expect(health.maxFrameBytes).toBe(2 * MiB);

    const peerWs = new NodeWebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      peerWs.once('open', () => resolve());
      peerWs.once('error', reject);
    });
    const helloAck = new Promise<HelloFromBridge>((resolve) => {
      peerWs.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string };
        if (msg.type === 'hello-ack') resolve(msg as HelloFromBridge);
      });
    });
    peerWs.send(JSON.stringify({ type: 'hello', protocol: 1, tools: [], sandboxId: 'sb-1', capabilities: ['worker-relay'] }));
    expect((await helloAck).maxFrameBytes).toBe(2 * MiB);

    const consumerWs = new NodeWebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      consumerWs.once('open', () => resolve());
      consumerWs.once('error', reject);
    });
    const attachAck = new Promise<AttachAckFromBridge>((resolve) => {
      consumerWs.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string };
        if (msg.type === 'attach-ack') resolve(msg as AttachAckFromBridge);
      });
    });
    consumerWs.send(JSON.stringify({ type: 'attach', protocol: 1 }));
    expect((await attachAck).maxFrameBytes).toBe(2 * MiB);

    const oversized = JSON.stringify({
      instanceId: mount.instanceId,
      projectDir: '/tmp',
      key: 'firestore.getDoc',
      args: { pad: 'x'.repeat(2 * MiB + 1024) },
    });
    const res = await fetch(`${baseUrl}/__pyric/hosted/method`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: oversized,
    });
    expect(res.status).toBe(413);

    peerWs.close();
    consumerWs.close();
  });

  it('adopts advertised maxFrameBytes in Node remote client, node realm, and browser frame helpers', async () => {
    const { baseUrl, wsUrl } = await startMount({ maxFrameMiB: 1 });

    // Register a peer using connectBridge so it also exercises hello-ack adoption.
    const sandbox = initializeSandbox();
    const prevWs = globalThis.WebSocket;
    (globalThis as unknown as { WebSocket: typeof NodeWebSocket }).WebSocket = NodeWebSocket;
    let peer: ReturnType<typeof connectBridge> | undefined;
    try {
      peer = connectBridge(sandbox as never, {
        url: wsUrl,
        workerRelay: {
          op: async () => ({ ok: true }),
          subscribe: () => () => {},
        },
        noReconnect: true,
      });
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const poll = async () => {
          const h = (await fetch(`${baseUrl}/__pyric/health`).then((r) => r.json())) as { sandboxConnected: boolean };
          if (h.sandboxConnected) return resolve();
          if (Date.now() > deadline) return reject(new Error('peer did not connect'));
          setTimeout(poll, 25);
        };
        void poll();
      });

      const remote = await connectRemoteSandbox({ url: baseUrl });
      try {
        await expect(
          remote.channel.op({ method: 'rtdb.get', instance: undefined, path: 'x'.repeat(MiB + 1024) }),
        ).rejects.toThrow('Bridge request exceeds 1 MiB frame limit');
      } finally {
        remote.close();
      }
    } finally {
      peer?.disconnect();
      (globalThis as unknown as { WebSocket: typeof prevWs }).WebSocket = prevWs;
    }

    // Remote core updates its operation budget from attach-ack.
    const sent: unknown[] = [];
    const core = createRemoteSandboxCore({ send: (m) => sent.push(m) }, { serveUrl: baseUrl });
    core.start();
    core.handleMessage({
      type: 'attach-ack',
      protocol: 1,
      bridgeVersion: '0.0.0',
      peerConnected: true,
      clientSessionId: 'c1',
      maxFrameBytes: 512,
    });
    await core.ready;
    await expect(
      core.channel.op({ method: 'rtdb.get', instance: undefined, path: 'x'.repeat(1200) }),
    ).rejects.toThrow('queued operation byte limit');
    core.dispose('done');

    // NodeSocketRealm exposes maxFrameBytes and passes it to real `ws` maxPayload under Node.
    const realm = createNodeSocketRealm({ maxFrameBytes: () => 2 * MiB });
    expect(realm.maxFrameBytes?.(wsUrl)).toBe(2 * MiB);
    const nodeRealmUrl = new URL('../../dist/register/client/node-realm.js', import.meta.url).href;
    const proc = Bun.spawn(
      [
        'node',
        '--input-type=module',
        '-e',
        `import { createNodeSocketRealm } from ${JSON.stringify(nodeRealmUrl)};` +
          `const r = createNodeSocketRealm({ maxFrameBytes: () => ${2 * MiB} });` +
          `const ws = r.createSocket(${JSON.stringify(wsUrl)});` +
          `ws.addEventListener('open', () => { console.log(ws._receiver?._maxPayload ?? 'missing'); ws.close(); process.exit(0); });` +
          `ws.addEventListener('error', (e) => { console.error(e.message ?? e); process.exit(1); });`,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect({ exitCode, stderr, stdout: stdout.trim() }).toEqual({
      exitCode: 0,
      stderr: '',
      stdout: String(2 * MiB),
    });

    // Browser inbound frame parser enforces the active limit.
    const parsed = parseInboundBridgeFrame('x'.repeat(2048), 1024);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error).toContain('bridge.maxFrameMiB');
      expect(Buffer.byteLength(parsed.closeReason ?? '', 'utf8')).toBeLessThanOrEqual(123);
    }

    // getHostedFirestore adopts maxFrameBytes from attach-ack and updates port.maxFrameBytes.
    let createdSocket: {
      listeners: Map<string, Array<(e: unknown) => void>>;
      sent: string[];
      readyState: number;
      addEventListener(type: string, fn: (e: unknown) => void): void;
      send(data: string): void;
      close(): void;
    } | undefined;
    const hosted = getHostedFirestore({
      url: wsUrl,
      projectKey: 'proj',
      realm: {
        platform: 'node',
        createSocket() {
          const listeners = new Map<string, Array<(e: unknown) => void>>();
          createdSocket = {
            listeners,
            sent: [],
            readyState: 1,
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
          };
          return createdSocket as unknown as WebSocket;
        },
        releaseTimer() {},
        traffic() {},
      },
    });
    for (const fn of createdSocket!.listeners.get('open') ?? []) fn({});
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
    for (const fn of createdSocket!.listeners.get('message') ?? []) fn({ data: JSON.stringify(ack) });
    expect(hosted.port.maxFrameBytes).toBe(128 * MiB);
    hosted.port.close();
  });
});
