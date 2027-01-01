/**
 * Per-sandbox in-memory Crashlytics broker shared across Web (`pyric/crashlytics`),
 * the SharedWorker / `HostedRuntime` host (`host-crashlytics.ts`), and native
 * Android / iOS / Flutter Crashlytics SDKs over the `crashlytics.*` wire contract.
 */
import { getClock } from '../sandbox/clock.js';
import type { Sandbox } from '../sandbox/types/service.js';
import { emitCrashlyticsEvent } from './broker-events.js';
import {
  clampRetentionCap,
  MAX_CRASHLYTICS_LOGS,
  MAX_CRASHLYTICS_REPORTS,
  MAX_CRASHLYTICS_RETENTION_CAP,
  trimRingBuffer,
} from './broker-query.js';
import {
  applyCrashlyticsCustomKeys,
  buildCrashlyticsReport,
  clearAllMutableApps,
  clearMutableAppState,
  cloneAppState,
  createEmptyAppState,
  findUnsentReport,
  pushRing,
  restoreMutableAppState,
  sanitizePlainRecord,
  summarizeCrashlyticsApp,
  type MutableAppCrashlyticsState,
} from './broker-summary.js';
import { isCrashlyticsSnapshot } from './persistence.js';
import {
  mergeCrashlyticsSymbolMaps,
  symbolicateCrashlyticsReport,
  symbolicateCrashlyticsStack,
  type CrashlyticsSymbolMapsInput,
} from './symbolicate.js';
import type {
  CrashlyticsAppState,
  CrashlyticsAppSummary,
  CrashlyticsCheckForUnsentReportsResult,
  CrashlyticsClearResult,
  CrashlyticsClearScope,
  CrashlyticsDeleteUnsentReportsResult,
  CrashlyticsFlushResult,
  CrashlyticsLogEntry,
  CrashlyticsLogInput,
  CrashlyticsLogResult,
  CrashlyticsRecordErrorInput,
  CrashlyticsRecordErrorResult,
  CrashlyticsRetentionConfig,
  CrashlyticsRetentionInput,
  CrashlyticsSendUnsentReportsResult,
  CrashlyticsSetCollectionEnabledResult,
  CrashlyticsSetRetentionResult,
  CrashlyticsSnapshot,
  PlainCrashlyticsValue,
} from './types.js';

export const DEFAULT_CRASHLYTICS_APP_ID = 'default';
export {
  MAX_CRASHLYTICS_LOGS,
  MAX_CRASHLYTICS_REPORTS,
  MAX_CRASHLYTICS_RETENTION_CAP,
  MIN_CRASHLYTICS_RETENTION_CAP,
} from './broker-query.js';

function resolveAppKey(appId: string | undefined): string {
  if (typeof appId === 'string' && appId.trim().length > 0) {
    return appId.trim();
  }
  return DEFAULT_CRASHLYTICS_APP_ID;
}

export { isCrashlyticsSnapshot } from './persistence.js';

/**
 * In-memory Crashlytics broker managing per-app error reports, unsent report
 * queues, log ring buffers, custom keys, user identifiers, and collection gates.
 */
export class CrashlyticsBroker {
  private readonly apps = new Map<string, MutableAppCrashlyticsState>();
  private readonly symbolMapsByApp = new Map<string, CrashlyticsSymbolMapsInput>();
  private readonly listeners = new Set<() => void>();
  private readonly sandbox?: Sandbox;
  private readonly now: () => number;
  private nextSequence = 1;
  private reportsCap = MAX_CRASHLYTICS_REPORTS;
  private logsCap = MAX_CRASHLYTICS_LOGS;

  constructor(
    options: {
      sandbox?: Sandbox;
      now?: () => number;
      reportsCap?: number;
      logsCap?: number;
    } = {},
  ) {
    this.sandbox = options.sandbox;
    if (options.now !== undefined) {
      this.now = options.now;
    } else if (options.sandbox !== undefined) {
      const targetSandbox = options.sandbox;
      this.now = () => getClock(targetSandbox).now();
    } else {
      this.now = () => Date.now();
    }
    this.reportsCap = clampRetentionCap(options.reportsCap, MAX_CRASHLYTICS_REPORTS);
    this.logsCap = clampRetentionCap(options.logsCap, MAX_CRASHLYTICS_LOGS);
  }

