import type { AuthState } from 'pyric/sandbox';
import type { BackendState } from './backend-state.js';
import type { ChildListeners } from './child-listeners.js';
import { joinPath, pathSegments, type JsonValue } from './data-tree.js';
import { fanOutAllListeners } from './listener-fanout.js';
import { listenerReadDependsOnPaths } from './listener-read-dependency.js';
import type { ChildListener, ValueListener } from './listener-types.js';
import {
  applyOptimisticSet,
  applyOptimisticSetPriority,
  applyOptimisticUpdate,
} from './pending-write-apply.js';
import type { Priority, QuerySpec } from './query.js';
import type { ValueListeners } from './value-listeners.js';
import type { WritePlane } from './write-plane.js';

interface PendingWriteEntry {
  readonly client: object | undefined;
  readonly requestTime: number;
  readonly withProvenance: <T>(fn: () => T) => T;
  readonly candidatePaths: string[];
  paths: string[];
  cancelled: boolean;
  readonly applyOptimistic: (state: BackendState, now: number) => string[];
  readonly commitServer: (writes: WritePlane) => void;
}

function restoreSuppressedListeners<T>(
  active: Set<T>,
  prior: readonly T[],
  suppressed: ReadonlySet<T>,
): void {
  const remaining = new Set(active);
  active.clear();
  for (const listener of prior) {
    if (remaining.has(listener) || suppressed.has(listener)) {
      active.add(listener);
    }
  }
  for (const listener of remaining) {
    if (!active.has(listener)) {
      active.add(listener);
    }
  }
}

function withFilteredListeners(
  state: BackendState,
  keepValue: (listener: ValueListener) => boolean,
  keepChild: (listener: ChildListener) => boolean,
  run: () => void,
): void {
  const priorValues = [...state.valueListeners];
  const priorChildren = [...state.childListeners];
  const suppressedValues = new Set(priorValues.filter((listener) => !keepValue(listener)));
  const suppressedChildren = new Set(priorChildren.filter((listener) => !keepChild(listener)));
  if (suppressedValues.size === 0 && suppressedChildren.size === 0) {
    run();
    return;
  }
  for (const listener of suppressedValues) state.valueListeners.delete(listener);
  for (const listener of suppressedChildren) state.childListeners.delete(listener);
  try {
    run();
  } finally {
    restoreSuppressedListeners(state.valueListeners, priorValues, suppressedValues);
    restoreSuppressedListeners(state.childListeners, priorChildren, suppressedChildren);
  }
}

function hasClientListeners(state: BackendState, client: object): boolean {
  for (const listener of state.valueListeners) {
    if (!listener.admin && listener.client === client) return true;
  }
  for (const listener of state.childListeners) {
    if (!listener.admin && listener.client === client) return true;
  }
  return false;
}

function fanOutCommittedListeners(
  state: BackendState,
  children: ChildListeners,
  values: ValueListeners,
  pendingClients: ReadonlySet<object>,
  paths: string[],
  priorsServer: ReturnType<ChildListeners['snapshotParents']>,
): void {
  if (state.valueListeners.size === 0 && state.childListeners.size === 0) {
    return;
  }
  if (pendingClients.size === 0) {
    fanOutAllListeners(state, children, values, paths, priorsServer);
    return;
  }
  withFilteredListeners(
    state,
    (l) => l.admin === true || l.client === undefined || !pendingClients.has(l.client),
    (l) => l.admin === true || l.client === undefined || !pendingClients.has(l.client),
    () => fanOutAllListeners(state, children, values, paths, priorsServer),
  );
}

function fanOutClientListenersOnCommitted(
  state: BackendState,
  children: ChildListeners,
  values: ValueListeners,
  client: object,
  paths: string[],
  priorsServer: ReturnType<ChildListeners['snapshotParents']>,
): void {
  if (!hasClientListeners(state, client)) {
    return;
  }
  withFilteredListeners(
    state,
    (l) => !l.admin && l.client === client,
    (l) => !l.admin && l.client === client,
    () => fanOutAllListeners(state, children, values, paths, priorsServer),
  );
}

/**
 * Deliver optimistic updates only to non-admin listeners belonging to `client`
 * whose `.read` rules remain permitted on that client's optimistic view. Admin
 * listeners and other clients observe committed server state (or their own
 * pending writes), while read-denied listeners stay registered in insertion
 * order so server commit performs canonical revocation without prematurely
 * revoking on a denied write.
 */
