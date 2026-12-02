import type { Database } from 'firebase/database';
import type { Probe } from '../../rigs/types.ts';

type RtdbSdk = typeof import('firebase/database');

interface InvocationRecord {
  timing: 'synchronous-throw' | 'asynchronous-reject' | 'resolve' | 'pending';
  name?: string;
  code?: string | null;
  message?: string;
  valueType?: string;
}

interface ValueListenerOutcome {
  delivered: boolean;
  exists?: boolean;
  valueType?: string;
  isFiniteNumber?: boolean;
  booleanValue?: boolean;
  value?: unknown;
  canceled: boolean;
  code: string | null;
  permissionDenied: boolean;
  timedOut: boolean;
}

function errorFields(err: unknown): { name: string; code: string | null; message: string } {
  if (err instanceof Error) {
    const rawCode = (err as Error & { code?: unknown }).code;
    return {
      name: err.name,
      code: typeof rawCode === 'string' ? rawCode : null,
      message: err.message,
    };
  }
  return { name: typeof err, code: null, message: String(err) };
}

function isPermissionDenied(err: unknown): boolean {
  const { code, message } = errorFields(err);
  return code === 'PERMISSION_DENIED' || /permission[_ ]denied/i.test(message);
}

async function boundedInvocation(task: () => unknown, ms = 8_000): Promise<InvocationRecord> {
  let raw: unknown;
  try {
    raw = task();
  } catch (err) {
    return { timing: 'synchronous-throw', ...errorFields(err) };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<InvocationRecord>((resolve) => {
    timer = setTimeout(() => resolve({ timing: 'pending' }), ms);
  });
  const settled = Promise.resolve(raw).then(
    (value): InvocationRecord => ({ timing: 'resolve', valueType: value === null ? 'null' : typeof value }),
    (err): InvocationRecord => ({ timing: 'asynchronous-reject', ...errorFields(err) }),
  );
  try {
    return await Promise.race([settled, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function waitForConnectedState(
  sdk: RtdbSdk,
  db: Database,
  target: boolean,
  ms = 8_000,
): Promise<{ reached: boolean; canceled: boolean; code: string | null; permissionDenied: boolean }> {
  return new Promise((resolve) => {
    let done = false;
    let unsub: (() => void) | undefined;
    const finish = (result: {
      reached: boolean;
      canceled: boolean;
      code: string | null;
      permissionDenied: boolean;
    }): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsub?.();
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({ reached: false, canceled: false, code: null, permissionDenied: false });
    }, ms);
    unsub = sdk.onValue(
      sdk.ref(db, '.info/connected'),
      (snap) => {
        if (snap.val() === target) {
          finish({ reached: true, canceled: false, code: null, permissionDenied: false });
        }
      },
      (err) => {
        const fields = errorFields(err);
        finish({
          reached: false,
          canceled: true,
          code: fields.code,
          permissionDenied: isPermissionDenied(err),
        });
      },
    );
  });
}

function observeFirstValue(
  sdk: RtdbSdk,
  db: Database,
  path: string,
  options: { ms?: number; predicate?: (val: unknown) => boolean; recordValue?: boolean } = {},
): Promise<ValueListenerOutcome> {
  const ms = options.ms ?? 5_000;
  return new Promise((resolve) => {
    let done = false;
    let unsub: (() => void) | undefined;
    const finish = (result: ValueListenerOutcome): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsub?.();
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({ delivered: false, canceled: false, code: null, permissionDenied: false, timedOut: true });
    }, ms);
    unsub = sdk.onValue(
      sdk.ref(db, path),
      (snap) => {
        const val = snap.val();
        if (options.predicate && !options.predicate(val)) return;
        const base: ValueListenerOutcome = {
          delivered: true,
          exists: snap.exists(),
          valueType: val === null ? 'null' : typeof val,
          canceled: false,
          code: null,
          permissionDenied: false,
          timedOut: false,
        };
        if (typeof val === 'number') base.isFiniteNumber = Number.isFinite(val);
        if (typeof val === 'boolean') base.booleanValue = val;
        if (options.recordValue) base.value = val;
        finish(base);
      },
      (err) => {
        const fields = errorFields(err);
        finish({
          delivered: false,
          canceled: true,
          code: fields.code,
          permissionDenied: isPermissionDenied(err),
          timedOut: false,
        });
      },
    );
  });
}

function observeInfoRoot(sdk: RtdbSdk, db: Database, ms = 5_000): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let done = false;
    let unsub: (() => void) | undefined;
    const finish = (result: Record<string, unknown>): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsub?.();
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({ delivered: false, canceled: false, code: null, timedOut: true });
    }, ms);
    unsub = sdk.onValue(
      sdk.ref(db, '.info'),
      (snap) => {
        const val = snap.val();
        const isObj = typeof val === 'object' && val !== null && !Array.isArray(val);
        if (isObj && (val as Record<string, unknown>).connected !== true) return;
        const record = isObj ? (val as Record<string, unknown>) : {};
        finish({
          delivered: true,
          exists: snap.exists(),
          valueType: val === null ? 'null' : typeof val,
          keys: isObj ? Object.keys(record).sort() : [],
          connectedValue: isObj ? (record.connected ?? null) : null,
          serverTimeOffsetType: isObj ? typeof record.serverTimeOffset : null,
          canceled: false,
          code: null,
          timedOut: false,
        });
      },
      (err) => {
        const fields = errorFields(err);
        finish({
          delivered: false,
          canceled: true,
          code: fields.code,
          permissionDenied: isPermissionDenied(err),
          timedOut: false,
        });
      },
    );
  });
}

