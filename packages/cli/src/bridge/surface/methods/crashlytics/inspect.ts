/** Inspect recorded Crashlytics reports, unsent queue, custom keys, and logs for one app. */
import { z } from 'zod';
import {
  MAX_CRASHLYTICS_LOGS,
  MAX_CRASHLYTICS_REPORTS,
} from 'pyric/crashlytics/internal';
import { crashlyticsBrokerFor } from '../../service-handles.js';
import type { MethodRecord } from '../../method-types.js';

function plural(count: number, singular: string, many: string): string {
  return count === 1 ? `${count} ${singular}` : `${count} ${many}`;
}

export default {
  tool: 'crashlytics',
  method: 'inspect',
  runsIn: 'sandbox',
  sdkOrigin: 'pyric',
  effect: 'read',
  signature: 'inspect(appId?, fatalOnly?, limit?, includeLogs?)',
  description: 'Inspect reports, unsent queue, custom keys, and logs for one app.',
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
      .max(MAX_CRASHLYTICS_REPORTS)
      .optional()
      .describe('Maximum number of newest reports, unsent reports, and logs to include (1..256).'),
    includeLogs: z
      .boolean()
      .optional()
      .describe('Include the per-app log ring buffer (defaults to true).'),
  }),
  operation: 'inspect_crashlytics_app',
  example: {},
  async handler(args, ctx) {
    const broker = crashlyticsBrokerFor(ctx);
    const requestedAppId = typeof args.appId === 'string' ? args.appId.trim() : undefined;
    let targetAppId = requestedAppId;
    if (targetAppId === undefined || targetAppId.length === 0) {
      const apps = broker.listApps();
      if (apps.length === 0) {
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
            reportsCap: MAX_CRASHLYTICS_REPORTS,
            logsCap: MAX_CRASHLYTICS_LOGS,
          },
        };
      }
      if (apps.length > 1) {
        const known = apps.map((entry) => entry.appId);
        return {
          ok: false,
          summary: `Multiple Crashlytics apps have state (${known.join(', ')}); pass appId to select one.`,
          data: {
            code: 'invalid_arguments',
            tool: 'crashlytics',
            method: 'inspect',
            field: 'appId',
            fix: `Specify appId as one of: ${known.join(', ')}.`,
            appIds: known,
          },
        };
      }
      targetAppId = apps[0]!.appId;
    }

    const state = broker.getState(targetAppId);
    const fatalOnly = args.fatalOnly === true;
    const includeLogs = args.includeLogs !== false;
    const limit = typeof args.limit === 'number' ? args.limit : undefined;

    let reports = fatalOnly ? state.reports.filter((r) => r.fatal) : state.reports;
    let unsentReports = fatalOnly
      ? state.unsentReports.filter((r) => r.fatal)
      : state.unsentReports;
    let logs = includeLogs ? state.logs : [];

    if (limit !== undefined) {
      reports = reports.slice(-limit);
      unsentReports = unsentReports.slice(-limit);
      logs = logs.slice(-limit);
    }

    const fatalCount = reports.filter((r) => r.fatal).length;
    const summary = `${targetAppId}: ${plural(reports.length, 'report', 'reports')} (${fatalCount} fatal), ${unsentReports.length} unsent, ${plural(logs.length, 'log', 'logs')}`;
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
        reports,
        unsentReports,
        logs,
        totalReportCount: state.reports.length,
        totalUnsentCount: state.unsentReports.length,
        totalLogCount: state.logs.length,
        reportsCap: MAX_CRASHLYTICS_REPORTS,
        logsCap: MAX_CRASHLYTICS_LOGS,
      },
    };
  },
} satisfies MethodRecord;
