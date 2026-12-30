/**
 * Delta-promotion handlers for the five sibling services: Messaging,
 * Crashlytics, App Check, AI Logic (scripted), and Cloud Functions.
 *
 * Each handler lands only the divergences the branch produced relative to its
 * forked `base`, preserving concurrent untouched state on `target`.
 */
import { MAX_AI_SCRIPT_ENTRIES, type SerializedAiScriptSlot } from '../../ai/persistence.js';
import { MAX_CRASHLYTICS_LOGS, MAX_CRASHLYTICS_REPORTS } from '../../crashlytics/broker.js';
import { hasCrashlyticsAppStateData } from '../../crashlytics/persistence.js';
import type { CrashlyticsAppState, CrashlyticsReport } from '../../crashlytics/types.js';
import {
  MAX_FUNCTIONS_EXECUTIONS,
  type FunctionsExecutionSnapshot,
  type FunctionsTaskQueueSnapshot,
  type FunctionsTaskSnapshot,
} from '../../functions/persistence.js';
import {
  applyAi,
  applyAppCheck,
  applyCrashlytics,
  applyFunctions,
  applyMessaging,
  captureAi,
  captureAppCheck,
  captureCrashlytics,
  captureFunctions,
  captureMessaging,
  type FullSandboxState,
} from '../full-state.js';
import { MAX_APP_CHECK_TOKEN_RECORDS } from '../internal/app-check-observability.js';
import type { LocalSandbox } from '../types/service.js';
import type { BranchDivergence } from './state-diff.js';
import { consumedTokenDiffKey, keyedAppCheckTokens } from './state-diff-services.js';

function emptyCrashlyticsAppState(): CrashlyticsAppState {
  return {
    collectionEnabled: true,
    userId: null,
    customKeys: {},
    appVersion: null,
    region: null,
    didCrashOnPreviousExecution: false,
    logs: [],
    reports: [],
    unsentReports: [],
  };
}

/** Land the Messaging token records and topic subscription changes the branch made. */
export function promoteMessaging(
  target: LocalSandbox,
  next: FullSandboxState,
  divergences: readonly BranchDivergence[],
): void {
  if (divergences.length === 0) return;
  const current = captureMessaging(target);
  const tokenMap = new Map(current?.tokens ?? []);
  const topicMap = new Map<string, Set<string>>();
  for (const [topic, members] of current?.topics ?? []) {
    topicMap.set(topic, new Set(members));
  }
  const nextTokens = new Map(next.messaging?.tokens ?? []);
  const handledTokens = new Set<string>();
  for (const divergence of divergences) {
    if (divergence.path.startsWith('tokens/')) {
      const token = divergence.path.slice('tokens/'.length);
      if (handledTokens.has(token)) continue;
      handledTokens.add(token);
      const nextRecord = nextTokens.get(token);
      if (nextRecord === undefined) tokenMap.delete(token);
      else tokenMap.set(token, structuredClone(nextRecord));
      continue;
    }
    if (divergence.path.startsWith('topics/') && divergence.field !== undefined) {
      const topic = divergence.path.slice('topics/'.length);
      const token = divergence.field;
      let members = topicMap.get(topic);
      if (divergence.after === true) {
        if (members === undefined) {
          members = new Set();
          topicMap.set(topic, members);
        }
        members.add(token);
      } else if (members !== undefined) {
        members.delete(token);
        if (members.size === 0) topicMap.delete(topic);
      }
    }
  }
  applyMessaging(target, {
    version: 1,
    tokens: [...tokenMap],
    topics: [...topicMap].map(([topic, set]) => [topic, [...set]]),
  });
}

