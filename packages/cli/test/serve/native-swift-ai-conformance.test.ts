import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { initializeSandbox } from 'pyric/sandbox';
import { deleteApp, initializeApp } from 'pyric-admin/app';
import { getAppCheck } from 'pyric-admin/app-check';
import type {
  BridgeMessage,
  WorkerResFrame,
  WorkerSnapFrame,
} from '../../src/bridge/protocol.js';
import {
  FORGED_APP_CHECK_TOKEN,
  IOS_APP_ID,
  PROJECT_ID,
  REPO_ROOT,
  SWIFT_CLIENT_DIR,
  startLiveSwiftAiBridgeHost,
} from './native-swift-ai-live-host-fixture.ts';
import {
  SWIFT_LIVE_HOST_SCRATCH_SUBPATH,
  SWIFT_LIVE_HOST_TEST_TIMEOUT_MS,
  SWIFT_TEST_TIMEOUT_MS,
  buildSwiftLiveHostTests,
  collectProcessEnv,
  formatSubprocessFailure,
  runManagedSubprocess,
} from './swift-live-host-subprocess.ts';

interface RelayedAiEnvelope {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: Array<{ '@type'?: string; reason?: string; domain?: string }>;
  };
}

interface RelayedStreamError {
  code?: string;
  message?: string;
  aiEnvelope?: RelayedAiEnvelope;
}

function detectRunnableSwiftBinary(): string | null {
  const swiftBin = Bun.which('swift');
  if (swiftBin === null) {
    return null;
  }
  const probe = spawnSync(swiftBin, ['test', '--version'], { encoding: 'utf8' });
  if (probe.error !== undefined || probe.status !== 0) {
    return null;
  }
  return swiftBin;
}

const requireSwiftLive = process.env.PYRIC_REQUIRE_SWIFT_LIVE === '1';
const isGenericCiShard = process.env.CI === 'true' && !requireSwiftLive;
const detectedSwiftBinary = detectRunnableSwiftBinary();
const shouldSkipSwiftSubprocess =
  !requireSwiftLive && (isGenericCiShard || detectedSwiftBinary === null);

