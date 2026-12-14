/** Configure bounded per-app Crashlytics ring-buffer retention caps (1..2048). */
import { z } from 'zod';
import {
  MAX_CRASHLYTICS_RETENTION_CAP,
  MIN_CRASHLYTICS_RETENTION_CAP,
} from 'pyric/crashlytics/internal';
import { crashlyticsBrokerFor } from '../../service-handles.js';
import type { MethodRecord } from '../../method-types.js';

export default {
  tool: 'crashlytics',
  method: 'setRetention',
  runsIn: 'sandbox',
  sdkOrigin: 'pyric',
  effect: 'write',
  signature: 'setRetention(reportsCap?, logsCap?)',
  description: `Set bounded per-app report and log ring-buffer caps (${MIN_CRASHLYTICS_RETENTION_CAP}..${MAX_CRASHLYTICS_RETENTION_CAP}).`,
  args: z.object({
    reportsCap: z
      .number()
      .int()
      .min(MIN_CRASHLYTICS_RETENTION_CAP)
      .max(MAX_CRASHLYTICS_RETENTION_CAP)
      .optional()
      .describe(
        `Maximum reports and unsent reports retained per app (${MIN_CRASHLYTICS_RETENTION_CAP}..${MAX_CRASHLYTICS_RETENTION_CAP}, default 256).`,
      ),
    logsCap: z
      .number()
      .int()
      .min(MIN_CRASHLYTICS_RETENTION_CAP)
      .max(MAX_CRASHLYTICS_RETENTION_CAP)
      .optional()
      .describe(
        `Maximum log entries retained per app (${MIN_CRASHLYTICS_RETENTION_CAP}..${MAX_CRASHLYTICS_RETENTION_CAP}, default 256).`,
      ),
  }),
  validate(args, { fail }) {
    if (args.reportsCap === undefined && args.logsCap === undefined) {
      return fail(
        'Specify at least one of reportsCap or logsCap.',
        'Pass { reportsCap: 512 } or { logsCap: 512 } (1..2048).',
        'reportsCap',
      );
    }
    return null;
  },
  operation: 'set_crashlytics_retention',
  example: { reportsCap: 512, logsCap: 512 },
  async handler(args, ctx) {
    const broker = crashlyticsBrokerFor(ctx);
    const result = broker.setRetention({
      reportsCap: typeof args.reportsCap === 'number' ? args.reportsCap : undefined,
      logsCap: typeof args.logsCap === 'number' ? args.logsCap : undefined,
    });
    const trimmedParts: string[] = [];
    if (result.trimmedReports > 0) trimmedParts.push(`${result.trimmedReports} report(s)`);
    if (result.trimmedUnsentReports > 0) {
      trimmedParts.push(`${result.trimmedUnsentReports} unsent`);
    }
    if (result.trimmedLogs > 0) trimmedParts.push(`${result.trimmedLogs} log(s)`);
    const trimSuffix =
      trimmedParts.length > 0 ? ` Trimmed ${trimmedParts.join(', ')}.` : '';
    return {
      ok: true,
      summary: `Crashlytics retention caps set to ${result.reportsCap} reports, ${result.logsCap} logs per app (max ${result.maxCap}).${trimSuffix}`,
      data: result,
    };
  },
} satisfies MethodRecord;
