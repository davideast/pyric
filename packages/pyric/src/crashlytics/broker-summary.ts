/**
 * Pure state-cloning, ring-buffer, summary, and scope-clearing helpers for
 * {@link CrashlyticsBroker}.
 */
import { trimRingBuffer } from './broker-query.js';
import type {
  CrashlyticsAppState,
  CrashlyticsAppSummary,
  CrashlyticsBreadcrumb,
  CrashlyticsClearResult,
  CrashlyticsClearScope,
  CrashlyticsLogEntry,
  CrashlyticsRecordErrorInput,
  CrashlyticsReport,
  CrashlyticsSdkPlatform,
  PlainCrashlyticsValue,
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
  evictedReports: number;
  evictedUnsentReports: number;
  evictedLogs: number;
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
    evictedReports: 0,
    evictedUnsentReports: 0,
    evictedLogs: 0,
  };
}

/** Defines an own enumerable property without invoking prototype setters such as `__proto__`. */
export function defineOwnCrashlyticsField<T>(
  target: Record<string, T>,
  key: string,
  value: T,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function sanitizePlainRecord(
  input: Record<string, PlainCrashlyticsValue> | undefined,
): Record<string, PlainCrashlyticsValue> {
  const out: Record<string, PlainCrashlyticsValue> = {};
  if (input === undefined) {
    return out;
  }
  for (const [key, value] of Object.entries(input)) {
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    ) {
      defineOwnCrashlyticsField(out, key, value);
    }
  }
  return out;
}

/** Applies custom-key updates and `null` deletions as own enumerable properties. */
export function applyCrashlyticsCustomKeys(
  target: Record<string, string | number | boolean>,
  keys: Record<string, PlainCrashlyticsValue>,
): void {
  for (const [key, value] of Object.entries(keys)) {
    if (value === null) {
      delete target[key];
      continue;
    }
    const isScalar =
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value));
    if (isScalar) {
      defineOwnCrashlyticsField(target, key, value);
    }
  }
}

/** Finds a pending unsent report by exact non-empty `reportId`. */
export function findUnsentReport(
  state: MutableAppCrashlyticsState | undefined,
  reportId: string,
): CrashlyticsReport | undefined {
  if (state === undefined || reportId.length === 0) {
    return undefined;
  }
  return state.unsentReports.find((report) => report.reportId === reportId);
}

export function cloneBreadcrumbs(
  items: readonly CrashlyticsBreadcrumb[],
): CrashlyticsBreadcrumb[] {
  return items.map((entry) => {
    const cloned: CrashlyticsBreadcrumb = {
      message: entry.message,
      timestampMs: entry.timestampMs,
    };
    if (entry.attributes !== undefined) {
      cloned.attributes = sanitizePlainRecord(entry.attributes);
    }
    return cloned;
  });
}

export function cloneLogEntries(items: readonly CrashlyticsLogEntry[]): CrashlyticsLogEntry[] {
  return items.map((entry) => {
    const cloned: CrashlyticsLogEntry = {
      message: entry.message,
      timestampMs: entry.timestampMs,
    };
    if (entry.attributes !== undefined) {
      cloned.attributes = sanitizePlainRecord(entry.attributes);
    }
    return cloned;
  });
}

export function cloneReport(report: CrashlyticsReport): CrashlyticsReport {
  const cloned: CrashlyticsReport = {
    reportId: report.reportId,
    appId: report.appId,
    name: report.name,
    message: report.message,
    stack: report.stack,
    code: report.code,
    cause: report.cause,
    fatal: report.fatal,
    attributes: { ...report.attributes },
    customKeys: { ...report.customKeys },
    userId: report.userId,
    breadcrumbs: cloneBreadcrumbs(report.breadcrumbs),
    timestampMs: report.timestampMs,
    appVersion: report.appVersion,
    region: report.region,
    sdkPlatform: report.sdkPlatform,
    flushed: report.flushed,
  };
  if (report.symbolicatedStack !== undefined) {
    cloned.symbolicatedStack = {
      ...report.symbolicatedStack,
      frames: report.symbolicatedStack.frames.map((frame) => ({ ...frame })),
      warnings: [...report.symbolicatedStack.warnings],
    };
  }
  return cloned;
}

export function cloneAppState(state: MutableAppCrashlyticsState): CrashlyticsAppState {
  const cloned: CrashlyticsAppState = {
    collectionEnabled: state.collectionEnabled,
    userId: state.userId,
    customKeys: { ...state.customKeys },
    appVersion: state.appVersion,
    region: state.region,
    didCrashOnPreviousExecution: state.didCrashOnPreviousExecution,
    logs: cloneLogEntries(state.logs),
    reports: state.reports.map(cloneReport),
    unsentReports: state.unsentReports.map(cloneReport),
  };
  if (state.evictedReports > 0) {
    cloned.evictedReports = state.evictedReports;
  }
  if (state.evictedUnsentReports > 0) {
    cloned.evictedUnsentReports = state.evictedUnsentReports;
  }
  if (state.evictedLogs > 0) {
    cloned.evictedLogs = state.evictedLogs;
  }
  return cloned;
}

