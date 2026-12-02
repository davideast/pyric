/**
 * Replays production capture `rtdb-modular-info-rules-exemption.json` (row
 * `rtdb-modular#M96`, #3511): under explicit root `.read: false, .write: false`,
 * client listeners under `/.info/*` succeed without canceling for both
 * unauthenticated and authenticated clients, one-shot `get()` rejects with
 * `Invalid token in path`, writes fail as read-only, and `".info"` is rejected
 * as a rules key.
 */
import { describe, expect, test } from 'bun:test';
import {
  RTDB_INFO_READ_EXEMPTION_REASON,
  rtdbRulesSourceRejection,
} from '@pyric/rules/internal/rtdb';
import { initializeSandbox } from 'pyric/sandbox';
import { rtdbRules } from 'pyric/rules';
import * as api from '../../../src/database/index.js';
import { RulesEvaluator } from '../../../src/database/sandbox/rules-eval.js';
import { captureInvocation } from '../cdd/info-write-contracts.js';
import { load } from './oracle-conformance.support.js';

const behavior = load('rtdb-modular-info-rules-exemption.json') as {
  rootRules: { hasRead: boolean; read: boolean; hasWrite: boolean; write: boolean };
  unauthenticated: Record<string, unknown> & { writes: Record<string, unknown> };
  authenticated: Record<string, unknown> & { writes: Record<string, unknown> };
  rest: Record<string, { status: number; error: string }>;
};

const DENY_ALL_RULES = {
  rules: {
    '.read': false,
    '.write': false,
    items: { $id: { '.read': 'auth != null' } },
  },
};

function makeDb(auth: { uid: string } | null, rules: typeof DENY_ALL_RULES | null = DENY_ALL_RULES) {
  const sandbox = initializeSandbox();
  const rootDb = api.getDatabase(sandbox);
  api.sandbox.setRules(rootDb, rules);
  const db = auth === null ? rootDb : api.getDatabase(sandbox.withAuth(auth));
  return { sandbox, db };
}

function observeFirst(db: api.Database, path: string): Promise<{
  delivered: boolean;
  exists?: boolean;
  valueType?: string;
  value?: unknown;
  canceled: boolean;
  code: string | null;
  permissionDenied: boolean;
}> {
  return new Promise((resolve) => {
    let settled = false;
    let stop: (() => void) | undefined;
    const finish = (outcome: {
      delivered: boolean;
      exists?: boolean;
      valueType?: string;
      value?: unknown;
      canceled: boolean;
      code: string | null;
      permissionDenied: boolean;
    }): void => {
      if (settled) return;
      settled = true;
      stop?.();
      resolve(outcome);
    };
    stop = api.onValue(
      api.ref(db, path),
      (snap) => {
        const val = snap.val();
        finish({
          delivered: true,
          exists: snap.exists(),
          valueType: val === null ? 'null' : typeof val,
          value: val,
          canceled: false,
          code: null,
          permissionDenied: false,
        });
      },
      (err) => {
        const code = (err as Error & { code?: unknown }).code;
        const codeStr = typeof code === 'string' ? code : null;
        finish({
          delivered: false,
          canceled: true,
          code: codeStr,
          permissionDenied: codeStr === 'PERMISSION_DENIED',
        });
      },
    );
  });
}

function collectChildKeys(
  db: api.Database,
  path: string,
  kind: 'added' | 'removed' | 'moved',
): { keys: string[]; canceled: boolean; code: string | null; permissionDenied: boolean } {
  const keys = new Set<string>();
  let canceled = false;
  let code: string | null = null;
  const subscribe =
    kind === 'added'
      ? api.onChildAdded
      : kind === 'removed'
        ? api.onChildRemoved
        : api.onChildMoved;
  const stop = subscribe(
    api.ref(db, path),
    (snap) => {
      if (snap.key !== null) keys.add(snap.key);
    },
    (err) => {
      canceled = true;
      const raw = (err as Error & { code?: unknown }).code;
      code = typeof raw === 'string' ? raw : null;
    },
  );
  stop();
  return {
    keys: [...keys].sort(),
    canceled,
    code,
    permissionDenied: code === 'PERMISSION_DENIED',
  };
}