function collectChildKeys(
  sdk: RtdbSdk,
  db: Database,
  path: string,
  kind: 'added' | 'removed' | 'moved',
  waitMs = 1_500,
): Promise<{ keys: string[]; canceled: boolean; code: string | null; permissionDenied: boolean }> {
  return new Promise((resolve) => {
    const keys = new Set<string>();
    let done = false;
    let unsub: (() => void) | undefined;
    const finish = (result: {
      keys: string[];
      canceled: boolean;
      code: string | null;
      permissionDenied: boolean;
    }): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsub?.();
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({ keys: [...keys].sort(), canceled: false, code: null, permissionDenied: false });
    }, waitMs);
    const subscribe =
      kind === 'added'
        ? sdk.onChildAdded
        : kind === 'removed'
          ? sdk.onChildRemoved
          : sdk.onChildMoved;
    unsub = subscribe(
      sdk.ref(db, path),
      (snap) => {
        if (snap.key !== null) keys.add(snap.key);
      },
      (err) => {
        const fields = errorFields(err);
        finish({
          keys: [...keys].sort(),
          canceled: true,
          code: fields.code,
          permissionDenied: isPermissionDenied(err),
        });
      },
    );
  });
}

async function observeInfoChildChanged(
  sdk: RtdbSdk,
  db: Database,
): Promise<{
  sawConnectedChanged: boolean;
  unexpectedKeys: string[];
  canceled: boolean;
  code: string | null;
  permissionDenied: boolean;
}> {
  const changed = new Set<string>();
  let canceled = false;
  let code: string | null = null;
  let permissionDenied = false;
  const unsub = sdk.onChildChanged(
    sdk.ref(db, '.info'),
    (snap) => {
      if (snap.key !== null) changed.add(snap.key);
    },
    (err) => {
      canceled = true;
      code = errorFields(err).code;
      permissionDenied = isPermissionDenied(err);
    },
  );
  try {
    sdk.goOffline(db);
    await waitForConnectedState(sdk, db, false, 4_000);
    sdk.goOnline(db);
    await waitForConnectedState(sdk, db, true, 8_000);
    await new Promise((resolve) => setTimeout(resolve, 250));
  } finally {
    unsub();
  }
  const unexpectedKeys = [...changed]
    .filter((key) => key !== 'connected' && key !== 'serverTimeOffset' && key !== 'authenticated')
    .sort();
  return {
    sawConnectedChanged: changed.has('connected'),
    unexpectedKeys,
    canceled,
    code,
    permissionDenied,
  };
}

