/** Inspect recorded Crashlytics reports, unsent queue, custom keys, and logs for one app with paging and search. */
import { z } from 'zod';
import {
  filterCrashlyticsReports,
  hasCrashlyticsSymbolMaps,
  matchesCrashlyticsLogQuery,
  MAX_CRASHLYTICS_RETENTION_CAP,
  mergeCrashlyticsSymbolMaps,
  pageCrashlyticsLogs,
  pageCrashlyticsReports,
  parseCrashlyticsCursor,
  symbolicateCrashlyticsReport,
  type CrashlyticsPageBucket,
  type CrashlyticsPageMeta,
  type CrashlyticsReport,
  type CrashlyticsSdkPlatform,
  type CrashlyticsSymbolMapsInput,
} from 'pyric/crashlytics/internal';
import { crashlyticsBrokerFor } from '../../service-handles.js';
import type { MethodRecord } from '../../method-types.js';
import { resolveCrashlyticsTargetApp } from './resolve-app.js';

const BUCKETS = ['all', 'reports', 'unsent', 'logs'] as const;
const PLATFORMS = ['web', 'android', 'ios', 'flutter'] as const;

function plural(count: number, singular: string, many: string): string {
  return count === 1 ? `${count} ${singular}` : `${count} ${many}`;
}

function emptyPageMeta(total = 0): CrashlyticsPageMeta {
  return {
    returned: 0,
    total,
    hasMore: total > 0,
    nextCursor: null,
    nextOffset: null,
  };
}