export function pushRing<T>(buffer: T[], entry: T, cap: number): number {
  buffer.push(entry);
  let evicted = 0;
  while (buffer.length > cap) {
    buffer.shift();
    evicted += 1;
  }
  return evicted;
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
  const summary: CrashlyticsAppSummary = {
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
  if (state.evictedReports > 0) {
    summary.evictedReports = state.evictedReports;
  }
  if (state.evictedUnsentReports > 0) {
    summary.evictedUnsentReports = state.evictedUnsentReports;
  }
  if (state.evictedLogs > 0) {
    summary.evictedLogs = state.evictedLogs;
  }
  return summary;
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
  let clearedPreviousCrash = false;
  if (scope === 'reports' || scope === 'all') {
    clearedReports = state.reports.length;
    clearedUnsentReports = state.unsentReports.length;
    clearedPreviousCrash = state.didCrashOnPreviousExecution;
    state.reports.length = 0;
    state.unsentReports.length = 0;
    state.evictedReports = 0;
    state.evictedUnsentReports = 0;
    state.didCrashOnPreviousExecution = false;
  }
  if (scope === 'logs' || scope === 'all') {
    clearedLogs = state.logs.length;
    state.logs.length = 0;
    state.evictedLogs = 0;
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
    clearedPreviousCrash ||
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

export function buildCrashlyticsReport(
  appId: string,
  reportId: string,
  state: MutableAppCrashlyticsState,
  input: CrashlyticsRecordErrorInput,
  nowMs: number,
): { readonly report: CrashlyticsReport; readonly queueAsUnsent: boolean } {
  const timestampMs =
    typeof input.timestampMs === 'number' && Number.isFinite(input.timestampMs)
      ? input.timestampMs
      : nowMs;
  const name = typeof input.name === 'string' && input.name.length > 0 ? input.name : 'Error';
  const stack = typeof input.stack === 'string' ? input.stack : null;
  const code = typeof input.code === 'string' ? input.code : null;
  const cause = typeof input.cause === 'string' ? input.cause : null;
  const sdkPlatform: CrashlyticsSdkPlatform =
    input.sdkPlatform === 'web' ||
    input.sdkPlatform === 'android' ||
    input.sdkPlatform === 'ios' ||
    input.sdkPlatform === 'flutter'
      ? input.sdkPlatform
      : 'web';
  const breadcrumbs: CrashlyticsBreadcrumb[] =
    input.breadcrumbs !== undefined
      ? cloneBreadcrumbs(input.breadcrumbs)
      : state.logs.map((logEntry) => {
          const crumb: CrashlyticsBreadcrumb = {
            message: logEntry.message,
            timestampMs: logEntry.timestampMs,
          };
          if (logEntry.attributes !== undefined) {
            crumb.attributes = sanitizePlainRecord(logEntry.attributes);
          }
          return crumb;
        });
  const appVersion = typeof input.appVersion === 'string' ? input.appVersion : state.appVersion;
  const region = typeof input.region === 'string' ? input.region : state.region;
  const fatal = input.fatal === true;
  const queueAsUnsent = !state.collectionEnabled || input.deferred === true;
  return {
    queueAsUnsent,
    report: {
      reportId,
      appId,
      name,
      message: input.message,
      stack,
      code,
      cause,
      fatal,
      attributes: sanitizePlainRecord(input.attributes),
      customKeys: { ...state.customKeys },
      userId: state.userId,
      breadcrumbs,
      timestampMs,
      appVersion,
      region,
      sdkPlatform,
      flushed: false,
    },
  };
}

export function restoreMutableAppState(
  saved: CrashlyticsAppState,
  reportsCap: number,
  logsCap: number,
): MutableAppCrashlyticsState {
  const customKeys: Record<string, string | number | boolean> =
    saved.customKeys !== undefined && saved.customKeys !== null ? { ...saved.customKeys } : {};
  const unsentReports = Array.isArray(saved.unsentReports)
    ? saved.unsentReports.map(cloneReport)
    : [];
  const logs = Array.isArray(saved.logs) ? cloneLogEntries(saved.logs) : [];
  const reports = Array.isArray(saved.reports) ? saved.reports.map(cloneReport) : [];
  const droppedReports = trimRingBuffer(reports, reportsCap);
  const droppedUnsent = trimRingBuffer(unsentReports, reportsCap);
  const droppedLogs = trimRingBuffer(logs, logsCap);
  return {
    collectionEnabled: saved.collectionEnabled !== false,
    userId: typeof saved.userId === 'string' ? saved.userId : null,
    customKeys,
    appVersion: typeof saved.appVersion === 'string' ? saved.appVersion : null,
    region: typeof saved.region === 'string' ? saved.region : null,
    didCrashOnPreviousExecution: saved.didCrashOnPreviousExecution === true,
    logs,
    reports,
    unsentReports,
    evictedReports: (saved.evictedReports ?? 0) + droppedReports,
    evictedUnsentReports: (saved.evictedUnsentReports ?? 0) + droppedUnsent,
    evictedLogs: (saved.evictedLogs ?? 0) + droppedLogs,
  };
}
