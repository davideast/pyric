/**
 * The `firebase/firestore` surface the served page bundle (`./firestore.js`) and a
 * registered Node process (#1082) share.
 *
 * DUAL-PATH (Phase 3c): when a SharedWorker is available, the data ops route
 * to the ONE worker-hosted sandbox (multi-tab sync + IDB/`--persist`
 * durability); otherwise they run against the in-page sandbox — the unchanged
 * fallback. The branch is picked ONCE at module load (`useWorker`).
 *
 * The COMPLETE modular surface is exported on BOTH paths: a missing named
 * export fails the page at import time (the firebase/app failure class), so the
 * worker path fills the functions the thin worker-client lacks (`or`/`and`,
 * `Timestamp`, the client-cache config no-ops) right here.
 *
 * Browser-bundled by `../bundler.ts` through `./firestore.js`; a Node process
 * imports it through `@pyric/cli/register/client/firestore`.
 */
import * as ip from 'pyric/firestore';
import {
  applySettingsCacheMode,
  assertAndRecordAppFirestoreSettings,
  clearAppFirestoreDatabaseSettings,
  readDocumentAs,
  readQueryAs,
  recordImplicitAppFirestoreSettings,
} from 'pyric/firestore/internal';
import { resolvePendingFirestoreTargets } from '../firestore-rules-install.js';
import {
  afterInPageBackend,
  inPageBackendReady,
  inPageWriteBatch,
  subscribeAfterInPageBackend,
} from './in-page-surface-wait.js';
import { normalizeClientDatabaseId } from '../worker/client/firestore-database.js';
import { sandbox as pageSandbox } from './app-backend.js';
import {
  readDocumentAs as workerDocumentRead,
  readQueryAs as workerQueryRead,
  onSnapshotsInSync as workerOnSnapshotsInSync,
} from '../worker/client/firestore-reads.js';
import {
  disableNetwork as workerDisableNetwork,
  enableNetwork as workerEnableNetwork,
  waitForPendingWrites as workerWaitForPendingWrites,
} from '../worker/client/firestore-network.js';
import {
  clearIndexedDbPersistence as workerClearIndexedDbPersistence,
  documentSnapshotFromJSON as workerDocumentSnapshotFromJSON,
  loadBundle as workerLoadBundle,
  namedQuery as workerNamedQuery,
  onSnapshotResume as workerOnSnapshotResume,
  querySnapshotFromJSON as workerQuerySnapshotFromJSON,
} from '../worker/client/firestore-bundles-ssr.js';
import {
  enableIndexedDbPersistence as workerEnableIndexedDbPersistence,
  enableMultiTabIndexedDbPersistence as workerEnableMultiTabIndexedDbPersistence,
  ensureFirestoreConfigured as workerEnsureFirestoreConfigured,
  executeWrite as workerExecuteWrite,
  registerWorkerDbTeardown,
  terminate as workerTerminate,
} from '../worker/client/firestore-lifecycle.js';
import { connectFirestoreEmulator as workerConnectFirestoreEmulator } from '../worker/client/firestore-emulator.js';
import { getFirestore as pyricGetFirestore } from 'pyric/firestore';
import { markServiceUsed } from './service-use.js';
import * as wcRaw from '../worker/client.js';
import { useWorker } from './worker-runtime.js';
import { FirebaseError, getApp, type FirebaseApp } from 'pyric/app';
import { workerClientForApp } from './app-client.js';

// The worker client mirrors pyric/firestore's DATA surface (same names + arg
// shapes); cast so the picked bindings type-check against the canonical module.
// Members the worker client genuinely lacks (or/and/Timestamp/cache config) are
// handled explicitly below — NOT taken from this cast.
const wc = wcRaw as unknown as typeof ip;

/** The data-path implementation chosen at load. */
const D = useWorker ? wc : ip;

