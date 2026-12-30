/**
 * Cross-service state diff walkers for the five sibling services:
 * Messaging, Crashlytics, App Check, AI Logic (scripted), and Cloud Functions.
 *
 * Extracted from `state-diff.ts` so every module stays focused and well under
 * the 600-line ceiling while keeping `diff` and `promote` on one shared walk.
 */
import { MAX_CRASHLYTICS_LOGS, MAX_CRASHLYTICS_REPORTS } from '../../crashlytics/broker-query.js';
import type { CrashlyticsAppState, CrashlyticsReport } from '../../crashlytics/types.js';
import type { FunctionsTaskQueueSnapshot, FunctionsTaskSnapshot } from '../../functions/persistence.js';
import type { AppCheckTokenRecord } from '../internal/app-check-observability.js';
import { isRawJwtLike } from '../internal/app-check-observability.js';
import type { FullSandboxState, SandboxService } from '../full-state.js';
import type { BranchDivergence } from './state-diff.js';

export interface DiffHelpers {
  divergenceAt: (
    service: SandboxService,
    path: string,
    field: string | undefined,
    before: unknown,
    after: unknown,
  ) => BranchDivergence;
  walkDocument: (
    service: SandboxService,
    path: string,
    before: unknown,
    after: unknown,
    out: BranchDivergence[],
  ) => void;
  jsonEqual: (left: unknown, right: unknown) => boolean;
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Deterministic non-reversible diff key when a consumed App Check entry resembles a raw JWT. */
export function consumedTokenDiffKey(tokenId: string): string {
  if (!isRawJwtLike(tokenId)) return tokenId;
  let hash = 2166136261;
  for (let i = 0; i < tokenId.length; i += 1) {
    hash ^= tokenId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `redacted-jwt:${(hash >>> 0).toString(16).padStart(8, '0')}:${tokenId.length}`;
}

function compareAppCheckRecords(left: AppCheckTokenRecord, right: AppCheckTokenRecord): number {
  return (
    compareText(left.appId, right.appId) ||
    compareText(left.jti, right.jti) ||
    left.iat - right.iat ||
    left.exp - right.exp ||
    compareText(left.issuedBy, right.issuedBy) ||
    Number(left.limitedUse) - Number(right.limitedUse) ||
    compareText(left.projectId, right.projectId)
  );
}

/** Deterministically key App Check metadata records (`<appId>/<jti>`, disambiguating collisions). */
export function keyedAppCheckTokens(
  records: readonly AppCheckTokenRecord[] | undefined,
): Map<string, AppCheckTokenRecord> {
  const out = new Map<string, AppCheckTokenRecord>();
  if (records === undefined || records.length === 0) return out;
  const sorted = [...records].sort(compareAppCheckRecords);
  const seenCounts = new Map<string, number>();
  for (const record of sorted) {
    const base = `${record.appId || 'default'}/${record.jti}`;
    const count = (seenCounts.get(base) ?? 0) + 1;
    seenCounts.set(base, count);
    const key = count === 1 ? base : `${base}#${count}`;
    out.set(key, record);
  }
  return out;
}

/** Messaging token records (`tokens/<token>`) and topic memberships (`topics/<topic>`, field `<token>`). */
export function diffMessaging(
  before: FullSandboxState,
  after: FullSandboxState,
  helpers: DiffHelpers,
): BranchDivergence[] {
  const out: BranchDivergence[] = [];
  const beforeTokens = new Map(before.messaging?.tokens ?? []);
  const afterTokens = new Map(after.messaging?.tokens ?? []);
  for (const token of [...new Set([...beforeTokens.keys(), ...afterTokens.keys()])].sort()) {
    const beforeRec = beforeTokens.get(token);
    const afterRec = afterTokens.get(token);
    if (beforeRec === undefined || afterRec === undefined) {
      out.push(helpers.divergenceAt('messaging', `tokens/${token}`, undefined, beforeRec, afterRec));
      continue;
    }
    helpers.walkDocument('messaging', `tokens/${token}`, beforeRec, afterRec, out);
  }
  const toTopicSets = (state: FullSandboxState): Map<string, Set<string>> => {
    const map = new Map<string, Set<string>>();
    for (const [topic, members] of state.messaging?.topics ?? []) {
      if (members.length > 0) map.set(topic, new Set(members));
    }
    return map;
  };
  const beforeTopics = toTopicSets(before);
  const afterTopics = toTopicSets(after);
  for (const topic of [...new Set([...beforeTopics.keys(), ...afterTopics.keys()])].sort()) {
    const beforeSet = beforeTopics.get(topic) ?? new Set<string>();
    const afterSet = afterTopics.get(topic) ?? new Set<string>();
    for (const token of [...new Set([...beforeSet, ...afterSet])].sort()) {
      const wasSubscribed = beforeSet.has(token);
      const isSubscribed = afterSet.has(token);
      if (wasSubscribed === isSubscribed) continue;
      out.push(helpers.divergenceAt('messaging', `topics/${topic}`, token, wasSubscribed, isSubscribed));
    }
  }
  return out;
}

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

function diffCrashlyticsReports(
  appId: string,
  bucket: 'reports' | 'unsentReports',
  beforeList: readonly CrashlyticsReport[],
  afterList: readonly CrashlyticsReport[],
  helpers: DiffHelpers,
  out: BranchDivergence[],
): void {
  const beforeMap = new Map(beforeList.map((report) => [report.reportId, report]));
  const afterMap = new Map(afterList.map((report) => [report.reportId, report]));
  const ids = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort(compareText);
  for (const reportId of ids) {
    const beforeRep = beforeMap.get(reportId);
    const afterRep = afterMap.get(reportId);
    const path = `apps/${appId}/${bucket}/${reportId}`;
    if (beforeRep === undefined || afterRep === undefined) {
      out.push(helpers.divergenceAt('crashlytics', path, undefined, beforeRep, afterRep));
      continue;
    }
    helpers.walkDocument('crashlytics', path, beforeRep, afterRep, out);
  }
}

/** Per-app Crashlytics settings, custom keys, reports, unsent queues, and logs. */
export function diffCrashlytics(
  before: FullSandboxState,
  after: FullSandboxState,
  helpers: DiffHelpers,
): BranchDivergence[] {
  const out: BranchDivergence[] = [];
  const beforeReportsCap = before.crashlytics?.reportsCap ?? MAX_CRASHLYTICS_REPORTS;
  const afterReportsCap = after.crashlytics?.reportsCap ?? MAX_CRASHLYTICS_REPORTS;
  if (beforeReportsCap !== afterReportsCap) {
    out.push(
      helpers.divergenceAt('crashlytics', 'retention', 'reportsCap', beforeReportsCap, afterReportsCap),
    );
  }
  const beforeLogsCap = before.crashlytics?.logsCap ?? MAX_CRASHLYTICS_LOGS;
  const afterLogsCap = after.crashlytics?.logsCap ?? MAX_CRASHLYTICS_LOGS;
  if (beforeLogsCap !== afterLogsCap) {
    out.push(
      helpers.divergenceAt('crashlytics', 'retention', 'logsCap', beforeLogsCap, afterLogsCap),
    );
  }
  const beforeApps = new Map(before.crashlytics?.apps ?? []);
  const afterApps = new Map(after.crashlytics?.apps ?? []);
  const appIds = [...new Set([...beforeApps.keys(), ...afterApps.keys()])].sort(compareText);

  const scalarFields: ReadonlyArray<
    'collectionEnabled' | 'userId' | 'appVersion' | 'region' | 'didCrashOnPreviousExecution'
  > = ['collectionEnabled', 'userId', 'appVersion', 'region', 'didCrashOnPreviousExecution'];

  for (const appId of appIds) {
    const beforeApp = beforeApps.get(appId) ?? emptyCrashlyticsAppState();
    const afterApp = afterApps.get(appId) ?? emptyCrashlyticsAppState();
    const appPath = `apps/${appId}`;

    for (const field of scalarFields) {
      if (beforeApp[field] === afterApp[field]) continue;
      out.push(helpers.divergenceAt('crashlytics', appPath, field, beforeApp[field], afterApp[field]));
    }

    const customKeys = [
      ...new Set([...Object.keys(beforeApp.customKeys), ...Object.keys(afterApp.customKeys)]),
    ].sort(compareText);
    for (const key of customKeys) {
      let beforeValue: string | number | boolean | undefined;
      if (Object.hasOwn(beforeApp.customKeys, key)) {
        beforeValue = beforeApp.customKeys[key];
      }
      let afterValue: string | number | boolean | undefined;
      if (Object.hasOwn(afterApp.customKeys, key)) {
        afterValue = afterApp.customKeys[key];
      }
      if (beforeValue === afterValue) continue;
      out.push(
        helpers.divergenceAt(
          'crashlytics',
          appPath,
          `customKeys.${key}`,
          beforeValue,
          afterValue,
        ),
      );
    }

    diffCrashlyticsReports(appId, 'reports', beforeApp.reports, afterApp.reports, helpers, out);
    diffCrashlyticsReports(
      appId,
      'unsentReports',
      beforeApp.unsentReports,
      afterApp.unsentReports,
      helpers,
      out,
    );

    if (!helpers.jsonEqual(beforeApp.logs, afterApp.logs)) {
      helpers.walkDocument('crashlytics', `apps/${appId}/logs`, beforeApp.logs, afterApp.logs, out);
    }
  }
  return out;
}

/** App Check consumed limited-use token IDs (`consumed/<key>`) and metadata-only token records (`tokens/<appId>/<jti>`). */
export function diffAppCheck(
  before: FullSandboxState,
  after: FullSandboxState,
  helpers: DiffHelpers,
): BranchDivergence[] {
  const out: BranchDivergence[] = [];
  const beforeConsumed = new Set(
    (before['app-check']?.consumedTokens ?? []).map(consumedTokenDiffKey),
  );
  const afterConsumed = new Set(
    (after['app-check']?.consumedTokens ?? []).map(consumedTokenDiffKey),
  );
  for (const key of [...new Set([...beforeConsumed, ...afterConsumed])].sort(compareText)) {
    const wasConsumed = beforeConsumed.has(key);
    const isConsumed = afterConsumed.has(key);
    if (wasConsumed === isConsumed) continue;
    out.push(helpers.divergenceAt('app-check', `consumed/${key}`, undefined, wasConsumed, isConsumed));
  }

  const beforeTokens = keyedAppCheckTokens(before['app-check']?.tokens);
  const afterTokens = keyedAppCheckTokens(after['app-check']?.tokens);
  for (const key of [...new Set([...beforeTokens.keys(), ...afterTokens.keys()])].sort(compareText)) {
    const beforeRec = beforeTokens.get(key);
    const afterRec = afterTokens.get(key);
    if (beforeRec === undefined || afterRec === undefined) {
      out.push(helpers.divergenceAt('app-check', `tokens/${key}`, undefined, beforeRec, afterRec));
      continue;
    }
    helpers.walkDocument('app-check', `tokens/${key}`, beforeRec, afterRec, out);
  }
  return out;
}

/** AI Logic deterministic scripted queue entries (`scripts/<index>`). */
export function diffAi(
  before: FullSandboxState,
  after: FullSandboxState,
  helpers: DiffHelpers,
): BranchDivergence[] {
  const out: BranchDivergence[] = [];
  const beforeSlots = before.ai?.scripts ?? [];
  const afterSlots = after.ai?.scripts ?? [];
  const count = Math.max(beforeSlots.length, afterSlots.length);
  for (let index = 0; index < count; index += 1) {
    const beforeSlot = beforeSlots[index];
    const afterSlot = afterSlots[index];
    const path = `scripts/${index}`;
    if (beforeSlot === undefined || afterSlot === undefined) {
      out.push(helpers.divergenceAt('ai', path, undefined, beforeSlot, afterSlot));
      continue;
    }
    helpers.walkDocument('ai', path, beforeSlot, afterSlot, out);
  }
  return out;
}

function emptyTaskQueue(): FunctionsTaskQueueSnapshot {
  return { seenIds: [], tasks: [] };
}

/** Cloud Functions task queues (`taskQueues/<queue>/tasks/<id>`, `seenIds`) and execution records (`executions/<index>`). */
export function diffFunctions(
  before: FullSandboxState,
  after: FullSandboxState,
  helpers: DiffHelpers,
): BranchDivergence[] {
  const out: BranchDivergence[] = [];
  const beforeQueues = new Map(before.functions?.taskQueues ?? []);
  const afterQueues = new Map(after.functions?.taskQueues ?? []);
  const queueKeys = [...new Set([...beforeQueues.keys(), ...afterQueues.keys()])].sort(compareText);

  for (const queueKey of queueKeys) {
    const beforeQueue = beforeQueues.get(queueKey) ?? emptyTaskQueue();
    const afterQueue = afterQueues.get(queueKey) ?? emptyTaskQueue();
    const beforeTasks = new Map<string, FunctionsTaskSnapshot>(
      beforeQueue.tasks.map((task) => [task.id, task]),
    );
    const afterTasks = new Map<string, FunctionsTaskSnapshot>(
      afterQueue.tasks.map((task) => [task.id, task]),
    );
    const taskIds = [...new Set([...beforeTasks.keys(), ...afterTasks.keys()])].sort(compareText);
    for (const taskId of taskIds) {
      const beforeTask = beforeTasks.get(taskId);
      const afterTask = afterTasks.get(taskId);
      const path = `taskQueues/${queueKey}/tasks/${taskId}`;
      if (beforeTask === undefined || afterTask === undefined) {
        out.push(helpers.divergenceAt('functions', path, undefined, beforeTask, afterTask));
        continue;
      }
      helpers.walkDocument('functions', path, beforeTask, afterTask, out);
    }

    const beforeSeen = new Set(beforeQueue.seenIds);
    const afterSeen = new Set(afterQueue.seenIds);
    for (const seenId of [...new Set([...beforeSeen, ...afterSeen])].sort(compareText)) {
      const wasSeen = beforeSeen.has(seenId);
      const isSeen = afterSeen.has(seenId);
      if (wasSeen === isSeen) continue;
      out.push(
        helpers.divergenceAt(
          'functions',
          `taskQueues/${queueKey}/seenIds`,
          seenId,
          wasSeen,
          isSeen,
        ),
      );
    }
  }

  const beforeExecutions = before.functions?.executions ?? [];
  const afterExecutions = after.functions?.executions ?? [];
  const execCount = Math.max(beforeExecutions.length, afterExecutions.length);
  for (let index = 0; index < execCount; index += 1) {
    const beforeExec = beforeExecutions[index];
    const afterExec = afterExecutions[index];
    const path = `executions/${index}`;
    if (beforeExec === undefined || afterExec === undefined) {
      out.push(helpers.divergenceAt('functions', path, undefined, beforeExec, afterExec));
      continue;
    }
    helpers.walkDocument('functions', path, beforeExec, afterExec, out);
  }
  return out;
}
