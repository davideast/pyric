import {
  MAX_CRASHLYTICS_LOGS,
  MAX_CRASHLYTICS_REPORTS,
  MAX_CRASHLYTICS_RETENTION_CAP,
  MIN_CRASHLYTICS_RETENTION_CAP,
} from './broker-query.js';
import type {
  CrashlyticsAppState,
  CrashlyticsBreadcrumb,
  CrashlyticsLogEntry,
  CrashlyticsReport,
  CrashlyticsSdkPlatform,
  CrashlyticsSnapshot,
  PlainCrashlyticsValue,
} from './types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isCustomKeyValue(value: unknown): value is string | number | boolean {
  if (typeof value === 'string' || typeof value === 'boolean') {
    return true;
  }
  return typeof value === 'number' && Number.isFinite(value);
}

function isPlainCrashlyticsValue(value: unknown): value is PlainCrashlyticsValue {
  if (value === null) {
    return true;
  }
  return isCustomKeyValue(value);
}

function isCustomKeysRecord(value: unknown): value is Record<string, string | number | boolean> {
  if (!isRecord(value)) {
    return false;
  }
  for (const entry of Object.values(value)) {
    if (!isCustomKeyValue(entry)) {
      return false;
    }
  }
  return true;
}

function isPlainCrashlyticsRecord(value: unknown): value is Record<string, PlainCrashlyticsValue> {
  if (!isRecord(value)) {
    return false;
  }
  for (const entry of Object.values(value)) {
    if (!isPlainCrashlyticsValue(entry)) {
      return false;
    }
  }
  return true;
}

function isCrashlyticsSdkPlatform(value: unknown): value is CrashlyticsSdkPlatform {
  return (
    value === 'web' ||
    value === 'android' ||
    value === 'ios' ||
    value === 'flutter'
  );
}

function isCrashlyticsLogEntry(value: unknown): value is CrashlyticsLogEntry {
  if (!isRecord(value)) {
    return false;
  }
  if (typeof value.message !== 'string') {
    return false;
  }
  if (typeof value.timestampMs !== 'number' || !Number.isFinite(value.timestampMs)) {
    return false;
  }
  if (value.attributes !== undefined && !isPlainCrashlyticsRecord(value.attributes)) {
    return false;
  }
  return true;
}

function isCrashlyticsBreadcrumb(value: unknown): value is CrashlyticsBreadcrumb {
  return isCrashlyticsLogEntry(value);
}

function isSymbolicatedFrame(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    typeof value.raw === 'string' &&
    typeof value.symbolicated === 'boolean' &&
    typeof value.kind === 'string' &&
    typeof value.formatted === 'string'
  );
}

function isOptionalSymbolicatedStack(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  return (
    typeof value.symbolicated === 'boolean' &&
    typeof value.formattedStack === 'string' &&
    typeof value.resolvedCount === 'number' &&
    typeof value.totalFrames === 'number' &&
    Array.isArray(value.frames) &&
    value.frames.every(isSymbolicatedFrame) &&
    Array.isArray(value.warnings) &&
    value.warnings.every((w) => typeof w === 'string')
  );
}

function isCrashlyticsReport(value: unknown): value is CrashlyticsReport {
  if (!isRecord(value)) {
    return false;
  }
  const hasStrings =
    typeof value.reportId === 'string' &&
    value.reportId.length > 0 &&
    typeof value.appId === 'string' &&
    value.appId.length > 0 &&
    typeof value.name === 'string' &&
    typeof value.message === 'string';
  if (!hasStrings) {
    return false;
  }
  const hasNullableStrings =
    isNullableString(value.stack) &&
    isNullableString(value.code) &&
    isNullableString(value.cause) &&
    isNullableString(value.userId) &&
    isNullableString(value.appVersion) &&
    isNullableString(value.region);
  if (!hasNullableStrings) {
    return false;
  }
  const hasFlagsAndTime =
    typeof value.fatal === 'boolean' &&
    typeof value.flushed === 'boolean' &&
    typeof value.timestampMs === 'number' &&
    Number.isFinite(value.timestampMs) &&
    isCrashlyticsSdkPlatform(value.sdkPlatform);
  if (!hasFlagsAndTime) {
    return false;
  }
  const hasNestedRecords =
    isPlainCrashlyticsRecord(value.attributes) &&
    isCustomKeysRecord(value.customKeys) &&
    Array.isArray(value.breadcrumbs) &&
    value.breadcrumbs.every(isCrashlyticsBreadcrumb) &&
    isOptionalSymbolicatedStack(value.symbolicatedStack);
  return hasNestedRecords;
}

