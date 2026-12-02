/**
 * `@pyric/rules/internal/auth` — minimal browser-safe auth identity, token
 * claims, claim JSON, and SHA-256 helpers without any rules parser, linter,
 * module resolver, or `zod`.
 */
export { normalizeAuthState } from '../auth/auth-state.js';
export type { AuthState } from '../auth/auth-state.js';
export {
  SANDBOX_PROJECT_ID,
  accountTokenClaims,
  idTokenAudience,
  rulesTokenFromIdToken,
  tokenClaimAccount,
  withIdTokenClaims,
} from '../auth/token-claims.js';
export type { TokenClaimAccount, TokenClaimRecord } from '../auth/token-claims.js';
export { parseClaimJson, stringifyClaimJson } from '../simulator/rules-int-json.js';
export { INT64_MAX, INT64_MIN, isHostIntNumber, typeClaimNumbers } from '../simulator/rules-int.js';
export { sha256 } from '../simulator/hashing-builtins.js';
