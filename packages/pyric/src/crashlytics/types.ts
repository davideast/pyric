/**
 * Public and broker wire types for `pyric/crashlytics`, mirroring
 * `@firebase/crashlytics@0.2.0` (`firebase@13.4.0` public preview) without
 * taking an external `@opentelemetry/api` runtime or type dependency.
 */
import type { FirebaseApp } from '../app/types.js';

/** Scalar attribute primitive compatible with OpenTelemetry `AttributeValue`. */
export type AttributePrimitive = string | number | boolean;

/**
 * Attribute value compatible with `@opentelemetry/api`'s `AttributeValue`
 * (`string`, `number`, `boolean`, or homogeneous primitive arrays).
 */
export type AttributeValue =
  | AttributePrimitive
  | Array<string | undefined | null>
  | Array<number | undefined | null>
  | Array<boolean | undefined | null>;

/** OpenTelemetry-compatible attribute map accepted by `log`, `recordError`, and `customAttributes`. */
export interface Attributes {
  [attributeKey: string]: AttributeValue | undefined;
}

/** Alias of {@link Attributes} for explicit Crashlytics attribute typing. */
export type CrashlyticsAttributes = Attributes;

/**
 * An instance of the Firebase Crashlytics Web SDK.
 * Obtain an instance via `getCrashlytics()`.
 */
export interface Crashlytics {
  /** The `FirebaseApp` associated with this `Crashlytics` instance. */
  app: FirebaseApp;
}

/**
 * Opaque breadcrumb instrumentation object returned by instrumentation factory
 * functions such as `webVitals()` or `fetchRequests()`.
 */
export interface BreadcrumbInstrumentation {}

/**
 * Opaque feature plugin object returned by feature factories such as `breadcrumbs()`.
 */
export interface CrashlyticsFeature {}

/**
 * Options configuring a `Crashlytics` instance via `getCrashlytics(app, options)`.
 */
export interface CrashlyticsOptions {
  /**
   * Optional endpoint URL for OpenTelemetry Crashlytics ingestion.
   * Under the Pyric sandbox, only loopback or local sandbox paths are permitted;
   * off-machine URLs are refused before any network request can leave.
   */
  endpointUrl?: string;
  /** Target Google Cloud region (defaults to `"global"`). */
  region?: string;
  /** Application version identifier attached to recorded crash reports. */
  appVersion?: string;
  /**
   * Base set of custom attributes attached to recorded errors and logs.
   * Call-level attributes passed to `recordError()` or `log()` take precedence.
   */
  customAttributes?: CrashlyticsAttributes;
  /** Whether to register a global logger provider (defaults to `false`). */
  registerGlobalLoggerProvider?: boolean;
  /**
   * Whether to automatically capture browser `error` and `unhandledrejection`
   * window events (defaults to `true`).
   */
  captureUnhandledErrors?: boolean;
  /** Optional feature plugins such as `breadcrumbs()`. */
  features?: CrashlyticsFeature[];
}

// ---------------------------------------------------------------------------
// Shared Crashlytics broker & `crashlytics.*` wire contract types
// ---------------------------------------------------------------------------

/** Plain JSON scalar stored on Crashlytics wire frames across Web and native SDKs. */
export type PlainCrashlyticsValue = string | number | boolean | null;

/** Platform tag identifying the SDK that recorded a Crashlytics report. */
export type CrashlyticsSdkPlatform = 'web' | 'android' | 'ios' | 'flutter';

/** Single breadcrumb attached to a recorded Crashlytics report. */
export interface CrashlyticsBreadcrumb {
  message: string;
  timestampMs: number;
  attributes?: Record<string, PlainCrashlyticsValue>;
}

/** Single log entry stored in the per-app Crashlytics log ring buffer. */
export interface CrashlyticsLogEntry {
  message: string;
  timestampMs: number;
  attributes?: Record<string, PlainCrashlyticsValue>;
}

/** Symbolication adapter kind for a resolved Crashlytics stack frame. */
export type CrashlyticsSymbolicationKind = 'sourcemap' | 'proguard' | 'dsym' | 'raw';

