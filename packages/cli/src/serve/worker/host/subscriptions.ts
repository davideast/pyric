import { sdkActivity, firestoreReadUsage } from 'pyric/sandbox/internal';
/**
 * SharedWorker host — Firestore + RTDB value-subscription registry.
 *
 * `onSnapshot` / RTDB `onValue` listeners registered against the op's
 * lens-resolved handle, with cross-port snapshot fan-out. Owns the
 * subscription intents that re-establish listeners after state replacement and
 * a port's lens-less listeners on every auth transition, mirroring prod's
 * stream re-establishment (a sign-out re-evaluates live listeners so an
 * auth-gated stream loses access instead of leaking the previous user's data).
 *
 * Routed here by the host dispatcher. Never imports the dispatcher.
 */

import {
  onSnapshot,
  type DocumentReference,
  type CollectionReference,
  type Query,
} from 'pyric/firestore';
import {
  onValue as rtdbOnValue,
  type DatabaseReference,
  type Query as RtdbQuery,
} from 'pyric/database';
import { listenIndexWarning } from 'pyric/database/internal';

import type {
  FirestoreSubMessage,
  FirestoreWriteSubMessage,
  RtdbValueSubMessage,
  UnsubMessage,
} from '../protocol.js';
import { serializeError, isFirestoreWriteSub, isRtdbSub } from '../protocol.js';
import { requestDatabaseId } from '../request-database-id.js';
import {
  refreshFirestoreWriteStreamTimestamps,
  registerFirestoreWriteSubscription,
} from './firestore-write-subscriptions.js';
import { activityJourneyId, type HostCtx, type PortLike, post } from '../host-context.js';
import { reconcilePortSessions } from '../host-auth.js';
import {
  lensDb,
  opProvenance,
  resolveTarget,
  serializeDocSnap,
} from './core.js';
import { rtdbSnapToWire, rtdbTarget } from './rtdb.js';
import { lensRtdb } from './rtdb-instances.js';
import {
  handleUndeclaredFirestoreDatabaseSub,
  isUndeclaredRequestedDatabase,
} from './firestore-databases.js';

/**
 * The original data-subscription messages, including explicit lenses. State
 * replacement re-establishes Firestore; auth changes select only app-session ones.
 * Parallel to `ctx.subs` (which holds only the unsub fns).
 */
type DataSubMessage = FirestoreSubMessage | FirestoreWriteSubMessage | RtdbValueSubMessage;

const _subscriptionIntents = new WeakMap<HostCtx, Map<PortLike, Map<string, DataSubMessage>>>();
const _lastFirestoreFingerprints = new WeakMap<HostCtx, Map<PortLike, Map<string, string>>>();

function subscriptionIntentsFor(ctx: HostCtx, port: PortLike): Map<string, DataSubMessage> {
  const byPort = _subscriptionIntents.get(ctx) ?? new Map<PortLike, Map<string, DataSubMessage>>();
  _subscriptionIntents.set(ctx, byPort);
  const bySubId = byPort.get(port) ?? new Map<string, DataSubMessage>();
  byPort.set(port, bySubId);
  return bySubId;
}

function firestoreFingerprintsFor(ctx: HostCtx, port: PortLike): Map<string, string> {
  let byPort = _lastFirestoreFingerprints.get(ctx);
  if (byPort === undefined) {
    byPort = new Map<PortLike, Map<string, string>>();
    _lastFirestoreFingerprints.set(ctx, byPort);
  }
  let bySubId = byPort.get(port);
  if (bySubId === undefined) {
    bySubId = new Map<string, string>();
    byPort.set(port, bySubId);
  }
  return bySubId;
}

/** Drop a port's subscription intents — invoked by the dispatcher's
 *  `cleanupPort` on port disconnect. */
export function dropPortSubscriptionIntents(ctx: HostCtx, port: PortLike): void {
  _subscriptionIntents.get(ctx)?.delete(port);
  _lastFirestoreFingerprints.get(ctx)?.delete(port);
}

/**
 * Tear down and clear all active listeners for a port (e.g. on peer failover/replacement
 * or port disconnect), and drop its subscription intents.
 */
export function teardownPortSubscriptions(ctx: HostCtx, port: PortLike): void {
  const portSubs = ctx.subs.get(port);
  const hasPortSubscriptions = portSubs !== undefined;
  if (hasPortSubscriptions) {
    for (const unsub of portSubs.values()) {
      try {
        unsub();
      } catch {}
    }
    portSubs.clear();
    ctx.subs.delete(port);
  }
  dropPortSubscriptionIntents(ctx, port);
}

