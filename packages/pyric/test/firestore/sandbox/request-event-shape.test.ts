import { describe, expect, it } from 'bun:test';
import { Timestamp } from '@pyric/rules/internal/firestore-runtime';
import { getClock, initializeSandbox, type RequestEvent, type WriteSandboxEvent } from '../../../src/sandbox/index.js';
import { getInternalEnv } from '../../../src/sandbox/internal/sandbox-impl.js';

const RULES = [
  "rules_version = '2';",
  'service cloud.firestore {',
  '  match /databases/{db}/documents {',
  '    match /items/{id} {',
  '      allow read, write: if request.auth != null && request.auth.uid == "alice";',
  '    }',
  '  }',
  '}',
].join('\n');

function isoOf(ts: Timestamp): string {
  return new Date(ts.toMillis()).toISOString();
}

describe('Firestore RequestEvent.request shape (#1339)', () => {
  it('records pinned requestTime and explicit writeMode across single writes, batches, transactions, and reads', () => {
    const sandbox = initializeSandbox();
    const env = getInternalEnv(sandbox);
    env.seed({ rules: RULES });

    const clock = getClock(sandbox);
    const baseMs = Date.UTC(2031, 4, 15, 9, 30, 0, 125);
    clock.set(baseMs);

    const requests: RequestEvent[] = [];
    const writes: WriteSandboxEvent[] = [];
    sandbox.onEvent((event) => {
      if (event.kind === 'request') requests.push(event);
      if (event.kind === 'write') writes.push(event);
    });

    // Single write with explicit pinned requestTime different from the current clock.
    const pinned = Timestamp.fromMillis(baseMs - 500);
    env.execute({
      method: 'set',
      path: 'items/a',
      auth: { uid: 'alice' },
      data: { v: 1, ts: { __type: 'serverTimestamp' } },
      requestTime: pinned,
    });
    // Replacing set on existing doc -> { kind: 'set', merge: false }.
    env.execute({
      method: 'set',
      path: 'items/a',
      auth: { uid: 'alice' },
      data: { v: 2 },
    });
    // Merge set on existing doc -> { kind: 'set', merge: true }.
    env.execute({
      method: 'update',
      path: 'items/a',
      auth: { uid: 'alice' },
      data: { extra: true },
      merge: true,
    });
    // Patch update -> { kind: 'update' }.
    env.execute({
      method: 'update',
      path: 'items/a',
      auth: { uid: 'alice' },
      data: { v: 3 },
    });
    // Delete -> { kind: 'delete' } with requestTime even without resourceData.
    env.execute({
      method: 'delete',
      path: 'items/a',
      auth: { uid: 'alice' },
    });

    // Batch with create + delete sharing the same serverTime.
    const batchMs = baseMs + 2000;
    clock.set(batchMs);
    env.batch(
      [
        { method: 'set', path: 'items/b1', data: { ts: { __type: 'serverTimestamp' } } },
        { method: 'delete', path: 'items/b2' },
      ],
      { uid: 'alice' },
    );

    // Transaction with read + write.
    const txMs = baseMs + 4000;
    clock.set(txMs);
    env.transaction(
      (tx) => {
        tx.get('items/b1');
        tx.update('items/b1', { v: 4 });
      },
      { auth: { uid: 'alice' } },
    );

    // User get and denied write.
    const readMs = baseMs + 6000;
    clock.set(readMs);
    env.execute({ method: 'get', path: 'items/b1', auth: { uid: 'alice' } });
    env.execute({ method: 'set', path: 'items/b1', auth: { uid: 'bob' }, data: { bad: true } });

    expect(requests.map((r) => [r.method, r.path, r.request?.requestTime, r.request?.writeMode])).toEqual([
      ['set', 'items/a', isoOf(pinned), { kind: 'create' }],
      ['set', 'items/a', new Date(baseMs).toISOString(), { kind: 'set', merge: false }],
      ['update', 'items/a', new Date(baseMs).toISOString(), { kind: 'set', merge: true }],
      ['update', 'items/a', new Date(baseMs).toISOString(), { kind: 'update' }],
      ['delete', 'items/a', new Date(baseMs).toISOString(), { kind: 'delete' }],
      ['create', 'items/b1', new Date(batchMs).toISOString(), { kind: 'create' }],
      ['delete', 'items/b2', new Date(batchMs).toISOString(), { kind: 'delete' }],
      ['get', 'items/b1', new Date(txMs).toISOString(), undefined],
      ['update', 'items/b1', new Date(txMs).toISOString(), { kind: 'update' }],
      ['get', 'items/b1', new Date(readMs).toISOString(), undefined],
      ['set', 'items/b1', new Date(readMs).toISOString(), { kind: 'set', merge: false }],
    ]);

    // Pinned single write's request event matches its committed write event's requestTime.
    expect(writes[0]?.requestTime).toEqual({
      seconds: pinned.seconds,
      nanoseconds: pinned.nanos,
    });
    expect(requests[0]?.at).toBe(baseMs);
    expect(requests[0]?.request?.requestTime).toBe(isoOf(pinned));
  });
});
