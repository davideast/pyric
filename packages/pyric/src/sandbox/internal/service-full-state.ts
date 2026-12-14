/**
 * Full-state capture, normalization, and total-replace apply helpers for the
 * five sibling services stored alongside Firestore, Realtime Database, Storage,
 * Auth, and Rules: Messaging, Crashlytics, App Check, AI Logic (scripted), and
 * Cloud Functions (task queues and execution records).
 *
 * Every capture is a pure read that never lazily registers an untouched service
 * on the sandbox, and every apply is a total replace that clears stale state
 * when the captured slice is omitted.
 */
import {
  getOrCreateScriptedAiEngine,
  hasAiSnapshotData,
  isAiSnapshot,
  type AiSnapshot,
} from '../../ai/internal.js';
import {
  getCrashlyticsBroker,
  MAX_CRASHLYTICS_LOGS,
  MAX_CRASHLYTICS_REPORTS,
  type CrashlyticsSnapshot,
} from '../../crashlytics/internal.js';
import { hasCrashlyticsAppStateData, isCrashlyticsSnapshot } from '../../crashlytics/persistence.js';
import {
  MAX_FUNCTIONS_EXECUTIONS,
  getFunctionsStore,
  hasFunctionsSnapshotData,
  isFunctionsSnapshot,
  readFunctionsSnapshot,
  sanitizeFunctionsTaskHeaders,
  type FunctionsSnapshot,
  type FunctionsTaskQueueSnapshot,
  type FunctionsTaskSnapshot,
} from '../../functions/internal.js';
import { getMessagingBroker } from '../../messaging/internal.js';
import { isMessagingSnapshot, type MessagingSnapshot } from '../../messaging/broker/persistence.js';
import type { LocalSandbox } from '../types/service.js';
import {
  MAX_APP_CHECK_TOKEN_RECORDS,
  clearAppCheckTokenRecords,
  isRawJwtLike,
  snapshotAppCheckTokenRecords,
  type AppCheckTokenRecord,
} from './app-check-observability.js';
import {
  isAppCheckSnapshot,
  resetAppCheckState,
  restoreAppCheckSnapshot,
  type AppCheckSnapshot,
} from './app-check-token.js';
import { getPersistedPendingServices } from '../persistence/controller.js';
import { isSandboxImpl, type SandboxImpl } from './sandbox-impl.js';

function pendingServiceSnapshot(sandbox: SandboxImpl, name: string): unknown {
  const fromSnapshot = sandbox.getPendingSnapshotServices().get(name);
  if (fromSnapshot !== undefined) return fromSnapshot;
  return getPersistedPendingServices(sandbox)?.get(name);
}

function hasPendingService(sandbox: SandboxImpl, name: string): boolean {
  return (
    sandbox.getPendingSnapshotServices().has(name) ||
    getPersistedPendingServices(sandbox)?.has(name) === true
  );
}

export type {
  AiSnapshot,
  AppCheckSnapshot,
  CrashlyticsSnapshot,
  FunctionsSnapshot,
  MessagingSnapshot,
};

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

// ─── Messaging ───────────────────────────────────────────────────────────

export function normalizeMessagingSnapshot(raw: unknown): MessagingSnapshot | undefined {
  if (!isMessagingSnapshot(raw)) return undefined;
  const tokens = raw.tokens
    .map(([token, record]): [string, typeof record] => [token, { ...record }])
    .sort((left, right) => compareText(left[0], right[0]));
  const topics: Array<[string, string[]]> = [];
  for (const [topic, members] of raw.topics) {
    const unique = [...new Set(members)].sort(compareText);
    if (unique.length > 0) topics.push([topic, unique]);
  }
  topics.sort((left, right) => compareText(left[0], right[0]));
  if (tokens.length === 0 && topics.length === 0) return undefined;
  return { version: 1, tokens, topics };
}

/** Pure read of the sandbox's durable Messaging state, if any tokens or topics exist. */
export function captureMessaging(sandbox: LocalSandbox): MessagingSnapshot | undefined {
  if (!isSandboxImpl(sandbox)) return undefined;
  const registered = sandbox.getServiceRegistry().get('messaging');
  if (registered !== undefined) return normalizeMessagingSnapshot(registered.snapshot());
  const pending = pendingServiceSnapshot(sandbox, 'messaging');
  if (pending !== undefined) return normalizeMessagingSnapshot(pending);
  return undefined;
}

