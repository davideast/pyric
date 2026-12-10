/**
 * Snapshot-listener types — Slices 1–3 of `onSnapshot`.
 *
 * Slice 1 added the registry; Slice 2 added Web-SDK-shaped snapshot
 * types and the initial-fire wiring (in local-environment.ts); Slice 3
 * adds change detection — recompute on writes, diff against the prior
 * snapshot, suppress no-ops, fire surviving callbacks. See
 * the design rationale for the slice plan and
 * the design rationale for the production
 * patterns these types are adapted from (firebase-js-sdk 4.14.1, section 3,
 * section 4, section 5).
 */
import type { DocumentData } from './local-state.js';
import { FirebaseError } from '../../sandbox/internal/firebase-error.js';
import type {
  ListenerOwnerHint,
  RecordedListenerOwners,
} from '../../sandbox/attribution/listener-owners.js';
import type { Operation } from './local-environment.js';
// FS-B10 — translate the listener read path so `snap.data()` exposes the
// SAME compat-shaped values (`Timestamp` `{seconds, nanoseconds}`, `Bytes`,
// `GeoPoint`) a one-shot `getDoc`/`getDocs` returns. Without this the
// listener leaked the rules-internal `Timestamp` (`{seconds, nanos}`, with a
// `typeName` field and no `nanoseconds`). `read-translation.ts` carries no
// admin-compat-surface dependency, so importing it here is cycle-free.
import { translateReadData } from './admin-compat/read-translation.js';
import { forEachDocument } from './for-each-document.js';
import { firestoreValuesEqual } from './value-equality.js';
import type { QueryExecutionSpec, QueryScope } from './query-execution.js';
import type { QueryConstraints } from './list-query-proof.js';
import {
  getSnapshotField,
  type SnapshotFieldPath,
} from './admin-compat/field-path.js';
import {
  pendingServerTimestampsFor,
  projectPendingServerTimestamps,
  recordSnapshotPendingServerTimestamps,
} from './pending-server-timestamps.js';

/**
 * A query's `where` / `orderBy` / cursor / `limit` constraints as a
 * immutable structural execution plan (FS-B2). `addSnapshotListener` threads this in
 * from the chainable `QueryImpl.snapshotConstraints()` so a filtered
 * `onSnapshot(query(...))` delivers the same membership as a one-shot
 * `getDocs(query(...))`. Bare collection references carry an empty execution
 * plan; `undefined` is reserved for foreign query implementations that expose
 * no plan at all.
 *
 * RULES-B11 — `RulesReadEngine` derives its proof projection from this same
 * execution plan, so authorization and row selection cannot diverge.
 */
export interface QueryConstraintPlan {
  readonly execution: QueryExecutionSpec;
  /** Complete query identity for diagnostics, separate from executable data. */
  readonly activityQuery?: unknown;
}

/**
 * @deprecated The callable listener seam cannot guarantee that rules proof and
 * execution describe the same rows. Kept source-compatible for consumers that
 * still name the type; passing one as a target now fails closed with an
 * `invalid-argument` stream error. Build a {@link QueryConstraintPlan} instead.
 */
export interface QueryConstraintApplier {
  (rows: { path: string; data: DocumentData }[]): { path: string; data: DocumentData }[];
  structured?: QueryConstraints;
  activityQuery?: unknown;
}

export type QueryConstraintInput = QueryConstraintPlan | QueryConstraintApplier;

/**
 * What a listener is watching. Query targets carry their `where` /
 * `orderBy` / `limit` constraints via {@link SnapshotTarget.constraints}
 * (FS-B2) so the listener delivers a filtered/ordered/limited view
 * rather than the whole collection.
 *
 * A collection-group listener sets `collectionGroup`, and `collection` holds
 * the collection id: the listener watches every collection with that id at
 * any depth, and its `list` rule is proven as a collection-group query.
 */
export type SnapshotTarget =
  | { kind: 'doc'; path: string }
  | QuerySnapshotTarget;

export interface QuerySnapshotTarget {
  kind: 'query';
  collection: string;
  collectionGroup?: true;
  constraints?: QueryConstraintInput;
}

