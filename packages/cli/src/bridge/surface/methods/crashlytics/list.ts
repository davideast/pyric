/** List Firebase apps with recorded Crashlytics state in the sandbox, with optional search and paging. */
import { z } from 'zod';
import {
  matchesCrashlyticsAppQuery,
  pageCrashlyticsApps,
  parseCrashlyticsCursor,
} from 'pyric/crashlytics/internal';
import { crashlyticsBrokerFor } from '../../service-handles.js';
import type { MethodRecord } from '../../method-types.js';

function plural(count: number, singular: string, many: string): string {
  return count === 1 ? `${count} ${singular}` : `${count} ${many}`;
}

export default {
  tool: 'crashlytics',
  method: 'list',
  runsIn: 'sandbox',
  sdkOrigin: 'pyric',
  effect: 'read',
  signature: 'list(query?, limit?, offset?, cursor?)',
  description: 'List apps with recorded Crashlytics telemetry, counts, and retention caps.',
  args: z.object({
    query: z
      .string()
      .optional()
      .describe('Case-insensitive substring filter over appId, appVersion, region, and userId.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(256)
      .optional()
      .describe('Maximum number of apps to return in one page (1..256).'),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Zero-based offset into the sorted matching app list.'),
    cursor: z
      .string()
      .min(1)
      .optional()
      .describe("Paging cursor from a prior list call ('offset:<n>')."),
  }),
  validate(args, { fail }) {
    if (args.cursor !== undefined && args.offset !== undefined) {
      return fail(
        'Pass either cursor or offset, not both.',
        'Use cursor from a previous page response, or pass a numeric offset.',
        'cursor',
      );
    }
    const parsed = parseCrashlyticsCursor(
      typeof args.cursor === 'string' ? args.cursor : undefined,
    );
    if ('error' in parsed) {
      return fail(parsed.error, "Pass a cursor returned by list (for example 'offset:20').", 'cursor');
    }
    if (parsed.cursor?.kind === 'before') {
      return fail(
        "crashlytics.list uses 'offset:<n>' cursors rather than 'before:<reportId>'.",
        "Pass an 'offset:<n>' cursor returned by list, or use numeric offset.",
        'cursor',
      );
    }
    return null;
  },
  operation: 'list_crashlytics_apps',
  example: {},
  async handler(args, ctx) {
    const broker = crashlyticsBrokerFor(ctx);
    const allApps = broker.listApps();
    const retention = broker.getRetention();
    const query = typeof args.query === 'string' ? args.query : undefined;
    const matchedApps = allApps.filter((app) => matchesCrashlyticsAppQuery(app, query));
    const parsed = parseCrashlyticsCursor(
      typeof args.cursor === 'string' ? args.cursor : undefined,
    );
    const cursor = 'cursor' in parsed ? parsed.cursor : null;
    const paged = pageCrashlyticsApps(matchedApps, {
      limit: typeof args.limit === 'number' ? args.limit : undefined,
      offset: typeof args.offset === 'number' ? args.offset : undefined,
      cursor,
    });
    const apps = paged.items;
    let totalReports = 0;
    let totalFatal = 0;
    let totalLogs = 0;
    for (const app of apps) {
      totalReports += app.reportCount;
      totalFatal += app.fatalCount;
      totalLogs += app.logCount;
    }
    const baseSummary =
      apps.length === 0
        ? '0 apps, 0 reports, 0 logs'
        : `${plural(apps.length, 'app', 'apps')}, ${plural(totalReports, 'report', 'reports')} (${totalFatal} fatal), ${plural(totalLogs, 'log', 'logs')}`;
    const summary = paged.page.hasMore
      ? `${baseSummary} (showing ${apps.length} of ${matchedApps.length}; nextCursor ${paged.page.nextCursor})`
      : baseSummary;
    return {
      ok: true,
      summary,
      data: {
        apps,
        totalApps: allApps.length,
        matchedApps: matchedApps.length,
        hasMore: paged.page.hasMore,
        nextCursor: paged.page.nextCursor,
        nextOffset: paged.page.nextOffset,
        reportsCap: retention.reportsCap,
        logsCap: retention.logsCap,
        maxRetentionCap: retention.maxCap,
      },
    };
  },
} satisfies MethodRecord;