/** Single parsed (and optionally symbolicated) Crashlytics stack frame. */
export interface CrashlyticsSymbolicatedFrame {
  raw: string;
  symbolicated: boolean;
  kind: CrashlyticsSymbolicationKind;
  formatted: string;
  generatedFile: string | null;
  generatedLine: number | null;
  generatedColumn: number | null;
  originalFile: string | null;
  originalLine: number | null;
  originalColumn: number | null;
  originalSymbol: string | null;
  obfuscatedClass: string | null;
  obfuscatedMethod: string | null;
  address: string | null;
}

/** Symbolication output attached to a Crashlytics report or returned on inspect. */
export interface CrashlyticsSymbolicatedStack {
  symbolicated: boolean;
  formattedStack: string;
  resolvedCount: number;
  totalFrames: number;
  frames: CrashlyticsSymbolicatedFrame[];
  warnings: string[];
}

/** Recorded Crashlytics error report held in `reports` or `unsentReports`. */
export interface CrashlyticsReport {
  reportId: string;
  appId: string;
  name: string;
  message: string;
  stack: string | null;
  code: string | null;
  cause: string | null;
  fatal: boolean;
  attributes: Record<string, PlainCrashlyticsValue>;
  customKeys: Record<string, string | number | boolean>;
  userId: string | null;
  breadcrumbs: CrashlyticsBreadcrumb[];
  timestampMs: number;
  appVersion: string | null;
  region: string | null;
  sdkPlatform: CrashlyticsSdkPlatform;
  flushed: boolean;
  symbolicatedStack?: CrashlyticsSymbolicatedStack;
}

/** Wire input for `crashlytics.recordError`. */
export interface CrashlyticsRecordErrorInput {
  appId?: string;
  name?: string;
  message: string;
  stack?: string | null;
  code?: string | null;
  cause?: string | null;
  fatal?: boolean;
  attributes?: Record<string, PlainCrashlyticsValue>;
  breadcrumbs?: CrashlyticsBreadcrumb[];
  timestampMs?: number;
  appVersion?: string | null;
  region?: string | null;
  sdkPlatform?: CrashlyticsSdkPlatform;
  deferred?: boolean;
  sourceMap?: string;
  proguardMapping?: string;
  dsymMap?: string;
}

/** Wire reply for `crashlytics.recordError`. */
export interface CrashlyticsRecordErrorResult {
  reportId: string;
  queued: boolean;
  flushed: boolean;
}

/** Wire input for `crashlytics.log`. */
export interface CrashlyticsLogInput {
  appId?: string;
  message: string;
  attributes?: Record<string, PlainCrashlyticsValue>;
  timestampMs?: number;
  /** When set, appends to the matching pending unsent report's breadcrumbs instead of session logs. */
  reportId?: string;
}

/** Wire reply for `crashlytics.log`. */
export interface CrashlyticsLogResult {
  logged: boolean;
  logCount: number;
}

/** Wire reply for `crashlytics.flush`. */
export interface CrashlyticsFlushResult {
  flushedCount: number;
}

/** Wire reply for `crashlytics.setCollectionEnabled`. */
export interface CrashlyticsSetCollectionEnabledResult {
  enabled: boolean;
}

/** Wire reply for `crashlytics.checkForUnsentReports`. */
export interface CrashlyticsCheckForUnsentReportsResult {
  hasUnsentReports: boolean;
  count: number;
}

/** Wire reply for `crashlytics.sendUnsentReports`. */
export interface CrashlyticsSendUnsentReportsResult {
  sentCount: number;
}

/** Wire reply for `crashlytics.deleteUnsentReports`. */
export interface CrashlyticsDeleteUnsentReportsResult {
  deletedCount: number;
}

/** Full inspectable per-app Crashlytics state returned by `crashlytics.getState`. */
export interface CrashlyticsAppState {
  collectionEnabled: boolean;
  userId: string | null;
  customKeys: Record<string, string | number | boolean>;
  appVersion: string | null;
  region: string | null;
  didCrashOnPreviousExecution: boolean;
  logs: CrashlyticsLogEntry[];
  reports: CrashlyticsReport[];
  unsentReports: CrashlyticsReport[];
  evictedReports?: number;
  evictedUnsentReports?: number;
  evictedLogs?: number;
}

