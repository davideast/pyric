/**
 * The `firebase/database` surface the served page bundle (`./database.js`) and a
 * registered Node process (#1082) share.
 *
 * The SharedWorker client already carries the RTDB data-plane used by Studio
 * and the Playground. This entry gives served apps the same common modular SDK
 * surface while the in-page fallback delegates to `pyric/database`.
 */
import * as ip from 'pyric/database';
import { getDatabase as pyricGetDatabase } from 'pyric/database';
import { errorPrefix, queryIdentifier, validateWritablePath, validateWrite } from 'pyric/database/internal';
import {
  defaultDatabaseInstanceName,
  isDefaultDatabaseInstance,
  parseDatabaseUrl,
  type DatabaseInstance,
} from 'pyric/sandbox/internal';
import {
  rtdbChild,
  rtdbGetDatabase,
  rtdbInstanceDatabase,
  rtdbRef,
  rtdbRefFromURL,
  sameRtdbInstance,
} from '../worker/client/rtdb-references.js';
import { rtdbGet } from '../worker/client/rtdb-reads.js';
import {
  rtdbPush,
  rtdbRemove,
  rtdbSet,
  rtdbSetPriority,
  rtdbSetWithPriority,
  rtdbUpdate,
} from '../worker/client/rtdb-writes.js';
import {
  rtdbOff,
  rtdbOnChildAdded,
  rtdbOnChildChanged,
  rtdbOnChildMoved,
  rtdbOnChildRemoved,
  rtdbOnValue,
} from '../worker/client/rtdb-listeners.js';
import { rtdbRunTransaction } from '../worker/client/rtdb-transactions.js';
import {
  RtdbOnDisconnect,
  rtdbGoOffline,
  rtdbGoOnline,
  rtdbOnDisconnect,
} from '../worker/client/rtdb-connection-lifecycle.js';
import {
  rtdbConnectDatabaseEmulator,
  rtdbEnableLogging,
  rtdbServerTimestamp,
} from '../worker/client/rtdb-controls.js';
import { useWorker } from './worker-runtime.js';
import { markServiceUsed } from './service-use.js';
import { getApp, type FirebaseApp } from 'pyric/app';
import { workerClientForApp } from './app-client.js';
import { databaseRules } from './page-database-rules.js';
import {
  afterInPageBackend,
  inPageOnDisconnect,
  inPagePush,
  subscribeAfterInPageBackend,
} from './in-page-surface-wait.js';

type WorkerSnapshot = Awaited<ReturnType<typeof rtdbGet>>;

function wrapWorkerSnapshot(snapshot: WorkerSnapshot): ip.DataSnapshot {
  return new ip.DataSnapshot({
    key: snapshot.key,
    size: snapshot.size,
    priority: snapshot.priority,
    ref: snapshot.ref as unknown as ip.DatabaseReference,
    exists: () => snapshot.exists(),
    val: () => snapshot.val() as ip.JsonValue,
    child: (path) => wrapWorkerSnapshot(snapshot.child(path)),
    hasChild: (path) => snapshot.hasChild(path),
    hasChildren: () => snapshot.hasChildren(),
    exportVal: () => snapshot.exportVal() as ip.JsonValue,
    toJSON: () => snapshot.toJSON() as ip.JsonValue,
    forEach: (callback) => snapshot.forEach((childSnapshot) =>
      callback(wrapWorkerSnapshot(childSnapshot))),
  });
}

/**
 * The instance `getDatabase(app, url)` opens, as the production SDK resolves
 * it: the URL, else the app's `databaseURL`, else the project's default
 * instance. Throws the SDK's errors for a URL it rejects.
 */
function servedInstance(app: FirebaseApp, url: string | undefined): DatabaseInstance {
  const projectId = app.options.projectId;
  let databaseUrl = url || app.options.databaseURL;
  if (databaseUrl === undefined) {
    if (!projectId) {
      throw new Error("FIREBASE FATAL ERROR: Can't determine Firebase Database URL. Be sure to include  a Project ID when calling firebase.initializeApp(). ");
    }
    databaseUrl = `${defaultDatabaseInstanceName(projectId)}.firebaseio.com`;
  }
  return parseDatabaseUrl(databaseUrl);
}

