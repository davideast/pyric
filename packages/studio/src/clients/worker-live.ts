import { EventHistory, OBSERVATION_HISTORY_LIMITS } from 'pyric/sandbox/internal';
import { connectHostedStudio } from './hosted-runtime.js';
import { readHostedTarget } from '@pyric/cli/serve/worker';
/**
 * Studio live data plane: the bridge to the LIVE SharedWorker backend
 * (Wave 2.5a). This is the connective tissue that lets the Studio Vite app reach
 * the SAME `pyric-shared-worker` sandbox the served app + the agent operate, so
 * Studio is "an admin/impersonating client of the same SharedWorker sandbox"
 * (per the design rationale) rather than a separate mirror.
 *
 * WHAT IT WRAPS
 * -------------
 * `@pyric/cli/serve/worker` (the browser-safe worker CLIENT, leaf, engine-free)
 * mirrors `pyric/firestore` + `pyric/auth` over the worker `MessagePort` and now
 * ALSO exposes:
 *   - `subscribeEvents`/`eventHistory`: the unified `onEvent`/`history()` stream,
 *   - `setLens`: the per-op auth lens (`admin` / `as:<uid>` / `app-session`),
 *
 * This module adapts those into the seam shapes Studio's features already expect:
 *   - F1 Action Center: an `EventFeed` (`{ history, subscribe }`), built from the
 *     worker's `subscribeEvents` (history-first batch then live events).
 *   - F2 viewer/editor: the worker `ClientDb` + `setLens` for admin / view-as-user.
 *   - F3 rules-debug: `setLens({mode:'as',uid})` for "re-run as the user".
 *
 * BROWSER-ONLY. `connectWorkerLive()` returns `null` when no `SharedWorker` is
 * present (SSR / unsupported browser / tests) so the env can fall back to the
 * HTTP-only path. Never throws on a missing SharedWorker.
 */

import type { SandboxEvent, SandboxSnapshot } from 'pyric/sandbox';
import { isSessionResetBoundary } from '../events/fold.js';
import type { Auth } from 'pyric/auth';
import type { FirebaseStorage } from 'pyric/storage';
import type { FirestoreApi } from '@pyric/ui/firestore';
import type { AuthApi } from '@pyric/ui/auth';
import type { StorageApi } from '@pyric/ui/storage';
import {
  createStudioWorkerRuntime,
  type StudioWorkerRuntime,
} from './worker-runtime.js';
import {
  getFirestore as workerGetFirestore,
  withDatabaseId,
  setOpIssuer,
  getAuth as workerGetAuth,
  getStorage as workerGetStorage,
  ref as workerStorageRef,
  listAll as workerStorageListAll,
  getMetadata as workerStorageGetMetadata,
  getBlob as workerStorageGetBlob,
  uploadBytes as workerStorageUploadBytes,
  uploadBytesResumable as workerStorageUploadBytesResumable,
  deleteObject as workerStorageDeleteObject,
  getSnapshot as workerGetSnapshot,
  resetAll as workerResetAll,
  getWorkerInstanceId,
  exportWorkerState,
  importWorkerState,
  saveWorkerCheckpoint,
  listWorkerCheckpoints,
  restoreWorkerCheckpoint,
  deleteWorkerCheckpoint,
  type WorkerCheckpoint,
  subscribeEvents,
  setLens as workerSetLens,
  getLens as workerGetLens,
  startPresence,
  subscribePresence as workerSubscribePresence,
  listRootCollections as workerListRootCollections,
  listSubcollections as workerListSubcollections,
  adminListDocuments as workerAdminListDocuments,
  listUsers as workerListUsers,
  adminCreateUser as workerAdminCreateUser,
  adminUpdateUser as workerAdminUpdateUser,
  adminDeleteUser as workerAdminDeleteUser,
  adminClearUsers as workerAdminClearUsers,
  getProviderConfig as workerGetProviderConfig,
  setProviderConfig as workerSetProviderConfig,
  adminReadRtdbState as workerAdminReadRtdbState,
  adminSetRtdbValue as workerAdminSetRtdbValue,
  adminUpdateRtdbValue as workerAdminUpdateRtdbValue,
  adminDeleteRtdbValue as workerAdminDeleteRtdbValue,
  adminSubscribeRtdbValue as workerAdminSubscribeRtdbValue,
  collection as workerCollection,
  doc as workerDoc,
  getDoc as workerGetDoc,
  getDocs as workerGetDocs,
  onSnapshot as workerOnSnapshot,
  setDoc as workerSetDoc,
  deleteDoc as workerDeleteDoc,
  addDoc as workerAddDoc,
  query as workerQuery,
  limit as workerLimit,
  startAfter as workerStartAfter,
  type ClientDb,
  type PresenceSnapshot,
  type PresenceSession,
  readPyricRuntimeManifest,
  workerNameForEpoch,
  disconnectClient,
} from '@pyric/cli/serve/worker';

