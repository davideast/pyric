/**
 * Pyric Studio cross-service surfaces over the worker port — the unified event
 * stream (`subscribeEvents`/`eventHistory`) and the sandbox snapshot export
 * used by the rules re-run flow.
 */

import type { InboundMessage } from '../protocol.js';
import type { SandboxEvent, SandboxSnapshot } from 'pyric/sandbox';
import { EventHistory, OBSERVATION_HISTORY_LIMITS } from 'pyric/sandbox/internal';
import { DOC_VALUE_ENCODING, rehydrateEncodedDocValue } from 'pyric/firestore/internal/value-codec';
import { closeSubscription, nextId, nextSubId, openEventSubscription, rpc } from './core.js';
import type { ClientDb, ClientPort, Unsubscribe } from './handles.js';
import { pageTabId } from './tab-id.js';
import { profileClientId } from './client-id.js';

/**
 * The event subscription a port opens. It declares the tab's id and the
 * browser profile's client id, as an `appConfig` does: a live page's control
 * connection sends no `appConfig`, and reports its observed calls on this port.
 */
export function eventSubscription(subId: string): Extract<InboundMessage, { t: 'sub'; target: 'events' }> {
  return { t: 'sub', subId, target: 'events', tabId: pageTabId(), clientId: profileClientId() };
}

const RulesPathCtor = (
  rehydrateEncodedDocValue({ __type: 'path', segments: [] }, DOC_VALUE_ENCODING) as {
    constructor: new (segments: string[], bindings?: Record<string, string>) => unknown;
  }
).constructor;

// ════════════════════════════════════════════════════════════════════════
//  EVENT STREAM (Pyric Studio keystone — onEvent/history over the port)
// ════════════════════════════════════════════════════════════════════════
//
// Surfaces the worker sandbox's unified cross-service event stream to the page.
// `subscribeEvents(db, cb)` registers a stream sub: the worker first delivers
// `sandbox.history()` as one batch, then streams each live `SandboxEvent` as a
// single-element batch. `eventHistory(db)` is a one-shot history fetch (a fresh
// short-lived sub) for consumers that want a snapshot without staying live.
//
// These mirror `sandbox.onEvent(cb)` / `sandbox.history()` so a consumer can
// adapt them into the same `{ onEvent, history }`-shaped source the in-process
// sandbox exposes (e.g. Studio's `feedFromSandboxLike`).

/**
 * What one delivered batch is. A history batch is the host's whole retained
 * history, which includes every listener it still holds attached; it replaces
 * whatever the subscriber folded before rather than adding to it.
 */
export interface EventBatch {
  readonly history: boolean;
  /**
   * The id the host stamps on this page's own events (`caller.pageId`), from
   * the host's latest history batch. Absent when the host named none.
   */
  readonly pageId?: string;
}

/** A subscriber's view of the stream: batches of events, each marked. */
export type EventBatchCallback = (events: readonly SandboxEvent[], batch: EventBatch) => void;

interface EventSubscriber {
  callback: EventBatchCallback;
  onError?: (error: Error & { code: string }) => void;
  /** Receives live batches once it has received the history. */
  isPrimed: boolean;
}

/**
 * The one event-stream subscription a port holds on the worker, shared by every
 * local subscriber. The worker replays its whole history to each event
 * subscription it receives, so a port subscribes once. The page keeps a copy
 * of the stream, bounded like the worker's history, and replays it to a
 * subscriber that arrives after the worker's history batch.
 */
class SharedEventStream {
  readonly subId = nextSubId();
  readonly subscribers = new Set<EventSubscriber>();
  private readonly history = new EventHistory(OBSERVATION_HISTORY_LIMITS);
  /** The next batch is the worker's whole history: on the first subscription and after each restore. */
  private isAwaitingHistory = true;
  private hasReceivedHistory = false;
  /** The page id the host's latest history batch named. */
  private pageId: string | undefined;

  constructor(private readonly port: ClientPort) {}

  open(first: EventSubscriber): void {
    this.subscribers.add(first);
    sharedStreams.set(this.port, this);
    const message = eventSubscription(this.subId);
    // A closed port reports to `first` through `fail` and leaves no stream behind.
    openEventSubscription(
      this.port,
      this.subId,
      (events, pageId) => this.receive(events, pageId),
      message,
      (error) => this.fail(error),
      () => { this.isAwaitingHistory = true; },
    );
  }

  join(subscriber: EventSubscriber): void {
    this.subscribers.add(subscriber);
    if (!this.hasReceivedHistory) return;
    // Replay after the caller returns, as the worker's history batch would arrive.
    queueMicrotask(() => {
      if (this.subscribers.has(subscriber)) prime(subscriber, this.history.snapshot(), this.pageId);
    });
  }

  leave(subscriber: EventSubscriber): void {
    const wasMember = this.subscribers.delete(subscriber);
    const isLastSubscriber = wasMember && this.subscribers.size === 0;
    if (!isLastSubscriber) return;
    sharedStreams.delete(this.port);
    closeSubscription(this.port, this.subId);
  }