// ── Data ops — route to the worker-hosted or in-page sandbox ──────────────
export const onSnapshot = (useWorker ? wc.onSnapshot : subscribeAfterInPageBackend(ip.onSnapshot)) as typeof ip.onSnapshot;
export const collection = D.collection;
export const collectionGroup = D.collectionGroup;
export const doc = D.doc;
export const getDoc = (useWorker ? wc.getDoc : afterInPageBackend(ip.getDoc)) as typeof ip.getDoc;
export const getDocs = (useWorker ? wc.getDocs : afterInPageBackend(ip.getDocs)) as typeof ip.getDocs;
export const getCountFromServer = (
  useWorker ? wc.getCountFromServer : afterInPageBackend(ip.getCountFromServer)
) as typeof ip.getCountFromServer;
export const getAggregateFromServer = (
  useWorker ? wc.getAggregateFromServer : afterInPageBackend(ip.getAggregateFromServer)
) as typeof ip.getAggregateFromServer;
export const setDoc = (useWorker ? wc.setDoc : afterInPageBackend(ip.setDoc)) as typeof ip.setDoc;
export const addDoc = (useWorker ? wc.addDoc : afterInPageBackend(ip.addDoc)) as typeof ip.addDoc;
export const updateDoc = (useWorker ? wc.updateDoc : afterInPageBackend(ip.updateDoc)) as typeof ip.updateDoc;
export const deleteDoc = (useWorker ? wc.deleteDoc : afterInPageBackend(ip.deleteDoc)) as typeof ip.deleteDoc;
export const query = D.query;
export const where = D.where;
export const orderBy = D.orderBy;
export const limit = D.limit;
export const limitToLast = D.limitToLast;
export const startAt = D.startAt;
export const startAfter = D.startAfter;
export const endAt = D.endAt;
export const endBefore = D.endBefore;
export const runTransaction = (
  useWorker ? wc.runTransaction : afterInPageBackend(ip.runTransaction)
) as typeof ip.runTransaction;
export const writeBatch = (
  useWorker ? wc.writeBatch : (db: ip.Firestore) => inPageWriteBatch(() => ip.writeBatch(db))
) as typeof ip.writeBatch;
export const serverTimestamp = D.serverTimestamp;
export const increment = D.increment;
export const maximum = D.maximum;
export const minimum = D.minimum;
export const arrayUnion = D.arrayUnion;
export const arrayRemove = D.arrayRemove;
export const deleteField = D.deleteField;

// ── Value class — path-independent (builds data; the worker serializes it via
//    the shared codec) ──────────────────────────────────────────────────────
export const Timestamp = ip.Timestamp;
export const Bytes = ip.Bytes;
export const GeoPoint = ip.GeoPoint;
export const VectorValue = ip.VectorValue;
export const vector = ip.vector;

// ── Composite filters — path-independent (issue #144). The worker query
//    protocol carries the composite filter tree end-to-end: the client `or`/
//    `and` factories emit nested `FilterConstraintDescriptor`s, `query()`
//    embeds them in the query descriptor, and the host rebuilds them through
//    the REAL `pyric/firestore` `and`/`or` factories (see
//    `worker/host.ts` resolveConstraint + `worker/protocol.ts`
//    FilterConstraintDescriptor). So on BOTH paths `or`/`and` come from the
//    chosen data impl `D` — the worker client on the worker path, in-page
//    otherwise. Nested `and`/`or`/`where` composites and composition with
//    orderBy/limit all cross intact; malformed composites (empty / non-filter
//    operand) still raise the same modular-SDK TypeError. ────────────────────
export const or = D.or;
export const and = D.and;

// ── getFirestore — the canonical bare call returns the page's shared backend:
//    the worker ClientDb on the worker path, the in-page sandbox otherwise. ──
const workerFirestoreByApp = new WeakMap<FirebaseApp, Map<string, ReturnType<typeof pyricGetFirestore>>>();

