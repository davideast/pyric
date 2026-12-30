import { describe, expect, it } from 'bun:test';
import { initializeSandbox } from 'pyric/sandbox';
import { createAppForSandbox } from '../../src/app/internal.js';
import { deleteApp } from '../../src/app/index.js';
import { getAuth, signInWithCustomToken } from '../../src/auth/index.js';
import { mintCustomTokenFor } from '../../src/auth/internal.js';
import {
  get,
  getAdminDatabase,
  getDatabase,
  increment,
  limitToFirst,
  onChildAdded,
  onChildChanged,
  onChildMoved,
  onChildRemoved,
  onValue,
  orderByChild,
  push,
  query,
  ref,
  remove,
  runTransaction,
  sandbox as rtdbSandbox,
  set,
  setPriority,
  setWithPriority,
  update,
} from '../../src/database/index.js';

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
};

describe('RTDB sandbox pending-write client isolation', () => {
  it('does not deliver a refused set to another client while preserving writer optimistic and rollback events', async () => {
    const sandbox = initializeSandbox();
    const adminDb = getAdminDatabase(sandbox);
    rtdbSandbox.setRules(adminDb, {
      rules: {
        seat: {
          '.read': true,
          '.write': 'data.val() == null || data.val() == auth.uid',
        },
      },
    });
    rtdbSandbox.setData(adminDb, { seat: 'ann' });

    const ann = getDatabase(sandbox.withAuth({ uid: 'ann' }));
    const ben = getDatabase(sandbox.withAuth({ uid: 'ben' }));
    const annSeen: unknown[] = [];
    const benSeen: unknown[] = [];
    const adminSeen: unknown[] = [];

    const unsubAnn = onValue(ref(ann, 'seat'), (snap) => annSeen.push(snap.val()));
    const unsubBen = onValue(ref(ben, 'seat'), (snap) => benSeen.push(snap.val()));
    const unsubAdmin = onValue(ref(adminDb, 'seat'), (snap) => adminSeen.push(snap.val()));

    expect(annSeen).toEqual(['ann']);
    expect(benSeen).toEqual(['ann']);
    expect(adminSeen).toEqual(['ann']);

    const writePromise = set(ref(ben, 'seat'), 'ben');

    // Synchronously before rules run: only the writer sees its optimistic write.
    expect(annSeen).toEqual(['ann']);
    expect(adminSeen).toEqual(['ann']);
    expect(benSeen).toEqual(['ann', 'ben']);

    await expect(writePromise).rejects.toThrow(/PERMISSION_DENIED/);
    await flushMicrotasks();

    // After refusal: other clients still saw zero extra events; writer rolled back.
    expect(annSeen).toEqual(['ann']);
    expect(adminSeen).toEqual(['ann']);
    expect(benSeen).toEqual(['ann', 'ben', 'ann']);

    unsubAnn();
    unsubBen();
    unsubAdmin();
  });

  it('isolates clients by client handle identity even when two clients share the same uid', async () => {
    const sandbox = initializeSandbox();
    const adminDb = getAdminDatabase(sandbox);
    rtdbSandbox.setRules(adminDb, {
      rules: {
        locked: { '.read': true, '.write': false },
        open: { '.read': true, '.write': true },
      },
    });
    rtdbSandbox.setData(adminDb, { locked: 'v0', open: 'v0' });

    // Two distinct withAuth handles for the same uid.
    const tab1 = getDatabase(sandbox.withAuth({ uid: 'ann' }));
    const tab2 = getDatabase(sandbox.withAuth({ uid: 'ann' }));
    const tab1Locked: unknown[] = [];
    const tab2Locked: unknown[] = [];
    const tab1Open: unknown[] = [];
    const tab2Open: unknown[] = [];

    const unsubs = [
      onValue(ref(tab1, 'locked'), (snap) => tab1Locked.push(snap.val())),
      onValue(ref(tab2, 'locked'), (snap) => tab2Locked.push(snap.val())),
      onValue(ref(tab1, 'open'), (snap) => tab1Open.push(snap.val())),
      onValue(ref(tab2, 'open'), (snap) => tab2Open.push(snap.val())),
    ];

    const deniedWrite = set(ref(tab2, 'locked'), 'bad');
    expect(tab1Locked).toEqual(['v0']);
    expect(tab2Locked).toEqual(['v0', 'bad']);
    await expect(deniedWrite).rejects.toThrow(/PERMISSION_DENIED/);
    await flushMicrotasks();
    expect(tab1Locked).toEqual(['v0']);
    expect(tab2Locked).toEqual(['v0', 'bad', 'v0']);

    const acceptedWrite = set(ref(tab2, 'open'), 'v1');
    expect(tab1Open).toEqual(['v0']);
    expect(tab2Open).toEqual(['v0', 'v1']);
    await acceptedWrite;
    await flushMicrotasks();
    expect(tab1Open).toEqual(['v0', 'v1']);
    expect(tab2Open).toEqual(['v0', 'v1']);

    for (const unsub of unsubs) unsub();

    // Two distinct FirebaseApp instances signed in as the same uid.
    const app1 = createAppForSandbox(sandbox, { projectId: 'same-uid-apps' }, `tab1-${Math.random()}`);
    const app2 = createAppForSandbox(sandbox, { projectId: 'same-uid-apps' }, `tab2-${Math.random()}`);
    try {
      const auth1 = getAuth(app1);
      const auth2 = getAuth(app2);
      await signInWithCustomToken(auth1, mintCustomTokenFor(auth1, 'ann'));
      await signInWithCustomToken(auth2, mintCustomTokenFor(auth2, 'ann'));
      const db1 = getDatabase(app1);
      const db2 = getDatabase(app2);
      const seen1: unknown[] = [];
      const seen2: unknown[] = [];
      const off1 = onValue(ref(db1, 'locked'), (snap) => seen1.push(snap.val()));
      const off2 = onValue(ref(db2, 'locked'), (snap) => seen2.push(snap.val()));

      const p = set(ref(db2, 'locked'), 'nope');
      expect(seen1).toEqual(['v0']);
      expect(seen2).toEqual(['v0', 'nope']);
      await expect(p).rejects.toThrow(/PERMISSION_DENIED/);
      expect(seen1).toEqual(['v0']);
      expect(seen2).toEqual(['v0', 'nope', 'v0']);
      off1();
      off2();
    } finally {
      await deleteApp(app1);
      await deleteApp(app2);
    }
  });

  it('isolates refused and accepted set, update, remove, push, setWithPriority, and setPriority for value listeners', async () => {
    const sandbox = initializeSandbox();
    const adminDb = getAdminDatabase(sandbox);
    rtdbSandbox.setRules(adminDb, {
      rules: {
        denied: { '.read': true, '.write': false },
        allowed: { '.read': true, '.write': true },
      },
    });
    rtdbSandbox.setData(adminDb, {
      denied: { a: 1, b: 2 },
      allowed: { a: 1, b: 2 },
    });

    const writer = getDatabase(sandbox.withAuth({ uid: 'writer' }));
    const peerSameUid = getDatabase(sandbox.withAuth({ uid: 'writer' }));
    const peerOtherUid = getDatabase(sandbox.withAuth({ uid: 'other' }));

    const deniedWriter: unknown[] = [];
    const deniedSame: unknown[] = [];
    const deniedOther: unknown[] = [];
    const allowedWriter: unknown[] = [];
    const allowedSame: unknown[] = [];
    const allowedOther: unknown[] = [];

    const unsubs = [
      onValue(ref(writer, 'denied'), (s) => deniedWriter.push(s.exportVal())),
      onValue(ref(peerSameUid, 'denied'), (s) => deniedSame.push(s.exportVal())),
      onValue(ref(peerOtherUid, 'denied'), (s) => deniedOther.push(s.exportVal())),
      onValue(ref(writer, 'allowed'), (s) => allowedWriter.push(s.exportVal())),
      onValue(ref(peerSameUid, 'allowed'), (s) => allowedSame.push(s.exportVal())),
      onValue(ref(peerOtherUid, 'allowed'), (s) => allowedOther.push(s.exportVal())),
    ];

    // Refused update, remove, setWithPriority, setPriority, push
    await expect(update(ref(writer, 'denied'), { a: 99 })).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(remove(ref(writer, 'denied/b'))).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(setWithPriority(ref(writer, 'denied/a'), 50, 7)).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(setPriority(ref(writer, 'denied/a'), 9)).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(Promise.resolve(push(ref(writer, 'denied'), 'pushed'))).rejects.toThrow(/PERMISSION_DENIED/);

    expect(deniedSame).toEqual([{ a: 1, b: 2 }]);
    expect(deniedOther).toEqual([{ a: 1, b: 2 }]);
    // Writer saw optimistic + rollback for each refused write, ending back at { a: 1, b: 2 }.
    expect(deniedWriter.length).toBe(1 + 5 * 2);
    expect(deniedWriter.at(-1)).toEqual({ a: 1, b: 2 });

    // Accepted update, remove, setWithPriority, setPriority, push
    const pUpdate = update(ref(writer, 'allowed'), { a: 10 });
    expect(allowedSame).toHaveLength(1);
    expect(allowedOther).toHaveLength(1);
    expect(allowedWriter.at(-1)).toEqual({ a: 10, b: 2 });
    await pUpdate;
    expect(allowedSame.at(-1)).toEqual({ a: 10, b: 2 });
    expect(allowedOther.at(-1)).toEqual({ a: 10, b: 2 });
    expect(allowedWriter).toHaveLength(2);
    expect(allowedSame).toHaveLength(2);
    expect(allowedOther).toHaveLength(2);

    await remove(ref(writer, 'allowed/b'));
    await setWithPriority(ref(writer, 'allowed/a'), 20, 5);
    await setPriority(ref(writer, 'allowed/a'), 3);
    const pushedRef = push(ref(writer, 'allowed'), 'hello');
    await pushedRef;
    const pushedKey = pushedRef.key!;

    const expectedFinal = {
      [pushedKey]: 'hello',
      a: { '.value': 20, '.priority': 3 },
    };
    expect(allowedWriter).toHaveLength(6);
    expect(allowedSame).toHaveLength(6);
    expect(allowedOther).toHaveLength(6);
    expect(allowedWriter.at(-1)).toEqual(expectedFinal);
    expect(allowedSame.at(-1)).toEqual(expectedFinal);
    expect(allowedOther.at(-1)).toEqual(expectedFinal);

    for (const unsub of unsubs) unsub();
  });

  it('isolates onChildAdded, onChildChanged, onChildRemoved, and onChildMoved for refused and accepted writes', async () => {
    const sandbox = initializeSandbox();
    const adminDb = getAdminDatabase(sandbox);
    rtdbSandbox.setRules(adminDb, {
      rules: {
        denied: { '.read': true, '.write': false },
        allowed: { '.read': true, '.write': true },
      },
    });
    rtdbSandbox.setData(adminDb, {
      denied: { a: 1 },
      allowed: { a: 1 },
    });

    const writer = getDatabase(sandbox.withAuth({ uid: 'writer' }));
    const peerSameUid = getDatabase(sandbox.withAuth({ uid: 'writer' }));
    const peerOtherUid = getDatabase(sandbox.withAuth({ uid: 'other' }));

    const attachChildLog = (db: ReturnType<typeof getDatabase>, path: string) => {
      const log: string[] = [];
      const r = ref(db, path);
      const unsubs = [
        onChildAdded(r, (s) => log.push(`added:${s.key}=${JSON.stringify(s.val())}`)),
        onChildChanged(r, (s) => log.push(`changed:${s.key}=${JSON.stringify(s.val())}@${String(s.priority)}`)),
        onChildRemoved(r, (s) => log.push(`removed:${s.key}=${JSON.stringify(s.val())}@${String(s.priority)}`)),
        onChildMoved(r, (s) => log.push(`moved:${s.key}@${String(s.priority)}`)),
      ];
      return { log, stop: () => unsubs.forEach((u) => u()) };
    };

    const wDenied = attachChildLog(writer, 'denied');
    const sDenied = attachChildLog(peerSameUid, 'denied');
    const oDenied = attachChildLog(peerOtherUid, 'denied');

    // Refused add, change, priority move, and remove
    await expect(setWithPriority(ref(writer, 'denied/b'), 2, 5)).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(update(ref(writer, 'denied'), { a: 9 })).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(setPriority(ref(writer, 'denied/a'), 4)).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(remove(ref(writer, 'denied/a'))).rejects.toThrow(/PERMISSION_DENIED/);

    expect(sDenied.log).toEqual(['added:a=1']);
    expect(oDenied.log).toEqual(['added:a=1']);
    expect(wDenied.log).toEqual([
      'added:a=1',
      'added:b=2',
      'removed:b=2@5',
      'changed:a=9@null',
      'changed:a=1@null',
      'moved:a@4',
      'changed:a=1@4',
      'moved:a@null',
      'changed:a=1@null',
      'removed:a=1@null',
      'added:a=1',
    ]);

    wDenied.stop();
    sDenied.stop();
    oDenied.stop();

    const wAllowed = attachChildLog(writer, 'allowed');
    const sAllowed = attachChildLog(peerSameUid, 'allowed');
    const oAllowed = attachChildLog(peerOtherUid, 'allowed');

    const addPromise = set(ref(writer, 'allowed/b'), 2);
    expect(wAllowed.log).toEqual(['added:a=1', 'added:b=2']);
    expect(sAllowed.log).toEqual(['added:a=1']);
    expect(oAllowed.log).toEqual(['added:a=1']);
    await addPromise;
    expect(wAllowed.log).toEqual(['added:a=1', 'added:b=2']);
    expect(sAllowed.log).toEqual(['added:a=1', 'added:b=2']);
    expect(oAllowed.log).toEqual(['added:a=1', 'added:b=2']);

    await update(ref(writer, 'allowed'), { a: 10 });
    await setPriority(ref(writer, 'allowed/a'), 7);
    await remove(ref(writer, 'allowed/b'));

    const expectedAllowed = [
      'added:a=1',
      'added:b=2',
      'changed:a=10@null',
      'moved:a@7',
      'changed:a=10@7',
      'removed:b=2@null',
    ];
    expect(wAllowed.log).toEqual(expectedAllowed);
    expect(sAllowed.log).toEqual(expectedAllowed);
    expect(oAllowed.log).toEqual(expectedAllowed);

    wAllowed.stop();
    sAllowed.stop();
    oAllowed.stop();
  });

  it('isolates limited query two-phase eviction across clients on refused and accepted writes', async () => {
    const sandbox = initializeSandbox();
    const adminDb = getAdminDatabase(sandbox);
    rtdbSandbox.setRules(adminDb, {
      rules: {
        deniedQ: { '.read': true, '.write': false, '.indexOn': ['score'] },
        allowedQ: { '.read': true, '.write': true, '.indexOn': ['score'] },
      },
    });
    const seed = { a: { score: 1 }, b: { score: 2 }, c: { score: 5 } };
    rtdbSandbox.setData(adminDb, { deniedQ: seed, allowedQ: seed });

    const writer = getDatabase(sandbox.withAuth({ uid: 'writer' }));
    const peer = getDatabase(sandbox.withAuth({ uid: 'peer' }));

    const watch = (db: ReturnType<typeof getDatabase>, path: string) => {
      const events: string[] = [];
      const q = query(ref(db, path), orderByChild('score'), limitToFirst(2));
      const unsubs = [
        onChildAdded(q, (s) => events.push(`add:${s.key}`)),
        onChildChanged(q, (s) => events.push(`chg:${s.key}=${(s.val() as { score: number }).score}`)),
        onChildRemoved(q, (s) => events.push(`rem:${s.key}`)),
      ];
      return { events, stop: () => unsubs.forEach((u) => u()) };
    };

    const wDenied = watch(writer, 'deniedQ');
    const pDenied = watch(peer, 'deniedQ');
    await expect(set(ref(writer, 'deniedQ/b/score'), 10)).rejects.toThrow(/PERMISSION_DENIED/);
    expect(pDenied.events).toEqual(['add:a', 'add:b']);
    expect(wDenied.events).toEqual(['add:a', 'add:b', 'chg:b=10', 'rem:b', 'add:c', 'rem:c', 'add:b']);
    wDenied.stop();
    pDenied.stop();

    const wAllowed = watch(writer, 'allowedQ');
    const pAllowed = watch(peer, 'allowedQ');
    const p = set(ref(writer, 'allowedQ/b/score'), 10);
    expect(wAllowed.events).toEqual(['add:a', 'add:b', 'chg:b=10', 'rem:b', 'add:c']);
    expect(pAllowed.events).toEqual(['add:a', 'add:b']);
    await p;
    expect(wAllowed.events).toEqual(['add:a', 'add:b', 'chg:b=10', 'rem:b', 'add:c']);
    expect(pAllowed.events).toEqual(['add:a', 'add:b', 'chg:b=10', 'rem:b', 'add:c']);
    wAllowed.stop();
    pAllowed.stop();
  });

  it('does not leak pending writes to other clients when an unrelated server write or transaction commits', async () => {
    const sandbox = initializeSandbox();
    const adminDb = getAdminDatabase(sandbox);
    rtdbSandbox.setRules(adminDb, {
      rules: {
        game: {
          '.read': true,
          seat: { '.write': 'data.val() == null || data.val() == auth.uid' },
          other: { '.write': true },
          counter: { '.write': true },
        },
      },
    });
    rtdbSandbox.setData(adminDb, {
      game: { seat: 'ann', other: 'init', counter: 0 },
    });

    const ann = getDatabase(sandbox.withAuth({ uid: 'ann' }));
    const ben = getDatabase(sandbox.withAuth({ uid: 'ben' }));
    const annGame: unknown[] = [];
    const benGame: unknown[] = [];

    const offAnn = onValue(ref(ann, 'game'), (s) => annGame.push(s.val()));
    const offBen = onValue(ref(ben, 'game'), (s) => benGame.push(s.val()));

    // Ben initiates a pending write that will be refused.
    const benDenied = set(ref(ben, 'game/seat'), 'ben');
    expect(annGame).toEqual([{ seat: 'ann', other: 'init', counter: 0 }]);
    expect(benGame).toEqual([
      { seat: 'ann', other: 'init', counter: 0 },
      { seat: 'ben', other: 'init', counter: 0 },
    ]);

    // While Ben's write is still pending, an admin write AND Ann's transaction commit.
    await set(ref(adminDb, 'game/other'), 'admin-update');
    const tx = await runTransaction(ref(ann, 'game/counter'), (cur) => ((cur as number | null) ?? 0) + 1);
    expect(tx.committed).toBe(true);
    await expect(benDenied).rejects.toThrow(/PERMISSION_DENIED/);

    // Ann must never have observed seat: 'ben' in any event.
    for (const snapVal of annGame) {
      expect((snapVal as { seat: string }).seat).toBe('ann');
    }
    expect(annGame.at(-1)).toEqual({ seat: 'ann', other: 'admin-update', counter: 1 });
    expect(benGame.at(-1)).toEqual({ seat: 'ann', other: 'admin-update', counter: 1 });

    offAnn();
    offBen();
  });

  it('keeps concurrent pending writes from two clients isolated until each commits', async () => {
    const sandbox = initializeSandbox();
    const adminDb = getAdminDatabase(sandbox);
    rtdbSandbox.setRules(adminDb, {
      rules: { counter: { '.read': true, '.write': true } },
    });
    rtdbSandbox.setData(adminDb, { counter: 0 });

    const clientA = getDatabase(sandbox.withAuth({ uid: 'a' }));
    const clientB = getDatabase(sandbox.withAuth({ uid: 'b' }));
    const seenA: unknown[] = [];
    const seenB: unknown[] = [];
    const offA = onValue(ref(clientA, 'counter'), (s) => seenA.push(s.val()));
    const offB = onValue(ref(clientB, 'counter'), (s) => seenB.push(s.val()));

    const writeA = set(ref(clientA, 'counter'), increment(2));
    expect(seenA).toEqual([0, 2]);
    expect(seenB).toEqual([0]);

    const writeB = set(ref(clientB, 'counter'), increment(3));
    expect(seenA).toEqual([0, 2]);
    expect(seenB).toEqual([0, 3]);

    await Promise.all([writeA, writeB]);
    expect(seenA).toEqual([0, 2, 5]);
    expect(seenB).toEqual([0, 3, 5]);

    offA();
    offB();
  });

  it('isolates newly attached listeners, reads, and transactions from another client pending write', async () => {
    const sandbox = initializeSandbox();
    const adminDb = getAdminDatabase(sandbox);
    rtdbSandbox.setRules(adminDb, {
      rules: {
        seat: {
          '.read': true,
          '.write': 'data.val() == null || data.val() == auth.uid',
        },
        open: { '.read': true, '.write': true },
      },
    });
    rtdbSandbox.setData(adminDb, { seat: 'ann', open: 1 });

    const ann = getDatabase(sandbox.withAuth({ uid: 'ann' }));
    const ben = getDatabase(sandbox.withAuth({ uid: 'ben' }));

    const benPending = set(ref(ben, 'seat'), 'ben');

    // Synchronously while Ben's write is pending:
    const annLate: unknown[] = [];
    const benLate: unknown[] = [];
    const offAnnLate = onValue(ref(ann, 'seat'), (s) => annLate.push(s.val()));
    const offBenLate = onValue(ref(ben, 'seat'), (s) => benLate.push(s.val()));
    expect(annLate).toEqual(['ann']);
    expect(benLate).toEqual(['ben']);

    const annGetSnap = await get(ref(ann, 'seat'));
    expect(annGetSnap.val()).toBe('ann');
    await expect(benPending).rejects.toThrow(/PERMISSION_DENIED/);
    expect(annLate).toEqual(['ann']);
    expect(benLate).toEqual(['ben', 'ann']);

    // Denied transaction by Ben emits nothing to Ann; accepted transaction emits once.
    const annOpen: unknown[] = [];
    const offAnnOpen = onValue(ref(ann, 'open'), (s) => annOpen.push(s.val()));
    await expect(runTransaction(ref(ben, 'seat'), () => 'ben')).rejects.toThrow('permission_denied');
    expect(annLate).toEqual(['ann']);

    const openTx = await runTransaction(ref(ben, 'open'), (cur) => ((cur as number | null) ?? 0) + 1);
    expect(openTx.committed).toBe(true);
    expect(annOpen).toEqual([1, 2]);

    offAnnLate();
    offBenLate();
    offAnnOpen();
  });

  it('reconciles a writer read-suppressed listener after rollback when another write updated the path', async () => {
    const sandbox = initializeSandbox();
    const adminDb = getAdminDatabase(sandbox);
    rtdbSandbox.setRules(adminDb, {
      rules: {
        gate: { '.read': true, '.write': false },
        secret: { '.read': "root.child('gate').val() == true", '.write': true },
      },
    });
    rtdbSandbox.setData(adminDb, { gate: true, secret: 'v1' });

    const ann = getDatabase(sandbox.withAuth({ uid: 'ann' }));
    const ben = getDatabase(sandbox.withAuth({ uid: 'ben' }));
    const annSecret: unknown[] = [];
    const benSecret: unknown[] = [];
    const cancellations: Error[] = [];

    const offAnn = onValue(ref(ann, 'secret'), (s) => annSecret.push(s.val()), (e) => cancellations.push(e));
    const offBen = onValue(ref(ben, 'secret'), (s) => benSecret.push(s.val()), (e) => cancellations.push(e));

    // Ben's denied write optimistically flips gate to false, suppressing Ben's read on secret.
    const benDenied = set(ref(ben, 'gate'), false);
    // Admin updates secret while Ben's write is still pending.
    await set(ref(adminDb, 'secret'), 'v2');
    expect(annSecret).toEqual(['v1', 'v2']);

    await expect(benDenied).rejects.toThrow(/PERMISSION_DENIED/);
    expect(cancellations).toEqual([]);
    expect(annSecret).toEqual(['v1', 'v2']);
    expect(benSecret).toEqual(['v1', 'v2']);

    offAnn();
    offBen();
  });
});