/**
 * Re-establish a port's session-bound listeners under its CURRENT session —
 * invoked (via the ctx hook) on every port session change. Mirrors prod's
 * stream re-establishment on auth transitions: each listener is torn down and
 * re-registered through `sessionDb`, so the fresh evaluation either delivers
 * a snapshot (allowed) or a `permission-denied` snap-error (revoked). A
 * signed-out page no longer keeps receiving auth-gated data.
 */
function resubscribeSessionSubs(ctx: HostCtx, port: PortLike): void {
  const intents = _subscriptionIntents.get(ctx)?.get(port);
  const hasNoIntents = intents === undefined;
  if (hasNoIntents) return;
  for (const [subId, msg] of [...intents]) {
    const followsAppSession = !msg.actAs || msg.actAs.mode === 'app-session';
    if (followsAppSession) restartSubscription(ctx, port, subId, msg, true);
  }
}

/** Firestore replaces its environment; RTDB restores in place and rebinds only ports whose session changed. */
export function restoreFirestoreSubscriptions(ctx: HostCtx): void {
  refreshFirestoreWriteStreamTimestamps(ctx);
  const reconciledPorts = reconcilePortSessions(ctx);
  const byPort = _subscriptionIntents.get(ctx);
  const hasNoIntents = byPort === undefined;
  if (hasNoIntents) return;
  for (const [port, intents] of [...byPort]) {
    const portReconciled = reconciledPorts.has(port);
    for (const [subId, msg] of [...intents]) {
      if (isFirestoreWriteSub(msg)) continue;
      const followsAppSession = !msg.actAs || msg.actAs.mode === 'app-session';
      const requiresRebinding = !isRtdbSub(msg) || (portReconciled && followsAppSession);
      if (requiresRebinding) restartSubscription(ctx, port, subId, msg);
    }
  }
}

function restartSubscription(
  ctx: HostCtx,
  port: PortLike,
  subId: string,
  msg: DataSubMessage,
  dedupeUnchangedInitial = false,
): void {
  const portSubs = ctx.subs.get(port);
  const intents = _subscriptionIntents.get(ctx)?.get(port);
  const unsub = portSubs?.get(subId);
  const isRtdb = isRtdbSub(msg);
  const register = (): void => {
    unsub?.();
    portSubs?.delete(subId);
    intents?.delete(subId);
    if (isRtdb) {
      handleRtdbSub(ctx, port, msg);
    } else {
      handleSub(ctx, port, msg, dedupeUnchangedInitial);
    }
  };
  // Restore the original listener's page attribution, including when another
  // consumer initiated the checkpoint restore or auth change outside that
  // page's dispatcher. RTDB subscriptions do not track Firestore activity
  // journeys.
  const journeyId = !isRtdb && msg.relaySource !== 'remote' ? activityJourneyId(ctx, port) : undefined;
  const provenance = {
    ...opProvenance(msg, journeyId),
    activity: { listenerId: subId, listenerLifecycle: 'reauthorize' as const },
  };
  const runWithProvenance = ctx.sandbox.runWithProvenance;
  const supportsProvenance = runWithProvenance !== undefined;
  if (supportsProvenance) {
    runWithProvenance.call(ctx.sandbox, provenance, register);
  } else {
    register();
  }
}

export function handleSub(
  ctx: HostCtx,
  port: PortLike,
  msg: FirestoreSubMessage | FirestoreWriteSubMessage,
  dedupeUnchangedInitial = false,
): void {
  if (isFirestoreWriteSub(msg)) {
    const portSubs = ensurePortSubs(ctx, port);
    if (portSubs.has(msg.subId)) return;
    try {
      const unsub = registerFirestoreWriteSubscription(ctx, port, msg);
      subscriptionIntentsFor(ctx, port).set(msg.subId, msg);
      portSubs.set(msg.subId, unsub);
    } catch (e) {
      post(port, { t: 'snap', subId: msg.subId, value: { __error: serializeError(e) } });
    }
    return;
  }
  sdkActivity.silence(() => handleSubImpl(ctx, port, msg, dedupeUnchangedInitial));
}

