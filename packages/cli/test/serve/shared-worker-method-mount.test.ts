import 'fake-indexeddb/auto';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'bun:test';
import WebSocket from 'ws';
import { createMemoryBackend, initializeSandbox } from 'pyric/sandbox';
import { getAdminFirestore } from 'pyric/sandbox/admin-firestore';
import { getFirestore } from 'pyric/firestore';
import { WORKER_RELAY_CAPABILITY, type BridgeMessage } from '../../src/bridge/protocol.js';
import { probeNodeHost } from '../../src/bridge/server/project-identity.js';
import { TargetRouter } from '../../src/bridge/server/target-router.js';
import { CALLER_IDENTITY_ARG } from '../../src/bridge/surface/identity.js';
import { createSurfaceContext } from '../../src/bridge/surface/context.js';
import { methodByKey } from '../../src/bridge/surface/methods/registry.js';
import { callHostedMethod } from '../../src/cli/hosted-method.js';
import { createBridgeMount } from '../../src/serve/bridge-mount.js';
import { createLiveHostState } from '../../src/serve/live-host-state.js';
import { handleMessage, type HostCtx, type PortLike } from '../../src/serve/worker/host.js';
import type { OutboundMessage } from '../../src/serve/worker/protocol.js';

const OPEN_RULES = `
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} { allow read, write: if true; }
  }
}
`;

const DENY_WRITE_RULES = `
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} { allow read: if true; allow write: if false; }
  }
}
`;

async function makeWorkerCtx(): Promise<HostCtx> {
  const sandbox = initializeSandbox();
  getAdminFirestore(sandbox.withAuth(null)).setRules(OPEN_RULES);
  await sandbox.enablePersistence({
    key: `sw-mount-test-${Math.random()}`,
    injectedBackend: createMemoryBackend(),
  });
  return {
    db: getFirestore(sandbox),
    sandbox,
    instanceId: 'sw-mount-test',
    subs: new Map(),
    activeRules: { firestore: { source: OPEN_RULES, updatedAt: 1, status: 'active', messages: [] } },
  };
}

interface TestServerHarness {
  baseUrl: string;
  projectDir: string;
  sessionToken: string;
  instanceId: string;
  close(): Promise<void>;
  connectWorkerPeer(ctx: HostCtx): Promise<WebSocket>;
}

