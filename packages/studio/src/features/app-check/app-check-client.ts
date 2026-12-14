/**
 * Typed App Check client over the `callTool(live.db, ...)` worker transport.
 * Reuses the metadata-only CLI/MCP surface handlers (`app_check.status`,
 * `app_check.tokens`, `app_check.consumed`, `app_check.clearConsumed`) so raw
 * signed JWTs never cross the transport or enter Studio state.
 */
import { callTool, type ClientDb } from '@pyric/cli/serve/worker';

export type AppCheckTokenIssuer = 'client' | 'admin' | 'worker';

export interface AppCheckStatusData {
  activeTokens: number;
  expiredTokens: number;
  recordedTokens: number;
  limitedUseTokens: number;
  consumedTokens: number;
  appIds: string[];
  ringCap: number;
  atCap: boolean;
}

export interface AppCheckTokenMetadata {
  appId: string;
  projectId: string;
  jti: string;
  limitedUse: boolean;
  iat: number;
  exp: number;
  issuedBy: AppCheckTokenIssuer;
  expired: boolean;
}

export interface AppCheckTokensData {
  tokens: AppCheckTokenMetadata[];
  ringCap: number;
}

export interface AppCheckConsumedData {
  tokenIds: string[];
  count: number;
  redactedCount: number;
}

export interface AppCheckClearConsumedResult {
  scope: 'single' | 'all';
  clearedCount: number;
  tokenId?: string;
}

const APP_CHECK_RPC_TIMEOUT_MS = 10_000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `Timed out waiting for ${label} after ${Math.round(timeoutMs / 1000)}s. Confirm the sandbox worker or hosted server is running and retry.`,
        ),
      );
    }, timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export async function getAppCheckStatus(
  db: ClientDb,
  timeoutMs = APP_CHECK_RPC_TIMEOUT_MS,
): Promise<AppCheckStatusData> {
  const res = await withTimeout(callTool(db, 'app_check.status', {}), timeoutMs, 'app_check.status');
  if (!res.ok) {
    throw new Error(res.summary || 'Failed to read App Check status.');
  }
  const data = res.data as Partial<AppCheckStatusData> | undefined;
  return {
    activeTokens: data?.activeTokens ?? 0,
    expiredTokens: data?.expiredTokens ?? 0,
    recordedTokens: data?.recordedTokens ?? 0,
    limitedUseTokens: data?.limitedUseTokens ?? 0,
    consumedTokens: data?.consumedTokens ?? 0,
    appIds: Array.isArray(data?.appIds) ? data.appIds : [],
    ringCap: data?.ringCap ?? 256,
    atCap: data?.atCap === true,
  };
}

export async function listAppCheckTokens(
  db: ClientDb,
  args: { appId?: string; includeExpired?: boolean; limit?: number } = {},
  timeoutMs = APP_CHECK_RPC_TIMEOUT_MS,
): Promise<AppCheckTokensData> {
  const payload: Record<string, unknown> = {};
  if (args.appId !== undefined) payload.appId = args.appId;
  if (args.includeExpired !== undefined) payload.includeExpired = args.includeExpired;
  if (args.limit !== undefined) payload.limit = args.limit;
  const res = await withTimeout(
    callTool(db, 'app_check.tokens', payload),
    timeoutMs,
    'app_check.tokens',
  );
  if (!res.ok) {
    throw new Error(res.summary || 'Failed to list App Check tokens.');
  }
  const data = res.data as Partial<AppCheckTokensData> | undefined;
  return {
    tokens: Array.isArray(data?.tokens) ? data.tokens : [],
    ringCap: data?.ringCap ?? 256,
  };
}

export async function listAppCheckConsumed(
  db: ClientDb,
  timeoutMs = APP_CHECK_RPC_TIMEOUT_MS,
): Promise<AppCheckConsumedData> {
  const res = await withTimeout(
    callTool(db, 'app_check.consumed', {}),
    timeoutMs,
    'app_check.consumed',
  );
  if (!res.ok) {
    throw new Error(res.summary || 'Failed to list consumed App Check token IDs.');
  }
  const data = res.data as Partial<AppCheckConsumedData> | undefined;
  const tokenIds = Array.isArray(data?.tokenIds) ? data.tokenIds : [];
  return {
    tokenIds,
    count: typeof data?.count === 'number' ? data.count : tokenIds.length,
    redactedCount: typeof data?.redactedCount === 'number' ? data.redactedCount : 0,
  };
}

export async function clearAppCheckConsumed(
  db: ClientDb,
  args: { tokenId?: string; all?: boolean },
  timeoutMs = APP_CHECK_RPC_TIMEOUT_MS,
): Promise<AppCheckClearConsumedResult> {
  const payload: Record<string, unknown> = {};
  if (args.tokenId !== undefined) payload.tokenId = args.tokenId;
  if (args.all !== undefined) payload.all = args.all;
  const res = await withTimeout(
    callTool(db, 'app_check.clearConsumed', payload),
    timeoutMs,
    'app_check.clearConsumed',
  );
  if (!res.ok) {
    throw new Error(res.summary || 'Failed to clear consumed App Check token IDs.');
  }
  const data = res.data as Partial<AppCheckClearConsumedResult> | undefined;
  return {
    scope: data?.scope === 'single' ? 'single' : 'all',
    clearedCount: data?.clearedCount ?? 0,
    ...(typeof data?.tokenId === 'string' ? { tokenId: data.tokenId } : {}),
  };
}
