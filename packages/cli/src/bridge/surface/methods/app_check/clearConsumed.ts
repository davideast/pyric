/** Clear one consumed limited-use App Check token ID or all consumed IDs. */
import { z } from 'zod';
import { clearConsumedAppCheckTokens, isRawJwtLike } from 'pyric/sandbox/internal';
import type { MethodRecord } from '../../method-types.js';

export default {
  tool: 'app_check',
  method: 'clearConsumed',
  runsIn: 'sandbox',
  sdkOrigin: 'pyric',
  effect: 'write',
  signature: 'clearConsumed(tokenId?, all?)',
  description: 'Clear one consumed App Check tokenId or all (all: true).',
  args: z.object({
    tokenId: z
      .string()
      .min(1)
      .optional()
      .describe('Single consumed token identifier (jti) to clear. Required unless all is true.'),
    all: z
      .boolean()
      .optional()
      .describe('Explicitly clear every consumed limited-use token ID.'),
  }),
  validate(args, { fail }) {
    const hasTokenId = typeof args.tokenId === 'string' && args.tokenId.trim().length > 0;
    const clearAll = args.all === true;
    if (!hasTokenId && !clearAll) {
      return fail(
        'Specify either tokenId to clear one entry or all: true to clear every consumed token ID.',
        "Pass { tokenId: '<jti>' } or { all: true }.",
        'tokenId',
      );
    }
    if (hasTokenId && clearAll) {
      return fail(
        'Pass either tokenId or all: true, not both.',
        'Omit all when targeting a single tokenId, or omit tokenId when passing all: true.',
        'all',
      );
    }
    return null;
  },
  operation: 'clear_app_check_consumed',
  example: { tokenId: 'jti-example' },
  async handler(args, ctx) {
    const clearAll = args.all === true;
    const rawTokenId = clearAll ? undefined : String(args.tokenId).trim();
    const { clearedCount } = clearConsumedAppCheckTokens(ctx.sandbox, rawTokenId);
    const scope = clearAll ? 'all' : 'single';
    const label =
      rawTokenId === undefined
        ? 'all'
        : isRawJwtLike(rawTokenId)
          ? 'redacted-jwt'
          : rawTokenId;
    const summary =
      clearedCount === 0
        ? 'No matching consumed App Check token IDs to clear.'
        : clearAll
          ? `Cleared ${clearedCount} consumed App Check token ID(s).`
          : `Cleared consumed App Check token ID ${label}.`;
    return {
      ok: true,
      summary,
      data: {
        scope,
        clearedCount,
        ...(rawTokenId !== undefined && !isRawJwtLike(rawTokenId) ? { tokenId: rawTokenId } : {}),
      },
    };
  },
} satisfies MethodRecord;