/** Replace or clear the sandbox's Messaging broker state without leaving stale tokens or topics behind. */
export function applyMessaging(sandbox: LocalSandbox, captured: MessagingSnapshot | undefined): void {
  const normalized = normalizeMessagingSnapshot(captured);
  if (normalized === undefined) {
    if (!isSandboxImpl(sandbox)) return;
    const registered = sandbox.getServiceRegistry().get('messaging');
    if (registered !== undefined) {
      registered.reset?.();
      return;
    }
    if (hasPendingService(sandbox, 'messaging')) {
      getMessagingBroker(sandbox).reset();
    }
    return;
  }
  const broker = getMessagingBroker(sandbox);
  broker.reset();
  broker.restore(structuredClone(normalized));
}

// ─── Crashlytics ─────────────────────────────────────────────────────────

export function normalizeCrashlyticsSnapshot(raw: unknown): CrashlyticsSnapshot | undefined {
  if (!isCrashlyticsSnapshot(raw)) return undefined;
  const apps = raw.apps
    .filter(([, state]) => hasCrashlyticsAppStateData(state))
    .map(([appId, state]): [string, typeof state] => [appId, structuredClone(state)])
    .sort((left, right) => compareText(left[0], right[0]));
  const nextSequence = Math.max(1, Math.floor(raw.nextSequence));
  const reportsCap =
    raw.reportsCap !== undefined && raw.reportsCap !== MAX_CRASHLYTICS_REPORTS
      ? raw.reportsCap
      : undefined;
  const logsCap =
    raw.logsCap !== undefined && raw.logsCap !== MAX_CRASHLYTICS_LOGS
      ? raw.logsCap
      : undefined;
  if (
    apps.length === 0 &&
    nextSequence === 1 &&
    reportsCap === undefined &&
    logsCap === undefined
  ) {
    return undefined;
  }
  return {
    version: 1,
    nextSequence,
    ...(reportsCap !== undefined ? { reportsCap } : {}),
    ...(logsCap !== undefined ? { logsCap } : {}),
    apps,
  };
}

/** Pure read of the sandbox's durable Crashlytics state, if any app data exists. */
export function captureCrashlytics(sandbox: LocalSandbox): CrashlyticsSnapshot | undefined {
  if (!isSandboxImpl(sandbox)) return undefined;
  const registered = sandbox.getServiceRegistry().get('crashlytics');
  if (registered !== undefined) return normalizeCrashlyticsSnapshot(registered.snapshot());
  const pending = pendingServiceSnapshot(sandbox, 'crashlytics');
  if (pending !== undefined) return normalizeCrashlyticsSnapshot(pending);
  return undefined;
}

/** Replace or clear the sandbox's Crashlytics broker state without leaving stale reports behind. */
export function applyCrashlytics(
  sandbox: LocalSandbox,
  captured: CrashlyticsSnapshot | undefined,
): void {
  const normalized = normalizeCrashlyticsSnapshot(captured);
  if (normalized === undefined) {
    if (!isSandboxImpl(sandbox)) return;
    const registered = sandbox.getServiceRegistry().get('crashlytics');
    if (registered !== undefined) {
      registered.reset?.();
      return;
    }
    if (hasPendingService(sandbox, 'crashlytics')) {
      getCrashlyticsBroker(sandbox).reset();
    }
    return;
  }
  const broker = getCrashlyticsBroker(sandbox);
  broker.reset();
  broker.restore(structuredClone(normalized));
}

// ─── App Check ───────────────────────────────────────────────────────────

function sanitizeTokenRecord(record: AppCheckTokenRecord): AppCheckTokenRecord {
  return {
    appId: record.appId,
    projectId: record.projectId,
    jti: isRawJwtLike(record.jti) ? 'redacted' : record.jti,
    limitedUse: record.limitedUse,
    iat: record.iat,
    exp: record.exp,
    issuedBy: record.issuedBy,
  };
}

