/**
 * App Check CLI/MCP surface handlers (`app_check.status`, `tokens`, `consumed`,
 * `clearConsumed`), Admin SDK verification/rejection events, raw-JWT redaction,
 * hyphenated CLI prefix normalization, and Runtime Chip labels.
 */
import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import {
  clearAppCheckTokenRecords,
  clearConsumedAppCheckTokens,
  consumeAppCheckToken,
  getClock,
  isRawJwtLike,
} from 'pyric/sandbox/internal';
import { initializeApp as initializeAdminApp, deleteApp as deleteAdminApp } from 'pyric-admin/app';
import { getAppCheck as getAdminAppCheck } from 'pyric-admin/app-check';
import { renderSurface } from '../../../src/bridge/surface/index.js';
import { resolveServiceCommandPrefix } from '../../../src/cli/service-commands.js';
import { serviceLabel } from '../../../src/serve/runtime/service-presentation.js';
import { ctx, finishHandlerSuite, run } from './handler-harness.js';

afterEach(() => {
  clearAppCheckTokenRecords(ctx.sandbox);
  clearConsumedAppCheckTokens(ctx.sandbox);
});

afterAll(() => finishHandlerSuite('app-check'));

describe('app_check surface handlers', () => {
  it('reports metadata-only status and tokens, never leaks raw JWTs, and tracks Admin verify/reject/consume', async () => {
    const empty = await run('app_check.status');
    expect(empty.ok).toBe(true);
    expect(empty.data).toMatchObject({
      activeTokens: 0,
      expiredTokens: 0,
      consumedTokens: 0,
      ringCap: 256,
    });

    const adminApp = initializeAdminApp(
      { projectId: 'demo-ac', sandbox: ctx.sandbox },
      `ac-admin-${Math.random()}`,
    );
    try {
      const adminAc = getAdminAppCheck(adminApp);
      const created = await adminAc.createToken('1:99:web:admin', {
        limitedUse: true,
        jti: 'jti-admin-1',
      });
      expect(isRawJwtLike(created.token)).toBe(true);

      const verified = await adminAc.verifyToken(created.token, { consume: true });
      expect(verified.alreadyConsumed).toBe(false);
      const replay = await adminAc.verifyToken(created.token, { consume: true });
      expect(replay.alreadyConsumed).toBe(true);

      await expect(adminAc.verifyToken('not-a-jwt')).rejects.toThrow();

      const status = await run('app_check.status');
      expect(status.ok).toBe(true);
      expect(status.data).toMatchObject({
        activeTokens: 1,
        expiredTokens: 0,
        limitedUseTokens: 1,
        consumedTokens: 1,
        appIds: ['1:99:web:admin'],
      });
      expect(JSON.stringify(status)).not.toContain(created.token);

      const listed = await run('app_check.tokens', { appId: '1:99:web:admin', limit: 10 });
      expect(listed.ok).toBe(true);
      const tokens = (listed.data as { tokens: Array<{ jti: string; issuedBy: string; expired: boolean }> }).tokens;
      expect(tokens).toHaveLength(1);
      expect(tokens[0]).toMatchObject({
        jti: 'jti-admin-1',
        issuedBy: 'admin',
        expired: false,
      });
      expect(JSON.stringify(listed)).not.toContain(created.token);

      // Advance clock past 5-minute limited-use expiry and verify includeExpired: false filters it out.
      const clock = getClock(ctx.sandbox);
      clock.advance(10 * 60 * 1000);
      const activeOnly = await run('app_check.tokens', { includeExpired: false });
      expect((activeOnly.data as { tokens: unknown[] }).tokens).toHaveLength(0);
      clock.reset();

      const ops = ctx.sandbox
        .history()
        .filter((e) => e.kind === 'service_mutation' && e.service === 'app_check')
        .map((e) => e.op);
      expect(ops).toEqual(
        expect.arrayContaining([
          'limited_use_token_minted',
          'token_verified',
          'token_consumed',
          'token_replay_rejected',
          'token_rejected',
        ]),
      );
      expect(JSON.stringify(ctx.sandbox.history())).not.toContain(created.token);
    } finally {
      await deleteAdminApp(adminApp);
    }
  });

  it('redacts any raw JWT stored in consumed tokens and enforces single-ID vs all: true on clearConsumed', async () => {
    const fakeJwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxOjEifQ.c2lnbmF0dXJl';
    consumeAppCheckToken(ctx.sandbox, 'jti-plain');
    consumeAppCheckToken(ctx.sandbox, fakeJwt);

    const consumed = await run('app_check.consumed');
    expect(consumed.ok).toBe(true);
    const data = consumed.data as { tokenIds: string[]; count: number; redactedCount: number };
    expect(data.count).toBe(2);
    expect(data.redactedCount).toBe(1);
    expect(data.tokenIds).toContain('jti-plain');
    expect(data.tokenIds.some((id) => id.startsWith('redacted-jwt:sha256:'))).toBe(true);
    expect(JSON.stringify(consumed)).not.toContain(fakeJwt);

    const missing = await run('app_check.clearConsumed', {});
    expect(missing.ok).toBe(false);
    expect((missing.data as { code: string }).code).toBe('invalid_arguments');

    const both = await run('app_check.clearConsumed', { tokenId: 'jti-plain', all: true });
    expect(both.ok).toBe(false);
    expect((both.data as { code: string }).code).toBe('invalid_arguments');

    const one = await run('app_check.clearConsumed', { tokenId: 'jti-plain' });
    expect(one.ok).toBe(true);
    expect(one.data).toMatchObject({ scope: 'single', clearedCount: 1, tokenId: 'jti-plain' });

    const all = await run('app_check.clearConsumed', { all: true });
    expect(all.ok).toBe(true);
    expect(all.data).toMatchObject({ scope: 'all', clearedCount: 1 });
  });

  it('exposes manage_app_check, normalizes hyphenated CLI service prefixes, and formats Runtime Chip labels', () => {
    const surface = renderSurface('discriminator');
    expect(surface.tools.find((t) => t.name === 'manage_app_check')).toBeDefined();

    expect(resolveServiceCommandPrefix('app-check')).toBe('app_check');
    expect(resolveServiceCommandPrefix('app_check')).toBe('app_check');
    expect(resolveServiceCommandPrefix('ai-logic')).toBe('ai_logic');
    expect(resolveServiceCommandPrefix('ai_logic')).toBe('ai_logic');
    expect(resolveServiceCommandPrefix('can-i-use')).toBeNull();

    expect(serviceLabel('app_check')).toBe('App Check');
    expect(serviceLabel('app-check')).toBe('App Check');
  });
});
