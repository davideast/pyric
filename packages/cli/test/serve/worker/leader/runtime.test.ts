import { afterEach, describe, expect, test } from 'bun:test';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createMemoryBackend, type PersistenceBackend } from 'pyric/sandbox';
import {
  createUserWithEmailAndPassword,
  getAuth,
} from '../../../../src/serve/worker/client/auth.js';
import { doc } from '../../../../src/serve/worker/client/firestore-refs.js';
import { getDoc, onSnapshot } from '../../../../src/serve/worker/client/firestore-reads.js';
import { runTransaction, setDoc } from '../../../../src/serve/worker/client/firestore-writes.js';
import { rtdbGet } from '../../../../src/serve/worker/client/rtdb-reads.js';
import { rtdbGetDatabase, rtdbRef } from '../../../../src/serve/worker/client/rtdb-references.js';
import { rtdbSet } from '../../../../src/serve/worker/client/rtdb-writes.js';
import {
  setDatabaseRules,
  setFirestoreRules,
} from '../../../../src/serve/worker/client/rules.js';
import {
  LEADER_NAMESPACE,
  LEADER_PROTOCOL_VERSION,
  connectLeaderSandbox,
  leaderChannelName,
  leaderLockName,
  mintLeaderEpoch,
  type LeaderSandboxSession,
} from '../../../../src/serve/worker/leader/index.js';
import {
  createControllableBackend,
  createFakeBroadcastBus,
  createFakeLockManager,
  flushMicrotasks,
  waitFor,
  type ControllableBackend,
  type FakeChannelHandle,
} from './fake-browser-env.js';

const GUARDED_FIRESTORE_RULES = [
  "rules_version = '2';",
  'service cloud.firestore {',
  '  match /databases/{database}/documents {',
  '    match /items/{id} { allow read, write: if true; }',
  '    match /docs/{docId} { allow read, write: if request.auth != null; }',
  '    match /tenants/{tenant}/docs/{docId} {',
  '      allow read, write: if request.auth != null && request.auth.token.firebase.tenant == tenant;',
  '    }',
  '  }',
  '}',
].join('\n');

const GUARDED_RTDB_RULES = {
  rules: {
    items: { '.read': true, '.write': true },
    users: {
      $uid: {
        '.read': 'auth != null && auth.uid == $uid',
        '.write': 'auth != null && auth.uid == $uid',
      },
    },
  },
};

interface Peer {
  readonly id: string;
  readonly session: LeaderSandboxSession;
  readonly channel: FakeChannelHandle;
  readonly storage: ControllableBackend;
}

const openSessions: LeaderSandboxSession[] = [];

afterEach(async () => {
  const list = openSessions.splice(0).reverse();
  for (const session of list) {
    await session.dispose().catch(() => undefined);
  }
});

function spawnPeer(params: {
  name: string;
  id: string;
  bus: ReturnType<typeof createFakeBroadcastBus>;
  locks: ReturnType<typeof createFakeLockManager>;
  baseBackend: PersistenceBackend;
  retireTimeoutMs?: number;
}): Peer {
  let channel!: FakeChannelHandle;
  const storage = createControllableBackend(params.baseBackend);
  const session = connectLeaderSandbox({
    name: params.name,
    clientId: params.id,
    createChannel: (chName) => {
      channel = params.bus.open(chName);
      return channel;
    },
    locks: params.locks,
    persistenceBackend: storage.backend,
    pageLifecycle: null,
    retireTimeoutMs: params.retireTimeoutMs,
  });
  openSessions.push(session);
  return { id: params.id, session, channel, storage };
}

