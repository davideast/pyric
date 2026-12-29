/**
 * Remote worker-relay RTDB listener registration (`on`, `off`, `once`), pinned
 * to `actAs: { mode: 'admin' }` and scoped by `(path, queryId, eventType)`.
 */

import type { RemoteSandboxChannel } from 'pyric/sandbox';
import {
  evaluateQueryRead,
  isDefaultQuerySpec,
  isInfoPath,
  jsonEqual,
  normalizeNode,
  type QuerySpec,
} from 'pyric/database/internal';
import type { AdminServiceLifecycle } from '../app/lifecycle.js';
import {
  assertValidEventType,
  ChildWindowDiffer,
  isChildEventType,
} from './child-diff.js';
import { buildSandboxSnap, storedChildAt } from './data-snapshot.js';
import type { AdminListenerTable } from './listener-table.js';
import { toWireQuerySpec, type WireQuerySpec } from './query.js';
import { joinPath, pathSegments } from './tree-store.js';
import {
  resolveListenerArgs,
  validateCallbackArg,
  validateContextArg,
  type DataSnapshot,
  type EventType,
  type JsonValue,
  type Reference,
  type SnapshotCallback,
} from './types.js';

const REMOTE_ADMIN_LENS = { mode: 'admin' } as const;

interface RemoteWireEntry {
  key: string;
  value?: unknown;
  priority?: string | number | null;
  exportValue?: unknown;
}

export interface RemoteWireSnapshot {
  key: string | null;
  exists: boolean;
  value: unknown;
  exportValue?: unknown;
  entries?: RemoteWireEntry[];
  size: number;
}

export interface RemoteListenTarget {
  readonly channel: RemoteSandboxChannel;
  readonly instance: string | undefined;
  /** The identity the subscription carries; admin when absent. */
  readonly actAs?: { readonly mode: string };
  readonly lifecycle?: AdminServiceLifecycle;
  readonly listeners: AdminListenerTable;
  readonly canonical: string;
  readonly refAt: (path: string) => Reference;
  readonly observeConnection?: (next: (online: boolean) => void) => () => void;
  readonly waitConnectionBarrier?: () => Promise<void> | null;
  readonly onWireSnapshot?: (canonical: string, wire: RemoteWireSnapshot) => void;
  readonly onWireError?: (canonical: string) => void;
  readonly readWarmCachedValue?: (
    canonical: string,
  ) => { found: boolean; stored: JsonValue; exported: JsonValue };
}

function isJsonRecord(candidate: JsonValue): candidate is { [key: string]: JsonValue } {
  return candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate);
}

function buildInfoWireSnapshot(
  segs: readonly string[],
  spec: QuerySpec,
  online: boolean,
): RemoteWireSnapshot {
  let raw: JsonValue = { connected: online, serverTimeOffset: 0 };
  for (const seg of segs.slice(1)) {
    if (!isJsonRecord(raw) || !Object.hasOwn(raw, seg)) {
      raw = null;
      break;
    }
    raw = raw[seg] ?? null;
  }
  let snapKey: string | null = null;
  if (segs.length > 0) {
    const lastSeg = segs[segs.length - 1];
    if (lastSeg !== undefined) {
      snapKey = lastSeg;
    }
  }
  if (!isDefaultQuerySpec(spec)) {
    const { val, rows } = evaluateQueryRead(raw, spec);
    const entries: RemoteWireEntry[] = rows.map((row) => ({
      key: row.key,
      value: row.value,
      exportValue: row.value,
    }));
    return {
      key: snapKey,
      exists: val !== null,
      value: val,
      exportValue: val,
      entries,
      size: rows.length,
    };
  }
  let size = 0;
  if (isJsonRecord(raw)) {
    size = Object.keys(raw).length;
  }
  return {
    key: snapKey,
    exists: raw !== null,
    value: raw,
    exportValue: raw,
    size,
  };
}

function subscribeRemoteInfo(
  target: RemoteListenTarget,
  segs: readonly string[],
  spec: QuerySpec,
  eventType: EventType,
  onSnap: (wire: RemoteWireSnapshot) => void,
): () => void {
  const observe = target.observeConnection ?? ((next) => {
    next(true);
    return () => {};
  });
  let delivered = false;
  let lastComparable: JsonValue = null;
  return observe((online) => {
    const wire = buildInfoWireSnapshot(segs, spec, online);
    if (eventType === 'value') {
      const comparable: JsonValue = [
        wire.exists,
        (wire.value as JsonValue) ?? null,
        (wire.entries?.map((entry) => [entry.key, (entry.value as JsonValue) ?? null]) ?? null) as JsonValue,
      ];
      if (delivered && jsonEqual(lastComparable, comparable)) return;
      delivered = true;
      lastComparable = comparable;
    }
    onSnap(wire);
  });
}