function getOrCreateWorkerAppMap(app: FirebaseApp): Map<string, ReturnType<typeof pyricGetFirestore>> {
  const existing = workerFirestoreByApp.get(app);
  if (existing !== undefined) {
    return existing;
  }
  const created = new Map<string, ReturnType<typeof pyricGetFirestore>>();
  workerFirestoreByApp.set(app, created);
  return created;
}

export const getFirestore = ((appOrDbId?: FirebaseApp | string, databaseId?: string) => {
  let resolved: FirebaseApp;
  let effectiveDbId = databaseId;
  if (typeof appOrDbId === 'string') {
    resolved = getApp();
    effectiveDbId = appOrDbId;
  } else {
    resolved = appOrDbId ?? getApp();
  }
  markServiceUsed();
  if (!useWorker) {
    for (const notice of resolvePendingFirestoreTargets(pageSandbox, resolved.options?.projectId)) {
      console.info(`[pyric sandbox] ${notice}`);
    }
    return pyricGetFirestore(resolved, effectiveDbId);
  }
  const normalizedDb = normalizeClientDatabaseId(effectiveDbId);
  const dbKey = normalizedDb ?? '(default)';
  const byDb = getOrCreateWorkerAppMap(resolved);
  const existing = byDb.get(dbKey);
  if (existing !== undefined) {
    recordImplicitAppFirestoreSettings(resolved, effectiveDbId, existing);
    return existing;
  }
  const client = workerClientForApp(resolved);
  const rawHandle: {
    __kind: 'client-db';
    port: typeof client.port;
    app: FirebaseApp;
    type: 'firestore';
    databaseId?: string;
  } = {
    __kind: 'client-db',
    port: client.port,
    app: resolved,
    type: 'firestore',
  };
  if (normalizedDb !== undefined) {
    rawHandle.databaseId = normalizedDb;
  }
  const handle = rawHandle as unknown as ReturnType<typeof pyricGetFirestore>;
  registerWorkerDbTeardown(handle as object, () => {
    if (byDb.get(dbKey) === handle) {
      byDb.delete(dbKey);
    }
    clearAppFirestoreDatabaseSettings(resolved, effectiveDbId, handle);
  });
  byDb.set(dbKey, handle);
  recordImplicitAppFirestoreSettings(resolved, effectiveDbId, handle);
  return handle;
}) as typeof pyricGetFirestore;

// ── section 3c tier 2: ACCEPTED, sandbox-managed (no-op + one-time notice). ──────
// Apps configure client caching unconditionally; a missing named export
// fails the page at IMPORT time (the firebase/app failure class). None of
// these are emulated — the sandbox (in-page OR worker) IS the source of
// truth, so the client cache layer these configure has no role. Durable data
// is the worker's IDB (default) + `pyric dev --persist`. Path-independent.

let cacheNoticeShown = false;
function acceptedNoOp(name: string): void {
  if (cacheNoticeShown) return;
  cacheNoticeShown = true;
  console.info(
    `[pyric sandbox] ${name}(): client cache and persistence settings are accepted but unused. ` +
      'The Pyric sandbox is the source of truth. Durable state is the worker store or `pyric sandbox --persist`.',
  );
}

/** firebase's sentinel value, re-exported for settings parity. */
export const CACHE_SIZE_UNLIMITED = -1;

export function initializeFirestore(
  app?: Parameters<typeof ip.initializeFirestore>[0],
  settings?: ip.FirestoreSettings,
  databaseId?: string,
): ReturnType<typeof getFirestore> {
  if (settings && Object.keys(settings as object).length > 0) acceptedNoOp('initializeFirestore');
  if (!useWorker) {
    const resolvedInPage = app ?? getApp();
    markServiceUsed();
    const projectId = 'options' in resolvedInPage ? resolvedInPage.options?.projectId : undefined;
    for (const notice of resolvePendingFirestoreTargets(pageSandbox, projectId)) {
      console.info(`[pyric sandbox] ${notice}`);
    }
    return ip.initializeFirestore(resolvedInPage, settings, databaseId) as ReturnType<typeof getFirestore>;
  }
  const resolved = (app as FirebaseApp | undefined) ?? getApp();
  assertAndRecordAppFirestoreSettings(resolved, settings, databaseId);
  const handle = getFirestore(resolved, databaseId);
  applySettingsCacheMode(handle as object, settings, databaseId, resolved);
  return handle;
}

