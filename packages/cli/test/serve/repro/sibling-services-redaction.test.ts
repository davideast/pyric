import 'fake-indexeddb/auto';
import { describe, expect, test } from 'bun:test';
import { initializeSandbox } from 'pyric/sandbox';
import { captureCheckpoint } from 'pyric/sandbox/checkpoints';
import {
  consumeAppCheckToken,
  consumedTokenDiffKey,
  mintAppCheckToken,
  signAppCheckToken,
} from 'pyric/sandbox/internal';
import { getFunctionsStore } from 'pyric/functions/internal';
import { buildReproFile } from '../../../src/serve/repro/capture.js';
import { createReproRecorder } from '../../../src/serve/repro/recorder.js';
import { parseRepro, REPRO_SCHEMA, type ReproBase, type ReproFile } from '../../../src/serve/repro/format.js';
import { replayRepro } from '../../../src/serve/repro/replay.js';
import {
  REDACTED_NON_SANDBOX_APP_CHECK_TOKEN,
  sanitizeInboundFrame,
  sanitizeOutboundFrame,
} from '../../../src/serve/repro/sanitize.js';
import type { InboundMessage } from '../../../src/serve/worker/protocol.js';

const encodePart = (part: object) => Buffer.from(JSON.stringify(part)).toString('base64url');
const FAKE_UPSTREAM_APP_CHECK_JWT = [
  encodePart({ alg: 'RS256', kid: 'upstream-prod-key-99', typ: 'JWT' }),
  encodePart({
    iss: 'https://firebaseappcheck.googleapis.com/123456789012',
    sub: '1:123456789012:web:demoapp',
    aud: ['projects/123456789012', 'projects/demo-proj'],
    iat: 1_790_000_000,
    exp: 1_990_000_000,
    jti: 'upstream-real-secret-jti-0001',
  }),
  'dXBzdHJlYW0tc2lnbmF0dXJlLWJ5dGVz',
].join('.');

