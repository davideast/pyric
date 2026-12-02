/**
 * `AppCheck` service implementation and `getAppCheck` factory for `pyric-admin/app-check`.
 */
import { isRemoteSandbox } from 'pyric/sandbox';
import {
  checkAppCheckToken,
  consumeAppCheckToken,
  emitAppCheckEvent,
  extractAppCheckTokenClaimsMeta,
  getClock,
  mintAppCheckToken,
  recordAppCheckTokenMint,
  type AppCheckIdentity,
  type AppCheckTokenClaims,
} from 'pyric/sandbox/internal';
import { ADMIN_APP_TARGET, type PyricAdminApp } from '../app/index.js';
import { getDefaultServiceApp } from '../app/default-service-app.js';
import { explicitProjectId } from '../app/project-id.js';
import { assertAdminAppActive } from '../app/lifecycle.js';
import { FirebaseAppCheckError } from './error.js';
import { verifyFirebaseToken } from './firebase-token.js';
import type {
  AppCheckToken,
  AppCheckTokenOptions,
  VerifyAppCheckTokenOptions,
  VerifyAppCheckTokenResponse,
} from './types.js';

const MINUTE_MILLIS = 60 * 1000;
const MIN_TTL_MILLIS = 30 * MINUTE_MILLIS;
const MAX_TTL_MILLIS = 7 * 24 * 60 * MINUTE_MILLIS;
const DEFAULT_TTL_MILLIS = 60 * MINUTE_MILLIS;
const LIMITED_USE_TTL_MILLIS = 5 * MINUTE_MILLIS;

const MESSAGES = {
  notString: 'App check token must be a non-null string.',
  options: 'VerifyAppCheckTokenOptions must be a non-null object.',
  createOptions: 'AppCheckTokenOptions must be a non-null object.',
  algorithm: (alg: unknown) =>
    `The provided App Check token has incorrect algorithm. Expected "RS256" but got "${String(alg)}".`,
  noSub: 'The provided App Check token has no "sub" (subject) claim.',
  emptySub: 'The provided App Check token has an empty string "sub" (subject) claim.',
  ttlDuration: 'ttlMillis must be a duration in milliseconds.',
  ttl: 'ttlMillis must be a duration in milliseconds between 30 minutes and 7 days (inclusive).',
  limitedUse: '`limitedUse` must be a boolean value.',
  jtiString: '`jti` must be a string value.',
  jtiWithoutLimitedUse: '`jti` cannot be specified without setting `limitedUse` to `true`.',
  appId: '`appId` must be a non-empty string.',
  decode:
    'Decoding App Check token failed. Make sure you passed the entire string JWT which represents the Firebase App Check token.',
  signature: 'The provided App Check token has invalid signature.',
  expired:
    'The provided App Check token has expired. Get a fresh App Check token from your client app and try again.',
  issuer: 'The provided App Check token has incorrect "iss" (issuer) claim.',
  createNoProject:
    'Failed to determine project ID. Initialize the SDK with service account credentials or set project ID as an app option. Alternatively, set the GOOGLE_CLOUD_PROJECT environment variable.',
  noProject:
    'Must initialize app with a cert credential or set your Firebase project ID as the GOOGLE_CLOUD_PROJECT environment variable to verify an App Check token.',
  audience: (scoped: string, aud: unknown) =>
    `The provided App Check token has incorrect "aud" (audience) claim. Expected "${scoped}" but got "${String(aud)}". Make sure the App Check token comes from the same Firebase project as the service account used to authenticate this SDK.`,
};

const APP_CHECK_ISSUER = 'https://firebaseappcheck.googleapis.com/';

function validateCreateTokenOptions(options: AppCheckTokenOptions | undefined): void {
  if (options === undefined) return;
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new FirebaseAppCheckError('invalid-argument', MESSAGES.createOptions);
  }
  if (options.ttlMillis !== undefined) {
    if (typeof options.ttlMillis !== 'number' || Number.isNaN(options.ttlMillis)) {
      throw new FirebaseAppCheckError('invalid-argument', MESSAGES.ttlDuration);
    }
    if (options.ttlMillis < MIN_TTL_MILLIS || options.ttlMillis > MAX_TTL_MILLIS) {
      throw new FirebaseAppCheckError('invalid-argument', MESSAGES.ttl);
    }
  }
}

function resolveRequestedTtlMillis(options: AppCheckTokenOptions | undefined): number {
  if (options?.ttlMillis !== undefined) {
    return options.ttlMillis;
  }
  if (options?.limitedUse) {
    return LIMITED_USE_TTL_MILLIS;
  }
  return DEFAULT_TTL_MILLIS;
}

export class AppCheck {
  readonly #app: PyricAdminApp;

  /** @internal */
  constructor(app: PyricAdminApp) {
    this.#app = app;
  }

  get app(): PyricAdminApp {
    return this.#app;
  }