function fanOutClientListenersOptimistic(
  state: BackendState,
  children: ChildListeners,
  values: ValueListeners,
  client: object,
  paths: string[],
  priorsOptimistic: ReturnType<ChildListeners['snapshotParents']>,
  readSuppressedPaths: Map<object, Set<string>>,
): void {
  if (!hasClientListeners(state, client)) {
    return;
  }
  const deniedValues = new Set<ValueListener>();
  const deniedChildren = new Set<ChildListener>();
  if (state.activeRules !== null && paths.length > 0) {
    const canonicalChanged = paths.map((p) => joinPath(pathSegments(p)));
    const rulesRoot = state.activeRules.rules;
    const candidateValues = [...state.valueListeners].filter(
      (l) => !l.admin && l.client === client && listenerReadDependsOnPaths(rulesRoot, l.path, canonicalChanged),
    );
    const candidateChildren = [...state.childListeners].filter(
      (l) => !l.admin && l.client === client && listenerReadDependsOnPaths(rulesRoot, l.path, canonicalChanged),
    );
    if (candidateValues.length > 0 || candidateChildren.length > 0) {
      const mockData = state.rulesSnapshot();
      const recordSuppressed = (path: string): void => {
        let suppressed = readSuppressedPaths.get(client);
        if (suppressed === undefined) {
          suppressed = new Set();
          readSuppressedPaths.set(client, suppressed);
        }
        suppressed.add(path);
      };
      for (const listener of candidateValues) {
        const evaluation = state.rules.evaluate('read', listener.path, {
          auth: listener.auth,
          mockData,
          querySpec: listener.query,
        });
        if (evaluation.check !== 'allow') {
          deniedValues.add(listener);
          recordSuppressed(listener.path);
        }
      }
      for (const listener of candidateChildren) {
        const evaluation = state.rules.evaluate('read', listener.path, {
          auth: listener.auth,
          mockData,
          querySpec: listener.spec,
        });
        if (evaluation.check !== 'allow') {
          deniedChildren.add(listener);
          recordSuppressed(listener.path);
        }
      }
    }
  }
  withFilteredListeners(
    state,
    (l) => !l.admin && l.client === client && !deniedValues.has(l),
    (l) => !l.admin && l.client === client && !deniedChildren.has(l),
    () => fanOutAllListeners(state, children, values, paths, priorsOptimistic),
  );
}

export class PendingClientWrites {
  private readonly pending: PendingWriteEntry[] = [];
  private readonly overlayStack: Array<object | null> = [];
  private readonly readSuppressedPaths = new Map<object, Set<string>>();
  private committedRoot: JsonValue | null = null;
  private committedPriorities: Map<string, Exclude<Priority, null>> | null = null;

  constructor(
    private readonly state: BackendState,
    private readonly values: ValueListeners,
    private readonly children: ChildListeners,
    private readonly writes: WritePlane,
  ) {}

  get hasPending(): boolean {
    return this.pending.length > 0;
  }

  hasPendingFor(client: object | undefined): boolean {
    if (client === undefined) return false;
    return this.pending.some((entry) => !entry.cancelled && entry.client === client);
  }

  clear(): void {
    for (const entry of this.pending) {
      entry.cancelled = true;
    }
    this.pending.length = 0;
    this.readSuppressedPaths.clear();
  }

  resetWith<T>(fn: () => T): T {
    this.clear();
    return this.withView(null, () => {
      const result = fn();
      this.committedRoot = this.state.tree.peekRoot();
      this.committedPriorities = this.state.priorities.snapshotMap();
      return result;
    });
  }

  readCommitted<T>(fn: () => T): T {
    if (this.overlayStack.length === 0) {
      return fn();
    }
    return this.withView(null, () => fn());
  }

  withReadableClientView(
    client: object,
    auth: AuthState,
    path: string,
    query: QuerySpec | undefined,
    run: () => void,
  ): void {
    this.withView(client, () => {
      if (this.state.activeRules !== null) {
        const evaluation = this.state.rules.evaluate('read', path === '/' ? '/' : path, {
          auth,
          mockData: this.state.rulesSnapshot(),
          querySpec: query,
        });
        if (evaluation.check !== 'allow') {
          this.withView(null, () => run());
          return;
        }
      }
      run();
    });
  }

  runAgainstServer<T>(paths: readonly string[], fn: () => T): T {
    if (this.pending.length === 0 && this.overlayStack.length === 0) {
      return fn();
    }
    return this.withView(null, () => {
      const savedRoot = this.state.tree.peekRoot();
      const savedPriorities = this.state.priorities.snapshotMap();
      const priorsServer = this.children.snapshotParents();
      this.state.deferListenerFanOut = true;
      let outcome: T | undefined;
      let caught: unknown;
      let hasError = false;
      try {
        outcome = fn();
        this.committedRoot = this.state.tree.peekRoot();
        this.committedPriorities = this.state.priorities.snapshotMap();
      } catch (err) {
        caught = err;
        hasError = true;
        this.state.tree.restoreFrozenRoot(savedRoot);
        this.state.priorities.restoreMapSilently(savedPriorities);
      } finally {
        this.state.deferListenerFanOut = false;
      }
      if (!hasError && paths.length > 0) {
        this.fanOutAfterServerChange(Array.from(new Set(paths)), priorsServer);
      }
      if (hasError) {
        throw caught;
      }
      return outcome as T;
    });
  }

