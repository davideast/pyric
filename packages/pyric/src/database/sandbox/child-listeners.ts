import type { AuthState } from 'pyric/sandbox';
import { jsonValuesEqual, joinPath, pathSegments, type JsonValue } from './data-tree.js';
import { scheduleCallbackErrorRethrow } from './exception-guard.js';
import type { BackendState } from './backend-state.js';
import type {
  ChildEventSnapshot,
  ChildListener,
  ChildParentSnapshot,
  PlainChildStates,
} from './listener-types.js';
import type { PriorityRecord } from './priority-state.js';
import { denyResultFor, rtdbDenialContext, rtdbRulesDetail } from './operation-events.js';
import {
  executeQuery, indexedOrderValueChanged,
  type Priority, type QueryRow, type QuerySpec,
} from './query.js';
import { permissionDenied } from './rules-eval.js';
import { listenerPermissionDenied, ownersFor } from './value-listeners.js';
import { listenerAttachOwners } from '../../sandbox/attribution/listener-owners.js';
import { recordEffectRegions } from '../../sandbox/attribution/effect-regions.js';

type ChildEvent = ChildListener['event'];
type ChildSnapshot = ChildEventSnapshot;
const CANONICAL_CHILD_EVENT_ORDER: readonly ChildEvent[] = [
  'child_removed',
  'child_added',
  'child_moved',
  'child_changed',
];

/** The priorities of the subtree at `path`, from a record taken before a write. */
function prioritiesAt(record: PriorityRecord, path: string): PriorityRecord {
  const canonical = joinPath(pathSegments(path));
  const prefix = canonical === '/' ? '/' : `${canonical}/`;
  const out: PriorityRecord = {};
  for (const [key, priority] of Object.entries(record)) {
    if (key === canonical || key.startsWith(prefix)) out[key] = priority;
  }
  return out;
}

function previousName(rows: QueryRow[], key: string): string | null {
  const index = rows.findIndex((row) => row.key === key);
  return index > 0 ? rows[index - 1]!.key : null;
}

function previousValueName(rows: Array<{ key: string; val: JsonValue }>, key: string): string | null {
  const index = rows.findIndex((row) => row.key === key);
  return index > 0 ? rows[index - 1]!.key : null;
}

export class ChildListeners {
  constructor(private readonly state: BackendState) {}

  onChild(
    auth: AuthState,
    event: ChildEvent,
    path: string,
    cb: ChildListener['cb'],
    spec?: QuerySpec,
    cancelCallback?: (error: Error) => void,
    onCanceled?: () => void,
    client?: object,
    withInitialView?: (run: () => void) => void,
  ): () => void {
    const at = this.state.clock.now();
    const id = this.state.events.nextListenerId();
    const evaluation = this.state.rules.evaluate('read', path === '/' ? '/' : path, {
      auth,
      mockData: this.state.rulesSnapshot(),
      querySpec: spec,
    });
    if (evaluation.check !== 'allow') {
      this.state.events.operation(auth, 'listen', path, denyResultFor(evaluation.check), evaluation, {
        at, durationMs: this.state.clock.now() - at, origin: 'listener', detail: { event },
        request: spec ? { query: spec } : undefined,
      });
      const rulesObj = rtdbRulesDetail(evaluation);
      const denial = rtdbDenialContext(evaluation, auth, 'listen', path);
      this.state.events.listener('errored', { id, path }, auth, {
        event, result: 'deny',
        error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED: Permission denied', reasons: evaluation.reasons },
        reasons: evaluation.reasons,
        rules: rulesObj,
      });
      if (cancelCallback) {
        if (onCanceled) {
          onCanceled();
        }
        queueMicrotask(() => {
          cancelCallback(listenerPermissionDenied(path, denial));
        });
        return () => {};
      }
      throw permissionDenied(denial);
    }
    this.state.warnOnUnspecifiedIndex(path, spec);
    return this.attach(
      id,
      auth,
      event,
      path,
      cb,
      spec,
      { origin: 'listener', result: 'allow', evaluation, at },
      cancelCallback,
      onCanceled,
      client,
      withInitialView,
    );
  }