/** Where a query listener gathers its documents. */
export function querySnapshotScope(target: QuerySnapshotTarget): QueryScope {
  return target.collectionGroup
    ? { kind: 'collection-group', collectionId: target.collection }
    : { kind: 'collection', path: target.collection };
}

/**
 * Mirrors `SnapshotListenOptions` from the Web SDK. `source: 'cache'` has
 * no analog in the sandbox (no offline cache) — accepted but treated as
 * `'default'`.
 *
 * `includeMetadataChanges` is now observable (item 3 / COMPAT firestore#85):
 * a local write echoes to every listener with `hasPendingWrites: true`, and
 * `includeMetadataChanges` listeners additionally receive the server-ack
 * fire (`hasPendingWrites: false`) that default listeners never see. See
 * `LocalEnvironment.notifyDocListener` / `notifyQueryListener`. `fromCache`
 * remains constant `false` — the sandbox has no offline cache to serve from.
 */
export interface SnapshotListenerOptions extends RecordedListenerOwners {
  includeMetadataChanges?: boolean;
  source?: 'default' | 'cache';
  /**
   * Pyric's own extension, absent from the Firebase Web SDK: who owns this
   * listener. A name, or the DOM element the listener feeds. Recorded as a
   * `tag` owner on the `listener_attach` event and nowhere else. It changes
   * nothing about what the listener delivers.
   */
  owner?: ListenerOwnerHint;
}

/**
 * Callback shape is a placeholder until Slice 2 introduces the public
 * `QuerySnapshot` / `DocumentSnapshot` types. Typed as `unknown` here so
 * Slice 1 does not lock in a snapshot shape that survey item section 4 says
 * needs careful construction (lazy `docs`, cached `docChanges()`).
 */
export type SnapshotCallback = (snapshot: unknown) => void;

/**
 * Stream errors. Per findings section 9, listener errors are stream-level —
 * once delivered, the listener is silently terminated (no further
 * snapshots). Slice 7 wires this end-to-end; the field exists in the
 * record now so Slice 1 doesn't have to re-shape it later.
 */
export type SnapshotErrorCallback = (error: unknown) => void;

/**
 * The fork's auth context at registration time — captured per
 * `addSnapshotListener` call rather than re-read at notification time.
 *
 * Why per-listener capture (write-time filtering): when a write by bob
 * triggers a fan-out, alice's listener must re-read under ALICE's auth,
 * not bob's. Re-reading "whatever auth is current" would let one user's
 * write leak through another user's listener. So each listener pins the
 * auth it subscribed with for write-driven re-evaluation. KEEP THIS.
 *
 * Why it ALSO re-captures (live listeners only): production doesn't just
 * read auth once at listen-establishment — it RE-ESTABLISHES the listen
 * stream when the session's own auth changes (sign-out/sign-in), so an
 * auth-gated listener gets a permission-denied on sign-out. Capturing
 * once was therefore INCOMPLETE. Live (`followsCurrentUser`) listeners
 * re-capture their `auth` when the sandbox's `currentUser` changes (see
 * {@link followsCurrentUser} + `LocalEnvironment.reevaluateLiveListeners`),
 * matching that re-establishment. Frozen-ctx listeners
 * (`followsCurrentUser === false`) stay pinned by design — that's the
 * admin/testing use case where identity is chosen explicitly per handle.
 */
export type ListenerAuth = Operation['auth'];

