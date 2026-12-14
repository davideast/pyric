import { describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { initializeSandbox } from 'pyric/sandbox';
import { deleteApp, initializeApp } from 'pyric-admin/app';
import { getAppCheck } from 'pyric-admin/app-check';
import type { BridgeMessage, WorkerResFrame } from '../../src/bridge/protocol.js';
import {
  buildFlutterChildEnv,
  detectFlutterBinary,
  FLUTTER_ANDROID_APP_ID,
  FLUTTER_APPLE_APP_ID,
  PROJECT_ID,
  runFlutterLiveTest,
  startLiveFlutterAppCheckHost,
  type ObservedOpRecord,
} from './native-flutter-appcheck-live-host-fixture.js';

const requireFlutterLive = process.env.PYRIC_REQUIRE_FLUTTER_LIVE === '1';
const isGenericCiShard = process.env.CI === 'true' && !requireFlutterLive;
const detectedFlutter = detectFlutterBinary();
const shouldSkipFlutterSubprocess =
  !requireFlutterLive && (isGenericCiShard || detectedFlutter === null);

function findByPrompt(records: ObservedOpRecord[], prompt: string): ObservedOpRecord {
  const matches = records.filter((record) => record.promptHint === prompt);
  expect(matches.length, `Expected exactly one frame for ${prompt}`).toBe(1);
  const first = matches[0];
  if (first === undefined) {
    throw new Error(`Missing frame for ${prompt}`);
  }
  return first;
}

function ttlOf(verified: { token: { exp?: unknown; iat?: unknown } }): number {
  const exp = verified.token.exp;
  const iat = verified.token.iat;
  if (typeof exp !== 'number' || typeof iat !== 'number') {
    throw new Error('Expected numeric exp and iat on verified App Check token');
  }
  return exp - iat;
}

describe('native Flutter App Check live-host conformance', () => {
  test('mints Flutter-scoped standard and limited-use RS256 App Check JWTs and enforces attached tokens and inbound validation', async () => {
    const host = await startLiveFlutterAppCheckHost();
    const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
    const adminApp = initializeApp(
      { sandbox: verifySandbox, projectId: PROJECT_ID },
      `flutter-appcheck-smoke-${Date.now()}`,
    );
    const socket = new WebSocket(host.bridgeUrl);

    try {
      const adminAppCheck = getAppCheck(adminApp);
      const replies = new Map<string, (frame: WorkerResFrame) => void>();
      socket.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as BridgeMessage;
        if (frame.type === 'worker-res') {
          const handler = replies.get(frame.id);
          if (handler !== undefined) {
            handler(frame);
          }
        }
      });

      await once(socket, 'open');
      const ackPromise = once(socket, 'message');
      socket.send(
        JSON.stringify({
          type: 'attach',
          protocol: 1,
          clientSessionId: 'flutter-appcheck-smoke',
          clientInfo: { platform: 'flutter' },
        } satisfies BridgeMessage),
      );
      await ackPromise;

      let seq = 0;
      const sendOp = (op: Record<string, unknown>): Promise<WorkerResFrame> => {
        seq += 1;
        const id = `fl-appcheck-${seq}`;
        return new Promise<WorkerResFrame>((resolveReply) => {
          replies.set(id, resolveReply);
          socket.send(JSON.stringify({ type: 'worker-op', id, op } as BridgeMessage));
        });
      };

      const standardRes = await sendOp({
        method: 'appCheck.getToken',
        appId: FLUTTER_ANDROID_APP_ID,
        projectId: PROJECT_ID,
        provider: 'play-integrity',
        forceRefresh: false,
      });
      expect(standardRes.ok).toBe(true);
      const standardVal = standardRes.value as { token: string; expireTimeMillis: number };
      const verifiedStandard = await adminAppCheck.verifyToken(standardVal.token);
      expect(verifiedStandard.appId).toBe(FLUTTER_ANDROID_APP_ID);
      expect(verifiedStandard.token.aud).toContain(`projects/${PROJECT_ID}`);
      expect(ttlOf(verifiedStandard)).toBe(3600);

      const limitedRes = await sendOp({
        method: 'appCheck.getLimitedUseToken',
        appId: FLUTTER_APPLE_APP_ID,
        projectId: PROJECT_ID,
        provider: 'app-attest',
      });
      expect(limitedRes.ok).toBe(true);
      const limitedVal = limitedRes.value as { token: string };
      const firstConsume = await adminAppCheck.verifyToken(limitedVal.token, { consume: true });
      expect(firstConsume.appId).toBe(FLUTTER_APPLE_APP_ID);
      expect(firstConsume.alreadyConsumed).toBe(false);
      expect(ttlOf(firstConsume)).toBe(300);
      const replayConsume = await adminAppCheck.verifyToken(limitedVal.token, { consume: true });
      expect(replayConsume.alreadyConsumed).toBe(true);

      // opWithAppCheck-style top-level appCheckToken is resolved by the AI gate when appCheck is absent.
      const aiOk = await sendOp({
        method: 'ai.generateContent',
        model: 'gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'smoke-ok' }] }] },
        appCheckToken: standardVal.token,
      });
      expect(aiOk.ok).toBe(true);

      const aiForged = await sendOp({
        method: 'ai.generateContent',
        model: 'gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'smoke-forged' }] }] },
        appCheckToken: 'forged.invalid.jwt',
      });
      expect(aiForged.ok).toBe(false);
      expect(aiForged.error?.code).toBe('ai/UNAUTHENTICATED');

      // Explicit null claim takes precedence over any fallback appCheckToken.
      const aiNullPrecedence = await sendOp({
        method: 'ai.generateContent',
        model: 'gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'smoke-null' }] }] },
        appCheck: { token: null },
        appCheckToken: standardVal.token,
      });
      expect(aiNullPrecedence.ok).toBe(false);
      expect(aiNullPrecedence.error?.code).toBe('ai/UNAUTHENTICATED');

      const badInbound = await sendOp({
        method: 'appCheck.getToken',
        forceRefresh: 'not-a-bool',
      });
      expect(badInbound.ok).toBe(false);
      expect(badInbound.error?.code).toBe('invalid-argument');
      expect(badInbound.error?.message).toContain('forceRefresh');

      const badAttached = await sendOp({
        method: 'getVersion',
        appCheckToken: 123,
      });
      expect(badAttached.ok).toBe(false);
      expect(badAttached.error?.code).toBe('invalid-argument');
      expect(badAttached.error?.message).toContain('appCheckToken');

      // Port-level cache is keyed by provider, and oversized or non-string providers reject.
      const debugRes = await sendOp({
        method: 'appCheck.getToken',
        appId: FLUTTER_ANDROID_APP_ID,
        projectId: PROJECT_ID,
        provider: 'debug',
        forceRefresh: false,
      });
      expect(debugRes.ok).toBe(true);
      const debugVal = debugRes.value as { token: string };
      expect(debugVal.token).not.toBe(standardVal.token);
      const cachedPlayIntegrity = await sendOp({
        method: 'appCheck.getToken',
        appId: FLUTTER_ANDROID_APP_ID,
        projectId: PROJECT_ID,
        provider: ' play-integrity ',
        forceRefresh: false,
      });
      expect((cachedPlayIntegrity.value as { token: string }).token).toBe(standardVal.token);

      const blankIds = await sendOp({
        method: 'appCheck.getToken',
        appId: '   ',
        projectId: '   ',
        provider: 'recaptcha-v3',
        forceRefresh: true,
      });
      expect(blankIds.ok).toBe(true);
      const fallbackToken = (blankIds.value as { token: string }).token;
      const fallbackPayload = JSON.parse(
        Buffer.from(fallbackToken.split('.')[1] ?? '', 'base64url').toString('utf8'),
      ) as { sub?: unknown; aud?: unknown };
      expect(fallbackPayload.sub).toBe('1:000000000000:android:pyricsandbox');
      expect(fallbackPayload.aud).toContain('projects/pyric-sandbox');

      const oversizedProvider = await sendOp({
        method: 'appCheck.getToken',
        provider: 'p'.repeat(129),
      });
      expect(oversizedProvider.ok).toBe(false);
      expect(oversizedProvider.error?.code).toBe('invalid-argument');
      expect(oversizedProvider.error?.message).toContain('provider');

      const throttled = await sendOp({
        method: 'appCheck.getToken',
        projectId: 'demo-fault-appcheck-throttled',
      });
      expect(throttled.ok).toBe(false);
      expect(throttled.error?.code).toBe('appCheck/throttled');
    } finally {
      socket.terminate();
      await deleteApp(adminApp);
      verifySandbox.dispose();
      await host.close();
    }
  });

  test.skipIf(shouldSkipFlutterSubprocess)(
    'runs packages/flutter-client app_check_live_host_test.dart and verifies every minted RS256 JWT via pyric-admin',
    async () => {
      if (detectedFlutter === null) {
        throw new Error('PYRIC_REQUIRE_FLUTTER_LIVE=1 is set, but `flutter` was not found.');
      }
      const host = await startLiveFlutterAppCheckHost();
      const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
      const adminApp = initializeApp(
        { sandbox: verifySandbox, projectId: PROJECT_ID },
        `flutter-appcheck-live-${Date.now()}`,
      );

      try {
        const result = await runFlutterLiveTest(
          detectedFlutter,
          buildFlutterChildEnv(host.bridgeUrl),
          'test/live_host/app_check_live_host_test.dart',
        );
        expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);

        const adminAppCheck = getAppCheck(adminApp);
        expect(host.traffic.mintedStandardTokens.length).toBeGreaterThanOrEqual(4);
        for (const jwt of host.traffic.mintedStandardTokens) {
          const verified = await adminAppCheck.verifyToken(jwt);
          expect([FLUTTER_ANDROID_APP_ID, FLUTTER_APPLE_APP_ID]).toContain(verified.appId);
          expect(verified.token.aud).toContain(`projects/${PROJECT_ID}`);
        }

        expect(host.traffic.mintedLimitedUseTokens.length).toBe(1);
        const limitedJwt = host.traffic.mintedLimitedUseTokens[0];
        if (limitedJwt === undefined) {
          throw new Error('Expected one limited-use token from Flutter App Check live-host test');
        }
        const consumeFirst = await adminAppCheck.verifyToken(limitedJwt, { consume: true });
        expect(consumeFirst.appId).toBe(FLUTTER_ANDROID_APP_ID);
        expect(consumeFirst.alreadyConsumed).toBe(false);
        const consumeReplay = await adminAppCheck.verifyToken(limitedJwt, { consume: true });
        expect(consumeReplay.alreadyConsumed).toBe(true);

        const aiAttachedTokens = host.traffic.attachedTokensByMethod.get('ai.generateContent');
        expect(aiAttachedTokens?.length).toBe(1);
        const attachedAiJwt = aiAttachedTokens?.[0];
        if (attachedAiJwt === undefined) {
          throw new Error('Expected opWithAppCheck to attach appCheckToken on ai.generateContent');
        }
        const verifiedAttached = await adminAppCheck.verifyToken(attachedAiJwt);
        expect(verifiedAttached.appId).toBe(FLUTTER_ANDROID_APP_ID);
      } finally {
        await deleteApp(adminApp);
        verifySandbox.dispose();
        await host.close();
      }
    },
    180_000,
  );

  test.skipIf(shouldSkipFlutterSubprocess)(
    'runs Flutter App Check error-normalization and disposed-guard live-host suite against injected wire faults and HostedRuntime rejections',
    async () => {
      if (detectedFlutter === null) {
        throw new Error('PYRIC_REQUIRE_FLUTTER_LIVE=1 is set, but `flutter` was not found.');
      }
      const host = await startLiveFlutterAppCheckHost();
      try {
        const result = await runFlutterLiveTest(
          detectedFlutter,
          buildFlutterChildEnv(host.bridgeUrl),
          'test/live_host/app_check_errors_live_host_test.dart',
        );
        expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);

        expect(host.traffic.injectedFaults).toContain(
          'appCheck.getToken:demo-fault-appcheck-throttled',
        );
        expect(host.traffic.injectedFaults).toContain(
          'appCheck.getToken:demo-fault-app-check-fetch-status',
        );
        expect(host.traffic.injectedFaults).toContain(
          'appCheck.getLimitedUseToken:demo-fault-app-check-underscore-denied',
        );
        expect(host.traffic.injectedFaults).toContain(
          'appCheck.getToken:demo-fault-malformed-expire-overflow',
        );
        expect(host.traffic.injectedFaults).toContain(
          'appCheck.getToken:demo-fault-fail-second-refresh',
        );
        expect(host.traffic.injectedFaults).toContain(
          'appCheck.getToken:demo-fault-delayed-mint',
        );
        expect(host.traffic.injectedFaults).toContain(
          'appCheck.getLimitedUseToken:demo-fault-delayed-mint',
        );
        // opWithAppCheck joins the in-flight delayed standard mint rather than issuing a second wire call.
        const delayedStandard = host.traffic.injectedFaults.filter(
          (fault) => fault === 'appCheck.getToken:demo-fault-delayed-mint',
        );
        expect(delayedStandard.length).toBe(1);

        const getVersionOps = host.traffic.observedOps.filter(
          (record) => record.method === 'getVersion',
        );
        expect(getVersionOps.length).toBe(1);
        expect(getVersionOps[0]?.appCheckToken).toBeUndefined();

        const aiOps = host.traffic.observedOps.filter((record) =>
          record.method.startsWith('ai.'),
        );
        expect(aiOps).toEqual([]);
        expect(host.traffic.mintedStandardTokens.length).toBeGreaterThanOrEqual(4);
      } finally {
        await host.close();
      }
    },
    180_000,
  );

  test.skipIf(shouldSkipFlutterSubprocess)(
    'runs Flutter App Check opWithAppCheck and cross-service AI/Functions propagation live-host suite',
    async () => {
      if (detectedFlutter === null) {
        throw new Error('PYRIC_REQUIRE_FLUTTER_LIVE=1 is set, but `flutter` was not found.');
      }
      const host = await startLiveFlutterAppCheckHost();
      const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
      const adminApp = initializeApp(
        { sandbox: verifySandbox, projectId: PROJECT_ID },
        `flutter-appcheck-prop-${Date.now()}`,
      );

      try {
        const result = await runFlutterLiveTest(
          detectedFlutter,
          buildFlutterChildEnv(host.bridgeUrl),
          'test/live_host/app_check_propagation_live_host_test.dart',
        );
        expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);

        const adminAppCheck = getAppCheck(adminApp);
        // Cached across all standard opWithAppCheck, AI unary/count/stream, and callable call/stream requests.
        expect(host.traffic.mintedStandardTokens.length).toBe(1);
        const standardJwt = host.traffic.mintedStandardTokens[0];
        if (standardJwt === undefined) {
          throw new Error('Expected one cached standard token during propagation suite');
        }
        const verifiedStd = await adminAppCheck.verifyToken(standardJwt);
        expect(verifiedStd.appId).toBe(FLUTTER_ANDROID_APP_ID);
        expect(ttlOf(verifiedStd)).toBe(3600);

        // 2 limited-first AI + 1 preLimited + 2 opWithAppCheck limited + 1 limited callable.
        expect(host.traffic.mintedLimitedUseTokens.length).toBe(6);
        const limitedJtis = new Set<string>();
        for (const jwt of host.traffic.mintedLimitedUseTokens) {
          expect(jwt).not.toBe(standardJwt);
          const consumed = await adminAppCheck.verifyToken(jwt, { consume: true });
          expect(consumed.alreadyConsumed).toBe(false);
          expect(consumed.appId).toBe(FLUTTER_ANDROID_APP_ID);
          expect(ttlOf(consumed)).toBe(300);
          if (typeof consumed.token.jti === 'string') {
            limitedJtis.add(consumed.token.jti);
          }
          const replay = await adminAppCheck.verifyToken(jwt, { consume: true });
          expect(replay.alreadyConsumed).toBe(true);
        }
        expect(limitedJtis.size).toBe(6);

        const limitedSet = new Set(host.traffic.mintedLimitedUseTokens);
        const ops = host.traffic.observedOps;
        const subs = host.traffic.observedSubs;

        const limUnary = findByPrompt(ops, 'PROMPT_LIMITED_FIRST_UNARY');
        expect(typeof limUnary.appCheckToken).toBe('string');
        expect(limitedSet.has(limUnary.appCheckToken ?? '')).toBe(true);
        expect(limUnary.appCheckClaimToken).toBe(limUnary.appCheckToken);

        const limStream = findByPrompt(subs, 'PROMPT_LIMITED_FIRST_STREAM');
        expect(limStream.method).toBe('ai.streamGenerateContent');
        expect(limitedSet.has(limStream.appCheckToken ?? '')).toBe(true);
        expect(limStream.appCheckClaimToken).toBe(limStream.appCheckToken);
        expect(limStream.appCheckToken).not.toBe(limUnary.appCheckToken);

        const opStdOne = findByPrompt(ops, 'PROMPT_OP_STD_ONE');
        expect(opStdOne.appCheckToken).toBe(standardJwt);
        expect(opStdOne.actAsMode).toBe('anon');
        for (const prompt of ['PROMPT_OP_STD_EMPTY', 'PROMPT_OP_STD_SPACE', 'PROMPT_OP_STD_NONSTR']) {
          expect(findByPrompt(ops, prompt).appCheckToken).toBe(standardJwt);
        }

        const preserved = findByPrompt(ops, 'PROMPT_OP_PRESERVED');
        expect(limitedSet.has(preserved.appCheckToken ?? '')).toBe(true);
        expect(findByPrompt(ops, 'PROMPT_OP_FORGED').appCheckToken).toBe('forged.invalid.jwt');

        const opLimOne = findByPrompt(ops, 'PROMPT_OP_LIM_ONE');
        const opLimTwo = findByPrompt(ops, 'PROMPT_OP_LIM_TWO');
        expect(limitedSet.has(opLimOne.appCheckToken ?? '')).toBe(true);
        expect(limitedSet.has(opLimTwo.appCheckToken ?? '')).toBe(true);
        expect(opLimOne.appCheckToken).not.toBe(opLimTwo.appCheckToken);

        for (const prompt of ['PROMPT_STD_UNARY', 'PROMPT_STD_COUNT']) {
          const rec = findByPrompt(ops, prompt);
          expect(rec.appCheckToken).toBe(standardJwt);
          expect(rec.appCheckClaimToken).toBe(standardJwt);
        }
        const stdStream = findByPrompt(subs, 'PROMPT_STD_STREAM');
        expect(stdStream.appCheckToken).toBe(standardJwt);
        expect(stdStream.appCheckClaimToken).toBe(standardJwt);

        const noBleedUnary = findByPrompt(ops, 'PROMPT_SECONDARY_NO_BLEED_UNARY');
        expect(noBleedUnary.appCheckToken).toBeUndefined();
        expect(noBleedUnary.appCheckClaimToken).toBeUndefined();
        const noBleedStream = findByPrompt(subs, 'PROMPT_SECONDARY_NO_BLEED_STREAM');
        expect(noBleedStream.appCheckToken).toBeUndefined();
        expect(noBleedStream.appCheckClaimToken).toBeUndefined();

        expect(ops.some((record) => record.promptHint === 'PROMPT_FAULT_OP_MUST_NOT_SEND')).toBe(false);

        const calls = host.traffic.callableRequests;
        expect(calls.length).toBe(5);
        expect(calls[0]?.appCheckToken).toBe(standardJwt);
        expect(calls[0]?.acceptsEventStream).toBe(false);
        expect(limitedSet.has(calls[1]?.appCheckToken ?? '')).toBe(true);
        expect(calls[2]?.appCheckToken).toBe(standardJwt);
        expect(calls[2]?.acceptsEventStream).toBe(true);
        expect(calls[3]?.appCheckToken).toBeUndefined();
        expect(calls[4]?.appCheckToken).toBeUndefined();
      } finally {
        await deleteApp(adminApp);
        verifySandbox.dispose();
        await host.close();
      }
    },
    180_000,
  );

  test.skipIf(shouldSkipFlutterSubprocess)(
    'runs Flutter App Check provider-slug routing and delegate-scoping dispose lifecycle live-host suite',
    async () => {
      if (detectedFlutter === null) {
        throw new Error('PYRIC_REQUIRE_FLUTTER_LIVE=1 is set, but `flutter` was not found.');
      }
      const host = await startLiveFlutterAppCheckHost();
      const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
      const adminApp = initializeApp(
        { sandbox: verifySandbox, projectId: PROJECT_ID },
        `flutter-appcheck-scope-${Date.now()}`,
      );

      try {
        const result = await runFlutterLiveTest(
          detectedFlutter,
          buildFlutterChildEnv(host.bridgeUrl),
          'test/live_host/app_check_providers_and_delegates_live_host_test.dart',
        );
        expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);

        const expectedCaseProviders = [
          'debug',
          'play-integrity',
          'recaptcha',
          'debug',
          'app-attest',
          'device-check',
          'app-attest-with-device-check-fallback',
          'recaptcha',
          'debug',
          'recaptcha-v3',
          'recaptcha-v3',
          'recaptcha-enterprise',
          'debug',
          'http-provider',
          'debug',
          'play-integrity',
          'debug',
          'app-attest',
          'device-check',
          'app-attest-with-device-check-fallback',
          'debug',
          'app-attest',
        ];
        const standardReqs = host.traffic.mintRequests.filter(
          (req) => req.method === 'appCheck.getToken',
        );
        // 22 slug cases + 1 webScoped + 2 phase-1 delegates + 2 phase-2 delegates; no leaked post-dispose refresh.
        expect(standardReqs.length).toBe(27);
        expect(standardReqs.slice(0, 22).map((req) => req.provider)).toEqual(expectedCaseProviders);
        expect(standardReqs[0]?.forceRefresh).toBe(false);
        for (let i = 1; i < 22; i += 1) {
          expect(standardReqs[i]?.forceRefresh, `case ${i} should force after switch`).toBe(true);
        }
        expect(standardReqs[22]?.provider).toBe('recaptcha-enterprise');
        expect(standardReqs.slice(23).map((req) => req.appId)).toEqual([
          FLUTTER_ANDROID_APP_ID,
          FLUTTER_APPLE_APP_ID,
          FLUTTER_ANDROID_APP_ID,
          '1:424242424242:android:rotatedscope',
        ]);

        const limitedReqs = host.traffic.mintRequests.filter(
          (req) => req.method === 'appCheck.getLimitedUseToken',
        );
        expect(limitedReqs.map((req) => req.provider)).toEqual([
          'recaptcha-enterprise',
          'app-attest-with-device-check-fallback',
        ]);
        expect(host.traffic.mintRequests.every((req) => !req.hasSecretField)).toBe(true);

        const adminAppCheck = getAppCheck(adminApp);
        expect(host.traffic.mintedStandardTokens.length).toBe(27);
        for (const jwt of host.traffic.mintedStandardTokens) {
          const verified = await adminAppCheck.verifyToken(jwt);
          expect(verified.token.aud).toContain(`projects/${PROJECT_ID}`);
          expect(ttlOf(verified)).toBe(3600);
        }
        for (const jwt of host.traffic.mintedLimitedUseTokens) {
          const consumed = await adminAppCheck.verifyToken(jwt, { consume: true });
          expect(consumed.alreadyConsumed).toBe(false);
          expect(ttlOf(consumed)).toBe(300);
        }

        const getVersionOps = host.traffic.observedOps.filter((op) => op.method === 'getVersion');
        expect(getVersionOps.length).toBe(1);
        expect(getVersionOps[0]?.appCheckToken).toBeUndefined();

        expect(host.traffic.openedSockets).toBe(3);
        expect(host.traffic.closedSockets).toBe(3);
      } finally {
        await deleteApp(adminApp);
        verifySandbox.dispose();
        await host.close();
      }
    },
    180_000,
  );
});