  adminOnChild(
    event: ChildEvent,
    path: string,
    cb: ChildListener['cb'],
    spec?: QuerySpec,
  ): () => void {
    this.state.warnOnUnspecifiedIndex(path, spec);
    return this.attach(
      this.state.events.nextListenerId(),
      null,
      event,
      path,
      cb,
      spec,
      { origin: 'admin', result: 'not-applicable', evaluation: undefined, at: this.state.clock.now() },
    );
  }

  private attach(
    id: string,
    auth: AuthState,
    event: ChildEvent,
    path: string,
    cb: ChildListener['cb'],
    spec: QuerySpec | undefined,
    provenance: {
      origin: 'listener' | 'admin';
      result: 'allow' | 'not-applicable';
      evaluation: ReturnType<BackendState['rules']['evaluate']> | undefined;
      at: number;
    },
    cancelCallback?: (error: Error) => void,
    onCanceled?: () => void,
    client?: object,
    withInitialView?: (run: () => void) => void,
  ): () => void {
    const attachOwners = listenerAttachOwners();
    this.state.events.operation(auth, 'listen', path, provenance.result, provenance.evaluation, {
      at: provenance.at,
      durationMs: this.state.clock.now() - provenance.at,
      request: spec ? { query: spec } : undefined,
      origin: provenance.origin,
      detail: { event },
    });
    const listener: ChildListener = {
      id,
      auth,
      event,
      path,
      cb,
      spec,
      cancelCallback,
      onCanceled,
      admin: provenance.origin === 'admin',
      client,
    };
    this.state.childListeners.add(listener);
    this.state.events.listener('attach', listener, auth, {
      event, result: 'allow', detail: spec ? { query: spec } : undefined,
      ...(spec ? { query: spec } : {}),
      owners: attachOwners,
    });
    const deliverInitialSnapshot = (): void => {
      if (spec) {
        const rows = executeQuery(this.state.tree.read(path), spec, this.state.priorities.forChild(path));
        listener.lastWindow = rows;
        listener.lastPriorities = this.state.priorities.atOrBelow(path);
        if (event === 'child_added') {
          for (const { key, value } of rows) {
            this.deliver(listener, {
              key, val: value, previousChildName: previousName(rows, key),
            }, { initial: true, query: true });
          }
        }
      } else {
        listener.lastChildren = this.childStates(path);
        listener.lastPriorities = this.state.priorities.atOrBelow(path);
        if (event === 'child_added') {
          for (const { key, val } of this.directChildren(path)) {
            const children = this.directChildren(path);
            this.deliver(listener, {
              key, val, previousChildName: previousValueName(children, key),
            }, { initial: true });
          }
        }
      }
    };
    if (withInitialView !== undefined) {
      withInitialView(deliverInitialSnapshot);
    } else {
      deliverInitialSnapshot();
    }
    return () => {
      this.state.childListeners.delete(listener);
      this.state.events.listener('detach', listener, auth, { event });
    };
  }

  off(path: string, event?: ChildEvent, callback?: unknown): void {
    const canonical = joinPath(pathSegments(path));
    for (const listener of [...this.state.childListeners]) {
      if (event !== undefined && listener.event !== event) continue;
      if (joinPath(pathSegments(listener.path)) !== canonical) continue;
      if (callback !== undefined && listener.cb !== callback) continue;
      this.state.childListeners.delete(listener);
      this.state.events.listener('detach', listener, listener.auth, { event: listener.event });
    }
  }

  snapshotParents(): ChildParentSnapshot {
    const result: ChildParentSnapshot = new Map();
    for (const listener of this.state.childListeners) {
      const path = joinPath(pathSegments(listener.path));
      if (result.has(path)) continue;
      result.set(path, { children: this.childStates(path), priorities: this.state.priorities.atOrBelow(path) });
    }
    return result;
  }

