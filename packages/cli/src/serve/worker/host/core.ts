/**
 * SharedWorker host — shared resolution layer (host/core.ts).
 *
 * The helpers every firestore-touching family module leans on:
 *   - the auth-lens → live-handle resolvers (`lensDb`/`sessionDb`/…; RTDB resolves per instance in `rtdb-instances.ts`),
 *     the single place a per-op `actAs` lens or a port session becomes a live
 *     Firestore handle;
 *   - descriptor → live ref/query resolution (`resolveTarget`/`resolveConstraint`),
 *     used by both the read ops and the subscription handlers;
 *   - cross-port snapshot serialization (`serializeDocSnap`);
 *   - `opProvenance`, the issue-time provenance both the ambient-provenance
 *     window (dispatch) and the storage ops (explicit thread) read.
 *
 * Genuinely-shared STATE lives on `HostCtx` (host-context.ts) — the dependency
 * root. This module adds the shared FUNCTIONS that resolve against that state;
 * it imports the pyric firestore/database engine, so it is deliberately kept
 * out of host-context.ts (which stays engine-free).
 */

import {
  getFirestore as pyricGetFirestore,
  getAdminFirestore as pyricGetAdminFirestore,
  doc as pyricDoc,
  collection as pyricCollection,
  collectionGroup as pyricCollectionGroup,
  query as pyricQuery,
  where as pyricWhere,
  and as pyricAnd,
  or as pyricOr,
  orderBy as pyricOrderBy,
  limit as pyricLimit,
  limitToLast as pyricLimitToLast,
  startAt as pyricStartAt,
  startAfter as pyricStartAfter,
  endAt as pyricEndAt,
  endBefore as pyricEndBefore,
  FieldPath as pyricFieldPath,
  type Firestore,
  type DocumentReference,
  type CollectionReference,
  type Query,
} from 'pyric/firestore';
import { readWireSnapshotData } from 'pyric/firestore/internal';
import { assertEncodedDocValueDepth, decodeDocValue, type DocValueEncoding } from 'pyric/firestore/internal/value-codec';
import { Reference as RulesReference } from 'pyric/rules/internal';
import { FirebaseError } from 'pyric/app';
import type { AuthLens, AuthState, EventProvenance } from 'pyric/sandbox';
import { stringifyClaimJson } from 'pyric/sandbox/internal';
import type { MintedSession } from 'pyric/auth';

import type {
  InboundMessage,
  TargetDescriptor,
  QueryConstraintDescriptor,
  ResponseDocValueEncoding,
  SerializedDocData,
} from '../protocol.js';
import { serializeDocData } from '../protocol.js';
import { type HostCtx, type PortLike } from '../host-context.js';
import { portSession } from '../host-auth.js';
import { assertQueryStructure } from './query-structure.js';
import { callerOf } from './caller.js';
import { lensNamedFirestoreDb } from './firestore-databases.js';

// ─── Descriptor → live ref resolution ───────────────────────────────────

/**
 * Resolve a TargetDescriptor into a live pyric ref or query.
 *
 * WHY WE RESOLVE ON THE WORKER
 * The client never holds live pyric refs — it holds plain `DocRef`/
 * `CollRef`/`GroupRef`/`QueryDescriptor` objects that serialize cleanly
 * across the MessagePort. On every op the worker rebuilds the live ref
 * from these descriptors. This keeps the client completely stateless with
 * respect to sandbox internals and makes retries trivially correct.
 */
export function resolveTarget(
  db: Firestore,
  target: TargetDescriptor,
): DocumentReference | CollectionReference | Query {
  assertQueryStructure(target);
  return constructTarget(db, target);
}

function constructTarget(
  db: Firestore,
  target: TargetDescriptor,
): DocumentReference | CollectionReference | Query {
  const isDocument = target.__ref === 'doc';
  if (isDocument) {
    return pyricDoc(db, target.path);
  }
  const isCollection = target.__ref === 'collection';
  if (isCollection) {
    return pyricCollection(db, target.path);
  }
  const isGroup = target.__ref === 'group';
  if (isGroup) {
    return pyricCollectionGroup(db, target.collectionId);
  }
  const hasUnsupportedTarget = target.__ref !== 'query';
  if (hasUnsupportedTarget) {
    throw new FirebaseError('invalid-argument', 'Unsupported Firestore target descriptor.');
  }
  let current = constructTarget(db, target.source) as CollectionReference | Query;
  for (const constraint of target.constraints) {
    current = pyricQuery(current, resolveConstraint(constraint, db));
  }
  return current;
}

