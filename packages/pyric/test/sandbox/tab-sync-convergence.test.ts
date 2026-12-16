/**
 * Unit tests for deterministic concurrent-writer convergence (per-key Lamport
 * LWW), re-stamp on receipt, seed-aware late-join adoption, and iframe remount
 * / `pagehide` teardown safety in `sandbox.enableTabSync()`.
 */

import { describe, expect, it } from 'bun:test';
import { getAuth, sandbox as authSandbox, signInWithEmailAndPassword } from '../../src/auth/index.js';
import { get, getDatabase, onValue, ref, remove, set, update } from '../../src/database/index.js';
import { setData as setRtdbData, setDefaultPolicy, snapshotState as snapshotRtdbState } from '../../src/database/sandbox-controls.js';
import { collection, deleteDoc, doc, getDoc, getFirestore, onSnapshot, setDoc, writeBatch } from '../../src/firestore/index.js';
import { seedDocuments, snapshotDocuments } from '../../src/firestore/sandbox-controls-runtime.js';
import { initializeSandbox } from '../../src/sandbox/index.js';
import { getInternalEnv } from '../../src/sandbox/internal/sandbox-impl.js';
import type { BroadcastChannelLike, TabSyncMessage } from '../../src/sandbox/tab-sync/protocol.js';

interface QueuedDelivery {
  readonly from: string;
  readonly to: ReorderEndpoint;
  readonly message: TabSyncMessage;
}

class ReorderableHub {
  private endpoints: ReorderEndpoint[] = [];
  private queue: QueuedDelivery[] = [];
  readonly sentLog: Array<{ from: string; message: TabSyncMessage }> = [];
  deferred = false;

  createEndpoint(label: string): ReorderEndpoint {
    const ep = new ReorderEndpoint(this, label);
    this.endpoints.push(ep);
    return ep;
  }

  broadcast(sender: ReorderEndpoint, message: unknown): void {
    const cloned = structuredClone(message) as TabSyncMessage;
    this.sentLog.push({ from: sender.label, message: cloned });
    for (const ep of this.endpoints) {
      if (ep === sender || ep.closed) continue;
      if (this.deferred) {
        this.queue.push({ from: sender.label, to: ep, message: structuredClone(cloned) });
      } else {
        ep.receive(structuredClone(cloned));
      }
    }
  }

  deliverToInOrder(target: ReorderEndpoint, senderOrder: readonly string[]): void {
    for (const sender of senderOrder) {
      const remaining: QueuedDelivery[] = [];
      for (const item of this.queue) {
        if (item.to === target && item.from === sender) item.to.receive(item.message);
        else remaining.push(item);
      }
      this.queue = remaining;
    }
  }

  flushAll(): void {
    while (this.queue.length > 0) {
      for (const item of this.queue.splice(0, this.queue.length)) {
        if (!item.to.closed) item.to.receive(item.message);
      }
    }
  }

  remove(ep: ReorderEndpoint): void {
    this.endpoints = this.endpoints.filter((entry) => entry !== ep);
  }
}

class ReorderEndpoint implements BroadcastChannelLike {
  private listeners: Array<(ev: { data: unknown }) => void> = [];
  postedCount = 0;
  closed = false;

  constructor(private readonly hub: ReorderableHub, readonly label: string) {}
  get listenerCount(): number { return this.listeners.length; }

  postMessage(message: unknown): void {
    if (this.closed) return;
    this.postedCount += 1;
    this.hub.broadcast(this, message);
  }
  addEventListener(_type: 'message', listener: (ev: { data: unknown }) => void): void {
    this.listeners.push(listener);
  }
  removeEventListener(_type: 'message', listener: (ev: { data: unknown }) => void): void {
    this.listeners = this.listeners.filter((entry) => entry !== listener);
  }
  close(): void {
    this.closed = true;
    this.hub.remove(this);
  }
  receive(message: unknown): void {
    if (this.closed) return;
    for (const listener of [...this.listeners]) listener({ data: message });
  }
}

function makeOpenSandbox() {
  const sandbox = initializeSandbox();
  setDefaultPolicy(sandbox, 'allow');
  return sandbox;
}