  enqueueSet(auth: AuthState, path: string, value: JsonValue, client?: object): Promise<void> {
    return this.enqueue({
      client,
      requestTime: this.state.clock.now(),
      withProvenance: this.state.events.captureProvenanceWindow(),
      candidatePaths: [path],
      paths: [path],
      cancelled: false,
      applyOptimistic: (st, now) => applyOptimisticSet(st, path, value, null, false, now),
      commitServer: (w) => w.set(auth, path, value),
    });
  }

  enqueueSetWithPriority(
    auth: AuthState,
    path: string,
    value: JsonValue,
    priority: Priority,
    client?: object,
  ): Promise<void> {
    return this.enqueue({
      client,
      requestTime: this.state.clock.now(),
      withProvenance: this.state.events.captureProvenanceWindow(),
      candidatePaths: [path],
      paths: [path],
      cancelled: false,
      applyOptimistic: (st, now) => applyOptimisticSet(st, path, value, priority, true, now),
      commitServer: (w) => w.setWithPriority(auth, path, value, priority),
    });
  }

  enqueueRemove(auth: AuthState, path: string, client?: object): Promise<void> {
    return this.enqueue({
      client,
      requestTime: this.state.clock.now(),
      withProvenance: this.state.events.captureProvenanceWindow(),
      candidatePaths: [path],
      paths: [path],
      cancelled: false,
      applyOptimistic: (st, now) => applyOptimisticSet(st, path, null, null, false, now),
      commitServer: (w) => w.remove(auth, path),
    });
  }

  enqueueUpdate(
    auth: AuthState,
    path: string,
    patch: Record<string, JsonValue>,
    client?: object,
  ): Promise<void> {
    return this.enqueue({
      client,
      requestTime: this.state.clock.now(),
      withProvenance: this.state.events.captureProvenanceWindow(),
      candidatePaths: [],
      paths: [],
      cancelled: false,
      applyOptimistic: (st, now) => applyOptimisticUpdate(st, path, patch, now),
      commitServer: (w) => w.update(auth, path, patch),
    });
  }

  enqueueSetPriority(
    auth: AuthState,
    path: string,
    priority: Priority,
    client?: object,
  ): Promise<void> {
    return this.enqueue({
      client,
      requestTime: this.state.clock.now(),
      withProvenance: this.state.events.captureProvenanceWindow(),
      candidatePaths: [path],
      paths: [path],
      cancelled: false,
      applyOptimistic: (st, now) => applyOptimisticSetPriority(st, path, priority, now),
      commitServer: (w) => w.setPriority(auth, path, priority),
    });
  }

  private applyView(client: object | null): string[] {
    this.state.tree.restoreFrozenRoot(this.committedRoot);
    this.state.priorities.restoreMapSilently(this.committedPriorities!);
    if (client === null) {
      return [];
    }
    const touched: string[] = [];
    for (const entry of this.pending) {
      if (!entry.cancelled && entry.client === client) {
        touched.push(...entry.applyOptimistic(this.state, entry.requestTime));
      }
    }
    return touched;
  }

  private withView<T>(client: object | null, fn: (touched: string[]) => T): T {
    if (this.overlayStack.length === 0) {
      this.committedRoot = this.state.tree.peekRoot();
      this.committedPriorities = this.state.priorities.snapshotMap();
    }
    this.overlayStack.push(client);
    try {
      const touched = this.applyView(client);
      return fn(touched);
    } finally {
      this.overlayStack.pop();
      if (this.overlayStack.length === 0) {
        this.state.tree.restoreFrozenRoot(this.committedRoot);
        this.state.priorities.restoreMapSilently(this.committedPriorities!);
        this.committedRoot = null;
        this.committedPriorities = null;
      } else {
        this.applyView(this.overlayStack[this.overlayStack.length - 1] ?? null);
      }
    }
  }

  private takeReadSuppressedPaths(client: object): string[] {
    const suppressed = this.readSuppressedPaths.get(client);
    if (suppressed === undefined) return [];
    this.readSuppressedPaths.delete(client);
    return [...suppressed];
  }