describe('native Swift Firebase AI Logic live-host conformance', () => {
  test('serves unary, streaming, prompt blocks, empty candidates, wire errors, App Check gating, and unsub over WebSocket', async () => {
    const host = await startLiveSwiftAiBridgeHost();
    const socket = new WebSocket(host.bridgeUrl);

    try {
      const replies = new Map<string, (frame: WorkerResFrame) => void>();
      const snapsBySub = new Map<string, Array<Record<string, unknown>>>();
      const doneWaiters = new Map<string, () => void>();

      socket.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as BridgeMessage;
        if (frame.type === 'worker-res') {
          const handler = replies.get(frame.id);
          if (handler !== undefined) {
            handler(frame);
          }
        } else if (frame.type === 'worker-snap') {
          const snap = frame as WorkerSnapFrame;
          let list = snapsBySub.get(snap.subId);
          if (list === undefined) {
            list = [];
            snapsBySub.set(snap.subId, list);
          }
          const val = snap.value as Record<string, unknown>;
          list.push(val);
          if (val.done === true || val.__error !== undefined) {
            const finish = doneWaiters.get(snap.subId);
            if (finish !== undefined) {
              finish();
            }
          }
        }
      });

      await once(socket, 'open');
      const ackPromise = once(socket, 'message');
      socket.send(
        JSON.stringify({
          type: 'attach',
          protocol: 1,
          clientSessionId: 'swift-ai-smoke',
          clientInfo: { platform: 'swift', deviceLabel: 'pyric-ai' },
        } satisfies BridgeMessage),
      );
      await ackPromise;

      let seq = 0;
      const sendOp = async (op: Record<string, unknown>): Promise<WorkerResFrame> => {
        seq += 1;
        const id = `swift-ai-op-${seq}`;
        const replyPromise = new Promise<WorkerResFrame>((resolveReply) => {
          replies.set(id, resolveReply);
        });
        socket.send(JSON.stringify({ type: 'worker-op', id, op } as BridgeMessage));
        return replyPromise;
      };

      const runStream = async (
        subId: string,
        prompt: string,
        appCheck: { token: string | null },
      ): Promise<Array<Record<string, unknown>>> => {
        const streamDone = new Promise<void>((resolveDone) => {
          doneWaiters.set(subId, resolveDone);
        });
        socket.send(
          JSON.stringify({
            type: 'worker-sub',
            subId,
            sub: {
              target: { service: 'ai', op: 'streamGenerateContent' },
              model: 'models/gemini-2.5-flash',
              request: { contents: [{ role: 'user', parts: [{ text: prompt }] }] },
              appCheck,
            },
          } as BridgeMessage),
        );
        await streamDone;
        return snapsBySub.get(subId) ?? [];
      };

      // Null and forged App Check claims are rejected across unary, countTokens, and streaming
      const deniedUnary = await sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'denied' }] }] },
        appCheck: { token: null },
      });
      expect(deniedUnary.ok).toBe(false);
      if (!deniedUnary.ok) {
        expect(deniedUnary.error.code).toBe('ai/UNAUTHENTICATED');
        expect(deniedUnary.error.message).toBe('Firebase App Check token is invalid.');
      }

      const deniedCount = await sendOp({
        method: 'ai.countTokens',
        model: 'models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'denied-count' }] }] },
        appCheck: { token: null },
      });
      expect(deniedCount.ok).toBe(false);
      if (!deniedCount.ok) {
        expect(deniedCount.error.code).toBe('ai/UNAUTHENTICATED');
      }

      const deniedStreamSnaps = await runStream('swift-ai-sub-unauth', 'denied-stream', { token: null });
      const deniedStreamErr = deniedStreamSnaps[0]?.__error as RelayedStreamError | undefined;
      expect(deniedStreamErr?.code).toBe('ai/UNAUTHENTICATED');
      expect(deniedStreamErr?.aiEnvelope?.error?.code).toBe(401);

      const forgedUnary = await sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'forged-unary' }] }] },
        appCheck: { token: FORGED_APP_CHECK_TOKEN },
      });
      expect(forgedUnary.ok).toBe(false);
      if (!forgedUnary.ok) {
        expect(forgedUnary.error.code).toBe('ai/UNAUTHENTICATED');
      }

      const forgedStreamSnaps = await runStream('swift-ai-sub-forged', 'forged-stream', {
        token: FORGED_APP_CHECK_TOKEN,
      });
      const forgedStreamErr = forgedStreamSnaps[0]?.__error as RelayedStreamError | undefined;
      expect(forgedStreamErr?.code).toBe('ai/UNAUTHENTICATED');

      // Mint a valid sandbox App Check JWT and call unary, countTokens, and streaming
      const mintRes = await sendOp({
        method: 'appCheck.getToken',
        appId: IOS_APP_ID,
        projectId: PROJECT_ID,
        provider: 'debug',
        forceRefresh: false,
      });
      expect(mintRes.ok).toBe(true);
      if (!mintRes.ok) {
        throw new Error('Expected appCheck.getToken to succeed');
      }
      const jwt = (mintRes.value as { token: string }).token;

      const thoughtRes = await sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'LIVE_THOUGHT_PROMPT' }] }] },
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(thoughtRes.ok).toBe(true);

      const countRes = await sendOp({
        method: 'ai.countTokens',
        model: 'publishers/google/models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'count swift tokens' }] }] },
        appCheck: { token: jwt },
      });
      expect(countRes.ok).toBe(true);
      if (countRes.ok) {
        const counted = countRes.value as { totalTokens: number };
        expect(counted.totalTokens).toBeGreaterThan(0);
      }

      const okStreamSnaps = await runStream('swift-ai-sub-smoke-1', 'LIVE_STREAM_CHUNKS', {
        token: jwt,
      });
      expect(okStreamSnaps.length).toBe(4);
      expect(okStreamSnaps[3]?.done).toBe(true);

      // Prompt-blocked envelopes (unary + stream)
      const promptBlockedUnary = await sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'LIVE_PROMPT_BLOCKED_UNARY' }] }] },
        appCheck: { token: jwt },
      });
      expect(promptBlockedUnary.ok).toBe(true);
      if (promptBlockedUnary.ok) {
        const val = promptBlockedUnary.value as {
          promptFeedback?: { blockReason?: string; blockReasonMessage?: string };
        };
        expect(val.promptFeedback?.blockReason).toBe('PROHIBITED_CONTENT');
        expect(val.promptFeedback?.blockReasonMessage).toBe('Prompt violates safety policy.');
      }

      const promptBlockedStream = await runStream(
        'swift-ai-sub-prompt-blocked',
        'LIVE_PROMPT_BLOCKED_STREAM',
        { token: jwt },
      );
      const blockedChunk = promptBlockedStream[0]?.chunk as
        | { promptFeedback?: { blockReason?: string } }
        | undefined;
      expect(blockedChunk?.promptFeedback?.blockReason).toBe('SAFETY');

      // Empty candidates and empty-parts envelopes (unary + stream)
      const emptyCandUnary = await sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'LIVE_EMPTY_CANDIDATES_UNARY' }] }] },
        appCheck: { token: jwt },
      });
      expect(emptyCandUnary.ok).toBe(true);
      if (emptyCandUnary.ok) {
        const val = emptyCandUnary.value as { candidates?: unknown[] };
        expect(val.candidates).toEqual([]);
      }

      const emptyPartsUnary = await sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'LIVE_EMPTY_PARTS_UNARY' }] }] },
        appCheck: { token: jwt },
      });
      expect(emptyPartsUnary.ok).toBe(true);
      if (emptyPartsUnary.ok) {
        const val = emptyPartsUnary.value as {
          candidates?: Array<{ content?: { parts?: unknown[] } }>;
        };
        expect(val.candidates?.[0]?.content?.parts).toEqual([]);
      }

      const emptyStream = await runStream(
        'swift-ai-sub-empty-stream',
        'LIVE_EMPTY_CANDIDATES_STREAM',
        { token: jwt },
      );
      const emptyStreamChunk = emptyStream[0]?.chunk as { candidates?: unknown[] } | undefined;
      expect(emptyStreamChunk?.candidates).toBeUndefined();

      // Safety & recitation finish reasons + ErrorInfo wire envelopes (unary + stream)
      const safetyStream = await runStream(
        'swift-ai-sub-safety-block',
        'LIVE_STREAM_SAFETY_FILTER',
        { token: jwt },
      );
      const safetyChunk = safetyStream[0]?.chunk as
        | { candidates?: Array<{ finishReason?: string; finishMessage?: string }> }
        | undefined;
      expect(safetyChunk?.candidates?.[0]?.finishReason).toBe('SAFETY');
      expect(safetyChunk?.candidates?.[0]?.finishMessage).toBe('Stream candidate filtered');

      const errInfoUnary = await sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'LIVE_ERR_ERROR_INFO_UNARY' }] }] },
        appCheck: { token: jwt },
      });
      expect(errInfoUnary.ok).toBe(false);
      if (!errInfoUnary.ok) {
        expect(errInfoUnary.error.code).toBe('ai/INVALID_ARGUMENT');
        const env = errInfoUnary.error.aiEnvelope as RelayedAiEnvelope | undefined;
        expect(env?.error?.code).toBe(400);
        expect(env?.error?.details?.[0]?.reason).toBe('API_KEY_INVALID');
      }

      const errInfoStream = await runStream(
        'swift-ai-sub-err-info',
        'LIVE_ERR_ERROR_INFO_STREAM',
        { token: jwt },
      );
      const streamErr = errInfoStream[0]?.__error as RelayedStreamError | undefined;
      expect(streamErr?.code).toBe('ai/PERMISSION_DENIED');
      expect(streamErr?.aiEnvelope?.error?.code).toBe(403);
      expect(streamErr?.aiEnvelope?.error?.details?.[0]?.reason).toBe('SERVICE_DISABLED');

      // Held timeout stream cancels cleanly via worker-unsub
      const heldSubId = 'swift-ai-sub-timeout-hold';
      socket.send(
        JSON.stringify({
          type: 'worker-sub',
          subId: heldSubId,
          sub: {
            target: { service: 'ai', op: 'streamGenerateContent' },
            model: 'models/gemini-2.5-flash',
            request: { contents: [{ role: 'user', parts: [{ text: 'LIVE_TIMEOUT_HOLD_SMOKE' }] }] },
            appCheck: { token: jwt },
          },
        } as BridgeMessage),
      );
      await new Promise((resolveWait) => setTimeout(resolveWait, 30));
      socket.send(JSON.stringify({ type: 'worker-unsub', subId: heldSubId } satisfies BridgeMessage));
      await new Promise((resolveWait) => setTimeout(resolveWait, 30));
      expect(host.traffic.delayedTimeoutStreamSubIds.length).toBe(1);
      const relayedHeldSubId = host.traffic.delayedTimeoutStreamSubIds[0];
      if (relayedHeldSubId === undefined) {
        throw new Error('Expected delayed timeout stream subscription');
      }
      expect(host.traffic.unsubIds).toContain(relayedHeldSubId);
    } finally {
      socket.terminate();
      await host.close();
    }
  });

  test.skipIf(shouldSkipSwiftSubprocess)(
    'runs packages/swift-client PyricAITests over live WebSocket and verifies App Check JWTs and timeouts',
    async () => {
      if (detectedSwiftBinary === null) {
        throw new Error('PYRIC_REQUIRE_SWIFT_LIVE=1 requires a runnable swift test toolchain.');
      }
      const swiftScratchDir = join(SWIFT_CLIENT_DIR, SWIFT_LIVE_HOST_SCRATCH_SUBPATH);
      const baseEnv = collectProcessEnv();
      const buildRun = await buildSwiftLiveHostTests({
        swiftBinary: detectedSwiftBinary,
        repoRoot: REPO_ROOT,
        swiftPackageDir: SWIFT_CLIENT_DIR,
        swiftScratchDir,
        env: baseEnv,
      });
      const buildDetails = formatSubprocessFailure('build', buildRun.attempt, buildRun.result);
      expect(buildRun.result.timedOut, buildDetails).toBe(false);
      expect(buildRun.result.exitCode, buildDetails).toBe(0);

      const host = await startLiveSwiftAiBridgeHost();
      const unconfiguredHost = await startLiveSwiftAiBridgeHost({ includeDefaultScript: false });
      const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
      const adminApp = initializeApp(
        { sandbox: verifySandbox, projectId: PROJECT_ID },
        `ai-swift-live-${Date.now()}`,
      );

      try {
        const childEnv: Record<string, string> = {
          ...baseEnv,
          PYRIC_LIVE_AI_BRIDGE_URL: host.bridgeUrl,
          PYRIC_LIVE_AI_UNCONFIGURED_BRIDGE_URL: unconfiguredHost.bridgeUrl,
        };

        const testResult = await runManagedSubprocess({
          command: detectedSwiftBinary,
          args: [
            'test',
            '--skip-build',
            '--disable-xctest',
            '--disable-index-store',
            '-Xswiftc',
            '-gnone',
            '--no-parallel',
            '--package-path',
            SWIFT_CLIENT_DIR,
            '--scratch-path',
            swiftScratchDir,
            '--filter',
            'PyricAITests',
          ],
          cwd: REPO_ROOT,
          env: childEnv,
          timeoutMs: SWIFT_TEST_TIMEOUT_MS,
        });
        const combined = `${testResult.stdout}\n${testResult.stderr}`;
        const testDetails = formatSubprocessFailure('test', 1, testResult);
        expect(testResult.timedOut, testDetails).toBe(false);
        expect(testResult.exitCode, testDetails).toBe(0);
        expect(combined, testDetails).not.toContain('with 0 tests');

        expect(host.traffic.unaryModels).toContain('models/gemini-2.5-flash');
        expect(host.traffic.unaryModels).toContain('publishers/google/models/gemini-2.5-flash');
        expect(host.traffic.unaryModels).toContain('publishers/google/models/gemini-2.5-pro');
        expect(host.traffic.unaryModels).toContain('publishers/google/models/gemini-2.5-flash-lite');
        expect(host.traffic.unaryModels).toContain('publishers/custom/models/custom-gemini');
        expect(host.traffic.streamModels).toContain('models/gemini-2.5-flash');
        expect(host.traffic.streamModels).toContain('publishers/google/models/gemini-2.5-pro');

        for (const model of [...host.traffic.unaryModels, ...host.traffic.streamModels]) {
          expect(model.startsWith('models/models/')).toBe(false);
          expect(model.startsWith('publishers/google/publishers/')).toBe(false);
        }

        // All three PyricAIEngineConfig variants observed on both unary and streaming wire frames
        const unaryEngineKinds = host.traffic.unaryEngines.map((e) => e.kind);
        const streamEngineKinds = host.traffic.streamEngines.map((e) => e.kind);
        expect(unaryEngineKinds).toContain('scripted');
        expect(unaryEngineKinds).toContain('openai');
        expect(unaryEngineKinds).toContain('gemini');
        expect(streamEngineKinds).toContain('scripted');
        expect(streamEngineKinds).toContain('openai');
        expect(streamEngineKinds).toContain('gemini');

        const observedOpenAi = host.traffic.unaryEngines.find((e) => e.kind === 'openai');
        expect(observedOpenAi?.baseUrl).toBe('http://127.0.0.1:11434/v1');
        expect(observedOpenAi?.model).toBe('local-default');
        expect(observedOpenAi?.modelMap).toEqual({ 'gemini-2.5-flash': 'local-flash' });

        const observedGemini = host.traffic.unaryEngines.find((e) => e.kind === 'gemini');
        expect(observedGemini?.baseUrl).toBe('http://127.0.0.1:19998');
        expect(observedGemini?.apiKey).toBe('swift-live-gemini-key');

        // Built-in tools, RetrievalConfig, ImageConfig, Schema DSL, and FunctionCallingConfig observed on real Swift wire frames
        const builtInToolsUnary = host.traffic.unaryRequests.find((req) => {
          const tools = req.tools as Array<Record<string, unknown>> | undefined;
          return Array.isArray(tools) && tools.some((t) => 'googleSearch' in t && t.googleSearch !== undefined);
        });
        expect(builtInToolsUnary).toBeDefined();
        const builtInToolsList = builtInToolsUnary?.tools as Array<Record<string, unknown>> | undefined;
        expect(builtInToolsList?.some((t) => 'codeExecution' in t)).toBe(true);
        const observedToolCfg = builtInToolsUnary?.toolConfig as
          | { retrievalConfig?: { latLng?: { latitude?: number; longitude?: number }; languageCode?: string } }
          | undefined;
        expect(observedToolCfg?.retrievalConfig?.latLng).toEqual({
          latitude: 35.6762,
          longitude: 139.6503,
        });
        expect(observedToolCfg?.retrievalConfig?.languageCode).toBe('en-US');
        const observedGenCfg = builtInToolsUnary?.generationConfig as
          | { imageConfig?: { aspectRatio?: string; imageSize?: string } }
          | undefined;
        expect(observedGenCfg?.imageConfig).toEqual({ aspectRatio: '16:9', imageSize: '1K' });

        const builtInToolsStream = host.traffic.streamRequests.find((req) => {
          const tools = req.tools as Array<Record<string, unknown>> | undefined;
          return Array.isArray(tools) && tools.some((t) => 'googleSearch' in t) && tools.some((t) => 'codeExecution' in t);
        });
        expect(builtInToolsStream).toBeDefined();

        const fullSchemaReq = host.traffic.unaryRequests.find((req) => {
          const gen = req.generationConfig as
            | { responseMimeType?: string; responseSchema?: { propertyOrdering?: string[] } }
            | undefined;
          return gen?.responseMimeType === 'application/json' && Array.isArray(gen.responseSchema?.propertyOrdering);
        });
        expect(fullSchemaReq).toBeDefined();

        const forcedAnyReq = host.traffic.unaryRequests.find((req) => {
          const fnCfg = (req.toolConfig as { functionCallingConfig?: { mode?: string; allowedFunctionNames?: string[] } } | undefined)
            ?.functionCallingConfig;
          return fnCfg?.mode === 'ANY' && fnCfg.allowedFunctionNames?.includes('lookupItem') === true;
        });
        expect(forcedAnyReq).toBeDefined();
        const noneModeReq = host.traffic.unaryRequests.find((req) => {
          const fnCfg = (req.toolConfig as { functionCallingConfig?: { mode?: string } } | undefined)
            ?.functionCallingConfig;
          return fnCfg?.mode === 'NONE';
        });
        expect(noneModeReq).toBeDefined();
        const hasFnResponseWithId = host.traffic.unaryRequests.some((req) => {
          const contents = req.contents as Array<{ parts?: Array<{ functionResponse?: { id?: string } }> }> | undefined;
          return Array.isArray(contents) && contents.some((turn) =>
            Array.isArray(turn.parts) && turn.parts.some((p) => p.functionResponse?.id === 'call-item-1'),
          );
        });
        expect(hasFnResponseWithId).toBe(true);

        // Unconfigured host initialized its AiBroker from Swift's PyricAIEngineConfig.scripted frame
        expect(unconfiguredHost.traffic.unaryEngines.some((e) => e.kind === 'scripted')).toBe(true);
        expect(unconfiguredHost.traffic.unaryModels).toContain('publishers/google/models/gemini-2.5-flash');

        // Live WebSocket sessions disconnected cleanly on disconnect() and FirebaseAI.reset()
        expect(host.traffic.disconnectedClientSessionIds.length).toBeGreaterThanOrEqual(4);
        expect(host.traffic.closedWebSocketCount).toBeGreaterThanOrEqual(4);

        // Timeout enforcement observed on host for unary generateContent, countTokens, and streaming unsub
        expect(host.traffic.delayedTimeoutOpCount).toBe(2);
        expect(host.traffic.delayedTimeoutStreamSubIds.length).toBe(1);
        const timedOutSubId = host.traffic.delayedTimeoutStreamSubIds[0];
        if (timedOutSubId === undefined) {
          throw new Error('Expected delayed timeout stream subscription from PyricAILiveHostErrorsAndTimeoutsTests');
        }
        expect(host.traffic.unsubIds).toContain(timedOutSubId);

        // Both unauthenticated (null) and forged App Check claims reached the live host on unary & stream
        expect(host.traffic.unaryAppCheckClaims).toContain(null);
        expect(host.traffic.streamAppCheckClaims).toContain(null);
        expect(host.traffic.unaryAppCheckClaims).toContain(FORGED_APP_CHECK_TOKEN);
        expect(host.traffic.streamAppCheckClaims).toContain(FORGED_APP_CHECK_TOKEN);

        const validClaims = [
          ...host.traffic.unaryAppCheckClaims,
          ...host.traffic.streamAppCheckClaims,
        ].filter(
          (tok): tok is string => typeof tok === 'string' && tok !== FORGED_APP_CHECK_TOKEN,
        );
        expect(validClaims.length).toBeGreaterThanOrEqual(16);

        const adminAppCheck = getAppCheck(adminApp);
        expect(host.traffic.mintedStandardTokens.length).toBeGreaterThanOrEqual(1);
        expect(host.traffic.mintedLimitedUseTokens.length).toBeGreaterThanOrEqual(4);
        const distinctLimited = new Set(host.traffic.mintedLimitedUseTokens);
        expect(distinctLimited.size).toBe(host.traffic.mintedLimitedUseTokens.length);

        for (const jwt of validClaims) {
          const verified = await adminAppCheck.verifyToken(jwt);
          expect(verified.appId).toBe(IOS_APP_ID);
          expect(verified.token.aud).toContain(`projects/${PROJECT_ID}`);
        }

        const firstLimited = host.traffic.mintedLimitedUseTokens[0];
        const lastLimited =
          host.traffic.mintedLimitedUseTokens[host.traffic.mintedLimitedUseTokens.length - 1];
        if (firstLimited === undefined || lastLimited === undefined) {
          throw new Error('Expected minted limited-use tokens from Swift live-host tests');
        }
        const consumeFirst = await adminAppCheck.verifyToken(firstLimited, { consume: true });
        expect(consumeFirst.alreadyConsumed).toBe(false);
        const replayFirst = await adminAppCheck.verifyToken(firstLimited, { consume: true });
        expect(replayFirst.alreadyConsumed).toBe(true);

        const consumeLast = await adminAppCheck.verifyToken(lastLimited, { consume: true });
        expect(consumeLast.alreadyConsumed).toBe(false);
        const replayLast = await adminAppCheck.verifyToken(lastLimited, { consume: true });
        expect(replayLast.alreadyConsumed).toBe(true);
      } finally {
        await deleteApp(adminApp);
        verifySandbox.dispose();
        await unconfiguredHost.close();
        await host.close();
      }
    },
    SWIFT_LIVE_HOST_TEST_TIMEOUT_MS,
  );
});
