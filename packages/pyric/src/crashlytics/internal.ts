/**
 * `pyric/crashlytics/internal` -- internal broker and transport seams shared
 * with `@pyric/cli`'s SharedWorker / `HostedRuntime` host (`host-crashlytics.ts`)
 * and served browser entries (`entries/crashlytics.ts`).
 *
 * Not part of the public `firebase/crashlytics` API surface.
 */
export { breadcrumbsCaptures } from './breadcrumbs.js';

export {
  CrashlyticsBroker,
  DEFAULT_CRASHLYTICS_APP_ID,
  getCrashlyticsBroker,
  isCrashlyticsSnapshot,
  MAX_CRASHLYTICS_LOGS,
  MAX_CRASHLYTICS_REPORTS,
  MAX_CRASHLYTICS_RETENTION_CAP,
  MIN_CRASHLYTICS_RETENTION_CAP,
  resetCrashlyticsBroker,
} from './broker.js';

export {
  buildCrashlyticsExportAppBundle,
  buildCrashlyticsExportPayload,
  clampRetentionCap,
  filterCrashlyticsReports,
  matchesCrashlyticsAppQuery,
  matchesCrashlyticsLogQuery,
  matchesCrashlyticsReportQuery,
  pageCrashlyticsApps,
  pageCrashlyticsLogs,
  pageCrashlyticsReports,
  parseCrashlyticsCursor,
  type CrashlyticsReportFilter,
  type ParsedCrashlyticsCursor,
} from './broker-query.js';

export {
  areCrashlyticsOptionsEqual,
  assertMatchingCrashlyticsOptions,
  crashlyticsCapturesRouteChanges,
  createTransportCrashlytics,
  normalizeCrashlyticsAttributes,
  normalizeThrownError,
  registerCrashlyticsTransport,
  validateCrashlyticsEndpointUrl,
  type CrashlyticsClientTransport,
} from './client.js';

export type {
  CrashlyticsAppState,
  CrashlyticsAppSummary,
  CrashlyticsBreadcrumb,
  CrashlyticsCheckForUnsentReportsResult,
  CrashlyticsClearResult,
  CrashlyticsClearScope,
  CrashlyticsDeleteUnsentReportsResult,
  CrashlyticsExportAppBundle,
  CrashlyticsExportFilters,
  CrashlyticsExportPayload,
  CrashlyticsExportReportEntry,
  CrashlyticsFlushResult,
  CrashlyticsLogEntry,
  CrashlyticsLogInput,
  CrashlyticsLogResult,
  CrashlyticsPageBucket,
  CrashlyticsPageMeta,
  CrashlyticsRecordErrorInput,
  CrashlyticsRecordErrorResult,
  CrashlyticsReport,
  CrashlyticsRetentionConfig,
  CrashlyticsRetentionInput,
  CrashlyticsSdkPlatform,
  CrashlyticsSendUnsentReportsResult,
  CrashlyticsSetCollectionEnabledResult,
  CrashlyticsSetRetentionResult,
  CrashlyticsSnapshot,
  PlainCrashlyticsValue,
} from './types.js';