  private activePendingClients(): object[] {
    const clients: object[] = [];
    const seen = new Set<object>();
    for (const entry of this.pending) {
      if (!entry.cancelled && entry.client !== undefined && !seen.has(entry.client)) {
        seen.add(entry.client);
        clients.push(entry.client);
      }
    }
    return clients;
  }

  private fanOutAfterServerChange(
    committedPaths: string[],
    priorsServer: ReturnType<ChildListeners['snapshotParents']>,
    completedClient?: object,
  ): void {
    const pendingClients = this.activePendingClients();
    const pendingClientSet = new Set<object>(pendingClients);
    let pathsForCommitted = committedPaths;
    if (completedClient !== undefined && !pendingClientSet.has(completedClient)) {
      const suppressed = this.takeReadSuppressedPaths(completedClient);
      if (suppressed.length > 0) {
        pathsForCommitted = Array.from(new Set([...committedPaths, ...suppressed]));
      }
    }
    if (pathsForCommitted.length > 0) {
      fanOutCommittedListeners(
        this.state,
        this.children,
        this.values,
        pendingClientSet,
        pathsForCommitted,
        priorsServer,
      );
    }
    for (const client of pendingClients) {
      if (!this.hasPendingFor(client)) continue;
      this.withView(client, (clientTouched) => {
        const suppressed = this.takeReadSuppressedPaths(client);
        const touched = Array.from(new Set([...committedPaths, ...clientTouched, ...suppressed]));
        if (touched.length > 0) {
          fanOutClientListenersOptimistic(
            this.state,
            this.children,
            this.values,
            client,
            touched,
            priorsServer,
            this.readSuppressedPaths,
          );
        }
      });
    }
  }

  private enqueue(entry: PendingWriteEntry): Promise<void> {
    const client = entry.client ?? null;
    let applyError: unknown;
    let hasApplyError = false;
    this.withView(client, () => {
      const priors = this.children.snapshotParents();
      let applied: string[];
      try {
        applied = entry.applyOptimistic(this.state, entry.requestTime);
      } catch (err) {
        applyError = err;
        hasApplyError = true;
        return;
      }
      entry.paths = applied;
      this.pending.push(entry);
      if (applied.length > 0 && client !== null) {
        fanOutClientListenersOptimistic(
          this.state,
          this.children,
          this.values,
          client,
          applied,
          priors,
          this.readSuppressedPaths,
        );
      }
    });
    if (hasApplyError) {
      return Promise.reject(applyError);
    }
    return Promise.resolve().then(() => this.commitEntry(entry));
  }

  private commitEntry(entry: PendingWriteEntry): void {
    if (entry.cancelled) {
      return;
    }
    const idx = this.pending.indexOf(entry);
    if (idx >= 0) {
      this.pending.splice(idx, 1);
    }
    this.withView(null, () => {
      const savedRoot = this.state.tree.peekRoot();
      const savedPriorities = this.state.priorities.snapshotMap();
      const priorsServer = this.children.snapshotParents();
      this.state.deferListenerFanOut = true;
      let commitError: unknown;
      let hasError = false;
      this.state.pinnedNow = entry.requestTime;
      try {
        entry.withProvenance(() => entry.commitServer(this.writes));
        this.committedRoot = this.state.tree.peekRoot();
        this.committedPriorities = this.state.priorities.snapshotMap();
      } catch (err) {
        commitError = err;
        hasError = true;
        this.state.tree.restoreFrozenRoot(savedRoot);
        this.state.priorities.restoreMapSilently(savedPriorities);
      } finally {
        this.state.pinnedNow = null;
        this.state.deferListenerFanOut = false;
      }

      const committedPaths = Array.from(new Set([...entry.candidatePaths, ...entry.paths]));
      if (hasError) {
        const writer = entry.client;
        if (writer !== undefined) {
          const suppressed = this.takeReadSuppressedPaths(writer);
          if (this.hasPendingFor(writer)) {
            this.withView(writer, (writerTouched) => {
              const touched = Array.from(new Set([...committedPaths, ...writerTouched, ...suppressed]));
              if (touched.length > 0) {
                fanOutClientListenersOptimistic(
                  this.state,
                  this.children,
                  this.values,
                  writer,
                  touched,
                  priorsServer,
                  this.readSuppressedPaths,
                );
              }
            });
          } else {
            const rollbackPaths = Array.from(new Set([...committedPaths, ...suppressed]));
            if (rollbackPaths.length > 0) {
              fanOutClientListenersOnCommitted(
                this.state,
                this.children,
                this.values,
                writer,
                rollbackPaths,
                priorsServer,
              );
            }
          }
        }
        throw commitError;
      }

      if (committedPaths.length > 0) {
        this.fanOutAfterServerChange(committedPaths, priorsServer, entry.client);
      }
    });
  }
}
