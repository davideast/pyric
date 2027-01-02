import { afterEach, describe, expect, test } from 'bun:test';
import { doc as pyricDoc, getDoc as pyricGetDoc, getFirestore as pyricGetFirestore } from 'pyric/firestore';
import { createMemoryBackend, type PersistenceBackend } from 'pyric/sandbox';
import { nextId, rpc } from '../../../../src/serve/worker/client/core.js';
import { doc } from '../../../../src/serve/worker/client/firestore-refs.js';
import { getDoc } from '../../../../src/serve/worker/client/firestore-reads.js';
import { setDoc } from '../../../../src/serve/worker/client/firestore-writes.js';
import { setFirestoreRules } from '../../../../src/serve/worker/client/rules.js';
import type { InboundMessage } from '../../../../src/serve/worker/protocol.js';
import {
  connectLeaderSandbox,
  detectLeaderCapabilities,
  type LeaderSandboxSession,
  type LockManagerLike,
} from '../../../../src/serve/worker/leader/index.js';
import { createFencedBackend } from '../../../../src/serve/worker/leader/rules-store.js';
import {
  createControllableBackend,
  createFakeBroadcastBus,
  createFakeLockManager,
  createFakePageLifecycle,
  waitFor,
  type FakeChannelHandle,
} from './fake-browser-env.js';

const openSessions: LeaderSandboxSession[] = [];

afterEach(async () => {
  const list = openSessions.splice(0).reverse();
  for (const session of list) {
    await session.dispose().catch(() => undefined);
  }
});

function track(session: LeaderSandboxSession): LeaderSandboxSession {
  openSessions.push(session);
  return session;
}

