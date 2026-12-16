/**
 * Pure retention-cap, search/filter, cursor/offset paging, and JSON export
 * helpers for {@link CrashlyticsBroker}.
 */
import type {
  CrashlyticsAppState,
  CrashlyticsAppSummary,
  CrashlyticsExportAppBundle,
  CrashlyticsExportFilters,
  CrashlyticsExportPayload,
  CrashlyticsExportReportEntry,
  CrashlyticsLogEntry,
  CrashlyticsPageMeta,
  CrashlyticsReport,
  CrashlyticsRetentionConfig,
  CrashlyticsSdkPlatform,
} from './types.js';

export const MAX_CRASHLYTICS_LOGS = 256;
export const MAX_CRASHLYTICS_REPORTS = 256;
export const MIN_CRASHLYTICS_RETENTION_CAP = 1;
export const MAX_CRASHLYTICS_RETENTION_CAP = 2048;

const MISSING_STACK_SENTINEL = 'no stack trace available';
const SEQUENCE_ID_RE = /^crash-(\d+)$/;

export type ParsedCrashlyticsCursor =
  | { readonly kind: 'offset'; readonly offset: number }
  | { readonly kind: 'before'; readonly reportId: string };

export function clampRetentionCap(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  const floored = Math.floor(value);
  if (floored < MIN_CRASHLYTICS_RETENTION_CAP) {
    return MIN_CRASHLYTICS_RETENTION_CAP;
  }
  if (floored > MAX_CRASHLYTICS_RETENTION_CAP) {
    return MAX_CRASHLYTICS_RETENTION_CAP;
  }
  return floored;
}

export function trimRingBuffer<T>(buffer: T[], cap: number): number {
  if (buffer.length <= cap) {
    return 0;
  }
  const excess = buffer.length - cap;
  buffer.splice(0, excess);
  return excess;
}

export function parseCrashlyticsCursor(
  raw: string | undefined,
): { readonly cursor: ParsedCrashlyticsCursor | null } | { readonly error: string } {
  if (raw === undefined) {
    return { cursor: null };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { cursor: null };
  }
  if (trimmed.startsWith('offset:')) {
    const rest = trimmed.slice('offset:'.length);
    if (!/^\d+$/.test(rest)) {
      return {
        error: `Invalid cursor '${raw}'. Expected 'offset:<non-negative integer>' or 'before:<reportId>'.`,
      };
    }
    const parsed = Number(rest);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return {
        error: `Invalid cursor '${raw}'. Offset must be a non-negative integer.`,
      };
    }
    return { cursor: { kind: 'offset', offset: parsed } };
  }
  if (trimmed.startsWith('before:')) {
    const reportId = trimmed.slice('before:'.length).trim();
    if (reportId.length === 0) {
      return {
        error: `Invalid cursor '${raw}'. Expected a non-empty reportId after 'before:'.`,
      };
    }
    return { cursor: { kind: 'before', reportId } };
  }
  return {
    error: `Invalid cursor '${raw}'. Expected 'offset:<non-negative integer>' or 'before:<reportId>'.`,
  };
}

function recordContainsNeedle(
  record: Readonly<Record<string, unknown>> | undefined,
  needle: string,
): boolean {
  if (!record) return false;
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase().includes(needle)) return true;
    if (value !== null && value !== undefined && String(value).toLowerCase().includes(needle)) {
      return true;
    }
  }
  return false;
}

export function matchesCrashlyticsReportQuery(
  report: CrashlyticsReport,
  rawQuery: string | undefined,
): boolean {
  if (!rawQuery) return true;
  const needle = rawQuery.trim().toLowerCase();
  if (needle.length === 0) return true;
  if (report.reportId.toLowerCase().includes(needle)) return true;
  if (report.name.toLowerCase().includes(needle)) return true;
  if (report.message.toLowerCase().includes(needle)) return true;
  if (report.sdkPlatform.toLowerCase().includes(needle)) return true;
  if (report.code && report.code.toLowerCase().includes(needle)) return true;
  if (report.cause && report.cause.toLowerCase().includes(needle)) return true;
  if (report.userId && report.userId.toLowerCase().includes(needle)) return true;
  if (report.appVersion && report.appVersion.toLowerCase().includes(needle)) return true;
  if (report.region && report.region.toLowerCase().includes(needle)) return true;
  if (
    typeof report.stack === 'string' &&
    report.stack.trim().toLowerCase() !== MISSING_STACK_SENTINEL &&
    report.stack.toLowerCase().includes(needle)
  ) {
    return true;
  }
  if (
    report.symbolicatedStack !== undefined &&
    report.symbolicatedStack.formattedStack.toLowerCase().includes(needle)
  ) {
    return true;
  }
  if (recordContainsNeedle(report.attributes, needle)) return true;
  if (recordContainsNeedle(report.customKeys, needle)) return true;
  for (const crumb of report.breadcrumbs) {
    if (crumb.message.toLowerCase().includes(needle)) return true;
    if (recordContainsNeedle(crumb.attributes, needle)) return true;
  }
  return false;
}