  createToken(appId: string, options?: AppCheckTokenOptions): Promise<AppCheckToken> {
    assertAdminAppActive(this.#app);
    if (typeof appId !== 'string' || appId.length === 0) {
      throw new FirebaseAppCheckError('invalid-argument', MESSAGES.appId);
    }
    validateCreateTokenOptions(options);
    return this.#createToken(appId, options);
  }

  async #createToken(appId: string, options: AppCheckTokenOptions | undefined): Promise<AppCheckToken> {
    const projectId = explicitProjectId(this.#app);
    if (!projectId) throw new FirebaseAppCheckError('unknown-error', MESSAGES.createNoProject);
    if (options?.limitedUse !== undefined && typeof options.limitedUse !== 'boolean') {
      throw new FirebaseAppCheckError('invalid-argument', MESSAGES.limitedUse);
    }
    if (options?.jti !== undefined) {
      if (typeof options.jti !== 'string') {
        throw new FirebaseAppCheckError('invalid-argument', MESSAGES.jtiString);
      }
      if (!options.limitedUse) {
        throw new FirebaseAppCheckError('invalid-argument', MESSAGES.jtiWithoutLimitedUse);
      }
    }
    const requestedTtlMillis = resolveRequestedTtlMillis(options);
    const identity: AppCheckIdentity = { appId, projectId };
    if (options?.jti !== undefined) {
      identity.jti = options.jti;
    }
    const nowMillis = await this.#sandboxNowMillis();
    const minted = await mintAppCheckToken(identity, Math.round(requestedTtlMillis / 1000), nowMillis);
    const limitedUse = options?.limitedUse === true;
    const decoded = extractAppCheckTokenClaimsMeta(minted.token);
    const jti = decoded.jti ?? identity.jti ?? 'unknown';
    const iat = decoded.iat ?? Math.floor(nowMillis / 1000);
    const exp = decoded.exp ?? Math.floor(minted.expireTimeMillis / 1000);
    recordAppCheckTokenMint(this.#app.sandbox, {
      appId,
      projectId,
      jti,
      limitedUse,
      iat,
      exp,
      issuedBy: 'admin',
    });
    emitAppCheckEvent(
      this.#app.sandbox,
      limitedUse ? 'limited_use_token_minted' : 'token_minted',
      appId,
      { projectId, jti, limitedUse, iat, exp, issuedBy: 'admin' },
    );
    return { token: minted.token, ttlMillis: Math.floor(requestedTtlMillis) };
  }

  verifyToken(appCheckToken: string, options?: VerifyAppCheckTokenOptions): Promise<VerifyAppCheckTokenResponse> {
    assertAdminAppActive(this.#app);
    const optionsAreObject = typeof options === 'object' && options !== null && !Array.isArray(options);
    if (options !== undefined && !optionsAreObject) {
      throw new FirebaseAppCheckError('invalid-argument', MESSAGES.options);
    }
    if (typeof appCheckToken !== 'string') {
      throw new FirebaseAppCheckError('invalid-argument', MESSAGES.notString);
    }
    return this.#verify(appCheckToken, options);
  }

  async #verify(
    appCheckToken: string,
    options: VerifyAppCheckTokenOptions | undefined,
  ): Promise<VerifyAppCheckTokenResponse> {
    let projectId: string | undefined;
    const decodedHint = extractAppCheckTokenClaimsMeta(appCheckToken);
    try {
      projectId = this.#projectId();
      const check = await checkAppCheckToken(appCheckToken);
      if (!check.ok && check.reason === 'malformed') {
        throw new FirebaseAppCheckError('invalid-argument', MESSAGES.decode);
      }
      verifyContent(check.header, check.claims, projectId);
      const isFirebaseToken = !check.ok && check.reason === 'kid';
      if (isFirebaseToken) {
        const verified = await verifyFirebaseToken(appCheckToken, projectId);
        emitAppCheckEvent(this.#app.sandbox, 'token_verified', verified.appId, {
          projectId,
          ...(typeof verified.token.jti === 'string' ? { jti: verified.token.jti } : {}),
          consume: options?.consume === true,
        });
        return this.#recordConsume(verified, appCheckToken, options);
      }
      if (!check.ok) throw new FirebaseAppCheckError('invalid-argument', MESSAGES.signature);
      const nowMillis = await this.#sandboxNowMillis();
      verifyNotBefore(check.claims.nbf, nowMillis);
      verifyExpiry(check.claims.exp, nowMillis);
      const claims = check.claims as AppCheckTokenClaims;
      const result: VerifyAppCheckTokenResponse = {
        appId: claims.sub,
        token: { ...claims, app_id: claims.sub },
      };
      emitAppCheckEvent(this.#app.sandbox, 'token_verified', result.appId, {
        projectId,
        ...(typeof claims.jti === 'string' ? { jti: claims.jti } : {}),
        consume: options?.consume === true,
      });
      return this.#recordConsume(result, appCheckToken, options);
    } catch (error) {
      const code =
        error instanceof FirebaseAppCheckError
          ? error.code
          : error instanceof Error
            ? error.name
            : 'unknown-error';
      emitAppCheckEvent(this.#app.sandbox, 'token_rejected', decodedHint.sub, {
        ...(projectId !== undefined ? { projectId } : {}),
        reason: code,
      });
      throw error;
    }
  }

  async #recordConsume(
    result: VerifyAppCheckTokenResponse,
    appCheckToken: string,
    options: VerifyAppCheckTokenOptions | undefined,
  ): Promise<VerifyAppCheckTokenResponse> {
    if (!options?.consume) return result;
    const jti = result.token.jti;
    let tokenId = appCheckToken;
    if (typeof jti === 'string' && jti.length > 0) {
      tokenId = jti;
    }
    const sandbox = this.#app.sandbox;
    let alreadyConsumed: boolean;
    if (isRemoteSandbox(sandbox)) {
      const reply = (await sandbox.channel.op({
        method: 'appCheck.consumeToken',
        tokenId,
      })) as { alreadyConsumed: boolean };
      alreadyConsumed = reply.alreadyConsumed === true;
    } else {
      alreadyConsumed = consumeAppCheckToken(sandbox, tokenId).alreadyConsumed;
    }
    return { alreadyConsumed, appId: result.appId, token: result.token };
  }

  async #sandboxNowMillis(): Promise<number> {
    const sandbox = this.#app.sandbox;
    if (isRemoteSandbox(sandbox)) {
      const reply = (await sandbox.channel.op({ method: 'sandbox.clock' })) as { now?: unknown };
      if (typeof reply?.now !== 'number' || !Number.isFinite(reply.now)) {
        throw new FirebaseAppCheckError(
          'unknown-error',
          'Remote sandbox returned an invalid clock response for sandbox.clock.',
        );
      }
      return reply.now;
    }
    return getClock(sandbox).now();
  }

  #projectId(): string {
    const projectId = explicitProjectId(this.#app);
    if (!projectId) throw new FirebaseAppCheckError('invalid-credential', MESSAGES.noProject);
    return projectId;
  }
}

