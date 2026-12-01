/**
 * Worker client & host RTDB instance catalog exposure on `getSnapshot` and
 * per-instance admin RTDB operations used by Pyric Studio's sandbox viewer.
 */
import { describe, expect, it } from 'bun:test';
import { getAdminDatabase, ref as sandboxRef, set as sandboxSet } from 'pyric/database';
import { getFirestore } from 'pyric/firestore';
import { initializeSandbox } from 'pyric/sandbox';

import {
  adminDeleteRtdbValue,
  adminReadRtdbState,
  adminSetRtdbValue,
  adminSubscribeRtdbValue,
  adminUpdateRtdbValue,
  getSnapshot,
  type ClientDb,
} from '../../../src/serve/worker/index.js';
import { createPendingDatabaseTargets } from '../../../src/serve/database-instance-rules-host.js';
import { wirePort } from '../../../src/serve/worker/client/core.js';
import { recordPeerWorkerProtocol } from '../../../src/serve/worker/client/protocol-version.js';
import { handleMessage, type HostCtx, type PortLike } from '../../../src/serve/worker/host.js';
import type { InboundMessage, OutboundMessage } from '../../../src/serve/worker/protocol.js';

function createInMemoryWorkerPair(ctx: HostCtx): { db: ClientDb; hostPort: PortLike } {
  const clientListeners = new Set<(event: { data: OutboundMessage }) => void>();
  const clientPort = {
    onmessage: null as ((event: { data: OutboundMessage }) => void) | null,
    start() {},
    close() {},
    postMessage(msg: InboundMessage) {
      queueMicrotask(() => {
        void handleMessage(ctx, hostPort, msg);
      });
    },
    addEventListener(_type: 'message', fn: (event: { data: OutboundMessage }) => void) {
      clientListeners.add(fn);
    },
    removeEventListener(_type: 'message', fn: (event: { data: OutboundMessage }) => void) {
      clientListeners.delete(fn);
    },
  } as unknown as MessagePort;
  const hostPort: PortLike = {
    postMessage(msg: OutboundMessage) {
      queueMicrotask(() => {
        (clientPort as unknown as { onmessage?: ((e: { data: OutboundMessage }) => void) | null }).onmessage?.({
          data: msg,
        });
        for (const listener of clientListeners) {
          listener({ data: msg });
        }
      });
    },
  };
  wirePort(clientPort);
  clientPort.start();
  recordPeerWorkerProtocol(clientPort, 2);
  return { db: { __kind: 'client-db', type: 'firestore', port: clientPort }, hostPort };
}

function makeCtx(): HostCtx {
  const sandbox = initializeSandbox();
  return {
    db: getFirestore(sandbox),
    sandbox,
    instanceId: 'rtdb-snapshot-instances-test',
    subs: new Map(),
  };
}

