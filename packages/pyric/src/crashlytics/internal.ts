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

export {
  decodeVlq,
  decodeVlqSegment,
  encodeVlq,
  encodeVlqSegment,
} from './vlq.js';

export {
  extractInlineSourceMap,
  lookupSourceMapPosition,
  parseSourceMap,
  type DecodedMappingSegment,
  type IndexedSourceMapV3,
  type ParsedSourceMap,
  type ParsedSourceMapSection,
  type SourceMapLocation,
  type SourceMapSectionV3,
  type SourceMapV3,
} from './sourcemap.js';

export {
  lookupProguardFrame,
  parseProguardMapping,
  type ParsedProguardMapping,
  type ProguardClassMapping,
  type ProguardFrameLookupResult,
  type ProguardMethodMapping,
} from './proguard.js';

export {
  formatDsymHexAddress,
  lookupDsymAddress,
  parseDsymAddress,
  parseDsymMap,
  type DsymLookupResult,
  type DsymMapInput,
  type DsymSymbolEntry,
  type DsymSymbolRecordInput,
  type ParsedDsymMap,
} from './dsym.js';

export {
  hasCrashlyticsSymbolMaps,
  mergeCrashlyticsSymbolMaps,
  symbolicateCrashlyticsReport,
  symbolicateCrashlyticsStack,
  type CrashlyticsSymbolMapsInput,
} from './symbolicate.js';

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
  CrashlyticsSymbolicatedFrame,
  CrashlyticsSymbolicatedStack,
  CrashlyticsSymbolicationKind,
  PlainCrashlyticsValue,
} from './types.js';
