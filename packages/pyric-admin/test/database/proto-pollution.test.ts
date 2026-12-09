/**
 * Prototype-pollution regression — `pyric-admin/database` sandbox RTDB.
 * See issues #762 and #1251.
 *
 * Production RTDB stores `__proto__`, `prototype`, and `constructor` as
 * ordinary keys (observation r52). The admin sandbox accepts these keys
 * through own-property-safe storage so writes, updates, child navigation,
 * and reads work without ever mutating or reading through `Object.prototype`.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { initializeSandbox } from 'pyric/sandbox';
import { deleteApp, getApps, initializeApp } from '../../src/app/index.js';
import { getDatabase } from '../../src/database/index.js';

// Deregister the unnamed default app after each test (the registry is
// module-global, mirroring firebase-admin's defaultAppStore).
afterEach(async () => {
  await Promise.all(getApps().map((app) => deleteApp(app)));
});

function makeDb() {
  const app = initializeApp({ sandbox: initializeSandbox() });
  return getDatabase(app);
}

describe('pyric-admin/database sandbox — prototype-pollution guard', () => {
  test('set() through a `__proto__` segment stores an own property and does NOT pollute Object.prototype', async () => {
    const db = makeDb();
    await db.ref('/__proto__/polluted').set(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);

    const snap = await db.ref('/__proto__/polluted').get();
    expect(snap.val()).toBe(true);
    const rootVal = (await db.ref('/').get()).val() as Record<string, unknown>;
    expect(Object.hasOwn(rootVal, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(rootVal)).toBe(Object.prototype);
  });

  test('update() through a `constructor` segment stores safely without polluting Object.prototype', async () => {
    const db = makeDb();
    await db.ref('/users').update({ 'constructor/polluted': true });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((await db.ref('/users/constructor/polluted').get()).val()).toBe(true);
  });

  test('child() with a `prototype` segment navigates and stores safely', async () => {
    const db = makeDb();
    const ref = db.ref('/a').child('prototype');
    await ref.set({ ok: 1 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((await ref.get()).val()).toEqual({ ok: 1 });
  });

  test('read of an absent `__proto__` path returns null (never reads Object.prototype)', async () => {
    const db = makeDb();
    const snap = await db.ref('/__proto__').get();
    expect(snap.exists()).toBe(false);
    expect(snap.val()).toBeNull();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test('legitimate nested writes + reads still work', async () => {
    const db = makeDb();
    await db.ref('/rooms/lobby').set({ topic: 'hello', count: 2 });
    const snap = await db.ref('/rooms/lobby').get();
    expect(snap.val()).toEqual({ topic: 'hello', count: 2 });

    await db.ref('/rooms/lobby').update({ count: 3 });
    const snap2 = await db.ref('/rooms/lobby/count').get();
    expect(snap2.val()).toBe(3);
  });
});