export interface ListenerRecord {
  /** Stable id used to look up the record on unsubscribe. */
  id: string;
  target: SnapshotTarget;
  callback: SnapshotCallback;
  errorCallback?: SnapshotErrorCallback;
  /** Captured at registration; see {@link ListenerAuth}. */
  auth: ListenerAuth;
  /** `true` for the Studio/admin lens. Rules stay bypassed for the initial
   * snapshot and every write- or rules-driven re-evaluation. */
  bypassRules: boolean;
  /**
   * `true` when this listener was registered through a `sandbox-live`
   * Firestore handle (`getFirestore(sandbox)`), whose identity follows
   * `sandbox.currentUser`. Such listeners re-capture their `auth` and
   * re-evaluate when `currentUser` changes — matching production, which
   * re-establishes the listen stream on a session auth change (an
   * auth-gated listener loses access on sign-out). `false` for
   * frozen-ctx listeners (`getFirestore(ctx)`), which stay pinned to the
   * identity chosen at handle-construction time (admin/testing path).
   */
  followsCurrentUser: boolean;
  /** Identity of the app session this live listener follows. Undefined is
   * the sandbox's ambient/default session. */
  authScope?: object;
  options: SnapshotListenerOptions;
  /**
   * Last snapshot delivered to the callback. Slice 2 populates this on
   * the initial fire; Slice 3 uses {@link currentDocData} /
   * {@link currentDocs} as the diff baseline (raw data is cheaper than
   * unwrapping the snapshot accessor on every write).
   */
  currentSnapshot: unknown;
  /**
   * Diff baseline for `kind: 'doc'` listeners. `null` means the doc
   * does not exist; `undefined` means no snapshot has fired yet.
   * Slice 3 reads this to detect modified-vs-no-op fires.
   */
  currentDocData?: DocumentData | null;
  /**
   * Diff baseline for `kind: 'query'` listeners. The previous list of
   * docs the listener saw, in the same order Slice 2's
   * `silentReadCollection` returns them (path-ordered). Slice 3 passes
   * this to `buildQuerySnapshot` so `oldIndex` and the `removed`
   * change list are computed against the right baseline.
   */
  currentDocs?: { path: string; data: DocumentData }[];
  /**
   * Set when an error has been delivered. Per findings section 9 — once true,
   * the dispatch loop must skip this record. Slice 7 wires the flip.
   */
  errored: boolean;
  /** Monotonic counter per local write echo to ignore stale metadata acks. */
  writeEpoch?: number;
  /** Highest write sequence applied to this listener to prevent backwards jumps. */
  lastAppliedSeq?: number;
}

// ─────────────────────────────────────────────────────────────────────
// Public snapshot data shapes — Slice 2.
//
// Web-SDK-shaped (per firebase-js-sdk 4.14.1, source-survey section 4). These
// are intentionally distinct from the Admin-shaped types in
// `admin-compat/types.ts` — `metadata`, `query`, `docChanges()`, and
// `exists()` as a method are Web-SDK conventions agent code expects
// when calling `onSnapshot` regardless of which adapter shipped the
// handle.
// ─────────────────────────────────────────────────────────────────────

/**
 * Mirrors `firebase/firestore`'s `SnapshotMetadata`. `fromCache` is always
 * `false` (the sandbox has no offline cache). `hasPendingWrites` transitions
 * (item 3): a local write's optimistic echo carries `true`, and the server
 * ack carries `false` — so `includeMetadataChanges` has an observable effect
 * matching prod (COMPAT firestore#85).
 */
export interface SnapshotMetadata {
  readonly hasPendingWrites: boolean;
  readonly fromCache: boolean;
}

export interface SnapshotDataOptions {
  readonly serverTimestamps?: 'estimate' | 'previous' | 'none';
}

/**
 * Minimal `DocumentReference` shape exposed on snapshots — `id` and
 * `path` are all the production type guarantees for read-side use. The
 * Web SDK adapter (Slice 4) supplies a richer ref to its own callers;
 * this interface is the contract this module promises.
 */
export interface SnapshotDocRef {
  readonly id: string;
  readonly path: string;
}

/**
 * Minimal `Query` shape exposed on `QuerySnapshot.query` — production
 * exposes the original `Query` object. For our purposes the listener's
 * `SnapshotTarget` is enough handle for round-tripping.
 */
export interface SnapshotQueryRef {
  readonly path: string;
}

export type DocumentChangeType = 'added' | 'modified' | 'removed';

export interface DocumentSnapshot {
  readonly id: string;
  readonly ref: SnapshotDocRef;
  readonly metadata: SnapshotMetadata;
  exists(): boolean;
  data(options?: SnapshotDataOptions): DocumentData | undefined;
  /**
   * Field accessor mirroring `firebase/firestore`'s `DocumentSnapshot.get(fieldPath)`.
   * Dotted paths supported. Missing intermediate keys yield `undefined`
   * — production behavior; agents commonly chain optional reads.
   */
  get(fieldPath: SnapshotFieldPath, options?: SnapshotDataOptions): unknown;
}

