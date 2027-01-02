/**
 * Lean worker-host dispatcher for the main-thread leader bundle.
 *
 * Routes Firestore, Auth, Realtime Database, rules, clock, and `getVersion`
 * directly to the existing worker-host family handlers, while omitting the
 * agent tool bridge (`zod`), live-mode observation, Storage, AI, Messaging,
 * Crashlytics, and App Check so the classic-script bundle fits under 512 KiB
 * per file and 1.5 MiB combined with the 3-file split `pyric` browser build.
 */

import { FirebaseError } from 'pyric/app';
import {
  authSubsFor,
  cleanupPortSession,
  handleAuthOp,
  handleAuthSub,
  handleAuthUnsub,
  isAuthOp,
  setPortOrigin,
} from '../host-auth.js';
import {
  activityJourneyId,
  fail,
  ok,
  type HostCtx,
  type PortLike,
} from '../host-context.js';
import { handleCustomTokenSignIn } from '../host/auth-custom-token.js';
import { bindCaller, callerFor, setPortClientId, setPortTabId } from '../host/caller.js';
import { handleClockOp, isClockOp, subscribeClock, unsubscribeClock } from '../host/clock.js';
import { lensDb, opProvenance } from '../host/core.js';
import {
  handleUndeclaredFirestoreDatabaseOp,
  isUndeclaredRequestedDatabase,
} from '../host/firestore-databases.js';
import { handleFirestoreReadOp, isFirestoreReadOp } from '../host/firestore-reads.js';
import { handleFirestoreWriteOp, isFirestoreWriteOp } from '../host/firestore-writes.js';
import { adoptAppDefaultRtdbInstance } from '../host/rtdb-instances.js';
import {
  drainPortRtdbDisconnects,
  forgetPortRtdbConnection,
  handleRtdbOp,
  isRtdbOp,
} from '../host/rtdb.js';
import {
  dropPortSubscriptionIntents,
  handleRtdbSub,
  handleSub,
  handleUnsub,
} from '../host/subscriptions.js';
import {
  WORKER_PROTOCOL_VERSION,
  isAuthSub,
  isRtdbSub,
  type FirestoreSubMessage,
  type InboundMessage,
  type OpMessage,
} from '../protocol.js';
import { requestDatabaseId } from '../request-database-id.js';
import { handleLeanRulesOp, isLeanRulesOp } from './lean-rules.js';
import { refuseInvalidLeanInboundMessage } from './lean-validation.js';
import type { LeaderRulesStore } from './rules-store.js';

function unsupportedError(label: string): FirebaseError {
  return new FirebaseError(
    'unimplemented',
    `Operation '${label}' is not included in the lean main-thread leader host.`,
  );
}

function isFirestoreSubTarget(target: unknown): boolean {
  if (target === null || typeof target !== 'object') return false;
  return '__ref' in target && (target as { service?: unknown }).service === undefined;
}

function refuseDeletedPort(port: PortLike, msg: InboundMessage): void {
  const error = { code: 'app/app-deleted', message: 'Firebase App was deleted' };
  if (msg.t === 'op' || msg.t === 'tool' || msg.t === 'method' || msg.t === 'observe' || msg.t === 'unobserved') {
    fail(port, msg.id, Object.assign(new Error(error.message), error));
  } else if (msg.t === 'sub') {
    port.postMessage({ t: 'snap', subId: msg.subId, value: { __error: error } });
  }
}

/** Tear down all per-port subscriptions and session state on the lean host. */
export function cleanupLeanPort(ctx: HostCtx, port: PortLike): void {
  (ctx.disconnectedPorts ??= new WeakSet()).add(port);
  const failures: unknown[] = [];
  const attempt = (cleanup: () => void): void => {
    try {
      cleanup();
    } catch (error) {
      failures.push(error);
    }
  };
  attempt(() => { authSubsFor(ctx).delete(port); });
  attempt(() => { cleanupPortSession(ctx, port); });
  attempt(() => { dropPortSubscriptionIntents(ctx, port); });
  attempt(() => { forgetPortRtdbConnection(ctx, port); });
  attempt(() => { unsubscribeClock(ctx, port); });

  const portSubs = ctx.subs.get(port);
  if (portSubs !== undefined) {
    for (const unsub of portSubs.values()) attempt(unsub);
    ctx.subs.delete(port);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, 'Multiple leader-host port resources failed to tear down');
  }
}

/** Drain queued RTDB onDisconnect work before tearing down a lean host port. */
export async function cleanupLeanPortWithDisconnect(ctx: HostCtx, port: PortLike): Promise<void> {
  let drainFailure: unknown;
  try {
    await drainPortRtdbDisconnects(ctx, port);
  } catch (error) {
    drainFailure = error;
  }
  try {
    cleanupLeanPort(ctx, port);
  } catch (error) {
    if (drainFailure !== undefined) {
      throw new AggregateError([drainFailure, error], 'Multiple leader-host port resources failed to tear down');
    }
    throw error;
  }
  if (drainFailure !== undefined) throw drainFailure;
}

export interface LeanDispatcherOptions {
  readonly epoch: string;
  readonly rulesStore: LeaderRulesStore;
}