function upsertOrRemoveReport(
  list: CrashlyticsReport[],
  reportId: string,
  baseExisted: boolean,
  nextReport: CrashlyticsReport | undefined,
  allocateReportId: () => string,
  reportsCap: number,
): void {
  const existingIndex = list.findIndex((entry) => entry.reportId === reportId);
  if (nextReport === undefined) {
    if (existingIndex !== -1) list.splice(existingIndex, 1);
    return;
  }
  const cloned = structuredClone(nextReport);
  if (existingIndex !== -1) {
    if (!baseExisted) {
      // Branch and target independently minted the same sequence reportId after fork;
      // preserve target's concurrent report and assign a fresh id to the promoted report.
      cloned.reportId = allocateReportId();
      list.push(cloned);
      while (list.length > reportsCap) {
        list.shift();
      }
      return;
    }
    list[existingIndex] = cloned;
  } else {
    list.push(cloned);
    while (list.length > reportsCap) {
      list.shift();
    }
  }
}

function maxCrashSequenceInApps(apps: Iterable<CrashlyticsAppState>): number {
  let maxSeq = 0;
  for (const app of apps) {
    for (const report of [...app.reports, ...app.unsentReports]) {
      const match = /^crash-(\d+)$/.exec(report.reportId);
      if (match !== null) {
        const parsed = Number(match[1]);
        if (Number.isSafeInteger(parsed) && parsed > maxSeq) maxSeq = parsed;
      }
    }
  }
  return maxSeq;
}

