import { describe, expect, test } from 'bun:test';
import { firstMismatch, normalize } from './rtdb-differential/compare.js';
import { createPlaneRunner } from './rtdb-differential/differential.js';
import { openPlane, type PlaneName } from './rtdb-differential/planes.js';
import type { JsonValue, Sequence } from './rtdb-differential/sequence.js';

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
    items: {
      '.write': true,
    },
    od: {
      '.write': true,
    },
  },
};

function ownObject(json: string): Record<string, JsonValue> {
  return JSON.parse(json) as Record<string, JsonValue>;
}

const DIRECT_PLANES: readonly PlaneName[] = ['sandbox', 'worker'];

describe('RTDB prototype-named keys across sandbox, worker, and node planes (#1251)', () => {
  for (const planeName of DIRECT_PLANES) {
    test(`${planeName} plane stores, validates, and delivers __proto__, prototype, and constructor keys`, async () => {
      const session = await openPlane(planeName);
      try {
        await session.setRules(0, R52_RULES);
        const db = session.database.getDatabase(session.app);

        // r52: __proto__ as path segment
        await expect(
          session.database.set(session.database.ref(db, 'path/__proto__'), 'x'),
        ).rejects.toThrow('PERMISSION_DENIED');
        await session.database.set(session.database.ref(db, 'path/__proto__'), 1);
        const protoPathSnap = await session.database.get(session.database.ref(db, 'path/__proto__'));
        expect(protoPathSnap.val()).toBe(1);
        const pathSnap = await session.database.get(session.database.ref(db, 'path'));
        const pathVal = pathSnap.val() as Record<string, unknown>;
        expect(Object.hasOwn(pathVal, '__proto__')).toBe(true);
        expect(Object.getOwnPropertyDescriptor(pathVal, '__proto__')?.value).toBe(1);
        expect(Object.getPrototypeOf(pathVal)).toBe(Object.prototype);

        // r52: set() drops own __proto__ inside object payload (no .validate bypass)
        await session.database.set(session.database.ref(db, 'value'), ownObject('{"__proto__":"x"}'));
        expect((await session.database.get(session.database.ref(db, 'value'))).val()).toBeNull();

        // r52: update() keeps __proto__ in patch keys and nested patch values
        await expect(
          session.database.update(session.database.ref(db, 'patch'), ownObject('{"__proto__":"x"}')),
        ).rejects.toThrow('PERMISSION_DENIED');
        await session.database.update(session.database.ref(db, 'patch'), ownObject('{"__proto__":2}'));
        expect((await session.database.get(session.database.ref(db, 'patch/__proto__'))).val()).toBe(2);

        await expect(
          session.database.update(session.database.ref(db, 'nested'), {
            branch: ownObject('{"__proto__":"x"}'),
          }),
        ).rejects.toThrow('PERMISSION_DENIED');
        await session.database.update(session.database.ref(db, 'nested'), {
          branch: ownObject('{"__proto__":3}'),
        });
        expect((await session.database.get(session.database.ref(db, 'nested/branch/__proto__'))).val()).toBe(3);

        // r52: constructor and prototype keys
        await expect(
          session.database.set(session.database.ref(db, 'ctor/constructor'), 'x'),
        ).rejects.toThrow('PERMISSION_DENIED');
        await session.database.set(session.database.ref(db, 'ctor/constructor'), 4);
        expect((await session.database.get(session.database.ref(db, 'ctor/constructor'))).val()).toBe(4);

        await expect(
          session.database.set(session.database.ref(db, 'proto/prototype'), 'x'),
        ).rejects.toThrow('PERMISSION_DENIED');
        await session.database.set(session.database.ref(db, 'proto/prototype'), 5);
        expect((await session.database.get(session.database.ref(db, 'proto/prototype'))).val()).toBe(5);

        // #2160: child_changed fires when an own __proto__ key replaces a value without it
        await session.database.set(session.database.ref(db, 'items/a'), { x: 1 });
        await session.settle();
        const changed: Array<{ key: string | null; hasProto: boolean; protoVal: unknown }> = [];
        const stop = session.database.onChildChanged(
          session.database.ref(db, 'items'),
          (snap: { key: string | null; val: () => unknown }) => {
            const val = snap.val() as Record<string, unknown>;
            changed.push({
              key: snap.key,
              hasProto: Object.hasOwn(val, '__proto__'),
              protoVal: Object.getOwnPropertyDescriptor(val, '__proto__')?.value,
            });
          },
        );
        try {
          await session.settle();
          await session.database.update(session.database.ref(db, 'items'), {
            a: ownObject('{"x":1,"__proto__":2}'),
          });
          await session.settle();
          expect(changed).toEqual([{ key: 'a', hasProto: true, protoVal: 2 }]);

          // Same value again does not re-fire child_changed
          await session.database.update(session.database.ref(db, 'items'), {
            a: ownObject('{"x":1,"__proto__":2}'),
          });
          await session.settle();
          expect(changed).toHaveLength(1);
        } finally {
          stop();
        }

        // onDisconnect with __proto__, constructor, prototype
        await session.database.onDisconnect(session.database.ref(db, 'od/__proto__')).set(8);
        await session.database
          .onDisconnect(session.database.ref(db, 'od'))
          .update(ownObject('{"constructor":9,"prototype":10}'));
        session.database.goOffline(db);
        await session.settle();
        session.database.goOnline(db);
        await session.settle();
        expect((await session.database.get(session.database.ref(db, 'od/__proto__'))).val()).toBe(8);
        expect((await session.database.get(session.database.ref(db, 'od/constructor'))).val()).toBe(9);
        expect((await session.database.get(session.database.ref(db, 'od/prototype'))).val()).toBe(10);

        const dumped = (await session.dump(0)) as Record<string, Record<string, unknown>>;
        expect(Object.hasOwn(dumped.path!, '__proto__')).toBe(true);
        expect(Object.getOwnPropertyDescriptor(dumped.path!, '__proto__')?.value).toBe(1);
        expect(Object.hasOwn(Object.prototype, 'x')).toBe(false);
        expect(Object.hasOwn(Object.prototype, 'branch')).toBe(false);
      } finally {
        await session.close();
      }
    }, 30_000);
  }

  test('sandbox, worker, and node planes produce identical traces for prototype-named keys', async () => {
    const seq: Sequence = {
      seed: 1251,
      instances: 1,
      initialRules: [2],
      steps: [
        { op: 'listen', db: 0, id: 1, path: 'meta', event: 'child_changed' },
        { op: 'set', db: 0, path: 'counters/__proto__', value: 'bad' },
        { op: 'set', db: 0, path: 'counters/__proto__', value: 1 },
        { op: 'get', db: 0, path: 'counters/__proto__' },
        { op: 'get', db: 0, path: 'counters' },
        { op: 'set', db: 0, path: 'counters/constructor', value: 'bad' },
        { op: 'set', db: 0, path: 'counters/constructor', value: 3 },
        { op: 'set', db: 0, path: 'counters/prototype', value: 4 },
        { op: 'get', db: 0, path: 'counters' },
        { op: 'set', db: 0, path: 'meta/a', value: { x: 1 } },
        { op: 'set', db: 0, path: 'meta/a/__proto__', value: 5 },
        { op: 'setWithPriority', db: 0, path: 'meta/__proto__', value: { v: 1 }, priority: 2 },
        { op: 'get', db: 0, path: 'meta', query: { orderBy: 'priority' } },
        { op: 'onDisconnectSet', db: 0, path: 'meta/constructor', value: 7 },
        { op: 'onDisconnectUpdate', db: 0, path: 'meta', values: { prototype: 8 } },
        { op: 'reconnect', db: 0 },
        { op: 'get', db: 0, path: 'meta' },
        { op: 'unlisten', id: 1 },
      ],
    };

    const runner = await createPlaneRunner({ chunks: 1 });
    try {
      const [sandboxOut] = await runner.run('sandbox', [seq]);
      const [workerOut] = await runner.run('worker', [seq]);
      const [nodeOut] = await runner.run('node', [seq]);
      expect(sandboxOut && !('fatal' in sandboxOut)).toBe(true);
      expect(workerOut && !('fatal' in workerOut)).toBe(true);
      expect(nodeOut && !('fatal' in nodeOut)).toBe(true);
      if (!sandboxOut || 'fatal' in sandboxOut || !workerOut || 'fatal' in workerOut || !nodeOut || 'fatal' in nodeOut) {
        throw new Error('Expected non-fatal plane outcomes');
      }

      // Every plane must allow valid writes and deny invalid rule writes (never refuse the key)
      expect(sandboxOut.steps[1]).toEqual({ error: 'code=PERMISSION_DENIED; PERMISSION_DENIED: Permission denied' });
      expect(sandboxOut.steps[2]).toEqual({ ok: null });
      expect(sandboxOut.steps[3]).toEqual({ ok: 1 });
      expect(sandboxOut.steps[5]).toEqual({ error: 'code=PERMISSION_DENIED; PERMISSION_DENIED: Permission denied' });
      expect(sandboxOut.steps[6]).toEqual({ ok: null });
      expect(sandboxOut.steps[7]).toEqual({ ok: null });

      const sandboxNorm = normalize(sandboxOut);
      const workerNorm = normalize(workerOut);
      const nodeNorm = normalize(nodeOut);
      expect(firstMismatch({ sandbox: sandboxNorm, worker: workerNorm, node: nodeNorm })).toBeNull();
    } finally {
      runner.dispose();
    }
  }, 60_000);
});
