/** Clear recorded Crashlytics reports and/or logs for one app or all apps. */
import { z } from 'zod';
import type { CrashlyticsClearScope } from 'pyric/crashlytics/internal';
import { crashlyticsBrokerFor } from '../../service-handles.js';
import type { MethodRecord } from '../../method-types.js';

const CLEAR_SCOPES = ['reports', 'logs', 'all'] as const;

export default {
  tool: 'crashlytics',
  method: 'clear',
  runsIn: 'sandbox',
  sdkOrigin: 'pyric',
  effect: 'write',
  signature: "clear(appId?, all?, scope?: 'reports' | 'logs' | 'all')",
  description: 'Clear reports and/or logs for appId or all apps (all: true).',
  args: z.object({
    appId: z
      .string()
      .min(1)
      .optional()
      .describe('Target Firebase app identifier to clear. Required unless all is true.'),
    all: z
      .boolean()
      .optional()
      .describe('Explicitly clear Crashlytics state across every app.'),
    scope: z
      .enum(CLEAR_SCOPES)
      .optional()
      .describe("Which buffers to clear: 'reports', 'logs', or 'all' (default 'all')."),
  }),
  validate(args, { fail }) {
    const hasAppId = typeof args.appId === 'string' && args.appId.trim().length > 0;
    const clearAll = args.all === true;
    if (!hasAppId && !clearAll) {
      return fail(
        'Specify either appId to clear one app or all: true to clear every app.',
        "Pass { appId: '<appId>' } or { all: true }.",
        'appId',
      );
    }
    if (hasAppId && clearAll) {
      return fail(
        'Pass either appId or all: true, not both.',
        'Omit all when targeting a single appId, or omit appId when passing all: true.',
        'all',
      );
    }
    return null;
  },
  operation: 'clear_crashlytics_app',
  example: { appId: 'default' },
  async handler(args, ctx) {
    const broker = crashlyticsBrokerFor(ctx);
    const scope = (args.scope as CrashlyticsClearScope | undefined) ?? 'all';
    const result =
      args.all === true
        ? broker.clearAll(scope)
        : broker.clearApp(String(args.appId).trim(), scope);
    const total =
      result.clearedReports + result.clearedUnsentReports + result.clearedLogs;
    const summary =
      total === 0 && result.appIds.length === 0
        ? 'No matching Crashlytics entries to clear.'
        : `Cleared ${result.clearedReports} report(s), ${result.clearedUnsentReports} unsent, ${result.clearedLogs} log(s) across ${result.appIds.join(', ')}.`;
    return {
      ok: true,
      summary,
      data: {
        scope,
        ...result,
      },
    };
  },
} satisfies MethodRecord;
