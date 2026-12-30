import type { AuthState, RtdbDenialContext } from 'pyric/sandbox';
import type { ListenerOwner } from '../../sandbox/types/events.js';
import { recordEffectRegions } from '../../sandbox/attribution/effect-regions.js';
import {
  listenerAttachOwners,
  type ListenerAttribution,
} from '../../sandbox/attribution/listener-owners.js';
import { jsonValuesEqual, joinPath, pathSegments, type JsonValue } from './data-tree.js';
import { scheduleCallbackErrorRethrow } from './exception-guard.js';
import type { BackendState } from './backend-state.js';
import type { ValueListener, ValueListenerSnapshot } from './listener-types.js';
import { denyResultFor, rtdbDenialContext, rtdbRulesDetail } from './operation-events.js';
import {
  evaluateQueryRead,
  loadsAllData,
  type Priority,
  type QueryReadResult,
  type QueryRow,
  type QuerySpec,
} from '../internal/query-projection.js';
import { permissionDenied, withDenialContext, type RuleEvaluationDetails } from './rules-eval.js';

function windowsEqual(left: QueryRow[], right: QueryRow[]): boolean {
  return left.length === right.length && left.every((row, index) => {
    const other = right[index]!;
    return row.key === other.key
      && row.priority === other.priority
      && jsonValuesEqual(row.value, other.value);
  });
}

export function listenerPermissionDenied(path: string, context: RtdbDenialContext): Error {
  const error = new Error(
    `permission_denied at ${joinPath(pathSegments(path))}: Client doesn't have permission to access the desired data.`,
  ) as Error & { code: string };
  error.code = 'PERMISSION_DENIED';
  return withDenialContext(error, context);
}

export class ValueListeners {
  constructor(private readonly state: BackendState) {}

