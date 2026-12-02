/** List every Firebase app with recorded Crashlytics state in the sandbox. */
import { z } from 'zod';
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
  signature: 'list()',
  description: 'List apps with recorded Crashlytics telemetry and their counts.',
  args: z.object({}),
  operation: 'list_crashlytics_apps',
  example: {},
  async handler(_args, ctx) {
    const apps = crashlyticsBrokerFor(ctx).listApps();
    let totalReports = 0;
    let totalFatal = 0;
    let totalLogs = 0;
    for (const app of apps) {
      totalReports += app.reportCount;
      totalFatal += app.fatalCount;
      totalLogs += app.logCount;
    }
    const summary =
      apps.length === 0
        ? '0 apps, 0 reports, 0 logs'
        : `${plural(apps.length, 'app', 'apps')}, ${plural(totalReports, 'report', 'reports')} (${totalFatal} fatal), ${plural(totalLogs, 'log', 'logs')}`;
    return {
      ok: true,
      summary,
      data: { apps },
    };
  },
} satisfies MethodRecord;