function handleSubImpl(
  ctx: HostCtx,
  port: PortLike,
  msg: FirestoreSubMessage,
  dedupeUnchangedInitial = false,
): void {
  const portSubs = ensurePortSubs(ctx, port);

  const alreadyRegistered = portSubs.has(msg.subId);
  if (alreadyRegistered) return;

  const requestedDb = requestDatabaseId(msg);
  if (isUndeclaredRequestedDatabase(ctx, requestedDb)) {
    _lastFirestoreFingerprints.get(ctx)?.get(port)?.delete(msg.subId);
    handleUndeclaredFirestoreDatabaseSub(ctx, port, msg, requestedDb);
    return;
  }

  let target: DocumentReference | CollectionReference | Query;
  let unsub: () => void;
  const errored = { current: false };
  try {
    // Resolve the listener's data handle through the SAME lens path ops use
    // (Pyric Studio F4 "watch as user"): `{ mode: 'as', uid }` registers the
    // listener as that user so its rule evals impersonate, `{ mode: 'admin' }`
    // bypasses rules. Absent ⇒ the PORT'S SESSION (#754), so an app listener
    // evaluates rules as whoever this tab signed in as.
    const db = lensDb(ctx, msg.actAs, port, requestDatabaseId(msg));
    target = resolveTarget(db, msg.target);
    unsub = registerListener(ctx, port, msg, target, errored, dedupeUnchangedInitial);
  } catch (e) {
    // resolveTarget / onSnapshot / lensDb can throw synchronously (e.g. an invalid
    // query, malformed actAs lens, or a rules-rejected target). Deliver it to the client's onSnapshot
    // error callback as a snap-error instead of letting it escape handleMessage
    // as an unhandled rejection (which would silently deliver NOTHING).
    _lastFirestoreFingerprints.get(ctx)?.get(port)?.delete(msg.subId);
    post(port, { t: 'snap', subId: msg.subId, value: { __error: serializeError(e) } });
    return;
  }

  if (errored.current) {
    unsub();
    return;
  }

  ctx.resubscribePortSubs ??= (p) => resubscribeSessionSubs(ctx, p);
  subscriptionIntentsFor(ctx, port).set(msg.subId, msg);

  portSubs.set(msg.subId, unsub);
}

export function handleRtdbSub(ctx: HostCtx, port: PortLike, msg: RtdbValueSubMessage): void {
  sdkActivity.silence(() => handleRtdbSubImpl(ctx, port, msg));
}

function handleRtdbSubImpl(ctx: HostCtx, port: PortLike, msg: RtdbValueSubMessage): void {
  const portSubs = ensurePortSubs(ctx, port);
  const alreadyRegistered = portSubs.has(msg.subId);
  if (alreadyRegistered) return;

  try {
    const ref = rtdbTarget(
      lensRtdb(ctx, msg.actAs, port, msg.target.instance),
      msg.target.path,
      msg.target.query,
    );
    const options: {
      owners?: typeof msg.owners;
      event?: typeof msg.target.event;
    } = {};
    const hasOwners = Boolean(msg.owners);
    if (hasOwners) options.owners = msg.owners;
    if (msg.target.event !== undefined) options.event = msg.target.event;
    // The page logs the unspecified-index warning a production listen
    // response carries; it rides on the listener's first snapshot.
    let warning = listenIndexWarning(ref as DatabaseReference | RtdbQuery);
    let cancelled = false;
    let unsub: (() => void) | undefined;
    unsub = rtdbOnValue(
      ref as DatabaseReference | RtdbQuery,
      (snap) => {
        const wire = rtdbSnapToWire(snap, msg.rtdbSnapshotEncoding) as Record<string, unknown>;
        const value = warning === null ? wire : { ...wire, warning };
        warning = null;
        post(port, { t: 'snap', subId: msg.subId, value });
      },
      (err) => {
        cancelled = true;
        if (unsub !== undefined && portSubs.get(msg.subId) === unsub) {
          portSubs.delete(msg.subId);
          _subscriptionIntents.get(ctx)?.get(port)?.delete(msg.subId);
        }
        post(port, { t: 'snap', subId: msg.subId, value: { __error: serializeError(err) } });
      },
      // Same reason as the Firestore path: the owners belong to the page.
      options,
    );
    if (cancelled) return;

    ctx.resubscribePortSubs ??= (p) => resubscribeSessionSubs(ctx, p);
    subscriptionIntentsFor(ctx, port).set(msg.subId, msg);

    portSubs.set(msg.subId, unsub);
  } catch (e) {
    post(port, { t: 'snap', subId: msg.subId, value: { __error: serializeError(e) } });
  }
}

/** Register the real sandbox listener for a resolved target; returns its unsub.
 *  Split out of handleSub so the throwing surface (resolveTarget + onSnapshot)
 *  is inside handleSub's try/catch. */