function errorCodeOf(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

describe('leader persistence fencing and strict flush', () => {
  test('createFencedBackend blocks all mutating methods after fence()', async () => {
    const inner = createMemoryBackend();
    let applied = 0;
    inner.applyChanges = async () => {
      applied += 1;
    };
    const fenced = createFencedBackend(inner);

    await fenced.backend.putRecords('k', new Map([['r1', { ok: true }]]));
    await fenced.backend.applyChanges!('k', new Map(), []);
    expect(applied).toBe(1);
    expect(await fenced.backend.getRecord('k', 'r1')).toEqual({ ok: true });

    fenced.fence();
    expect(fenced.isFenced()).toBe(true);
    expect(fenced.backend.retryFailedFlush).toBe(false);

    await expect(fenced.backend.putRecords('k', new Map([['r1', { ok: false }]]))).rejects.toThrow(/stepped down/);
    await expect(fenced.backend.deleteRecords('k', ['r1'])).rejects.toThrow(/stepped down/);
    await expect(fenced.backend.clear('k')).rejects.toThrow(/stepped down/);
    await expect(fenced.backend.applyChanges!('k', new Map(), [])).rejects.toThrow(/stepped down/);
    expect(applied).toBe(1);
    expect(await fenced.backend.getRecord('k', 'r1')).toEqual({ ok: true });
  });

  test('strict flushPersistence rejects a write when the persistence backend fails', async () => {
    const bus = createFakeBroadcastBus();
    const locks = createFakeLockManager();
    const storage = createControllableBackend(createMemoryBackend());
    const session = track(
      connectLeaderSandbox({
        name: 'strict-flush',
        createChannel: (ch) => bus.open(ch),
        locks,
        persistenceBackend: storage.backend,
        pageLifecycle: null,
      }),
    );
    await session.ready;

    storage.failNextWrite(new Error('disk quota exceeded'));
    await expect(setDoc(doc(session.db, 'items/fail'), { v: 1 })).rejects.toThrow(/disk quota exceeded/);
  });
});

describe('leader pagehide and pageshow lifecycle', () => {
  test('pagehide(persisted: true) yields leadership and pageshow(persisted: true) re-discovers and re-joins', async () => {
    const name = 'bfcache';
    const bus = createFakeBroadcastBus();
    const locks = createFakeLockManager();
    const base = createMemoryBackend();
    const lc1 = createFakePageLifecycle();
    const lc2 = createFakePageLifecycle();
    let ch1!: FakeChannelHandle;

    const s1 = track(
      connectLeaderSandbox({
        name,
        clientId: 'p1',
        createChannel: (ch) => {
          ch1 = bus.open(ch);
          return ch1;
        },
        locks,
        persistenceBackend: base,
        pageLifecycle: lc1,
      }),
    );
    const s2 = track(
      connectLeaderSandbox({
        name,
        clientId: 'p2',
        createChannel: (ch) => bus.open(ch),
        locks,
        persistenceBackend: base,
        pageLifecycle: lc2,
      }),
    );
    await Promise.all([s1.ready, s2.ready]);
    expect(s1.role).toBe('leader');
    await setDoc(doc(s1.db, 'items/k'), { v: 'before-hide' });

    // s1 enters bfcache: yields lock to s2 and stays open.
    lc1.dispatch('pagehide', true);
    await waitFor(() => s2.role === 'leader' && s2.connection === 'attached' && s2.term === 2, 's2 leads at term 2');
    await waitFor(() => s1.role === 'follower', 's1 stepped down');

    // Simulate s1 missing messages while frozen, then resuming via pageshow.
    ch1.isolate();
    await setDoc(doc(s2.db, 'items/k'), { v: 'while-hidden' });
    ch1.reconnect();
    lc1.dispatch('pageshow', true);
    await waitFor(() => s1.connection === 'attached' && s1.term === 2, 's1 reattached at term 2');
    expect((await getDoc(doc(s1.db, 'items/k'))).data()).toEqual({ v: 'while-hidden' });

    // s2 unloads permanently (persisted: false); s1 re-elects at term 3 because it resumed.
    lc2.dispatch('pagehide', false);
    expect(s2.role).toBe('closed');
    await waitFor(() => s1.role === 'leader' && s1.connection === 'attached' && s1.term === 3, 's1 re-elected at term 3');
    expect((await getDoc(doc(s1.db, 'items/k'))).data()).toEqual({ v: 'while-hidden' });
  });
});

describe('leader in-page fallback paths', () => {
  test('detectLeaderCapabilities reports each missing capability in order', () => {
    expect(detectLeaderCapabilities({ hasBroadcastChannel: false, hasWebLocks: true, hasPersistence: true })).toEqual({
      hasBroadcastChannel: false,
      hasWebLocks: true,
      hasIndexedDb: true,
      canElectLeader: false,
      fallbackReason: 'missing-broadcast-channel',
    });
    expect(detectLeaderCapabilities({ hasBroadcastChannel: true, hasWebLocks: false, hasPersistence: true })).toEqual({
      hasBroadcastChannel: true,
      hasWebLocks: false,
      hasIndexedDb: true,
      canElectLeader: false,
      fallbackReason: 'missing-web-locks',
    });
    expect(detectLeaderCapabilities({ hasBroadcastChannel: true, hasWebLocks: true, hasPersistence: false })).toEqual({
      hasBroadcastChannel: true,
      hasWebLocks: true,
      hasIndexedDb: false,
      canElectLeader: false,
      fallbackReason: 'missing-indexeddb',
    });
  });

  test('falls back cleanly when BroadcastChannel creation throws and exposes working localSandbox + db', async () => {
    const session = track(
      connectLeaderSandbox({
        name: 'bad-channel',
        createChannel: () => {
          throw new DOMException('Opaque origin.', 'SecurityError');
        },
        locks: createFakeLockManager(),
        persistenceBackend: createMemoryBackend(),
        pageLifecycle: null,
      }),
    );
    await session.ready;
    expect(session.mode).toBe('in-page');
    expect(session.role).toBe('in-page');
    expect(session.fallbackReason).toBe('channel-unavailable');
    expect(session.localSandbox).not.toBeNull();

    await setDoc(doc(session.db, 'items/local'), { ok: true });
    const direct = await pyricGetDoc(pyricDoc(pyricGetFirestore(session.localSandbox!), 'items/local'));
    expect(direct.data()).toEqual({ ok: true });
  });

  test('falls back cleanly when locks.request rejects asynchronously with SecurityError', async () => {
    const bus = createFakeBroadcastBus();
    let ch!: FakeChannelHandle;
    const refusingLocks: LockManagerLike = {
      async request() {
        await Promise.resolve();
        throw new DOMException('The request was denied.', 'SecurityError');
      },
    };
    const session = track(
      connectLeaderSandbox({
        name: 'bad-locks',
        createChannel: (name) => {
          ch = bus.open(name);
          return ch;
        },
        locks: refusingLocks,
        persistenceBackend: createMemoryBackend(),
        pageLifecycle: null,
      }),
    );
    await session.ready;
    expect(session.mode).toBe('in-page');
    expect(session.fallbackReason).toBe('locks-unavailable');
    expect(ch.isClosed).toBe(true);
    expect(session.localSandbox).not.toBeNull();
  });

  test('falls back to memory backend when storage throws SecurityError during leader boot', async () => {
    const bus = createFakeBroadcastBus();
    const restrictedBackend: PersistenceBackend = {
      async getRecord() {
        throw new DOMException('IndexedDB blocked.', 'SecurityError');
      },
      async listRecords() {
        throw new DOMException('IndexedDB blocked.', 'SecurityError');
      },
      async putRecords() {
        throw new DOMException('IndexedDB blocked.', 'SecurityError');
      },
      async deleteRecords() {
        throw new DOMException('IndexedDB blocked.', 'SecurityError');
      },
      async clear() {
        throw new DOMException('IndexedDB blocked.', 'SecurityError');
      },
    };
    const session = track(
      connectLeaderSandbox({
        name: 'bad-storage',
        createChannel: (name) => bus.open(name),
        locks: createFakeLockManager(),
        persistenceBackend: restrictedBackend,
        pageLifecycle: null,
      }),
    );
    await session.ready;
    expect(session.mode).toBe('in-page');
    expect(session.fallbackReason).toBe('storage-unavailable');
    await setDoc(doc(session.db, 'items/mem'), { saved: true });
    expect((await getDoc(doc(session.db, 'items/mem'))).data()).toEqual({ saved: true });
  });
});

describe('lean host validation, unsupported ops, and denial relay', () => {
  test('refuses malformed frames with invalid-argument and omitted services with unimplemented', async () => {
    const session = track(
      connectLeaderSandbox({
        name: 'guards',
        createChannel: () => {
          throw new DOMException('offline', 'SecurityError');
        },
        pageLifecycle: null,
      }),
    );
    await session.ready;

    const callCode = async (msg: Record<string, unknown>): Promise<string | undefined> => {
      try {
        await rpc(session.port, msg as unknown as InboundMessage);
        return 'ok';
      } catch (err) {
        return errorCodeOf(err);
      }
    };

    expect(await callCode({ t: 'op', id: nextId(), method: 'getDoc', path: 123 })).toBe('invalid-argument');
    expect(await callCode({ t: 'op', id: nextId(), method: 'storage.getMetadata', path: 'items/a.txt' })).toBe('unimplemented');
    expect(
      await callCode({ t: 'op', id: nextId(), method: 'ai.generateContent', model: 'test-model', request: {} }),
    ).toBe('unimplemented');
    expect(await callCode({ t: 'tool', id: nextId(), name: 'sandbox_inspect', args: {} })).toBe('unimplemented');
  });

  test('skips fetch to /__pyric/denials when relayDenials defaults to false', async () => {
    const prevFetch = globalThis.fetch;
    const calls: unknown[] = [];
    globalThis.fetch = (async (...args: unknown[]) => {
      calls.push(args);
      throw new Error('unexpected fetch');
    }) as typeof fetch;

    try {
      const session = track(
        connectLeaderSandbox({
          name: 'no-relay',
          createChannel: () => {
            throw new DOMException('offline', 'SecurityError');
          },
          pageLifecycle: null,
        }),
      );
      await session.ready;
      await setFirestoreRules(
        session.db,
        "rules_version = '2'; service cloud.firestore { match /databases/{d}/documents { match /{p=**} { allow read, write: if false; } } }",
      );
      let code: string | undefined;
      try {
        await setDoc(doc(session.db, 'items/blocked'), { v: 1 });
      } catch (err) {
        code = errorCodeOf(err);
      }
      expect(code).toBe('permission-denied');
      expect(calls).toEqual([]);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