describe('RTDB /.info/* rules exemption oracle replay (rtdb-modular#M96)', () => {
  test('capture confirms root deny-all rules and replays unauthenticated listeners, get(), child listeners, and writes', async () => {
    expect(behavior.rootRules).toEqual({ hasRead: true, read: false, hasWrite: true, write: false });
    const expected = behavior.unauthenticated;
    const { sandbox, db } = makeDb(null);

    const rootDenied = await observeFirst(db, 'denied_control/item');
    expect(rootDenied).toMatchObject({
      delivered: (expected.controlRootDenied as Record<string, unknown>).delivered,
      canceled: (expected.controlRootDenied as Record<string, unknown>).canceled,
      code: (expected.controlRootDenied as Record<string, unknown>).code,
      permissionDenied: (expected.controlRootDenied as Record<string, unknown>).permissionDenied,
    });

    const itemDenied = await observeFirst(db, 'items/a');
    expect(itemDenied).toMatchObject({
      delivered: false,
      canceled: true,
      code: 'PERMISSION_DENIED',
      permissionDenied: true,
    });

    const connected = await observeFirst(db, '.info/connected');
    expect(connected).toMatchObject({ delivered: true, exists: true, value: true, canceled: false, code: null });

    const offset = await observeFirst(db, '.info/serverTimeOffset');
    expect(offset).toMatchObject({
      delivered: (expected.onValueServerTimeOffset as Record<string, unknown>).delivered,
      exists: (expected.onValueServerTimeOffset as Record<string, unknown>).exists,
      valueType: (expected.onValueServerTimeOffset as Record<string, unknown>).valueType,
      canceled: false,
      code: null,
    });
    expect(Number.isFinite(offset.value)).toBe(true);

    const infoRoot = await observeFirst(db, '.info');
    expect(infoRoot.delivered).toBe(true);
    expect(infoRoot.canceled).toBe(false);
    expect(Object.keys(infoRoot.value as Record<string, unknown>).sort()).toEqual(
      (expected.onValueInfoRoot as { keys: string[] }).keys,
    );
    expect((infoRoot.value as Record<string, unknown>).connected).toBe(true);
    expect(typeof (infoRoot.value as Record<string, unknown>).serverTimeOffset).toBe('number');

    const unknownKey = await observeFirst(db, '.info/nonexistent_key');
    expect(unknownKey).toMatchObject({
      delivered: true,
      exists: false,
      valueType: 'null',
      value: null,
      canceled: false,
      code: null,
    });

    expect(await captureInvocation(() => api.get(api.ref(db, '.info/connected')))).toEqual(expected.getConnected);
    expect(await captureInvocation(() => api.get(api.ref(db, '.info/serverTimeOffset')))).toEqual(expected.getServerTimeOffset);
    expect(await captureInvocation(() => api.get(api.ref(db, '.info')))).toEqual(expected.getInfoRoot);

    expect(collectChildKeys(db, '.info', 'added')).toEqual(expected.onChildAddedInfoRoot);
    expect(collectChildKeys(db, '.info/connected', 'added')).toEqual(expected.onChildAddedConnected);
    expect(collectChildKeys(db, '.info', 'removed')).toEqual(expected.onChildRemovedInfoRoot);
    expect(collectChildKeys(db, '.info', 'moved')).toEqual(expected.onChildMovedInfoRoot);

    const changedKeys: string[] = [];
    let childChangedCanceled = false;
    const stopChanged = api.onChildChanged(
      api.ref(db, '.info'),
      (snap) => {
        if (snap.key !== null) changedKeys.push(snap.key);
      },
      () => {
        childChangedCanceled = true;
      },
    );
    api.goOffline(db);
    api.goOnline(db);
    stopChanged();
    expect(changedKeys.includes('connected')).toBe(
      (expected.onChildChangedInfoRoot as { sawConnectedChanged: boolean }).sawConnectedChanged,
    );
    expect(childChangedCanceled).toBe(false);

    const writes = expected.writes;
    expect(await captureInvocation(() => api.set(api.ref(db, '.info/connected'), false))).toEqual(writes.setConnected);
    expect(await captureInvocation(() => api.update(api.ref(db, '.info'), { connected: false }))).toEqual(writes.updateOnInfo);
    expect(await captureInvocation(() => api.update(api.ref(db), { '.info/connected': false }))).toEqual(writes.updateFromRoot);
    expect(await captureInvocation(() => api.remove(api.ref(db, '.info/connected')))).toEqual(writes.removeConnected);
    expect(await captureInvocation(() => api.set(api.ref(db, '.info/serverTimeOffset'), 0))).toEqual(writes.setServerTimeOffset);
    expect(await captureInvocation(() => api.set(api.ref(db, '.info/custom/child'), 1))).toEqual(writes.setNested);
    expect(await captureInvocation(() => api.push(api.ref(db, '.info'), 1))).toEqual(writes.pushInfo);
    expect(await captureInvocation(() => api.runTransaction(api.ref(db, '.info/connected'), () => false))).toEqual(writes.runTransactionConnected);
    expect(await captureInvocation(() => api.onDisconnect(api.ref(db, '.info/connected')).set(false))).toEqual(writes.onDisconnectSetConnected);

    // Client-served /.info/* value listeners do not emit backend listen events.
    const infoListenEvents = sandbox.history().filter(
      (event) => event.kind === 'operation' && event.service === 'rtdb' && event.method === 'listen' && event.path?.startsWith('/.info'),
    );
    expect(infoListenEvents).toEqual([]);
  });

  test('replays authenticated listeners, get(), child_added, and writes under root deny-all rules', async () => {
    const expected = behavior.authenticated;
    const { db } = makeDb({ uid: 'alice' });

    expect(await observeFirst(db, 'denied_control/item')).toMatchObject({
      delivered: false,
      canceled: true,
      code: 'PERMISSION_DENIED',
    });
    expect(await observeFirst(db, 'items/a')).toMatchObject({
      delivered: true,
      exists: false,
      value: null,
      canceled: false,
    });
    expect(await observeFirst(db, '.info/connected')).toMatchObject({ delivered: true, value: true, canceled: false });
    expect(await observeFirst(db, '.info/serverTimeOffset')).toMatchObject({ delivered: true, value: 0, canceled: false });
    expect(await observeFirst(db, '.info/nonexistent_key')).toMatchObject({ delivered: true, value: null, canceled: false });
    expect(await captureInvocation(() => api.get(api.ref(db, '.info/connected')))).toEqual(expected.getConnected);
    expect(await captureInvocation(() => api.get(api.ref(db, '.info/serverTimeOffset')))).toEqual(expected.getServerTimeOffset);
    expect(collectChildKeys(db, '.info', 'added')).toEqual(expected.onChildAddedInfoRoot);

    const writes = expected.writes;
    expect(await captureInvocation(() => api.set(api.ref(db, '.info/connected'), false))).toEqual(writes.setConnected);
    expect(await captureInvocation(() => api.update(api.ref(db, '.info'), { connected: false }))).toEqual(writes.updateOnInfo);
    expect(await captureInvocation(() => api.update(api.ref(db), { '.info/connected': false }))).toEqual(writes.updateFromRoot);
    expect(await captureInvocation(() => api.remove(api.ref(db, '.info/connected')))).toEqual(writes.removeConnected);
  });

  test('delivers serverTimeOffset and unknown .info keys once without re-firing across goOffline/goOnline', () => {
    const { db } = makeDb(null, null);
    const offsets: unknown[] = [];
    const unknowns: unknown[] = [];
    const stopOffset = api.onValue(api.ref(db, '.info/serverTimeOffset'), (snap) => {
      offsets.push(snap.val());
    });
    const stopUnknown = api.onValue(api.ref(db, '.info/nonexistent_key'), (snap) => {
      unknowns.push(snap.val());
    });
    api.goOffline(db);
    api.goOnline(db);
    stopOffset();
    stopUnknown();
    expect(offsets).toEqual([0]);
    expect(unknowns).toEqual([null]);
  });

  test('RulesEvaluator and rtdbRules().simulate share the same exemption reason and reject ".info" rule keys', () => {
    const evaluator = new RulesEvaluator();
    const withoutRules = evaluator.evaluate('read', '/.info/serverTimeOffset', { auth: null, mockData: {} });
    expect(withoutRules).toMatchObject({
      check: 'allow',
      matchedPath: '/.info',
      matchedRule: '',
      reason: RTDB_INFO_READ_EXEMPTION_REASON,
      trace: [],
    });

    evaluator.setRules(DENY_ALL_RULES);
    expect(evaluator.missingQueryIndex('/.info', { orderBy: { kind: 'value' }, bounds: [], limit: null })).toBeNull();

    const simulated = rtdbRules(DENY_ALL_RULES).simulate([
      { operation: 'read', path: '/.info/serverTimeOffset', auth: null, expectation: 'ALLOW' },
    ]).cases[0]!;
    expect(simulated.decision).toBe('ALLOW');
    expect(simulated.reason).toBe(RTDB_INFO_READ_EXEMPTION_REASON);

    expect(behavior.rest.getConnectedUnauth).toEqual({
      status: 400,
      error: 'Invalid path: Invalid token in path',
    });
    const rejection = rtdbRulesSourceRejection({
      rules: { '.read': false, '.write': false, '.info': { '.read': false } },
    });
    expect(rejection?.message).toContain(behavior.rest.dryRunInfoRuleKey.error.replace(/^\d+:\d+:\s*/, '').trim());
  });
});