/**
 * Production narrows `data()` to non-undefined here. We follow suit so
 * that agent code calling `snap.data().foo` doesn't need a guard for
 * the items inside a `QuerySnapshot.docs` array.
 */
export interface QueryDocumentSnapshot extends DocumentSnapshot {
  data(options?: SnapshotDataOptions): DocumentData;
}

export interface DocumentChange<S = QueryDocumentSnapshot> {
  readonly type: DocumentChangeType;
  readonly doc: S;
  /** -1 for `added`. */
  readonly oldIndex: number;
  /** -1 for `removed`. */
  readonly newIndex: number;
}

/** Options for `QuerySnapshot.docChanges`. Mirrors Web SDK shape. */
export interface DocChangesOptions {
  includeMetadataChanges?: boolean;
}

export interface QuerySnapshot {
  readonly query: SnapshotQueryRef;
  readonly metadata: SnapshotMetadata;
  readonly size: number;
  readonly empty: boolean;
  readonly docs: QueryDocumentSnapshot[];
  forEach(callback: (snap: QueryDocumentSnapshot) => void, thisArg?: unknown): void;
  /**
   * Per findings section 4: cached by `includeMetadataChanges` value; throws if
   * called with `true` when the listener did not subscribe with
   * `includeMetadataChanges: true`. The Slice 2 implementation produces
   * "all docs added" on the first fire — Slice 3 supplies real diffs.
   */
  docChanges(options?: DocChangesOptions): DocumentChange[];
}

// ─── Snapshot constants ──────────────────────────────────────────────

/**
 * Settled metadata — `hasPendingWrites: false`. Used for the initial fire,
 * the server-ack fire (item 3), and every re-eval that reflects a durable
 * server read (rules redeploy, live-listener auth change). Shared frozen
 * instance to save allocations on the common settled path.
 */
export const SANDBOX_METADATA: SnapshotMetadata = Object.freeze({
  hasPendingWrites: false as const,
  fromCache: false as const,
});

/**
 * Pending metadata — `hasPendingWrites: true`. Stamped on the local write
 * echo (item 3): the optimistic fire a write produces before the (sandbox-
 * synchronous) server ack. Mirrors prod, where a `setDoc` echoes locally
 * with `hasPendingWrites: true`. COMPAT firestore#85.
 */
export const SANDBOX_METADATA_PENDING: SnapshotMetadata = Object.freeze({
  hasPendingWrites: true as const,
  fromCache: false as const,
});

// ─── Snapshot construction helpers ───────────────────────────────────

function lastSegment(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? path : path.slice(i + 1);
}

/**
 * Build a Web-SDK-shaped `DocumentSnapshot` for a single doc path.
 * `data === null` indicates the doc does not exist (`exists() === false`,
 * `data() === undefined`).
 */
export function buildDocumentSnapshot(
  path: string,
  data: DocumentData | null,
  metadata: SnapshotMetadata = SANDBOX_METADATA,
): DocumentSnapshot {
  const ref: SnapshotDocRef = { id: lastSegment(path), path };
  const exists = data !== null;
  let translated: DocumentData | undefined;
  if (exists) {
    translated = translateReadData(data);
  }
  let pendingEntries: ReturnType<typeof pendingServerTimestampsFor>;
  if (exists && metadata.hasPendingWrites) {
    pendingEntries = pendingServerTimestampsFor(data);
  }
  const readData = (options?: SnapshotDataOptions): DocumentData | undefined =>
    projectPendingServerTimestamps(translated, pendingEntries, options?.serverTimestamps);
  const built: DocumentSnapshot = {
    id: ref.id,
    ref,
    metadata,
    exists: () => exists,
    data: readData,
    get: (fieldPath, options) => getSnapshotField(readData(options), fieldPath),
  };
  recordSnapshotPendingServerTimestamps(built, pendingEntries);
  return built;
}