  onValue(
    auth: AuthState,
    path: string,
    cb: (snap: ValueListenerSnapshot) => void,
    query?: QuerySpec,
    cancelCallback?: (error: Error) => void,
    onCanceled?: () => void,
    attribution?: ListenerAttribution,
    event?: ValueListener['event'],
    client?: object,
    withInitialView?: (run: () => void) => void,
  ): () => void {
    const at = this.state.clock.now();
    const evaluation = this.state.rules.evaluate('read', path === '/' ? '/' : path, {
      auth,
      mockData: this.state.rulesSnapshot(),
      querySpec: query,
    });
    if (evaluation.check !== 'allow') {
      let requestVal: { query: unknown } | undefined = undefined;
      if (query) {
        requestVal = { query };
      }
      this.state.events.operation(auth, 'listen', path, denyResultFor(evaluation.check), evaluation, {
        at, durationMs: this.state.clock.now() - at, request: requestVal, origin: 'listener',
      });
      const rulesObj = rtdbRulesDetail(evaluation);
      const denial = rtdbDenialContext(evaluation, auth, 'listen', path, requestVal);
      this.state.events.listener('errored', { id: this.state.events.nextListenerId(), path }, auth, {
        event: 'value', result: 'deny',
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
    this.state.warnOnUnspecifiedIndex(path, query);
    return this.attach(auth, path, cb, query, {
      origin: 'listener', result: 'allow', evaluation, at,
    }, cancelCallback, onCanceled, attribution, event, client, withInitialView);
  }

  adminOnValue(
    path: string,
    cb: (snap: ValueListenerSnapshot) => void,
    query?: QuerySpec,
    event?: ValueListener['event'],
  ): () => void {
    this.state.warnOnUnspecifiedIndex(path, query);
    return this.attach(null, path, cb, query, {
      origin: 'admin', result: 'not-applicable', evaluation: undefined, at: this.state.clock.now(),
    }, undefined, undefined, undefined, event);
  }

  private attach(
    auth: AuthState,
    path: string,
    cb: (snap: ValueListenerSnapshot) => void,
    query: QuerySpec | undefined,
    provenance: {
      origin: 'listener' | 'admin';
      result: 'allow' | 'not-applicable';
      evaluation: RuleEvaluationDetails | undefined;
      at: number;
    },
    cancelCallback?: (error: Error) => void,
    onCanceled?: () => void,
    attribution?: ListenerAttribution,
    event?: ValueListener['event'],
    client?: object,
    withInitialView?: (run: () => void) => void,
  ): () => void {
    const id = this.state.events.nextListenerId();
    const attachOwners = listenerAttachOwners(attribution?.owner, attribution?.owners);
    this.state.events.operation(auth, 'listen', path, provenance.result, provenance.evaluation, {
      at: provenance.at, durationMs: this.state.clock.now() - provenance.at,
      request: query ? { query } : undefined, origin: provenance.origin,
    });
    const listener: ValueListener = {
      id,
      auth,
      cb,
      path,
      query,
      cancelCallback,
      onCanceled,
      admin: provenance.origin === 'admin',
      owners: attachOwners,
      event,
      client,
    };
    this.state.valueListeners.add(listener);
    this.state.events.listener('attach', listener, auth, {
      event: 'value', result: 'allow', detail: query ? { query } : undefined,
      ...(query ? { query } : {}),
      owners: attachOwners,
    });
    const deliverInitialSnapshot = (): void => {
      if (query) {
        const { val, rows } = evaluateQueryRead(this.state.tree.read(path), query, this.state.priorities.forChild(path));
        listener.lastWindow = rows;
        listener.lastValue = val;
        listener.lastPriorityState = this.queryPriorityState(path, rows, val, query);
        this.deliverInitial(listener, { val, exists: val !== null, key: this.key(path), rows }, {
          initial: true, query: true,
        });
      } else {
        const snap = this.snapshot(path);
        listener.lastValue = snap.val;
        listener.lastPriorityState = this.state.priorities.stateAtOrBelow(path);
        this.deliverInitial(listener, snap, { initial: true });
      }
    };
    if (withInitialView !== undefined) {
      withInitialView(deliverInitialSnapshot);
    } else {
      deliverInitialSnapshot();
    }
    return () => {
      this.state.valueListeners.delete(listener);
      this.state.events.listener('detach', listener, auth, { event: 'value' });
    };
  }

  fanOut(touched: string[]): void {
    if (this.state.valueListeners.size === 0) return;
    this.fanOutListeners([...this.state.valueListeners], touched);
  }

  fanOutListeners(
    listeners: readonly ValueListener[],
    touched: string[],
    queryOverride?: QueryReadResult,
  ): void {
    if (listeners.length === 0) return;
    const touchedSet = touched.map((path) => joinPath(pathSegments(path)));
    for (const listener of listeners) {
      if (!this.state.valueListeners.has(listener)) continue;
      const listenerPath = joinPath(pathSegments(listener.path));
      if (!touchedSet.some((path) => pathsTouch(listenerPath, path))) continue;
      if (listener.query) {
        let resolvedQuery: QueryReadResult;
        if (queryOverride !== undefined) {
          resolvedQuery = queryOverride;
        } else {
          resolvedQuery = evaluateQueryRead(
            this.state.tree.read(listener.path),
            listener.query,
            this.state.priorities.forChild(listener.path),
          );
        }
        const { val, rows } = resolvedQuery;
        const priorityState = this.queryPriorityState(listener.path, rows, val, listener.query);
        const isUnchangedQueryWindow =
          windowsEqual(listener.lastWindow ?? [], rows)
          && jsonValuesEqual(listener.lastValue ?? null, val)
          && listener.lastPriorityState === priorityState;
        if (isUnchangedQueryWindow) {
          this.state.events.listener('suppressed', listener, listener.auth, {
            event: 'value', reason: 'no-op', detail: { query: true },
          });
          continue;
        }
        listener.lastWindow = rows;
        listener.lastValue = val;
        listener.lastPriorityState = priorityState;
        this.deliver(listener, {
          val, exists: val !== null,
          key: this.key(listener.path), rows,
        }, { query: true });
        continue;
      }
      const snap = this.snapshot(listener.path);
      const priorityState = this.state.priorities.stateAtOrBelow(listener.path);
      if (jsonValuesEqual(listener.lastValue ?? null, snap.val)
        && listener.lastPriorityState === priorityState) {
        this.state.events.listener('suppressed', listener, listener.auth, {
          event: 'value', reason: 'no-op',
        });
        continue;
      }
      listener.lastValue = snap.val;
      listener.lastPriorityState = priorityState;
      this.deliver(listener, snap, {});
    }
  }

  off(path: string, callback?: unknown): void {
    const canonical = joinPath(pathSegments(path));
    for (const listener of [...this.state.valueListeners]) {
      if (joinPath(pathSegments(listener.path)) !== canonical) continue;
      if (callback !== undefined && listener.cb !== callback) continue;
      this.state.valueListeners.delete(listener);
      this.state.events.listener('detach', listener, listener.auth, { event: 'value' });
    }
  }

  count(): number {
    return this.state.valueListeners.size;
  }

  private snapshot(path: string): ValueListenerSnapshot {
    const val = this.state.tree.read(path);
    return { val, exists: val !== null, key: this.key(path) };
  }

  private queryPriorityState(path: string, rows: QueryRow[], val: JsonValue, query: QuerySpec): string {
    const base = pathSegments(path);
    const childState = rows
      .map((row) => `${row.key}:${this.state.priorities.stateAtOrBelow(joinPath([...base, row.key]))}`)
      .join('\0');
    if (!loadsAllData(query)) {
      return childState;
    }
    let rootPriority: Priority = null;
    if (val !== null) {
      rootPriority = this.state.priorities.get(path);
    }
    return `${JSON.stringify(rootPriority)}\0${childState}`;
  }

  private key(path: string): string | null {
    const segments = pathSegments(path);
    return segments.length === 0 ? null : segments[segments.length - 1]!;
  }

  /**
   * Deliver to a subscribed listener. The callback runs before the delivery
   * event is emitted so the event can carry the regions the callback touched;
   * the callback itself sees the same snapshot, in the same order, at the
   * same moment it always did.
   */
  private deliver(listener: ValueListener, snapshot: ValueListenerSnapshot, detail: Record<string, unknown>): void {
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
      event: 'value', size: snapshot.rows?.length ?? (snapshot.exists ? 1 : 0),
      sample: snapshot.val, detail, owners: ownersFor(regions),
    });
    if (!caught) return;
    this.state.events.listener('errored', listener, listener.auth, {
      event: 'value', result: 'error',
      error: { message: thrown instanceof Error ? thrown.message : String(thrown) }, detail,
    });
    scheduleCallbackErrorRethrow(thrown);
  }

  private deliverInitial(
    listener: ValueListener,
    snapshot: ValueListenerSnapshot,
    detail: Record<string, unknown>,
  ): void {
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
    if (!caught) {
      this.state.events.listener('delivery', listener, listener.auth, {
        event: 'value', size: snapshot.rows?.length ?? (snapshot.exists ? 1 : 0),
        sample: snapshot.val, detail, owners: ownersFor(regions),
      });
      return;
    }
    this.state.events.listener('errored', listener, listener.auth, {
      event: 'value', result: 'error',
      error: { message: thrown instanceof Error ? thrown.message : String(thrown) }, detail,
    });
    scheduleCallbackErrorRethrow(thrown);
  }
}

/** Wrap one optional owner as the event's owner array, or omit it. */
export function ownersFor(owner: ListenerOwner | undefined): ListenerOwner[] | undefined {
  if (owner === undefined) return undefined;
  return [owner];
}

function pathsTouch(listenerPath: string, touchedPath: string): boolean {
  if (listenerPath === touchedPath || listenerPath === '/') return true;
  const listenerPrefix = `${listenerPath}/`;
  const touchedPrefix = touchedPath === '/' ? '/' : `${touchedPath}/`;
  return touchedPath.startsWith(listenerPrefix) || listenerPath.startsWith(touchedPrefix);
}