export default {
  tool: 'crashlytics',
  method: 'inspect',
  runsIn: 'sandbox',
  sdkOrigin: 'pyric',
  effect: 'read',
  signature:
    "inspect(appId?, fatalOnly?, limit?, includeLogs?, bucket?: 'all' | 'reports' | 'unsent' | 'logs', query?, platform?: 'web' | 'android' | 'ios' | 'flutter', offset?, cursor?, sourceMap?, sourceMaps?, proguardMapping?, dsymMap?)",
  description: 'Inspect reports, unsent queue, custom keys, and logs with search, cursor paging, and optional stack symbolication.',
  args: z.object({
    appId: z
      .string()
      .min(1)
      .optional()
      .describe('Firebase app identifier to inspect. Optional when zero or one app has state.'),
    fatalOnly: z
      .boolean()
      .optional()
      .describe('When true, return only fatal crash reports and unsent fatal reports.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_CRASHLYTICS_RETENTION_CAP)
      .optional()
      .describe(`Maximum number of newest entries per bucket (1..${MAX_CRASHLYTICS_RETENTION_CAP}).`),
    includeLogs: z
      .boolean()
      .optional()
      .describe('Include the per-app log ring buffer (defaults to true).'),
    bucket: z
      .enum(BUCKETS)
      .optional()
      .describe("Bucket to page: 'all', 'reports', 'unsent', or 'logs' (default 'all')."),
    query: z
      .string()
      .optional()
      .describe('Case-insensitive substring search across error name, message, stack, code, attributes, breadcrumbs, and logs.'),
    platform: z
      .enum(PLATFORMS)
      .optional()
      .describe("Filter reports and unsent reports by SDK platform ('web', 'android', 'ios', 'flutter')."),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Zero-based newest-first offset for paging.'),
    cursor: z
      .string()
      .min(1)
      .optional()
      .describe("Paging cursor from a prior inspect call ('before:<reportId>' or 'offset:<n>')."),
    sourceMap: z
      .string()
      .optional()
      .describe('Source Map v3 JSON or inline data: URL (or --sourceMap-file <path>) to symbolicate JS/Web frames.'),
    sourceMaps: z
      .record(z.string(), z.string())
      .optional()
      .describe('Map of bundle filename/URL to Source Map v3 JSON string (or --sourceMaps-file <path>).'),
    proguardMapping: z
      .string()
      .optional()
      .describe('ProGuard / R8 mapping.txt contents (or --proguardMapping-file <path>) to deobfuscate JVM frames.'),
    dsymMap: z
      .string()
      .optional()
      .describe('dSYM JSON or text symbol table (or --dsymMap-file <path>) to symbolicate iOS/Swift frames.'),
  }),
  validate(args, { fail }) {
    if (args.cursor !== undefined && args.offset !== undefined) {
      return fail(
        'Pass either cursor or offset, not both.',
        'Use cursor from a previous inspect page response, or pass a numeric offset.',
        'cursor',
      );
    }
    const parsed = parseCrashlyticsCursor(
      typeof args.cursor === 'string' ? args.cursor : undefined,
    );
    if ('error' in parsed) {
      return fail(
        parsed.error,
        "Pass a cursor returned by inspect (for example 'before:crash-42' or 'offset:50').",
        'cursor',
      );
    }
    if (parsed.cursor?.kind === 'before' && args.bucket === 'logs') {
      return fail(
        "bucket 'logs' uses 'offset:<n>' cursors rather than 'before:<reportId>'.",
        "Pass an 'offset:<n>' cursor returned in page.logs.nextCursor, or pass numeric offset.",
        'cursor',
      );
    }
    return null;
  },
  operation: 'inspect_crashlytics_app',
  example: {},
  async handler(args, ctx) {
    return inspectCrashlyticsBroker(crashlyticsBrokerFor(ctx), args);
  },
} satisfies MethodRecord;

/** Inspects a {@link CrashlyticsBroker} with full filter, bucket, and cursor pagination. */
export function inspectCrashlyticsBroker(
  broker: import('pyric/crashlytics/internal').CrashlyticsBroker,
  args: Record<string, unknown>,
) {
  const retention = broker.getRetention();
  const resolved = resolveCrashlyticsTargetApp(broker, 'inspect', args.appId);
  if (!resolved.ok) {
    return resolved.response;
  }
  const targetAppId = resolved.appId;
  if (targetAppId === null) {
    return {
      ok: true,
      summary: 'No Crashlytics apps recorded.',
      data: {
        appId: null,
        collectionEnabled: true,
        userId: null,
        customKeys: {},
        appVersion: null,
        region: null,
        didCrashOnPreviousExecution: false,
        reports: [],
        unsentReports: [],
        logs: [],
        totalReportCount: 0,
        totalUnsentCount: 0,
        totalLogCount: 0,
        matchedReportCount: 0,
        matchedUnsentCount: 0,
        matchedLogCount: 0,
        reportsCap: retention.reportsCap,
        logsCap: retention.logsCap,
        maxRetentionCap: retention.maxCap,
        evictedReports: 0,
        evictedUnsentReports: 0,
        evictedLogs: 0,
        page: {
          reports: emptyPageMeta(0),
          unsent: emptyPageMeta(0),
          logs: emptyPageMeta(0),
        },
      },
    };
  }

  const state = broker.getState(targetAppId);
  const fatalOnly = args.fatalOnly === true;
  const includeLogs = args.includeLogs !== false;
  const bucket = (args.bucket as CrashlyticsPageBucket | undefined) ?? 'all';
  const platform = args.platform as CrashlyticsSdkPlatform | undefined;
  const query = typeof args.query === 'string' ? args.query : undefined;
  const limit = typeof args.limit === 'number' ? args.limit : undefined;
  const offset = typeof args.offset === 'number' ? args.offset : undefined;
  const parsedCursor = parseCrashlyticsCursor(
    typeof args.cursor === 'string' ? args.cursor : undefined,
  );
  const cursor = 'cursor' in parsedCursor ? parsedCursor.cursor : null;

  const overrideMaps: CrashlyticsSymbolMapsInput = {
    sourceMap: typeof args.sourceMap === 'string' ? args.sourceMap : undefined,
    sourceMaps:
      typeof args.sourceMaps === 'object' && args.sourceMaps !== null && !Array.isArray(args.sourceMaps)
        ? (args.sourceMaps as Record<string, string>)
        : undefined,
    proguardMapping: typeof args.proguardMapping === 'string' ? args.proguardMapping : undefined,
    dsymMap: typeof args.dsymMap === 'string' ? args.dsymMap : undefined,
  };
  const effectiveMaps = mergeCrashlyticsSymbolMaps(
    broker.getSymbolMaps(targetAppId),
    overrideMaps,
  );
  const symbolicateItem = (item: CrashlyticsReport): CrashlyticsReport =>
    hasCrashlyticsSymbolMaps(effectiveMaps) || (typeof item.stack === 'string' && item.stack.includes('sourceMappingURL=data:'))
      ? symbolicateCrashlyticsReport(item, effectiveMaps)
      : item;

  const symbolicatedReports = state.reports.map(symbolicateItem);
  const symbolicatedUnsent = state.unsentReports.map(symbolicateItem);

  const filteredReports = filterCrashlyticsReports(symbolicatedReports, {
    fatalOnly,
    platform,
    query,
  });
  const filteredUnsent = filterCrashlyticsReports(symbolicatedUnsent, {
    fatalOnly,
    platform,
    query,
  });
  const filteredLogs = includeLogs
    ? state.logs.filter((entry) => matchesCrashlyticsLogQuery(entry, query))
    : [];

  const wantReports = bucket === 'all' || bucket === 'reports';
  const wantUnsent = bucket === 'all' || bucket === 'unsent';
  const wantLogs = includeLogs && (bucket === 'all' || bucket === 'logs');

  const reportsPage = wantReports
    ? pageCrashlyticsReports(filteredReports, { limit, offset, cursor })
    : { items: [], page: emptyPageMeta(filteredReports.length) };
  const unsentPage = wantUnsent
    ? pageCrashlyticsReports(filteredUnsent, { limit, offset, cursor })
    : { items: [], page: emptyPageMeta(filteredUnsent.length) };
  const logsPage = wantLogs
    ? pageCrashlyticsLogs(filteredLogs, {
        limit,
        offset,
        cursor: cursor?.kind === 'offset' ? cursor : null,
      })
    : { items: [], page: emptyPageMeta(filteredLogs.length) };

  const fatalCount = reportsPage.items.filter((r) => r.fatal).length;
  const symbolicatedCount =
    reportsPage.items.filter((r) => r.symbolicatedStack?.symbolicated).length +
    unsentPage.items.filter((r) => r.symbolicatedStack?.symbolicated).length;
  const symbolicatedSuffix =
    symbolicatedCount > 0 ? `, ${symbolicatedCount} symbolicated` : '';
  const summary = `${targetAppId}: ${plural(reportsPage.items.length, 'report', 'reports')} (${fatalCount} fatal), ${unsentPage.items.length} unsent, ${plural(logsPage.items.length, 'log', 'logs')}${symbolicatedSuffix}`;
  return {
    ok: true,
    summary,
    data: {
      appId: targetAppId,
      collectionEnabled: state.collectionEnabled,
      userId: state.userId,
      customKeys: state.customKeys,
      appVersion: state.appVersion,
      region: state.region,
      didCrashOnPreviousExecution: state.didCrashOnPreviousExecution,
      reports: reportsPage.items,
      unsentReports: unsentPage.items,
      logs: logsPage.items,
      totalReportCount: state.reports.length,
      totalUnsentCount: state.unsentReports.length,
      totalLogCount: state.logs.length,
      matchedReportCount: filteredReports.length,
      matchedUnsentCount: filteredUnsent.length,
      matchedLogCount: filteredLogs.length,
      reportsCap: retention.reportsCap,
      logsCap: retention.logsCap,
      maxRetentionCap: retention.maxCap,
      evictedReports: state.evictedReports ?? 0,
      evictedUnsentReports: state.evictedUnsentReports ?? 0,
      evictedLogs: state.evictedLogs ?? 0,
      page: {
        reports: reportsPage.page,
        unsent: unsentPage.page,
        logs: logsPage.page,
      },
    },
  };
}