export type { PresenceSnapshot };

interface EpochStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

interface RuntimeDocument {
  querySelector(selector: string): { getAttribute(name: string): string | null } | null;
}

/** Resolve the exact worker URL + active generation shared with served apps. */
export function studioWorkerConnection(options: {
  workerUrl?: string;
  document?: RuntimeDocument;
  storage?: EpochStorage;
} = {}): { url: string; name: string } {
  const manifest = readPyricRuntimeManifest(
    options.document ?? (typeof document === 'undefined' ? undefined : document),
  );
  let storage = options.storage;
  if (!storage) {
    try {
      storage = typeof localStorage === 'undefined' ? undefined : localStorage;
    } catch {
      storage = undefined;
    }
  }
  return {
    url: options.workerUrl ?? manifest.worker.url,
    name: workerNameForEpoch(manifest.worker.servedEpoch, storage),
  };
}

/**
 * The per-op auth lens Studio drives. Mirrors `pyric/sandbox`'s `AuthLens` /
 * the worker client's lens, re-declared structurally so this module doesn't
 * type-depend on the sandbox engine surface.
 */
export type StudioLens =
  | { mode: 'admin' }
  | { mode: 'as'; uid: string }
  | { mode: 'app-session' };

/**
 * A `{ history, subscribe }` source of `SandboxEvent`s. Structurally identical
 * to F1's `EventFeed` (`features/action-center/feed.ts`), kept as a local
 * declaration so this client (the env layer) doesn't import a feature module.
 */
export interface LiveEventFeed {
  history(): readonly SandboxEvent[];
  subscribe(cb: (event: SandboxEvent) => void): () => void;
}

/**
 * The live data plane handed to features when a SharedWorker is reachable.
 * Each field feeds a specific Wave-2 feature seam (see the file header).
 */