function attachPeer(hub: ReorderableHub, label: string, originId = `tab-${label}`) {
  const sb = makeOpenSandbox();
  const ep = hub.createEndpoint(label);
  const handle = sb.enableTabSync({ channel: ep, originId });
  return { sb, ep, handle };
}

describe('sandbox.enableTabSync — deterministic LWW convergence, seed adoption & remount safety', () => {
  it('converges simultaneous conflicting Firestore writes and atomic batches under opposite delivery orders', async () => {
    const hub = new ReorderableHub();
    const [a, b, c, d] = ['A', 'B', 'C', 'D'].map((id) => attachPeer(hub, id)) as [
      ReturnType<typeof attachPeer>,
      ReturnType<typeof attachPeer>,
      ReturnType<typeof attachPeer>,
      ReturnType<typeof attachPeer>,
    ];
    const fsA = getFirestore(a.sb);
    const fsB = getFirestore(b.sb);

    // Defer delivery so A and B both write at lamport = 1 concurrently.
    hub.deferred = true;
    const batchA = writeBatch(fsA);
    batchA.set(doc(fsA, 'docs/shared'), { winner: 'A', v: 1 });
    batchA.set(doc(fsA, 'docs/a-only'), { from: 'A' });
    await batchA.commit();
    await setDoc(doc(fsB, 'docs/shared'), { winner: 'B', v: 2 });

    // Deliver A-then-B to C, B-then-A to D, then cross-deliver remaining messages.
    hub.deliverToInOrder(c.ep, ['A', 'B']);
    hub.deliverToInOrder(d.ep, ['B', 'A']);
    hub.flushAll();

    const expected = { 'docs/shared': { winner: 'B', v: 2 }, 'docs/a-only': { from: 'A' } };
    for (const peer of [a, b, c, d]) {
      expect(snapshotDocuments(peer.sb)).toEqual(expected);
    }
  });

  it('converges simultaneous conflicting RTDB writes (same-path and parent-vs-child) under opposite delivery orders', async () => {
    const hub = new ReorderableHub();
    const [a, b, c, d] = ['A', 'B', 'C', 'D'].map((id) => attachPeer(hub, id)) as [
      ReturnType<typeof attachPeer>,
      ReturnType<typeof attachPeer>,
      ReturnType<typeof attachPeer>,
      ReturnType<typeof attachPeer>,
    ];
    const rtdbA = getDatabase(a.sb);
    const rtdbB = getDatabase(b.sb);

    hub.deferred = true;
    // Case 1: same-path conflict at lamport = 1 ('tab-B' wins tie-break).
    await set(ref(rtdbA, 'same/key'), 'from-A');
    await set(ref(rtdbB, 'same/key'), 'from-B');
    // Case 2: parent overwrite at (2, 'tab-A') vs child write at (2, 'tab-B') -> child survives on parent.
    await set(ref(rtdbA, 'parentChild/room'), { title: 'A', count: 1 });
    await set(ref(rtdbB, 'parentChild/room/count'), 99);
    // Case 3: child write at (3, 'tab-A') vs parent overwrite at (3, 'tab-B') -> parent wins cleanly.
    await set(ref(rtdbA, 'childParent/room/count'), 77);
    await set(ref(rtdbB, 'childParent/room'), { title: 'B-only' });

    hub.deliverToInOrder(c.ep, ['A', 'B']);
    hub.deliverToInOrder(d.ep, ['B', 'A']);
    hub.flushAll();

    const expected = {
      same: { key: 'from-B' },
      parentChild: { room: { title: 'A', count: 99 } },
      childParent: { room: { title: 'B-only' } },
    };
    for (const peer of [a, b, c, d]) {
      expect(snapshotRtdbState(peer.sb)).toEqual(expected);
    }
  });

  it('converges simultaneous conflicting Auth user-pool mutations under opposite delivery orders', () => {
    const hub = new ReorderableHub();
    const seed = [{ uid: 'u1', email: 'u1@example.com', password: 'secret-password', displayName: 'Seed' }];
    const peers = ['A', 'B', 'C', 'D'].map((id) => {
      const sb = makeOpenSandbox();
      const auth = getAuth(sb);
      authSandbox.seedUsers(auth, seed);
      const ep = hub.createEndpoint(id);
      sb.enableTabSync({ channel: ep, originId: `tab-${id}` });
      return { sb, auth, ep };
    });
    const [a, b, c, d] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ];

    hub.deferred = true;
    authSandbox.updateUser(a.auth, 'u1', { displayName: 'Edited-by-A' });
    authSandbox.updateUser(b.auth, 'u1', { displayName: 'Edited-by-B' });

    hub.deliverToInOrder(c.ep, ['A', 'B']);
    hub.deliverToInOrder(d.ep, ['B', 'A']);
    hub.flushAll();

    for (const peer of peers) {
      expect(authSandbox.listUsers(peer.auth).find((u) => u.uid === 'u1')?.displayName).toBe('Edited-by-B');
    }
  });

  it('re-stamps on receipt so a peer with a lexicographically smaller originId beats prior higher-origin writes', async () => {
    const hub = new ReorderableHub();
    const high = attachPeer(hub, 'Z', 'tab-Z');
    const low = attachPeer(hub, '0', 'tab-0');
    const fsHigh = getFirestore(high.sb);
    const fsLow = getFirestore(low.sb);

    for (let i = 1; i <= 5; i += 1) {
      await setDoc(doc(fsHigh, 'counter/c1'), { step: i, by: 'Z' });
    }
    expect((await getDoc(doc(fsLow, 'counter/c1'))).data()).toEqual({ step: 5, by: 'Z' });

    // tab-0's very next write MUST get lamport = 6 (> 5) even though 'tab-0' < 'tab-Z'.
    const msgIdx = hub.sentLog.length;
    await setDoc(doc(fsLow, 'counter/c1'), { step: 6, by: '0' });

    const sent = hub.sentLog[msgIdx]?.message;
    expect(sent?.kind).toBe('write');
    if (sent?.kind === 'write') {
      expect(sent.stamp).toEqual({ lamport: 6, origin: 'tab-0' });
    }
    expect((await getDoc(doc(fsHigh, 'counter/c1'))).data()).toEqual({ step: 6, by: '0' });
    expect((await getDoc(doc(fsLow, 'counter/c1'))).data()).toEqual({ step: 6, by: '0' });
  });

  it('replaces startup seed data on late join when a peer has live writes, fires listeners cleanly, and keeps lone seeds intact', async () => {
    const seedFixture = (sb: ReturnType<typeof makeOpenSandbox>) => {
      seedDocuments(sb, {
        'items/keep': { v: 0, label: 'seed' },
        'items/deleted-live': { v: 0 },
      });
      setRtdbData(sb, { '/state/count': 0, '/state/removed': true });
      authSandbox.seedUsers(getAuth(sb), [
        { uid: 'u-seed', email: 'seed@example.com', password: 'password-1', displayName: 'Initial' },
        { uid: 'u-drop', email: 'drop@example.com', password: 'password-2', displayName: 'DropMe' },
      ]);
    };

    // 1. Lone tab with no peers keeps its seed intact and resolves `.ready` to false.
    const loneHub = new ReorderableHub();
    const sbLone = makeOpenSandbox();
    seedFixture(sbLone);
    const loneSync = sbLone.enableTabSync({
      channel: loneHub.createEndpoint('Lone'),
      originId: 'tab-lone',
      waitForPeerMs: 10,
    });
    expect(await loneSync.ready).toBe(false);
    expect(snapshotDocuments(sbLone)['items/keep']).toEqual({ v: 0, label: 'seed' });
    expect((await get(ref(getDatabase(sbLone), 'state/count'))).val()).toBe(0);
    loneSync();

    // 2. Peer A seeds and performs live mutations (updates + deletes across all 3 services).
    const hub = new ReorderableHub();
    const sbA = makeOpenSandbox();
    seedFixture(sbA);
    sbA.enableTabSync({ channel: hub.createEndpoint('A'), originId: 'tab-A' });

    const fsA = getFirestore(sbA);
    const rtdbA = getDatabase(sbA);
    const authA = getAuth(sbA);
    await setDoc(doc(fsA, 'items/keep'), { v: 10, label: 'live' });
    await deleteDoc(doc(fsA, 'items/deleted-live'));
    await setDoc(doc(fsA, 'items/added'), { v: 20 });
    await set(ref(rtdbA, 'state/count'), 10);
    await remove(ref(rtdbA, 'state/removed'));
    await update(ref(rtdbA, 'state'), { added: 'yes' });
    authSandbox.updateUser(authA, 'u-seed', { displayName: 'LiveUpdated' });
    authSandbox.deleteUser(authA, 'u-drop');
    authSandbox.createUser(authA, { uid: 'u-live', email: 'live@example.com', password: 'password-3' });

    // 3. Late-joining Tab B runs the same startup seed, attaches listeners, then enables tab sync.
    const sbB = makeOpenSandbox();
    seedFixture(sbB);
    const fsB = getFirestore(sbB);
    const rtdbB = getDatabase(sbB);
    const authB = getAuth(sbB);

    const fsSnaps: Array<Record<string, unknown>> = [];
    onSnapshot(collection(fsB, 'items'), (snap) => {
      const m: Record<string, unknown> = {};
      for (const d of snap.docs) m[d.id] = d.data();
      fsSnaps.push(m);
    });
    getInternalEnv(sbB).flushListeners();
    fsSnaps.length = 0;

    const rtdbSnaps: unknown[] = [];
    onValue(ref(rtdbB, 'state'), (snap) => rtdbSnaps.push(snap.val()));
    rtdbSnaps.length = 0;

    const epB = hub.createEndpoint('B');
    const syncB = sbB.enableTabSync({ channel: epB, originId: 'tab-B', waitForPeerMs: 25 });
    getInternalEnv(sbB).flushListeners();

    expect(await syncB.ready).toBe(true);
    expect(epB.postedCount).toBe(1); // Only initial `hello`, zero seed/state re-broadcast.
    expect(snapshotDocuments(sbB)).toEqual({
      'items/keep': { v: 10, label: 'live' },
      'items/added': { v: 20 },
    });
    expect(snapshotRtdbState(sbB)).toEqual({ state: { count: 10, added: 'yes' } });
    expect(authSandbox.listUsers(authB).map((u) => [u.uid, u.displayName]).sort()).toEqual([
      ['u-live', null],
      ['u-seed', 'LiveUpdated'],
    ]);
    expect(fsSnaps).toEqual([{ keep: { v: 10, label: 'live' }, added: { v: 20 } }]);
    expect(rtdbSnaps).toEqual([{ count: 10, added: 'yes' }]);

    const cred = await signInWithEmailAndPassword(authB, 'live@example.com', 'password-3');
    expect(cred.user.uid).toBe('u-live');
    expect(authA.currentUser).toBeNull();

    // B adopted A's Lamport clock, so B's next write beats A's writes.
    await setDoc(doc(fsB, 'items/keep'), { v: 11, label: 'from-B' });
    expect((await getDoc(doc(fsA, 'items/keep'))).data()).toEqual({ v: 11, label: 'from-B' });
  });

  it('auto-detaches and closes channel on pagehide, avoids listener leaks, and converges cleanly on remount', async () => {
    const pageHideHandlers = new Set<() => void>();
    const origAdd = globalThis.addEventListener;
    const origRemove = globalThis.removeEventListener;
    globalThis.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject) => {
      if (type === 'pagehide' && typeof listener === 'function') pageHideHandlers.add(listener as () => void);
    }) as typeof globalThis.addEventListener;
    globalThis.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject) => {
      if (type === 'pagehide' && typeof listener === 'function') pageHideHandlers.delete(listener as () => void);
    }) as typeof globalThis.removeEventListener;

    try {
      const hub = new ReorderableHub();
      const a = attachPeer(hub, 'A');
      const c = attachPeer(hub, 'C');
      expect(pageHideHandlers.size).toBe(2);

      // Manual disable removes its pagehide listener immediately.
      const tmp = attachPeer(hub, 'Tmp');
      expect(pageHideHandlers.size).toBe(3);
      tmp.handle();
      expect(pageHideHandlers.size).toBe(2);

      const fsA = getFirestore(a.sb);
      const fsC = getFirestore(c.sb);
      await setDoc(doc(fsA, 'board/card'), { step: 1, by: 'A' });
      await setDoc(doc(fsC, 'board/card'), { step: 2, by: 'C' });

      // Simulate iframe C unloading (`pagehide`).
      [...pageHideHandlers][1]!();
      expect(c.ep.closed).toBe(true);
      expect(c.ep.listenerCount).toBe(0);
      expect(pageHideHandlers.size).toBe(1);

      await setDoc(doc(fsA, 'board/card'), { step: 3, by: 'A' });
      expect((await getDoc(doc(fsC, 'board/card'))).data()).toEqual({ step: 2, by: 'C' });

      // Remount C2: seeds stale fixture, attaches listener, rejoins the channel.
      const sbC2 = makeOpenSandbox();
      seedDocuments(sbC2, { 'board/card': { step: 0, by: 'seed' } });
      const fsC2 = getFirestore(sbC2);
      const c2Deliveries: unknown[] = [];
      onSnapshot(doc(fsC2, 'board/card'), (snap) => c2Deliveries.push(snap.exists() ? snap.data() : null));
      getInternalEnv(sbC2).flushListeners();

      const epC2 = hub.createEndpoint('C2');
      const disableC2 = sbC2.enableTabSync({ channel: epC2, originId: 'tab-C' });
      getInternalEnv(sbC2).flushListeners();

      expect(epC2.postedCount).toBe(1);
      expect(c2Deliveries).toEqual([{ step: 0, by: 'seed' }, { step: 3, by: 'A' }]);

      await setDoc(doc(fsC2, 'board/card'), { step: 4, by: 'C2' });
      expect((await getDoc(doc(fsA, 'board/card'))).data()).toEqual({ step: 4, by: 'C2' });

      a.handle();
      disableC2();
      expect(pageHideHandlers.size).toBe(0);
    } finally {
      globalThis.addEventListener = origAdd;
      globalThis.removeEventListener = origRemove;
    }
  });

  it('ignores seed-only state replies in favor of a live peer reply and prevents post-attach seeds from overwriting live writes', async () => {
    const hub = new ReorderableHub();
    const sbLive = makeOpenSandbox();
    const sbSeed = makeOpenSandbox();
    const sbJoin = makeOpenSandbox();

    for (const sb of [sbLive, sbSeed, sbJoin]) {
      seedDocuments(sb, { 'cfg/app': { mode: 'seed' } });
    }
    authSandbox.seedUsers(getAuth(sbLive), [{ uid: 'u1', email: 'u1@example.com', password: 'pw1', displayName: 'Seed' }]);

    hub.deferred = true;
    const epLive = hub.createEndpoint('Live');
    const epSeed = hub.createEndpoint('Seed');
    sbLive.enableTabSync({ channel: epLive, originId: 'tab-live' });
    sbSeed.enableTabSync({ channel: epSeed, originId: 'tab-seed' });
    await setDoc(doc(getFirestore(sbLive), 'cfg/app'), { mode: 'live' });
    authSandbox.updateUser(getAuth(sbLive), 'u1', { displayName: 'LiveName' });

    const epJoin = hub.createEndpoint('Join');
    sbJoin.enableTabSync({ channel: epJoin, originId: 'tab-join' });
    hub.deliverToInOrder(epSeed, ['Join']);
    hub.deliverToInOrder(epLive, ['Join']);
    hub.deliverToInOrder(epJoin, ['Seed', 'Live']);

    expect(snapshotDocuments(sbJoin)['cfg/app']).toEqual({ mode: 'live' });
    expect(authSandbox.listUsers(getAuth(sbJoin)).find((u) => u.uid === 'u1')?.displayName).toBe('LiveName');

    // A peer seeding AFTER enableTabSync never overwrites live lamport >= 1 state on peers.
    hub.deferred = false;
    const late = attachPeer(hub, 'LateSeed', 'tab-late-seed');
    authSandbox.seedUsers(getAuth(late.sb), [
      { uid: 'u1', email: 'u1@example.com', password: 'pw1', displayName: 'StaleSeed' },
    ]);
    seedDocuments(late.sb, { 'cfg/app': { mode: 'stale-seed' } });
    setRtdbData(late.sb, { '/cfg/mode': 'stale-seed' });

    expect(snapshotDocuments(sbLive)['cfg/app']).toEqual({ mode: 'live' });
    expect(authSandbox.listUsers(getAuth(sbLive)).find((u) => u.uid === 'u1')?.displayName).toBe('LiveName');
  });
});
