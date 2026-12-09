import { afterEach, describe, expect, test } from 'bun:test';
import { deleteApp, getApps } from '../../src/app/index.js';
import { getDatabase } from '../../src/database/index.js';
import { inProcessApp, sharedWorkerApp } from './arms.js';

afterEach(async () => {
  await Promise.all(getApps().map((app) => deleteApp(app)));
});

function ownObject(json: string): Record<string, unknown> {
  return JSON.parse(json) as Record<string, unknown>;
}

const ARMS = [
  ['in-process', inProcessApp],
  ['shared-worker', sharedWorkerApp],
] as const;

describe('pyric-admin/database prototype-named keys (#1251)', () => {
  for (const [armName, makeApp] of ARMS) {
    test(`${armName}: stores, reads, updates, queries, and listens on __proto__, prototype, and constructor without polluting Object.prototype`, async () => {
      const db = getDatabase(makeApp());

      await db.ref('/path/__proto__').set(1);
      await db.ref('/ctor/constructor').set(2);
      await db.ref('/proto/prototype').set(3);

      expect((await db.ref('/path/__proto__').get()).val()).toBe(1);
      expect((await db.ref('/ctor/constructor').get()).val()).toBe(2);
      expect((await db.ref('/proto/prototype').get()).val()).toBe(3);

      const pathSnap = await db.ref('/path').get();
      const pathVal = pathSnap.val() as Record<string, unknown>;
      expect(Object.hasOwn(pathVal, '__proto__')).toBe(true);
      expect(Object.getOwnPropertyDescriptor(pathVal, '__proto__')?.value).toBe(1);
      expect(Object.getPrototypeOf(pathVal)).toBe(Object.prototype);
      expect(pathSnap.child('__proto__').val()).toBe(1);
      expect(pathSnap.hasChild('__proto__')).toBe(true);

      await db.ref('/patch').update(ownObject('{"__proto__":4,"constructor":5,"prototype":6}'));
      expect((await db.ref('/patch/__proto__').get()).val()).toBe(4);
      expect((await db.ref('/patch/constructor').get()).val()).toBe(5);
      expect((await db.ref('/patch/prototype').get()).val()).toBe(6);

      await db.ref('/nested').update({ branch: ownObject('{"__proto__":7,"ok":8}') });
      expect((await db.ref('/nested/branch/__proto__').get()).val()).toBe(7);

      // Priorities under prototype-named keys
      await db.ref('/prio/__proto__').setWithPriority({ v: 1 }, 5);
      const prioSnap = await db.ref('/prio/__proto__').get();
      expect(prioSnap.getPriority()).toBe(5);
      expect((prioSnap.exportVal() as Record<string, unknown>)['.priority']).toBe(5);

      // #2160 child_changed listener
      await db.ref('/items/a').set({ x: 1 });
      const changed: Array<{ key: string | null; hasProto: boolean; protoVal: unknown }> = [];
      const handler = (snap: { key: string | null; val: () => unknown }) => {
        const val = snap.val() as Record<string, unknown>;
        changed.push({
          key: snap.key,
          hasProto: Object.hasOwn(val, '__proto__'),
          protoVal: Object.getOwnPropertyDescriptor(val, '__proto__')?.value,
        });
      };
      db.ref('/items').on('child_changed', handler);
      try {
        await db.ref('/items').update({ a: ownObject('{"x":1,"__proto__":9}') });
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(changed).toEqual([{ key: 'a', hasProto: true, protoVal: 9 }]);
      } finally {
        db.ref('/items').off('child_changed', handler);
      }

      // Object.prototype remains unpolluted
      const proto = Object.prototype as Record<string, unknown>;
      expect(Object.hasOwn(proto, 'v')).toBe(false);
      expect(Object.hasOwn(proto, 'ok')).toBe(false);
      expect(Object.hasOwn(proto, 'polluted')).toBe(false);
    }, 20_000);
  }
});
