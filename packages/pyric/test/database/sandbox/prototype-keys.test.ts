import { describe, expect, test } from 'bun:test';
import { initializeSandbox } from 'pyric/sandbox';
import { captureSandboxSnapshot, forkSandbox } from '../../../src/sandbox/internal/snapshot-codec.js';
import {
  child,
  get,
  getAdminDatabase,
  getDatabase,
  goOffline,
  onChildAdded,
  onChildChanged,
  onDisconnect,
  onValue,
  orderByChild,
  orderByKey,
  orderByPriority,
  query,
  ref,
  runTransaction,
  sandbox as rtdbSandbox,
  set,
  setPriority,
  setWithPriority,
  startAt,
  update,
} from '../../../src/database/index.js';
import { replay, rtdbStateDrift } from '../../../src/database/replay.js';

const R52_RULES = {
  rules: {
    '.read': true,
    path: {
      '.write': true,
      $k: { '.validate': 'newData.isNumber()' },
    },
    value: {
      '.write': true,
      $k: { '.validate': 'newData.isNumber()' },
    },
    patch: {
      '.write': true,
      $k: { '.validate': 'newData.isNumber()' },
    },
    nested: {
      '.write': true,
      branch: {
        $k: { '.validate': 'newData.isNumber()' },
      },
    },
    ctor: {
      '.write': true,
      $k: { '.validate': 'newData.isNumber()' },
    },
    proto: {
      '.write': true,
      $k: { '.validate': 'newData.isNumber()' },
    },
  },
};

const OPEN_RULES = { rules: { '.read': true, '.write': true } };

function ownObject(json: string): Record<string, unknown> {
  return JSON.parse(json) as Record<string, unknown>;
}

function assertPrototypeClean(): void {
  const proto = Object.prototype as Record<string, unknown>;
  expect(Object.hasOwn(proto, 'x')).toBe(false);
  expect(Object.hasOwn(proto, 'nested')).toBe(false);
  expect(Object.hasOwn(proto, 'tag')).toBe(false);
  expect(Object.hasOwn(proto, 'leak')).toBe(false);
}

