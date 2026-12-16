/**
 * Unit tests for Realtime Database cross-tab sync (`sandbox.enableTabSync()`):
 * `set`, `update` (shallow + atomic multi-path with sentinels), `remove`,
 * `push`, `runTransaction`, `setWithPriority`, `setPriority`, named instances,
 * read-rules enforcement, echo suppression, and late-join `state` hydration.
 */

import { describe, expect, it } from 'bun:test';
import {
  get,
  getAdminDatabase,
  getDatabase,
  increment,
  onChildAdded,
  onChildChanged,
  onChildMoved,
  onChildRemoved,
  onValue,
  push,
  ref,
  remove,
  runTransaction,
  serverTimestamp,
  set,
  setPriority,
  setWithPriority,
  update,
} from '../../src/database/index.js';
import {
  setDefaultPolicy,
  setRules as setRtdbRules,
  snapshotState as snapshotRtdbState,
} from '../../src/database/sandbox-controls.js';
import { initializeSandbox } from '../../src/sandbox/index.js';
import type { BroadcastChannelLike, TabSyncMessage } from '../../src/sandbox/tab-sync/protocol.js';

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

function makeOpenRtdbSandbox() {
  const sandbox = initializeSandbox();
  setDefaultPolicy(sandbox, 'allow');
  return sandbox;
}

