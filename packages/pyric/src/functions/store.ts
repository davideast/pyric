/**
 * Per-sandbox persistable store for Cloud Functions retained state:
 *   - standalone Cloud Tasks queues (pending tasks and duplicate-ID tombstones),
 *   - recorded execution outcomes (folded with `sandbox.history()` `execution_finished`
 *     events so restored/promoted executions survive forks, checkpoints, and resets).
 *
 * Stored in a `globalThis`-anchored `WeakMap` keyed by `Sandbox` so frozen
 * sandboxes (`Object.freeze(sandbox)`) and sibling packages (`pyric-admin`,
 * `@pyric/cli`) share one authoritative store without mutating the handle.
 */
import type { SandboxEvent } from '../sandbox/types/events.js';
import type { LocalSandbox, Sandbox } from '../sandbox/types/service.js';
import { isRemoteSandbox } from '../sandbox/remote.js';
import {
  MAX_FUNCTIONS_EXECUTIONS,
  MAX_FUNCTIONS_SEEN_IDS_PER_QUEUE,
  MAX_FUNCTIONS_TASKS_PER_QUEUE,
  hasFunctionsSnapshotData,
  isFunctionsSnapshot,
  sanitizeFunctionsTaskHeaders,
  type FunctionsExecutionSnapshot,
  type FunctionsSnapshot,
  type FunctionsTaskQueueSnapshot,
  type FunctionsTaskSnapshot,
} from './persistence.js';

export const FUNCTIONS_PERSISTENCE_KEY = 'functions';
const FUNCTIONS_STORE_REGISTRY = Symbol.for('pyric.functions.stateStoreBySandbox');

interface QueueBucket {
  seenIds: Set<string>;
  pendingById: Map<string, FunctionsTaskSnapshot>;
}

interface GlobalFunctionsStoreRegistry {
  [FUNCTIONS_STORE_REGISTRY]?: WeakMap<object, FunctionsStateStore>;
}

function storeRegistry(): WeakMap<object, FunctionsStateStore> {
  const host = globalThis as GlobalFunctionsStoreRegistry;
  host[FUNCTIONS_STORE_REGISTRY] ??= new WeakMap();
  return host[FUNCTIONS_STORE_REGISTRY];
}

