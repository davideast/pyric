/** List metadata-only minted App Check token records (never returns raw JWTs). */
import { z } from 'zod';
import {
  MAX_APP_CHECK_TOKEN_RECORDS,
  getClock,
  listAppCheckTokenRecords,
} from 'pyric/sandbox/internal';
import type { MethodRecord } from '../../method-types.js';

export default {
  tool: 'app_check',
  method: 'tokens',
  runsIn: 'sandbox',
  sdkOrigin: 'pyric',
  effect: 'read',
  signature: 'tokens(appId?, includeExpired?, limit?)',
  description: 'List minted App Check token metadata (never returns raw JWTs).',
  args: z.object({
    appId: z.string().min(1).optional().describe('Filter by Firebase app ID.'),
    includeExpired: z
      .boolean()
      .optional()
      .describe('Include expired token metadata records (default true).'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_APP_CHECK_TOKEN_RECORDS)
      .optional()
      .describe('Maximum newest records to return (1-256).'),
  }),
  operation: 'list_app_check_tokens',
  example: {},
  async handler(args, ctx) {
    const nowMillis = getClock(ctx.sandbox).now();
    const nowSeconds = Math.floor(nowMillis / 1000);
    const includeExpired = args.includeExpired !== false;
    const records = listAppCheckTokenRecords(ctx.sandbox, {
      appId: typeof args.appId === 'string' ? args.appId : undefined,
      includeExpired,
      nowMillis,
      limit: typeof args.limit === 'number' ? args.limit : undefined,
    });
    const tokens = records.map((record) => ({
      ...record,
      expired: record.exp <= nowSeconds,
    }));
    return {
      ok: true,
      summary: `${tokens.length} token record(s) (metadata only)`,
      data: {
        tokens,
        ringCap: MAX_APP_CHECK_TOKEN_RECORDS,
      },
    };
  },
} satisfies MethodRecord;