  private receive(events: readonly SandboxEvent[], pageId: string | undefined): void {
    const isHistory = this.isAwaitingHistory;
    if (isHistory) {
      this.history.clear();
      this.pageId = pageId;
    }
    for (const event of events) this.record(event);
    this.isAwaitingHistory = false;
    const isFirstHistory = isHistory && !this.hasReceivedHistory;
    this.hasReceivedHistory = true;
    for (const subscriber of [...this.subscribers]) {
      const isStillSubscribed = this.subscribers.has(subscriber);
      if (!isStillSubscribed) continue;
      if (isFirstHistory) prime(subscriber, events, this.pageId);
      else if (subscriber.isPrimed) deliver(subscriber, events, isHistory, this.pageId);
    }
  }

  /** Mirror the worker's history: a reset boundary clears it and is not retained. */
  private record(event: SandboxEvent): void {
    const resetsSession = event.kind === 'session_boundary' && event.phase === 'reset';
    if (resetsSession) this.history.clear();
    else this.history.append(event);
  }

  private fail(error: Error & { code: string }): void {
    if (sharedStreams.get(this.port) === this) sharedStreams.delete(this.port);
    const subscribers = [...this.subscribers];
    this.subscribers.clear();
    for (const subscriber of subscribers) {
      try {
        subscriber.onError?.(error);
      } catch (thrown) {
        console.error('pyric: Uncaught Error in event subscriber error handler:', thrown);
      }
    }
  }
}

const sharedStreams = new WeakMap<ClientPort, SharedEventStream>();

/** Deliver to one subscriber; a throwing consumer does not stop the others. */
function deliver(subscriber: EventSubscriber, events: readonly SandboxEvent[], history: boolean, pageId: string | undefined): void {
  try {
    subscriber.callback(events, pageId === undefined ? { history } : { history, pageId });
  } catch (error) {
    console.error('pyric: Uncaught Error in event subscriber:', error);
  }
}

/** A subscriber's first delivery is the history; live batches follow it. */
function prime(subscriber: EventSubscriber, history: readonly SandboxEvent[], pageId: string | undefined): void {
  subscriber.isPrimed = true;
  deliver(subscriber, history, true, pageId);
}

/**
 * Subscribe to the worker sandbox's unified event stream. The callback fires
 * with each delivered BATCH of events: the FIRST call carries the history
 * (possibly empty), each later call carries one live event. After the host
 * restores the subscription (a reconnect or a replacement host), the next batch
 * is its whole history again, marked `{ history: true }`. Every subscriber on
 * a port shares one subscription on the worker; a subscriber that joins after
 * the worker's history batch receives the page's copy of it, bounded like the
 * worker's history. Returns an unsubscribe; the worker subscription closes when
 * the port's last subscriber leaves.
 *
 * This is the live counterpart to `sandbox.onEvent` + an initial `history()`
 * fold, collapsed into one subscription so a late subscriber never misses the
 * backlog.
 */
export function subscribeEvents(
  db: ClientDb,
  callback: EventBatchCallback,
  onError?: (error: Error & { code: string }) => void,
): Unsubscribe {
  const port = db.port;
  const subscriber: EventSubscriber = { callback, onError, isPrimed: false };
  const existing = sharedStreams.get(port);
  if (existing) existing.join(subscriber);
  else new SharedEventStream(port).open(subscriber);
  return () => {
    sharedStreams.get(port)?.leave(subscriber);
  };
}

/**
 * Fetch the worker sandbox's event history as a one-shot snapshot. Resolves
 * with the first batch a new subscriber receives, then unsubscribes, so it
 * holds no subscription of its own. When the port already has a live stream,
 * the history comes from the page's copy of it, bounded like the worker's.
 */
export function eventHistory(db: ClientDb): Promise<readonly SandboxEvent[]> {
  return new Promise((resolve, reject) => {
    const unsub = subscribeEvents(db, (events) => {
      // The first delivery is the history snapshot; resolve + unsubscribe.
      unsub();
      resolve(events);
    }, reject);
  });
}

function isScalarWireMarker(obj: Record<string, unknown>): boolean {
  if (obj.__type__ === '__vector__' && Array.isArray(obj.value)) return true;
  if (typeof obj.__type === 'string') {
    return (
      obj.__type === 'timestamp' ||
      obj.__type === 'bytes' ||
      obj.__type === 'latlng' ||
      obj.__type === 'duration' ||
      obj.__type === 'reference'
    );
  }
  if (typeof obj.type === 'string') {
    return (
      obj.type === 'firestore/timestamp/1.0' ||
      obj.type === 'firestore/bytes/1.0' ||
      obj.type === 'firestore/geoPoint/1.0' ||
      obj.type === 'firestore/vectorValue/1.0'
    );
  }
  return false;
}

function decodeSnapshotValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(decodeSnapshotValue);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;

  const obj = value as Record<string, unknown>;
  if (obj.type === 'pyric/map/1.0') {
    const fields = obj.fields;
    if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
      throw new TypeError('Invalid encoded map fields.');
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields as Record<string, unknown>)) {
      out[k] = decodeSnapshotValue(v);
    }
    return out;
  }

  if (obj.__type === 'number') {
    if (obj.value === 'NaN') return Number.NaN;
    if (obj.value === 'Infinity') return Infinity;
    if (obj.value === '-Infinity') return -Infinity;
    if (obj.value === '-0') return -0;
  }

  if (obj.__type === 'path' && Array.isArray(obj.segments)) {
    const rawBindings = obj.bindings;
    const bindings = rawBindings !== null && typeof rawBindings === 'object' && !Array.isArray(rawBindings)
      ? (rawBindings as Record<string, string>)
      : undefined;
    return new RulesPathCtor(obj.segments as string[], bindings);
  }

  if (isScalarWireMarker(obj)) {
    return rehydrateEncodedDocValue(obj, DOC_VALUE_ENCODING);
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = decodeSnapshotValue(v);
  }
  return out;
}

export interface WorkerRtdbInstancesMeta {
  defaultInstance?: string;
  projectId?: string;
  named: string[];
}

export interface WorkerSandboxSnapshot extends SandboxSnapshot {
  firestoreDeclared?: string[];
  firestoreDatabases?: Record<string, Record<string, Record<string, unknown>>>;
  firestoreDatabaseRules?: Record<string, string>;
  firestoreLocked?: string[];
  rtdbInstances?: WorkerRtdbInstancesMeta;
}

/**
 * Export the current sandbox snapshot (Pyric Studio rules re-run). Studio forks
 * it locally to test a denied op against edited rules or re-issue it as the
 * attempting user, on a throwaway branch (no live mutation).
 */
export async function getSnapshot(db: ClientDb): Promise<WorkerSandboxSnapshot> {
  const raw = (await rpc(db.port, { t: 'op', id: nextId(), method: 'getSnapshot' })) as WorkerSandboxSnapshot;
  const firestore: Record<string, Record<string, unknown>> = {};
  for (const [docPath, docData] of Object.entries(raw.firestore ?? {})) {
    firestore[docPath] = decodeSnapshotValue(docData) as Record<string, unknown>;
  }
  const out: WorkerSandboxSnapshot = { firestore, services: raw.services };
  if (raw.firestoreRules !== undefined) out.firestoreRules = raw.firestoreRules;
  if (raw.firestoreWrappers !== undefined) out.firestoreWrappers = raw.firestoreWrappers;
  if (raw.firestoreUnescapedMaps !== undefined) out.firestoreUnescapedMaps = raw.firestoreUnescapedMaps;
  if (Array.isArray(raw.firestoreDeclared) && raw.firestoreDeclared.length > 0) {
    out.firestoreDeclared = [...raw.firestoreDeclared];
  }
  if (raw.firestoreDatabases !== undefined) {
    const decodedDbs: Record<string, Record<string, Record<string, unknown>>> = {};
    for (const [dbId, docs] of Object.entries(raw.firestoreDatabases)) {
      const decodedDocs: Record<string, Record<string, unknown>> = {};
      for (const [docPath, docData] of Object.entries(docs ?? {})) {
        decodedDocs[docPath] = decodeSnapshotValue(docData) as Record<string, unknown>;
      }
      decodedDbs[dbId] = decodedDocs;
    }
    out.firestoreDatabases = decodedDbs;
  }
  if (raw.firestoreDatabaseRules !== undefined) {
    out.firestoreDatabaseRules = { ...raw.firestoreDatabaseRules };
  }
  if (Array.isArray(raw.firestoreLocked) && raw.firestoreLocked.length > 0) {
    out.firestoreLocked = [...raw.firestoreLocked];
  }
  if (raw.rtdbInstances !== undefined && raw.rtdbInstances !== null && typeof raw.rtdbInstances === 'object') {
    const named = Array.isArray(raw.rtdbInstances.named)
      ? raw.rtdbInstances.named.filter((name): name is string => typeof name === 'string' && name.length > 0)
      : [];
    const defaultInstance =
      typeof raw.rtdbInstances.defaultInstance === 'string' && raw.rtdbInstances.defaultInstance.length > 0
        ? raw.rtdbInstances.defaultInstance
        : undefined;
    const projectId =
      typeof raw.rtdbInstances.projectId === 'string' && raw.rtdbInstances.projectId.length > 0
        ? raw.rtdbInstances.projectId
        : undefined;
    if (defaultInstance !== undefined || named.length > 0) {
      out.rtdbInstances = {
        ...(defaultInstance !== undefined ? { defaultInstance } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
        named,
      };
    }
  }
  return out;
}

/**
 * Sandbox-owned full reset (issue #359): `sandbox.resetAll()` on the worker.
 * Clears the Firestore env, the signed-in session, and EVERY registered
 * persistable service — auth users, the RTDB tree, storage objects. Resolves
 * once the worker acks (all services finished clearing). This is the served
 * counterpart of calling `sandbox.resetAll()` on an in-process sandbox.
 */
export async function resetAll(db: ClientDb): Promise<{ errors: string[] }> {
  const reply = await rpc(db.port, { t: 'op', id: nextId(), method: 'resetAll' });
  return (reply ?? { errors: [] }) as { errors: string[] };
}
