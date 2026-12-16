/**
 * Unit tests for Auth user-pool sync (per-page sessions), atomic Firestore
 * batch/transaction groups, multi-service late-join `state` replies, and
 * per-page Cloud Storage isolation in `sandbox.enableTabSync()`.
 */

import 'fake-indexeddb/auto';
import { describe, expect, it } from 'bun:test';
import {
  createUserWithEmailAndPassword,
  getAuth,
  getIdTokenResult,
  sandbox as authSandbox,
  signInAnonymously,
  signInWithEmailAndPassword,
  updateProfile,
} from '../../src/auth/index.js';
import { get, getDatabase, ref, set } from '../../src/database/index.js';
import { setDefaultPolicy } from '../../src/database/sandbox-controls.js';
import {
  collection,
  doc,
  getDoc,
  getFirestore,
  onSnapshot,
  runTransaction,
  setDoc,
  Timestamp,
  writeBatch,
} from '../../src/firestore/index.js';
import { getInternalEnv } from '../../src/sandbox/internal/sandbox-impl.js';
import { initializeSandbox } from '../../src/sandbox/index.js';
import type { BroadcastChannelLike, TabSyncMessage } from '../../src/sandbox/tab-sync/protocol.js';
import { getBytes, ref as storageRef, uploadString } from '../../src/storage/index.js';
import { getAdminStorageSandbox } from '../../src/storage/internal.js';

class CloneTestHub {
  private endpoints: CloneEndpoint[] = [];
  readonly allMessages: Array<{ from: string; message: TabSyncMessage }> = [];

  createEndpoint(label: string): CloneEndpoint {
    const ep = new CloneEndpoint(this, label);
    this.endpoints.push(ep);
    return ep;
  }

  broadcast(sender: CloneEndpoint, message: unknown): void {
    this.allMessages.push({
      from: sender.label,
      message: structuredClone(message) as TabSyncMessage,
    });
    for (const ep of this.endpoints) {
      if (ep === sender) continue;
      ep.receive(structuredClone(message));
    }
  }

  remove(ep: CloneEndpoint): void {
    this.endpoints = this.endpoints.filter((entry) => entry !== ep);
  }
}

class CloneEndpoint implements BroadcastChannelLike {
  private listeners: Array<(ev: { data: unknown }) => void> = [];
  postedCount = 0;
  closed = false;

  constructor(
    private readonly hub: CloneTestHub,
    readonly label: string,
  ) {}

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
    for (const listener of [...this.listeners]) {
      listener({ data: message });
    }
  }
}