function isOptionalNonNegativeInt(value: unknown): boolean {
  if (value === undefined) return true;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isOptionalRetentionCap(value: unknown): boolean {
  if (value === undefined) return true;
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_CRASHLYTICS_RETENTION_CAP &&
    value <= MAX_CRASHLYTICS_RETENTION_CAP
  );
}

function isCrashlyticsAppState(value: unknown): value is CrashlyticsAppState {
  if (!isRecord(value)) {
    return false;
  }
  const hasScalars =
    typeof value.collectionEnabled === 'boolean' &&
    isNullableString(value.userId) &&
    isCustomKeysRecord(value.customKeys) &&
    isNullableString(value.appVersion) &&
    isNullableString(value.region) &&
    typeof value.didCrashOnPreviousExecution === 'boolean' &&
    isOptionalNonNegativeInt(value.evictedReports) &&
    isOptionalNonNegativeInt(value.evictedUnsentReports) &&
    isOptionalNonNegativeInt(value.evictedLogs);
  if (!hasScalars) {
    return false;
  }
  const hasCollections =
    Array.isArray(value.logs) &&
    value.logs.every(isCrashlyticsLogEntry) &&
    Array.isArray(value.reports) &&
    value.reports.every(isCrashlyticsReport) &&
    Array.isArray(value.unsentReports) &&
    value.unsentReports.every(isCrashlyticsReport);
  return hasCollections;
}

function isCrashlyticsAppEntry(value: unknown): value is [string, CrashlyticsAppState] {
  const isPair = Array.isArray(value) && value.length === 2;
  if (!isPair) {
    return false;
  }
  const [appId, appState] = value;
  const hasAppId = typeof appId === 'string' && appId.trim().length > 0;
  if (!hasAppId) {
    return false;
  }
  return isCrashlyticsAppState(appState);
}

/** Validates a serialized Crashlytics broker snapshot envelope. */
export function isCrashlyticsSnapshot(raw: unknown): raw is CrashlyticsSnapshot {
  if (!isRecord(raw)) {
    return false;
  }
  const hasVersion = raw.version === 1;
  const hasSequence =
    typeof raw.nextSequence === 'number' &&
    Number.isInteger(raw.nextSequence) &&
    raw.nextSequence >= 1;
  const hasCaps =
    isOptionalRetentionCap(raw.reportsCap) && isOptionalRetentionCap(raw.logsCap);
  const hasApps = Array.isArray(raw.apps) && raw.apps.every(isCrashlyticsAppEntry);
  return hasVersion && hasSequence && hasCaps && hasApps;
}

/** True when a per-app Crashlytics state carries non-default user or report data. */
export function hasCrashlyticsAppStateData(state: CrashlyticsAppState): boolean {
  return (
    state.collectionEnabled === false ||
    state.userId !== null ||
    Object.keys(state.customKeys).length > 0 ||
    state.appVersion !== null ||
    state.region !== null ||
    state.didCrashOnPreviousExecution === true ||
    state.logs.length > 0 ||
    state.reports.length > 0 ||
    state.unsentReports.length > 0
  );
}

/** True when a Crashlytics snapshot contains any non-default per-app state or custom retention caps. */
export function hasCrashlyticsSnapshotData(snapshot: CrashlyticsSnapshot): boolean {
  const hasCustomCaps =
    (snapshot.reportsCap !== undefined && snapshot.reportsCap !== MAX_CRASHLYTICS_REPORTS) ||
    (snapshot.logsCap !== undefined && snapshot.logsCap !== MAX_CRASHLYTICS_LOGS);
  return hasCustomCaps || snapshot.apps.some(([, state]) => hasCrashlyticsAppStateData(state));
}