/** Delta-promote per-app Crashlytics settings, custom keys, reports, unsent queues, and logs. */
export function promoteCrashlytics(
  target: LocalSandbox,
  base: FullSandboxState,
  next: FullSandboxState,
  divergences: readonly BranchDivergence[],
): void {
  if (divergences.length === 0) return;
  const current = captureCrashlytics(target);
  const mergedApps = new Map<string, CrashlyticsAppState>();
  for (const [appId, appState] of current?.apps ?? []) {
    mergedApps.set(appId, structuredClone(appState));
  }
  const baseApps = new Map(base.crashlytics?.apps ?? []);
  const nextApps = new Map(next.crashlytics?.apps ?? []);
  let allocatedSequence = Math.max(
    current?.nextSequence ?? 1,
    next.crashlytics?.nextSequence ?? 1,
    maxCrashSequenceInApps(mergedApps.values()) + 1,
    maxCrashSequenceInApps(nextApps.values()) + 1,
  );
  const allocateReportId = (): string => `crash-${allocatedSequence++}`;
  const handledReports = new Set<string>();
  const handledLogs = new Set<string>();

  const ensureApp = (appId: string): CrashlyticsAppState => {
    let app = mergedApps.get(appId);
    if (app === undefined) {
      app = emptyCrashlyticsAppState();
      mergedApps.set(appId, app);
    }
    return app;
  };

  let reportsCap = current?.reportsCap;
  let logsCap = current?.logsCap;
  for (const divergence of divergences) {
    if (divergence.path !== 'retention') continue;
    if (divergence.field === 'reportsCap') reportsCap = next.crashlytics?.reportsCap;
    else if (divergence.field === 'logsCap') logsCap = next.crashlytics?.logsCap;
  }
  const effectiveReportsCap = reportsCap ?? MAX_CRASHLYTICS_REPORTS;

  for (const divergence of divergences) {
    if (!divergence.path.startsWith('apps/')) continue;
    const reportsSplit = divergence.path.lastIndexOf('/reports/');
    if (reportsSplit !== -1) {
      const appId = divergence.path.slice('apps/'.length, reportsSplit);
      const reportId = divergence.path.slice(reportsSplit + '/reports/'.length);
      const key = `${appId}\0reports\0${reportId}`;
      if (handledReports.has(key)) continue;
      handledReports.add(key);
      const baseExisted =
        baseApps.get(appId)?.reports.some((r) => r.reportId === reportId) === true;
      const nextReport = nextApps.get(appId)?.reports.find((r) => r.reportId === reportId);
      upsertOrRemoveReport(
        ensureApp(appId).reports,
        reportId,
        baseExisted,
        nextReport,
        allocateReportId,
        effectiveReportsCap,
      );
      continue;
    }
    const unsentSplit = divergence.path.lastIndexOf('/unsentReports/');
    if (unsentSplit !== -1) {
      const appId = divergence.path.slice('apps/'.length, unsentSplit);
      const reportId = divergence.path.slice(unsentSplit + '/unsentReports/'.length);
      const key = `${appId}\0unsent\0${reportId}`;
      if (handledReports.has(key)) continue;
      handledReports.add(key);
      const baseExisted =
        baseApps.get(appId)?.unsentReports.some((r) => r.reportId === reportId) === true;
      const nextReport = nextApps.get(appId)?.unsentReports.find((r) => r.reportId === reportId);
      upsertOrRemoveReport(
        ensureApp(appId).unsentReports,
        reportId,
        baseExisted,
        nextReport,
        allocateReportId,
        effectiveReportsCap,
      );
      continue;
    }
    if (divergence.path.endsWith('/logs')) {
      const appId = divergence.path.slice('apps/'.length, -'/logs'.length);
      if (handledLogs.has(appId)) continue;
      handledLogs.add(appId);
      ensureApp(appId).logs = structuredClone(nextApps.get(appId)?.logs ?? []);
      continue;
    }
    const appId = divergence.path.slice('apps/'.length);
    const field = divergence.field;
    if (field === undefined) continue;
    const targetApp = ensureApp(appId);
    const nextApp = nextApps.get(appId) ?? emptyCrashlyticsAppState();
    if (field === 'collectionEnabled') targetApp.collectionEnabled = nextApp.collectionEnabled;
    else if (field === 'userId') targetApp.userId = nextApp.userId;
    else if (field === 'appVersion') targetApp.appVersion = nextApp.appVersion;
    else if (field === 'region') targetApp.region = nextApp.region;
    else if (field === 'didCrashOnPreviousExecution') {
      targetApp.didCrashOnPreviousExecution = nextApp.didCrashOnPreviousExecution;
    } else if (field.startsWith('customKeys.')) {
      const keyName = field.slice('customKeys.'.length);
      if (Object.hasOwn(nextApp.customKeys, keyName)) {
        Object.defineProperty(targetApp.customKeys, keyName, {
          value: nextApp.customKeys[keyName]!,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        delete targetApp.customKeys[keyName];
      }
    }
  }

  for (const [appId, appState] of [...mergedApps.entries()]) {
    if (!hasCrashlyticsAppStateData(appState)) mergedApps.delete(appId);
  }
  const nextSequence = Math.max(
    allocatedSequence,
    maxCrashSequenceInApps(mergedApps.values()) + 1,
  );
  const hasCustomCaps =
    (reportsCap !== undefined && reportsCap !== MAX_CRASHLYTICS_REPORTS) ||
    (logsCap !== undefined && logsCap !== MAX_CRASHLYTICS_LOGS);
  applyCrashlytics(
    target,
    mergedApps.size === 0 && !hasCustomCaps
      ? undefined
      : {
          version: 1,
          nextSequence,
          ...(reportsCap !== undefined ? { reportsCap } : {}),
          ...(logsCap !== undefined ? { logsCap } : {}),
          apps: [...mergedApps],
        },
  );
}

/** Delta-promote App Check consumed limited-use token IDs and metadata-only token records. */
export function promoteAppCheck(
  target: LocalSandbox,
  base: FullSandboxState,
  next: FullSandboxState,
  divergences: readonly BranchDivergence[],
): void {
  if (divergences.length === 0) return;
  const current = captureAppCheck(target);
  const consumed = new Set<string>(current?.consumedTokens ?? []);
  const rawByKey = new Map<string, Set<string>>();
  const indexRaw = (ids: readonly string[] | undefined): void => {
    for (const rawId of ids ?? []) {
      const key = consumedTokenDiffKey(rawId);
      let bucket = rawByKey.get(key);
      if (bucket === undefined) {
        bucket = new Set();
        rawByKey.set(key, bucket);
      }
      bucket.add(rawId);
    }
  };
  indexRaw(current?.consumedTokens);
  indexRaw(base['app-check']?.consumedTokens);
  indexRaw(next['app-check']?.consumedTokens);

  const nextTokensByKey = keyedAppCheckTokens(next['app-check']?.tokens);
  const currentTokensByKey = keyedAppCheckTokens(current?.tokens);
  const handledTokenKeys = new Set<string>();

  for (const divergence of divergences) {
    if (divergence.path.startsWith('consumed/')) {
      const diffKey = divergence.path.slice('consumed/'.length);
      const rawMatches = rawByKey.get(diffKey);
      if (divergence.after === true) {
        for (const rawId of next['app-check']?.consumedTokens ?? []) {
          if (consumedTokenDiffKey(rawId) === diffKey) consumed.add(rawId);
        }
      } else if (rawMatches !== undefined) {
        for (const rawId of rawMatches) consumed.delete(rawId);
      }
      continue;
    }
    if (divergence.path.startsWith('tokens/')) {
      const tokenKey = divergence.path.slice('tokens/'.length);
      if (handledTokenKeys.has(tokenKey)) continue;
      handledTokenKeys.add(tokenKey);
      const nextRec = nextTokensByKey.get(tokenKey);
      if (nextRec === undefined) currentTokensByKey.delete(tokenKey);
      else currentTokensByKey.set(tokenKey, { ...nextRec });
    }
  }

  const mergedTokens = [...currentTokensByKey.values()].slice(-MAX_APP_CHECK_TOKEN_RECORDS);
  if (consumed.size === 0 && mergedTokens.length === 0) {
    applyAppCheck(target, undefined);
    return;
  }
  applyAppCheck(
    target,
    mergedTokens.length > 0
      ? { consumedTokens: [...consumed], tokens: mergedTokens }
      : { consumedTokens: [...consumed] },
  );
}

function mergeOrderedAppendDelta<T>(
  baseLength: number,
  currentItems: readonly T[],
  nextItems: readonly T[],
  divergedIndices: ReadonlySet<number>,
): T[] {
  const retainedPrefix: T[] = [];
  const prefixCount = Math.min(baseLength, currentItems.length);
  for (let index = 0; index < prefixCount; index += 1) {
    if (!divergedIndices.has(index)) {
      retainedPrefix.push(structuredClone(currentItems[index]!));
      continue;
    }
    const replacement = nextItems[index];
    if (replacement !== undefined) {
      retainedPrefix.push(structuredClone(replacement));
    }
  }
  // Concurrent target appends after the fork point survive promotion.
  const concurrentTargetAppends = currentItems
    .slice(baseLength)
    .map((item) => structuredClone(item));
  const branchAppends: T[] = [];
  for (let index = baseLength; index < nextItems.length; index += 1) {
    if (divergedIndices.has(index)) {
      branchAppends.push(structuredClone(nextItems[index]!));
    }
  }
  return [...retainedPrefix, ...concurrentTargetAppends, ...branchAppends];
}

/** Delta-promote scripted AI Logic queue entries while preserving concurrent target scripts. */
export function promoteAi(
  target: LocalSandbox,
  base: FullSandboxState,
  next: FullSandboxState,
  divergences: readonly BranchDivergence[],
): void {
  if (divergences.length === 0) return;
  const divergedIndices = new Set<number>();
  for (const divergence of divergences) {
    if (!divergence.path.startsWith('scripts/')) continue;
    const index = Number(divergence.path.slice('scripts/'.length));
    if (Number.isInteger(index) && index >= 0) divergedIndices.add(index);
  }
  const currentSlots: SerializedAiScriptSlot[] = captureAi(target)?.scripts ?? [];
  const nextSlots: SerializedAiScriptSlot[] = next.ai?.scripts ?? [];
  const baseLen = base.ai?.scripts.length ?? 0;
  const merged = mergeOrderedAppendDelta(baseLen, currentSlots, nextSlots, divergedIndices).slice(
    0,
    MAX_AI_SCRIPT_ENTRIES,
  );
  applyAi(target, merged.length > 0 ? { version: 1, scripts: merged } : undefined);
}

/** Delta-promote Cloud Functions task queues and execution records. */
export function promoteFunctions(
  target: LocalSandbox,
  base: FullSandboxState,
  next: FullSandboxState,
  divergences: readonly BranchDivergence[],
): void {
  if (divergences.length === 0) return;
  const current = captureFunctions(target);
  const queues = new Map<
    string,
    { seenIds: Set<string>; tasksById: Map<string, FunctionsTaskSnapshot> }
  >();
  for (const [queueKey, queue] of current?.taskQueues ?? []) {
    queues.set(queueKey, {
      seenIds: new Set(queue.seenIds),
      tasksById: new Map(queue.tasks.map((task) => [task.id, structuredClone(task)])),
    });
  }
  const nextQueues = new Map(next.functions?.taskQueues ?? []);
  const handledTasks = new Set<string>();
  const divergedExecIndices = new Set<number>();

  const ensureQueue = (queueKey: string) => {
    let bucket = queues.get(queueKey);
    if (bucket === undefined) {
      bucket = { seenIds: new Set(), tasksById: new Map() };
      queues.set(queueKey, bucket);
    }
    return bucket;
  };

  for (const divergence of divergences) {
    if (divergence.path.startsWith('taskQueues/')) {
      const tasksSplit = divergence.path.lastIndexOf('/tasks/');
      if (tasksSplit !== -1) {
        const queueKey = divergence.path.slice('taskQueues/'.length, tasksSplit);
        const taskId = divergence.path.slice(tasksSplit + '/tasks/'.length);
        const key = `${queueKey}\0${taskId}`;
        if (handledTasks.has(key)) continue;
        handledTasks.add(key);
        const nextTask = nextQueues.get(queueKey)?.tasks.find((task) => task.id === taskId);
        const bucket = ensureQueue(queueKey);
        if (nextTask === undefined) {
          bucket.tasksById.delete(taskId);
        } else {
          bucket.tasksById.set(taskId, structuredClone(nextTask));
          bucket.seenIds.add(taskId);
        }
        continue;
      }
      if (divergence.path.endsWith('/seenIds') && divergence.field !== undefined) {
        const queueKey = divergence.path.slice('taskQueues/'.length, -'/seenIds'.length);
        const seenId = divergence.field;
        const bucket = ensureQueue(queueKey);
        if (divergence.after === true) bucket.seenIds.add(seenId);
        else bucket.seenIds.delete(seenId);
      }
      continue;
    }
    if (divergence.path.startsWith('executions/')) {
      const index = Number(divergence.path.slice('executions/'.length));
      if (Number.isInteger(index) && index >= 0) divergedExecIndices.add(index);
    }
  }

  const mergedQueues: Array<[string, FunctionsTaskQueueSnapshot]> = [];
  for (const [queueKey, bucket] of queues.entries()) {
    if (bucket.seenIds.size > 0 || bucket.tasksById.size > 0) {
      mergedQueues.push([
        queueKey,
        { seenIds: [...bucket.seenIds], tasks: [...bucket.tasksById.values()] },
      ]);
    }
  }

  let mergedExecutions: FunctionsExecutionSnapshot[] = structuredClone(current?.executions ?? []);
  if (divergedExecIndices.size > 0) {
    mergedExecutions = mergeOrderedAppendDelta(
      base.functions?.executions.length ?? 0,
      current?.executions ?? [],
      next.functions?.executions ?? [],
      divergedExecIndices,
    ).slice(-MAX_FUNCTIONS_EXECUTIONS);
  }

  if (mergedQueues.length === 0 && mergedExecutions.length === 0) {
    applyFunctions(target, undefined);
    return;
  }
  applyFunctions(target, {
    version: 1,
    taskQueues: mergedQueues,
    executions: mergedExecutions,
  });
}
