/**
 * Durable snapshot schema and validation for sandbox-owned Cloud Functions state:
 *   - standalone Cloud Tasks queues (pending tasks and duplicate-ID tombstones),
 *   - recorded function execution outcomes (`execution_finished` records).
 *
 * Host process handles, HTTP listeners, and trigger source files on disk are
 * host wiring and are not part of this snapshot. Sensitive authorization /
 * API-key task headers are stripped before persisting.
 */

export const MAX_FUNCTIONS_EXECUTIONS = 512;
export const MAX_FUNCTIONS_TASKS_PER_QUEUE = 512;
export const MAX_FUNCTIONS_SEEN_IDS_PER_QUEUE = 2048;

const SENSITIVE_TASK_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-goog-api-key',
  'x-firebase-appcheck',
]);

export interface FunctionsTaskSnapshot {
  id: string;
  queueName: string;
  locationId: string;
  projectId: string;
  data: unknown;
  scheduledTime: string;
  dispatchDeadlineSeconds: number;
  headers: Record<string, string>;
  uri?: string;
}

export interface FunctionsTaskQueueSnapshot {
  seenIds: string[];
  tasks: FunctionsTaskSnapshot[];
}

export interface FunctionsExecutionSnapshot {
  trigger: string;
  ref: string;
  params: Record<string, string>;
  startedAt: number;
  durationMs: number;
  status: 'fulfilled' | 'rejected' | 'timeout';
  result?: unknown;
  error?: string;
  retryConfig?: Record<string, number>;
  codebase?: string;
}

export interface FunctionsSnapshot {
  version: 1;
  taskQueues: Array<[string, FunctionsTaskQueueSnapshot]>;
  executions: FunctionsExecutionSnapshot[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isPlainRecord(value)) return false;
  return Object.values(value).every((entry) => typeof entry === 'string');
}

function isNumberRecord(value: unknown): value is Record<string, number> {
  if (!isPlainRecord(value)) return false;
  return Object.values(value).every((entry) => typeof entry === 'number' && Number.isFinite(entry));
}

function isPlainJsonValue(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isPlainJsonValue);
  if (isPlainRecord(value)) {
    return Object.values(value).every((entry) => entry === undefined || isPlainJsonValue(entry));
  }
  return false;
}

/** Strip credential-bearing headers so persisted branch/repro snapshots never retain secrets. */
export function sanitizeFunctionsTaskHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE_TASK_HEADER_NAMES.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  return out;
}

function isFunctionsTaskSnapshot(value: unknown): value is FunctionsTaskSnapshot {
  if (!isPlainRecord(value)) return false;
  if (
    typeof value.id !== 'string' ||
    value.id.length === 0 ||
    typeof value.queueName !== 'string' ||
    value.queueName.length === 0 ||
    typeof value.locationId !== 'string' ||
    value.locationId.length === 0 ||
    typeof value.projectId !== 'string' ||
    typeof value.scheduledTime !== 'string' ||
    typeof value.dispatchDeadlineSeconds !== 'number' ||
    !Number.isFinite(value.dispatchDeadlineSeconds) ||
    !isStringRecord(value.headers)
  ) {
    return false;
  }
  if (value.uri !== undefined && typeof value.uri !== 'string') return false;
  return value.data === undefined || isPlainJsonValue(value.data);
}

function isFunctionsTaskQueueEntry(value: unknown): value is [string, FunctionsTaskQueueSnapshot] {
  if (!Array.isArray(value) || value.length !== 2) return false;
  const [queueKey, queue] = value;
  if (typeof queueKey !== 'string' || queueKey.length === 0 || !isPlainRecord(queue)) return false;
  if (
    !Array.isArray(queue.seenIds) ||
    queue.seenIds.length > MAX_FUNCTIONS_SEEN_IDS_PER_QUEUE ||
    !queue.seenIds.every((id) => typeof id === 'string' && id.length > 0)
  ) {
    return false;
  }
  if (
    !Array.isArray(queue.tasks) ||
    queue.tasks.length > MAX_FUNCTIONS_TASKS_PER_QUEUE ||
    !queue.tasks.every(isFunctionsTaskSnapshot)
  ) {
    return false;
  }
  return true;
}

function isFunctionsExecutionSnapshot(value: unknown): value is FunctionsExecutionSnapshot {
  if (!isPlainRecord(value)) return false;
  if (
    typeof value.trigger !== 'string' ||
    value.trigger.length === 0 ||
    typeof value.ref !== 'string' ||
    !isStringRecord(value.params) ||
    typeof value.startedAt !== 'number' ||
    !Number.isFinite(value.startedAt) ||
    typeof value.durationMs !== 'number' ||
    !Number.isFinite(value.durationMs)
  ) {
    return false;
  }
  if (value.status !== 'fulfilled' && value.status !== 'rejected' && value.status !== 'timeout') {
    return false;
  }
  if (value.error !== undefined && typeof value.error !== 'string') return false;
  if (value.codebase !== undefined && typeof value.codebase !== 'string') return false;
  if (value.retryConfig !== undefined && !isNumberRecord(value.retryConfig)) return false;
  if (value.result !== undefined && !isPlainJsonValue(value.result)) return false;
  return true;
}

/** Validate a serialized Cloud Functions sandbox snapshot. */
export function isFunctionsSnapshot(raw: unknown): raw is FunctionsSnapshot {
  if (!isPlainRecord(raw)) return false;
  if (raw.version !== 1) return false;
  if (!Array.isArray(raw.taskQueues) || !raw.taskQueues.every(isFunctionsTaskQueueEntry)) {
    return false;
  }
  if (
    !Array.isArray(raw.executions) ||
    raw.executions.length > MAX_FUNCTIONS_EXECUTIONS ||
    !raw.executions.every(isFunctionsExecutionSnapshot)
  ) {
    return false;
  }
  return true;
}

/** True when a Functions snapshot carries any queued tasks, tombstoned task IDs, or executions. */
export function hasFunctionsSnapshotData(snapshot: FunctionsSnapshot): boolean {
  if (snapshot.executions.length > 0) return true;
  return snapshot.taskQueues.some(
    ([, queue]) => queue.tasks.length > 0 || queue.seenIds.length > 0,
  );
}