function buildQueryDocumentSnapshot(
  path: string,
  data: DocumentData,
  metadata: SnapshotMetadata = SANDBOX_METADATA,
): QueryDocumentSnapshot {
  const ref: SnapshotDocRef = { id: lastSegment(path), path };
  const translated = translateReadData(data);
  let pendingEntries: ReturnType<typeof pendingServerTimestampsFor>;
  if (metadata.hasPendingWrites) {
    pendingEntries = pendingServerTimestampsFor(data);
  }
  const readData = (options?: SnapshotDataOptions): DocumentData =>
    projectPendingServerTimestamps(translated, pendingEntries, options?.serverTimestamps) as DocumentData;
  const built: QueryDocumentSnapshot = {
    id: ref.id,
    ref,
    metadata,
    exists: () => true,
    data: readData,
    get: (fieldPath, options) => getSnapshotField(readData(options), fieldPath),
  };
  recordSnapshotPendingServerTimestamps(built, pendingEntries);
  return built;
}

/**
 * Build a Web-SDK-shaped `QuerySnapshot`.
 *
 * `docList` carries the docs in query order (the caller is responsible
 * for ordering).
 *
 * `prevDocs` is the previous snapshot's docs, the baseline for
 * `docChanges()`. Pass `undefined` for an initial snapshot: every doc
 * surfaces as `added` with `oldIndex === -1`.
 *
 * `docChanges()` follows {@link createDocChanges}: cached per
 * `includeMetadataChanges` value, and a throw when the listener did not
 * subscribe with the option (`excludesMetadataChanges`).
 */
export function buildQuerySnapshot(
  query: SnapshotQueryRef,
  docList: { path: string; data: DocumentData }[],
  options: { excludesMetadataChanges: boolean },
  prevDocs?: { path: string; data: DocumentData }[],
  metadata: SnapshotMetadata = SANDBOX_METADATA,
  docPendingPaths?: ReadonlySet<string>,
  metadataChangedPaths?: ReadonlySet<string>,
): QuerySnapshot {
  const docMetaFor = (path: string): SnapshotMetadata => {
    if (docPendingPaths === undefined) return metadata;
    return Object.freeze({
      fromCache: metadata.fromCache,
      hasPendingWrites: docPendingPaths.has(path),
    });
  };
  const docs = docList.map((d) => buildQueryDocumentSnapshot(d.path, d.data, docMetaFor(d.path)));
  let removedMeta: SnapshotMetadata = SANDBOX_METADATA;
  if (metadata.fromCache) {
    removedMeta = Object.freeze({ fromCache: true, hasPendingWrites: false });
  }
  const removedByPath = new Map<string, QueryDocumentSnapshot>();
  const removedSnapshotFor = (row: { path: string; data: DocumentData }): QueryDocumentSnapshot => {
    const existing = removedByPath.get(row.path);
    if (existing !== undefined) return existing;
    const built = buildQueryDocumentSnapshot(row.path, row.data, removedMeta);
    removedByPath.set(row.path, built);
    return built;
  };
  const changes = computeDocumentChanges(
    prevDocs,
    docList,
    docs,
    (before, after) => firestoreValuesEqual(before.data, after.data),
    removedSnapshotFor,
  );
  let changesWithMetadata: DocumentChange<QueryDocumentSnapshot>[] | undefined;
  if (!options.excludesMetadataChanges) {
    changesWithMetadata = computeDocumentChanges(
      prevDocs,
      docList,
      docs,
      (before, after) =>
        firestoreValuesEqual(before.data, after.data)
        && !(metadataChangedPaths?.has(after.path) ?? false),
      removedSnapshotFor,
    );
  }
  return {
    query,
    metadata,
    size: docs.length,
    empty: docs.length === 0,
    docs,
    forEach: forEachDocument(docs),
    docChanges: createDocChanges(changes, options.excludesMetadataChanges, changesWithMetadata),
  };
}

/** Production's message when `docChanges({ includeMetadataChanges: true })`
 * is called on a snapshot whose listener did not request metadata changes. */
export const METADATA_CHANGES_NOT_REQUESTED_MESSAGE =
  'To include metadata changes with your document changes, you must also pass ' +
  '{ includeMetadataChanges:true } to onSnapshot().';

