import { describe, expect, test } from 'bun:test';
import { initializeSandbox } from 'pyric/sandbox';
import {
  get,
  getAdminDatabase,
  getDatabase,
  goOffline,
  onChildAdded,
  onDisconnect,
  onValue,
  orderByKey,
  push,
  query,
  ref,
  runTransaction,
  sandbox as rtdbSandbox,
  set,
  setWithPriority,
  update,
} from '../../src/database/index.js';

const OPEN_RULES = { rules: { '.read': true, '.write': true } };

describe('prototype-named keys in writes and snapshot rendering (#1251)', () => {
  for (const key of ['constructor', 'prototype', '__proto__']) {
    test(`stores nested .priority under '${key}' safely via update() and direct path set() without polluting Object.prototype`, async () => {
      const box = initializeSandbox();
      const db = getDatabase(box);
      rtdbSandbox.setRules(db, OPEN_RULES);

      const observed: unknown[] = [];
      const unsubscribe = onValue(ref(db, 'items'), (snap) => {
        observed.push(snap.val());
      });

      try {
        await set(ref(db, `items/${key}`), { nested: { '.value': 2, '.priority': 5 } });
        const snap = await get(ref(db, 'items'));
        const val = snap.val() as Record<string, unknown>;
        const exported = snap.exportVal() as Record<string, Record<string, unknown>>;

        expect(Object.hasOwn(val, key)).toBe(true);
        expect(Object.getOwnPropertyDescriptor(val, key)?.value).toEqual({ nested: 2 });
        expect(Object.getPrototypeOf(val)).toBe(Object.prototype);
        expect(Object.getOwnPropertyDescriptor(exported, key)?.value).toEqual({
          nested: { '.value': 2, '.priority': 5 },
        });
        expect(observed.length).toBeGreaterThan(0);
      } finally {
        unsubscribe();
      }

      expect(Object.hasOwn(Object.prototype, 'nested')).toBe(false);
    });

    test(`supports runTransaction() on '${key}' paths and object payloads cleanly`, async () => {
      const box = initializeSandbox();
      const db = getDatabase(box);
      rtdbSandbox.setRules(db, OPEN_RULES);
      await set(ref(db, 'items'), { intact: 1 });

      const plainObserved: unknown[] = [];
      const queryObserved: unknown[] = [];
      const childKeys: Array<string | null> = [];
      const unsubs = [
        onValue(ref(db, 'items'), (snap) => {
          plainObserved.push(snap.val());
        }),
        onValue(query(ref(db, 'items'), orderByKey()), (snap) => {
          queryObserved.push(snap.val());
        }),
        onChildAdded(ref(db, 'items'), (snap) => {
          childKeys.push(snap.key);
        }),
      ];

      try {
        const directTx = await runTransaction(ref(db, `items/${key}`), () => ({
          nested: { '.value': 2, '.priority': 5 },
        }));
        expect(directTx.committed).toBe(true);
        expect(directTx.snapshot.val()).toEqual({ nested: 2 });
        expect(directTx.snapshot.child('nested').priority).toBe(5);
        expect(childKeys).toContain(key);

        const payload = JSON.parse(`{"${key}":1,"other":99}`);
        const objTx = await runTransaction(ref(db, 'objTx'), () => payload);
        expect(objTx.committed).toBe(true);
        const objVal = objTx.snapshot.val() as Record<string, unknown>;
        expect(objVal.other).toBe(99);
        if (key === '__proto__') {
          expect(Object.hasOwn(objVal, '__proto__')).toBe(false);
        } else {
          expect(objVal[key]).toBe(1);
        }
        expect(plainObserved.length).toBeGreaterThan(0);
        expect(queryObserved.length).toBeGreaterThan(0);
      } finally {
        for (const unsub of unsubs) unsub();
      }
    });

    test(`keeps reads, queries, and forEach healthy with '${key}' stored`, async () => {
      const box = initializeSandbox();
      const db = getDatabase(box);
      rtdbSandbox.setRules(db, OPEN_RULES);
      await set(ref(db, 'items'), { intact: 1 });

      const queryVals: unknown[] = [];
      const childEvents: Array<string | null> = [];
      const unsubs = [
        onValue(query(ref(db, 'items'), orderByKey()), (snap) => {
          queryVals.push(snap.val());
        }),
        onChildAdded(ref(db, 'items'), (snap) => {
          childEvents.push(snap.key);
        }),
      ];

      try {
        await update(ref(db, 'items'), JSON.parse(`{"${key}":1,"other":99}`));
        expect(childEvents).toContain(key);
        expect(childEvents).toContain('other');

        const querySnap = await get(query(ref(db, 'items'), orderByKey()));
        const queryVal = querySnap.val() as Record<string, unknown>;
        expect(Object.hasOwn(queryVal, key)).toBe(true);
        expect(queryVal.intact).toBe(1);
        expect(queryVal.other).toBe(99);
        const queryChildren: Array<string | null> = [];
        querySnap.forEach((childSnap) => {
          queryChildren.push(childSnap.key);
        });
        expect(queryChildren).toContain(key);
        expect(queryVals.length).toBeGreaterThan(0);
      } finally {
        for (const unsub of unsubs) unsub();
      }
    });

    test(`handles '${key}' across setWithPriority, update, push, and onDisconnect without polluting Object.prototype`, async () => {
      const box = initializeSandbox();
      const db = getDatabase(box);
      rtdbSandbox.setRules(db, OPEN_RULES);

      const nested = JSON.parse(`{"${key}":{"a":1}}`);
      await setWithPriority(ref(db, `direct/${key}`), { a: 1 }, 7);
      expect((await get(ref(db, `direct/${key}`))).priority).toBe(7);

      const pushed = await push(ref(db, `pushed/${key}`), { a: 1 });
      expect((await get(pushed)).val()).toEqual({ a: 1 });

      await update(ref(db, 'updated'), { other: 99, branch: nested });
      expect((await get(ref(db, `updated/branch/${key}/a`))).val()).toBe(1);

      await onDisconnect(ref(db, `od/${key}`)).setWithPriority({ a: 2 }, 7);
      await onDisconnect(ref(db, 'odPatch')).update({ branch: nested });
      goOffline(db);
      await new Promise((resolve) => setTimeout(resolve, 20));

      const adminDb = getAdminDatabase(box);
      expect((await get(ref(adminDb, `od/${key}/a`))).val()).toBe(2);
      expect((await get(ref(adminDb, `odPatch/branch/${key}/a`))).val()).toBe(1);
      expect((Object.prototype as Record<string, unknown>).a).toBeUndefined();
    });
  }

  test('renders own __proto__ keys from restored snapshots without crashing or mutating prototypes', async () => {
    const box = initializeSandbox();
    const db = getDatabase(box);
    const protoContainer: Record<string, unknown> = { plain: 2 };
    Object.defineProperty(protoContainer, '__proto__', {
      value: { tag: 'preserved' },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    box.loadSnapshot({
      firestore: {},
      services: {
        rtdb: {
          '.pyricRtdbPersistence': 1,
          data: { items: protoContainer },
          priorities: { '/items': 7 },
          rules: OPEN_RULES,
        },
      },
    });

    const rootSnap = await get(ref(db));
    const rootVal = rootSnap.val() as Record<string, Record<string, unknown>>;
    const rootExport = rootSnap.exportVal() as Record<string, Record<string, unknown>>;

    expect(Object.hasOwn(rootVal.items, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(rootVal.items, '__proto__')?.value).toEqual({ tag: 'preserved' });
    expect(Object.getPrototypeOf(rootVal.items)).toBe(Object.prototype);

    expect(Object.hasOwn(rootExport.items, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(rootExport.items, '__proto__')?.value).toEqual({ tag: 'preserved' });
    expect(rootExport.items['.priority']).toBe(7);
    expect(Object.getPrototypeOf(rootExport.items)).toBe(Object.prototype);

    const querySnap = await get(query(ref(db, 'items'), orderByKey()));
    const queryVal = querySnap.val() as Record<string, unknown>;
    expect(Object.hasOwn(queryVal, '__proto__')).toBe(true);
    expect(queryVal.plain).toBe(2);
    expect(Object.getPrototypeOf(queryVal)).toBe(Object.prototype);
  });
});
