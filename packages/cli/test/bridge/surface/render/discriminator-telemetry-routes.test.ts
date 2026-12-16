import { describe, expect, it } from 'bun:test';
import {
  APP_CHECK_ROUTES,
  CRASHLYTICS_ROUTES,
  manageAppCheckSchema,
  manageCrashlyticsSchema,
} from '../../../../src/bridge/surface/render/discriminator-telemetry-routes.js';

describe('discriminator telemetry routes', () => {
  it('maps manage_crashlytics actions to canonical operations', () => {
    expect(CRASHLYTICS_ROUTES.map((r) => [r.action, r.operation])).toEqual([
      ['list', 'list_crashlytics_apps'],
      ['inspect', 'inspect_crashlytics_app'],
      ['clear', 'clear_crashlytics_app'],
      ['set_collection_enabled', 'set_crashlytics_collection_enabled'],
      ['send_unsent_reports', 'send_crashlytics_unsent_reports'],
      ['delete_unsent_reports', 'delete_crashlytics_unsent_reports'],
      ['set_retention', 'set_crashlytics_retention'],
      ['export', 'export_crashlytics_payload'],
    ]);
  });

  it('translates optional arguments cleanly without inventing undefined fields', () => {
    const inspectRoute = CRASHLYTICS_ROUTES.find((r) => r.action === 'inspect')!;
    expect(inspectRoute.translate({ action: 'inspect', appId: 'app-1', fatalOnly: true })).toEqual({
      appId: 'app-1',
      fatalOnly: true,
    });
    const clearRoute = CRASHLYTICS_ROUTES.find((r) => r.action === 'clear')!;
    expect(clearRoute.translate({ action: 'clear', all: true, scope: 'logs' })).toEqual({
      all: true,
      scope: 'logs',
    });
    const toggleRoute = CRASHLYTICS_ROUTES.find((r) => r.action === 'set_collection_enabled')!;
    expect(
      toggleRoute.translate({ action: 'set_collection_enabled', appId: 'app-1', enabled: false }),
    ).toEqual({
      appId: 'app-1',
      enabled: false,
    });
    expect(
      toggleRoute.translate({ action: 'set_collection_enabled', enabled: null }),
    ).toEqual({ enabled: null });
    const sendRoute = CRASHLYTICS_ROUTES.find((r) => r.action === 'send_unsent_reports')!;
    expect(sendRoute.translate({ action: 'send_unsent_reports', appId: 'app-1' })).toEqual({
      appId: 'app-1',
    });
    const deleteRoute = CRASHLYTICS_ROUTES.find((r) => r.action === 'delete_unsent_reports')!;
    expect(deleteRoute.translate({ action: 'delete_unsent_reports' })).toEqual({});
    const retentionRoute = CRASHLYTICS_ROUTES.find((r) => r.action === 'set_retention')!;
    expect(
      retentionRoute.translate({ action: 'set_retention', reportsCap: 512, logsCap: 1024 }),
    ).toEqual({
      reportsCap: 512,
      logsCap: 1024,
    });
    const exportRoute = CRASHLYTICS_ROUTES.find((r) => r.action === 'export')!;
    expect(
      exportRoute.translate({
        action: 'export',
        appId: 'app-1',
        fatalOnly: true,
        includeLogs: false,
      }),
    ).toEqual({
      appId: 'app-1',
      fatalOnly: true,
      includeLogs: false,
    });
    expect(
      inspectRoute.translate({
        action: 'inspect',
        appId: 'app-1',
        bucket: 'reports',
        query: 'TypeError',
        platform: 'ios',
        cursor: 'before:crash-9',
        limit: 50,
        sourceMap: '{"version":3,"sources":[],"mappings":""}',
        proguardMapping: 'a.b -> c.d:',
        dsymMap: '{"symbols":[]}',
      }),
    ).toEqual({
      appId: 'app-1',
      bucket: 'reports',
      query: 'TypeError',
      platform: 'ios',
      cursor: 'before:crash-9',
      limit: 50,
      sourceMap: '{"version":3,"sources":[],"mappings":""}',
      proguardMapping: 'a.b -> c.d:',
      dsymMap: '{"symbols":[]}',
    });
    expect(manageCrashlyticsSchema.safeParse({ action: 'list' }).success).toBe(true);
    expect(
      manageCrashlyticsSchema.safeParse({ action: 'set_collection_enabled', enabled: false })
        .success,
    ).toBe(true);
    expect(
      manageCrashlyticsSchema.safeParse({ action: 'set_retention', reportsCap: 512 }).success,
    ).toBe(true);
    expect(
      manageCrashlyticsSchema.safeParse({ action: 'export', all: true }).success,
    ).toBe(true);
  });

  it('maps manage_app_check actions to canonical operations', () => {
    expect(APP_CHECK_ROUTES.map((r) => [r.action, r.operation])).toEqual([
      ['status', 'get_app_check_status'],
      ['tokens', 'list_app_check_tokens'],
      ['consumed', 'list_app_check_consumed'],
      ['clear_consumed', 'clear_app_check_consumed'],
    ]);
    const tokensRoute = APP_CHECK_ROUTES.find((r) => r.action === 'tokens')!;
    expect(tokensRoute.translate({ action: 'tokens', appId: 'app-1', includeExpired: false, limit: 10 })).toEqual({
      appId: 'app-1',
      includeExpired: false,
      limit: 10,
    });
    const clearRoute = APP_CHECK_ROUTES.find((r) => r.action === 'clear_consumed')!;
    expect(clearRoute.translate({ action: 'clear_consumed', all: true })).toEqual({ all: true });
    expect(manageAppCheckSchema.safeParse({ action: 'status' }).success).toBe(true);
  });
});