export function normalizeAppCheckSnapshot(raw: unknown): AppCheckSnapshot | undefined {
  if (!isAppCheckSnapshot(raw)) return undefined;
  const consumedTokens = [...new Set(raw.consumedTokens)].sort(compareText);
  const tokens = (raw.tokens ?? [])
    .slice(-MAX_APP_CHECK_TOKEN_RECORDS)
    .map(sanitizeTokenRecord);
  if (consumedTokens.length === 0 && tokens.length === 0) return undefined;
  return tokens.length > 0 ? { consumedTokens, tokens } : { consumedTokens };
}

/** Pure read of the sandbox's App Check consumed IDs and metadata-only token records. */
export function captureAppCheck(sandbox: LocalSandbox): AppCheckSnapshot | undefined {
  if (!isSandboxImpl(sandbox)) return undefined;
  const registered = sandbox.getServiceRegistry().get('app-check');
  if (registered !== undefined) {
    return normalizeAppCheckSnapshot(registered.snapshot());
  }
  const pending = pendingServiceSnapshot(sandbox, 'app-check');
  const liveRecords = snapshotAppCheckTokenRecords(sandbox);
  if (pending !== undefined && isAppCheckSnapshot(pending)) {
    const merged: AppCheckSnapshot = {
      consumedTokens: [...pending.consumedTokens],
      ...(liveRecords.length > 0
        ? { tokens: [...(pending.tokens ?? []), ...liveRecords] }
        : pending.tokens !== undefined
          ? { tokens: [...pending.tokens] }
          : {}),
    };
    return normalizeAppCheckSnapshot(merged);
  }
  if (liveRecords.length > 0) {
    return normalizeAppCheckSnapshot({ consumedTokens: [], tokens: liveRecords });
  }
  return undefined;
}

/** Replace or clear the sandbox's App Check consumed IDs and metadata-only token records. */
export function applyAppCheck(sandbox: LocalSandbox, captured: AppCheckSnapshot | undefined): void {
  const normalized = normalizeAppCheckSnapshot(captured);
  if (normalized === undefined) {
    if (!isSandboxImpl(sandbox)) return;
    const registered = sandbox.getServiceRegistry().get('app-check');
    if (registered !== undefined) {
      registered.reset?.();
      return;
    }
    if (hasPendingService(sandbox, 'app-check')) {
      restoreAppCheckSnapshot(sandbox, { consumedTokens: [] });
      return;
    }
    resetAppCheckState(sandbox);
    clearAppCheckTokenRecords(sandbox);
    return;
  }
  restoreAppCheckSnapshot(sandbox, structuredClone(normalized));
}

// ─── AI Logic (scripted queue) ───────────────────────────────────────────

export function normalizeAiSnapshot(raw: unknown): AiSnapshot | undefined {
  if (!isAiSnapshot(raw)) return undefined;
  if (!hasAiSnapshotData(raw)) return undefined;
  return {
    version: 1,
    scripts: structuredClone(raw.scripts),
  };
}

/** Pure read of the sandbox's scripted AI Logic queue, if any entries are queued. */
export function captureAi(sandbox: LocalSandbox): AiSnapshot | undefined {
  if (!isSandboxImpl(sandbox)) return undefined;
  const registered = sandbox.getServiceRegistry().get('ai');
  if (registered !== undefined) return normalizeAiSnapshot(registered.snapshot());
  const pending = pendingServiceSnapshot(sandbox, 'ai');
  if (pending !== undefined) return normalizeAiSnapshot(pending);
  return undefined;
}

/** Replace or clear the sandbox's scripted AI Logic queue without touching non-scripted engines when empty. */
export function applyAi(sandbox: LocalSandbox, captured: AiSnapshot | undefined): void {
  const normalized = normalizeAiSnapshot(captured);
  if (normalized === undefined) {
    if (!isSandboxImpl(sandbox)) return;
    const registered = sandbox.getServiceRegistry().get('ai');
    if (registered !== undefined) {
      registered.reset?.();
      return;
    }
    if (hasPendingService(sandbox, 'ai')) {
      getOrCreateScriptedAiEngine(sandbox).reset();
    }
    return;
  }
  const engine = getOrCreateScriptedAiEngine(sandbox);
  engine.reset();
  engine.restore(structuredClone(normalized));
}

