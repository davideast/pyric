/** Flush queued unsent Crashlytics reports into the sent report list for one app. */
import { z } from 'zod';
import { crashlyticsBrokerFor } from '../../service-handles.js';
import type { MethodRecord } from '../../method-types.js';
import { resolveCrashlyticsTargetApp } from './resolve-app.js';

export default {
  tool: 'crashlytics',
  method: 'sendUnsentReports',
  runsIn: 'sandbox',
  sdkOrigin: 'pyric',
  effect: 'write',
  signature: 'sendUnsentReports(appId?)',
  description: 'Flush queued unsent reports into sent reports for an app.',
  args: z.object({
    appId: z
      .string()
      .min(1)
      .optional()
      .describe('Target Firebase app identifier. Optional when zero or one app has state.'),
  }),
  operation: 'send_crashlytics_unsent_reports',
  example: { appId: 'default' },
  async handler(args, ctx) {
    const broker = crashlyticsBrokerFor(ctx);
    const resolved = resolveCrashlyticsTargetApp(broker, 'sendUnsentReports', args.appId);
    if (!resolved.ok) {
      return resolved.response;
    }
    if (resolved.appId === null) {
      return {
        ok: true,
        summary: 'No Crashlytics apps recorded; 0 unsent reports sent.',
        data: {
          appId: null,
          sentCount: 0,
          remainingUnsentCount: 0,
          reportCount: 0,
        },
      };
    }
    const targetAppId = resolved.appId;
    const result = broker.sendUnsentReports(targetAppId);
    const state = broker.getState(targetAppId);
    const summary =
      result.sentCount === 0
        ? `${targetAppId}: no unsent reports to send.`
        : `${targetAppId}: sent ${result.sentCount} unsent report(s).`;
    return {
      ok: true,
      summary,
      data: {
        appId: targetAppId,
        sentCount: result.sentCount,
        remainingUnsentCount: state.unsentReports.length,
        reportCount: state.reports.length,
      },
    };
  },
} satisfies MethodRecord;