async function observeWrites(
  sdk: RtdbSdk,
  db: Database,
  full: boolean,
): Promise<Record<string, InvocationRecord>> {
  const connected = sdk.ref(db, '.info/connected');
  const info = sdk.ref(db, '.info');
  const base: Record<string, InvocationRecord> = {
    setConnected: await boundedInvocation(() => sdk.set(connected, false)),
    updateOnInfo: await boundedInvocation(() => sdk.update(info, { connected: false })),
    updateFromRoot: await boundedInvocation(() => sdk.update(sdk.ref(db), { '.info/connected': false })),
    removeConnected: await boundedInvocation(() => sdk.remove(connected)),
  };
  if (!full) return base;
  return {
    ...base,
    setServerTimeOffset: await boundedInvocation(() => sdk.set(sdk.ref(db, '.info/serverTimeOffset'), 0)),
    setNested: await boundedInvocation(() => sdk.set(sdk.ref(db, '.info/custom/child'), 1)),
    pushInfo: await boundedInvocation(() => sdk.push(info, 1)),
    runTransactionConnected: await boundedInvocation(() => sdk.runTransaction(connected, () => false)),
    onDisconnectSetConnected: await boundedInvocation(() => sdk.onDisconnect(connected).set(false)),
  };
}

async function restCall(url: string, init?: RequestInit): Promise<{ status: number; error: string | null }> {
  const response = await fetch(url, init);
  let error: string | null = null;
  try {
    const body = (await response.json()) as { error?: unknown } | null;
    if (body && typeof body === 'object' && typeof body.error === 'string') {
      error = body.error;
    }
  } catch {
    error = null;
  }
  return { status: response.status, error };
}