export function hydrateRemoteWireSnapshot(
  refAt: (path: string) => Reference,
  canonical: string,
  wire: RemoteWireSnapshot,
): DataSnapshot {
  const stored = normalizeNode(wire.value ?? null);
  const orderedEntries = wire.entries?.map((entry) => ({
    key: entry.key,
    value: Object.hasOwn(entry, 'value')
      ? normalizeNode(entry.value ?? null)
      : storedChildAt(stored, entry.key),
    exportValue: entry.exportValue,
  }));
  return buildSandboxSnap(
    refAt,
    canonical,
    stored,
    wire.exportValue,
    orderedEntries,
  );
}

function subscribeRemoteRtdb(
  target: RemoteListenTarget,
  wireQuery: WireQuerySpec | undefined,
  eventType: EventType,
  onSnap: (value: unknown) => void,
  onError: (err: Error & { code: string }) => void,
): () => void {
  const subTarget: Record<string, unknown> = {
    service: 'rtdb',
    instance: target.instance,
    path: target.canonical,
  };
  if (wireQuery !== undefined) {
    subTarget.query = wireQuery;
  }
  if (eventType !== 'value') {
    subTarget.event = eventType;
  }
  let delivering = 0;
  let detached = false;
  const rawDetach = target.channel.subscribe(
    { target: subTarget, actAs: target.actAs ?? REMOTE_ADMIN_LENS },
    (value) => {
      delivering += 1;
      try {
        onSnap(value);
      } finally {
        delivering -= 1;
      }
    },
    (err) => {
      delivering += 1;
      try {
        onError(err);
      } finally {
        delivering -= 1;
      }
    },
  );
  return () => {
    if (detached) return;
    detached = true;
    if (delivering > 0) {
      // Lazy remote channels invoke `onSnap` before `h.channel.subscribe(...)`
      // finishes returning to assign `subscription.detach`. Deferring one
      // microtask ensures `subscription.detach` is populated so `worker-unsub`
      // reaches the host, while `isSettled` / `entry.active` already silence
      // any further callbacks immediately.
      queueMicrotask(rawDetach);
      return;
    }
    rawDetach();
  };
}

function deliverRemoteCallback(
  eventType: EventType,
  callback: unknown,
  context: unknown,
  snap: DataSnapshot,
  prevKey: string | null,
): void {
  if (typeof callback !== 'function') return;
  try {
    if (eventType === 'value') {
      (callback as (this: unknown, s: DataSnapshot) => unknown).call(context, snap);
    } else {
      (callback as SnapshotCallback).call(context, snap, prevKey);
    }
  } catch (callbackErr) {
    // Isolate user listener callback throws per Firebase RTDB observer contract.
    void callbackErr;
  }
}

