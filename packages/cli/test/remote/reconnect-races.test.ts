import { afterEach, describe, expect, it } from 'bun:test';
import { createServer, type Server } from 'node:http';
import { WebSocketServer } from 'ws';
import type { BridgeMessage, WorkerOpPayload } from '../../src/bridge/protocol.js';
import {
  connectRemoteSandbox,
  createLazyRemoteSandbox,
  createRemoteSandboxHandle,
  remoteSandbox,
  type ReleasedOp,
  type RemoteSandbox,
} from '../../src/remote/index.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

function fakeHandle(
  serveUrl: string,
  onOp: (op: WorkerOpPayload) => Promise<unknown>,
): { handle: RemoteSandbox; closed: () => boolean } {
  let isClosed = false;
  const handle = createRemoteSandboxHandle({
    serveUrl,
    channel: {
      op(payload) {
        if (isClosed) {
          return Promise.reject(Object.assign(new Error('handle is already disposed'), { code: 'unavailable' }));
        }
        return onOp(payload);
      },
      subscribe() {
        return () => {};
      },
    },
    close() {
      isClosed = true;
    },
  });
  return { handle, closed: () => isClosed };
}

describe('remote sandbox attach/close reconnect races (#1268)', () => {
  it('does not install a dead handle or drop re-held in-flight calls when onConnectionLost fires before attached() runs', async () => {
    let connects = 0;
    let firstLoss: ((reason: string, resend?: ReleasedOp[]) => void) | undefined;
    let inFlightOp: ReleasedOp | undefined;
    const deliveredOnThird: WorkerOpPayload[] = [];
    let secondClosed = () => false;

    const lazy = createLazyRemoteSandbox(
      async (onConnectionLost) => {
        connects += 1;
        if (connects === 1) {
          firstLoss = onConnectionLost;
          return fakeHandle('http://127.0.0.1:4100', (payload) => {
            if (payload.method === 'rtdb.get') return Promise.resolve({ key: 'k', exists: true, value: 'ok', size: 1 });
            return new Promise((resolve, reject) => {
              inFlightOp = { payload, resolve, reject };
            });
          }).handle;
        }
        if (connects === 2) {
          // Simulate a reconnect whose socket closes right after connect() resolves
          // and before createLazyRemoteSandbox's .then(attached) microtask runs.
          const dead = fakeHandle('http://127.0.0.1:4100', () =>
            Promise.reject(Object.assign(new Error('connection already lost'), { code: 'unavailable' })),
          );
          secondClosed = dead.closed;
          onConnectionLost('socket closed immediately after attach-ack', []);
          return dead.handle;
        }
        return fakeHandle('http://127.0.0.1:4100', (payload) => {
          deliveredOnThird.push(payload);
          return Promise.resolve({ ok: true });
        }).handle;
      },
      { url: 'http://127.0.0.1:4100', warn: () => {} },
    );
    cleanups.push(() => lazy.close());

    // Establish initial connection.
    expect(await lazy.rtdb.get('ready')).toBe('ok');

    // Issue an RTDB write and drop connection 1 while it is in flight.
    const writePromise = lazy.rtdb.set('ticks/1', { n: 1 });
    await Bun.sleep(10);
    expect(inFlightOp).toBeDefined();
    firstLoss!('host restarting', [inFlightOp!]);

    // Connection 2 dies before attached(); connection 3 must receive the re-held write.
    await expect(writePromise).resolves.toBeUndefined();
    expect(connects).toBe(3);
    expect(secondClosed()).toBe(true);
    expect(deliveredOnThird.some((op) => op.method === 'rtdb.set' && op.path === 'ticks/1')).toBe(true);

    // Subsequent ops also flow on connection 3 rather than hitting a wedged dead handle.
    await expect(lazy.rtdb.set('ticks/2', { n: 2 })).resolves.toBeUndefined();
    expect(deliveredOnThird.some((op) => op.method === 'rtdb.set' && op.path === 'ticks/2')).toBe(true);
  });

  it('recovers and resends an in-flight RTDB write when a real WebSocket closes immediately after attach-ack', async () => {
    const server: Server = createServer((req, res) => {
      if (req.url === '/__pyric/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, bridge: true, sandboxConnected: true, instanceId: 'race-host' }));
        return;
      }
      res.writeHead(404).end();
    });
    const wss = new WebSocketServer({ server, path: '/__pyric/sandbox' });
    let attaches = 0;
    const settledWrites: string[] = [];

    wss.on('connection', (socket) => {
      socket.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as BridgeMessage;
        if (msg.type === 'attach') {
          attaches += 1;
          const attempt = attaches;
          socket.send(JSON.stringify({
            type: 'attach-ack',
            protocol: 1,
            bridgeVersion: 'test',
            peerConnected: true,
            clientSessionId: `gen-${attempt}`,
          }));
          if (attempt === 2) {
            // Immediately drop the socket right after attach-ack (restart race window).
            socket.close(1012, 'restarting');
          }
          return;
        }
        if (msg.type === 'ping') {
          socket.send(JSON.stringify({ type: 'pong', id: msg.id }));
          return;
        }
        if (msg.type === 'worker-op') {
          if (msg.op.method === 'rtdb.get') {
            socket.send(JSON.stringify({
              type: 'worker-res',
              id: msg.id,
              ok: true,
              value: { key: 'ready', exists: true, value: 'v1', size: 1 },
            }));
            return;
          }
          if (msg.op.method === 'rtdb.set' && attaches === 1) {
            // Drop connection 1 while this write is in flight.
            socket.close(1012, 'restart during write');
            return;
          }
          if (msg.op.method === 'rtdb.set') {
            settledWrites.push(String(msg.op.path));
            socket.send(JSON.stringify({ type: 'worker-res', id: msg.id, ok: true, value: null }));
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected tcp address');
    const url = `http://127.0.0.1:${address.port}`;
    cleanups.push(async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const lazy = remoteSandbox({ url, warn: () => {} });
    cleanups.push(() => lazy.close());

    expect(await lazy.rtdb.get('ready')).toBe('v1');
    // This write drops on attempt 1, survives attempt 2 closing right after attach-ack,
    // and completes cleanly on attempt 3.
    await expect(lazy.rtdb.set('ticks/in-flight', { n: 1 })).resolves.toBeUndefined();
    await expect(lazy.rtdb.set('ticks/after', { n: 2 })).resolves.toBeUndefined();

    expect(attaches).toBeGreaterThanOrEqual(3);
    expect(settledWrites).toEqual(['ticks/in-flight', 'ticks/after']);
  });

  it('fails fast when the first connect drops before attached() runs and lets the next op retry cleanly', async () => {
    let connects = 0;
    const warnings: string[] = [];
    const lazy = createLazyRemoteSandbox(
      async (onConnectionLost) => {
        connects += 1;
        if (connects === 1) {
          const dead = fakeHandle('http://127.0.0.1:4101', () => Promise.resolve('should-not-run'));
          onConnectionLost('dropped before first attach settled', []);
          return dead.handle;
        }
        return fakeHandle('http://127.0.0.1:4101', () =>
          Promise.resolve({ key: 'k', exists: true, value: 'recovered', size: 1 }),
        ).handle;
      },
      { url: 'http://127.0.0.1:4101', warn: (msg) => warnings.push(msg) },
    );
    cleanups.push(() => lazy.close());

    await expect(lazy.rtdb.get('k')).rejects.toMatchObject({ code: 'unavailable' });
    // Before first attach, no background reconnect loop or drop warning should fire.
    await Bun.sleep(350);
    expect(connects).toBe(1);
    expect(warnings).toEqual([]);

    expect(await lazy.rtdb.get('k')).toBe('recovered');
    expect(connects).toBe(2);
  });

  it('rejects quickly when the WebSocket closes immediately during attach-ack', async () => {
    const server: Server = createServer((req, res) => {
      if (req.url === '/__pyric/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, bridge: true, sandboxConnected: true, instanceId: 'quick-close' }));
        return;
      }
      res.writeHead(404).end();
    });
    const wss = new WebSocketServer({ server, path: '/__pyric/sandbox' });
    wss.on('connection', (socket) => {
      socket.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as BridgeMessage;
        if (msg.type === 'attach') {
          socket.send(JSON.stringify({
            type: 'attach-ack',
            protocol: 1,
            bridgeVersion: 'test',
            peerConnected: true,
            clientSessionId: 'gen-1',
          }));
          socket.close(1012, 'closing immediately');
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected tcp address');
    const url = `http://127.0.0.1:${address.port}`;
    cleanups.push(async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const started = performance.now();
    // Either connectRemoteSandbox rejects (if close arrived before attach resolved)
    // or the returned handle's close callback fires cleanly; it must never return a
    // silently wedged handle whose close already fired without notifying onConnectionLost.
    let notifiedLost = false;
    let handle: RemoteSandbox | undefined;
    try {
      handle = await connectRemoteSandbox({
        url,
        onConnectionLost: () => {
          notifiedLost = true;
        },
      });
      await Bun.sleep(50);
    } catch {
      notifiedLost = true;
    } finally {
      handle?.close();
    }
    expect(notifiedLost).toBe(true);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('recovers when onConnectionLost fires asynchronously after inner is assigned but before attached() runs', async () => {
    let connects = 0;
    let firstLoss: ((reason: string, resend?: ReleasedOp[]) => void) | undefined;
    let inFlightOp: ReleasedOp | undefined;
    const deliveredOnThird: WorkerOpPayload[] = [];

    const lazy = createLazyRemoteSandbox(
      async (onConnectionLost) => {
        connects += 1;
        if (connects === 1) {
          firstLoss = onConnectionLost;
          return fakeHandle('http://127.0.0.1:4102', (payload) => {
            if (payload.method === 'rtdb.get') return Promise.resolve({ key: 'k', exists: true, value: 'ok', size: 1 });
            return new Promise((resolve, reject) => {
              inFlightOp = { payload, resolve, reject };
            });
          }).handle;
        }
        if (connects === 2) {
          // Yield past `inner = attempt` assignment, then lose the socket before returning.
          await Promise.resolve();
          const dead = fakeHandle('http://127.0.0.1:4102', () =>
            Promise.reject(Object.assign(new Error('dead handle'), { code: 'unavailable' })),
          );
          onConnectionLost('async drop before attached', []);
          return dead.handle;
        }
        return fakeHandle('http://127.0.0.1:4102', (payload) => {
          deliveredOnThird.push(payload);
          return Promise.resolve({ ok: true });
        }).handle;
      },
      { url: 'http://127.0.0.1:4102', warn: () => {} },
    );
    cleanups.push(() => lazy.close());

    expect(await lazy.rtdb.get('ready')).toBe('ok');
    const writePromise = lazy.rtdb.set('ticks/async-race', { n: 7 });
    await Bun.sleep(10);
    firstLoss!('host restarting', [inFlightOp!]);

    await expect(writePromise).resolves.toBeUndefined();
    expect(connects).toBe(3);
    expect(deliveredOnThird.some((op) => op.method === 'rtdb.set' && op.path === 'ticks/async-race')).toBe(true);
  });

  it('fails fast instead of waiting 5s when the host drops the WebSocket upgrade before open', async () => {
    const server: Server = createServer((req, res) => {
      if (req.url === '/__pyric/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, bridge: true, sandboxConnected: true, instanceId: 'drop-upgrade' }));
        return;
      }
      res.writeHead(404).end();
    });
    server.on('upgrade', (_req, socket) => {
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected tcp address');
    const url = `http://127.0.0.1:${address.port}`;
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const started = performance.now();
    await expect(connectRemoteSandbox({ url })).rejects.toMatchObject({ code: 'unavailable' });
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});
