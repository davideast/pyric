/** List consumed limited-use App Check token identifiers (redacts any raw JWT). */
import { z } from 'zod';
import { isRawJwtLike, listConsumedAppCheckTokens } from 'pyric/sandbox/internal';
import type { MethodRecord } from '../../method-types.js';

async function redactIfJwt(tokenId: string): Promise<{ tokenId: string; redacted: boolean }> {
  if (!isRawJwtLike(tokenId)) {
    return { tokenId, redacted: false };
  }
  const bytes = new TextEncoder().encode(tokenId);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(digest).slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('');
  return { tokenId: `redacted-jwt:sha256:${hex}`, redacted: true };
}

export default {
  tool: 'app_check',
  method: 'consumed',
  runsIn: 'sandbox',
  sdkOrigin: 'pyric',
  effect: 'read',
  signature: 'consumed()',
  description: 'List consumed limited-use App Check token IDs (redacts raw JWTs).',
  args: z.object({}),
  operation: 'list_app_check_consumed',
  example: {},
  async handler(_args, ctx) {
    const rawIds = listConsumedAppCheckTokens(ctx.sandbox);
    const sanitized = await Promise.all(rawIds.map(redactIfJwt));
    const tokenIds = sanitized.map((entry) => entry.tokenId);
    const redactedCount = sanitized.filter((entry) => entry.redacted).length;
    return {
      ok: true,
      summary:
        redactedCount > 0
          ? `${tokenIds.length} consumed token ID(s) (${redactedCount} raw JWT redacted)`
          : `${tokenIds.length} consumed token ID(s)`,
      data: {
        tokenIds,
        count: tokenIds.length,
        redactedCount,
      },
    };
  },
} satisfies MethodRecord;