export interface WorkerLivePlane {
  /** The worker-backed Firestore handle (carries the `MessagePort`). */
  db: ClientDb;
  /** Resolve a worker-backed Firestore handle scoped to `databaseId` (`(default)` when omitted). */
  dbFor(databaseId?: string): ClientDb;
  /** Worker version state and the explicit replacement action for Studio. */
  runtime: StudioWorkerRuntime;
  /** F1: the unified event stream as an `EventFeed`. */
  feed: LiveEventFeed;
  /** Set the per-op auth lens (admin / impersonate / app-session). */
  setLens(lens: StudioLens | undefined): void;
  /** Read the active lens back (Studio UI reflects it). */
  getLens(): StudioLens | undefined;
  /** F2 data browse: enumerate root collection ids over the worker keyspace.
   *  Coalesced: at most one request in flight, and every call made while one
   *  is in flight shares a single follow-up request. */
  listRootCollections(databaseId?: string): Promise<string[]>;
  /** F2 data browse: enumerate subcollection ids under a document path. */
  listSubcollections(docPath: string, databaseId?: string): Promise<string[]>;
  /** F2 data browse: phantom-inclusive document listing for a collection path
   *  (`phantom: true` = a "missing" parent -- descendants but no stored doc). */
  listDocuments(
    collectionPath: string,
    databaseId?: string,
  ): Promise<{ path: string; phantom?: boolean }[]>;
  /** RTDB browse: read the full worker-backed RTDB tree with the admin lens. */
  readRtdbState(instance?: string): Promise<unknown>;
  /** RTDB browse: replace a node with the admin lens. */
  setRtdbValue(path: string, value: unknown, instance?: string): Promise<void>;
  /** RTDB browse: shallow-update a node with the admin lens. */
  updateRtdbValue(
    path: string,
    values: Record<string, unknown>,
    instance?: string,
  ): Promise<void>;
  /** RTDB browse: delete a node with the admin lens. */
  deleteRtdbValue(path: string, instance?: string): Promise<void>;
  /** RTDB viewer: live value subscription at a path with the admin lens --
   *  `next` fires with the subtree's plain JSON value on subscribe and after
   *  every write. Returns the unsubscribe. */
  subscribeRtdbValue(
    path: string,
    next: (value: unknown) => void,
    error?: (err: unknown) => void,
    instance?: string,
  ): () => void;
  /**
   * F2 data browse: the worker client's modular Firestore fns as an injectable
   * {@link FirestoreApi} bundle. Studio feeds this to `@pyric/ui`'s
   * `FirestoreApiProvider` so the data grids drive the LIVE worker backend (the
   * worker handles/snapshots are runtime-compatible with the in-process shapes
   * the grids use, so the bundle is cast to the in-process signatures here).
   */
  firestoreApi: FirestoreApi;
  /** F2 data browse: the worker-backed Auth handle (the user DB the served app
   *  + agent share). Passed to `useAuthUsers` as the auth handle. */
  auth: Auth;
  /** F2 data browse: the worker auth admin ops as an injectable {@link AuthApi}
   *  bundle (Studio feeds it to `@pyric/ui`'s `AuthApiProvider`). `subscribeUsers`
   *  re-lists on the worker event feed (coarse "user DB changed"), and
   *  `listUsers` is coalesced like {@link listRootCollections}. */
  authApi: AuthApi;
  /** F2 data browse: the worker-backed Storage handle (the object store the
   *  served app + agent share). Passed to the storage hooks as the handle. */
  storage: FirebaseStorage;
  /** F2 data browse: the worker storage ops as an injectable {@link StorageApi}
   *  bundle (Studio feeds it to `@pyric/ui`'s `StorageApiProvider`). */
  storageApi: StorageApi;
  /** F4 rules re-run: export the worker sandbox snapshot. Studio forks it
   *  locally to test a denied op against edited rules / re-issue as the user,
   *  on a throwaway branch (no live mutation). */
  getSnapshot(): Promise<SandboxSnapshot>;
  /** Sandbox-owned full reset (issue #359): `sandbox.resetAll()` on the worker
   *  -- Firestore env + signed-in session + EVERY registered persistable
   *  service (auth users, RTDB tree, storage objects). Resolves once the
   *  worker acks (all services finished clearing). */
  resetAll(): Promise<{ errors: string[] }>;
  /** Stable per-SharedWorker instance id, so the UI can tell WHICH sandbox
   *  instance this is -- the same `localhost:<port>` in a different browser
   *  profile is a separate instance. Studio renders a human-friendly slug. */
  instanceId(): Promise<string>;
  /** Phase 2 (transfer): export the full sandbox state as a portable bundle
   *  string. Download it, then {@link importState} it into another instance. */
  exportState(): Promise<string>;
  /** Phase 2 (clobber): replace this sandbox's ENTIRE state with a bundle. */
  importState(bundle: string): Promise<void>;
  /** Save the whole sandbox under a name, replacing whatever that name held. */
  saveState(name: string): Promise<void>;
  /** This instance's saved states, with when each was taken and its counts. */
  listStates(): Promise<WorkerCheckpoint[]>;
  /** Clobber: replace the whole sandbox with a named saved state. */
  restoreState(name: string): Promise<void>;
  /** Delete one saved state. */
  deleteState(name: string): Promise<void>;
  /**
   * Connected-page presence (#227): this Studio tab's logical client id, so
   * the shell can label the matching registry entry "This page".
   */
  presenceClientId: string;
  /** Live presence snapshots from the SharedWorker (authoritative). */
  subscribePresence(cb: (snapshot: PresenceSnapshot) => void): () => void;
  /** Stop page-lifetime listeners, presence, and worker replacement observers. */
  dispose(): Promise<void>;
}

/**
 * URL of the served SharedWorker script under `pyric dev`. The worker is
 * served at the SDK namespace; this is the stable path the served page uses.
 */
export const DEFAULT_WORKER_URL = '/__pyric/sdk/worker.js';

/**
 * Build a {@link LiveEventFeed} over the worker client's event channel.
 *
 * `subscribeEvents` delivers the initial `history()` as the FIRST batch, then
 * one live event per subsequent batch. Because the worker round-trip is async,
 * an early subscriber reads an empty `feed.history()` before subscribing, so
 * the history batch is fanned out to live subscribers as well as stored in
 * `history` for late `history()` readers. One worker subscription backs all
 * subscribers, opening on first subscribe and closing on last unsubscribe.
 */
