import type { SdkActivityHandle } from '../sandbox/internal/sdk-activity.js';
import type { ListenerRegistry, ListenerRegistration } from './listener-registry.js';
import { jsonValuesEqual, type JsonValue } from './sandbox/data-tree.js';
import { runWithExceptionGuard } from './sandbox/exception-guard.js';
import { targetOf } from './routing.js';
import { isDefaultQuerySpec, queryIdentifier } from './query-shape.js';
import {
  evaluateQueryRead,
  executeQuery,
  indexedOrderValueChanged,
  loadsAllData,
  type QueryRow,
  type QuerySpec,
} from './internal/query-projection.js';
import type { DataSnapshot, DatabaseReference, Query, Unsubscribe } from './types.js';
import { child } from './references.js';
import { buildSandboxQuerySnap, buildSandboxSnapFromRaw } from './snapshots.js';

export type ChildEvent = 'child_added' | 'child_changed' | 'child_removed' | 'child_moved';

/** The client-served value at a `/.info` path for a connection state. */
function infoMetadataValue(path: string, connected: boolean): JsonValue {
  const segments = path.split('/').filter((segment) => segment.length > 0).slice(1);
  let value: JsonValue = { connected, serverTimeOffset: 0 };
  for (const segment of segments) {
    if (
      value !== null
      && typeof value === 'object'
      && !Array.isArray(value)
      && Object.hasOwn(value, segment)
    ) {
      value = value[segment] ?? null;
    } else {
      return null;
    }
  }
  return value;
}

/**
 * Observe any `/.info` path for `onValue`, applying query constraints before
 * synthesizing the snapshot and suppressing duplicate deliveries when
 * connection state changes do not alter the observed value.
 */
export function observeConnectionMetadata(
  listenerRegistry: ListenerRegistry,
  query: Query,
  callback: (snapshot: DataSnapshot) => void,
  registryCallback: (snapshot: DataSnapshot) => void,
  activity: SdkActivityHandle,
): Unsubscribe {
  const reference = query.ref;
  const target = targetOf(reference);
  const scope = queryIdentifier(query._spec);
  const hasConstraints = !isDefaultQuerySpec(query._spec);
  let stopped = false;
  let stopObserving: Unsubscribe = () => {};
  let release: Unsubscribe | undefined;
  let delivered = false;
  let previousSelection: JsonValue | undefined;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    stopObserving();
    release?.();
    listenerRegistry.removeExact(target, reference._path, 'value', registryCallback, registration, scope);
    activity.close();
  };
  const registration: ListenerRegistration = { unsubscribe: stop };
  listenerRegistry.add(target, reference._path, 'value', registryCallback, registration, scope);
  const hasAppLifetime = target.kind === 'sandbox-live';
  if (hasAppLifetime) release = target.own?.(stop);
  stopObserving = target.connection.observeConnection((connected) => {
    if (stopped) return;
    const value = infoMetadataValue(reference._path, connected);
    let snapshot: DataSnapshot;
    if (hasConstraints) {
      const { val, rows } = evaluateQueryRead(value, query._spec);
      const selection: JsonValue = rows.length > 0 ? (rows as unknown as JsonValue) : val;
      if (delivered && jsonValuesEqual(previousSelection!, selection)) return;
      delivered = true;
      previousSelection = selection;
      snapshot = buildSandboxQuerySnap(target, reference, rows, loadsAllData(query._spec), val);
    } else {
      if (delivered && jsonValuesEqual(previousSelection!, value)) return;
      delivered = true;
      previousSelection = value;
      snapshot = buildSandboxSnapFromRaw(target, reference, value);
    }
    runWithExceptionGuard(() => callback(snapshot));
  });
  if (stopped) stopObserving();
  return stop;
}

/**
 * Observe `/.info/*` for the four `onChild*` listener variants, diffing the
 * projected child window across connection transitions.
 */
export function observeConnectionChildMetadata(
  listenerRegistry: ListenerRegistry,
  baseRef: DatabaseReference,
  spec: QuerySpec | undefined,
  event: ChildEvent,
  cb: (snap: DataSnapshot, previousChildName: string | null) => void,
  registryCallback: typeof cb,
  activity: SdkActivityHandle,
  scope: string | undefined,
): Unsubscribe {
  const target = targetOf(baseRef as unknown as object);
  const isMetadataRoot = baseRef._path === '/.info';
  let stopped = false;
  let stopObserving: Unsubscribe = () => {};
  let release: Unsubscribe | undefined;
  let initialized = false;
  let previous: QueryRow[] = [];
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    stopObserving();
    release?.();
    listenerRegistry.removeExact(target, baseRef._path, event, registryCallback, registration, scope);
    activity.close();
  };
  const registration: ListenerRegistration = { unsubscribe: stop };
  listenerRegistry.add(target, baseRef._path, event, registryCallback, registration, scope);
  if (target.kind === 'sandbox-live') release = target.own?.(stop);
  const activeSpec: QuerySpec = spec ?? { orderBy: null, bounds: [], limit: null };
  const emit = (row: QueryRow, previousChildName: string | null): void => {
    const childRef = child(baseRef, row.key);
    const snap = buildSandboxSnapFromRaw(target, childRef, row.value);
    runWithExceptionGuard(() => {
      cb(snap, event === 'child_removed' ? null : previousChildName);
    });
  };
  stopObserving = target.connection.observeConnection((connected) => {
    if (stopped) return;
    const rawValue: JsonValue = isMetadataRoot ? { connected, serverTimeOffset: 0 } : null;
    const current = rawValue !== null ? executeQuery(rawValue, activeSpec) : [];
    if (!initialized) {
      initialized = true;
      if (event === 'child_added') {
        for (let i = 0; i < current.length; i++) {
          emit(current[i]!, current[i - 1]?.key ?? null);
        }
      }
      previous = current;
      return;
    }
    const previousByKey = new Map(previous.map((row) => [row.key, row]));
    const currentByKey = new Map(current.map((row) => [row.key, row]));
    if (event === 'child_removed') {
      for (const prior of previous) {
        if (!currentByKey.has(prior.key)) emit(prior, null);
      }
    } else {
      for (let i = 0; i < current.length; i++) {
        const row = current[i]!;
        const prior = previousByKey.get(row.key);
        const previousChildName = current[i - 1]?.key ?? null;
        if (event === 'child_added' && !prior) emit(row, previousChildName);
        if (event === 'child_changed' && prior && !jsonValuesEqual(prior.value, row.value)) {
          emit(row, previousChildName);
        }
        if (
          event === 'child_moved' &&
          prior &&
          indexedOrderValueChanged(activeSpec.orderBy, row.key, prior.value, prior.priority, row.value, row.priority)
        ) {
          emit(row, previousChildName);
        }
      }
    }
    previous = current;
  });
  if (stopped) stopObserving();
  return stop;
}
