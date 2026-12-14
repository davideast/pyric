/**
 * Shared target-app resolution for Crashlytics surface methods so single-app
 * sandboxes auto-select while multi-app sandboxes require an explicit `appId`.
 */
import {
  DEFAULT_CRASHLYTICS_APP_ID,
  type CrashlyticsBroker,
} from 'pyric/crashlytics/internal';
import type { OperationResult } from '../../types.js';

export type ResolvedCrashlyticsApp =
  | { readonly ok: true; readonly appId: string | null }
  | { readonly ok: false; readonly response: OperationResult };

export function resolveCrashlyticsTargetApp(
  broker: CrashlyticsBroker,
  method: string,
  rawAppId: unknown,
  options: { readonly defaultWhenEmpty?: boolean } = {},
): ResolvedCrashlyticsApp {
  const requested = typeof rawAppId === 'string' ? rawAppId.trim() : '';
  if (requested.length > 0) {
    return { ok: true, appId: requested };
  }
  const apps = broker.listApps();
  if (apps.length === 0) {
    return {
      ok: true,
      appId: options.defaultWhenEmpty === true ? DEFAULT_CRASHLYTICS_APP_ID : null,
    };
  }
  if (apps.length > 1) {
    const known = apps.map((entry) => entry.appId);
    return {
      ok: false,
      response: {
        ok: false,
        summary: `Multiple Crashlytics apps have state (${known.join(', ')}); pass appId to select one.`,
        data: {
          code: 'invalid_arguments',
          tool: 'crashlytics',
          method,
          field: 'appId',
          fix: `Specify appId as one of: ${known.join(', ')}.`,
          appIds: known,
        },
      },
    };
  }
  return { ok: true, appId: apps[0]!.appId };
}