/** One app's served databases: by `getDatabase` URL argument, and the
 *  instance root URLs already open, as production keys them. */
interface AppDatabases {
  byArgument: Map<string | undefined, ReturnType<typeof pyricGetDatabase>>;
  openUrls: Set<string>;
}

const workerDatabasesByApp = new WeakMap<FirebaseApp, AppDatabases>();

export const getDatabase = ((app?: FirebaseApp, url?: string) => {
  const resolved = app ?? getApp();
  markServiceUsed();
  if (!useWorker) {
    const handle = pyricGetDatabase(resolved, url);
    try {
      databaseRules.register(url || resolved.options.databaseURL, resolved.options.projectId);
    } catch {
      // Deleted app returning a cached handle: rules were already registered when opened.
    }
    return handle;
  }
  let databases = workerDatabasesByApp.get(resolved);
  if (databases === undefined) {
    databases = { byArgument: new Map(), openUrls: new Set() };
    workerDatabasesByApp.set(resolved, databases);
  }
  const existing = databases.byArgument.get(url);
  if (existing) return existing;
  const instance = servedInstance(resolved, url);
  // Production keeps one connection per instance per app. A second URL
  // argument that names an open instance is refused, not shared.
  if (databases.openUrls.has(instance.url)) {
    throw new Error('FIREBASE FATAL ERROR: Database initialized multiple times. Please make sure the format of the database URL matches with each database() call. ');
  }
  const projectId = resolved.options.projectId;
  // The legacy `https://<projectId>.firebaseio.com` names the default instance
  // too; the handle keeps that URL, as production reports it.
  const isDefault = isDefaultDatabaseInstance(instance.name, projectId);
  const client = workerClientForApp(resolved);
  const handle = Object.assign(
    new ip.Database(undefined, resolved),
    rtdbInstanceDatabase(rtdbGetDatabase(client), {
      ...(isDefault ? {} : { name: instance.name }),
      url: instance.url,
    }),
    { app: resolved },
  ) as ReturnType<typeof pyricGetDatabase>;
  databases.byArgument.set(url, handle);
  databases.openUrls.add(instance.url);
  return handle;
}) as typeof pyricGetDatabase;

