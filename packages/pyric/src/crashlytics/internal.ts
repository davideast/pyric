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
  resetCrashlyticsBroker,
} from './broker.js';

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
  CrashlyticsFlushResult,
  CrashlyticsLogEntry,
  CrashlyticsLogInput,
  CrashlyticsLogResult,
  CrashlyticsRecordErrorInput,
  CrashlyticsRecordErrorResult,
  CrashlyticsReport,
  CrashlyticsSdkPlatform,
  CrashlyticsSendUnsentReportsResult,
  CrashlyticsSetCollectionEnabledResult,
  CrashlyticsSnapshot,
  PlainCrashlyticsValue,
} from './types.js';
