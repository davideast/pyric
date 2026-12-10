/**
 * Regression coverage for #1372 (RP-7, RT-9, RT-10): served SharedWorker,
 * Node-host JSON wire, and raw host RPCs reject invalid `onDisconnect` writes
 * and RTDB write-limit violations (768-byte paths, depth > 32, > 10 MB strings,
 * `push` child-path limits) at registration/call time rather than dropping them
 * silently at disconnect.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { deleteApp } from 'pyric/app';
import { createAppForSandbox } from 'pyric/app/internal';
import * as ip from 'pyric/database';
import { initializeSandbox } from 'pyric/sandbox';
import { handleMessage, type PortLike } from '../../../src/serve/worker/host.js';
import { setDatabaseRules } from '../../../src/serve/worker/host/rules.js';
import type { InboundMessage, OutboundMessage, ResMessage } from '../../../src/serve/worker/protocol.js';
import { type FakePort, makeHostCtx, portPair } from './integration-support.js';

const TEN_MB = 10 * 1024 * 1024;
const KEYS_RULE = 'Keys must be non-empty strings and can\'t contain ".", "#", "$", "/", "[", or "]"';

function makeDeep(depth: number): Record<string, unknown> {
  let node: unknown = 1;
  for (let i = 0; i < depth; i += 1) {
    node = { [`k${i}`]: node };
  }
  return node as Record<string, unknown>;
}

function syncRefusal(call: () => unknown): string {
  try {
    const result = call() as { catch?: (fn: () => void) => void } | undefined;
    result?.catch?.(() => {});
    return 'NO_SYNC_THROW';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

describe('#1372: served RTDB onDisconnect and write-limit validation (SharedWorker, JSON wire, and raw host)', () => {
  let restoreSW: () => void;

  beforeEach(() => {
    const previous = (globalThis as { SharedWorker?: unknown }).SharedWorker;
    restoreSW = () => {
      (globalThis as { SharedWorker?: unknown }).SharedWorker = previous;
    };
  });

  afterEach(() => restoreSW());

  async function setupServed(jsonWire: boolean) {
    const ctx = await makeHostCtx();
    setDatabaseRules(ctx, undefined, { rules: { '.read': true, '.write': true } });
    const sentFrames: InboundMessage[] = [];
    (globalThis as { SharedWorker?: unknown }).SharedWorker = class {
      port: FakePort;
      addEventListener() {}
      constructor(_url: unknown, _opts: unknown) {
        const { a: clientPort, b: hostPort } = portPair();
        const hostPortLike: PortLike = {
          postMessage: (message: OutboundMessage) =>
            hostPort.postMessage(jsonWire ? JSON.parse(JSON.stringify(message)) : message),
        };
        hostPort.onmessage = (event) => {
          const frame = (
            jsonWire ? JSON.parse(JSON.stringify(event.data)) : event.data
          ) as InboundMessage;
          sentFrames.push(frame);
          void handleMessage(ctx, hostPortLike, frame);
        };
        this.port = clientPort;
      }
    };
    const served = await import('../../../src/serve/entries/database.js');
    const app = createAppForSandbox(
      ctx.sandbox,
      { projectId: 'rtdb-disconnect-validation' },
      `rtdb-disconnect-${Math.random()}`,
    );
    const db = served.getDatabase(app);
    return {
      ctx,
      served,
      db,
      sentFrames,
      cleanup: async () => {
        await deleteApp(app);
      },
    };
  }

  for (const jsonWire of [false, true]) {
    const plane = jsonWire ? 'Node host (JSON wire)' : 'SharedWorker';

    it(`refuses invalid onDisconnect writes and push child-path limits synchronously on ${plane}`, async () => {
      const { served, db, sentFrames, cleanup } = await setupServed(jsonWire);
      try {
        await served.set(served.ref(db, 'node'), { keep: true });
        sentFrames.length = 0;

        expect(syncRefusal(() => served.onDisconnect(served.ref(db, 'node')).update({ 'a.b': 1, ok: 2 }))).toBe(
          `OnDisconnect.update failed: values argument contains an invalid key (a.b) in path /a.b. ${KEYS_RULE}`,
        );
        expect(syncRefusal(() => served.onDisconnect(served.ref(db, 'node')).update({ x: 1, 'x/y': 2 }))).toBe(
          'OnDisconnect.update failed: values argument contains a path /x that is ancestor of another path /x/y',
        );
        expect(syncRefusal(() => served.onDisconnect(served.ref(db, 'node')).set(makeDeep(32)))).toMatch(
          /^OnDisconnect\.set failed: value argument path specified exceeds the maximum depth that can be written \(32\)/,
        );
        expect(syncRefusal(() => served.onDisconnect(served.ref(db, 'node')).set({ ['b'.repeat(763)]: 1 }))).toBe(
          'OnDisconnect.set failed: value argument has a key path longer than 768 bytes (769).',
        );
        expect(syncRefusal(() => served.onDisconnect(served.ref(db, 'node')).set('x'.repeat(TEN_MB + 1)))).toMatch(
          /^OnDisconnect\.set failed: value argument contains a string greater than 10485760 utf8 bytes in property 'node'/,
        );

        // push() child-path validation parity with @firebase/database and in-page sandbox.
        expect(syncRefusal(() => served.push(served.ref(db, 'a'), makeDeep(31)))).toMatch(
          /^set failed: value argument path specified exceeds the maximum depth that can be written \(32\)/,
        );
        expect(syncRefusal(() => served.push(served.ref(db, 'a'), { ['b'.repeat(765)]: 1 }))).toBe(
          'set failed: value argument has a key path longer than 768 bytes (789).',
        );

        // Zero frames left the client for any refused write.
        expect(sentFrames).toEqual([]);

        served.goOffline(db);
        served.goOnline(db);
        expect((await served.get(served.ref(db, 'node'))).val()).toEqual({ keep: true });
      } finally {
        await cleanup();
      }
    });
  }

  it('raw host rtdb.onDisconnectSet and rtdb.onDisconnectUpdate reject limit and key violations at registration', async () => {
    const ctx = await makeHostCtx();
    setDatabaseRules(ctx, undefined, { rules: { '.read': true, '.write': true } });

    const replies = new Map<string, ResMessage>();
    const port: PortLike = {
      postMessage(msg: OutboundMessage) {
        if (msg.t === 'res') replies.set(msg.id, msg);
      },
    };
    const send = async (msg: InboundMessage): Promise<ResMessage> => {
      await handleMessage(ctx, port, msg);
      const id = (msg as { id: string }).id;
      const reply = replies.get(id);
      if (reply === undefined) throw new Error(`no reply for ${id}`);
      return reply;
    };

    const seed = await send({ t: 'op', id: 'seed', method: 'rtdb.set', path: '/node', value: { keep: true } });
    expect(seed.ok).toBe(true);

    const badKey = await send({
      t: 'op', id: 'bad-key', method: 'rtdb.onDisconnectUpdate', path: '/node', values: { 'a.b': 1, ok: 2 },
    });
    expect(badKey.ok).toBe(false);
    expect(badKey.error?.message).toContain('invalid key (a.b)');

    const overlap = await send({
      t: 'op', id: 'overlap', method: 'rtdb.onDisconnectUpdate', path: '/node', values: { x: 1, 'x/y': 2 },
    });
    expect(overlap.ok).toBe(false);
    expect(overlap.error?.message).toContain('ancestor of another path');

    const tooDeep = await send({
      t: 'op', id: 'too-deep', method: 'rtdb.onDisconnectSet', path: '/node', value: makeDeep(32),
    });
    expect(tooDeep.ok).toBe(false);
    expect(tooDeep.error?.message).toContain('maximum depth that can be written (32)');

    const tooLong = await send({
      t: 'op', id: 'too-long', method: 'rtdb.onDisconnectSet', path: '/node', value: { ['b'.repeat(763)]: 1 },
    });
    expect(tooLong.ok).toBe(false);
    expect(tooLong.error?.message).toBe('OnDisconnect.set failed: value argument has a key path longer than 768 bytes (769).');

    const tooBig = await send({
      t: 'op', id: 'too-big', method: 'rtdb.onDisconnectSet', path: '/node', value: 'x'.repeat(TEN_MB + 1),
    });
    expect(tooBig.ok).toBe(false);
    expect(tooBig.error?.message).toContain(`greater than ${TEN_MB} utf8 bytes`);

    // Disconnecting runs nothing and leaves seeded data untouched.
    await send({ t: 'op', id: 'offline', method: 'rtdb.goOffline' });
    const adminDb = ip.getAdminDatabase(ctx.sandbox);
    expect((await ip.get(ip.ref(adminDb, 'node'))).val()).toEqual({ keep: true });
  });
});