  getRetention(): CrashlyticsRetentionConfig {
    return {
      reportsCap: this.reportsCap,
      logsCap: this.logsCap,
      maxCap: MAX_CRASHLYTICS_RETENTION_CAP,
      defaultReportsCap: MAX_CRASHLYTICS_REPORTS,
      defaultLogsCap: MAX_CRASHLYTICS_LOGS,
    };
  }

  setRetention(input: CrashlyticsRetentionInput): CrashlyticsSetRetentionResult {
    const nextReportsCap =
      input.reportsCap !== undefined
        ? clampRetentionCap(input.reportsCap, this.reportsCap)
        : this.reportsCap;
    const nextLogsCap =
      input.logsCap !== undefined
        ? clampRetentionCap(input.logsCap, this.logsCap)
        : this.logsCap;
    const capsChanged =
      nextReportsCap !== this.reportsCap || nextLogsCap !== this.logsCap;
    this.reportsCap = nextReportsCap;
    this.logsCap = nextLogsCap;

    let trimmedReports = 0;
    let trimmedUnsentReports = 0;
    let trimmedLogs = 0;
    for (const state of this.apps.values()) {
      const droppedReports = trimRingBuffer(state.reports, this.reportsCap);
      const droppedUnsent = trimRingBuffer(state.unsentReports, this.reportsCap);
      const droppedLogs = trimRingBuffer(state.logs, this.logsCap);
      state.evictedReports += droppedReports;
      state.evictedUnsentReports += droppedUnsent;
      state.evictedLogs += droppedLogs;
      trimmedReports += droppedReports;
      trimmedUnsentReports += droppedUnsent;
      trimmedLogs += droppedLogs;
    }

    const changed =
      capsChanged || trimmedReports > 0 || trimmedUnsentReports > 0 || trimmedLogs > 0;
    if (changed) {
      this.notify();
      emitCrashlyticsEvent(this.sandbox, 'retention_updated', '*', {
        reportsCap: this.reportsCap,
        logsCap: this.logsCap,
        trimmedReports,
        trimmedUnsentReports,
        trimmedLogs,
      });
    }
    return {
      ...this.getRetention(),
      trimmedReports,
      trimmedUnsentReports,
      trimmedLogs,
      changed,
    };
  }

