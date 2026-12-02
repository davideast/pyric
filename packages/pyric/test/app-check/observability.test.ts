/**
 * App Check observability: metadata-only 256-entry ring buffer, zero raw JWT
 * exposure, mint-only event emission (cache hits stay silent), and
 * list/clear helpers for consumed limited-use token identifiers.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { createAppForSandbox } from '../../src/app/internal.js';
import {
  CustomProvider,
  getLimitedUseToken,
  getToken,
  initializeAppCheck,
} from '../../src/app-check/index.js';
import { initializeSandbox } from '../../src/sandbox/index.js';
import {
  MAX_APP_CHECK_TOKEN_RECORDS,
  clearConsumedAppCheckTokens,
  consumeAppCheckToken,
  isRawJwtLike,
  listAppCheckTokenRecords,
  listConsumedAppCheckTokens,
  recordAppCheckTokenMint,
} from '../../src/sandbox/internal/index.js';

const sandboxes: Array<ReturnType<typeof initializeSandbox>> = [];

afterEach(() => {
  for (const sb of sandboxes.splice(0)) {
    sb.dispose();
  }
});

describe('app-check observability', () => {
  it('records metadata on mint only (never cache hit) and never stores raw JWT strings', async () => {
    const sandbox = initializeSandbox();
    sandboxes.push(sandbox);
    const app = createAppForSandbox(sandbox, {
      projectId: 'demo-app-check',
      appId: '1:42:web:abc',
    });
    const globals = globalThis as { FIREBASE_APPCHECK_DEBUG_TOKEN?: unknown };
    const prevDebug = globals.FIREBASE_APPCHECK_DEBUG_TOKEN;
    globals.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
    const appCheck = initializeAppCheck(app, {
      provider: new CustomProvider({
        getToken: async () => ({
          token: 'unused-under-debug',
          expireTimeMillis: Date.now() + 3_600_000,
        }),
      }),
    });
    if (prevDebug === undefined) delete globals.FIREBASE_APPCHECK_DEBUG_TOKEN;
    else globals.FIREBASE_APPCHECK_DEBUG_TOKEN = prevDebug;

    const first = await getToken(appCheck);
    expect(isRawJwtLike(first.token)).toBe(true);

    // Cache hit must emit zero new events and add zero ring records.
    const cached = await getToken(appCheck, false);
    expect(cached.token).toBe(first.token);

    const limited = await getLimitedUseToken(appCheck);
    expect(isRawJwtLike(limited.token)).toBe(true);

    const records = listAppCheckTokenRecords(sandbox);
    expect(records).toHaveLength(2);
    expect(records[0]!.limitedUse).toBe(true);
    expect(records[0]!.issuedBy).toBe('client');
    expect(records[1]!.limitedUse).toBe(false);
    expect(records[1]!.appId).toBe('1:42:web:abc');
    expect(records[1]!.projectId).toBe('demo-app-check');

    const serializedRecords = JSON.stringify(records);
    expect(serializedRecords).not.toContain(first.token);
    expect(serializedRecords).not.toContain(limited.token);

    const events = sandbox
      .history()
      .filter((e) => e.kind === 'service_mutation' && e.service === 'app_check');
    expect(events.map((e) => e.op)).toEqual(['token_minted', 'limited_use_token_minted']);
    const serializedEvents = JSON.stringify(events);
    expect(serializedEvents).not.toContain(first.token);
    expect(serializedEvents).not.toContain(limited.token);
  });

  it('bounds minted token metadata ring to MAX_APP_CHECK_TOKEN_RECORDS (256)', () => {
    const sandbox = initializeSandbox();
    sandboxes.push(sandbox);
    for (let i = 0; i < MAX_APP_CHECK_TOKEN_RECORDS + 15; i += 1) {
      recordAppCheckTokenMint(sandbox, {
        appId: '1:42:web:ring',
        projectId: 'demo-ring',
        jti: `jti-${i}`,
        limitedUse: false,
        iat: 1000 + i,
        exp: 4600 + i,
        issuedBy: 'client',
      });
    }
    const records = listAppCheckTokenRecords(sandbox);
    expect(records).toHaveLength(MAX_APP_CHECK_TOKEN_RECORDS);
    expect(records[0]!.jti).toBe(`jti-${MAX_APP_CHECK_TOKEN_RECORDS + 14}`);
    expect(records.at(-1)!.jti).toBe('jti-15');
  });

  it('lists and clears consumed limited-use token IDs (single and all) and emits replay/clear events', () => {
    const sandbox = initializeSandbox();
    sandboxes.push(sandbox);

    expect(listConsumedAppCheckTokens(sandbox)).toEqual([]);
    expect(consumeAppCheckToken(sandbox, 'jti-1')).toEqual({ alreadyConsumed: false });
    expect(consumeAppCheckToken(sandbox, 'jti-1')).toEqual({ alreadyConsumed: true });
    expect(consumeAppCheckToken(sandbox, 'jti-2')).toEqual({ alreadyConsumed: false });
    expect(listConsumedAppCheckTokens(sandbox).sort()).toEqual(['jti-1', 'jti-2']);

    expect(clearConsumedAppCheckTokens(sandbox, 'jti-1')).toEqual({ clearedCount: 1 });
    expect(clearConsumedAppCheckTokens(sandbox, 'missing')).toEqual({ clearedCount: 0 });
    expect(listConsumedAppCheckTokens(sandbox)).toEqual(['jti-2']);

    expect(clearConsumedAppCheckTokens(sandbox)).toEqual({ clearedCount: 1 });
    expect(listConsumedAppCheckTokens(sandbox)).toEqual([]);

    const ops = sandbox
      .history()
      .filter((e) => e.kind === 'service_mutation' && e.service === 'app_check')
      .map((e) => e.op);
    expect(ops).toEqual([
      'token_consumed',
      'token_replay_rejected',
      'token_consumed',
      'consumed_tokens_cleared',
      'consumed_tokens_cleared',
    ]);
  });
});