function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  if (typeof value !== 'object' || value === null) return false;
  return 'then' in value && typeof value.then === 'function';
}

function deliverFeedEvent(cb: (event: SandboxEvent) => void, event: SandboxEvent): void {
  try {
    const result: unknown = cb(event);
    if (isPromiseLike(result)) {
      void Promise.resolve(result).catch((rejection: unknown) => {
        console.error('pyric: Uncaught rejection in Studio event feed subscriber:', rejection);
      });
    }
  } catch (error: unknown) {
    console.error('pyric: Uncaught Error in Studio event feed subscriber:', error);
  }
}

export function workerEventFeed(db: ClientDb): LiveEventFeed {
  // The running snapshot of events seen so far (history + live), kept so a late
  // `feed.history()` call returns the backlog.
  const history = new EventHistory(OBSERVATION_HISTORY_LIMITS);
  let sawHistory = false;
  const subscribers = new Set<(event: SandboxEvent) => void>();
  let workerUnsub: (() => void) | null = null;

  function ensureWorkerSub(): void {
    if (workerUnsub) return;
    workerUnsub = subscribeEvents(db, (events) => {
      const isHistoryBatch = !sawHistory;
      sawHistory = true;
      // The first batch is the full `history()` snapshot (REPLACES the
      // snapshot); subsequent batches are live (append). Either way each
      // event folds through the session rule: a reset `session_boundary`
      // drops everything before it (see `events/fold.ts`) so the running
      // snapshot mirrors the worker's now-cleared `history()` -- pre-fix it
      // kept the wiped session's traffic forever (issue #359 extension).
      if (isHistoryBatch) history.clear();
      for (const event of events) {
        if (isSessionResetBoundary(event)) history.clear();
        history.append(event);
      }
      // Fan EVERY event (history backlog included) out to subscribers with
      // per-subscriber isolation so one throwing observer cannot abort delivery.
      for (const event of events) {
        for (const cb of [...subscribers]) {
          if (!subscribers.has(cb)) continue;
          deliverFeedEvent(cb, event);
        }
      }
    });
  }

  return {
    history: () => history.snapshot(),
    subscribe: (cb) => {
      // CONSUMER CONTRACT (matches `useActionDigest`): read `history()` THEN
      // `subscribe()`. The FIRST subscriber sees an empty `history()` (the
      // worker round-trip is in flight) and receives the backlog via this
      // subscription; a LATER subscriber reads the now-populated `history()` and
      // only streams new events. Either way each event is folded exactly once.
      subscribers.add(cb);
      ensureWorkerSub();
      return () => {
        subscribers.delete(cb);
        if (subscribers.size === 0 && workerUnsub) {
          workerUnsub();
          workerUnsub = null;
          // Reset so a later re-subscribe re-seeds history from the worker.
          sawHistory = false;
          history.clear();
        }
      };
    },
  };
}

/**
 * Wrap a read so repeated calls cost at most two requests per burst.
 *
 * The event feed delivers its history batch one event at a time, and the
 * subscribers that re-read on each event would otherwise send one request per
 * event in a single synchronous loop. The worker client refuses requests past
 * its pending-operation budget, so a long history would fail the reads.
 *
 * A call with nothing in flight sends a request. A call made while a request is
 * in flight sends nothing; it waits for one follow-up request, sent when the
 * current one settles, and every such call receives that follow-up's result.
 * The follow-up starts after the in-flight read settles, so it observes every
 * change that prompted the calls waiting on it.
 */
function coalesceReads<T>(read: () => Promise<T>): () => Promise<T> {
  let inFlight = false;
  let followUp: {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason: unknown) => void;
  } | null = null;

  const start = (): Promise<T> => {
    inFlight = true;
    const request = (async () => read())();
    const settle = () => {
      inFlight = false;
      const waiting = followUp;
      followUp = null;
      if (waiting) start().then(waiting.resolve, waiting.reject);
    };
    request.then(settle, settle);
    return request;
  };

  return () => {
    if (!inFlight) return start();
    if (!followUp) {
      let resolve!: (value: T) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      followUp = { promise, resolve, reject };
    }
    return followUp.promise;
  };
}