// ─── Cloud Functions (task queues & executions) ──────────────────────────

function normalizeFunctionsTask(task: FunctionsTaskSnapshot): FunctionsTaskSnapshot {
  const normalized: FunctionsTaskSnapshot = {
    id: task.id,
    queueName: task.queueName,
    locationId: task.locationId,
    projectId: task.projectId,
    data: structuredClone(task.data),
    scheduledTime: task.scheduledTime,
    dispatchDeadlineSeconds: task.dispatchDeadlineSeconds,
    headers: sanitizeFunctionsTaskHeaders(task.headers),
  };
  if (task.uri !== undefined) normalized.uri = task.uri;
  return normalized;
}

export function normalizeFunctionsSnapshot(raw: unknown): FunctionsSnapshot | undefined {
  if (!isFunctionsSnapshot(raw)) return undefined;
  const taskQueues: Array<[string, FunctionsTaskQueueSnapshot]> = [];
  for (const [queueKey, queue] of raw.taskQueues) {
    const tasksById = new Map<string, FunctionsTaskSnapshot>();
    const seenIds = new Set<string>(queue.seenIds);
    for (const task of queue.tasks) {
      seenIds.add(task.id);
      tasksById.set(task.id, normalizeFunctionsTask(task));
    }
    const sortedSeenIds = [...seenIds].sort(compareText);
    const sortedTasks = [...tasksById.values()].sort((left, right) =>
      compareText(left.id, right.id),
    );
    if (sortedSeenIds.length > 0 || sortedTasks.length > 0) {
      taskQueues.push([queueKey, { seenIds: sortedSeenIds, tasks: sortedTasks }]);
    }
  }
  taskQueues.sort((left, right) => compareText(left[0], right[0]));
  const executions = raw.executions
    .slice(-MAX_FUNCTIONS_EXECUTIONS)
    .map((entry) => structuredClone(entry));
  const candidate: FunctionsSnapshot = { version: 1, taskQueues, executions };
  if (!hasFunctionsSnapshotData(candidate)) return undefined;
  return candidate;
}

/** Pure read of the sandbox's retained Cloud Functions state (task queues + executions). */
export function captureFunctions(sandbox: LocalSandbox): FunctionsSnapshot | undefined {
  if (!isSandboxImpl(sandbox)) return undefined;
  const registered = sandbox.getServiceRegistry().get('functions');
  if (registered !== undefined) return normalizeFunctionsSnapshot(registered.snapshot());
  const pending = pendingServiceSnapshot(sandbox, 'functions');
  const historyOnly = readFunctionsSnapshot(sandbox);
  if (pending !== undefined && isFunctionsSnapshot(pending)) {
    const mergedExecutions = [
      ...pending.executions,
      ...(historyOnly?.executions ?? []),
    ].slice(-MAX_FUNCTIONS_EXECUTIONS);
    return normalizeFunctionsSnapshot({
      version: 1,
      taskQueues: pending.taskQueues,
      executions: mergedExecutions,
    });
  }
  return historyOnly === undefined ? undefined : normalizeFunctionsSnapshot(historyOnly);
}

/** Replace or clear the sandbox's retained Cloud Functions task queues and execution records. */
export function applyFunctions(
  sandbox: LocalSandbox,
  captured: FunctionsSnapshot | undefined,
): void {
  const normalized = normalizeFunctionsSnapshot(captured);
  if (normalized === undefined) {
    if (!isSandboxImpl(sandbox)) return;
    const registered = sandbox.getServiceRegistry().get('functions');
    if (registered !== undefined) {
      registered.reset?.();
      return;
    }
    if (
      hasPendingService(sandbox, 'functions') ||
      readFunctionsSnapshot(sandbox) !== undefined
    ) {
      getFunctionsStore(sandbox).reset();
    }
    return;
  }
  const store = getFunctionsStore(sandbox);
  store.reset();
  store.restore(structuredClone(normalized));
}