function verifyContent(
  header: Readonly<Record<string, unknown>>,
  claims: Readonly<Record<string, unknown>>,
  projectId: string,
): void {
  if (header.alg !== 'RS256') {
    throw new FirebaseAppCheckError('invalid-argument', MESSAGES.algorithm(header.alg));
  }
  const scoped = `projects/${projectId}`;
  const audienceMatches =
    Array.isArray(claims.aud) && claims.aud.length > 0 && claims.aud.includes(scoped);
  if (!audienceMatches) {
    throw new FirebaseAppCheckError('invalid-argument', MESSAGES.audience(scoped, claims.aud));
  }
  const issuerMatches = typeof claims.iss === 'string' && claims.iss.startsWith(APP_CHECK_ISSUER);
  if (!issuerMatches) throw new FirebaseAppCheckError('invalid-argument', MESSAGES.issuer);
  if (typeof claims.sub !== 'string') {
    throw new FirebaseAppCheckError('invalid-argument', MESSAGES.noSub);
  }
  if (claims.sub === '') throw new FirebaseAppCheckError('invalid-argument', MESSAGES.emptySub);
}

function verifyNotBefore(nbf: unknown, nowMillis: number): void {
  if (nbf === undefined) return;
  const nowSeconds = Math.floor(nowMillis / 1000);
  const active = typeof nbf === 'number' && nbf <= nowSeconds;
  if (!active) throw new FirebaseAppCheckError('invalid-argument', MESSAGES.signature);
}

function verifyExpiry(exp: unknown, nowMillis: number): void {
  if (exp === undefined) return;
  if (typeof exp !== 'number') throw new FirebaseAppCheckError('invalid-argument', MESSAGES.signature);
  const nowSeconds = Math.floor(nowMillis / 1000);
  if (nowSeconds >= exp) throw new FirebaseAppCheckError('app-check-token-expired', MESSAGES.expired);
}

const instances = new WeakMap<PyricAdminApp, AppCheck>();

export function getAppCheck(app?: PyricAdminApp): AppCheck {
  const resolved = app === undefined ? getDefaultServiceApp() : app;
  if (
    resolved === null ||
    typeof resolved !== 'object' ||
    !(ADMIN_APP_TARGET in resolved)
  ) {
    throw new TypeError(
      'pyric-admin/app-check: expected a PyricAdminApp from initializeApp() (or omit the argument for the default app).',
    );
  }
  const candidateSandbox = (resolved as { sandbox?: unknown }).sandbox;
  const hasValidSandbox =
    candidateSandbox !== null &&
    typeof candidateSandbox === 'object' &&
    typeof (candidateSandbox as { withAuth?: unknown }).withAuth === 'function';
  if (resolved[ADMIN_APP_TARGET] !== 'sandbox' || !hasValidSandbox) {
    throw new TypeError(
      `pyric-admin/app-check: expected a sandbox admin app from initializeApp(), received target '${String(resolved[ADMIN_APP_TARGET])}'.`,
    );
  }
  assertAdminAppActive(resolved);
  const existing = instances.get(resolved);
  if (existing) return existing;
  const instance = new AppCheck(resolved);
  instances.set(resolved, instance);
  return instance;
}
