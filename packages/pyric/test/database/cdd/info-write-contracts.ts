import { expect } from 'bun:test';
import { RTDB_INFO_READ_EXEMPTION_REASON, rtdbRulesSourceRejection } from '@pyric/rules/internal/rtdb';
import { rtdbRules } from 'pyric/rules';
import { initializeSandbox } from 'pyric/sandbox';
import * as api from '../../../src/database/index.js';
import { loadObservation } from '../modular/cdd-replay-helpers.js';

type Db = ReturnType<typeof api.getDatabase>;

/** Each write the rtdb-modular-info-write-validation capture runs, keyed by its behavior field. */
export const INFO_WRITES: Record<string, (db: Db) => unknown> = {
  set: (db) => api.set(api.ref(db, '.info/connected'), false),
  setNested: (db) => api.set(api.ref(db, '.info/custom/child'), 1),
  setWithPriority: (db) => api.setWithPriority(api.ref(db, '.info/connected'), false, 1),
  setPriority: (db) => api.setPriority(api.ref(db, '.info/connected'), 1),
  remove: (db) => api.remove(api.ref(db, '.info/connected')),
  push: (db) => api.push(api.ref(db, '.info'), 1),
  runTransaction: (db) => api.runTransaction(api.ref(db, '.info/connected'), () => false),
  updateOnInfo: (db) => api.update(api.ref(db, '.info'), { connected: false }),
  updateFromRoot: (db) => api.update(api.ref(db), { '.info/connected': false }),
  onDisconnectSet: (db) => api.onDisconnect(api.ref(db, '.info/connected')).set(false),
  onDisconnectSetWithPriority: (db) => api.onDisconnect(api.ref(db, '.info/connected')).setWithPriority(false, 1),
  onDisconnectUpdate: (db) => api.onDisconnect(api.ref(db, '.info')).update({ connected: false }),
  onDisconnectRemove: (db) => api.onDisconnect(api.ref(db, '.info/connected')).remove(),
};

/** Whether `task` throws, rejects or resolves, and with what, in the capture's shape. */
export async function captureInvocation(task: () => unknown): Promise<Record<string, unknown>> {
  let value: unknown;
  try {
    value = task();
  } catch (error) {
    return {
      timing: 'synchronous-throw',
      name: (error as Error).name,
      code: (error as { code?: unknown }).code ?? null,
      message: (error as Error).message,
    };
  }
  try {
    const resolved = await value;
    return { timing: 'resolved', value: resolved ?? null };
  } catch (error) {
    return {
      timing: 'asynchronous-reject',
      name: (error as Error).name,
      code: (error as { code?: unknown }).code ?? null,
      message: (error as Error).message,
    };
  }
}

export function infoWriteDb(): Db {
  const db = api.getDatabase(initializeSandbox().withAuth({ uid: 'alice' }));
  api.sandbox.setDefaultPolicy(db, 'allow');
  return db;
}

/** Every write under `/.info` fails as the capture records, and none changes data. */
export async function assertM95InfoWrites(): Promise<void> {
  const behavior = loadObservation('rtdb-modular-info-write-validation');
  expect(behavior.repeatCount).toBe(2);
  for (const [name, write] of Object.entries(INFO_WRITES)) {
    const db = infoWriteDb();
    const before = api.sandbox.snapshotState(db);
    expect(await captureInvocation(() => write(db))).toEqual(behavior[name]);
    expect(api.sandbox.snapshotState(db)).toEqual(before);
  }
}

/** `/.info/*` listeners bypass root deny-all rules while `get()`, writes, and `.info` rule keys are refused. */
export async function assertM96InfoRulesExemption(): Promise<void> {
  const behavior = loadObservation('rtdb-modular-info-rules-exemption') as {
    rootRules: { read: boolean; write: boolean };
    unauthenticated: {
      getConnected: Record<string, unknown>;
      getServerTimeOffset: Record<string, unknown>;
      getInfoRoot: Record<string, unknown>;
      onChildAddedInfoRoot: { keys: string[]; canceled: boolean };
    };
    rest: { dryRunInfoRuleKey: { status: number; error: string } };
  };
  expect(behavior.rootRules).toMatchObject({ read: false, write: false });

  const rules = { rules: { '.read': false, '.write': false, items: { $id: { '.read': 'auth != null' } } } };
  const sandbox = initializeSandbox();
  const db = api.getDatabase(sandbox);
  api.sandbox.setRules(db, rules);

  for (const [path, expected] of [
    ['.info/connected', true],
    ['.info/serverTimeOffset', 0],
    ['.info', { connected: true, serverTimeOffset: 0 }],
    ['.info/nonexistent_key', null],
  ] as const) {
    const seen: unknown[] = [];
    const stop = api.onValue(api.ref(db, path), (snap) => { seen.push(snap.val()); });
    stop();
    expect(seen).toEqual([expected]);
    const sim = rtdbRules(rules).simulate([
      { operation: 'read', path: `/${path}`, auth: null, expectation: 'ALLOW' },
    ]).cases[0]!;
    expect(sim).toMatchObject({ decision: 'ALLOW', matchedPath: '/.info', reason: RTDB_INFO_READ_EXEMPTION_REASON, trace: [] });
  }

  const childKeys: string[] = [];
  api.onChildAdded(api.ref(db, '.info'), (snap) => { if (snap.key) childKeys.push(snap.key); })();
  expect(childKeys.sort()).toEqual(behavior.unauthenticated.onChildAddedInfoRoot.keys);
  expect(await captureInvocation(() => api.get(api.ref(db, '.info/connected')))).toEqual(behavior.unauthenticated.getConnected);
  expect(await captureInvocation(() => api.get(api.ref(db, '.info/serverTimeOffset')))).toEqual(behavior.unauthenticated.getServerTimeOffset);
  expect(await captureInvocation(() => api.get(api.ref(db, '.info')))).toEqual(behavior.unauthenticated.getInfoRoot);
  expect(rtdbRulesSourceRejection({ rules: { '.read': false, '.info': { '.read': false } } })?.message)
    .toContain(behavior.rest.dryRunInfoRuleKey.error.replace(/^\d+:\d+:\s*/, '').trim());
}
