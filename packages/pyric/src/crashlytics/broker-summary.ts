/**
 * Pure summary and scope-clearing helpers for {@link CrashlyticsBroker}.
 */
import type {
  CrashlyticsAppSummary,
  CrashlyticsClearResult,
  CrashlyticsClearScope,
  CrashlyticsLogEntry,
  CrashlyticsReport,
} from './types.js';

export interface MutableAppCrashlyticsState {
  collectionEnabled: boolean;
  userId: string | null;
  customKeys: Record<string, string | number | boolean>;
  appVersion: string | null;
  region: string | null;
  didCrashOnPreviousExecution: boolean;
  logs: CrashlyticsLogEntry[];
  reports: CrashlyticsReport[];
  unsentReports: CrashlyticsReport[];
}

export function createEmptyAppState(): MutableAppCrashlyticsState {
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

export function summarizeCrashlyticsApp(
  appId: string,
  state: MutableAppCrashlyticsState,
  reportsCap: number,
  logsCap: number,
): CrashlyticsAppSummary {
  let fatalCount = 0;
  let latestReportAtMs: number | null = null;
  for (const report of state.reports) {
    if (report.fatal) {
      fatalCount += 1;
    }
    if (latestReportAtMs === null || report.timestampMs > latestReportAtMs) {
      latestReportAtMs = report.timestampMs;
    }
  }
  for (const report of state.unsentReports) {
    if (latestReportAtMs === null || report.timestampMs > latestReportAtMs) {
      latestReportAtMs = report.timestampMs;
    }
  }
  return {
    appId,
    appVersion: state.appVersion,
    region: state.region,
    collectionEnabled: state.collectionEnabled,
    userId: state.userId,
    customKeyCount: Object.keys(state.customKeys).length,
    reportCount: state.reports.length,
    fatalCount,
    unsentCount: state.unsentReports.length,
    logCount: state.logs.length,
    latestReportAtMs,
    reportsCap,
    logsCap,
  };
}

export function clearMutableAppState(
  state: MutableAppCrashlyticsState,
  scope: CrashlyticsClearScope,
): {
  clearedReports: number;
  clearedUnsentReports: number;
  clearedLogs: number;
  shouldRemoveEntry: boolean;
  changed: boolean;
} {
  let clearedReports = 0;
  let clearedUnsentReports = 0;
  let clearedLogs = 0;
  if (scope === 'reports' || scope === 'all') {
    clearedReports = state.reports.length;
    clearedUnsentReports = state.unsentReports.length;
    state.reports.length = 0;
    state.unsentReports.length = 0;
    state.didCrashOnPreviousExecution = false;
  }
  if (scope === 'logs' || scope === 'all') {
    clearedLogs = state.logs.length;
    state.logs.length = 0;
  }
  const hasOnlyDefaultConfig =
    state.collectionEnabled === true &&
    state.appVersion === null &&
    state.region === null &&
    state.userId === null &&
    Object.keys(state.customKeys).length === 0;
  const isEmpty =
    state.reports.length === 0 &&
    state.unsentReports.length === 0 &&
    state.logs.length === 0;
  const shouldRemoveEntry = scope === 'all' && isEmpty && hasOnlyDefaultConfig;
  const changed =
    clearedReports > 0 ||
    clearedUnsentReports > 0 ||
    clearedLogs > 0 ||
    shouldRemoveEntry;
  return {
    clearedReports,
    clearedUnsentReports,
    clearedLogs,
    shouldRemoveEntry,
    changed,
  };
}

export function clearAllMutableApps(
  apps: Map<string, MutableAppCrashlyticsState>,
  scope: CrashlyticsClearScope,
): {
  result: CrashlyticsClearResult;
  events: Array<{ key: string; detail: Record<string, unknown> }>;
} {
  const keys = [...apps.keys()].sort((left, right) => left.localeCompare(right));
  const appIds: string[] = [];
  let clearedReports = 0;
  let clearedUnsentReports = 0;
  let clearedLogs = 0;
  const events: Array<{ key: string; detail: Record<string, unknown> }> = [];
  for (const key of keys) {
    const state = apps.get(key);
    if (state === undefined) continue;
    const outcome = clearMutableAppState(state, scope);
    if (outcome.shouldRemoveEntry) {
      apps.delete(key);
    }
    if (!outcome.changed) continue;
    appIds.push(key);
    clearedReports += outcome.clearedReports;
    clearedUnsentReports += outcome.clearedUnsentReports;
    clearedLogs += outcome.clearedLogs;
    events.push({
      key,
      detail: {
        scope,
        clearedReports: outcome.clearedReports,
        clearedUnsentReports: outcome.clearedUnsentReports,
        clearedLogs: outcome.clearedLogs,
      },
    });
  }
  return {
    result: { appIds, clearedReports, clearedUnsentReports, clearedLogs },
    events,
  };
}