/**
 * Connect Studio to the live SharedWorker backend, returning the {@link WorkerLivePlane},
 * or `null` when no `SharedWorker` is available (SSR / unsupported browser /
 * tests), so the env can fall back to the HTTP-only path. Never throws.
 *
 * The returned plane shares ONE worker port across the Firestore handle, the
 * event feed and the lens, so a `setLens(...)` choice applies to the same
 * backend the feed observes (the single-backend invariant).
 */
export function connectWorkerLive(
  workerUrl: string = DEFAULT_WORKER_URL,
): WorkerLivePlane | null {
  const hostedTarget = readHostedTarget();
  const isHosted = hostedTarget !== null;
  const hasNoTransport = !isHosted && typeof SharedWorker === 'undefined';
  if (hasNoTransport) return null;
  // Studio declares itself the issuer of every op THIS bundle's worker
  // client constructs (data viewers, typeahead index, seed actions) so the
  // traffic stream can attribute -- and filter -- Studio-driven ops. The
  // served app runs its own bundle instance and stays untagged; bridge
  // relays forward verbatim (see @pyric/cli serve/worker client).
  setOpIssuer('studio');
  const hosted = isHosted ? connectHostedStudio(hostedTarget) : null;
  let db: ClientDb;
  const hasHostedConnection = hosted !== null;
  if (hasHostedConnection) {
    db = hosted.db;
  } else try {
    const worker = studioWorkerConnection({ workerUrl });
    db = workerGetFirestore(worker.url, worker.name);
  } catch {
    // getFirestore throws if SharedWorker construction fails (e.g. file://),
    // treat as "no live plane" so the env falls back cleanly.
    return null;
  }
  let epochStorage: EpochStorage | undefined;
  try {
    const hasStorage = typeof localStorage !== 'undefined';
    epochStorage = hasStorage ? localStorage : undefined;
  } catch {
    epochStorage = undefined;
  }
  const hasDocument = typeof document !== 'undefined';
  const runtime = hosted?.runtime ?? createStudioWorkerRuntime({
    db,
    servedEpoch: readPyricRuntimeManifest(
      hasDocument ? document : undefined,
    ).worker.servedEpoch,
    storage: epochStorage,
  });
  // Data viewers are admin-only. Pin the lens synchronously, before React can
  // mount a child hook and register its first onSnapshot subscription. The
  // previous effect-time initialization raced child passive effects, leaving
  // the first collection/document listeners frozen to the app session.
  workerSetLens({ mode: 'admin' });

  // Register this Studio page in the shared presence registry (#227).
  const presence: PresenceSession = startPresence({ db, kind: 'studio' });

  // One feed shared by F1 and the auth `subscribeUsers` re-list signal. One auth
  // handle reusing the same port (the single-backend invariant).
  const feed = workerEventFeed(db);
  const authHandle = workerGetAuth(db);
  let disposed = false;

  const scopedDbs = new Map<string, ClientDb>();
  const dbFor = (databaseId?: string): ClientDb => {
    if (databaseId === undefined || databaseId === '' || databaseId === '(default)') {
      return db;
    }
    const existing = scopedDbs.get(databaseId);
    if (existing !== undefined) return existing;
    const created = withDatabaseId(db, databaseId);
    scopedDbs.set(databaseId, created);
    return created;
  };
  const coalescedRootsByDb = new Map<string, () => Promise<string[]>>();
  const readRootsFor = (databaseId?: string): Promise<string[]> => {
    const key = databaseId === undefined || databaseId === '' ? '(default)' : databaseId;
    let reader = coalescedRootsByDb.get(key);
    if (!reader) {
      const handle = dbFor(key);
      reader = coalesceReads(() => workerListRootCollections(handle));
      coalescedRootsByDb.set(key, reader);
    }
    return reader();
  };

  return {
    db,
    dbFor,
    runtime,
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      presence.stop();
      runtime.dispose();
      await disconnectClient(db).catch(() => {});
    },
    presenceClientId: presence.clientId,
    subscribePresence: (cb) => workerSubscribePresence(db, cb),
    instanceId: () => getWorkerInstanceId(db),
    exportState: () => exportWorkerState(db),
    importState: (bundle) => importWorkerState(db, bundle),
    saveState: (name) => saveWorkerCheckpoint(db, name),
    listStates: () => listWorkerCheckpoints(db),
    restoreState: (name) => restoreWorkerCheckpoint(db, name),
    deleteState: (name) => deleteWorkerCheckpoint(db, name),
    feed,
    setLens: (lens) => workerSetLens(lens),
    getLens: () => workerGetLens() as StudioLens | undefined,
    listRootCollections: (databaseId) => readRootsFor(databaseId),
    listSubcollections: (docPath, databaseId) =>
      workerListSubcollections(dbFor(databaseId), docPath),
    listDocuments: async (collectionPath, databaseId) =>
      (await workerAdminListDocuments(dbFor(databaseId), collectionPath)).map(
        ({ path, phantom }) => ({
          path,
          phantom,
        }),
      ),
    readRtdbState: (instance) => workerAdminReadRtdbState(db, instance),
    setRtdbValue: (path, value, instance) => workerAdminSetRtdbValue(db, path, value, instance),
    updateRtdbValue: (path, values, instance) => workerAdminUpdateRtdbValue(db, path, values, instance),
    deleteRtdbValue: (path, instance) => workerAdminDeleteRtdbValue(db, path, instance),
    subscribeRtdbValue: (path, next, error, instance) =>
      workerAdminSubscribeRtdbValue(db, path, next, error, instance),
    // The worker client's modular fns, cast to the in-process FirestoreApi
    // signatures (`@pyric/ui` is typed against `pyric/firestore`; the worker
    // handles + snapshots are runtime-compatible at the grid's surface).
    firestoreApi: {
      collection: workerCollection,
      doc: workerDoc,
      getDoc: workerGetDoc,
      getDocs: workerGetDocs,
      onSnapshot: workerOnSnapshot,
      setDoc: workerSetDoc,
      deleteDoc: workerDeleteDoc,
      addDoc: workerAddDoc,
      query: workerQuery,
      limit: workerLimit,
      startAfter: workerStartAfter,
    } as unknown as FirestoreApi,
    auth: authHandle as unknown as Auth,
    // The worker auth admin ops as an AuthApi bundle (cast to the in-process
    // signatures). `subscribeUsers` rides the event feed, FILTERED to auth
    // service mutations (user create/update/delete/clear, sign-ins, provider
    // links) -- a Firestore write must not fire a `listUsers` RPC.
    authApi: {
      listUsers: coalesceReads(() => workerListUsers(authHandle)),
      subscribeUsers: (_auth: unknown, cb: () => void) =>
        feed.subscribe((event) => {
          if (event.kind === 'service_mutation' && event.service === 'auth') cb();
        }),
      createUser: (_auth: unknown, request: unknown) =>
        workerAdminCreateUser(authHandle, request as Parameters<typeof workerAdminCreateUser>[1]),
      updateUser: (_auth: unknown, uid: string, request: unknown) =>
        workerAdminUpdateUser(authHandle, uid, request as Parameters<typeof workerAdminUpdateUser>[2]),
      deleteUser: (_auth: unknown, uid: string) => workerAdminDeleteUser(authHandle, uid),
      clearUsers: () => workerAdminClearUsers(authHandle),
      // Sign-in provider config: rides the same shared event feed, filtered
      // to the ONE op that can change it (`provider_config_update`) -- an
      // unrelated sandbox event must not fire a `getProviderConfig` RPC.
      getAuthProviderConfig: () => workerGetProviderConfig(authHandle),
      setAuthProviderConfig: (_auth: unknown, providerId: string, enabled: boolean) =>
        workerSetProviderConfig(authHandle, providerId, enabled),
      subscribeAuthProviderConfig: (_auth: unknown, cb: () => void) =>
        feed.subscribe((event) => {
          if (event.kind === 'service_mutation' && event.op === 'provider_config_update') cb();
        }),
    } as unknown as AuthApi,
    storage: workerGetStorage(db) as unknown as FirebaseStorage,
    // The worker storage ops as a StorageApi bundle. `uploadBytes` is the
    // base64 `storage.putBytes` MessagePort op -- capped at 8 MiB per payload
    // on both ends; an over-cap upload fails that file's task with the typed
    // too-large error (the rest of a batch proceeds).
    storageApi: {
      ref: workerStorageRef,
      listAll: workerStorageListAll,
      getMetadata: workerStorageGetMetadata,
      getBlob: workerStorageGetBlob,
      uploadBytes: workerStorageUploadBytes,
      uploadBytesResumable: workerStorageUploadBytesResumable,
      deleteObject: workerStorageDeleteObject,
    } as unknown as StorageApi,
    getSnapshot: () => workerGetSnapshot(db),
    resetAll: () => workerResetAll(db),
  };
}