describe('sandbox.enableTabSync — Realtime Database', () => {
  it('syncs set across peers, fires onValue + onChildAdded/onChildChanged, and suppresses echoes', async () => {
    const hub = new CloneTestHub();
    const sbA = makeOpenRtdbSandbox();
    const sbB = makeOpenRtdbSandbox();
    const epA = hub.createEndpoint('A');
    const epB = hub.createEndpoint('B');

    sbA.enableTabSync({ channel: epA, originId: 'tab-A' });
    sbB.enableTabSync({ channel: epB, originId: 'tab-B' });

    const dbA = getDatabase(sbA);
    const dbB = getDatabase(sbB);

    const values: unknown[] = [];
    const added: Array<[string | null, unknown]> = [];
    const changed: Array<[string | null, unknown]> = [];
    onValue(ref(dbB, 'messages'), (snap) => values.push(snap.val()));
    onChildAdded(ref(dbB, 'messages'), (snap) => added.push([snap.key, snap.val()]));
    onChildChanged(ref(dbB, 'messages'), (snap) => changed.push([snap.key, snap.val()]));

    const epBPostsBefore = epB.postedCount;

    await set(ref(dbA, 'messages/m1'), { text: 'hello' });
    await set(ref(dbA, 'messages/m1'), { text: 'updated' });

    expect(values).toEqual([null, { m1: { text: 'hello' } }, { m1: { text: 'updated' } }]);
    expect(added).toEqual([['m1', { text: 'hello' }]]);
    expect(changed).toEqual([['m1', { text: 'updated' }]]);

    // Echo suppression: B posted nothing back and recorded zero local commit events.
    expect(epB.postedCount).toBe(epBPostsBefore);
    expect(sbB.history().filter((e) => e.kind === 'commit')).toEqual([]);
  });

  it('syncs atomic multi-path update with serverTimestamp and increment as one grouped commit', async () => {
    const hub = new CloneTestHub();
    const sbA = makeOpenRtdbSandbox();
    const sbB = makeOpenRtdbSandbox();
    const epA = hub.createEndpoint('A');
    const epB = hub.createEndpoint('B');

    sbA.enableTabSync({ channel: epA, originId: 'tab-A' });
    sbB.enableTabSync({ channel: epB, originId: 'tab-B' });

    const dbA = getDatabase(sbA);
    const dbB = getDatabase(sbB);

    await set(ref(dbA, 'unrelated/keep'), 'intact');
    await set(ref(dbA, 'counters/visits'), 10);

    const rootSnapshots: unknown[] = [];
    onValue(ref(dbB, '/'), (snap) => rootSnapshots.push(snap.val()));
    rootSnapshots.length = 0;

    const msgStart = hub.allMessages.length;
    await update(ref(dbA, '/'), {
      'users/alice/name': 'Alice',
      'counters/visits': increment(5),
      'meta/updatedAt': serverTimestamp(),
    });

    const sent = hub.allMessages.slice(msgStart);
    expect(sent).toHaveLength(1);
    const frame = sent[0]!.message;
    expect(frame.kind).toBe('rtdb-commit');
    if (frame.kind === 'rtdb-commit') {
      expect(frame.mutation.method).toBe('update');
      if (frame.mutation.method === 'update') {
        expect(frame.mutation.multiPath).toBe(true);
        expect(frame.mutation.groupId).toBeDefined();
        expect(frame.mutation.groupKind).toBe('batch');
      }
    }

    // Single atomic listener delivery on B sees all updated paths together and keeps unrelated data.
    expect(rootSnapshots).toHaveLength(1);
    const snapA = (await get(ref(dbA, '/'))).val() as Record<string, unknown>;
    const snapB = (await get(ref(dbB, '/'))).val() as Record<string, unknown>;
    expect(snapB).toEqual(snapA);
    expect((snapB.unrelated as Record<string, unknown>).keep).toBe('intact');
    expect((snapB.counters as Record<string, unknown>).visits).toBe(15);
    expect(typeof (snapB.meta as Record<string, unknown>).updatedAt).toBe('number');
  });

  it('syncs remove and push across peers and fires onChildRemoved and onChildAdded', async () => {
    const hub = new CloneTestHub();
    const sbA = makeOpenRtdbSandbox();
    const sbB = makeOpenRtdbSandbox();
    sbA.enableTabSync({ channel: hub.createEndpoint('A'), originId: 'tab-A' });
    sbB.enableTabSync({ channel: hub.createEndpoint('B'), originId: 'tab-B' });

    const dbA = getDatabase(sbA);
    const dbB = getDatabase(sbB);

    const addedKeys: Array<string | null> = [];
    const removedKeys: Array<string | null> = [];
    onChildAdded(ref(dbB, 'feed'), (snap) => addedKeys.push(snap.key));
    onChildRemoved(ref(dbB, 'feed'), (snap) => removedKeys.push(snap.key));

    const pushed = await push(ref(dbA, 'feed'), { title: 'first' });
    expect(pushed.key).toBeTruthy();
    expect(addedKeys).toEqual([pushed.key]);
    expect((await get(ref(dbB, `feed/${pushed.key}`))).val()).toEqual({ title: 'first' });

    await remove(ref(dbA, `feed/${pushed.key}`));
    expect(removedKeys).toEqual([pushed.key]);
    expect((await get(ref(dbB, `feed/${pushed.key}`))).val()).toBeNull();
  });

  it('syncs committed runTransaction and skips aborted transactions', async () => {
    const hub = new CloneTestHub();
    const sbA = makeOpenRtdbSandbox();
    const sbB = makeOpenRtdbSandbox();
    const epA = hub.createEndpoint('A');
    const epB = hub.createEndpoint('B');
    sbA.enableTabSync({ channel: epA, originId: 'tab-A' });
    sbB.enableTabSync({ channel: epB, originId: 'tab-B' });

    const dbA = getDatabase(sbA);
    const dbB = getDatabase(sbB);

    await set(ref(dbA, 'score'), 10);
    const res = await runTransaction(ref(dbA, 'score'), (cur) => ((cur as number | null) ?? 0) + 7);
    expect(res.committed).toBe(true);
    expect((await get(ref(dbB, 'score'))).val()).toBe(17);

    const postsBeforeAbort = epA.postedCount;
    const aborted = await runTransaction(ref(dbA, 'score'), () => undefined);
    expect(aborted.committed).toBe(false);
    expect(epA.postedCount).toBe(postsBeforeAbort);
  });

  it('syncs setWithPriority and setPriority and fires onChildMoved on peers', async () => {
    const hub = new CloneTestHub();
    const sbA = makeOpenRtdbSandbox();
    const sbB = makeOpenRtdbSandbox();
    sbA.enableTabSync({ channel: hub.createEndpoint('A'), originId: 'tab-A' });
    sbB.enableTabSync({ channel: hub.createEndpoint('B'), originId: 'tab-B' });

    const dbA = getDatabase(sbA);
    const dbB = getDatabase(sbB);

    const moved: Array<[string | null, string | null | undefined]> = [];
    onChildMoved(ref(dbB, 'tasks'), (snap, prevKey) => moved.push([snap.key, prevKey]));

    await setWithPriority(ref(dbA, 'tasks/a'), 'A', 10);
    await setWithPriority(ref(dbA, 'tasks/b'), 'B', 20);
    await setPriority(ref(dbA, 'tasks/b'), 5);

    expect(moved).toEqual([['b', null]]);
    expect(snapshotRtdbState(dbB, { includePriorities: true })).toEqual(
      snapshotRtdbState(dbA, { includePriorities: true }),
    );
  });

  it('isolates named RTDB instances while syncing each instance to its matching peer instance', async () => {
    const hub = new CloneTestHub();
    const sbA = makeOpenRtdbSandbox();
    const sbB = makeOpenRtdbSandbox();
    sbA.enableTabSync({ channel: hub.createEndpoint('A'), originId: 'tab-A' });
    sbB.enableTabSync({ channel: hub.createEndpoint('B'), originId: 'tab-B' });

    const defaultA = getDatabase(sbA);
    const defaultB = getDatabase(sbB);
    const analyticsA = getDatabase(sbA, 'https://analytics.firebaseio.com');
    const analyticsB = getDatabase(sbB, 'https://analytics.firebaseio.com');
    const chatA = getDatabase(sbA, 'https://chat.firebaseio.com');
    const chatB = getDatabase(sbB, 'https://chat.firebaseio.com');
    setDefaultPolicy(analyticsA, 'allow');
    setDefaultPolicy(analyticsB, 'allow');
    setDefaultPolicy(chatA, 'allow');
    setDefaultPolicy(chatB, 'allow');

    const analyticsSeen: unknown[] = [];
    const defaultSeen: unknown[] = [];
    onValue(ref(analyticsB, 'events/pageView'), (snap) => analyticsSeen.push(snap.val()));
    onValue(ref(defaultB, 'events/pageView'), (snap) => defaultSeen.push(snap.val()));

    await set(ref(analyticsA, 'events/pageView'), 42);
    await set(ref(chatA, 'rooms/r1'), { topic: 'general' });

    expect(analyticsSeen).toEqual([null, 42]);
    expect(defaultSeen).toEqual([null]);
    expect((await get(ref(defaultB, 'events/pageView'))).val()).toBeNull();
    expect((await get(ref(chatB, 'rooms/r1'))).val()).toEqual({ topic: 'general' });
    expect((await get(ref(analyticsB, 'rooms/r1'))).val()).toBeNull();
  });

  it('enforces read rules on receiving RTDB peer listeners', async () => {
    const hub = new CloneTestHub();
    const sbA = initializeSandbox();
    const sbB = initializeSandbox();
    const rules = {
      rules: {
        public: { '.read': true, '.write': true },
        secret: { '.read': false, '.write': true },
      },
    };
    setRtdbRules(sbA, rules);
    setRtdbRules(sbB, rules);

    sbA.enableTabSync({ channel: hub.createEndpoint('A'), originId: 'tab-A' });
    sbB.enableTabSync({ channel: hub.createEndpoint('B'), originId: 'tab-B' });

    const dbA = getDatabase(sbA);
    const dbB = getDatabase(sbB);

    const publicSeen: unknown[] = [];
    const secretSeen: unknown[] = [];
    const secretErrors: Error[] = [];
    onValue(ref(dbB, 'public/msg'), (snap) => publicSeen.push(snap.val()));
    onValue(
      ref(dbB, 'secret/key'),
      (snap) => secretSeen.push(snap.val()),
      (err) => secretErrors.push(err),
    );

    await set(ref(dbA, 'secret/key'), 'classified');
    await set(ref(dbA, 'public/msg'), 'hi');

    expect(secretErrors.length).toBe(1);
    expect(secretSeen).toEqual([]);
    expect(publicSeen).toEqual([null, 'hi']);
  });

  it('hydrates default and named RTDB instances (with priorities) on late-join without clobbering existing data', async () => {
    const hub = new CloneTestHub();
    const sbA = makeOpenRtdbSandbox();
    const epA = hub.createEndpoint('A');
    sbA.enableTabSync({ channel: epA, originId: 'tab-A' });

    const defaultA = getDatabase(sbA);
    const namedA = getDatabase(sbA, 'https://metrics.firebaseio.com');
    setDefaultPolicy(namedA, 'allow');

    await setWithPriority(ref(defaultA, 'rooms/lobby'), { active: true }, 7);
    await set(ref(namedA, 'counts/hits'), 99);

    // Fresh late-joining peer C receives both default and named instance state before calling getDatabase().
    const sbC = makeOpenRtdbSandbox();
    const epC = hub.createEndpoint('C');
    sbC.enableTabSync({ channel: epC, originId: 'tab-C' });

    const defaultC = getDatabase(sbC);
    const namedC = getDatabase(sbC, 'https://metrics.firebaseio.com');
    setDefaultPolicy(namedC, 'allow');

    expect((await get(ref(defaultC, 'rooms/lobby'))).val()).toEqual({ active: true });
    expect(snapshotRtdbState(defaultC, { includePriorities: true })).toEqual(
      snapshotRtdbState(defaultA, { includePriorities: true }),
    );
    expect((await get(ref(namedC, 'counts/hits'))).val()).toBe(99);
    // Late-join hydration does not re-broadcast anything beyond the initial `hello`.
    expect(epC.postedCount).toBe(1);

    // Peer D with existing default RTDB data is NOT clobbered on late join.
    const sbD = makeOpenRtdbSandbox();
    const defaultD = getDatabase(sbD);
    await set(ref(defaultD, 'local/only'), 'mine');
    sbD.enableTabSync({ channel: hub.createEndpoint('D'), originId: 'tab-D' });

    expect((await get(ref(defaultD, 'local/only'))).val()).toBe('mine');
    expect((await get(ref(defaultD, 'rooms/lobby'))).val()).toBeNull();
  });

  it('syncs shallow update, adminUpdate with groupId/groupKind, and enableTabSync before getDatabase', async () => {
    const hub = new CloneTestHub();
    const sbA = initializeSandbox();
    const sbB = initializeSandbox();
    // Enable tab sync BEFORE getDatabase() or setDefaultPolicy() touches RTDB.
    sbA.enableTabSync({ channel: hub.createEndpoint('A'), originId: 'tab-A' });
    sbB.enableTabSync({ channel: hub.createEndpoint('B'), originId: 'tab-B' });

    setDefaultPolicy(sbA, 'allow');
    setDefaultPolicy(sbB, 'allow');
    const dbA = getDatabase(sbA);
    const dbB = getDatabase(sbB);
    const adminA = getAdminDatabase(sbA);

    await set(ref(dbA, 'profile/alice'), { name: 'Alice', bio: 'old' });
    await update(ref(dbA, 'profile/alice'), { bio: 'new', removed: null });
    expect((await get(ref(dbB, 'profile/alice'))).val()).toEqual({ name: 'Alice', bio: 'new' });

    const msgStart = hub.allMessages.length;
    await update(ref(adminA, '/'), { 'admin/a': 1, 'admin/b': 2 });
    const sent = hub.allMessages.slice(msgStart);
    expect(sent).toHaveLength(1);
    const frame = sent[0]!.message;
    expect(frame.kind).toBe('rtdb-commit');
    if (frame.kind === 'rtdb-commit' && frame.mutation.method === 'update') {
      expect(frame.mutation.groupId).toBeDefined();
      expect(frame.mutation.groupKind).toBe('batch');
    }
    expect((await get(ref(dbB, 'admin'))).val()).toEqual({ a: 1, b: 2 });
  });
});