export function persistentLocalCache(
  settings?: ip.PersistentCacheSettings,
): ip.PersistentLocalCache {
  acceptedNoOp('persistentLocalCache');
  return ip.persistentLocalCache(settings);
}

export const memoryLocalCache = ip.memoryLocalCache;
export const persistentSingleTabManager = ip.persistentSingleTabManager;
export const persistentMultipleTabManager = ip.persistentMultipleTabManager;
export const getPersistentCacheIndexManager = ip.getPersistentCacheIndexManager;
export const enablePersistentCacheIndexAutoCreation = ip.enablePersistentCacheIndexAutoCreation;
export const disablePersistentCacheIndexAutoCreation = ip.disablePersistentCacheIndexAutoCreation;
export const deleteAllPersistentCacheIndexes = ip.deleteAllPersistentCacheIndexes;
export const setIndexConfiguration = ip.setIndexConfiguration;

export function enableIndexedDbPersistence(
  db?: unknown,
  persistenceSettings?: ip.PersistenceSettings,
): Promise<void> {
  acceptedNoOp('enableIndexedDbPersistence');
  if (db !== null && typeof db === 'object' && 'port' in db) {
    return workerEnableIndexedDbPersistence(
      db as Parameters<typeof workerEnableIndexedDbPersistence>[0],
      persistenceSettings,
    );
  }
  if (db !== null && typeof db === 'object' && ip.TARGET_SYMBOL in db) {
    return ip.enableIndexedDbPersistence(db as ip.Firestore, persistenceSettings);
  }
  return Promise.reject(
    new FirebaseError('invalid-argument', 'Expected first argument to enableIndexedDbPersistence() to be a Firestore instance.'),
  );
}

export function enableMultiTabIndexedDbPersistence(db?: unknown): Promise<void> {
  acceptedNoOp('enableMultiTabIndexedDbPersistence');
  if (db !== null && typeof db === 'object' && 'port' in db) {
    return workerEnableMultiTabIndexedDbPersistence(
      db as Parameters<typeof workerEnableMultiTabIndexedDbPersistence>[0],
    );
  }
  if (db !== null && typeof db === 'object' && ip.TARGET_SYMBOL in db) {
    return ip.enableMultiTabIndexedDbPersistence(db as ip.Firestore);
  }
  return Promise.reject(
    new FirebaseError('invalid-argument', 'Expected first argument to enableMultiTabIndexedDbPersistence() to be a Firestore instance.'),
  );
}

const startedSurfaceHandles = new WeakSet<object>();
const terminatedSurfaceHandles = new WeakSet<object>();

export function clearIndexedDbPersistence(db?: unknown): Promise<void> {
  acceptedNoOp('clearIndexedDbPersistence');
  if (db !== null && typeof db === 'object' && 'port' in db) {
    return workerClearIndexedDbPersistence(db as Parameters<typeof workerClearIndexedDbPersistence>[0]);
  }
  if (
    db !== null
    && typeof db === 'object'
    && !(ip.TARGET_SYMBOL in db)
    && startedSurfaceHandles.has(db)
    && !terminatedSurfaceHandles.has(db)
  ) {
    throw new FirebaseError(
      'failed-precondition',
      'Persistence can only be cleared before a Firestore instance is initialized or after it is terminated.',
    );
  }
  return ip.clearIndexedDbPersistence(db as ip.Firestore);
}