describe('sandbox.enableTabSync — Auth user pool, atomic Firestore groups & late join', () => {
  it('syncs Auth user pool across pages while keeping currentUser sessions strictly per page', async () => {
    const hub = new CloneTestHub();
    const sbA = initializeSandbox();
    const sbB = initializeSandbox();
    const epA = hub.createEndpoint('A');
    const epB = hub.createEndpoint('B');

    // Enable tab sync BEFORE getAuth() to verify lazy Auth store wiring too.
    sbA.enableTabSync({ channel: epA, originId: 'tab-A' });
    sbB.enableTabSync({ channel: epB, originId: 'tab-B' });

    const authA = getAuth(sbA);
    const authB = getAuth(sbB);
    const epBPostsBefore = epB.postedCount;

    // Tab A creates Alice (signing Tab A in as Alice) and creates Bob in the pool.
    const aliceCred = await createUserWithEmailAndPassword(authA, 'alice@example.com', 'alice-pass');
    const bobRecord = authSandbox.createUser(authA, {
      uid: 'bob-uid',
      email: 'bob@example.com',
      password: 'bob-password',
      displayName: 'Bob',
    });

    // Tab B received both accounts without echoing and stayed signed out.
    expect(epB.postedCount).toBe(epBPostsBefore);
    expect(authA.currentUser?.uid).toBe(aliceCred.user.uid);
    expect(authB.currentUser).toBeNull();
    expect(sbB.currentUser).toBeNull();

    // Tab B signs in as Bob independently — Tab A stays signed in as Alice.
    const bobCredB = await signInWithEmailAndPassword(authB, 'bob@example.com', 'bob-password');
    expect(bobCredB.user.uid).toBe(bobRecord.uid);
    expect(authB.currentUser?.email).toBe('bob@example.com');
    expect(authA.currentUser?.email).toBe('alice@example.com');

    // Tab A updates Bob's custom claims; Tab B observes the new claims on forced token refresh.
    authSandbox.updateUser(authA, bobRecord.uid, { customClaims: { role: 'moderator' } });
    const tokenResult = await getIdTokenResult(authB.currentUser!, true);
    expect(tokenResult.claims.role).toBe('moderator');

    // Profile updates and anonymous sign-ins propagate to the user pool without clobbering sessions.
    await updateProfile(authA.currentUser!, { displayName: 'Alice Updated' });
    expect(authSandbox.listUsers(authB).find((u) => u.uid === aliceCred.user.uid)?.displayName).toBe(
      'Alice Updated',
    );

    const sbAnon = initializeSandbox();
    sbAnon.enableTabSync({ channel: hub.createEndpoint('Anon'), originId: 'tab-Anon' });
    const anonCred = await signInAnonymously(getAuth(sbAnon));
    expect(authSandbox.listUsers(authB).some((u) => u.uid === anonCred.user.uid)).toBe(true);
    expect(authA.currentUser?.email).toBe('alice@example.com');
    expect(authB.currentUser?.email).toBe('bob@example.com');

    // Deleting a user in Tab A removes them from Tab B's pool without throwing on Tab B.
    authSandbox.deleteUser(authA, aliceCred.user.uid);
    expect(authSandbox.listUsers(authB).some((u) => u.uid === aliceCred.user.uid)).toBe(false);
    await expect(
      signInWithEmailAndPassword(authB, 'alice@example.com', 'alice-pass'),
    ).rejects.toThrow();
  });

  it('broadcasts Firestore writeBatch as one atomic firestore-group frame without half-applied snapshots', async () => {
    const hub = new CloneTestHub();
    const sbA = initializeSandbox();
    const sbB = initializeSandbox();
    const epA = hub.createEndpoint('A');
    const epB = hub.createEndpoint('B');

    sbA.enableTabSync({ channel: epA, originId: 'tab-A' });
    sbB.enableTabSync({ channel: epB, originId: 'tab-B' });

    const dbA = getFirestore(sbA);
    const dbB = getFirestore(sbB);

    await setDoc(doc(dbA, 'ledger/to-delete'), { amount: 50 });
    await setDoc(doc(dbA, 'ledger/to-update'), { amount: 100 });
    getInternalEnv(sbB).flushListeners();

    const deliveries: Array<Record<string, number>> = [];
    onSnapshot(collection(dbB, 'ledger'), (snap) => {
      const state: Record<string, number> = {};
      for (const d of snap.docs) {
        state[d.id] = (d.data() as { amount: number }).amount;
      }
      deliveries.push(state);
    });
    getInternalEnv(sbB).flushListeners();
    deliveries.length = 0;

    const msgStart = hub.allMessages.length;
    const epBPostsBefore = epB.postedCount;
    const batch = writeBatch(dbA);
    batch.set(doc(dbA, 'ledger/created'), { amount: 25 });
    batch.update(doc(dbA, 'ledger/to-update'), { amount: 125 });
    batch.delete(doc(dbA, 'ledger/to-delete'));
    await batch.commit();
    getInternalEnv(sbB).flushListeners();

    const sent = hub.allMessages.slice(msgStart);
    expect(sent).toHaveLength(1);
    const frame = sent[0]!.message;
    expect(frame.kind).toBe('firestore-group');
    if (frame.kind === 'firestore-group') {
      expect(frame.groupId).toMatch(/^batch-/);
      expect(frame.groupKind).toBe('batch');
      expect(frame.events).toHaveLength(3);
    }

    // Collection listener on B fired ONCE with the complete post-batch state (zero half-applied fires).
    expect(deliveries).toEqual([{ created: 25, 'to-update': 125 }]);
    expect(epB.postedCount).toBe(epBPostsBefore);
    expect(sbB.history().filter((e) => e.kind === 'write')).toEqual([]);
  });

  it('broadcasts Firestore runTransaction as one atomic firestore-group frame and revives Timestamps', async () => {
    const hub = new CloneTestHub();
    const sbA = initializeSandbox();
    const sbB = initializeSandbox();
    const epA = hub.createEndpoint('A');
    const epB = hub.createEndpoint('B');

    sbA.enableTabSync({ channel: epA, originId: 'tab-A' });
    sbB.enableTabSync({ channel: epB, originId: 'tab-B' });

    const dbA = getFirestore(sbA);
    const dbB = getFirestore(sbB);

    await setDoc(doc(dbA, 'accounts/from'), { balance: 100 });
    await setDoc(doc(dbA, 'accounts/to'), { balance: 20 });
    getInternalEnv(sbB).flushListeners();

    const deliveries: Array<Record<string, number>> = [];
    onSnapshot(collection(dbB, 'accounts'), (snap) => {
      const balances: Record<string, number> = {};
      for (const d of snap.docs) {
        balances[d.id] = (d.data() as { balance: number }).balance;
      }
      deliveries.push(balances);
    });
    getInternalEnv(sbB).flushListeners();
    deliveries.length = 0;

    const stamped = Timestamp.fromMillis(1_700_000_000_000);
    const msgStart = hub.allMessages.length;
    await runTransaction(dbA, async (tx) => {
      const fromSnap = await tx.get(doc(dbA, 'accounts/from'));
      const toSnap = await tx.get(doc(dbA, 'accounts/to'));
      tx.update(doc(dbA, 'accounts/from'), { balance: (fromSnap.data()!.balance as number) - 30, updatedAt: stamped });
      tx.update(doc(dbA, 'accounts/to'), { balance: (toSnap.data()!.balance as number) + 30, updatedAt: stamped });
    });
    getInternalEnv(sbB).flushListeners();

    const sent = hub.allMessages.slice(msgStart);
    expect(sent).toHaveLength(1);
    const frame = sent[0]!.message;
    expect(frame.kind).toBe('firestore-group');
    if (frame.kind === 'firestore-group') {
      expect(frame.groupId).toMatch(/^tx-/);
      expect(frame.groupKind).toBe('transaction');
      expect(frame.events).toHaveLength(2);
    }

    // Conservation of balance: listener on B never saw a half-transferred state.
    expect(deliveries).toEqual([{ from: 70, to: 50 }]);
    const toOnB = await getDoc(doc(dbB, 'accounts/to'));
    expect(toOnB.data()!.updatedAt).toBeInstanceOf(Timestamp);
    expect((toOnB.data()!.updatedAt as Timestamp).toMillis()).toBe(1_700_000_000_000);
  });

  it('hydrates Firestore, default + named RTDB instances, and Auth user pool on late join without touching currentUser or replicating Storage', async () => {
    const hub = new CloneTestHub();
    const sbA = initializeSandbox();
    setDefaultPolicy(sbA, 'allow');
    const epA = hub.createEndpoint('A');
    sbA.enableTabSync({ channel: epA, originId: 'tab-A' });

    const fsA = getFirestore(sbA);
    const rtdbA = getDatabase(sbA);
    const namedRtdbA = getDatabase(sbA, 'https://extra.firebaseio.com');
    setDefaultPolicy(namedRtdbA, 'allow');
    const authA = getAuth(sbA);
    const storageA = getAdminStorageSandbox(sbA, { dbName: 'pyric-tabsync-storage-a' });

    await setDoc(doc(fsA, 'notes/n1'), { body: 'seeded', at: Timestamp.fromMillis(1_700_000_123_000) });
    await set(ref(rtdbA, 'presence/alice'), { online: true });
    await set(ref(namedRtdbA, 'audit/count'), 3);
    await createUserWithEmailAndPassword(authA, 'alice@example.com', 'secret123');
    authSandbox.createUser(authA, { uid: 'bob', email: 'bob@example.com', password: 'secret456' });
    const postsBeforeStorage = epA.postedCount;
    await uploadString(storageRef(storageA, 'private/file.txt'), 'local-only-bytes');
    // Cloud Storage writes never broadcast over BroadcastChannel.
    expect(epA.postedCount).toBe(postsBeforeStorage);

    // Late-joining Tab C carries a pre-existing local session identity that must not be clobbered.
    const sbC = initializeSandbox();
    setDefaultPolicy(sbC, 'allow');
    sbC.currentUser = { uid: 'local-viewer' };
    const epC = hub.createEndpoint('C');
    const msgStart = hub.allMessages.length;
    sbC.enableTabSync({ channel: epC, originId: 'tab-C' });

    const stateMsg = hub.allMessages
      .slice(msgStart)
      .map((entry) => entry.message)
      .find((m) => m.kind === 'state');
    expect(stateMsg?.kind).toBe('state');
    if (stateMsg?.kind === 'state') {
      expect(stateMsg.firestore).toBeDefined();
      expect(stateMsg.database).toBeDefined();
      expect(stateMsg.authUsers).toBeDefined();
      expect(Object.keys(stateMsg.snapshot.services)).toEqual([]);
    }

    // Firestore, default RTDB, named RTDB, and Auth user pool hydrated cleanly.
    const noteOnC = await getDoc(doc(getFirestore(sbC), 'notes/n1'));
    expect(noteOnC.data()?.body).toBe('seeded');
    expect(noteOnC.data()?.at).toBeInstanceOf(Timestamp);
    expect((await get(ref(getDatabase(sbC), 'presence/alice'))).val()).toEqual({ online: true });
    const namedRtdbC = getDatabase(sbC, 'https://extra.firebaseio.com');
    setDefaultPolicy(namedRtdbC, 'allow');
    expect((await get(ref(namedRtdbC, 'audit/count'))).val()).toBe(3);

    // Active session on C was NOT clobbered by A's signed-in Alice session.
    expect(sbC.currentUser?.uid).toBe('local-viewer');
    // Users from A's pool are available to sign in on C.
    const authC = getAuth(sbC);
    const bobSignIn = await signInWithEmailAndPassword(authC, 'bob@example.com', 'secret456');
    expect(bobSignIn.user.uid).toBe('bob');
    expect(authA.currentUser?.email).toBe('alice@example.com');

    // Cloud Storage stays strictly per page.
    const storageC = getAdminStorageSandbox(sbC, { dbName: 'pyric-tabsync-storage-c' });
    await expect(getBytes(storageRef(storageC, 'private/file.txt'))).rejects.toThrow();

    // No echo broadcast on C during hydration (only initial `hello`, plus sign-in lastLoginAt bump).
    const beforeSignInMessages = hub.allMessages
      .slice(msgStart)
      .filter((entry) => entry.from === 'C');
    expect(beforeSignInMessages[0]?.message.kind).toBe('hello');
  });

  it('syncs seedUsers and clearUsers without clobbering peer sessions, and preserves existing local user pools on late join', async () => {
    const hub = new CloneTestHub();
    const sbA = initializeSandbox();
    const sbB = initializeSandbox();
    sbA.enableTabSync({ channel: hub.createEndpoint('A'), originId: 'tab-A' });
    sbB.enableTabSync({ channel: hub.createEndpoint('B'), originId: 'tab-B' });

    const authA = getAuth(sbA);
    const authB = getAuth(sbB);

    authSandbox.seedUsers(authA, [
      { uid: 'u1', email: 'u1@example.com', password: 'password-1' },
      { uid: 'u2', email: 'u2@example.com', password: 'password-2' },
    ]);
    await signInWithEmailAndPassword(authB, 'u1@example.com', 'password-1');
    expect(authB.currentUser?.uid).toBe('u1');

    // Late-joining peer D with its own existing local Auth user pool is NOT clobbered.
    const sbD = initializeSandbox();
    const authD = getAuth(sbD);
    authSandbox.createUser(authD, { uid: 'local-d', email: 'local@example.com', password: 'password-d' });
    sbD.enableTabSync({ channel: hub.createEndpoint('D'), originId: 'tab-D' });
    expect(authSandbox.listUsers(authD).map((u) => u.uid)).toEqual(['local-d']);

    // clearUsers in A clears B's user pool while leaving B's active session intact until refresh.
    authSandbox.clearUsers(authA);
    expect(authSandbox.listUsers(authB)).toEqual([]);
    expect(authB.currentUser?.uid).toBe('u1');
  });
});