  fanOut(priorByParent: ChildParentSnapshot): void {
    if (this.state.childListeners.size === 0) return;
    const byParent = new Map<string, ChildListener[]>();
    const queryListeners: ChildListener[] = [];
    for (const listener of this.state.childListeners) {
      if (listener.spec) {
        queryListeners.push(listener);
        continue;
      }
      const path = joinPath(pathSegments(listener.path));
      const listeners = byParent.get(path) ?? [];
      listeners.push(listener);
      byParent.set(path, listeners);
    }
    for (const [parentPath, listeners] of byParent) {
      this.fanOutPlainPath(parentPath, listeners, priorByParent);
    }
    for (const eventKind of CANONICAL_CHILD_EVENT_ORDER) {
      for (const listener of queryListeners) {
        if (listener.event === eventKind) this.fanOutQuery(listener);
      }
    }
  }

  private diffPlainChildren(
    parentPath: string,
    prior: PlainChildStates,
    priorPriorities: PriorityRecord,
    next: PlainChildStates,
    eventKind: ChildEvent,
  ): ChildSnapshot[] {
    const out: ChildSnapshot[] = [];
    if (eventKind === 'child_removed') {
      const priorRows = [...prior].map(([key, { val }]) => ({ key, val }));
      for (const [key, { val }] of prior) {
        if (next.has(key)) continue;
        const removedPriorities = prioritiesAt(priorPriorities, joinPath([...pathSegments(parentPath), key]));
        out.push({
          key, val, previousChildName: previousValueName(priorRows, key),
          priorities: removedPriorities,
        });
      }
      return out;
    }
    const nextRows = [...next].map(([key, { val }]) => ({ key, val }));
    if (eventKind === 'child_added') {
      for (const [key, { val }] of next) {
        if (!prior.has(key)) {
          out.push({ key, val, previousChildName: previousValueName(nextRows, key) });
        }
      }
      return out;
    }
    for (const [key, { val, priority }] of next) {
      const before = prior.get(key);
      if (before === undefined) continue;
      if (eventKind === 'child_moved') {
        // A plain reference orders by priority: a child moves when its own
        // priority changes, whatever happens to its neighbors or descendants.
        if (before.priority !== priority) {
          out.push({ key, val, previousChildName: previousValueName(nextRows, key) });
        }
      } else if (!jsonValuesEqual(before.val, val) || before.priority !== priority) {
        out.push({ key, val, previousChildName: previousValueName(nextRows, key) });
      }
    }
    return out;
  }

  fanOutPlainEventKind(
    parentPath: string,
    listeners: readonly ChildListener[],
    eventKind: ChildEvent,
    priorByParent: ChildParentSnapshot,
  ): void {
    const fallbackPrior = priorByParent.get(parentPath);
    for (const listener of listeners) {
      if (!this.state.childListeners.has(listener) || listener.event !== eventKind) continue;
      const prior = listener.lastChildren ?? fallbackPrior?.children ?? new Map();
      const priorPriorities = listener.lastPriorities ?? fallbackPrior?.priorities ?? {};
      const next = this.childStates(parentPath);
      const nextPriorities = this.state.priorities.atOrBelow(parentPath);
      listener.lastChildren = next;
      listener.lastPriorities = nextPriorities;
      const snapshots = this.diffPlainChildren(parentPath, prior, priorPriorities, next, eventKind);
      for (const snapshot of snapshots) {
        this.deliver(listener, snapshot, {});
      }
    }
  }

  fanOutPlainPath(
    parentPath: string,
    listeners: readonly ChildListener[],
    priorByParent: ChildParentSnapshot,
  ): void {
    for (const eventKind of CANONICAL_CHILD_EVENT_ORDER) {
      this.fanOutPlainEventKind(parentPath, listeners, eventKind, priorByParent);
    }
  }

  fanOutQueryListener(listener: ChildListener, targetWindow?: QueryRow[]): void {
    if (!this.state.childListeners.has(listener)) return;
    this.fanOutQuery(listener, targetWindow);
  }

  count(): number {
    return this.state.childListeners.size;
  }