export async function waitForPendingWrites(db?: unknown): Promise<void> {
  if (db !== null && typeof db === 'object' && 'port' in db) {
    return workerWaitForPendingWrites(db as Parameters<typeof workerWaitForPendingWrites>[0]);
  }
  if (db !== null && typeof db === 'object') {
    startedSurfaceHandles.add(db);
  }
  if (db !== null && typeof db === 'object' && ip.TARGET_SYMBOL in db) {
    const ready = inPageBackendReady();
    if (ready !== null) await ready;
    return ip.waitForPendingWrites(db as ip.Firestore);
  }
}

export async function disableNetwork(db?: unknown): Promise<void> {
  if (db !== null && typeof db === 'object' && 'port' in db) {
    return workerDisableNetwork(db as Parameters<typeof workerDisableNetwork>[0]);
  }
  if (db !== null && typeof db === 'object') {
    startedSurfaceHandles.add(db);
  }
  if (db !== null && typeof db === 'object' && ip.TARGET_SYMBOL in db) {
    const ready = inPageBackendReady();
    if (ready !== null) await ready;
    return ip.disableNetwork(db as ip.Firestore);
  }
}

export async function enableNetwork(db?: unknown): Promise<void> {
  if (db !== null && typeof db === 'object' && 'port' in db) {
    return workerEnableNetwork(db as Parameters<typeof workerEnableNetwork>[0]);
  }
  if (db !== null && typeof db === 'object') {
    startedSurfaceHandles.add(db);
  }
  if (db !== null && typeof db === 'object' && ip.TARGET_SYMBOL in db) {
    const ready = inPageBackendReady();
    if (ready !== null) await ready;
    return ip.enableNetwork(db as ip.Firestore);
  }
}

/**
 * Terminates only the selected Firestore handle on either plane: operations on
 * that handle or its refs reject `failed-precondition` and owned listeners
 * stop, while sibling instances, other services, and shared sandboxes (including
 * other tabs connected to the SharedWorker or Node host) remain alive.
 */
export async function terminate(db?: unknown): Promise<void> {
  if (db !== null && typeof db === 'object' && 'port' in db) {
    return workerTerminate(db as Parameters<typeof workerTerminate>[0]);
  }
  if (db !== null && typeof db === 'object') {
    terminatedSurfaceHandles.add(db);
  }
  const ready = inPageBackendReady();
  if (ready !== null) await ready;
  return ip.terminate(db as Parameters<typeof ip.terminate>[0]);
}

export function ensureFirestoreConfigured(db?: unknown): object {
  if (db !== null && typeof db === 'object' && 'port' in db) {
    return workerEnsureFirestoreConfigured(db);
  }
  if (db !== null && typeof db === 'object' && ip.TARGET_SYMBOL in db) {
    const configured = ip.ensureFirestoreConfigured(db as ip.Firestore);
    startedSurfaceHandles.add(db);
    return configured;
  }
  throw new FirebaseError(
    'invalid-argument',
    'Expected first argument to ensureFirestoreConfigured() to be a Firestore instance.',
  );
}

export function executeWrite(
  db?: unknown,
  mutations?: readonly unknown[],
): Promise<void> {
  if (db !== null && typeof db === 'object' && 'port' in db) {
    return workerExecuteWrite(db, mutations as readonly unknown[]);
  }
  if (db !== null && typeof db === 'object' && ip.TARGET_SYMBOL in db) {
    const ready = inPageBackendReady();
    const run = () => ip.executeWrite(db as ip.Firestore, mutations as readonly unknown[]);
    const writePromise = ready === null ? run() : ready.then(run);
    startedSurfaceHandles.add(db);
    return writePromise;
  }
  throw new FirebaseError(
    'invalid-argument',
    'Expected first argument to executeWrite() to be a Firestore instance.',
  );
}