describe('repro sibling-service redaction, finite AI stream cleanup, and legacy v1 compatibility', () => {
  test('redacts upstream AI keys/userinfo, non-sandbox App Check JWTs, Functions headers, and appOptions.apiKey', async () => {
    const recorder = createReproRecorder({
      capture: async () => {
        const sb = initializeSandbox();
        consumeAppCheckToken(sb, FAKE_UPSTREAM_APP_CHECK_JWT);
        getFunctionsStore(sb).enqueueTask(
          {
            id: 'task-sec-1',
            queueName: 'notify',
            locationId: 'us-central1',
            projectId: 'demo-proj',
            data: { ok: true },
            scheduledTime: '2026-07-01T00:00:00.000Z',
            dispatchDeadlineSeconds: 300,
            headers: {
              'x-trace-id': 'keep-me',
              Authorization: 'Bearer fake-secret-bearer',
              'X-Goog-Api-Key': 'fake-secret-goog-key',
              Cookie: 'session=fake-cookie',
            },
          },
          true,
        );
        const ckpt = await captureCheckpoint(sb);
        sb.dispose();
        return {
          at: 1000,
          checkpoint: ckpt,
          databaseInstances: {},
          rules: { firestore: null, database: {}, storage: null },
          defaultInstance: '(default)',
          permissive: true,
          appOptions: { projectId: 'demo-proj', apiKey: 'fake-secret-app-key-999' },
          sessions: {},
        } as Omit<ReproBase, 'subscriptions'>;
      },
    });
    await recorder.inbound('s1', {
      t: 'appConfig',
      options: { projectId: 'demo-proj', appId: '1:123:web:app', apiKey: 'fake-secret-appconfig-key' },
    } as InboundMessage);
    await recorder.inbound('s1', {
      t: 'op',
      id: 'ai-gem',
      method: 'ai.generateContent',
      model: 'gemini-2.0-flash',
      request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      engine: {
        kind: 'gemini',
        apiKey: 'fake-demo-gemini-secret-key-0001',
        baseUrl: 'https://alice:topsecret@gateway.invalid/v1beta?key=fake-query-secret-1',
      },
      appCheck: { token: FAKE_UPSTREAM_APP_CHECK_JWT, projectId: 'demo-proj' },
      appCheckToken: FAKE_UPSTREAM_APP_CHECK_JWT,
    } as InboundMessage);
    await recorder.inbound('s1', {
      t: 'sub',
      subId: 'ai-oai',
      target: { service: 'ai', op: 'streamGenerateContent' },
      model: 'gemini-2.0-flash',
      request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      engine: {
        kind: 'openai',
        baseUrl: 'https://bob:pass123@ollama.invalid/v1?api_key=fake-openai-query-key',
        model: 'llama3',
      },
      appCheck: { token: FAKE_UPSTREAM_APP_CHECK_JWT },
    } as InboundMessage);
    await recorder.inbound('s1', {
      t: 'op',
      id: 'ac-consume',
      method: 'appCheck.consumeToken',
      tokenId: FAKE_UPSTREAM_APP_CHECK_JWT,
    } as InboundMessage);

    const sanitizedFile = await buildReproFile(await recorder.log(), () => undefined);
    const serialized = JSON.stringify(sanitizedFile);
    expect(serialized).not.toContain('fake-demo-gemini-secret-key-0001');
    expect(serialized).not.toContain('alice:topsecret');
    expect(serialized).not.toContain('fake-query-secret-1');
    expect(serialized).not.toContain('bob:pass123');
    expect(serialized).not.toContain('fake-openai-query-key');
    expect(serialized).not.toContain('fake-secret-app-key-999');
    expect(serialized).not.toContain('fake-secret-appconfig-key');
    expect(serialized).not.toContain('fake-secret-bearer');
    expect(serialized).not.toContain('fake-secret-goog-key');
    expect(serialized).not.toContain('fake-cookie');
    expect(serialized).not.toContain(FAKE_UPSTREAM_APP_CHECK_JWT);
    expect(serialized).not.toContain('upstream-real-secret-jti-0001');
    expect(serialized).toContain('keep-me');
    expect(serialized).toContain(REDACTED_NON_SANDBOX_APP_CHECK_TOKEN);

    const consumeEntry = sanitizedFile.entries.find(
      (e) => e.kind === 'in' && e.frame.t === 'op' && e.frame.method === 'appCheck.consumeToken',
    );
    const sanitizedConsumeId = (consumeEntry as Extract<typeof consumeEntry, { kind: 'in' }> & {
      frame: { tokenId: string };
    }).frame.tokenId;
    expect(sanitizedFile.base.checkpoint.state['app-check']?.consumedTokens).toEqual([sanitizedConsumeId]);
  });

  test('re-sorts consumedTokens after redacting non-sandbox App Check JWTs for deterministic replay', async () => {
    const makeUpstreamJwt = (jti: string) => [
      encodePart({ alg: 'RS256', kid: 'upstream-prod-key-99', typ: 'JWT' }),
      encodePart({
        iss: 'https://firebaseappcheck.googleapis.com/123456789012',
        sub: '1:123456789012:web:demoapp',
        aud: ['projects/123456789012', 'projects/demo-proj'],
        iat: 1_790_000_000,
        exp: 1_990_000_000,
        jti,
      }),
      'dXBzdHJlYW0tc2lnbmF0dXJlLWJ5dGVz',
    ].join('.');

    // Pick a second non-sandbox JWT whose raw order is opposite its redacted digest order.
    const firstJwt = FAKE_UPSTREAM_APP_CHECK_JWT;
    const firstKey = consumedTokenDiffKey(firstJwt);
    let secondJwt = '';
    let secondKey = '';
    for (let i = 0; i < 64; i += 1) {
      const candidate = makeUpstreamJwt(`upstream-secret-jti-${i}`);
      const candidateKey = consumedTokenDiffKey(candidate);
      if ((firstJwt < candidate) !== (firstKey < candidateKey)) {
        secondJwt = candidate;
        secondKey = candidateKey;
        break;
      }
    }
    expect(secondJwt).not.toBe('');

    const lowId = '00000000-0000-4000-8000-000000000001';
    // Sorts after raw `eyJ...` JWTs and before `redacted-jwt:...`.
    const fPrefixedId = 'f0000000-0000-4000-8000-000000000001';
    const highId = 'z-token-1';

    const sb = initializeSandbox();
    consumeAppCheckToken(sb, lowId);
    consumeAppCheckToken(sb, fPrefixedId);
    consumeAppCheckToken(sb, highId);
    consumeAppCheckToken(sb, firstJwt);
    consumeAppCheckToken(sb, secondJwt);
    consumeAppCheckToken(sb, firstKey);
    const rawCheckpoint = await captureCheckpoint(sb);
    sb.dispose();

    // Sanity check: before redaction, the raw JWTs precede the `f`-prefixed UUID.
    const rawConsumed = rawCheckpoint.state['app-check']?.consumedTokens ?? [];
    expect(rawConsumed.indexOf(firstJwt)).toBeLessThan(rawConsumed.indexOf(fPrefixedId));

    const expectedOrder = [lowId, fPrefixedId, firstKey, secondKey, highId].sort();
    const rawBundle = JSON.stringify(rawCheckpoint);

    const sanitizedImport = sanitizeInboundFrame({
      t: 'op',
      id: 'imp-1',
      method: 'importState',
      bundle: rawBundle,
    } as InboundMessage) as Extract<InboundMessage, { t: 'op'; method: 'importState' }>;
    expect(JSON.parse(sanitizedImport.bundle).state['app-check'].consumedTokens).toEqual(expectedOrder);

    const sanitizedExport = sanitizeOutboundFrame({
      t: 'res',
      id: 'exp-1',
      ok: true,
      value: { bundle: rawBundle },
    });
    const exportedBundle = (sanitizedExport as { value: { bundle: string } }).value.bundle;
    expect(JSON.parse(exportedBundle).state['app-check'].consumedTokens).toEqual(expectedOrder);

    // Malformed importState snapshots still redact and sort without dropping the invalid entry.
    const malformedBundle = JSON.stringify({
      ...rawCheckpoint,
      state: {
        ...rawCheckpoint.state,
        'app-check': { consumedTokens: [firstJwt, fPrefixedId, ''] },
      },
    });
    const sanitizedMalformed = sanitizeInboundFrame({
      t: 'op',
      id: 'imp-bad',
      method: 'importState',
      bundle: malformedBundle,
    } as InboundMessage) as Extract<InboundMessage, { t: 'op'; method: 'importState' }>;
    expect(JSON.parse(sanitizedMalformed.bundle).state['app-check'].consumedTokens).toEqual([
      '',
      fPrefixedId,
      firstKey,
    ]);

    // Replay from a sanitized base checkpoint (rollover path) and exportState matches cleanly.
    const recorder = createReproRecorder({
      capture: async () => ({
        at: 1000,
        checkpoint: rawCheckpoint,
        databaseInstances: {},
        rules: { firestore: null, database: {}, storage: null },
        defaultInstance: '(default)',
        permissive: true,
        appOptions: { projectId: 'demo-proj' },
        sessions: {},
      }),
    });
    await recorder.inbound('s1', { t: 'op', id: 'exp-1', method: 'exportState' } as InboundMessage);
    recorder.outbound('s1', { t: 'res', id: 'exp-1', ok: true, value: { bundle: rawBundle } });
    const file = await buildReproFile(await recorder.log(), () => undefined);
    expect(file.base.checkpoint.state['app-check']?.consumedTokens).toEqual(expectedOrder);

    const report = await replayRepro(file, { planes: ['worker'] });
    expect(report.ok).toBe(true);
    expect(report.planes.worker?.divergences).toEqual([]);
  });

  test('drops completed finite AI stream subscriptions from base.subscriptions on window rollover', async () => {
    const emptySb = initializeSandbox();
    const emptyCkpt = await captureCheckpoint(emptySb);
    emptySb.dispose();
    const recorder = createReproRecorder({
      limit: 2,
      capture: async () => ({
        at: 1000,
        checkpoint: emptyCkpt,
        databaseInstances: {},
        rules: { firestore: null, database: {}, storage: null },
        defaultInstance: '(default)',
        permissive: true,
        appOptions: null,
        sessions: {},
      }),
    });
    await recorder.inbound('tab', {
      t: 'sub',
      subId: 'ai-fin',
      target: { service: 'ai', op: 'streamGenerateContent' },
      model: 'gemini-2.0-flash',
      request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    } as InboundMessage);
    recorder.outbound('tab', { t: 'snap', subId: 'ai-fin', value: { done: true } });
    await recorder.inbound('tab', { t: 'op', id: 'op-1', method: 'rtdb.get', instance: undefined, path: '/a' } as InboundMessage);
    await recorder.inbound('tab', { t: 'op', id: 'op-2', method: 'rtdb.get', instance: undefined, path: '/b' } as InboundMessage);
    await recorder.inbound('tab', { t: 'op', id: 'op-3', method: 'rtdb.get', instance: undefined, path: '/c' } as InboundMessage);
    const log = await recorder.log();
    expect(log.truncated).toBe(true);
    expect(log.base.subscriptions.tab).toBeUndefined();
  });

  test('re-mints expired verified sandbox App Check tokens on redeemed frames while keeping tampered tokens refused', async () => {
    const pastNow = Date.now() - 2 * 3600 * 1000;
    const expiredValidSandbox = await mintAppCheckToken(
      { appId: '1:123:web:app', projectId: 'demo-proj' },
      60,
      pastNow,
    );
    const tamperedSandbox = `${(await signAppCheckToken(
      { alg: 'RS256', kid: 'pyric-sandbox', typ: 'JWT' },
      {
        sub: '1:123:web:app',
        aud: ['projects/123', 'projects/demo-proj'],
        provider: 'pyric-sandbox',
        lu: 'pyric-sandbox',
        iss: 'https://firebaseappcheck.googleapis.com/123',
        iat: Math.floor(pastNow / 1000),
        exp: Math.floor(pastNow / 1000) + 60,
        jti: 'jti-tampered-1',
      },
    )).slice(0, -4)}AAAA`;

    const emptySb = initializeSandbox();
    const emptyCkpt = await captureCheckpoint(emptySb);
    emptySb.dispose();
    const agedFixture: ReproFile = {
      schema: REPRO_SCHEMA,
      createdAt: '2026-01-01T00:00:00.000Z',
      recordedBy: '0.1.0',
      truncated: false,
      base: {
        at: pastNow,
        checkpoint: emptyCkpt,
        databaseInstances: {},
        rules: { firestore: null, database: {}, storage: null },
        defaultInstance: '(default)',
        permissive: true,
        appOptions: { projectId: 'demo-proj', appId: '1:123:web:app' },
        sessions: {},
        subscriptions: {},
      },
      entries: [
        {
          kind: 'in',
          at: pastNow + 1,
          session: 'tab-aged',
          frame: {
            t: 'op',
            id: 'ai-ok',
            method: 'ai.generateContent',
            model: 'gemini-2.0-flash',
            request: { contents: [{ role: 'user', parts: [{ text: 'ping' }] }] },
            engine: { kind: 'scripted', script: [{ match: 'ping', respond: { text: 'pong' } }] },
            appCheck: { token: expiredValidSandbox.token, projectId: 'demo-proj', appId: '1:123:web:app' },
          } as InboundMessage,
        },
        {
          kind: 'out',
          at: pastNow + 2,
          session: 'tab-aged',
          frame: {
            t: 'res',
            id: 'ai-ok',
            ok: true,
            value: { candidates: [] },
          },
        },
        {
          kind: 'in',
          at: pastNow + 3,
          session: 'tab-aged',
          frame: {
            t: 'op',
            id: 'ai-tampered',
            method: 'ai.generateContent',
            model: 'gemini-2.0-flash',
            request: { contents: [{ role: 'user', parts: [{ text: 'ping' }] }] },
            appCheck: { token: tamperedSandbox, projectId: 'demo-proj', appId: '1:123:web:app' },
          } as InboundMessage,
        },
        {
          kind: 'out',
          at: pastNow + 4,
          session: 'tab-aged',
          frame: {
            t: 'res',
            id: 'ai-tampered',
            ok: false,
            error: {
              code: 'ai/UNAUTHENTICATED',
              message: 'Firebase App Check token is invalid.',
              aiEnvelope: {
                error: { code: 401, message: 'Firebase App Check token is invalid.', status: 'UNAUTHENTICATED' },
              },
              aiEvidence: {
                engine: 'scripted',
                requestedModel: 'gemini-2.0-flash',
                usageSource: 'scripted',
              },
            },
          },
        },
      ],
    };
    const agedReport = await replayRepro(agedFixture, { planes: ['worker'] });
    const div1 = agedReport.planes.worker?.divergences.find((d) => d.entry === 1);
    expect((div1?.actual as { ok?: boolean } | undefined)?.ok ?? true).toBe(true);
    expect(agedReport.planes.worker?.divergences.find((d) => d.entry === 3)).toBeUndefined();
  });

  test('loads and replays legacy pyric.repro.v1 fixtures on worker plane cleanly', async () => {
    const sb = initializeSandbox();
    const ckpt = await captureCheckpoint(sb);
    sb.dispose();
    const legacyState = { ...ckpt.state };
    delete legacyState.messaging;
    delete legacyState.crashlytics;
    delete legacyState['app-check'];
    delete legacyState.ai;
    delete legacyState.functions;
    const legacyRaw = {
      schema: 'pyric.repro.v1',
      createdAt: '2025-09-01T00:00:00.000Z',
      recordedBy: '0.1.0-alpha.30',
      truncated: false,
      base: {
        at: 1_756_684_800_000,
        checkpoint: { ...ckpt, state: legacyState },
        databaseInstances: {},
        rules: { firestore: null, database: {}, storage: null },
        defaultInstance: '(default)',
        permissive: true,
        appOptions: null,
        sessions: {},
        subscriptions: {},
      },
      entries: [
        {
          kind: 'in',
          at: 1_756_684_800_010,
          session: 'legacy-tab',
          frame: { t: 'op', id: 'legacy-1', method: 'rtdb.set', instance: undefined, path: '/legacy/ok', value: true },
        },
        {
          kind: 'out',
          at: 1_756_684_800_011,
          session: 'legacy-tab',
          frame: { t: 'res', id: 'legacy-1', ok: true, value: null },
        },
      ],
    };
    const parsed = parseRepro(legacyRaw);
    const report = await replayRepro(parsed, { planes: ['worker'] });
    expect(report.ok).toBe(true);
    expect(report.planes.worker?.checked).toBe(1);
  });
});