/** Create a lean `handleMessage` dispatcher bound to one leader tenure's rules store. */
export function createLeanMessageDispatcher(
  options: LeanDispatcherOptions,
): (ctx: HostCtx, port: PortLike, msg: InboundMessage) => Promise<void> {
  const handleOp = async (ctx: HostCtx, port: PortLike, msg: OpMessage): Promise<void> => {
    if (msg.method === 'auth.signInWithCustomToken') {
      await handleCustomTokenSignIn(ctx, port, msg);
      return;
    }
    if (isAuthOp(msg.method)) {
      await handleAuthOp(ctx, port, msg);
      return;
    }
    if (msg.method === 'getVersion') {
      ok(port, msg.id, {
        version: options.epoch,
        instanceId: ctx.instanceId,
        workerProtocol: WORKER_PROTOCOL_VERSION,
      });
      return;
    }
    const isFsRead = isFirestoreReadOp(msg.method);
    const isFsWrite = isFirestoreWriteOp(msg.method);
    if (isFsRead || isFsWrite) {
      const requestedDb = requestDatabaseId(msg);
      if (isUndeclaredRequestedDatabase(ctx, requestedDb)) {
        handleUndeclaredFirestoreDatabaseOp(ctx, port, msg, requestedDb, isFsRead);
        return;
      }
      let fsDb: ReturnType<typeof lensDb>;
      try {
        fsDb = lensDb(ctx, msg.actAs, port, requestedDb);
      } catch (error) {
        fail(port, msg.id, error);
        return;
      }
      if (isFsRead) {
        await handleFirestoreReadOp(ctx, port, msg, fsDb);
      } else {
        await handleFirestoreWriteOp(ctx, port, msg, fsDb);
      }
      return;
    }
    if (isLeanRulesOp(msg.method)) {
      await handleLeanRulesOp(ctx, port, msg, options.rulesStore);
      return;
    }
    if (isRtdbOp(msg.method)) {
      await handleRtdbOp(ctx, port, msg);
      return;
    }
    if (isClockOp(msg.method)) {
      await handleClockOp(ctx, port, msg);
      return;
    }
    fail(port, msg.id, unsupportedError(String((msg as { method: unknown }).method)));
  };

  const route = async (ctx: HostCtx, port: PortLike, msg: InboundMessage): Promise<void> => {
    if (msg.t === 'op') {
      await handleOp(ctx, port, msg);
      return;
    }
    if (msg.t === 'sub') {
      if (isAuthSub(msg)) {
        handleAuthSub(ctx, port, msg);
      } else if (isRtdbSub(msg)) {
        handleRtdbSub(ctx, port, msg);
      } else if (isFirestoreSubTarget(msg.target)) {
        handleSub(ctx, port, msg as FirestoreSubMessage);
      } else {
        const err = unsupportedError(`sub:${typeof msg.target === 'string' ? msg.target : 'service'}`);
        port.postMessage({
          t: 'snap',
          subId: msg.subId,
          value: { __error: { code: err.code, message: err.message } },
        });
      }
      return;
    }
    if (msg.t === 'unsub') {
      if (!handleAuthUnsub(ctx, port, msg.subId)) {
        handleUnsub(ctx, port, msg);
      }
      return;
    }
    if (msg.t === 'disconnect') {
      try {
        await cleanupLeanPortWithDisconnect(ctx, port);
        ok(port, msg.id, undefined);
      } catch (error) {
        fail(port, msg.id, error);
      }
      return;
    }
    if (msg.t === 'clock-subscribe') {
      subscribeClock(ctx, port);
      return;
    }
    if (msg.t === 'tool' || msg.t === 'method' || msg.t === 'observe' || msg.t === 'unobserved') {
      fail(port, msg.id, unsupportedError(msg.t));
    }
  };

  return async (ctx: HostCtx, port: PortLike, msg: InboundMessage): Promise<void> => {
    if (refuseInvalidLeanInboundMessage(port, msg)) return;
    const isDisconnect = msg.t === 'disconnect';
    if (ctx.disconnectedPorts?.has(port) === true && !isDisconnect) {
      refuseDeletedPort(port, msg);
      return;
    }
    if (msg.t === 'appConfig') {
      if (msg.origin !== undefined) setPortOrigin(port, msg.origin);
      if (msg.tabId !== undefined) setPortTabId(ctx, port, msg.tabId);
      if (msg.clientId !== undefined) setPortClientId(port, msg.clientId);
      if (ctx.appOptions === undefined) {
        ctx.appOptions = structuredClone(msg.options);
        adoptAppDefaultRtdbInstance(ctx);
      }
      return;
    }

    bindCaller(msg, callerFor(ctx, port, msg));
    let isFirestoreTarget = false;
    if (msg.t === 'op') {
      isFirestoreTarget = isFirestoreReadOp(msg.method);
    } else if (msg.t === 'sub') {
      isFirestoreTarget = isFirestoreSubTarget(msg.target);
    }
    const journeyId = isFirestoreTarget ? activityJourneyId(ctx, port) : undefined;
    const prov = opProvenance(msg, journeyId);
    const runWithProvenance = ctx.sandbox.runWithProvenance;
    if (prov !== undefined && runWithProvenance !== undefined) {
      await runWithProvenance.call(ctx.sandbox, prov, () => route(ctx, port, msg));
      return;
    }
    await route(ctx, port, msg);
  };
}
