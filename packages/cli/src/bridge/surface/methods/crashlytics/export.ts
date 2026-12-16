/** Export a versioned JSON bundle of local Crashlytics reports and logs (zero egress). */
import { z } from 'zod';
import {
  buildCrashlyticsExportAppBundle,
  buildCrashlyticsExportPayload,
  type CrashlyticsExportFilters,
  type CrashlyticsExportReportEntry,
  type CrashlyticsSdkPlatform,
} from 'pyric/crashlytics/internal';
import { crashlyticsBrokerFor } from '../../service-handles.js';
import type { MethodRecord } from '../../method-types.js';
import { resolveCrashlyticsTargetApp } from './resolve-app.js';

const PLATFORMS = ['web', 'android', 'ios', 'flutter'] as const;

function plural(count: number, singular: string, many: string): string {
  return count === 1 ? `${count} ${singular}` : `${count} ${many}`;
}

export default {
  tool: 'crashlytics',
  method: 'export',
  runsIn: 'sandbox',
  sdkOrigin: 'pyric',
  effect: 'read',
  signature:
    "export(appId?, all?, reportId?, fatalOnly?, query?, platform?: 'web' | 'android' | 'ios' | 'flutter', includeUnsent?, includeLogs?)",
  description: 'Export versioned Crashlytics JSON payload for a report, app, or all apps.',
  args: z.object({
    appId: z
      .string()
      .min(1)
      .optional()
      .describe('Firebase app identifier to export. Optional when zero or one app has state.'),
    all: z
      .boolean()
      .optional()
      .describe('Export Crashlytics telemetry for every app with recorded state.'),
    reportId: z
      .string()
      .min(1)
      .optional()
      .describe('Export a single crash report by reportId (searches reports and unsentReports).'),
    fatalOnly: z
      .boolean()
      .optional()
      .describe('When true, export only fatal crash reports.'),
    query: z
      .string()
      .optional()
      .describe('Case-insensitive substring filter applied to exported reports and logs.'),
    platform: z
      .enum(PLATFORMS)
      .optional()
      .describe("Filter exported reports by SDK platform ('web', 'android', 'ios', 'flutter')."),
    includeUnsent: z
      .boolean()
      .optional()
      .describe('Include queued unsentReports in app/all exports (default true).'),
    includeLogs: z
      .boolean()
      .optional()
      .describe('Include per-app log entries in app/all exports (default true).'),
  }),
  validate(args, { fail }) {
    const hasAppId = typeof args.appId === 'string' && args.appId.trim().length > 0;
    const hasReportId = typeof args.reportId === 'string' && args.reportId.trim().length > 0;
    if (args.all === true && hasAppId) {
      return fail(
        'Pass either appId or all: true, not both.',
        'Omit all when exporting one appId, or omit appId when exporting all apps.',
        'all',
      );
    }
    if (args.all === true && hasReportId) {
      return fail(
        'Pass either reportId or all: true, not both.',
        'Omit all when exporting a single reportId.',
        'reportId',
      );
    }
    return null;
  },
  operation: 'export_crashlytics_payload',
  example: {},
  async handler(args, ctx) {
    return exportCrashlyticsBroker(crashlyticsBrokerFor(ctx), args);
  },
} satisfies MethodRecord;

/** Exports filtered telemetry from a {@link CrashlyticsBroker}. */
export function exportCrashlyticsBroker(
  broker: import('pyric/crashlytics/internal').CrashlyticsBroker,
  args: Record<string, unknown>,
) {
  const retention = broker.getRetention();
  const exportedAt = new Date(broker.nowMs()).toISOString();
  const reportId = typeof args.reportId === 'string' ? args.reportId.trim() : '';

  if (reportId.length > 0) {
    const requestedAppId = typeof args.appId === 'string' ? args.appId.trim() : '';
    const candidateAppIds =
      requestedAppId.length > 0
        ? [requestedAppId]
        : broker.listApps().map((entry) => entry.appId);
    let found: CrashlyticsExportReportEntry | undefined;
    for (const candidate of candidateAppIds) {
      const state = broker.getState(candidate);
      const sent = state.reports.find((r) => r.reportId === reportId);
      if (sent !== undefined) {
        found = { ...sent, bucket: 'reports' };
        break;
      }
      const unsent = state.unsentReports.find((r) => r.reportId === reportId);
      if (unsent !== undefined) {
        found = { ...unsent, bucket: 'unsent' };
        break;
      }
    }
    if (found === undefined) {
      const scopeHint =
        requestedAppId.length > 0 ? ` in app '${requestedAppId}'` : '';
      return {
        ok: false,
        summary: `Crashlytics report '${reportId}' was not found${scopeHint}.`,
        data: {
          code: 'not_found',
          tool: 'crashlytics',
          method: 'export',
          field: 'reportId',
          reportId,
          fix: 'Run crashlytics.inspect to list currently retained reportIds.',
        },
      };
    }
    const payload = buildCrashlyticsExportPayload({
      scope: 'report',
      retention,
      exportedAt,
      report: found,
    });
    return {
      ok: true,
      summary: `Exported report ${found.reportId} (${found.name}) from ${found.appId}.`,
      data: payload,
    };
  }

  const filters: CrashlyticsExportFilters = {};
  if (args.fatalOnly === true) filters.fatalOnly = true;
  if (typeof args.query === 'string' && args.query.trim().length > 0) {
    filters.query = args.query.trim();
  }
  if (args.platform !== undefined) {
    filters.platform = args.platform as CrashlyticsSdkPlatform;
  }
  if (args.includeUnsent === false) filters.includeUnsent = false;
  if (args.includeLogs === false) filters.includeLogs = false;

  if (args.all === true) {
    const apps = broker
      .listApps()
      .map((summary) =>
        buildCrashlyticsExportAppBundle(summary.appId, broker.getState(summary.appId), filters),
      );
    const reportCount = apps.reduce((acc, item) => acc + item.counts.reports, 0);
    const unsentCount = apps.reduce((acc, item) => acc + item.counts.unsentReports, 0);
    const logCount = apps.reduce((acc, item) => acc + item.counts.logs, 0);
    const payload = buildCrashlyticsExportPayload({
      scope: 'all',
      retention,
      exportedAt,
      filters,
      apps,
    });
    return {
      ok: true,
      summary: `Exported ${plural(apps.length, 'app', 'apps')} (${plural(reportCount, 'report', 'reports')}, ${unsentCount} unsent, ${plural(logCount, 'log', 'logs')}).`,
      data: payload,
    };
  }

  const resolved = resolveCrashlyticsTargetApp(broker, 'export', args.appId);
  if (!resolved.ok) {
    return resolved.response;
  }
  if (resolved.appId === null) {
    const payload = buildCrashlyticsExportPayload({
      scope: 'all',
      retention,
      exportedAt,
      filters,
      apps: [],
    });
    return {
      ok: true,
      summary: 'Exported 0 apps (0 reports, 0 unsent, 0 logs).',
      data: payload,
    };
  }

  const bundle = buildCrashlyticsExportAppBundle(
    resolved.appId,
    broker.getState(resolved.appId),
    filters,
  );
  const payload = buildCrashlyticsExportPayload({
    scope: 'app',
    retention,
    exportedAt,
    filters,
    app: bundle,
  });
  return {
    ok: true,
    summary: `Exported ${resolved.appId}: ${plural(bundle.counts.reports, 'report', 'reports')}, ${bundle.counts.unsentReports} unsent, ${plural(bundle.counts.logs, 'log', 'logs')}.`,
    data: payload,
  };
}
