/**
 * Pure event-payload builders and target helpers for {@link ListenerDispatch}.
 */
import type {
  ListenerLifecycleEvent,
  ListenerOwner,
  SnapshotDeliveryEvent,
  SnapshotSuppressedEvent,
} from '../../sandbox/types/events.js';
import { nextRequestEventId } from './request-events.js';
import type { ListenerAuth, QuerySnapshotTarget } from './snapshot-listeners.js';

export function sameListenerAuth(
  left: { readonly uid: string | null } | null | undefined,
  right: ListenerAuth,
): boolean {
  if (left === undefined) return false;
  return (left?.uid ?? null) === (right?.uid ?? null);
}

/** The public event shape of a query listener's target. */
export function queryEventTarget(
  target: QuerySnapshotTarget,
  withQuery = false,
): { kind: 'query'; collection: string; collectionGroup?: true; query?: unknown } {
  return {
    kind: 'query',
    collection: target.collection,
    ...(target.collectionGroup ? { collectionGroup: true as const } : {}),
    ...(withQuery && target.constraints?.activityQuery
      ? { query: target.constraints.activityQuery }
      : {}),
  };
}

function projectListenerAuth(auth: ListenerAuth): SnapshotDeliveryEvent['auth'] {
  return auth ? { uid: auth.uid, ...(auth.token ? { token: auth.token } : {}) } : null;
}

export function buildSnapshotDeliveryEvent(input: {
  at: number;
  listenerId: string;
  target: SnapshotDeliveryEvent['target'];
  auth: ListenerAuth;
  addedCount: number;
  modifiedCount: number;
  removedCount: number;
  size: number;
  sample?: { docs: Array<{ path: string; data: Record<string, unknown> | null }> };
  triggeredBy?: { method: string; path: string };
  owners?: ListenerOwner[];
}): SnapshotDeliveryEvent {
  return {
    kind: 'snapshot_delivery',
    id: nextRequestEventId().replace(/^req-/, 'snd-'),
    at: input.at,
    listenerId: input.listenerId,
    target: input.target,
    auth: projectListenerAuth(input.auth),
    addedCount: input.addedCount,
    modifiedCount: input.modifiedCount,
    removedCount: input.removedCount,
    size: input.size,
    ...(input.sample ? { sample: input.sample } : {}),
    ...(input.triggeredBy ? { triggeredBy: input.triggeredBy } : {}),
    ...(input.owners !== undefined ? { owners: input.owners } : {}),
  };
}

export function buildSnapshotSuppressedEvent(input: {
  at: number;
  listenerId: string;
  target: SnapshotSuppressedEvent['target'];
  auth: ListenerAuth;
  triggeredBy?: { method: string; path: string };
}): SnapshotSuppressedEvent {
  return {
    kind: 'snapshot_suppressed',
    id: nextRequestEventId().replace(/^req-/, 'sup-'),
    at: input.at,
    listenerId: input.listenerId,
    target: input.target,
    auth: projectListenerAuth(input.auth),
    reason: 'no-op',
    ...(input.triggeredBy ? { triggeredBy: input.triggeredBy } : {}),
  };
}

export function buildListenerLifecycleEvent(input: {
  at: number;
  phase: 'listener_attach' | 'listener_detach';
  listenerId: string;
  target: ListenerLifecycleEvent['target'];
  auth: ListenerAuth;
  owners?: ListenerOwner[];
}): ListenerLifecycleEvent {
  return {
    kind: input.phase,
    id: nextRequestEventId().replace(/^req-/, 'lc-'),
    at: input.at,
    listenerId: input.listenerId,
    target: input.target,
    auth: projectListenerAuth(input.auth),
    ...(input.owners !== undefined ? { owners: input.owners } : {}),
  };
}