export function matchesCrashlyticsLogQuery(
  entry: CrashlyticsLogEntry,
  rawQuery: string | undefined,
): boolean {
  if (!rawQuery) return true;
  const needle = rawQuery.trim().toLowerCase();
  if (needle.length === 0) return true;
  if (entry.message.toLowerCase().includes(needle)) return true;
  return recordContainsNeedle(entry.attributes, needle);
}

export function matchesCrashlyticsAppQuery(
  app: CrashlyticsAppSummary,
  rawQuery: string | undefined,
): boolean {
  if (!rawQuery) return true;
  const needle = rawQuery.trim().toLowerCase();
  if (needle.length === 0) return true;
  if (app.appId.toLowerCase().includes(needle)) return true;
  if (app.appVersion && app.appVersion.toLowerCase().includes(needle)) return true;
  if (app.region && app.region.toLowerCase().includes(needle)) return true;
  if (app.userId && app.userId.toLowerCase().includes(needle)) return true;
  return false;
}

export interface CrashlyticsReportFilter {
  readonly fatalOnly?: boolean;
  readonly platform?: CrashlyticsSdkPlatform;
  readonly query?: string;
}

export function filterCrashlyticsReports(
  items: readonly CrashlyticsReport[],
  filter: CrashlyticsReportFilter,
): CrashlyticsReport[] {
  return items.filter((report) => {
    if (filter.fatalOnly === true && !report.fatal) return false;
    if (filter.platform !== undefined && report.sdkPlatform !== filter.platform) return false;
    return matchesCrashlyticsReportQuery(report, filter.query);
  });
}

function sequenceOf(reportId: string): number | null {
  const match = SEQUENCE_ID_RE.exec(reportId);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) ? num : null;
}

function windowEndBeforeAnchor(items: readonly CrashlyticsReport[], anchorId: string): number {
  const exactIndex = items.findIndex((item) => item.reportId === anchorId);
  if (exactIndex >= 0) {
    return exactIndex;
  }
  const anchorSeq = sequenceOf(anchorId);
  if (anchorSeq === null) {
    return 0;
  }
  let end = 0;
  for (let i = 0; i < items.length; i += 1) {
    const seq = sequenceOf(items[i]!.reportId);
    if (seq !== null && seq < anchorSeq) {
      end = i + 1;
    }
  }
  return end;
}

export function pageCrashlyticsReports(
  items: readonly CrashlyticsReport[],
  options: {
    readonly limit?: number;
    readonly offset?: number;
    readonly cursor?: ParsedCrashlyticsCursor | null;
  } = {},
): { readonly items: CrashlyticsReport[]; readonly page: CrashlyticsPageMeta } {
  let windowEnd: number;
  if (options.cursor?.kind === 'before') {
    windowEnd = windowEndBeforeAnchor(items, options.cursor.reportId);
  } else {
    const rawOffset =
      options.cursor?.kind === 'offset' ? options.cursor.offset : (options.offset ?? 0);
    const clampedOffset = Math.max(0, Math.floor(rawOffset));
    windowEnd = Math.max(0, items.length - clampedOffset);
  }
  const effectiveLimit = options.limit !== undefined ? Math.max(1, options.limit) : windowEnd;
  const start = Math.max(0, windowEnd - effectiveLimit);
  const slice = items.slice(start, windowEnd);
  const hasMore = start > 0;
  const nextOffset = hasMore ? items.length - start : null;
  const nextCursor = hasMore && slice.length > 0 ? `before:${slice[0]!.reportId}` : null;
  return {
    items: slice,
    page: {
      returned: slice.length,
      total: items.length,
      hasMore,
      nextCursor,
      nextOffset,
    },
  };
}

