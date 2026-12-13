import { describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { WebSocket } from 'ws';
import { initializeSandbox } from 'pyric/sandbox';
import { deleteApp, initializeApp } from 'pyric-admin/app';
import { getAppCheck } from 'pyric-admin/app-check';
import type { BridgeMessage, WorkerResFrame } from '../../src/bridge/protocol.js';
import {
  detectCompatibleJavaMajor,
  KT_CLIENT_DIR,
  LIMITED_APP_ID,
  PROJECT_ID,
  readJUnitReportXml,
  REPO_ROOT,
  shouldSkipKotlinLiveGradleRun,
  STANDARD_APP_ID,
  startLiveAiBridgeHost,
  unwrapOkFrame,
} from './native-kotlin-ai-live-host-fixture.js';

interface RelayedAiEnvelope {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: Array<{ '@type'?: string; reason?: string }>;
  };
}

function assertCleanJUnitXml(reportFileName: string, expectedTests: number): void {
  const xml = readJUnitReportXml(reportFileName);
  expect(xml).toContain(`tests="${expectedTests}"`);
  expect(xml).toContain('skipped="0"');
  expect(xml).toContain('failures="0"');
  expect(xml).toContain('errors="0"');
}

const detectedJavaMajor = detectCompatibleJavaMajor();
const hasCompatibleJdk = detectedJavaMajor !== null && detectedJavaMajor >= 21;
const shouldSkipGradleRun = shouldSkipKotlinLiveGradleRun(process.env, detectedJavaMajor);