// ── tier-1 cache-init + get-from-* + log-level + snapshot-sync (issue #144,
//    tier-1 pass). Aliases and honest no-op config tokens — see
//    `packages/pyric/src/firestore/index.ts`'s tier-1 section for the full
//    rationale. `memoryEagerGarbageCollector`/`memoryLruGarbageCollector` and
//    `setLogLevel` are path-independent (no data routing), so they delegate
//    straight to `pyric/firestore`. `getDocFromServer`/`getDocFromCache` and
//    their plural forms MUST route through `D` (the worker-vs-in-page pick)
//    like `getDoc`/`getDocs` above, not straight to `ip`, so they read from
//    whichever backend this page actually uses. ─────────────────────────────

export const memoryEagerGarbageCollector = ip.memoryEagerGarbageCollector;
export const memoryLruGarbageCollector = ip.memoryLruGarbageCollector;
export const setLogLevel = ip.setLogLevel;

// Route server/cache reads through the active backend so per-client cache
// views and offline unavailable checks apply while preserving each method name.
const documentRead = useWorker
  ? workerDocumentRead as unknown as typeof readDocumentAs
  : afterInPageBackend(readDocumentAs);
const queryRead = useWorker
  ? workerQueryRead as unknown as typeof readQueryAs
  : afterInPageBackend(readQueryAs);
export const getDocFromServer: typeof ip.getDoc = ref => documentRead(ref, 'getDocFromServer');
export const getDocsFromServer: typeof ip.getDocs = query => queryRead(query, 'getDocsFromServer');
export const getDocFromCache: typeof ip.getDoc = <T = ip.DocumentData>(
  ref: ip.DocumentReference<T>,
): Promise<ip.DocumentSnapshot<T>> => {
  if (ref !== null && typeof ref === 'object' && 'port' in ref) {
    return workerDocumentRead(ref as unknown as Parameters<typeof workerDocumentRead>[0], 'getDocFromCache') as unknown as Promise<ip.DocumentSnapshot<T>>;
  }
  const ready = inPageBackendReady();
  return ready === null ? ip.getDocFromCache(ref) : ready.then(() => ip.getDocFromCache(ref));
};
export const getDocsFromCache: typeof ip.getDocs = <T = ip.DocumentData>(
  query: ip.Query<T>,
): Promise<ip.QuerySnapshot<T>> => {
  if (query !== null && typeof query === 'object' && 'port' in query) {
    return workerQueryRead(query as unknown as Parameters<typeof workerQueryRead>[0], 'getDocsFromCache') as unknown as Promise<ip.QuerySnapshot<T>>;
  }
  const ready = inPageBackendReady();
  return ready === null ? ip.getDocsFromCache(query) : ready.then(() => ip.getDocsFromCache(query));
};

/**
 * Local no-op reimplementation rather than delegating to `ip.onSnapshotsInSync`:
 * on the worker path `db` is a `ClientDb`, not a `pyric/firestore` `Firestore`
 * handle, so it doesn't carry the `TARGET_SYMBOL` brand `ip.onSnapshotsInSync`
 * dispatches on. Fires the callback once the current microtask queue settles —
 * same honest approximation as the in-page implementation — on both paths.
 */
export function onSnapshotsInSync(
  db: unknown,
  observerOrCallback: (() => void) | { next?: () => void },
): () => void {
  if (db && typeof db === 'object' && 'port' in db) {
    return workerOnSnapshotsInSync(
      db as Parameters<typeof workerOnSnapshotsInSync>[0],
      observerOrCallback,
    );
  }
  if (db && typeof db === 'object' && ip.TARGET_SYMBOL in db) {
    return ip.onSnapshotsInSync(db as ip.Firestore, observerOrCallback);
  }
  let cb: (() => void) | undefined;
  if (typeof observerOrCallback === 'function') {
    cb = observerOrCallback;
  } else if (typeof observerOrCallback.next === 'function') {
    cb = observerOrCallback.next.bind(observerOrCallback);
  }
  let cancelled = false;
  queueMicrotask(() => {
    if (!cancelled && cb) cb();
  });
  return () => {
    cancelled = true;
  };
}