describe('RTDB prototype-named keys (__proto__, prototype, constructor) (#1251)', () => {
  test('r52 rules and storage parity through the in-page sandbox', async () => {
    const box = initializeSandbox();
    const db = getDatabase(box);
    rtdbSandbox.setRules(db, R52_RULES);

    // Control: ordinary key
    await expect(set(ref(db, 'path/plain'), 'x')).rejects.toThrow('PERMISSION_DENIED');
    await set(ref(db, 'path/plain'), 1);
    expect((await get(ref(db, 'path/plain'))).val()).toBe(1);

    // r52 case 1 & 2: __proto__ as a path segment is validated and stored as an ordinary key
    await expect(set(ref(db, 'path/__proto__'), 'x')).rejects.toThrow('PERMISSION_DENIED');
    await set(ref(db, 'path/__proto__'), 1);
    expect((await get(ref(db, 'path/__proto__'))).val()).toBe(1);
    const pathSnap = await get(ref(db, 'path'));
    const pathVal = pathSnap.val() as Record<string, unknown>;
    expect(Object.hasOwn(pathVal, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(pathVal, '__proto__')?.value).toBe(1);
    expect(pathSnap.child('__proto__').val()).toBe(1);
    expect(pathSnap.hasChild('__proto__')).toBe(true);
    expect(Object.getPrototypeOf(pathVal)).toBe(Object.prototype);

    // r52 case 3: set() with an object carrying own __proto__ drops __proto__ on the wire
    // (matching @firebase/database ChildrenNode.val() and avoiding a .validate bypass).
    await set(ref(db, 'value'), ownObject('{"__proto__":"x"}'));
    expect((await get(ref(db, 'value'))).val()).toBeNull();
    await set(ref(db, 'value'), ownObject('{"__proto__":"x","ok":7}'));
    const valueVal = (await get(ref(db, 'value'))).val() as Record<string, unknown>;
    expect(valueVal).toEqual({ ok: 7 });
    expect(Object.hasOwn(valueVal, '__proto__')).toBe(false);

    // r52 case 4: update() keeps __proto__ both as a top-level patch key and nested in patch values
    await expect(update(ref(db, 'patch'), ownObject('{"__proto__":"x"}'))).rejects.toThrow('PERMISSION_DENIED');
    await update(ref(db, 'patch'), ownObject('{"__proto__":2}'));
    expect((await get(ref(db, 'patch/__proto__'))).val()).toBe(2);

    await expect(
      update(ref(db, 'nested'), { branch: ownObject('{"__proto__":"x"}') }),
    ).rejects.toThrow('PERMISSION_DENIED');
    await update(ref(db, 'nested'), { branch: ownObject('{"__proto__":3}') });
    expect((await get(ref(db, 'nested/branch/__proto__'))).val()).toBe(3);

    // r52 case 5: constructor and prototype work in both paths and object values
    await expect(set(ref(db, 'ctor/constructor'), 'x')).rejects.toThrow('PERMISSION_DENIED');
    await set(ref(db, 'ctor/constructor'), 4);
    expect((await get(ref(db, 'ctor/constructor'))).val()).toBe(4);
    await expect(set(ref(db, 'ctor'), { constructor: 'x' })).rejects.toThrow('PERMISSION_DENIED');
    await set(ref(db, 'ctor'), { constructor: 5 });
    expect((await get(ref(db, 'ctor/constructor'))).val()).toBe(5);

    await expect(set(ref(db, 'proto/prototype'), 'x')).rejects.toThrow('PERMISSION_DENIED');
    await set(ref(db, 'proto/prototype'), 6);
    expect((await get(ref(db, 'proto/prototype'))).val()).toBe(6);
    await expect(set(ref(db, 'proto'), { prototype: 'x' })).rejects.toThrow('PERMISSION_DENIED');
    await set(ref(db, 'proto'), { prototype: 7 });
    expect((await get(ref(db, 'proto/prototype'))).val()).toBe(7);

    assertPrototypeClean();
  });

  test('#2160: replacing a child without own __proto__ with one holding own __proto__ fires child_changed', async () => {
    const box = initializeSandbox();
    const db = getDatabase(box);
    rtdbSandbox.setRules(db, OPEN_RULES);

    await set(ref(db, 'items/a'), { x: 1 });
    await set(ref(db, 'items/b'), { x: 1 });

    const changed: Array<{ key: string | null; hasProto: boolean; protoVal: unknown; x: unknown }> = [];
    const stop = onChildChanged(ref(db, 'items'), (snap) => {
      const val = snap.val() as Record<string, unknown>;
      changed.push({
        key: snap.key,
        hasProto: Object.hasOwn(val, '__proto__'),
        protoVal: Object.getOwnPropertyDescriptor(val, '__proto__')?.value,
        x: val.x,
      });
    });

    try {
      // Replace items/a via update() with a value holding an own __proto__ key
      await update(ref(db, 'items'), { a: ownObject('{"x":1,"__proto__":2}') });
      expect(changed).toEqual([{ key: 'a', hasProto: true, protoVal: 2, x: 1 }]);

      // Re-writing the identical own __proto__ object is a no-op (no spurious child_changed)
      await update(ref(db, 'items'), { a: ownObject('{"x":1,"__proto__":2}') });
      expect(changed).toHaveLength(1);

      // Removing the own __proto__ key fires child_changed
      await update(ref(db, 'items'), { a: { x: 1 } });
      expect(changed).toEqual([
        { key: 'a', hasProto: true, protoVal: 2, x: 1 },
        { key: 'a', hasProto: false, protoVal: undefined, x: 1 },
      ]);

      // Adding own __proto__ via direct child-path set() fires child_changed on the parent
      await set(ref(db, 'items/b/__proto__'), 9);
      expect(changed.at(-1)).toEqual({ key: 'b', hasProto: true, protoVal: 9, x: 1 });
    } finally {
      stop();
    }

    assertPrototypeClean();
  });

  test('priorities, queries, listeners, and forEach work under __proto__, prototype, and constructor', async () => {
    const box = initializeSandbox();
    const db = getDatabase(box);
    rtdbSandbox.setRules(db, OPEN_RULES);

    const addedKeys: Array<string | null> = [];
    const latestValues: unknown[] = [];
    const unsubAdd = onChildAdded(ref(db, 'box'), (snap) => addedKeys.push(snap.key));
    const unsubVal = onValue(ref(db, 'box'), (snap) => latestValues.push(snap.val()));

    try {
      await setWithPriority(ref(db, 'box/__proto__'), { score: 30, nested: { '.value': 2, '.priority': 5 } }, 3);
      await setWithPriority(ref(db, 'box/prototype'), { score: 10, nested: { '.value': 4, '.priority': 8 } }, 1);
      await setWithPriority(ref(db, 'box/constructor'), { score: 20, nested: { '.value': 6, '.priority': 9 } }, 2);

      expect(addedKeys).toEqual(['__proto__', 'prototype', 'constructor']);
      const snap = await get(ref(db, 'box'));
      const iterOrder: Array<[string | null, string | number | null]> = [];
      snap.forEach((childSnap) => {
        iterOrder.push([childSnap.key, childSnap.priority]);
      });
      // Ordered by priority: prototype (1), constructor (2), __proto__ (3)
      expect(iterOrder).toEqual([
        ['prototype', 1],
        ['constructor', 2],
        ['__proto__', 3],
      ]);

      const exported = snap.exportVal() as Record<string, Record<string, unknown>>;
      expect(Object.hasOwn(exported, '__proto__')).toBe(true);
      const protoExport = Object.getOwnPropertyDescriptor(exported, '__proto__')?.value as Record<string, unknown>;
      expect(protoExport['.priority']).toBe(3);
      expect(protoExport.nested).toEqual({ '.value': 2, '.priority': 5 });

      // Update priority directly on __proto__ path
      await setPriority(child(ref(db, 'box'), '__proto__'), 0);
      const prioSnap = await get(query(ref(db, 'box'), orderByPriority()));
      const prioOrder: Array<string | null> = [];
      prioSnap.forEach((c) => { prioOrder.push(c.key); });
      expect(prioOrder).toEqual(['__proto__', 'prototype', 'constructor']);

      // Query rooted under a __proto__ path with bounds (exercises validateQuerySpec)
      const nestedQuerySnap = await get(query(ref(db, 'box/__proto__'), orderByKey(), startAt('nested')));
      expect(nestedQuerySnap.val()).toEqual({ nested: 2, score: 30 });

      // orderByChild over an own __proto__ child field (with .indexOn declared)
      rtdbSandbox.setRules(db, {
        rules: { '.read': true, '.write': true, rows: { '.indexOn': ['__proto__'] } },
      });
      await update(ref(db, 'rows'), {
        r1: ownObject('{"__proto__":20}'),
        r2: ownObject('{"__proto__":10}'),
      });
      const byProtoSnap = await get(query(ref(db, 'rows'), orderByChild('__proto__')));
      const rowKeys: Array<string | null> = [];
      byProtoSnap.forEach((c) => { rowKeys.push(c.key); });
      expect(rowKeys).toEqual(['r2', 'r1']);
      expect(latestValues.length).toBeGreaterThan(0);
    } finally {
      unsubAdd();
      unsubVal();
    }

    assertPrototypeClean();
  });

  test('transactions, onDisconnect, snapshot fork, and replay preserve prototype-named keys', async () => {
    const box = initializeSandbox();
    const db = getDatabase(box);
    rtdbSandbox.setRules(db, OPEN_RULES);

    // runTransaction on __proto__, prototype, constructor paths
    for (const key of ['__proto__', 'prototype', 'constructor']) {
      const tx = await runTransaction(ref(db, `tx/${key}`), (cur: number | null) => (cur ?? 0) + 1);
      expect(tx.committed).toBe(true);
      expect(tx.snapshot.val()).toBe(1);
    }

    // onDisconnect set + update + goOffline drain
    await onDisconnect(ref(db, 'od/__proto__')).set(11);
    await onDisconnect(ref(db, 'od')).update(ownObject('{"constructor":12,"prototype":13}'));
    await onDisconnect(ref(db, 'od/nested')).update({
      leaf: ownObject('{"__proto__":14}'),
    });
    goOffline(db);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await get(ref(getAdminDatabase(box), 'od/__proto__'))).val()).toBe(11);
    expect((await get(ref(getAdminDatabase(box), 'od/constructor'))).val()).toBe(12);
    expect((await get(ref(getAdminDatabase(box), 'od/prototype'))).val()).toBe(13);
    expect((await get(ref(getAdminDatabase(box), 'od/nested/leaf/__proto__'))).val()).toBe(14);

    // Snapshot capture and forkSandbox round-trip
    await setWithPriority(ref(getAdminDatabase(box), 'fork/__proto__'), { v: 1 }, 4);
    const snapshot = await captureSandboxSnapshot(box);
    const { sandbox: forked } = await forkSandbox(box);
    const forkedSnap = await get(ref(getDatabase(forked), 'fork/__proto__'));
    expect(forkedSnap.val()).toEqual({ v: 1 });
    expect(forkedSnap.priority).toBe(4);
    expect(snapshot.rtdb).toBeDefined();

    // Replay & rtdbStateDrift with own __proto__
    const replayBox = initializeSandbox();
    const replayDb = getDatabase(replayBox);
    rtdbSandbox.setRules(replayDb, OPEN_RULES);
    await set(ref(replayDb, 'rep/__proto__'), 1);
    await update(ref(replayDb, 'rep'), { sub: ownObject('{"__proto__":2,"constructor":3}') });
    const capturedState = rtdbSandbox.snapshotState(replayDb);
    const result = await replay(replayBox.history(), { rules: OPEN_RULES, capturedState });
    expect(result.ok).toBe(true);
    expect(result.divergences).toEqual([]);

    const drift = rtdbStateDrift({ a: 1 }, ownObject('{"a":1,"__proto__":2}'));
    expect(drift).toHaveLength(1);
    expect(drift[0]).toMatchObject({ kind: 'state-drift', path: '/__proto__', before: undefined, after: 2 });

    assertPrototypeClean();
  });
});
