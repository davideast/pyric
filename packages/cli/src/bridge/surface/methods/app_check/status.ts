/** Read App Check token counts, consumed limited-use count, app IDs, and ring cap. */
import { z } from 'zod';
import {
  MAX_APP_CHECK_TOKEN_RECORDS,
  getClock,
  listAppCheckTokenRecords,
  listConsumedAppCheckTokens,
} from 'pyric/sandbox/internal';
import type { MethodRecord } from '../../method-types.js';

export default {
  tool: 'app_check',
  method: 'status',
  runsIn: 'sandbox',
  sdkOrigin: 'pyric',
  effect: 'read',
  signature: 'status()',
  description: 'Read App Check token, expired, and consumed counts (no JWTs).',
  args: z.object({}),
  operation: 'get_app_check_status',
  example: {},
  async handler(_args, ctx) {
    const nowMillis = getClock(ctx.sandbox).now();
    const nowSeconds = Math.floor(nowMillis / 1000);
    const records = listAppCheckTokenRecords(ctx.sandbox, { includeExpired: true, nowMillis });
    let activeTokens = 0;
    let expiredTokens = 0;
    let limitedUseTokens = 0;
    const appIds = new Set<string>();
    for (const record of records) {
      if (record.exp > nowSeconds) activeTokens += 1;
      else expiredTokens += 1;
      if (record.limitedUse) limitedUseTokens += 1;
      if (record.appId.length > 0) appIds.add(record.appId);
    }
    const consumedCount = listConsumedAppCheckTokens(ctx.sandbox).length;
    const sortedAppIds = [...appIds].sort();
    return {
      ok: true,
      summary: `${activeTokens} active, ${expiredTokens} expired, ${consumedCount} consumed (${sortedAppIds.length} app(s), cap ${MAX_APP_CHECK_TOKEN_RECORDS})`,
      data: {
        activeTokens,
        expiredTokens,
        recordedTokens: records.length,
        limitedUseTokens,
        consumedTokens: consumedCount,
        appIds: sortedAppIds,
        ringCap: MAX_APP_CHECK_TOKEN_RECORDS,
        atCap: records.length >= MAX_APP_CHECK_TOKEN_RECORDS,
      },
    };
  },
} satisfies MethodRecord;