describe('native Kotlin AI Logic live-host conformance', () => {
  test('evaluates CI=true and JDK >= 21 skip predicate matching native-kotlin-appcheck-conformance', () => {
    expect(shouldSkipKotlinLiveGradleRun({ CI: 'true' }, 21)).toBe(true);
    expect(shouldSkipKotlinLiveGradleRun({ CI: 'true', PYRIC_REQUIRE_KOTLIN_LIVE: '1' }, 21)).toBe(false);
    expect(shouldSkipKotlinLiveGradleRun({}, 17)).toBe(true);
    expect(shouldSkipKotlinLiveGradleRun({}, null)).toBe(true);
    expect(shouldSkipKotlinLiveGradleRun({}, 21)).toBe(false);
  });

  test('serves scripted unary generateContent, countTokens, blocked candidates, ErrorInfo details, and App Check gating over WebSocket', async () => {
    const host = await startLiveAiBridgeHost();
    const socket = new WebSocket(host.bridgeUrl);

    try {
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
          clientSessionId: 'kotlin-ai-smoke',
          clientInfo: { platform: 'kotlin' },
        } satisfies BridgeMessage),
      );
      await ackPromise;

      let seq = 0;
      const sendOp = async (op: Record<string, unknown>): Promise<WorkerResFrame> => {
        seq += 1;
        const id = `ai-op-${seq}`;
        const replyPromise = new Promise<WorkerResFrame>((resolveReply) => {
          replies.set(id, resolveReply);
        });
        socket.send(JSON.stringify({ type: 'worker-op', id, op } as BridgeMessage));
        return replyPromise;
      };

      const minted = unwrapOkFrame(
        await sendOp({
          method: 'appCheck.getToken',
          appId: STANDARD_APP_ID,
          projectId: PROJECT_ID,
          provider: 'debug',
          forceRefresh: false,
        }),
        'appCheck.getToken',
      ) as { token: string };

      const genVal = unwrapOkFrame(
        await sendOp({
          method: 'ai.generateContent',
          model: 'models/gemini-2.5-flash',
          request: { contents: [{ role: 'user', parts: [{ text: 'SMOKE_UNARY: ping' }] }] },
          appCheck: { token: minted.token },
        }),
        'ai.generateContent',
      ) as { candidates: Array<{ content: { parts: Array<{ text?: string }> }; finishReason?: string }> };
      expect(genVal.candidates[0]?.content.parts[0]?.text).toBe('smoke-unary-ok');
      expect(genVal.candidates[0]?.finishReason).toBe('STOP');

      const countVal = unwrapOkFrame(
        await sendOp({
          method: 'ai.countTokens',
          model: 'models/gemini-2.5-flash',
          request: { contents: [{ role: 'user', parts: [{ text: 'count these deterministic tokens' }] }] },
          appCheck: { token: minted.token },
        }),
        'ai.countTokens',
      ) as { totalTokens: number };
      expect(countVal.totalTokens).toBeGreaterThan(0);

      const blockedVal = unwrapOkFrame(
        await sendOp({
          method: 'ai.generateContent',
          model: 'models/gemini-2.5-flash',
          request: { contents: [{ role: 'user', parts: [{ text: 'SMOKE_SAFETY_BLOCK' }] }] },
        }),
        'safety-blocked generateContent',
      ) as { candidates: Array<{ finishReason?: string }> };
      expect(blockedVal.candidates[0]?.finishReason).toBe('SAFETY');

      const locationErrRes = await sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'SMOKE_ERR_LOCATION_DETAIL' }] }] },
        appCheck: { token: minted.token },
      });
      expect(locationErrRes.ok).toBe(false);
      if (locationErrRes.ok) {
        throw new Error('Expected location ErrorInfo failure');
      }
      expect(locationErrRes.error.code).toBe('ai/FAILED_PRECONDITION');
      const locationEnv = locationErrRes.error.aiEnvelope as RelayedAiEnvelope | undefined;
      expect(locationEnv?.error?.details?.[0]?.reason).toBe('USER_LOCATION_NOT_SUPPORTED');

      const disabledErrRes = await sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'SMOKE_ERR_DISABLED_DETAIL' }] }] },
        appCheck: { token: minted.token },
      });
      expect(disabledErrRes.ok).toBe(false);
      if (disabledErrRes.ok) {
        throw new Error('Expected service-disabled ErrorInfo failure');
      }
      expect(disabledErrRes.error.code).toBe('ai/PERMISSION_DENIED');
      const disabledEnv = disabledErrRes.error.aiEnvelope as RelayedAiEnvelope | undefined;
      expect(disabledEnv?.error?.details?.[0]?.reason).toBe('SERVICE_DISABLED');

      const deadlineErrRes = await sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'SMOKE_ERR_DEADLINE_WIRE' }] }] },
        appCheck: { token: minted.token },
      });
      expect(deadlineErrRes.ok).toBe(false);
      if (deadlineErrRes.ok) {
        throw new Error('Expected deadline-exceeded wire failure');
      }
      expect(deadlineErrRes.error.code).toBe('ai/DEADLINE_EXCEEDED');
      const deadlineEnv = deadlineErrRes.error.aiEnvelope as RelayedAiEnvelope | undefined;
      expect(deadlineEnv?.error?.code).toBe(504);

      const badAppCheckRes = await sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'SMOKE_UNARY: rejected' }] }] },
        appCheck: { token: 'invalid.appcheck.token' },
      });
      expect(badAppCheckRes.ok).toBe(false);
      if (badAppCheckRes.ok) {
        throw new Error('Expected invalid App Check claim to be rejected by AiBroker');
      }
      expect(badAppCheckRes.error.code).toBe('ai/UNAUTHENTICATED');
      expect(badAppCheckRes.error.message).toContain('Firebase App Check token is invalid.');
    } finally {
      socket.terminate();
      await host.close();
    }
  });

  test.skipIf(shouldSkipGradleRun)(
    'runs packages/kt-client AiLiveHostConformanceTest suites over OkHttp and verifies attached App Check JWTs via pyric-admin',
    async () => {
      if (!hasCompatibleJdk) {
        throw new Error(`PYRIC_REQUIRE_KOTLIN_LIVE=1 requires JDK >= 21, detected: ${String(detectedJavaMajor)}`);
      }
      const host = await startLiveAiBridgeHost();
      const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
      const adminApp = initializeApp({ sandbox: verifySandbox, projectId: PROJECT_ID }, `ai-kt-live-${Date.now()}`);

      try {
        const gradleArgs = [
          resolve(KT_CLIENT_DIR, 'gradlew'),
          '-p',
          KT_CLIENT_DIR,
          ':cleanTest',
          ':test',
          '--tests',
          'dev.pyric.e2e.AiLiveHostConformanceTest',
          '--tests',
          'dev.pyric.e2e.AiLiveHostHardeningConformanceTest',
          '--tests',
          'dev.pyric.e2e.AiLiveHostConcurrencyConformanceTest',
          '--tests',
          'dev.pyric.e2e.AiLiveHostErrorsAndTimeoutsConformanceTest',
          '--tests',
          'dev.pyric.e2e.AiLiveHostStructuredOutputAndWireConformanceTest',
          '--tests',
          'dev.pyric.e2e.AiLiveHostInstanceAndBackendsConformanceTest',
          '--stacktrace',
          '--no-daemon',
        ];
        const proc = Bun.spawn(gradleArgs, {
          cwd: REPO_ROOT,
          env: { ...process.env, PYRIC_LIVE_AI_BRIDGE_URL: host.bridgeUrl, PYRIC_LIVE_BRIDGE_URL: host.bridgeUrl },
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        if (exitCode !== 0) {
          throw new Error(`Gradle live-host AI tests exited ${exitCode}:\n${stdout}\n${stderr}`);
        }

        assertCleanJUnitXml('TEST-dev.pyric.e2e.AiLiveHostConformanceTest.xml', 6);
        assertCleanJUnitXml('TEST-dev.pyric.e2e.AiLiveHostHardeningConformanceTest.xml', 4);
        assertCleanJUnitXml('TEST-dev.pyric.e2e.AiLiveHostConcurrencyConformanceTest.xml', 4);
        assertCleanJUnitXml('TEST-dev.pyric.e2e.AiLiveHostErrorsAndTimeoutsConformanceTest.xml', 3);
        assertCleanJUnitXml('TEST-dev.pyric.e2e.AiLiveHostStructuredOutputAndWireConformanceTest.xml', 3);
        assertCleanJUnitXml('TEST-dev.pyric.e2e.AiLiveHostInstanceAndBackendsConformanceTest.xml', 5);

        expect(host.traffic.verifiedInboundSpectrumCount).toBe(1);
        expect(host.traffic.verifiedRichSchemaRequestCount).toBe(2);
        expect(host.traffic.verifiedToolConfigRequestCount).toBe(1);
        expect(host.traffic.delayedTimeoutOpCount).toBe(3);
        expect(host.traffic.heldChatGuardOpCount).toBe(4);
        expect(host.traffic.delayedTimeoutStreamSubIds.length).toBe(1);
        const timedOutSubId = host.traffic.delayedTimeoutStreamSubIds[0];
        if (timedOutSubId === undefined) {
          throw new Error('Expected delayed timeout stream subscription');
        }
        expect(host.traffic.aiStreamUnsubIds).toContain(timedOutSubId);

        expect(host.traffic.leakedRejectedRequestCount).toBe(0);
        expect(host.traffic.agentPlatformSeverityCount).toBe(1);
        expect(host.traffic.noBleedOpCount).toBe(2);
        expect(host.traffic.noBleedWithAttachedTokenCount).toBe(0);
        expect(host.traffic.resetHeldStreamSubIds.length).toBe(1);
        const resetHeldSubId = host.traffic.resetHeldStreamSubIds[0];
        if (resetHeldSubId === undefined) {
          throw new Error('Expected reset-held stream subscription');
        }
        expect(host.traffic.aiStreamUnsubIds).toContain(resetHeldSubId);

        expect([...host.traffic.backendNormOpModels].sort()).toEqual(
          [
            'ai.countTokens:models/gemini-2.5-flash',
            'ai.countTokens:publishers/google/models/gemini-2.5-pro',
            'ai.generateContent:models/gemini-2.5-flash',
            'ai.generateContent:models/gemini-2.5-flash',
            'ai.generateContent:models/gemini-2.5-flash',
            'ai.generateContent:models/gemini-2.5-flash',
            'ai.generateContent:publishers/custom/models/custom-gemini',
            'ai.generateContent:publishers/google/models/gemini-2.5-pro',
            'ai.generateContent:publishers/google/models/gemini-2.5-pro',
            'ai.generateContent:publishers/google/models/gemini-2.5-pro',
            'ai.generateContent:publishers/google/models/gemini-2.5-pro',
          ].sort(),
        );
        expect([...host.traffic.backendNormStreamModels].sort()).toEqual(
          [
            'models/gemini-2.5-flash',
            'publishers/custom/models/custom-gemini',
            'publishers/google/models/gemini-2.5-flash',
            'publishers/google/models/gemini-2.5-pro',
          ].sort(),
        );

        const allObservedModels = [...host.traffic.aiOpModels, ...host.traffic.aiStreamModels];
        for (const observed of allObservedModels) {
          expect(observed.trim()).toBe(observed);
          expect(observed.length).toBeGreaterThan(0);
          expect(/\s/.test(observed)).toBe(false);
          expect(observed.endsWith('/')).toBe(false);
          expect(observed).not.toContain('models/models/');
          expect(observed).not.toContain('publishers/google/publishers/');
          const hasValidRoot = observed.startsWith('models/') || observed.startsWith('publishers/');
          expect(hasValidRoot).toBe(true);
        }

        expect(host.traffic.aiOpModels).toContain('models/gemini-2.5-flash');
        expect(host.traffic.aiOpModels).toContain('publishers/google/models/gemini-2.5-pro');
        expect(host.traffic.aiOpModels).toContain('publishers/google/models/gemini-2.5-flash-lite');
        expect(host.traffic.aiStreamModels).toContain('models/gemini-2.5-flash');
        expect(host.traffic.aiStreamModels).toContain('publishers/google/models/gemini-2.5-flash');
        expect(host.traffic.aiStreamSubIds.length).toBeGreaterThanOrEqual(28);
        expect(host.traffic.aiStreamUnsubIds.length).toBeGreaterThanOrEqual(7);

        expect(host.traffic.aiAppCheckClaims.length).toBe(7);
        expect(host.traffic.aiStreamAppCheckClaims.length).toBe(6);
        const validClaims = [...host.traffic.aiAppCheckClaims, ...host.traffic.aiStreamAppCheckClaims].filter(
          (tok): tok is string => typeof tok === 'string' && tok !== 'forged.unsigned.jwt',
        );
        expect(validClaims.length).toBe(11);

        const adminAppCheck = getAppCheck(adminApp);
        for (const jwt of validClaims) {
          const verified = await adminAppCheck.verifyToken(jwt);
          expect([STANDARD_APP_ID, LIMITED_APP_ID]).toContain(verified.appId);
          expect(verified.token.aud).toContain(`projects/${PROJECT_ID}`);
        }

        expect(host.traffic.mintedLimitedUseTokens.length).toBe(6);
        const distinctLimited = new Set(host.traffic.mintedLimitedUseTokens);
        expect(distinctLimited.size).toBe(6);

        for (const limitedJwt of host.traffic.mintedLimitedUseTokens) {
          const firstConsume = await adminAppCheck.verifyToken(limitedJwt, { consume: true });
          expect(firstConsume.appId).toBe(LIMITED_APP_ID);
          expect(firstConsume.alreadyConsumed).toBe(false);
          const replayConsume = await adminAppCheck.verifyToken(limitedJwt, { consume: true });
          expect(replayConsume.alreadyConsumed).toBe(true);
        }
      } finally {
        await deleteApp(adminApp);
        verifySandbox.dispose();
        await host.close();
      }
    },
    300_000,
  );
});