async function startSharedWorkerMount(
  opts: { live?: boolean } = {},
): Promise<TestServerHarness> {
  const projectDir = realpathSync(mkdtempSync(join(tmpdir(), 'pyric-sw-mount-')));
  const sessionToken = 'test-session-token';
  let port = 0;
  const mount = createBridgeMount({
    project: 'sw-mount-test',
    projectKey: projectDir,
    sessionToken,
    disableAuditLog: true,
    ...(opts.live === true ? { liveHost: createLiveHostState({ configProjectId: 'demo-live', warn: () => {} }) } : {}),
  });
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    if (await mount.handler(req, res, url)) return;
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
  port = addr.port;
  const attachment = mount.attachHost({
    servers: [server],
    projectDir,
    origin: () => ({ host: '127.0.0.1', port }),
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const healthRes = await fetch(`${baseUrl}/__pyric/health`, {
    headers: { 'x-pyric-session-token': sessionToken },
  });
  const health = (await healthRes.json()) as { instanceId: string };
  const sockets: WebSocket[] = [];

  async function connectWorkerPeer(ctx: HostCtx): Promise<WebSocket> {
    const pendingReplies = new Map<string, (out: OutboundMessage) => void>();
    const portLike: PortLike = {
      postMessage(raw) {
        const msg = raw as OutboundMessage;
        if (msg.t !== 'res') return;
        const cb = pendingReplies.get(msg.id);
        pendingReplies.delete(msg.id);
        cb?.(msg);
      },
    };
    const ws = new WebSocket(`${mount.wsUrl({ host: '127.0.0.1', port })}?token=${encodeURIComponent(sessionToken)}`, {
      headers: { origin: baseUrl },
    });
    sockets.push(ws);
    await new Promise<void>((resolve, reject) => {
      let registered = false;
      ws.on('open', () => {
        ws.send(JSON.stringify({
          type: 'hello',
          protocol: 1,
          tools: ['firestore_simulator_create'],
          sandboxId: 'worker-peer',
          capabilities: [WORKER_RELAY_CAPABILITY],
        }));
      });
      ws.on('message', (buf) => {
        const msg = JSON.parse(buf.toString()) as BridgeMessage;
        if (msg.type === 'hello-ack' && !registered) {
          registered = true;
          resolve();
          return;
        }
        if (msg.type === 'method-call') {
          const id = `wm-${msg.id}`;
          pendingReplies.set(id, (reply) => {
            if (reply.t !== 'res') return;
            ws.send(JSON.stringify(
              reply.ok
                ? { type: 'method-result', id: msg.id, ok: true, result: reply.value }
                : { type: 'method-result', id: msg.id, ok: false, error: reply.error },
            ));
          });
          void handleMessage(ctx, portLike, {
            t: 'method',
            id,
            key: msg.key,
            args: msg.args,
            allowProduction: msg.allowProduction,
            ...(msg.identity === undefined ? {} : { identity: msg.identity }),
          });
          return;
        }
        if (msg.type === 'worker-op') {
          pendingReplies.set(msg.id, (reply) => {
            if (reply.t !== 'res') return;
            ws.send(JSON.stringify(
              reply.ok
                ? { type: 'worker-res', id: msg.id, clientSessionId: msg.clientSessionId, ok: true, value: reply.value }
                : { type: 'worker-res', id: msg.id, clientSessionId: msg.clientSessionId, ok: false, error: reply.error },
            ));
          });
          void handleMessage(ctx, portLike, {
            ...msg.op,
            t: 'op',
            id: msg.id,
            issuer: undefined,
            relaySource: 'remote',
          });
        }
      });
      ws.on('error', reject);
    });
    return ws;
  }

  return {
    baseUrl,
    projectDir,
    sessionToken,
    instanceId: health.instanceId,
    connectWorkerPeer,
    async close() {
      for (const ws of sockets) ws.close();
      await attachment.close();
      await mount.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(projectDir, { recursive: true, force: true });
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe('bridge-mount SharedWorker /__pyric/hosted/method routing', () => {
  it('answers GET with 405 Allow: POST and probes supportsMethods: true', async () => {
    const h = await startSharedWorkerMount();
    cleanups.push(() => h.close());

    const probed = await probeNodeHost(
      {
        base: h.baseUrl,
        instanceId: h.instanceId,
        token: h.sessionToken,
        mcpUrl: `${h.baseUrl}/__pyric/mcp`,
        url: h.baseUrl,
        source: 'test',
      },
      h.projectDir,
    );
    expect(probed).toEqual({
      mode: 'sandbox',
      supportsMethods: true,
    });
  });

  it('routes runsIn: sandbox and bridge rules.set methods to the SharedWorker peer', async () => {
    const h = await startSharedWorkerMount();
    cleanups.push(() => h.close());
    const ctx = await makeWorkerCtx();
    await h.connectWorkerPeer(ctx);

    const target = { base: h.baseUrl, instanceId: h.instanceId, token: h.sessionToken };
    const setRes = await callHostedMethod(
      target,
      'firestore.setDoc',
      { path: 'tasks/t1', data: { title: 'via-mount' } },
      h.projectDir,
      false,
    );
    expect(setRes?.ok).toBe(true);

    const getRes = await callHostedMethod(
      target,
      'firestore.getDoc',
      { path: 'tasks/t1' },
      h.projectDir,
      false,
    );
    expect(getRes?.ok).toBe(true);
    expect(JSON.stringify(getRes?.data)).toContain('via-mount');

    // Attach a live Firestore subscription before rules.set so we verify listener re-evaluation.
    const subSnaps: OutboundMessage[] = [];
    const subPort: PortLike = {
      postMessage(raw) {
        subSnaps.push(raw as OutboundMessage);
      },
    };
    await handleMessage(ctx, subPort, {
      t: 'sub',
      subId: 'sub-rules-1',
      target: { __ref: 'doc', path: 'tasks/t1' },
    });
    const beforeSubCount = subSnaps.length;
    expect(beforeSubCount).toBeGreaterThan(0);

    // rules.set executes in bridge process, updates SharedWorker ruleset via worker-op, and re-evaluates listeners.
    const rulesRes = await callHostedMethod(
      target,
      'rules.set',
      { service: 'firestore', rules: DENY_WRITE_RULES },
      h.projectDir,
      false,
    );
    expect(rulesRes?.ok).toBe(true);
    expect(subSnaps.length).toBeGreaterThan(beforeSubCount);

    const deniedWrite = await callHostedMethod(
      target,
      'firestore.setDoc',
      { path: 'tasks/t2', data: { title: 'blocked' }, [CALLER_IDENTITY_ARG]: { mode: 'anonymous' } },
      h.projectDir,
      false,
    );
    expect(deniedWrite?.ok).toBe(false);
    expect(deniedWrite?.summary.toLowerCase()).toMatch(/permission|denied/);

    // rules.set for Realtime Database deploys rules to the SharedWorker via setDatabaseRules worker-op.
    const rtdbRulesRes = await callHostedMethod(
      target,
      'rules.set',
      { service: 'database', rules: JSON.stringify({ rules: { '.read': true, '.write': false } }) },
      h.projectDir,
      false,
    );
    expect(rtdbRulesRes?.ok).toBe(true);
    const deniedRtdbWrite = await callHostedMethod(
      target,
      'database.set',
      { path: '/blocked', value: 1, [CALLER_IDENTITY_ARG]: { mode: 'anonymous' } },
      h.projectDir,
      false,
    );
    expect(deniedRtdbWrite?.ok).toBe(false);
    expect(deniedRtdbWrite?.summary.toLowerCase()).toMatch(/permission|denied/);

    const wrongProject = await callHostedMethod(
      target,
      'firestore.getDoc',
      { path: 'tasks/t1' },
      tmpdir(),
      false,
    );
    expect(wrongProject?.ok).toBe(false);
    expect(wrongProject?.summary).toContain('another project');

    // TargetRouter routes seamlessly against SharedWorker mount (host target, no 404 fallback).
    const router = new TargetRouter({
      projectDir: h.projectDir,
      discover: async () => ({
        base: h.baseUrl,
        instanceId: h.instanceId,
        token: h.sessionToken,
        mcpUrl: `${h.baseUrl}/__pyric/mcp`,
        url: h.baseUrl,
        source: 'pointer test',
      }),
    });
    const dummyCtx = createSurfaceContext(initializeSandbox(), h.projectDir);
    const routed = await router.dispatch(methodByKey('firestore.getDoc'), { path: 'tasks/t1' }, dummyCtx, false);
    expect(routed.ok).toBe(true);
    expect(router.getCurrentTarget()).toBe('host');
    expect(JSON.stringify(routed.data)).toContain('via-mount');
  });

  it('refuses live-mode pyric writes on SharedWorker mount', async () => {
    const h = await startSharedWorkerMount({ live: true });
    cleanups.push(() => h.close());

    const refusedWrite = await callHostedMethod(
      { base: h.baseUrl, instanceId: h.instanceId, token: h.sessionToken },
      'firestore.setDoc',
      { path: 'tasks/t1', data: { title: 'nope' } },
      h.projectDir,
      false,
    );
    expect(refusedWrite?.ok).toBe(false);
    expect((refusedWrite?.data as { code?: string })?.code).toBe('PYRIC_LIVE_REFUSED');
  });
});