function resolveConstraint(constraint: QueryConstraintDescriptor, db: Firestore): ReturnType<typeof pyricWhere> {
  const references = { create: (path: string) => pyricDoc(db, path) };
  // Snapshot cursors (`fromSnapshot: true`) may carry stored references from
  // another database; preserve their `databaseId` as `RulesReference` values
  // (matching `cursorValuesFromSnapshot` in the in-process sandbox) rather than
  // rewriting them onto the query's `db` handle.
  const snapshotCursorReferences = {
    create: (path: string, databaseId?: string) => new RulesReference(path, databaseId),
  };
  const decodeCursorValues = (
    values: readonly unknown[],
    encoding: DocValueEncoding | undefined,
    fromSnapshot?: boolean,
  ): unknown[] => {
    const decoder = fromSnapshot === true ? snapshotCursorReferences : references;
    for (const value of values) assertEncodedDocValueDepth(value);
    return values.map(value => decodeDocValue(value, decoder, encoding));
  };
  switch (constraint.kind) {
    case 'where': {
      assertEncodedDocValueDepth(constraint.value);
      let whereField: string | pyricFieldPath = constraint.field;
      if (constraint.fieldSegments !== undefined) {
        whereField = new pyricFieldPath(...constraint.fieldSegments);
      }
      return pyricWhere(
        whereField,
        constraint.op as Parameters<typeof pyricWhere>[1],
        decodeDocValue(constraint.value, references, constraint.valueEncoding),
      );
    }
    // Composite filters rebuild through the modular `and`/`or` factories,
    // which validate operands: an empty composite or a nested non-filter
    // throws the same TypeError the in-page SDK raises (surfaces as an
    // error res / snap-error, never a crash).
    case 'and':
      return pyricAnd(...constraint.filters.map((filter) => resolveConstraint(filter, db)));
    case 'or':
      return pyricOr(...constraint.filters.map((filter) => resolveConstraint(filter, db)));
    case 'orderBy': {
      let orderField: string | pyricFieldPath = constraint.field;
      if (constraint.fieldSegments !== undefined) {
        orderField = new pyricFieldPath(...constraint.fieldSegments);
      }
      return pyricOrderBy(orderField, constraint.direction);
    }
    case 'limit':
      return pyricLimit(constraint.n);
    case 'limitToLast':
      return pyricLimitToLast(constraint.n);
    // Cursor values rehydrate for the same reason as `where` values —
    // `startAfter(<timestamp>)` must position against real Timestamps.
    case 'startAt': {
      const c = pyricStartAt(...decodeCursorValues(constraint.values, constraint.valueEncoding, constraint.fromSnapshot));
      if (constraint.fromSnapshot) (c as { _fromSnapshot?: boolean })._fromSnapshot = true;
      return c;
    }
    case 'startAfter': {
      const c = pyricStartAfter(...decodeCursorValues(constraint.values, constraint.valueEncoding, constraint.fromSnapshot));
      if (constraint.fromSnapshot) (c as { _fromSnapshot?: boolean })._fromSnapshot = true;
      return c;
    }
    case 'endAt': {
      const c = pyricEndAt(...decodeCursorValues(constraint.values, constraint.valueEncoding, constraint.fromSnapshot));
      if (constraint.fromSnapshot) (c as { _fromSnapshot?: boolean })._fromSnapshot = true;
      return c;
    }
    case 'endBefore': {
      const c = pyricEndBefore(...decodeCursorValues(constraint.values, constraint.valueEncoding, constraint.fromSnapshot));
      if (constraint.fromSnapshot) (c as { _fromSnapshot?: boolean })._fromSnapshot = true;
      return c;
    }
  }
}

// ─── Snapshot serialization ───────────────────────────────────────────────

/**
 * Serialize a document snapshot to cross-port form.
 * Uses JSON-via-serializeDocData so Timestamp/Bytes/LatLng survive.
 */