export function onceRemoteListener(
  target: RemoteListenTarget,
  spec: QuerySpec,
  eventType: EventType,
  successCb?: unknown,
  failureCallbackOrContext?: unknown,
  context?: unknown,
): Promise<DataSnapshot> {
  assertValidEventType('once', eventType);
  validateCallbackArg('Query.once', 'callback', successCb, true);
  const { failureCb, boundContext } = resolveListenerArgs(
    'Query.once',
    failureCallbackOrContext,
    context,
  );
  const segs = pathSegments(target.canonical);
  const wireQuery = toWireQuerySpec(spec);
  let differ: ChildWindowDiffer | null = null;
  if (isChildEventType(eventType)) {
    differ = new ChildWindowDiffer(spec, eventType);
  }

  return new Promise<DataSnapshot>((resolve, reject) => {
    let detach: (() => void) | null = null;
    let untrack: (() => void) | null = null;
    let isSettled = false;
    let inSyncAttach = true;
    const isDeleted = (): boolean => target.lifecycle?.isDeleted === true;
    const cleanup = (): void => {
      const fn = detach;
      detach = null;
      if (fn !== null) fn();
      const release = untrack;
      untrack = null;
      if (release !== null) release();
    };
    const runDeferredIfSync = (action: () => void): void => {
      if (inSyncAttach) {
        queueMicrotask(action);
      } else {
        action();
      }
    };
    const failOnce = (err: Error) => {
      if (isSettled) return;
      isSettled = true;
      cleanup();
      runDeferredIfSync(() => {
        if (failureCb !== undefined) {
          try {
            failureCb.call(boundContext, err);
          } catch (secondaryErr) {
            // Preserve the primary read error when a consumer failure callback throws.
            void secondaryErr;
          }
        }
        reject(err);
      });
    };
    const resolveOnce = (snap: DataSnapshot, prevKey: string | null) => {
      if (isSettled || isDeleted()) return;
      isSettled = true;
      cleanup();
      runDeferredIfSync(() => {
        if (isDeleted()) return;
        deliverRemoteCallback(eventType, successCb, boundContext, snap, prevKey);
        resolve(snap);
      });
    };
    const handleWireDelivery = (wire: RemoteWireSnapshot): void => {
      if (isSettled || isDeleted()) return;
      if (isDefaultQuerySpec(spec)) {
        target.onWireSnapshot?.(target.canonical, wire);
      }
      if (differ !== null) {
        const deltas = differ.consume(wire);
        if (deltas.length === 0) return;
        const first = deltas[0];
        if (first === undefined) return;
        const childPath = joinPath([...segs, first.key]);
        const childSnap = buildSandboxSnap(
          target.refAt,
          childPath,
          first.value,
          first.exportValue,
        );
        resolveOnce(childSnap, first.previousChildName);
        return;
      }
      const snap = hydrateRemoteWireSnapshot(target.refAt, target.canonical, wire);
      resolveOnce(snap, null);
    };
    const startSubscribe = (): void => {
      if (isSettled || isDeleted()) {
        isSettled = true;
        cleanup();
        return;
      }
      try {
        let attachedUnsub: () => void;
        if (isInfoPath(target.canonical)) {
          attachedUnsub = subscribeRemoteInfo(target, segs, spec, eventType, handleWireDelivery);
        } else {
          attachedUnsub = subscribeRemoteRtdb(
            target,
            wireQuery,
            eventType,
            (value) => {
              handleWireDelivery(value as RemoteWireSnapshot);
            },
            (err) => {
              failOnce(err);
            },
          );
        }
        if (isSettled || isDeleted()) {
          isSettled = true;
          attachedUnsub();
          cleanup();
        } else {
          detach = attachedUnsub;
        }
      } catch (err) {
        failOnce(err as Error);
      }
    };

    try {
      if (isDeleted()) {
        try {
          target.lifecycle?.assertActive();
        } catch (err) {
          failOnce(err as Error);
          return;
        }
      }
      if (target.lifecycle !== undefined) {
        untrack = target.lifecycle.trackSubscription(() => {
          isSettled = true;
          const fn = detach;
          detach = null;
          if (fn !== null) fn();
        });
      }
      if (!isInfoPath(target.canonical)) {
        const barrier = target.waitConnectionBarrier?.() ?? null;
        if (barrier !== null) {
          void barrier.then(startSubscribe);
          return;
        }
      }
      startSubscribe();
    } finally {
      inSyncAttach = false;
    }
  });
}