  private directChildren(path: string): Array<{ key: string; val: JsonValue }> {
    const value = this.state.tree.read(path);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
    return executeQuery(
      value, { orderBy: { kind: 'priority' }, bounds: [], limit: null },
      this.state.priorities.forChild(path),
    ).map(({ key, value: val }) => ({ key, val }));
  }

  /** A parent's children in priority order, each with its value and own priority. */
  private childStates(path: string): Map<string, { val: JsonValue; priority: Priority }> {
    const priorityOf = this.state.priorities.forChild(path);
    return new Map(this.directChildren(path).map(({ key, val }) => [key, { val, priority: priorityOf(key) }]));
  }

  private fanOutQuery(listener: ChildListener, targetWindow?: QueryRow[]): void {
    const prior = listener.lastWindow ?? [];
    let next: QueryRow[];
    if (targetWindow !== undefined) {
      next = targetWindow;
    } else if (listener.spec !== undefined) {
      next = executeQuery(
        this.state.tree.read(listener.path),
        listener.spec,
        this.state.priorities.forChild(listener.path),
      );
    } else {
      next = [];
    }
    listener.lastWindow = next;
    const priorPriorities = listener.lastPriorities ?? {};
    listener.lastPriorities = this.state.priorities.atOrBelow(listener.path);
    const priorRows = new Map(prior.map((row) => [row.key, row]));
    const nextByKey = new Map(next.map((row) => [row.key, row.value]));
    const events: ChildSnapshot[] = [];
    if (listener.event === 'child_added') {
      for (const row of next) if (!priorRows.has(row.key)) {
        events.push({ key: row.key, val: row.value, previousChildName: previousName(next, row.key) });
      }
    } else if (listener.event === 'child_changed') {
      for (const row of next) {
        const beforeRow = priorRows.get(row.key);
        if (beforeRow && (!jsonValuesEqual(beforeRow.value, row.value) || beforeRow.priority !== row.priority)) {
          events.push({ key: row.key, val: row.value, previousChildName: previousName(next, row.key) });
        }
      }
    } else if (listener.event === 'child_removed') {
      for (const row of prior) if (!nextByKey.has(row.key)) {
        const removedPriorities = prioritiesAt(priorPriorities, joinPath([...pathSegments(listener.path), row.key]));
        events.push({
          key: row.key, val: row.value, previousChildName: previousName(prior, row.key),
          priorities: removedPriorities,
        });
      }
    } else {
      const orderBy = listener.spec?.orderBy ?? null;
      for (const row of next) {
        const beforeRow = priorRows.get(row.key);
        if (!beforeRow) continue;
        const hasMoved = indexedOrderValueChanged(
          orderBy,
          row.key,
          beforeRow.value,
          beforeRow.priority,
          row.value,
          row.priority,
        );
        if (hasMoved) {
          events.push({ key: row.key, val: row.value, previousChildName: previousName(next, row.key) });
        }
      }
    }
    for (const snapshot of events) this.deliver(listener, snapshot, { query: true });
  }

  /**
   * Deliver one child event. The callback runs before the delivery event is
   * emitted so the event can carry the regions the callback touched; what the
   * callback receives, and when, is unchanged.
   */
  private deliver(listener: ChildListener, snapshot: ChildSnapshot, detail: Record<string, unknown>): void {
    let thrown: unknown;
    let caught = false;
    const regions = recordEffectRegions(() => {
      try {
        listener.cb(snapshot);
      } catch (error) {
        thrown = error;
        caught = true;
      }
    });
    this.state.events.listener('delivery', listener, listener.auth, {
      event: listener.event, size: 1,
      sample: detail.query
        ? { key: snapshot.key, val: snapshot.val }
        : { key: snapshot.key, val: snapshot.val, previousChildName: snapshot.previousChildName },
      detail, owners: ownersFor(regions),
    });
    if (!caught) return;
    this.state.events.listener('errored', listener, listener.auth, {
      event: listener.event, result: 'error',
      error: { message: thrown instanceof Error ? thrown.message : String(thrown) }, detail,
    });
    scheduleCallbackErrorRethrow(thrown);
  }
}