export const probe: Probe = {
  rig: 'sdk-probes',
  requires: ['web-config', 'dedicated-rtdb'],
  matrixRow: 'rtdb-modular#M96',
  rowIds: ['rtdb-modular#M96'],
  description:
    'Live Realtime Database behavior for reads (onValue, get, onChildAdded, onChildChanged, onChildRemoved, onChildMoved), writes, REST requests, and dry-run rules deployment targeting /.info paths under root deny-all security rules for unauthenticated and authenticated clients.',
  async observe() {
    const [
      { RTDB_RULES_SCOPE },
      { loadOracleServiceAccount, oracleAccessToken },
      { withRtdbProbeSession },
    ] = await Promise.all([
      import('../../src/oracle-access-token.ts'),
      import('../../src/oracle-credential.ts'),
      import('../../src/sdk-probe-runtime.ts'),
    ]);
    return withRtdbProbeSession(
      {
        runRules: {
          '.read': false,
          '.write': false,
          items: { $id: { '.read': 'auth != null' } },
        },
      },
      async ({ runId, runPath, databaseUrl, db: authDb, rtdbSdk }) => {
        const sa = await loadOracleServiceAccount();
        const adminToken = await oracleAccessToken(sa, RTDB_RULES_SCOPE);
        const rulesRes = await fetch(
          `${databaseUrl}/.settings/rules.json?access_token=${encodeURIComponent(adminToken)}`,
        );
        if (!rulesRes.ok) {
          throw new Error(`Failed reading baseline RTDB rules: HTTP ${rulesRes.status}`);
        }
        const rulesDoc = (await rulesRes.json()) as { rules?: Record<string, unknown> };
        const root = rulesDoc.rules ?? {};
        const rootRules = {
          hasRead: Object.hasOwn(root, '.read'),
          read: root['.read'] ?? null,
          hasWrite: Object.hasOwn(root, '.write'),
          write: root['.write'] ?? null,
        };

        const { deleteApp, initializeApp } = await import('firebase/app');
        const unauthApp = initializeApp(
          { databaseURL: databaseUrl },
          `sdk-probe-info-unauth-${runId}`,
        );
        const unauthDb = rtdbSdk.getDatabase(unauthApp);
        try {
          const unauthConnected = await waitForConnectedState(rtdbSdk, unauthDb, true, 8_000);
          const unauthenticated = {
            controlRootDenied: await observeFirstValue(rtdbSdk, unauthDb, 'pyric_oracle_denied_control/item', { ms: 6_000 }),
            controlRunItemDenied: await observeFirstValue(rtdbSdk, unauthDb, `${runPath}/items/a`, { ms: 6_000 }),
            onValueConnected: unauthConnected,
            onValueServerTimeOffset: await observeFirstValue(rtdbSdk, unauthDb, '.info/serverTimeOffset', { ms: 6_000 }),
            onValueAuthenticated: await observeFirstValue(rtdbSdk, unauthDb, '.info/authenticated', {
              ms: 2_000,
              recordValue: true,
            }),
            onValueInfoRoot: await observeInfoRoot(rtdbSdk, unauthDb, 5_000),
            onValueUnknownKey: await observeFirstValue(rtdbSdk, unauthDb, '.info/nonexistent_key', {
              ms: 2_000,
              recordValue: true,
            }),
            getConnected: await boundedInvocation(() => rtdbSdk.get(rtdbSdk.ref(unauthDb, '.info/connected'))),
            getServerTimeOffset: await boundedInvocation(() =>
              rtdbSdk.get(rtdbSdk.ref(unauthDb, '.info/serverTimeOffset')),
            ),
            getInfoRoot: await boundedInvocation(() => rtdbSdk.get(rtdbSdk.ref(unauthDb, '.info'))),
            onChildAddedInfoRoot: await collectChildKeys(rtdbSdk, unauthDb, '.info', 'added', 1_500),
            onChildAddedConnected: await collectChildKeys(rtdbSdk, unauthDb, '.info/connected', 'added', 1_500),
            onChildRemovedInfoRoot: await collectChildKeys(rtdbSdk, unauthDb, '.info', 'removed', 1_000),
            onChildMovedInfoRoot: await collectChildKeys(rtdbSdk, unauthDb, '.info', 'moved', 1_000),
            onChildChangedInfoRoot: await observeInfoChildChanged(rtdbSdk, unauthDb),
            writes: await observeWrites(rtdbSdk, unauthDb, true),
          };

          const authConnected = await waitForConnectedState(rtdbSdk, authDb, true, 8_000);
          const authenticated = {
            controlRootDenied: await observeFirstValue(rtdbSdk, authDb, 'pyric_oracle_denied_control/item', { ms: 6_000 }),
            controlRunItemAllowed: await observeFirstValue(rtdbSdk, authDb, `${runPath}/items/a`, {
              ms: 6_000,
              recordValue: true,
            }),
            onValueConnected: authConnected,
            onValueServerTimeOffset: await observeFirstValue(rtdbSdk, authDb, '.info/serverTimeOffset', { ms: 6_000 }),
            onValueInfoRoot: await observeInfoRoot(rtdbSdk, authDb, 5_000),
            onValueUnknownKey: await observeFirstValue(rtdbSdk, authDb, '.info/nonexistent_key', {
              ms: 2_000,
              recordValue: true,
            }),
            getConnected: await boundedInvocation(() => rtdbSdk.get(rtdbSdk.ref(authDb, '.info/connected'))),
            getServerTimeOffset: await boundedInvocation(() =>
              rtdbSdk.get(rtdbSdk.ref(authDb, '.info/serverTimeOffset')),
            ),
            onChildAddedInfoRoot: await collectChildKeys(rtdbSdk, authDb, '.info', 'added', 1_500),
            writes: await observeWrites(rtdbSdk, authDb, false),
          };

          const rest = {
            getConnectedUnauth: await restCall(`${databaseUrl}/.info/connected.json`),
            getServerTimeOffsetUnauth: await restCall(`${databaseUrl}/.info/serverTimeOffset.json`),
            getConnectedAdminNullOverride: await restCall(
              `${databaseUrl}/.info/connected.json?access_token=${encodeURIComponent(adminToken)}&auth_variable_override=null`,
            ),
            putConnectedUnauth: await restCall(`${databaseUrl}/.info/connected.json`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(false),
            }),
            patchInfoUnauth: await restCall(`${databaseUrl}/.info.json`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ connected: false }),
            }),
            dryRunInfoRuleKey: await restCall(
              `${databaseUrl}/.settings/rules.json?dryRun=true&access_token=${encodeURIComponent(adminToken)}`,
              {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  rules: {
                    '.read': false,
                    '.write': false,
                    '.info': { '.read': false },
                  },
                }),
              },
            ),
          };

          return {
            rootRules,
            unauthenticated,
            authenticated,
            rest,
          };
        } finally {
          rtdbSdk.goOnline(unauthDb);
          await deleteApp(unauthApp).catch(() => undefined);
        }
      },
    );
  },
};