export function attachRemoteListener(
  target: RemoteListenTarget,
  spec: QuerySpec,
  eventType: EventType,
  callback: SnapshotCallback,
  cancelCallbackOrContext?: ((error: Error) => unknown) | object | null,
  context?: object | null,
): SnapshotCallback {
  assertValidEventType('on', eventType);
  validateCallbackArg('Query.on', 'callback', callback, false);
  const { failureCb, boundContext } = resolveListenerArgs(
    'Query.on',
    cancelCallbackOrContext,
    context,
  );
  target.lifecycle?.assertActive();
  const normalizedContext = boundContext ?? undefined;
  const segs = pathSegments(target.canonical);
  const wireQuery = toWireQuerySpec(spec);
  let differ: ChildWindowDiffer | null = null;
  if (isChildEventType(eventType)) {
    differ = new ChildWindowDiffer(spec, eventType);
  }

  const entry = target.listeners.register(
    target.canonical,
    spec,
    eventType,
    callback,
    normalizedContext,
  );
  let unsub: (() => void) | undefined;
  let hasDeliveredValue = false;
  let lastDeliveredValue: JsonValue = null;
  entry.detach = () => {
    if (unsub !== undefined) {
      const fn = unsub;
      unsub = undefined;
      fn();
    }
  };

  const handleWireDelivery = (wire: RemoteWireSnapshot): void => {
    if (!entry.active) return;
    if (isDefaultQuerySpec(spec)) {
      target.onWireSnapshot?.(target.canonical, wire);
    }
    if (differ !== null) {
      entry.initialDelivered = true;
      const deltas = differ.consume(wire);
      for (const delta of deltas) {
        if (!entry.active) break;
        const childPath = joinPath([...segs, delta.key]);
        const childSnap = buildSandboxSnap(
          target.refAt,
          childPath,
          delta.value,
          delta.exportValue,
        );
        deliverRemoteCallback(eventType, callback, normalizedContext, childSnap, delta.previousChildName);
      }
      return;
    }
    if (isDefaultQuerySpec(spec)) {
      const wireStored = normalizeNode(wire.value ?? null);
      const wireExport = (wire.exportValue !== undefined ? wire.exportValue : wireStored) as JsonValue;
      const wireComparable: JsonValue = [wire.exists, wireStored, wireExport];
      if (hasDeliveredValue && jsonEqual(lastDeliveredValue, wireComparable)) {
        return;
      }
      hasDeliveredValue = true;
      entry.initialDelivered = true;
      lastDeliveredValue = wireComparable;
    }
    const snap = hydrateRemoteWireSnapshot(target.refAt, target.canonical, wire);
    deliverRemoteCallback('value', callback, normalizedContext, snap, null);
  };

  const canDeliverWarmInitial =
    !isInfoPath(target.canonical)
    && eventType === 'value'
    && isDefaultQuerySpec(spec)
    && (target.waitConnectionBarrier?.() ?? null) === null
    && target.listeners.hasActiveDefaultCoverage(target.canonical, entry);
  if (canDeliverWarmInitial && target.readWarmCachedValue !== undefined) {
    const cached = target.readWarmCachedValue(target.canonical);
    if (cached.found) {
      hasDeliveredValue = true;
      entry.initialDelivered = true;
      lastDeliveredValue = [cached.stored !== null, cached.stored, cached.exported];
      const warmSnap = buildSandboxSnap(
        target.refAt,
        target.canonical,
        cached.stored,
        cached.exported,
      );
      deliverRemoteCallback('value', callback, normalizedContext, warmSnap, null);
    }
  }

  const startSubscribe = (): void => {
    if (!entry.active) return;
    let erroredSynchronously = false;
    let attachedUnsub: () => void;
    if (isInfoPath(target.canonical)) {
      attachedUnsub = subscribeRemoteInfo(target, segs, spec, eventType, handleWireDelivery);
    } else {
      attachedUnsub = subscribeRemoteRtdb(
        target,
        wireQuery,
        eventType,
        (value) => {
          handleWireDelivery(value as RemoteWireSnapshot);
        },
        (err) => {
          erroredSynchronously = true;
          target.onWireError?.(target.canonical);
          target.listeners.detachExact(entry);
          if (failureCb !== undefined) {
            failureCb.call(normalizedContext, err);
          } else {
            console.error(
              `pyric-admin/database: on('${eventType}') subscription failed at ${target.canonical}:`,
              err,
            );
          }
        },
      );
    }
    const shouldRetainUnsub =
      entry.active && !erroredSynchronously && target.lifecycle?.isDeleted !== true;
    if (shouldRetainUnsub) {
      if (target.lifecycle !== undefined) {
        unsub = target.lifecycle.trackSubscription(attachedUnsub);
      } else {
        unsub = attachedUnsub;
      }
    } else {
      entry.active = false;
      target.listeners.detachExact(entry);
      attachedUnsub();
    }
  };

  if (!isInfoPath(target.canonical)) {
    const barrier = target.waitConnectionBarrier?.() ?? null;
    if (barrier !== null) {
      void barrier.then(startSubscribe);
      return callback;
    }
  }
  startSubscribe();
  return callback;
}

export function detachRemoteListener(
  target: RemoteListenTarget,
  spec: QuerySpec,
  eventType?: EventType,
  callback?: SnapshotCallback,
  context?: object | null,
): void {
  if (eventType !== undefined) {
    assertValidEventType('off', eventType);
  }
  validateCallbackArg('Query.off', 'callback', callback, true);
  validateContextArg('Query.off', 'context', context);
  const normalizedCallback = callback ?? undefined;
  target.listeners.detachMatching(
    target.canonical,
    spec,
    eventType,
    normalizedCallback,
    context,
  );
}
