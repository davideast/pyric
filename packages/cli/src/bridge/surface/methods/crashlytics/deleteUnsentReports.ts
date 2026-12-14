/** Drop queued unsent Crashlytics reports without sending them for one app. */
import { z } from 'zod';
import { crashlyticsBrokerFor } from '../../service-handles.js';
import type { MethodRecord } from '../../method-types.js';
import { resolveCrashlyticsTargetApp } from './resolve-app.js';

export default {
  tool: 'crashlytics',
  method: 'deleteUnsentReports',
  runsIn: 'sandbox',
  sdkOrigin: 'pyric',
  effect: 'write',
  signature: 'deleteUnsentReports(appId?)',
  description: 'Drop queued unsent reports without sending them for an app.',
  args: z.object({
    appId: z
      .string()
      .min(1)
      .optional()
      .describe('Target Firebase app identifier. Optional when zero or one app has state.'),
  }),
  operation: 'delete_crashlytics_unsent_reports',
  example: { appId: 'default' },
  async handler(args, ctx) {
    const broker = crashlyticsBrokerFor(ctx);
    const resolved = resolveCrashlyticsTargetApp(broker, 'deleteUnsentReports', args.appId);
    if (!resolved.ok) {
      return resolved.response;
    }
    if (resolved.appId === null) {
      return {
        ok: true,
        summary: 'No Crashlytics apps recorded; 0 unsent reports deleted.',
        data: {
          appId: null,
          deletedCount: 0,
          remainingUnsentCount: 0,
        },
      };
    }
    const targetAppId = resolved.appId;
    const result = broker.deleteUnsentReports(targetAppId);
    const state = broker.getState(targetAppId);
    const summary =
      result.deletedCount === 0
        ? `${targetAppId}: no unsent reports to delete.`
        : `${targetAppId}: deleted ${result.deletedCount} unsent report(s).`;
    return {
      ok: true,
      summary,
      data: {
        appId: targetAppId,
        deletedCount: result.deletedCount,
        remainingUnsentCount: state.unsentReports.length,
      },
    };
  },
} satisfies MethodRecord;