function errorCodeOf(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

describe('connectLeaderSandbox election, transactions, and failover', () => {
  test('elects one leader among 3 peers, ignores stale/departed leader-ready, and serializes competing transactions', async () => {
    const name = 'txn-race';
    const bus = createFakeBroadcastBus();
    const locks = createFakeLockManager();
    const base = createMemoryBackend();
    const peers = ['p1', 'p2', 'p3'].map((id) =>
      spawnPeer({ name, id, bus, locks, baseBackend: base }),
    );
    await Promise.all(peers.map((p) => p.session.ready));

    const leaders = peers.filter((p) => p.session.role === 'leader');
    const followers = peers.filter((p) => p.session.role === 'follower');
    expect(leaders.length).toBe(1);
    expect(followers.length).toBe(2);
    const firstLeader = leaders[0]!;
    const firstLeaderId = firstLeader.session.leaderId!;
    for (const p of peers) {
      expect(p.session.mode).toBe('leader-host');
      expect(p.session.term).toBe(1);
      expect(p.session.leaderId).toBe(firstLeaderId);
    }

    // Seed counter and run competing transactions simultaneously across all 3 peers.
    await setDoc(doc(firstLeader.session.db, 'items/counter'), { count: 0 });
    await Promise.all(
      peers.map((peer) =>
        runTransaction(
          peer.session.db,
          async (txn) => {
            const ref = doc(peer.session.db, 'items/counter');
            const snap = await txn.get(ref);
            const current = (snap.data()?.count as number | undefined) ?? 0;
            // Small yield forces all three reads to overlap before any commit.
            await new Promise((resolve) => setTimeout(resolve, 15));
            txn.set(ref, { count: current + 1 });
          },
          { maxAttempts: 10 },
        ),
      ),
    );
    for (const p of peers) {
      const snap = await getDoc(doc(p.session.db, 'items/counter'));
      expect(snap.data()).toEqual({ count: 3 });
    }

    // Retire leader 1 -> term 2; verify stale term-1 and departed leader-ready are ignored.
    await firstLeader.session.retire();
    await waitFor(
      () => peers.every((p) => p.session.connection === 'attached' && p.session.term === 2),
      'all peers attached at term 2',
    );
    const secondLeaderId = peers[0]!.session.leaderId!;
    expect(secondLeaderId).not.toBe(firstLeaderId);

    const chName = leaderChannelName(name);
    bus.inject(chName, {
      v: LEADER_PROTOCOL_VERSION,
      ns: LEADER_NAMESPACE,
      kind: 'leader-ready',
      leaderId: firstLeaderId,
      epoch: mintLeaderEpoch(),
      term: 1,
    });
    bus.inject(chName, {
      v: LEADER_PROTOCOL_VERSION,
      ns: LEADER_NAMESPACE,
      kind: 'leader-ready',
      leaderId: 'same-term-impostor',
      epoch: mintLeaderEpoch(),
      term: 2,
    });
    await flushMicrotasks(10);
    for (const p of peers) {
      expect(p.session.leaderId).toBe(secondLeaderId);
      expect(p.session.term).toBe(2);
    }

    // A departed leader at the same term is also ignored while interrupted.
    const ghostId = 'ghost-leader';
    bus.inject(chName, {
      v: LEADER_PROTOCOL_VERSION,
      ns: LEADER_NAMESPACE,
      kind: 'leader-leaving',
      leaderId: ghostId,
      epoch: mintLeaderEpoch(),
      term: 2,
    });
    bus.inject(chName, {
      v: LEADER_PROTOCOL_VERSION,
      ns: LEADER_NAMESPACE,
      kind: 'leader-ready',
      leaderId: ghostId,
      epoch: mintLeaderEpoch(),
      term: 2,
    });
    await flushMicrotasks(10);
    expect(peers.every((p) => p.session.leaderId === secondLeaderId)).toBe(true);
  }, 20_000);

  test('graceful retire drains accepted work, reissues retiring refusals in order, resubscribes, and restores Auth + tenantId', async () => {
    const name = 'graceful-retire';
    const bus = createFakeBroadcastBus();
    const locks = createFakeLockManager();
    const base = createMemoryBackend();
    const p1 = spawnPeer({ name, id: 'p1', bus, locks, baseBackend: base });
    const p2 = spawnPeer({ name, id: 'p2', bus, locks, baseBackend: base });
    const p3 = spawnPeer({ name, id: 'p3', bus, locks, baseBackend: base });
    await Promise.all([p1.session.ready, p2.session.ready, p3.session.ready]);

    const leader = [p1, p2, p3].find((p) => p.session.role === 'leader')!;
    const [followerA, followerB] = [p1, p2, p3].filter((p) => p !== leader) as [Peer, Peer];

    const deployed = await setFirestoreRules(leader.session.db, GUARDED_FIRESTORE_RULES);
    expect(deployed.ok).toBe(true);

    // Sign in followerA with a tenantId and verify tenant-scoped rules before handover.
    const authA = getAuth(followerA.session.db);
    authA.tenantId = 'tenant-alpha';
    const cred = await createUserWithEmailAndPassword(authA, 'alice@example.com', 'secret-pass-123');
    expect(cred.user.tenantId).toBe('tenant-alpha');
    await setDoc(doc(followerA.session.db, 'tenants/tenant-alpha/docs/before'), { ok: true });

    // Attach a live listener on followerB before retirement.
    const observed: string[] = [];
    const unsub = onSnapshot(doc(followerB.session.db, 'items/order'), (snap) => {
      if (snap.exists()) observed.push(String(snap.data().step));
    });

    // Track retiring refusals so we prove the reissue path actually fired.
    let retiringRefusals = 0;
    bus.setFilter((_name, message) => {
      const env = message as { kind?: string; message?: { t?: string; ok?: boolean; error?: { code?: string } } };
      if (env.kind === 'to-client' && env.message?.t === 'res' && env.message.ok === false) {
        if (env.message.error?.code === 'pyric/worker-retiring') retiringRefusals += 1;
      }
      return true;
    });

    // Gate leader's persistence flush so `accepted` stays in flight while `retire()` starts.
    const gate = leader.storage.gateWrites((key) => !key.endsWith(':leader-meta'));
    const accepted = setDoc(doc(followerA.session.db, 'items/order'), { step: 'accepted' });
    await gate.entered;

    // Begin graceful retirement; while draining, followerB sends two ops that get
    // refused with `pyric/worker-retiring` (or held once draining is observed) and
    // must replay in strict issue order on the new leader.
    const retirePromise = leader.session.retire();
    await flushMicrotasks(2);
    const second = setDoc(doc(followerB.session.db, 'items/order'), { step: 'second' });
    const third = setDoc(doc(followerB.session.db, 'items/order'), { step: 'third' });
    await flushMicrotasks(8);
    expect(retiringRefusals).toBeGreaterThanOrEqual(1);
    bus.setFilter(null);

    gate.release();
    await Promise.all([retirePromise, accepted, second, third]);
    await waitFor(
      () => [p1, p2, p3].every((p) => p.session.connection === 'attached' && p.session.term === 2),
      'all peers attached after graceful retire',
    );

    const finalSnap = await getDoc(doc(followerA.session.db, 'items/order'));
    expect(finalSnap.data()).toEqual({ step: 'third' });

    // Post-handover write triggers followerB's resubscribed listener.
    await setDoc(doc(followerA.session.db, 'items/order'), { step: 'after-retire' });
    await waitFor(() => observed.includes('after-retire'), 'listener sees post-retire write');
    unsub();

    // FollowerA's Auth session and tenantId survived handover into Security Rules.
    expect(authA.tenantId).toBe('tenant-alpha');
    expect(authA.currentUser?.uid).toBe(cred.user.uid);
    await setDoc(doc(followerA.session.db, 'tenants/tenant-alpha/docs/after'), { ok: true });
    let wrongTenantCode: string | undefined;
    try {
      await setDoc(doc(followerA.session.db, 'tenants/tenant-beta/docs/nope'), { ok: false });
    } catch (err) {
      wrongTenantCode = errorCodeOf(err);
    }
    expect(wrongTenantCode).toBe('permission-denied');
  });

  test('abrupt leader crash preserves committed writes & rules, rejects in-flight Firestore, resends RTDB set, and flushes held ops', async () => {
    const name = 'abrupt-crash';
    const bus = createFakeBroadcastBus();
    const locks = createFakeLockManager();
    const base = createMemoryBackend();
    const p1 = spawnPeer({ name, id: 'p1', bus, locks, baseBackend: base, retireTimeoutMs: 50 });
    const p2 = spawnPeer({ name, id: 'p2', bus, locks, baseBackend: base, retireTimeoutMs: 50 });
    const p3 = spawnPeer({ name, id: 'p3', bus, locks, baseBackend: base, retireTimeoutMs: 50 });
    await Promise.all([p1.session.ready, p2.session.ready, p3.session.ready]);

    const leader = [p1, p2, p3].find((p) => p.session.role === 'leader')!;
    const [followerA, followerB] = [p1, p2, p3].filter((p) => p !== leader) as [Peer, Peer];
    const deadLeaderId = leader.session.leaderId!;

    // Deploy Firestore and RTDB rules, then confirm invalid rules do not overwrite them.
    expect((await setFirestoreRules(leader.session.db, GUARDED_FIRESTORE_RULES)).ok).toBe(true);
    expect((await setFirestoreRules(leader.session.db, 'rules_version = broken {{{')).ok).toBe(false);
    expect((await setDatabaseRules(leader.session.db, GUARDED_RTDB_RULES)).ok).toBe(true);
    expect((await setDatabaseRules(leader.session.db, { rules: { '.read': 'auth.(' } })).ok).toBe(false);

    // Commit durable writes before the crash.
    await setDoc(doc(followerA.session.db, 'items/committed'), { seq: 1 });
    const rtdbA = rtdbGetDatabase(followerA.session.db);
    await rtdbSet(rtdbRef(rtdbA, 'items/committed'), 'kept');

    // Simulate the leader freezing/dying: silence its channel and cut off its backend.
    leader.channel.isolate();
    leader.storage.cutOff();

    // Send an in-flight Firestore write and an in-flight RTDB set while followerA
    // still believes leader 1 is alive (they are posted on the channel and never acked).
    const inFlightFs = setDoc(doc(followerA.session.db, 'items/inflight'), { v: 1 }).then(
      () => 'ok',
      (err: unknown) => errorCodeOf(err) ?? 'error',
    );
    const inFlightRtdb = rtdbSet(rtdbRef(rtdbA, 'items/resent'), 'delivered');
    await flushMicrotasks(4);

    // Interrupt followers before releasing the lock so we can also queue a held op.
    bus.inject(leaderChannelName(name), {
      v: LEADER_PROTOCOL_VERSION,
      ns: LEADER_NAMESPACE,
      kind: 'leader-leaving',
      leaderId: deadLeaderId,
      epoch: mintLeaderEpoch(),
      term: 1,
    });
    await waitFor(() => followerA.session.connection === 'interrupted', 'followerA interrupted');
    expect(await inFlightFs).toBe('unavailable');

    // Queue a Firestore write while interrupted (unsent -> held for leader 2).
    const heldFs = setDoc(doc(followerA.session.db, 'items/held'), { v: 2 });

    // Browser releases the dead leader's Web Lock; next waiter boots at term 2.
    locks.forceRelease(leaderLockName(name));
    await waitFor(
      () =>
        followerA.session.connection === 'attached' &&
        followerB.session.connection === 'attached' &&
        followerA.session.term === 2 &&
        followerB.session.term === 2,
      'survivors attached at term 2',
    );

    await Promise.all([inFlightRtdb, heldFs]);

    expect((await getDoc(doc(followerB.session.db, 'items/committed'))).data()).toEqual({ seq: 1 });
    expect((await getDoc(doc(followerB.session.db, 'items/held'))).data()).toEqual({ v: 2 });
    const rtdbB = rtdbGetDatabase(followerB.session.db);
    expect((await rtdbGet(rtdbRef(rtdbB, 'items/committed'))).val()).toBe('kept');
    expect((await rtdbGet(rtdbRef(rtdbB, 'items/resent'))).val()).toBe('delivered');

    // Both Firestore and RTDB rules survived failover without failing open.
    let fsDenied: string | undefined;
    try {
      await setDoc(doc(followerB.session.db, 'docs/private'), { bad: true });
    } catch (err) {
      fsDenied = errorCodeOf(err);
    }
    expect(fsDenied).toBe('permission-denied');

    let rtdbDenied: string | undefined;
    try {
      await rtdbSet(rtdbRef(rtdbB, 'users/u1/note'), 'bad');
    } catch (err) {
      rtdbDenied = errorCodeOf(err);
    }
    expect(rtdbDenied).toBe('PERMISSION_DENIED');
  });

  test('rehydrates committed Firestore, RTDB, and rules from default IndexedDB backend (fake-indexeddb)', async () => {
    const prevIdb = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
    const prevKeyRange = Object.getOwnPropertyDescriptor(globalThis, 'IDBKeyRange');
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      writable: true,
      value: new IDBFactory(),
    });
    Object.defineProperty(globalThis, 'IDBKeyRange', {
      configurable: true,
      writable: true,
      value: IDBKeyRange,
    });

    try {
      const name = 'idb-failover';
      const bus = createFakeBroadcastBus();
      const locks = createFakeLockManager();
      let ch1!: FakeChannelHandle;
      const s1 = connectLeaderSandbox({
        name,
        clientId: 'idb-1',
        createChannel: (ch) => {
          ch1 = bus.open(ch);
          return ch1;
        },
        locks,
        pageLifecycle: null,
        retireTimeoutMs: 50,
      });
      const s2 = connectLeaderSandbox({
        name,
        clientId: 'idb-2',
        createChannel: (ch) => bus.open(ch),
        locks,
        pageLifecycle: null,
      });
      try {
        await Promise.all([s1.ready, s2.ready]);
        expect(s1.role).toBe('leader');
        expect(s2.role).toBe('follower');

        expect((await setFirestoreRules(s1.db, GUARDED_FIRESTORE_RULES)).ok).toBe(true);
        expect((await setDatabaseRules(s1.db, GUARDED_RTDB_RULES)).ok).toBe(true);
        await setDoc(doc(s2.db, 'items/durable'), { persisted: true });
        await rtdbSet(rtdbRef(rtdbGetDatabase(s2.db), 'items/durable'), 'yes');

        // Crash s1 without sending leader-leaving; s2 takes over via Web Lock release.
        ch1.isolate();
        locks.forceRelease(leaderLockName(name));
        await waitFor(() => s2.role === 'leader' && s2.connection === 'attached' && s2.term === 2, 's2 elected at term 2');

        expect((await getDoc(doc(s2.db, 'items/durable'))).data()).toEqual({ persisted: true });
        expect((await rtdbGet(rtdbRef(rtdbGetDatabase(s2.db), 'items/durable'))).val()).toBe('yes');
        let denied: string | undefined;
        try {
          await setDoc(doc(s2.db, 'docs/locked'), { nope: true });
        } catch (err) {
          denied = errorCodeOf(err);
        }
        expect(denied).toBe('permission-denied');
      } finally {
        await s2.dispose().catch(() => undefined);
        await s1.dispose().catch(() => undefined);
      }
    } finally {
      if (prevIdb !== undefined) Object.defineProperty(globalThis, 'indexedDB', prevIdb);
      else delete (globalThis as { indexedDB?: unknown }).indexedDB;
      if (prevKeyRange !== undefined) Object.defineProperty(globalThis, 'IDBKeyRange', prevKeyRange);
      else delete (globalThis as { IDBKeyRange?: unknown }).IDBKeyRange;
    }
  });
});