  private stateFor(appId: string | undefined): { key: string; state: MutableAppCrashlyticsState } {
    const key = resolveAppKey(appId);
    let existing = this.apps.get(key);
    if (existing === undefined) {
      existing = createEmptyAppState();
      this.apps.set(key, existing);
    }
    return { key, state: existing };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  log(input: CrashlyticsLogInput): CrashlyticsLogResult {
    let timestampMs = this.now();
    if (typeof input.timestampMs === 'number' && Number.isFinite(input.timestampMs)) {
      timestampMs = input.timestampMs;
    }
    const entry: CrashlyticsLogEntry = {
      message: input.message,
      timestampMs,
    };
    if (input.attributes !== undefined) {
      entry.attributes = sanitizePlainRecord(input.attributes);
    }
    if (input.reportId !== undefined) {
      const key = resolveAppKey(input.appId);
      const target = findUnsentReport(this.apps.get(key), input.reportId);
      if (target === undefined) {
        return { logged: false, logCount: 0 };
      }
      pushRing(target.breadcrumbs, entry, this.logsCap);
      this.notify();
      emitCrashlyticsEvent(this.sandbox, 'log_recorded', key, {
        message: input.message,
        reportId: input.reportId,
      });
      return { logged: true, logCount: target.breadcrumbs.length };
    }
    const { key, state } = this.stateFor(input.appId);
    state.evictedLogs += pushRing(state.logs, entry, this.logsCap);
    this.notify();
    emitCrashlyticsEvent(this.sandbox, 'log_recorded', key, { message: input.message });
    return { logged: true, logCount: state.logs.length };
  }

  recordError(input: CrashlyticsRecordErrorInput): CrashlyticsRecordErrorResult {
    const { key, state } = this.stateFor(input.appId);
    if (typeof input.appVersion === 'string' && input.appVersion.length > 0) {
      state.appVersion = input.appVersion;
    }
    if (typeof input.region === 'string' && input.region.length > 0) {
      state.region = input.region;
    }

    const reportId = `crash-${this.nextSequence}`;
    this.nextSequence += 1;
    const { report: built, queueAsUnsent } = buildCrashlyticsReport(
      key,
      reportId,
      state,
      input,
      this.now(),
    );
    const inputMaps: CrashlyticsSymbolMapsInput = {
      sourceMap: input.sourceMap,
      proguardMapping: input.proguardMapping,
      dsymMap: input.dsymMap,
    };
    const effectiveMaps = mergeCrashlyticsSymbolMaps(this.symbolMapsByApp.get(key), inputMaps);
    const report = symbolicateCrashlyticsReport(built, effectiveMaps);
    if (report.fatal) {
      state.didCrashOnPreviousExecution = true;
    }
    if (queueAsUnsent) {
      state.evictedUnsentReports += pushRing(state.unsentReports, report, this.reportsCap);
    } else {
      state.evictedReports += pushRing(state.reports, report, this.reportsCap);
    }
    this.notify();
    emitCrashlyticsEvent(this.sandbox, 'error_recorded', key, {
      reportId,
      name: report.name,
      message: report.message,
      fatal: report.fatal,
      sdkPlatform: report.sdkPlatform,
      appVersion: report.appVersion,
      deferred: queueAsUnsent,
    });
    return { reportId, queued: true, flushed: false };
  }

  flush(appId?: string): CrashlyticsFlushResult {
    const key = resolveAppKey(appId);
    const state = this.apps.get(key);
    if (state === undefined) {
      return { flushedCount: 0 };
    }
    let flushedCount = 0;
    for (const report of state.reports) {
      if (!report.flushed) {
        report.flushed = true;
        flushedCount += 1;
      }
    }
    if (flushedCount > 0) {
      this.notify();
      emitCrashlyticsEvent(this.sandbox, 'reports_flushed', key, { flushedCount });
    }
    return { flushedCount };
  }

  setUserId(appId: string | undefined, userId: string, reportId?: string): null {
    if (reportId !== undefined) {
      const key = resolveAppKey(appId);
      const target = findUnsentReport(this.apps.get(key), reportId);
      if (target === undefined) {
        return null;
      }
      target.userId = userId;
      this.notify();
      emitCrashlyticsEvent(this.sandbox, 'user_id_set', key, { userId, reportId });
      return null;
    }
    const { key, state } = this.stateFor(appId);
    state.userId = userId;
    this.notify();
    emitCrashlyticsEvent(this.sandbox, 'user_id_set', key, { userId });
    return null;
  }

  setCustomKeys(
    appId: string | undefined,
    keys: Record<string, PlainCrashlyticsValue>,
    reportId?: string,
  ): null {
    if (reportId !== undefined) {
      const key = resolveAppKey(appId);
      const target = findUnsentReport(this.apps.get(key), reportId);
      if (target === undefined) {
        return null;
      }
      applyCrashlyticsCustomKeys(target.customKeys, keys);
      this.notify();
      emitCrashlyticsEvent(this.sandbox, 'custom_keys_set', key, { keys: Object.keys(keys), reportId });
      return null;
    }
    const { key, state } = this.stateFor(appId);
    applyCrashlyticsCustomKeys(state.customKeys, keys);
    this.notify();
    emitCrashlyticsEvent(this.sandbox, 'custom_keys_set', key, { keys: Object.keys(keys) });
    return null;
  }

  setCollectionEnabled(
    appId: string | undefined,
    enabled: boolean | null,
  ): CrashlyticsSetCollectionEnabledResult {
    const { key, state } = this.stateFor(appId);
    if (enabled === null) {
      state.collectionEnabled = true;
    } else {
      state.collectionEnabled = enabled;
    }
    this.notify();
    emitCrashlyticsEvent(this.sandbox, 'collection_enabled_changed', key, {
      enabled: state.collectionEnabled,
    });
    return { enabled: state.collectionEnabled };
  }

  checkForUnsentReports(appId?: string): CrashlyticsCheckForUnsentReportsResult {
    const key = resolveAppKey(appId);
    const state = this.apps.get(key);
    if (state === undefined) {
      return { hasUnsentReports: false, count: 0 };
    }
    const count = state.unsentReports.length;
    return { hasUnsentReports: count > 0, count };
  }

  sendUnsentReports(appId?: string): CrashlyticsSendUnsentReportsResult {
    const key = resolveAppKey(appId);
    const state = this.apps.get(key);
    if (state === undefined) {
      return { sentCount: 0 };
    }
    const pending = state.unsentReports.splice(0);
    for (const report of pending) {
      report.flushed = true;
      state.evictedReports += pushRing(state.reports, report, this.reportsCap);
    }
    if (pending.length > 0) {
      this.notify();
      emitCrashlyticsEvent(this.sandbox, 'unsent_reports_sent', key, { sentCount: pending.length });
    }
    return { sentCount: pending.length };
  }

  deleteUnsentReports(appId?: string): CrashlyticsDeleteUnsentReportsResult {
    const key = resolveAppKey(appId);
    const state = this.apps.get(key);
    if (state === undefined) {
      return { deletedCount: 0 };
    }
    const deletedCount = state.unsentReports.length;
    state.unsentReports.length = 0;
    if (deletedCount > 0) {
      this.notify();
      emitCrashlyticsEvent(this.sandbox, 'unsent_reports_deleted', key, { deletedCount });
    }
    return { deletedCount };
  }

  listApps(): CrashlyticsAppSummary[] {
    const summaries: CrashlyticsAppSummary[] = [];
    for (const [key, state] of this.apps.entries()) {
      summaries.push(
        summarizeCrashlyticsApp(key, state, this.reportsCap, this.logsCap),
      );
    }
    summaries.sort((left, right) => left.appId.localeCompare(right.appId));
    return summaries;
  }

  clearApp(appId?: string, scope: CrashlyticsClearScope = 'all'): CrashlyticsClearResult {
    const key = resolveAppKey(appId);
    const state = this.apps.get(key);
    if (state === undefined) {
      return { appIds: [], clearedReports: 0, clearedUnsentReports: 0, clearedLogs: 0 };
    }
    const outcome = clearMutableAppState(state, scope);
    if (outcome.shouldRemoveEntry) {
      this.apps.delete(key);
      this.symbolMapsByApp.delete(key);
    }
    if (!outcome.changed) {
      return { appIds: [], clearedReports: 0, clearedUnsentReports: 0, clearedLogs: 0 };
    }
    this.notify();
    emitCrashlyticsEvent(this.sandbox, 'app_cleared', key, {
      scope,
      clearedReports: outcome.clearedReports,
      clearedUnsentReports: outcome.clearedUnsentReports,
      clearedLogs: outcome.clearedLogs,
    });
    return {
      appIds: [key],
      clearedReports: outcome.clearedReports,
      clearedUnsentReports: outcome.clearedUnsentReports,
      clearedLogs: outcome.clearedLogs,
    };
  }

  clearAll(scope: CrashlyticsClearScope = 'all'): CrashlyticsClearResult {
    const { result, events } = clearAllMutableApps(this.apps, scope);
    if (scope === 'all') {
      for (const key of this.symbolMapsByApp.keys()) {
        if (!this.apps.has(key)) {
          this.symbolMapsByApp.delete(key);
        }
      }
    }
    if (result.appIds.length > 0) {
      this.notify();
      for (const entry of events) {
        emitCrashlyticsEvent(this.sandbox, 'app_cleared', entry.key, entry.detail);
      }
    }
    return result;
  }

  getState(appId?: string): CrashlyticsAppState {
    const key = resolveAppKey(appId);
    const state = this.apps.get(key);
    if (state === undefined) {
      return cloneAppState(createEmptyAppState());
    }
    return cloneAppState(state);
  }

  setSymbolMaps(
    appId: string | undefined,
    maps: CrashlyticsSymbolMapsInput,
    options: { readonly replace?: boolean } = {},
  ): void {
    const key = resolveAppKey(appId);
    const next = options.replace === true ? maps : mergeCrashlyticsSymbolMaps(this.symbolMapsByApp.get(key), maps);
    if (next === undefined) {
      this.symbolMapsByApp.delete(key);
    } else {
      this.symbolMapsByApp.set(key, next);
    }
  }

  getSymbolMaps(appId?: string): CrashlyticsSymbolMapsInput | undefined {
    return this.symbolMapsByApp.get(resolveAppKey(appId));
  }

  clearSymbolMaps(appId?: string): void {
    this.symbolMapsByApp.delete(resolveAppKey(appId));
  }

  symbolicateStack(
    stack: string | null | undefined,
    appId?: string,
    overrideMaps?: CrashlyticsSymbolMapsInput,
  ) {
    const effectiveMaps = mergeCrashlyticsSymbolMaps(
      appId !== undefined ? this.symbolMapsByApp.get(resolveAppKey(appId)) : undefined,
      overrideMaps,
    );
    return symbolicateCrashlyticsStack(stack, effectiveMaps);
  }

  nowMs(): number {
    return this.now();
  }

  snapshot(): CrashlyticsSnapshot {
    const apps: Array<[string, CrashlyticsAppState]> = [];
    for (const [key, state] of this.apps.entries()) {
      apps.push([key, cloneAppState(state)]);
    }
    apps.sort((left, right) => left[0].localeCompare(right[0]));
    const snap: CrashlyticsSnapshot = {
      version: 1,
      nextSequence: this.nextSequence,
      apps,
    };
    if (this.reportsCap !== MAX_CRASHLYTICS_REPORTS) {
      snap.reportsCap = this.reportsCap;
    }
    if (this.logsCap !== MAX_CRASHLYTICS_LOGS) {
      snap.logsCap = this.logsCap;
    }
    return snap;
  }

  restore(raw: unknown): void {
    const hadState =
      this.apps.size > 0 ||
      this.nextSequence > 1 ||
      this.reportsCap !== MAX_CRASHLYTICS_REPORTS ||
      this.logsCap !== MAX_CRASHLYTICS_LOGS;
    this.apps.clear();
    this.symbolMapsByApp.clear();
    this.nextSequence = 1;
    this.reportsCap = MAX_CRASHLYTICS_REPORTS;
    this.logsCap = MAX_CRASHLYTICS_LOGS;
    if (!isCrashlyticsSnapshot(raw)) {
      if (hadState) {
        this.notify();
      }
      return;
    }
    this.nextSequence = Math.max(1, Math.floor(raw.nextSequence));
    this.reportsCap = clampRetentionCap(raw.reportsCap, MAX_CRASHLYTICS_REPORTS);
    this.logsCap = clampRetentionCap(raw.logsCap, MAX_CRASHLYTICS_LOGS);
    for (const [key, saved] of raw.apps) {
      if (typeof key !== 'string' || typeof saved !== 'object' || saved === null) {
        continue;
      }
      this.apps.set(key, restoreMutableAppState(saved, this.reportsCap, this.logsCap));
    }
    this.notify();
  }

  reset(): void {
    const hadState =
      this.apps.size > 0 ||
      this.nextSequence > 1 ||
      this.reportsCap !== MAX_CRASHLYTICS_REPORTS ||
      this.logsCap !== MAX_CRASHLYTICS_LOGS;
    this.apps.clear();
    this.symbolMapsByApp.clear();
    this.nextSequence = 1;
    this.reportsCap = MAX_CRASHLYTICS_REPORTS;
    this.logsCap = MAX_CRASHLYTICS_LOGS;
    if (hadState) {
      this.notify();
    }
  }
}

const brokers = new WeakMap<Sandbox, CrashlyticsBroker>();

/**
 * Returns the per-sandbox {@link CrashlyticsBroker}, creating and registering
 * it with `sandbox.registerPersistableService('crashlytics', ...)` on first access.
 */
export function getCrashlyticsBroker(sandbox: Sandbox): CrashlyticsBroker {
  const existing = brokers.get(sandbox);
  if (existing !== undefined) {
    return existing;
  }
  const broker = new CrashlyticsBroker({ sandbox });
  brokers.set(sandbox, broker);
  sandbox.registerPersistableService('crashlytics', {
    snapshot: () => broker.snapshot(),
    restore: (data) => broker.restore(data),
    reset: () => broker.reset(),
    subscribe: (listener) => broker.onChange(listener),
  });
  return broker;
}

/** Resets an already-initialized Crashlytics broker on `sandbox` without allocating one when unused. */
export function resetCrashlyticsBroker(sandbox: Sandbox): void {
  const existing = brokers.get(sandbox);
  if (existing !== undefined) {
    existing.reset();
  }
}
