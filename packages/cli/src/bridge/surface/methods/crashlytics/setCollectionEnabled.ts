/** Toggle Crashlytics collection for one app (`false` queues new reports as unsent). */
import { z } from 'zod';
import { crashlyticsBrokerFor } from '../../service-handles.js';
import type { MethodRecord } from '../../method-types.js';
import { resolveCrashlyticsTargetApp } from './resolve-app.js';

export default {
  tool: 'crashlytics',
  method: 'setCollectionEnabled',
  runsIn: 'sandbox',
  sdkOrigin: 'pyric',
  effect: 'write',
  signature: 'setCollectionEnabled(enabled, appId?)',
  description: 'Toggle collection for an app (false queues new reports as unsent).',
  args: z.object({
    enabled: z
      .boolean()
      .nullable()
      .describe('Whether Crashlytics collection is enabled (null resets to enabled).'),
    appId: z
      .string()
      .min(1)
      .optional()
      .describe('Target Firebase app identifier. Optional when zero or one app has state.'),
  }),
  operation: 'set_crashlytics_collection_enabled',
  example: { appId: 'default', enabled: false },
  async handler(args, ctx) {
    const broker = crashlyticsBrokerFor(ctx);
    const resolved = resolveCrashlyticsTargetApp(broker, 'setCollectionEnabled', args.appId, {
      defaultWhenEmpty: true,
    });
    if (!resolved.ok) {
      return resolved.response;
    }
    const targetAppId = resolved.appId!;
    const enabledInput = args.enabled === null ? null : Boolean(args.enabled);
    const result = broker.setCollectionEnabled(targetAppId, enabledInput);
    return {
      ok: true,
      summary: `${targetAppId}: Crashlytics collection ${result.enabled ? 'enabled' : 'disabled'}.`,
      data: {
        appId: targetAppId,
        enabled: result.enabled,
        collectionEnabled: result.enabled,
      },
    };
  },
} satisfies MethodRecord;