function isLocalSandboxHandle(sandbox: unknown): sandbox is LocalSandbox {
  return (
    sandbox !== null &&
    typeof sandbox === 'object' &&
    !isRemoteSandbox(sandbox as Sandbox) &&
    typeof (sandbox as Partial<LocalSandbox>).history === 'function'
  );
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function executionStatusOf(status: unknown): FunctionsExecutionSnapshot['status'] {
  if (status === 'rejected') return 'rejected';
  if (status === 'timeout') return 'timeout';
  return 'fulfilled';
}

function eventToExecutionSnapshot(event: SandboxEvent): FunctionsExecutionSnapshot | null {
  if (event.kind !== 'service_mutation') return null;
  if (event.service !== 'functions' || event.op !== 'execution_finished') return null;
  const detail = event.detail ?? {};
  const trigger = typeof detail.trigger === 'string' && detail.trigger.length > 0 ? detail.trigger : null;
  if (trigger === null) return null;
  const rawParams = detail.params;
  const params: Record<string, string> = {};
  if (rawParams !== null && typeof rawParams === 'object' && !Array.isArray(rawParams)) {
    for (const [key, value] of Object.entries(rawParams as Record<string, unknown>)) {
      if (typeof value === 'string') params[key] = value;
    }
  }
  const status = executionStatusOf(detail.status);
  const record: FunctionsExecutionSnapshot = {
    trigger,
    ref: event.path ?? '',
    params,
    startedAt: Number.isFinite(Number(detail.startedAt)) ? Number(detail.startedAt) : event.at,
    durationMs: Number.isFinite(Number(detail.durationMs)) ? Number(detail.durationMs) : 0,
    status,
  };
  if (status === 'fulfilled' && detail.result !== undefined) {
    record.result = structuredClone(detail.result);
  }
  if (status === 'rejected') {
    record.error = String(detail.error ?? 'Unknown error');
  }
  if (typeof detail.retryConfig === 'object' && detail.retryConfig !== null && !Array.isArray(detail.retryConfig)) {
    const retryConfig: Record<string, number> = {};
    for (const [key, value] of Object.entries(detail.retryConfig as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) retryConfig[key] = value;
    }
    if (Object.keys(retryConfig).length > 0) record.retryConfig = retryConfig;
  }
  if (typeof detail.codebase === 'string' && detail.codebase.length > 0) {
    record.codebase = detail.codebase;
  }
  return record;
}

function foldHistoryExecutions(sandbox: Sandbox, fromIndex: number): FunctionsExecutionSnapshot[] {
  if (!isLocalSandboxHandle(sandbox)) return [];
  const history = sandbox.history();
  const start = Math.max(0, Math.min(fromIndex, history.length));
  const out: FunctionsExecutionSnapshot[] = [];
  for (let index = start; index < history.length; index += 1) {
    const converted = eventToExecutionSnapshot(history[index]!);
    if (converted !== null) out.push(converted);
  }
  return out;
}

function cloneTask(task: FunctionsTaskSnapshot, sanitizeHeaders: boolean): FunctionsTaskSnapshot {
  const cloned: FunctionsTaskSnapshot = {
    id: task.id,
    queueName: task.queueName,
    locationId: task.locationId,
    projectId: task.projectId,
    data: structuredClone(task.data),
    scheduledTime: task.scheduledTime,
    dispatchDeadlineSeconds: task.dispatchDeadlineSeconds,
    headers: sanitizeHeaders ? sanitizeFunctionsTaskHeaders(task.headers) : { ...task.headers },
  };
  if (task.uri !== undefined) cloned.uri = task.uri;
  return cloned;
}

function capExecutions(items: readonly FunctionsExecutionSnapshot[]): FunctionsExecutionSnapshot[] {
  const start = Math.max(0, items.length - MAX_FUNCTIONS_EXECUTIONS);
  return items.slice(start).map((item) => structuredClone(item));
}

export class FunctionsStateStore {
  readonly #sandbox: Sandbox;
  readonly #queues = new Map<string, QueueBucket>();
  readonly #listeners = new Set<() => void>();
  #restoredExecutions: FunctionsExecutionSnapshot[] = [];
  #historyCursor = 0;

  constructor(sandbox: Sandbox) {
    this.#sandbox = sandbox;
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) {
      listener();
    }
  }

  #bucketFor(locationId: string, queueName: string): QueueBucket {
    const key = `${locationId}/${queueName}`;
    let existing = this.#queues.get(key);
    if (existing === undefined) {
      existing = { seenIds: new Set<string>(), pendingById: new Map<string, FunctionsTaskSnapshot>() };
      this.#queues.set(key, existing);
    }
    return existing;
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  notifyExecutionRecorded(): void {
    this.#notify();
  }

  /** Enqueue a task; returns `false` if `explicitId` already exists in the queue's tombstone set. */
  enqueueTask(task: FunctionsTaskSnapshot, explicitId: boolean): boolean {
    const bucket = this.#bucketFor(task.locationId, task.queueName);
    if (explicitId && bucket.seenIds.has(task.id)) return false;
    bucket.seenIds.add(task.id);
    while (bucket.seenIds.size > MAX_FUNCTIONS_SEEN_IDS_PER_QUEUE) {
      const oldest = bucket.seenIds.values().next();
      if (oldest.done) break;
      bucket.seenIds.delete(oldest.value);
    }
    bucket.pendingById.set(task.id, cloneTask(task, false));
    while (bucket.pendingById.size > MAX_FUNCTIONS_TASKS_PER_QUEUE) {
      const oldest = bucket.pendingById.keys().next();
      if (oldest.done) break;
      bucket.pendingById.delete(oldest.value);
    }
    this.#notify();
    return true;
  }

  deleteTask(locationId: string, queueName: string, taskId: string): boolean {
    const bucket = this.#queues.get(`${locationId}/${queueName}`);
    if (bucket === undefined) return false;
    const deleted = bucket.pendingById.delete(taskId);
    if (deleted) this.#notify();
    return deleted;
  }

  listPendingTasks(queueName: string, locationId = 'us-central1'): FunctionsTaskSnapshot[] {
    const bucket = this.#queues.get(`${locationId}/${queueName}`);
    if (bucket === undefined) return [];
    return Array.from(bucket.pendingById.values()).map((task) => cloneTask(task, false));
  }

  listExecutions(): FunctionsExecutionSnapshot[] {
    const historyLength = isLocalSandboxHandle(this.#sandbox) ? this.#sandbox.history().length : 0;
    if (historyLength < this.#historyCursor) {
      this.#historyCursor = 0;
    }
    const appended = foldHistoryExecutions(this.#sandbox, this.#historyCursor);
    return capExecutions([...this.#restoredExecutions, ...appended]);
  }

  snapshot(): FunctionsSnapshot {
    const taskQueues: Array<[string, FunctionsTaskQueueSnapshot]> = [];
    for (const [queueKey, bucket] of this.#queues.entries()) {
      const seenIds = [...bucket.seenIds].sort(compareText);
      const tasks = [...bucket.pendingById.values()]
        .map((task) => cloneTask(task, true))
        .sort((left, right) => compareText(left.id, right.id));
      if (seenIds.length > 0 || tasks.length > 0) {
        taskQueues.push([queueKey, { seenIds, tasks }]);
      }
    }
    taskQueues.sort((left, right) => compareText(left[0], right[0]));
    return {
      version: 1,
      taskQueues,
      executions: this.listExecutions(),
    };
  }

  restore(raw: unknown): void {
    const hadState = this.#queues.size > 0 || this.#restoredExecutions.length > 0;
    this.#queues.clear();
    this.#restoredExecutions = [];
    this.#historyCursor = isLocalSandboxHandle(this.#sandbox) ? this.#sandbox.history().length : 0;
    if (!isFunctionsSnapshot(raw)) {
      if (hadState) this.#notify();
      return;
    }
    for (const [queueKey, queue] of raw.taskQueues) {
      const seenIds = new Set<string>(queue.seenIds);
      const pendingById = new Map<string, FunctionsTaskSnapshot>();
      for (const task of queue.tasks) {
        seenIds.add(task.id);
        pendingById.set(task.id, cloneTask(task, true));
      }
      if (seenIds.size > 0 || pendingById.size > 0) {
        this.#queues.set(queueKey, { seenIds, pendingById });
      }
    }
    this.#restoredExecutions = capExecutions(raw.executions);
    this.#notify();
  }

  reset(): void {
    const hadState = this.#queues.size > 0 || this.#restoredExecutions.length > 0;
    this.#queues.clear();
    this.#restoredExecutions = [];
    this.#historyCursor = isLocalSandboxHandle(this.#sandbox) ? this.#sandbox.history().length : 0;
    if (hadState) this.#notify();
  }
}

/** Return the existing per-sandbox Functions store without allocating or registering one. */
export function existingFunctionsStore(sandbox: Sandbox): FunctionsStateStore | undefined {
  return storeRegistry().get(sandbox as object);
}

/** Get or create the per-sandbox Functions store and register it for sandbox persistence. */
export function getFunctionsStore(sandbox: Sandbox): FunctionsStateStore {
  const registry = storeRegistry();
  const existing = registry.get(sandbox as object);
  if (existing !== undefined) return existing;
  const store = new FunctionsStateStore(sandbox);
  registry.set(sandbox as object, store);
  if (typeof sandbox.registerPersistableService === 'function') {
    sandbox.registerPersistableService(FUNCTIONS_PERSISTENCE_KEY, {
      snapshot: () => store.snapshot(),
      restore: (data) => store.restore(data),
      reset: () => store.reset(),
      subscribe: (listener) => store.onChange(listener),
    });
  }
  return store;
}

/** Notify persistence subscribers after a `functions.execution_finished` event lands on `sandbox`. */
export function notifyFunctionsExecutionRecorded(sandbox: Sandbox): void {
  if (!isLocalSandboxHandle(sandbox)) return;
  getFunctionsStore(sandbox).notifyExecutionRecorded();
}

/** Pure read of retained Cloud Functions executions without creating or registering a store. */
export function listFunctionsExecutions(
  sandbox: Sandbox,
  since?: number,
): FunctionsExecutionSnapshot[] {
  const existing = existingFunctionsStore(sandbox);
  const all = existing !== undefined ? existing.listExecutions() : capExecutions(foldHistoryExecutions(sandbox, 0));
  if (since === undefined) return all;
  return all.filter((record) => record.startedAt >= since);
}

/** Pure read of retained Cloud Functions state (task queues + executions) without side effects. */
export function readFunctionsSnapshot(sandbox: Sandbox): FunctionsSnapshot | undefined {
  const existing = existingFunctionsStore(sandbox);
  if (existing !== undefined) {
    const snap = existing.snapshot();
    return hasFunctionsSnapshotData(snap) ? snap : undefined;
  }
  const executions = capExecutions(foldHistoryExecutions(sandbox, 0));
  if (executions.length === 0) return undefined;
  return { version: 1, taskQueues: [], executions };
}
