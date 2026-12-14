import {
  consumeAppCheckToken,
  emitAppCheckEvent,
  extractAppCheckTokenClaimsMeta,
  getClock,
  mintAppCheckToken,
  recordAppCheckTokenMint,
  type MintedAppCheckToken,
} from 'pyric/sandbox/internal';
import {
  bestEffortFlush,
  fail,
  hostProjectId,
  ok,
  type HostCtx,
  type PortLike,
} from '../host-context.js';
import type { AiAppCheckWire, InboundMessage, OpMessage } from '../protocol.js';
import { randomUuid } from './connection.js';

/** Standard App Check token lifetime (1 hour), matching `pyric/app-check`. */
const APP_CHECK_TTL_SECONDS = 3600;
/** Limited-use App Check token lifetime (5 minutes), matching `pyric/app-check`. */
const LIMITED_USE_TTL_SECONDS = 300;
/** Expiry buffer (5 minutes) inside which cached standard tokens are re-minted. */
const APP_CHECK_REFRESH_BUFFER_MILLIS = 5 * 60 * 1000;

const DEFAULT_PROJECT_ID = 'pyric-sandbox';
const DEFAULT_ANDROID_APP_ID = '1:000000000000:android:pyricsandbox';
const MAX_PORT_CACHED_TOKENS = 64;

type AppCheckOpMessage = Extract<
  OpMessage,
  { method: 'appCheck.getToken' | 'appCheck.getLimitedUseToken' | 'appCheck.consumeToken' }
>;

export function isAppCheckOp(method: OpMessage['method']): boolean {
  return (
    method === 'appCheck.getToken' ||
    method === 'appCheck.getLimitedUseToken' ||
    method === 'appCheck.consumeToken'
  );
}