export function serializeDocSnap(
  snap: {
    id: string;
    path?: string;
    ref?: { path?: string };
    exists: boolean | (() => boolean);
    metadata?: { hasPendingWrites?: boolean };
    data(options?: { serverTimestamps?: 'estimate' | 'previous' | 'none' }): Record<string, unknown> | undefined;
  },
  encoding?: ResponseDocValueEncoding,
): {
  id: string;
  path?: string;
  exists: boolean;
  data?: SerializedDocData;
  serverTimestampVariants?: { none: SerializedDocData; previous: SerializedDocData };
} {
  let existsBool = snap.exists === true;
  if (typeof snap.exists === 'function') {
    existsBool = snap.exists();
  }
  let serializedData: SerializedDocData | undefined;
  let serverTimestampVariants: { none: SerializedDocData; previous: SerializedDocData } | undefined;
  if (existsBool) {
    if (snap.metadata?.hasPendingWrites === true) {
      const estimateDoc = readWireSnapshotData(snap, { serverTimestamps: 'estimate' });
      const noneDoc = readWireSnapshotData(snap, { serverTimestamps: 'none' });
      if (estimateDoc !== undefined) {
        const serializedEstimate = serializeDocData(estimateDoc, encoding);
        serializedData = serializedEstimate;
        if (noneDoc !== undefined) {
          const serializedNone = serializeDocData(noneDoc, encoding);
          if (serializedEstimate.json !== serializedNone.json) {
            let prevDoc = readWireSnapshotData(snap, { serverTimestamps: 'previous' });
            if (prevDoc === undefined) prevDoc = noneDoc;
            serverTimestampVariants = {
              none: serializedNone,
              previous: serializeDocData(prevDoc, encoding),
            };
          }
        }
      }
    } else {
      const data = readWireSnapshotData(snap);
      if (data !== undefined) {
        serializedData = serializeDocData(data, encoding);
      }
    }
  }
  const serialized: {
    id: string;
    path?: string;
    exists: boolean;
    data?: SerializedDocData;
    serverTimestampVariants?: { none: SerializedDocData; previous: SerializedDocData };
  } = {
    id: snap.id,
    path: snap.path ?? snap.ref?.path,
    exists: existsBool,
    data: serializedData,
  };
  if (serverTimestampVariants !== undefined) {
    serialized.serverTimestampVariants = serverTimestampVariants;
  }
  return serialized;
}

// ─── Auth lens (Pyric Studio) ─────────────────────────────────────────────

/**
 * Resolve the Firestore handle an op runs against, given its `actAs` lens
 * (Pyric Studio auth lens, T2 — implements the C2 protocol seam).
 *
 * Resolution by `actAs.mode` (absent ⇒ the app's session):
 *
 *   - `app-session` (and `actAs` absent): `ctx.db` — the shared sandbox-live
 *     handle. Reads `sandbox.currentUser` per op, so rules evaluate under
 *     whoever the served app is signed in as. This is the unchanged default
 *     and the ONLY lens the app itself ever uses.
 *
 *   - `{ mode: 'as', uid }` (impersonation — the rules-debugging primitive):
 *     a FROZEN-identity `getFirestore(sandbox.withAuth({ uid }))` handle.
 *     Security rules APPLY and evaluate as that user — `request.auth.uid`
 *     resolves to `uid`. This lets Studio "re-run this denied op as the user
 *     who attempted it" (Wave-2 rules-debugging, F4). Handles are cached
 *     per-uid on `ctx.lensHandles`.
 *
 *   - `{ mode: 'admin' }` (rule bypass): a modular `getAdminFirestore(sandbox)`
 *     handle (pyric Gap #2) whose ops skip security-rule evaluation while still
 *     reading/writing the same store and emitting events. This is Studio's
 *     "edit anything as admin" surface (F2). Cached on `ctx.adminDb`.
 *
 *   - `{ mode: 'anon' }` (explicitly unauthenticated): a frozen
 *     `getFirestore(sandbox.withAuth(null))` handle — rules apply with
 *     `request.auth == null`. The remote arm's `withAuth(null)`; distinct from
 *     an ABSENT lens, which resolves to the port's session. Cached on
 *     `ctx.anonDb`.
 *
 * WRITE-IMPERSONATION GATING (open micro-decision #1, honoured): the resolver
 * itself is symmetric — an `{ mode: 'as', uid }` lens applies to BOTH reads and
 * writes (a write-as-user is denied/allowed exactly as that user's rules say).
 * The POLICY decision — "read-as-user always; write-as-user only on an explicit
 * reproduce path" — is enforced at the CALLER (the Studio client / UI chooses
 * when to attach a write op's `actAs`), NOT here. Default behaviour stays admin/
 * app-session unless a caller sets `actAs`; no UI is added by T2.
 */