/**
 * Build a `QuerySnapshot.docChanges` accessor over a precomputed change
 * list. Each `includeMetadataChanges` value returns its own cached array,
 * so repeat calls return the same array. Requesting metadata changes on a
 * snapshot whose listener excluded them throws `FirebaseError('invalid-argument')`,
 * as production does.
 *
 * Shared by the in-page snapshot and every client that rebuilds snapshots
 * from a transport (the served worker client, the remote admin listener),
 * so each plane reports the same change list for the same snapshots.
 */
export function createDocChanges<S>(
  changes: readonly DocumentChange<S>[],
  excludesMetadataChanges: boolean,
  changesWithMetadata?: readonly DocumentChange<S>[],
): (options?: DocChangesOptions) => DocumentChange<S>[] {
  let withoutMetadata: DocumentChange<S>[] | null = null;
  let withMetadata: DocumentChange<S>[] | null = null;
  return (options?: DocChangesOptions) => {
    const wantsMetadata = options?.includeMetadataChanges === true;
    if (wantsMetadata && excludesMetadataChanges) {
      throw new FirebaseError('invalid-argument', METADATA_CHANGES_NOT_REQUESTED_MESSAGE);
    }
    if (wantsMetadata) {
      withMetadata ??= (changesWithMetadata ?? changes).slice();
      return withMetadata;
    }
    withoutMetadata ??= changes.slice();
    return withoutMetadata;
  };
}

/**
 * Diff previous vs current query rows into `DocumentChange[]` matching
 * `@firebase/firestore`'s `changesFromSnapshot`: ordered `removed` (prev order),
 * `added` (curr order), `modified` (curr order), with sequential indices (FL-22).
 */
export function computeDocumentChanges<R extends { readonly path: string }, S>(
  prev: readonly R[] | undefined,
  curr: readonly R[],
  currSnaps: readonly S[],
  sameValue: (before: R, after: R) => boolean,
  removedSnapshot: (row: R) => S,
): DocumentChange<S>[] {
  if (prev === undefined) {
    return currSnaps.map((doc, newIndex) => ({ type: 'added' as const, doc, oldIndex: -1, newIndex }));
  }
  const prevByPath = new Map(prev.map((row) => [row.path, row]));
  const currRank = new Map(curr.map((row, i) => [row.path, i]));
  const removedRows = prev.filter((row) => !currRank.has(row.path));
  const addedIndices: number[] = [];
  const modifiedIndices: number[] = [];
  const pendingModified = new Set<string>();
  for (let i = 0; i < curr.length; i++) {
    const row = curr[i]!;
    const before = prevByPath.get(row.path);
    if (before === undefined) {
      addedIndices.push(i);
    } else if (!sameValue(before, row)) {
      modifiedIndices.push(i);
      pendingModified.add(row.path);
    }
  }
  const working = prev.map((row) => row.path);
  const out: DocumentChange<S>[] = [];
  for (const row of removedRows) {
    const oldIndex = working.indexOf(row.path);
    working.splice(oldIndex, 1);
    out.push({ type: 'removed', doc: removedSnapshot(row), oldIndex, newIndex: -1 });
  }
  const insertAtFinalRank = (path: string, rank: number): number => {
    let insertAt = working.length;
    for (let i = 0; i < working.length; i++) {
      const entry = working[i]!;
      if (!pendingModified.has(entry) && (currRank.get(entry) ?? Number.MAX_SAFE_INTEGER) > rank) {
        insertAt = i;
        break;
      }
    }
    working.splice(insertAt, 0, path);
    return insertAt;
  };
  for (const idx of addedIndices) {
    const newIndex = insertAtFinalRank(curr[idx]!.path, idx);
    out.push({ type: 'added', doc: currSnaps[idx]!, oldIndex: -1, newIndex });
  }
  for (const idx of modifiedIndices) {
    const path = curr[idx]!.path;
    const oldIndex = working.indexOf(path);
    working.splice(oldIndex, 1);
    pendingModified.delete(path);
    const newIndex = insertAtFinalRank(path, idx);
    out.push({ type: 'modified', doc: currSnaps[idx]!, oldIndex, newIndex });
  }
  return out;
}