export function pageCrashlyticsLogs(
  items: readonly CrashlyticsLogEntry[],
  options: {
    readonly limit?: number;
    readonly offset?: number;
    readonly cursor?: ParsedCrashlyticsCursor | null;
  } = {},
): { readonly items: CrashlyticsLogEntry[]; readonly page: CrashlyticsPageMeta } {
  const rawOffset =
    options.cursor?.kind === 'offset' ? options.cursor.offset : (options.offset ?? 0);
  const clampedOffset = Math.max(0, Math.floor(rawOffset));
  const windowEnd = Math.max(0, items.length - clampedOffset);
  const effectiveLimit = options.limit !== undefined ? Math.max(1, options.limit) : windowEnd;
  const start = Math.max(0, windowEnd - effectiveLimit);
  const slice = items.slice(start, windowEnd);
  const hasMore = start > 0;
  const nextOffset = hasMore ? items.length - start : null;
  const nextCursor = hasMore && nextOffset !== null ? `offset:${nextOffset}` : null;
  return {
    items: slice,
    page: {
      returned: slice.length,
      total: items.length,
      hasMore,
      nextCursor,
      nextOffset,
    },
  };
}

export function pageCrashlyticsApps(
  items: readonly CrashlyticsAppSummary[],
  options: {
    readonly limit?: number;
    readonly offset?: number;
    readonly cursor?: ParsedCrashlyticsCursor | null;
  } = {},
): { readonly items: CrashlyticsAppSummary[]; readonly page: CrashlyticsPageMeta } {
  const rawOffset =
    options.cursor?.kind === 'offset' ? options.cursor.offset : (options.offset ?? 0);
  const start = Math.min(items.length, Math.max(0, Math.floor(rawOffset)));
  const end =
    options.limit !== undefined ? Math.min(items.length, start + Math.max(1, options.limit)) : items.length;
  const slice = items.slice(start, end);
  const hasMore = end < items.length;
  return {
    items: slice,
    page: {
      returned: slice.length,
      total: items.length,
      hasMore,
      nextCursor: hasMore ? `offset:${end}` : null,
      nextOffset: hasMore ? end : null,
    },
  };
}

export function buildCrashlyticsExportAppBundle(
  appId: string,
  state: CrashlyticsAppState,
  filters: CrashlyticsExportFilters = {},
): CrashlyticsExportAppBundle {
  const reportFilter: CrashlyticsReportFilter = {
    fatalOnly: filters.fatalOnly,
    platform: filters.platform,
    query: filters.query,
  };
  const reports = filterCrashlyticsReports(state.reports, reportFilter);
  const unsentReports =
    filters.includeUnsent === false
      ? []
      : filterCrashlyticsReports(state.unsentReports, reportFilter);
  const logs =
    filters.includeLogs === false
      ? []
      : state.logs.filter((entry) => matchesCrashlyticsLogQuery(entry, filters.query));
  return {
    appId,
    collectionEnabled: state.collectionEnabled,
    userId: state.userId,
    customKeys: { ...state.customKeys },
    appVersion: state.appVersion,
    region: state.region,
    didCrashOnPreviousExecution: state.didCrashOnPreviousExecution,
    reports,
    unsentReports,
    logs,
    counts: {
      reports: reports.length,
      unsentReports: unsentReports.length,
      logs: logs.length,
      evictedReports: state.evictedReports ?? 0,
      evictedUnsentReports: state.evictedUnsentReports ?? 0,
      evictedLogs: state.evictedLogs ?? 0,
    },
  };
}

export function buildCrashlyticsExportPayload(input: {
  readonly scope: 'report' | 'app' | 'all';
  readonly retention: CrashlyticsRetentionConfig;
  readonly exportedAt: string;
  readonly filters?: CrashlyticsExportFilters;
  readonly app?: CrashlyticsExportAppBundle;
  readonly report?: CrashlyticsExportReportEntry;
  readonly apps?: CrashlyticsExportAppBundle[];
}): CrashlyticsExportPayload {
  const payload: CrashlyticsExportPayload = {
    schemaVersion: 1,
    kind: 'pyric.crashlytics.export',
    exportedAt: input.exportedAt,
    scope: input.scope,
    retention: {
      reportsCap: input.retention.reportsCap,
      logsCap: input.retention.logsCap,
      maxCap: input.retention.maxCap,
    },
  };
  if (input.filters && Object.keys(input.filters).length > 0) {
    payload.filters = input.filters;
  }
  if (input.app !== undefined) {
    payload.app = input.app;
  }
  if (input.report !== undefined) {
    payload.report = input.report;
  }
  if (input.apps !== undefined) {
    payload.apps = input.apps;
  }
  return payload;
}