export const ref = (useWorker ? rtdbRef : ip.ref) as typeof ip.ref;
export const child = (useWorker ? rtdbChild : ip.child) as typeof ip.child;
export const get = (
  useWorker
    ? (async (target: Parameters<typeof ip.get>[0]) =>
        wrapWorkerSnapshot(await rtdbGet(target as never)))
    : afterInPageBackend(ip.get)
) as typeof ip.get;
export const set = (useWorker ? rtdbSet : afterInPageBackend(ip.set)) as typeof ip.set;
export const update = (useWorker ? rtdbUpdate : afterInPageBackend(ip.update)) as typeof ip.update;
export const remove = (useWorker ? rtdbRemove : afterInPageBackend(ip.remove)) as typeof ip.remove;
export const push = (
  useWorker
    ? rtdbPush
    : ((target: ip.DatabaseReference, value?: unknown) =>
        inPagePush(
          (r) => ip.push(r),
          (r, nextValue) => ip.set(r, nextValue),
          target,
          value,
          (r, nextValue) => {
            validateWritablePath('push', r._path);
            validateWrite(nextValue, r._path, errorPrefix('push', 'value'), {
              checkInlinePriorities: true,
              checkServerValues: true,
            });
          },
        ))
) as typeof ip.push;
export const onValue = (
  useWorker
    ? ((
        target: Parameters<typeof ip.onValue>[0],
        callback: Parameters<typeof ip.onValue>[1],
        cancelOrOptions?: Parameters<typeof ip.onValue>[2],
        options?: Parameters<typeof ip.onValue>[3],
      ) => rtdbOnValue(
        target as never,
        (snapshot) => callback(wrapWorkerSnapshot(snapshot)),
        cancelOrOptions as never,
        options,
        callback,
      ))
    : subscribeAfterInPageBackend(ip.onValue)
) as typeof ip.onValue;
export const onChildAdded = (
  useWorker
    ? ((target: Parameters<typeof ip.onChildAdded>[0], callback: Parameters<typeof ip.onChildAdded>[1], cancelOrOptions?: Parameters<typeof ip.onChildAdded>[2], options?: Parameters<typeof ip.onChildAdded>[3]) =>
        rtdbOnChildAdded(target as never, (snapshot, previous) => callback(wrapWorkerSnapshot(snapshot), previous), cancelOrOptions as never, options, callback))
    : subscribeAfterInPageBackend(ip.onChildAdded)
) as typeof ip.onChildAdded;
export const onChildChanged = (
  useWorker
    ? ((target: Parameters<typeof ip.onChildChanged>[0], callback: Parameters<typeof ip.onChildChanged>[1], cancelOrOptions?: Parameters<typeof ip.onChildChanged>[2], options?: Parameters<typeof ip.onChildChanged>[3]) =>
        rtdbOnChildChanged(target as never, (snapshot, previous) => callback(wrapWorkerSnapshot(snapshot), previous), cancelOrOptions as never, options, callback))
    : subscribeAfterInPageBackend(ip.onChildChanged)
) as typeof ip.onChildChanged;
export const onChildRemoved = (
  useWorker
    ? ((target: Parameters<typeof ip.onChildRemoved>[0], callback: Parameters<typeof ip.onChildRemoved>[1], cancelOrOptions?: Parameters<typeof ip.onChildRemoved>[2], options?: Parameters<typeof ip.onChildRemoved>[3]) =>
        rtdbOnChildRemoved(target as never, (snapshot, previous) => callback(wrapWorkerSnapshot(snapshot), previous), cancelOrOptions as never, options, callback))
    : subscribeAfterInPageBackend(ip.onChildRemoved)
) as typeof ip.onChildRemoved;
export const onChildMoved = (
  useWorker
    ? ((target: Parameters<typeof ip.onChildMoved>[0], callback: Parameters<typeof ip.onChildMoved>[1], cancelOrOptions?: Parameters<typeof ip.onChildMoved>[2], options?: Parameters<typeof ip.onChildMoved>[3]) =>
        rtdbOnChildMoved(target as never, (snapshot, previous) => callback(wrapWorkerSnapshot(snapshot), previous), cancelOrOptions as never, options, callback))
    : subscribeAfterInPageBackend(ip.onChildMoved)
) as typeof ip.onChildMoved;
export const onDisconnect = (
  useWorker ? rtdbOnDisconnect : (target: ip.DatabaseReference) => inPageOnDisconnect(() => ip.onDisconnect(target))
) as typeof ip.onDisconnect;
export const OnDisconnect = (
  useWorker ? RtdbOnDisconnect : ip.OnDisconnect
) as typeof ip.OnDisconnect;
export const off = (useWorker ? rtdbOff : ip.off) as typeof ip.off;
export const increment = ip.increment;
export const serverTimestamp = (
  useWorker ? rtdbServerTimestamp : ip.serverTimestamp
) as typeof ip.serverTimestamp;
export const connectDatabaseEmulator = (
  useWorker ? rtdbConnectDatabaseEmulator : ip.connectDatabaseEmulator
) as typeof ip.connectDatabaseEmulator;