async function waitForCondition(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for subscription delivery');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('worker getSnapshot rtdbInstances catalog and admin RTDB per-instance ops', () => {
  it('omits rtdbInstances on an unnamed single-instance sandbox', async () => {
    const ctx = makeCtx();
    const { db } = createInMemoryWorkerPair(ctx);

    const snapshot = await getSnapshot(db);
    expect(snapshot.rtdbInstances).toBeUndefined();
  });

  it('exposes lazily resolved pending targets, held named shards, and filters default aliases', async () => {
    const ctx = makeCtx();
    const openRules = { rules: { '.read': true, '.write': true } };
    ctx.pendingDatabaseTargets = createPendingDatabaseTargets([
      { target: 'main', rules: openRules, instancesByProject: { 'demo-app': ['demo-app-default-rtdb'] } },
      { target: 'legacy', rules: openRules, instancesByProject: { 'demo-app': ['demo-app'] } },
      { target: 'shard-00', rules: openRules, instancesByProject: { 'demo-app': ['demo-app-shard-00'] } },
      { target: 'shard-01', rules: openRules, instancesByProject: { 'demo-app': ['demo-app-shard-01'] } },
    ]);
    // Seed a persisted/held shard directly in the sandbox without opening it through the worker host.
    await sandboxSet(sandboxRef(getAdminDatabase(ctx.sandbox, 'demo-app-restored'), 'boot'), true);

    const { db, hostPort } = createInMemoryWorkerPair(ctx);
    const beforeInit = await getSnapshot(db);
    expect(beforeInit.rtdbInstances).toEqual({
      named: ['demo-app-restored'],
    });

    await handleMessage(ctx, hostPort, {
      t: 'appConfig',
      options: {
        projectId: 'demo-app',
        databaseURL: 'https://demo-app-default-rtdb.firebaseio.com',
      },
    });

    const afterInit = await getSnapshot(db);
    expect(afterInit.rtdbInstances).toEqual({
      defaultInstance: 'demo-app-default-rtdb',
      projectId: 'demo-app',
      named: ['demo-app-shard-00', 'demo-app-shard-01', 'demo-app-restored'],
    });
  });

  it('routes admin read, write, update, delete, and live subscriptions per named instance', async () => {
    const ctx = makeCtx();
    ctx.defaultRtdbInstance = 'demo-app-default-rtdb';
    ctx.rtdbProjectId = 'demo-app';
    const { db } = createInMemoryWorkerPair(ctx);

    const defaultEvents: unknown[] = [];
    const shardEvents: unknown[] = [];
    const unsubDefault = adminSubscribeRtdbValue(db, '/items', (val) => defaultEvents.push(val));
    const unsubShard = adminSubscribeRtdbValue(
      db,
      '/items',
      (val) => shardEvents.push(val),
      undefined,
      'demo-app-shard-00',
    );

    try {
      await waitForCondition(() => defaultEvents.length >= 1 && shardEvents.length >= 1);

      await adminSetRtdbValue(db, '/items/item-0', { source: 'default' });
      await adminSetRtdbValue(db, '/items/item-1', { source: 'shard-00' }, 'demo-app-shard-00');
      await adminUpdateRtdbValue(db, '/items/item-1', { count: 2 }, 'demo-app-shard-00');

      expect(await adminReadRtdbState(db)).toEqual({ items: { 'item-0': { source: 'default' } } });
      expect(await adminReadRtdbState(db, 'demo-app-default-rtdb')).toEqual({
        items: { 'item-0': { source: 'default' } },
      });
      expect(await adminReadRtdbState(db, 'demo-app-shard-00')).toEqual({
        items: { 'item-1': { source: 'shard-00', count: 2 } },
      });

      await waitForCondition(() => {
        const lastDefault = defaultEvents.at(-1) as Record<string, unknown> | null;
        const lastShard = shardEvents.at(-1) as Record<string, unknown> | null;
        return (
          lastDefault !== null &&
          'item-0' in lastDefault &&
          lastShard !== null &&
          (lastShard['item-1'] as { count?: number } | undefined)?.count === 2
        );
      });
      expect(defaultEvents.at(-1)).toEqual({ 'item-0': { source: 'default' } });
      expect(shardEvents.at(-1)).toEqual({ 'item-1': { source: 'shard-00', count: 2 } });

      await adminDeleteRtdbValue(db, '/items/item-1', 'demo-app-shard-00');
      expect(await adminReadRtdbState(db, 'demo-app-shard-00')).toEqual({});
      await waitForCondition(() => shardEvents.at(-1) === null);
      expect(await adminReadRtdbState(db)).toEqual({ items: { 'item-0': { source: 'default' } } });

      const snap = await getSnapshot(db);
      expect(snap.rtdbInstances).toEqual({
        defaultInstance: 'demo-app-default-rtdb',
        projectId: 'demo-app',
        named: ['demo-app-shard-00'],
      });
    } finally {
      unsubDefault();
      unsubShard();
    }
  });
});