export function lensDb(
  ctx: HostCtx,
  actAs?: AuthLens,
  port?: PortLike,
  databaseId?: string,
): Firestore {
  if (databaseId !== undefined && databaseId !== '' && databaseId !== '(default)') {
    return lensNamedFirestoreDb(ctx, databaseId, actAs, port);
  }
  // Absent / app-session -> the port's session handle (or ctx.db when signed out / port omitted).
  if (!actAs || actAs.mode === 'app-session') {
    return port ? sessionDb(ctx, port) : ctx.db;
  }

  // { mode: 'admin' } → a modular rules-bypass handle (cached per ctx).
  if (actAs.mode === 'admin') {
    return (ctx.adminDb ??= pyricGetAdminFirestore(ctx.sandbox));
  }

  // { mode: 'anon' } → a genuinely UNAUTHENTICATED handle
  // (`withAuth(null)` — `request.auth == null` in rules). NOT the same as an
  // absent lens, which resolves to the PORT'S SESSION: a relayed op that
  // means "no auth" must pin this lens or it silently runs as whoever the
  // browser tab is signed in as.
  if (actAs.mode === 'anon') {
    return (ctx.anonDb ??= pyricGetFirestore(ctx.sandbox.withAuth(null)));
  }

  // { mode: 'as', uid } → a frozen-identity handle; rules evaluate as `uid`.
  const handles = (ctx.lensHandles ??= new Map());
  const key = lensCacheKey(actAs);
  let handle = handles.get(key);
  if (!handle) {
    handle = pyricGetFirestore(ctx.sandbox.withAuth(authStateForLens(actAs)));
    handles.set(key, handle);
  }
  return handle;
}

const FORBIDDEN_LENS_KEYS = new Set(['__proto__', 'prototype', 'constructor', 'mode']);