// ── Low-hanging-fruit exports (issue #149) ────────────────────────────────
// Served mode is always sandbox-backed (never a prod handle). The connection
// controls still cross the worker boundary because goOffline drains that
// port's one-shot onDisconnect queue; transport-selection controls remain
// honest no-ops in either runtime.
export const goOffline = (useWorker ? rtdbGoOffline : ip.goOffline) as typeof ip.goOffline;
export const goOnline = (useWorker ? rtdbGoOnline : ip.goOnline) as typeof ip.goOnline;
export const forceLongPolling = (() => {}) as typeof ip.forceLongPolling;
export const forceWebSockets = (() => {}) as typeof ip.forceWebSockets;
let enableLoggingEntry: typeof ip.enableLogging = ip.enableLogging;
if (useWorker) {
  enableLoggingEntry = rtdbEnableLogging;
}
export const enableLogging = enableLoggingEntry;

let refFromURLEntry: typeof ip.refFromURL = ip.refFromURL;
if (useWorker) {
  refFromURLEntry = rtdbRefFromURL as unknown as typeof ip.refFromURL;
}
export const refFromURL = refFromURLEntry;

export const runTransaction = (
  useWorker
    ? ((
        target: Parameters<typeof ip.runTransaction>[0],
        update: Parameters<typeof ip.runTransaction>[1],
        options?: Parameters<typeof ip.runTransaction>[2],
      ) =>
        rtdbRunTransaction(
          target as never,
          update as (current: unknown) => unknown,
          options,
        ).then((result) => new ip.TransactionResult(result.committed, wrapWorkerSnapshot(result.snapshot))))
    : afterInPageBackend(ip.runTransaction)
) as typeof ip.runTransaction;

export const query = (
  useWorker
    ? ((target: Parameters<typeof ip.query>[0], ...constraints: Parameters<typeof ip.query>[1][]) => {
        const built = ip.query(target, ...constraints);
        return {
          ...built,
          isEqual(other: ip.Query | null) {
            if (!other || typeof other !== 'object' || !('ref' in other) || !('_spec' in other)) return false;
            return Boolean(other.ref && typeof other.ref === 'object')
              && 'port' in built.ref
              && 'port' in other.ref
              && built.ref.port === other.ref.port
              && sameRtdbInstance(built.ref as never, other.ref as never)
              && built.ref._path === other.ref._path
              && queryIdentifier(built._spec) === queryIdentifier(other._spec);
          },
        };
      })
    : ip.query
) as typeof ip.query;
export const orderByChild = ip.orderByChild;
export const orderByKey = ip.orderByKey;
export const orderByPriority = ip.orderByPriority;
export const orderByValue = ip.orderByValue;
export const startAt = ip.startAt;
export const startAfter = ip.startAfter;
export const endAt = ip.endAt;
export const endBefore = ip.endBefore;
export const equalTo = ip.equalTo;
export const limitToFirst = ip.limitToFirst;
export const limitToLast = ip.limitToLast;

export const setPriority = (
  useWorker ? rtdbSetPriority : afterInPageBackend(ip.setPriority)
) as typeof ip.setPriority;
export const setWithPriority = (
  useWorker ? rtdbSetWithPriority : afterInPageBackend(ip.setWithPriority)
) as typeof ip.setWithPriority;

// Runtime constructors and type-only declarations expected by common
// `firebase/database` imports. Served worker results are wrapped above so the
// public handles, snapshots, constraints, and transaction results keep these
// observable constructor identities.
export const Database = ip.Database;
export const DataSnapshot = ip.DataSnapshot;
export const QueryConstraint = ip.QueryConstraint;
export const TransactionResult = ip.TransactionResult;
export type Database = ip.Database;
export type DataSnapshot = ip.DataSnapshot;
export type QueryConstraint = ip.QueryConstraint;
export type TransactionResult = ip.TransactionResult;
export type OnDisconnect = ip.OnDisconnect;
export type DatabaseReference = ip.DatabaseReference;
export type EmulatorMockTokenOptions = ip.EmulatorMockTokenOptions;
export type EventType = ip.EventType;
export type ListenOptions = ip.ListenOptions;
export type Query = ip.Query;
export type QueryConstraintType = ip.QueryConstraintType;
export type ThenableReference = ip.ThenableReference;
export type TransactionOptions = ip.TransactionOptions;
export type Unsubscribe = ip.Unsubscribe;