function resolveProjectId(ctx: HostCtx, requested: string | undefined): string {
  if (typeof requested === 'string') {
    const trimmed = requested.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  const fromHost = hostProjectId(ctx);
  if (typeof fromHost === 'string') {
    const trimmedHost = fromHost.trim();
    if (trimmedHost.length > 0) {
      return trimmedHost;
    }
  }
  return DEFAULT_PROJECT_ID;
}

function resolveAppId(ctx: HostCtx, requested: string | undefined): string {
  if (typeof requested === 'string') {
    const trimmed = requested.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  const fromAppOptions = ctx.appOptions?.appId;
  if (typeof fromAppOptions === 'string') {
    const trimmedOption = fromAppOptions.trim();
    if (trimmedOption.length > 0) {
      return trimmedOption;
    }
  }
  return DEFAULT_ANDROID_APP_ID;
}

function resolveProviderKey(requested: string | undefined): string {
  if (typeof requested !== 'string') {
    return '';
  }
  return requested.trim();
}

function isCachedTokenFresh(cached: MintedAppCheckToken, nowMillis: number): boolean {
  return cached.expireTimeMillis - APP_CHECK_REFRESH_BUFFER_MILLIS > nowMillis;
}

function setBoundedCachedToken(
  cache: Map<string, MintedAppCheckToken>,
  cacheKey: string,
  minted: MintedAppCheckToken,
): void {
  if (cache.has(cacheKey)) {
    cache.delete(cacheKey);
  }
  cache.set(cacheKey, minted);
  while (cache.size > MAX_PORT_CACHED_TOKENS) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    cache.delete(oldestKey);
  }
}

function portTokenCache(ctx: HostCtx, port: PortLike): Map<string, MintedAppCheckToken> {
  if (ctx.appCheckTokens === undefined) {
    ctx.appCheckTokens = new WeakMap();
  }
  let cache = ctx.appCheckTokens.get(port);
  if (cache === undefined) {
    cache = new Map();
    ctx.appCheckTokens.set(port, cache);
  }
  return cache;
}

export async function handleAppCheckOp(
  ctx: HostCtx,
  port: PortLike,
  msg: OpMessage,
): Promise<void> {
  const appCheckMsg = msg as AppCheckOpMessage;
  try {
    if (appCheckMsg.method === 'appCheck.consumeToken') {
      const outcome = consumeAppCheckToken(ctx.sandbox, appCheckMsg.tokenId);
      await bestEffortFlush(ctx, appCheckMsg.method);
      ok(port, appCheckMsg.id, outcome);
      return;
    }

    const projectId = resolveProjectId(ctx, appCheckMsg.projectId);
    const appId = resolveAppId(ctx, appCheckMsg.appId);

    const nowMillis = getClock(ctx.sandbox).now();

    if (appCheckMsg.method === 'appCheck.getLimitedUseToken') {
      const jti = randomUuid();
      const minted = await mintAppCheckToken(
        { appId, projectId, jti },
        LIMITED_USE_TTL_SECONDS,
        nowMillis,
      );
      const iat = Math.floor(nowMillis / 1000);
      const exp = Math.floor(minted.expireTimeMillis / 1000);
      recordAppCheckTokenMint(ctx.sandbox, {
        appId,
        projectId,
        jti,
        limitedUse: true,
        iat,
        exp,
        issuedBy: 'worker',
      });
      emitAppCheckEvent(ctx.sandbox, 'limited_use_token_minted', appId, {
        projectId,
        jti,
        limitedUse: true,
        iat,
        exp,
        issuedBy: 'worker',
      });
      ok(port, appCheckMsg.id, {
        token: minted.token,
        expireTimeMillis: minted.expireTimeMillis,
      });
      return;
    }

    const cache = portTokenCache(ctx, port);
    const providerKey = resolveProviderKey(appCheckMsg.provider);
    const cacheKey = JSON.stringify([projectId, appId, providerKey]);
    const forceRefresh = appCheckMsg.forceRefresh === true;
    if (!forceRefresh) {
      const cached = cache.get(cacheKey);
      if (cached !== undefined && isCachedTokenFresh(cached, nowMillis)) {
        ok(port, appCheckMsg.id, {
          token: cached.token,
          expireTimeMillis: cached.expireTimeMillis,
        });
        return;
      }
    }

    const minted = await mintAppCheckToken({ appId, projectId }, APP_CHECK_TTL_SECONDS, nowMillis);
    const decoded = extractAppCheckTokenClaimsMeta(minted.token);
    const jti = decoded.jti ?? 'unknown';
    const iat = decoded.iat ?? Math.floor(nowMillis / 1000);
    const exp = decoded.exp ?? Math.floor(minted.expireTimeMillis / 1000);
    recordAppCheckTokenMint(ctx.sandbox, {
      appId,
      projectId,
      jti,
      limitedUse: false,
      iat,
      exp,
      issuedBy: 'worker',
    });
    emitAppCheckEvent(ctx.sandbox, 'token_minted', appId, {
      projectId,
      jti,
      limitedUse: false,
      iat,
      exp,
      issuedBy: 'worker',
    });
    setBoundedCachedToken(cache, cacheKey, minted);
    ok(port, appCheckMsg.id, {
      token: minted.token,
      expireTimeMillis: minted.expireTimeMillis,
    });
  } catch (error) {
    fail(port, appCheckMsg.id, error);
  }
}

export function recordPortAppCheckToken(
  ctx: HostCtx,
  port: PortLike,
  msg: InboundMessage,
): void {
  const attached = msg.appCheckToken;
  if (typeof attached !== 'string' || attached.length === 0) {
    return;
  }
  if (ctx.portAppCheckTokens === undefined) {
    ctx.portAppCheckTokens = new WeakMap();
  }
  ctx.portAppCheckTokens.set(port, attached);
}

export function resolveEffectiveAiAppCheck(
  explicit: AiAppCheckWire | undefined,
  attachedToken: string | undefined,
): AiAppCheckWire | undefined {
  if (explicit !== undefined) {
    return explicit;
  }
  if (typeof attachedToken === 'string' && attachedToken.length > 0) {
    return { token: attachedToken };
  }
  return undefined;
}

export function cleanupPortAppCheck(ctx: HostCtx, port: PortLike): void {
  ctx.appCheckTokens?.delete(port);
  ctx.portAppCheckTokens?.delete(port);
}
