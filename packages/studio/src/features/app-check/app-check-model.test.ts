import { describe, expect, it } from 'bun:test';
import type { SandboxEvent } from 'pyric/sandbox';
import { toActivityRow } from '../home/activity.js';
import type { AppCheckTokenMetadata } from './app-check-client.js';
import {
  extractAppCheckActivity,
  formatActivityOpLabel,
  formatAppShortLabel,
  formatClearConsumedSummary,
  formatTtlDuration,
  isRedactedTokenId,
  keyTokenRecords,
  matchesActivityQuery,
  matchesConsumedQuery,
  matchesTokenFilter,
  matchesTokenQuery,
  summarizeEnforcementState,
} from './app-check-model.js';

function makeToken(overrides: Partial<AppCheckTokenMetadata> = {}): AppCheckTokenMetadata {
  return {
    appId: '1:100000000000:web:demo-a1b2',
    projectId: 'demo-app',
    jti: 'jti-standard-1',
    limitedUse: false,
    iat: 1_700_000_000,
    exp: 1_700_003_600,
    issuedBy: 'worker',
    expired: false,
    ...overrides,
  };
}

describe('app-check-model', () => {
  it('formats short app labels and TTL durations cleanly', () => {
    expect(formatAppShortLabel('1:100000000000:web:demo-a1b2')).toBe('web - demo-a1b2');
    expect(formatAppShortLabel('custom-app')).toBe('custom-app');
    expect(formatTtlDuration(1000, 4600)).toBe('1h');
    expect(formatTtlDuration(1000, 1300)).toBe('5m');
    expect(formatTtlDuration(1000, 1045)).toBe('45s');
    expect(formatTtlDuration(1000, 4900)).toBe('1h 5m');
  });

  it('filters tokens by status, limited-use flag, and search query', () => {
    const active = makeToken();
    const expired = makeToken({ jti: 'jti-expired', expired: true, issuedBy: 'admin' });
    const limited = makeToken({ jti: 'jti-lu-1', limitedUse: true, issuedBy: 'client' });

    expect(matchesTokenFilter(active, 'active')).toBe(true);
    expect(matchesTokenFilter(active, 'expired')).toBe(false);
    expect(matchesTokenFilter(expired, 'expired')).toBe(true);
    expect(matchesTokenFilter(limited, 'limited')).toBe(true);
    expect(matchesTokenFilter(active, 'limited')).toBe(false);

    expect(matchesTokenQuery(expired, 'admin')).toBe(true);
    expect(matchesTokenQuery(limited, 'limited-use')).toBe(true);
    expect(matchesTokenQuery(active, 'demo-a1b2')).toBe(true);
    expect(matchesTokenQuery(active, 'nonexistent')).toBe(false);

    expect(matchesConsumedQuery('redacted-jwt:sha256:0123456789abcdef', 'sha256')).toBe(true);
    expect(isRedactedTokenId('redacted-jwt:sha256:0123456789abcdef')).toBe(true);
    expect(isRedactedTokenId('jti-plain')).toBe(false);
  });

  it('assigns collision-free keys for repeated token records', () => {
    const token = makeToken();
    const keyed = keyTokenRecords([token, token]);
    expect(keyed.map((item) => item.key)).toEqual([
      'jti-standard-1:1:100000000000:web:demo-a1b2:1700000000:worker#1',
      'jti-standard-1:1:100000000000:web:demo-a1b2:1700000000:worker#2',
    ]);
  });

  it('extracts App Check activity newest-first and summarizes enforcement checks', () => {
    const events: SandboxEvent[] = [
      {
        kind: 'service_mutation',
        id: 'ev-1',
        at: 1000,
        service: 'app_check',
        op: 'token_minted',
        path: '1:100:web:demo',
        auth: null,
        detail: { issuedBy: 'client', source: 'sandbox', jti: 'jti-1' },
      },
      {
        kind: 'service_mutation',
        id: 'ev-2',
        at: 2000,
        service: 'app_check',
        op: 'token_verified',
        path: '1:100:web:demo',
        auth: null,
      },
      {
        kind: 'service_mutation',
        id: 'ev-3',
        at: 3000,
        service: 'app_check',
        op: 'token_rejected',
        path: '1:100:web:demo',
        auth: null,
        detail: { reason: 'invalid signature' },
      },
      {
        kind: 'service_mutation',
        id: 'ev-4',
        at: 4000,
        service: 'app_check',
        op: 'token_replay_rejected',
        path: 'jti-lu-1',
        auth: null,
      },
    ];

    const activity = extractAppCheckActivity(events);
    expect(activity.map((item) => item.op)).toEqual([
      'token_replay_rejected',
      'token_rejected',
      'token_verified',
      'token_minted',
    ]);
    expect(activity[0]?.denied).toBe(true);
    expect(activity[1]?.reason).toBe('invalid signature');
    expect(formatActivityOpLabel('token_replay_rejected')).toBe('Replay rejected');
    expect(matchesActivityQuery(activity[1]!, 'signature')).toBe(true);

    const summary = summarizeEnforcementState(null, [makeToken({ issuedBy: 'worker' })], activity);
    expect(summary).toEqual({
      verifiedCount: 1,
      rejectedCount: 1,
      replayRejectedCount: 1,
      issuers: ['client', 'worker'],
      mintSources: ['sandbox'],
    });
  });

  it('routes Home App Check activity rows to the dedicated app-check Studio tab', () => {
    const mintedEvent: SandboxEvent = {
      kind: 'service_mutation',
      id: 'ev-mint',
      at: 1000,
      service: 'app_check',
      op: 'token_minted',
      path: '1:100:web:demo',
      auth: null,
    };
    const row = toActivityRow(mintedEvent);
    expect(row?.target).toEqual({ tab: 'app-check', query: { app: '1:100:web:demo' } });

    const consumedEvent: SandboxEvent = {
      kind: 'service_mutation',
      id: 'ev-consume',
      at: 2000,
      service: 'app_check',
      op: 'token_replay_rejected',
      path: 'jti-1',
      auth: null,
    };
    const consumedRow = toActivityRow(consumedEvent);
    expect(consumedRow?.denied).toBe(true);
    expect(consumedRow?.target).toEqual({ tab: 'app-check' });
  });

  it('formats clear-consumed toast summaries for single, all, and no-op clears', () => {
    expect(formatClearConsumedSummary({ scope: 'single', clearedCount: 1, tokenId: 'jti-1' })).toBe(
      'Cleared consumed token ID jti-1.',
    );
    expect(formatClearConsumedSummary({ scope: 'all', clearedCount: 3 })).toBe(
      'Cleared 3 consumed token IDs.',
    );
    expect(formatClearConsumedSummary({ scope: 'all', clearedCount: 0 })).toBe(
      'No matching consumed token IDs were present to clear.',
    );
  });
});