export function authStateForLens(
  actAs: Extract<AuthLens, { mode: 'as' }>,
): NonNullable<AuthState> {
  const state: NonNullable<AuthState> = { uid: actAs.uid };
  if (actAs.token !== undefined) state.token = actAs.token;
  if (actAs.tenant !== undefined) state.tenant = actAs.tenant;
  for (const [key, value] of Object.entries(actAs)) {
    if (key === 'uid' || key === 'token' || key === 'tenant' || FORBIDDEN_LENS_KEYS.has(key)) {
      continue;
    }
    if (value === undefined) continue;
    Object.defineProperty(state, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return state;
}

export function lensCacheKey(actAs: Extract<AuthLens, { mode: 'as' }>): string {
  const record = actAs as Record<string, unknown>;
  const parts = [actAs.uid];
  if (actAs.tenant !== undefined) parts.push(`tenant:${actAs.tenant}`);
  if (actAs.token !== undefined) parts.push(stringifyClaimJson(actAs.token));
  const extraKeys = Object.keys(record)
    .filter(
      (key) =>
        key !== 'uid' &&
        key !== 'tenant' &&
        key !== 'token' &&
        !FORBIDDEN_LENS_KEYS.has(key) &&
        record[key] !== undefined,
    )
    .sort();
  if (extraKeys.length > 0) {
    const extra: Record<string, unknown> = {};
    for (const key of extraKeys) {
      Object.defineProperty(extra, key, {
        value: record[key],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    parts.push(`extra:${stringifyClaimJson(extra)}`);
  }
  return parts.join(':');
}

/** Cache key for a real port session; claims and tenant are part of authorization identity. */
export function sessionCacheKey(session: MintedSession): string {
  const tenantPart = session.state.tenant ?? '';
  return session.state.token === undefined
    ? `${session.user.uid}:${tenantPart}`
    : `${session.user.uid}:${tenantPart}:${stringifyClaimJson(session.state.token)}`;
}

/**
 * Normalise a per-op `actAs` lens to the {@link AuthLens} provenance shape that
 * the unified sandbox event stream stamps on each event's `authLens` field.
 *
 * Absent ⇒ `{ mode: 'app-session' }` (the app's own session) — matching how
 * `EventProvenance.authLens` reads when omitted. C1 added the field to events;
 * T1 owns the EMIT path that actually writes it. T2's job is to thread the lens
 * THROUGH the host so T1 has the value at emit time: see the call in `handleOp`
 * where the resolved lens is passed to the sandbox via `withLens` when that
 * emit seam exists. Today the sandbox event emitters infer `authLens` from the
 * acting identity (the impersonation handle's frozen `auth` is `{ uid }`, so a
 * rules eval already carries that uid); this helper exists so the host has a
 * single canonical normaliser when the explicit emit-time stamp lands.
 */
export function lensProvenance(actAs?: AuthLens): AuthLens {
  return actAs ?? { mode: 'app-session' };
}

/**
 * Resolve the data handle for an op/sub carrying NO explicit lens: the
 * PORT'S SESSION (#754). A signed-in port gets a per-session-token cached
 * `getFirestore(sandbox.withAuth(session.state))` handle — rules evaluate
 * under its uid + custom claims, exactly like a globally signed-in user. A
 * signed-out port falls back to `ctx.db` (sandbox-live; `currentUser` is
 * never set in served mode, so that is the unauthenticated view).
 *
 * This is NOT the impersonation lens: the session was minted by validated
 * sign-in on this port (`sandbox.mintSession`), so both reads and writes
 * legitimately run as that user — the write-impersonation gate on the
 * Studio `as` lens does not apply to a port's own session.
 *
 * Claim changes become visible when the client forces an ID-token refresh;
 * host-auth updates the port session, clears all session-bound service
 * caches, and re-establishes that port's listeners under the new token.
 */
function sessionDb(ctx: HostCtx, port: PortLike): Firestore {
  const session = portSession(ctx, port);
  if (!session) return ctx.db;
  const cache = (ctx.sessionDbs ??= new Map());
  const key = sessionCacheKey(session);
  let handle = cache.get(key);
  if (!handle) {
    handle = pyricGetFirestore(ctx.sandbox.withAuth(session.state));
    cache.set(key, handle);
  }
  return handle;
}

// ─── Op provenance ─────────────────────────────────────────────────────────

/**
 * Op provenance from an inbound message, bound at ISSUE time. This is the
 * source of truth for both the synchronous ambient window used by immediate
 * emitters and the operation-scoped Storage handle used across awaits.
 *
 *   - `actor`: a client that DECLARED itself the issuer (`issuer: 'studio'`,
 *     stamped by Studio's worker client — `setOpIssuer` in client.ts) gets
 *     `actor: { kind: 'studio' }`. Bridge-relayed frames are forwarded
 *     with the stamp cleared (client.ts `relayWorkerOp`), so remote traffic
 *     carries `relaySource: 'remote'` and remains unattributed rather than
 *     being silently promoted to either Studio or page app traffic.
 *   - `authLens`: the op's EFFECTIVE lens (`msg.actAs`) whenever present —
 *     independent of issuer, because admin is admin regardless of who asked
 *     (an agent tool relay's admin op must classify as a rules BYPASS in
 *     Traffic, not a rules allow).
 *
 *   - `caller`: the connection `handleMessage` bound to the frame
 *     (`host/caller.ts`), on every op that has one.
 *
 * Plain served-app operations get their source and lens from their service
 * handles, so for them this returns the caller alone.
 * Firestore subscription registration is the exception: listener lifecycle
 * envelopes originate below that handle, so a normal worker subscription is
 * stamped here as app/app-session. Its later unattributed detach can then be
 * correlated to the accepted registration by the activity monitor.
 */
export function opProvenance(
  msg: InboundMessage,
  activityJourneyId?: string,
): EventProvenance | undefined {
  const issuer = (msg as { issuer?: 'studio' }).issuer;
  const relaySource = (msg as { relaySource?: 'remote'; clientSessionId?: string }).relaySource
    ?? ((msg as { clientSessionId?: string }).clientSessionId ? 'remote' : undefined);
  const actAs = (msg as { actAs?: AuthLens }).actAs;
  const target = msg.t === 'sub' ? msg.target : undefined;
  // A page's own subscription, on either service, carries its client
  // subscription id as the activity listener id, so the page can match a
  // delivery it observes to the listener the sandbox recorded.
  const isAppSubscription = issuer !== 'studio'
    && relaySource !== 'remote'
    && target !== null
    && typeof target === 'object'
    && ('__ref' in target || (target as { service?: string }).service === 'rtdb');
  const isAppFirestoreSubscription = isAppSubscription;
  const caller = callerOf(msg);
  const bindsCaller = caller === undefined ? {} : { caller };
  if (
    issuer !== 'studio'
    && relaySource !== 'remote'
    && !actAs
    && !isAppFirestoreSubscription
    && activityJourneyId === undefined
  ) return caller === undefined ? undefined : { caller };
  return {
    ...bindsCaller,
    actor: relaySource === 'remote'
      ? { kind: 'unattributed' }
      : issuer === 'studio'
        ? { kind: 'studio' }
        : { kind: 'app', ...(activityJourneyId ? { journeyId: activityJourneyId } : {}) },
    authLens: actAs ?? { mode: 'app-session' },
    ...(isAppFirestoreSubscription
      ? { activity: { listenerId: (msg as { subId: string }).subId } }
      : {}),
    ...(msg.t === 'op' && msg.method === 'getDoc' && msg.activity?.groupKind
      ? { activity: { groupKind: msg.activity.groupKind } }
      : {}),
  };
}