function registerListener(
  ctx: HostCtx,
  port: PortLike,
  msg: FirestoreSubMessage,
  target: DocumentReference | CollectionReference | Query,
  errored?: { current: boolean },
  dedupeUnchangedInitial = false,
): () => void {
  let initial = true;
  let unsub: (() => void) | undefined;
  const fingerprints = firestoreFingerprintsFor(ctx, port);
  const listenOptions: {
    owners?: typeof msg.owners;
    includeMetadataChanges?: boolean;
  } = {};
  if (msg.owners) {
    listenOptions.owners = msg.owners;
  }
  if (msg.includeMetadataChanges === true) {
    listenOptions.includeMetadataChanges = true;
  }
  unsub = onSnapshot(
    target as DocumentReference | Query,
    listenOptions,
    (snap) => {
      // Detect doc vs query snapshot by shape.
      const snapAny = snap as {
        metadata?: { fromCache?: boolean; hasPendingWrites?: boolean };
        id?: string;
        path?: string;
        exists?: boolean | (() => boolean);
        data?: () => Record<string, unknown> | undefined;
        docs?: Array<{
          id: string;
          path?: string;
          exists: boolean | (() => boolean);
          data(): Record<string, unknown>;
          metadata?: { hasPendingWrites?: boolean };
        }>;
      };
      if (snapAny.metadata?.fromCache === true) return;
      const wasInitial = initial;
      const usage = firestoreReadUsage(snap, true, initial);
      initial = false;

      // The page rebuilds SnapshotMetadata from this flag. The sandbox has no
      // offline cache, so `fromCache` is always false and is not sent.
      const hasPendingWrites = snapAny.metadata?.hasPendingWrites === true;
      if (Array.isArray(snapAny.docs)) {
        // Query snapshot. Each document sends its own pending state, which
        // production reports per document (FP-5, #1358).
        const docs = snapAny.docs.map((d) => ({
          ...serializeDocSnap(d as Parameters<typeof serializeDocSnap>[0], msg.docValueEncoding),
          hasPendingWrites: d.metadata?.hasPendingWrites === true,
        }));
        const nextFp = JSON.stringify({ docs, hasPendingWrites });
        if (wasInitial && dedupeUnchangedInitial && msg.includeMetadataChanges !== true && fingerprints.get(msg.subId) === nextFp) {
          return;
        }
        fingerprints.set(msg.subId, nextFp);
        post(port, { t: 'snap', subId: msg.subId, value: { docs, hasPendingWrites, usage } });
      } else if (snapAny.id !== undefined) {
        // Doc snapshot
        const serialized = serializeDocSnap(snapAny as Parameters<typeof serializeDocSnap>[0], msg.docValueEncoding);
        const nextFp = JSON.stringify({ serialized, hasPendingWrites });
        if (wasInitial && dedupeUnchangedInitial && msg.includeMetadataChanges !== true && fingerprints.get(msg.subId) === nextFp) {
          return;
        }
        fingerprints.set(msg.subId, nextFp);
        post(port, {
          t: 'snap',
          subId: msg.subId,
          value: { ...serialized, hasPendingWrites, usage },
        });
      }
    },
    (err) => {
      if (errored) errored.current = true;
      fingerprints.delete(msg.subId);
      if (unsub === undefined || ctx.subs.get(port)?.get(msg.subId) === unsub) {
        _subscriptionIntents.get(ctx)?.get(port)?.delete(msg.subId);
        ctx.subs.get(port)?.delete(msg.subId);
        unsub?.();
      }
      // Snapshot listener error (e.g. rules changed to deny).
      // We forward as a snap with an __error field so the client can
      // surface it to the original onSnapshot error callback.
      post(port, { t: 'snap', subId: msg.subId, value: { __error: serializeError(err) } });
    },
  );
  return unsub;
}

export function handleUnsub(ctx: HostCtx, port: PortLike, msg: UnsubMessage): void {
  // Drop the retained intent first — even when the live listener never
  // registered (it errored at sub time), the record must not resurrect the
  // sub on a later session change.
  _subscriptionIntents.get(ctx)?.get(port)?.delete(msg.subId);
  _lastFirestoreFingerprints.get(ctx)?.get(port)?.delete(msg.subId);
  const portSubs = ctx.subs.get(port);
  const hasNoPortSubscriptions = portSubs === undefined;
  if (hasNoPortSubscriptions) return;
  const unsub = portSubs.get(msg.subId);
  const hasNoSubscription = unsub === undefined;
  if (hasNoSubscription) return;
  unsub();
  portSubs.delete(msg.subId);
}

// ─── Internal helpers ─────────────────────────────────────────────────────

function ensurePortSubs(ctx: HostCtx, port: PortLike): Map<string, () => void> {
  const portSubs = ctx.subs.get(port) ?? new Map<string, () => void>();
  ctx.subs.set(port, portSubs);
  return portSubs;
}
