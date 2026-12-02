/** The Firebase App Check local token observability tool. */
import type { ToolRecord } from '../method-types.js';

export default {
  order: 49,
  intro:
    'App Check metadata inspection (256-entry ring cap, no raw JWTs): status, minted tokens, consumed IDs, and clear.',
} satisfies ToolRecord;