/** Durable snapshot shape persisted across sandbox checkpoints and restarts. */
export interface CrashlyticsSnapshot {
  version: 1;
  nextSequence: number;
  reportsCap?: number;
  logsCap?: number;
  apps: Array<[string, CrashlyticsAppState]>;
}

/** Scope selector for clearing Crashlytics data from an app store. */
export type CrashlyticsClearScope = 'reports' | 'logs' | 'all';

/** Result returned by `CrashlyticsBroker.clearApp` and `clearAll`. */
export interface CrashlyticsClearResult {
  appIds: string[];
  clearedReports: number;
  clearedUnsentReports: number;
  clearedLogs: number;
}

/** Lightweight per-app summary returned by `CrashlyticsBroker.listApps`. */
export interface CrashlyticsAppSummary {
  appId: string;
  appVersion: string | null;
  region: string | null;
  collectionEnabled: boolean;
  userId: string | null;
  customKeyCount: number;
  reportCount: number;
  fatalCount: number;
  unsentCount: number;
  logCount: number;
  latestReportAtMs: number | null;
  reportsCap: number;
  logsCap: number;
  evictedReports?: number;
  evictedUnsentReports?: number;
  evictedLogs?: number;
}

/** Bounded per-app retention limits active on a {@link CrashlyticsBroker}. */
export interface CrashlyticsRetentionConfig {
  reportsCap: number;
  logsCap: number;
  maxCap: number;
  defaultReportsCap: number;
  defaultLogsCap: number;
}

/** Input for updating bounded per-app Crashlytics retention limits. */
export interface CrashlyticsRetentionInput {
  reportsCap?: number;
  logsCap?: number;
}

/** Result returned by `CrashlyticsBroker.setRetention`. */
export interface CrashlyticsSetRetentionResult extends CrashlyticsRetentionConfig {
  trimmedReports: number;
  trimmedUnsentReports: number;
  trimmedLogs: number;
  changed: boolean;
}

/** Bucket selector for cursor/offset paging in `crashlytics.inspect`. */
export type CrashlyticsPageBucket = 'all' | 'reports' | 'unsent' | 'logs';

/** Paging metadata returned for each Crashlytics bucket. */
export interface CrashlyticsPageMeta {
  returned: number;
  total: number;
  hasMore: boolean;
  nextCursor: string | null;
  nextOffset: number | null;
}

/** Active filters recorded inside a {@link CrashlyticsExportPayload}. */
export interface CrashlyticsExportFilters {
  fatalOnly?: boolean;
  query?: string;
  platform?: CrashlyticsSdkPlatform;
  includeUnsent?: boolean;
  includeLogs?: boolean;
}

/** Exported per-app telemetry snapshot inside {@link CrashlyticsExportPayload}. */
export interface CrashlyticsExportAppBundle {
  appId: string;
  collectionEnabled: boolean;
  userId: string | null;
  customKeys: Record<string, string | number | boolean>;
  appVersion: string | null;
  region: string | null;
  didCrashOnPreviousExecution: boolean;
  reports: CrashlyticsReport[];
  unsentReports: CrashlyticsReport[];
  logs: CrashlyticsLogEntry[];
  counts: {
    reports: number;
    unsentReports: number;
    logs: number;
    evictedReports: number;
    evictedUnsentReports: number;
    evictedLogs: number;
  };
}

/** Exported single-report entry annotated with its source bucket. */
export interface CrashlyticsExportReportEntry extends CrashlyticsReport {
  bucket: 'reports' | 'unsent';
}

/** Versioned JSON export envelope produced by `crashlytics.export`. */
export interface CrashlyticsExportPayload {
  schemaVersion: 1;
  kind: 'pyric.crashlytics.export';
  exportedAt: string;
  scope: 'report' | 'app' | 'all';
  retention: {
    reportsCap: number;
    logsCap: number;
    maxCap: number;
  };
  filters?: CrashlyticsExportFilters;
  app?: CrashlyticsExportAppBundle;
  report?: CrashlyticsExportReportEntry;
  apps?: CrashlyticsExportAppBundle[];
}
