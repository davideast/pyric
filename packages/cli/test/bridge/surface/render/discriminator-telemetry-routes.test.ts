import { describe, expect, it } from 'bun:test';
import {
  CRASHLYTICS_ROUTES,
  manageCrashlyticsSchema,
} from '../../../../src/bridge/surface/render/discriminator-telemetry-routes.js';

describe('discriminator telemetry routes', () => {
  it('maps manage_crashlytics actions to canonical operations', () => {
    expect(CRASHLYTICS_ROUTES.map((r) => [r.action, r.operation])).toEqual([
      ['list', 'list_crashlytics_apps'],
      ['inspect', 'inspect_crashlytics_app'],
      ['clear', 'clear_crashlytics_app'],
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
    expect(manageCrashlyticsSchema.safeParse({ action: 'list' }).success).toBe(true);
  });
});