export {
  AbstractUserDataWriter,
  AggregateField,
  AggregateQuerySnapshot,
  CollectionReference,
  DocumentReference,
  DocumentSnapshot,
  FieldPath,
  FieldValue,
  Firestore,
  FirestoreError,
  LoadBundleTask,
  PersistentCacheIndexManager,
  Query,
  QueryCompositeFilterConstraint,
  QueryConstraint,
  QueryDocumentSnapshot,
  QueryEndAtConstraint,
  QueryFieldFilterConstraint,
  QueryLimitConstraint,
  QueryOrderByConstraint,
  QuerySnapshot,
  QueryStartAtConstraint,
  SnapshotMetadata,
  Transaction,
  WriteBatch,
  aggregateFieldEqual,
  aggregateQuerySnapshotEqual,
  average,
  count,
  documentId,
  sum,
} from 'pyric/firestore';

export * from './unsupported/firestore.js';

import { refEqual as workerRefEqual } from '../worker/client/firestore-reference-equality.js';
export const refEqual = (useWorker ? workerRefEqual : ip.refEqual) as typeof ip.refEqual;

let chosenLoadBundle: typeof ip.loadBundle = ip.loadBundle;
let chosenNamedQuery: typeof ip.namedQuery = ip.namedQuery;
let chosenDocFromJson: typeof ip.documentSnapshotFromJSON = ip.documentSnapshotFromJSON;
let chosenQueryFromJson: typeof ip.querySnapshotFromJSON = ip.querySnapshotFromJSON;
let chosenOnSnapshotResume: typeof ip.onSnapshotResume = subscribeAfterInPageBackend(
  ip.onSnapshotResume as (...args: unknown[]) => () => void,
) as typeof ip.onSnapshotResume;
if (useWorker) {
  chosenLoadBundle = workerLoadBundle as unknown as typeof ip.loadBundle;
  chosenNamedQuery = workerNamedQuery as unknown as typeof ip.namedQuery;
  chosenDocFromJson = workerDocumentSnapshotFromJSON as unknown as typeof ip.documentSnapshotFromJSON;
  chosenQueryFromJson = workerQuerySnapshotFromJSON as unknown as typeof ip.querySnapshotFromJSON;
  chosenOnSnapshotResume = workerOnSnapshotResume as unknown as typeof ip.onSnapshotResume;
}
export const loadBundle = chosenLoadBundle;
export const namedQuery = chosenNamedQuery;
export const documentSnapshotFromJSON = chosenDocFromJson;
export const querySnapshotFromJSON = chosenQueryFromJson;
export const onSnapshotResume = chosenOnSnapshotResume;

/** The served sandbox already provides the local backend; validates lifecycle and options. */
export function connectFirestoreEmulator(
  db: unknown,
  host: string,
  port: number,
  options?: ip.ConnectFirestoreEmulatorOptions,
): void {
  if (db !== null && typeof db === 'object' && 'port' in db) {
    workerConnectFirestoreEmulator(
      db as Parameters<typeof workerConnectFirestoreEmulator>[0],
      host,
      port,
      options,
    );
    return;
  }
  if (db !== null && typeof db === 'object' && ip.TARGET_SYMBOL in db) {
    if (startedSurfaceHandles.has(db) && !terminatedSurfaceHandles.has(db)) {
      throw new FirebaseError(
        'failed-precondition',
        'Firestore has already been started and its settings can no longer be changed. You can only modify settings before calling any other methods on a Firestore object.',
      );
    }
    ip.connectFirestoreEmulator(db as ip.Firestore, host, port, options);
    return;
  }
  throw new FirebaseError(
    'invalid-argument',
    'Expected first argument to connectFirestoreEmulator() to be a Firestore instance.',
  );
}
