import { describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { getClock, initializeSandbox } from 'pyric/sandbox';
import { deleteApp, initializeApp } from 'pyric-admin/app';
import { getAppCheck } from 'pyric-admin/app-check';
import type { BridgeMessage, WorkerResFrame } from '../../src/bridge/protocol.js';
import {
  buildFlutterChildEnv,
  detectFlutterBinary,
  PROJECT_ID,
  runFlutterLiveTest,
} from './native-flutter-appcheck-live-host-fixture.js';
import {
  startTokenLifecycleLiveHost,
  type LifecycleMintRequest,
} from './native-flutter-appcheck-token-lifecycle-fixture.js';

const requireFlutterLive = process.env.PYRIC_REQUIRE_FLUTTER_LIVE === '1';
const isGenericCiShard = process.env.CI === 'true' && !requireFlutterLive;
const detectedFlutter = detectFlutterBinary();
const shouldSkipFlutterSubprocess =
  !requireFlutterLive && (isGenericCiShard || detectedFlutter === null);

const APP_LIFECYCLE = '1:424242424242:android:lifecycle';
const APP_PRECONNECT = '1:424242424242:android:preconnect';
const APP_COALESCE_PRIMARY = '1:424242424242:android:coalesceprimary';
const APP_COALESCE_SECONDARY = '1:424242424242:ios:coalescesecondary';
const APP_FAIL_RECOVER = '1:424242424242:android:failrecover';
const APP_FORCE_JOIN = '1:424242424242:android:forcejoin';
const APP_OUT_OF_ORDER = '1:424242424242:android:outoforder';
const APP_OVERLAP_FAIL = '1:424242424242:android:overlapfail';
const APP_HOST_CLOCK = '1:424242424242:android:hostclock';

const STANDARD_TTL_SECONDS = 3600;
const LIMITED_TTL_SECONDS = 300;
const REFRESH_BUFFER_MS = 5 * 60 * 1000;

function ttlOf(verified: { token: { exp?: unknown; iat?: unknown } }): number {
  const exp = verified.token.exp;
  const iat = verified.token.iat;
  if (typeof exp !== 'number' || typeof iat !== 'number') {
    throw new Error('Expected numeric exp and iat on verified App Check token');
  }
  return exp - iat;
}

function decodeJwtIatMillis(jwt: string): number {
  const segment = jwt.split('.')[1] ?? '';
  const payload = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as {
    iat?: unknown;
  };
  if (typeof payload.iat !== 'number') {
    throw new Error('Expected numeric iat in JWT payload');
  }
  return payload.iat * 1000;
}

function standardFlagsFor(requests: LifecycleMintRequest[], appId: string): Array<boolean | undefined> {
  return requests
    .filter((req) => req.method === 'appCheck.getToken' && req.appId === appId)
    .map((req) => req.forceRefresh);
}

function limitedCountFor(requests: LifecycleMintRequest[], appId: string): number {
  return requests.filter(
    (req) => req.method === 'appCheck.getLimitedUseToken' && req.appId === appId,
  ).length;
}

describe('native Flutter App Check token-lifecycle live-host conformance', () => {
  test('enforces the 5-minute expiry buffer, forceRefresh cache update, and limited-use isolation on HostedRuntime', async () => {
    const host = await startTokenLifecycleLiveHost();
    const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
    const adminApp = initializeApp(
      { sandbox: verifySandbox, projectId: PROJECT_ID },
      `flutter-appcheck-lifecycle-smoke-${Date.now()}`,
    );
    const socket = new WebSocket(host.bridgeUrl);
    const baseMs = Date.UTC(2026, 11, 14, 12, 0, 0);
    const appId = '1:424242424242:android:hostbuffersmoke';

    try {
      const adminAppCheck = getAppCheck(adminApp);
      const replies = new Map<string, (frame: WorkerResFrame) => void>();
      socket.on('message', (raw) => {
        const frame = JSON.parse(String(raw)) as BridgeMessage;
        if (frame.type === 'worker-res') {
          const handler = replies.get(frame.id);
          if (handler !== undefined) {
            replies.delete(frame.id);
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
          clientSessionId: 'flutter-appcheck-lifecycle-smoke',
          clientInfo: { platform: 'flutter' },
        } satisfies BridgeMessage),
      );
      await ackPromise;

      let seq = 0;
      const sendOp = (op: Record<string, unknown>): Promise<WorkerResFrame> => {
        seq += 1;
        const id = `fl-lc-${seq}`;
        return new Promise<WorkerResFrame>((resolveReply) => {
          replies.set(id, resolveReply);
          socket.send(JSON.stringify({ type: 'worker-op', id, op } as BridgeMessage));
        });
      };

      const setRes = await host.runClockMethod('sandbox.setClock', {
        isoTime: new Date(baseMs).toISOString(),
      });
      expect(setRes.ok, setRes.summary).toBe(true);

      const firstRes = await sendOp({
        method: 'appCheck.getToken',
        appId,
        projectId: PROJECT_ID,
        provider: 'play-integrity',
        forceRefresh: false,
      });
      expect(firstRes.ok).toBe(true);
      const first = firstRes.value as { token: string; expireTimeMillis: number };
      expect(first.expireTimeMillis).toBe(baseMs + STANDARD_TTL_SECONDS * 1000);

      // 1 ms outside the 5-minute expiry buffer still hits the port cache.
      const justBeforeBufferMs = STANDARD_TTL_SECONDS * 1000 - REFRESH_BUFFER_MS - 1;
      const advFresh = await host.runClockMethod('sandbox.advanceClock', {
        ms: justBeforeBufferMs,
      });
      expect(advFresh.ok, advFresh.summary).toBe(true);

      const cachedRes = await sendOp({
        method: 'appCheck.getToken',
        appId,
        projectId: PROJECT_ID,
        provider: 'play-integrity',
        forceRefresh: false,
      });
      expect(cachedRes.ok).toBe(true);
      expect((cachedRes.value as { token: string }).token).toBe(first.token);

      // Exactly at the 5-minute expiry buffer boundary, forceRefresh: false mints a fresh 1-hour JWT.
      const advBoundary = await host.runClockMethod('sandbox.advanceClock', { ms: 1 });
      expect(advBoundary.ok, advBoundary.summary).toBe(true);

      const bufferedRes = await sendOp({
        method: 'appCheck.getToken',
        appId,
        projectId: PROJECT_ID,
        provider: 'play-integrity',
        forceRefresh: false,
      });
      expect(bufferedRes.ok).toBe(true);
      const buffered = bufferedRes.value as { token: string; expireTimeMillis: number };
      const boundaryMs = baseMs + STANDARD_TTL_SECONDS * 1000 - REFRESH_BUFFER_MS;
      expect(buffered.token).not.toBe(first.token);
      expect(buffered.expireTimeMillis).toBe(boundaryMs + STANDARD_TTL_SECONDS * 1000);

      // At the first token's expiry, the first token is rejected and the buffered refresh remains valid.
      getClock(verifySandbox).set(baseMs + STANDARD_TTL_SECONDS * 1000);
      await expect(adminAppCheck.verifyToken(first.token)).rejects.toMatchObject({
        code: 'app-check/app-check-token-expired',
      });
      const verifiedBuffered = await adminAppCheck.verifyToken(buffered.token);
      expect(verifiedBuffered.appId).toBe(appId);
      expect(ttlOf(verifiedBuffered)).toBe(STANDARD_TTL_SECONDS);

      // forceRefresh: true replaces the port-cached standard token while still fresh.
      const forcedRes = await sendOp({
        method: 'appCheck.getToken',
        appId,
        projectId: PROJECT_ID,
        provider: 'play-integrity',
        forceRefresh: true,
      });
      expect(forcedRes.ok).toBe(true);
      const forced = forcedRes.value as { token: string; expireTimeMillis: number };
      expect(forced.token).not.toBe(buffered.token);

      // Limited-use tokens are distinct, 5-minute, single-use, and leave the port-cached standard token intact.
      const lim1Res = await sendOp({
        method: 'appCheck.getLimitedUseToken',
        appId,
        projectId: PROJECT_ID,
        provider: 'play-integrity',
      });
      const lim2Res = await sendOp({
        method: 'appCheck.getLimitedUseToken',
        appId,
        projectId: PROJECT_ID,
        provider: 'play-integrity',
      });
      expect(lim1Res.ok).toBe(true);
      expect(lim2Res.ok).toBe(true);
      const lim1 = (lim1Res.value as { token: string }).token;
      const lim2 = (lim2Res.value as { token: string }).token;
      expect(lim1).not.toBe(lim2);
      expect(lim1).not.toBe(forced.token);

      getClock(verifySandbox).set(boundaryMs);
      const vLim1 = await adminAppCheck.verifyToken(lim1, { consume: true });
      const vLim1Replay = await adminAppCheck.verifyToken(lim1, { consume: true });
      const vLim2 = await adminAppCheck.verifyToken(lim2, { consume: true });
      expect(vLim1.alreadyConsumed).toBe(false);
      expect(vLim1Replay.alreadyConsumed).toBe(true);
      expect(vLim2.alreadyConsumed).toBe(false);
      expect(vLim1.token.jti).not.toBe(vLim2.token.jti);
      expect(ttlOf(vLim1)).toBe(LIMITED_TTL_SECONDS);
      expect(ttlOf(vLim2)).toBe(LIMITED_TTL_SECONDS);

      const afterLimitedRes = await sendOp({
        method: 'appCheck.getToken',
        appId,
        projectId: PROJECT_ID,
        provider: 'play-integrity',
        forceRefresh: false,
      });
      expect(afterLimitedRes.ok).toBe(true);
      expect((afterLimitedRes.value as { token: string }).token).toBe(forced.token);
    } finally {
      socket.terminate();
      await deleteApp(adminApp);
      verifySandbox.dispose();
      await host.close();
    }
  });

  test.skipIf(shouldSkipFlutterSubprocess)(
    'runs app_check_token_lifecycle_live_host_test.dart and verifies exact wire coalescing and every RS256 JWT via pyric-admin',
    async () => {
      if (detectedFlutter === null) {
        throw new Error('PYRIC_REQUIRE_FLUTTER_LIVE=1 is set, but `flutter` was not found.');
      }
      const host = await startTokenLifecycleLiveHost();
      const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
      const adminApp = initializeApp(
        { sandbox: verifySandbox, projectId: PROJECT_ID },
        `flutter-appcheck-lifecycle-live-${Date.now()}`,
      );

      try {
        const childEnv = buildFlutterChildEnv(host.bridgeUrl);
        childEnv.PYRIC_LIVE_APPCHECK_LIFECYCLE = '1';
        const result = await runFlutterLiveTest(
          detectedFlutter,
          childEnv,
          'test/live_host/app_check_token_lifecycle_live_host_test.dart',
        );
        expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);

        const reqs = host.traffic.mintRequests;
        expect(standardFlagsFor(reqs, APP_LIFECYCLE)).toEqual([false, true, true, true]);
        expect(limitedCountFor(reqs, APP_LIFECYCLE)).toBe(4);

        expect(standardFlagsFor(reqs, APP_PRECONNECT)).toEqual([false]);
        expect(standardFlagsFor(reqs, APP_COALESCE_PRIMARY)).toEqual([false]);
        expect(limitedCountFor(reqs, APP_COALESCE_PRIMARY)).toBe(2);
        expect(standardFlagsFor(reqs, APP_COALESCE_SECONDARY)).toEqual([false]);
        expect(limitedCountFor(reqs, APP_COALESCE_SECONDARY)).toBe(0);

        expect(standardFlagsFor(reqs, APP_FAIL_RECOVER)).toEqual([false, false]);
        expect(standardFlagsFor(reqs, APP_FORCE_JOIN)).toEqual([true]);
        expect(standardFlagsFor(reqs, APP_OUT_OF_ORDER)).toEqual([false, true, true]);
        expect(standardFlagsFor(reqs, APP_OVERLAP_FAIL)).toEqual([true, true]);
        expect(limitedCountFor(reqs, APP_OVERLAP_FAIL)).toBe(1);

        expect(standardFlagsFor(reqs, APP_HOST_CLOCK)).toEqual([false, false, false]);

        const allStandardReqs = reqs.filter((req) => req.method === 'appCheck.getToken');
        const allLimitedReqs = reqs.filter((req) => req.method === 'appCheck.getLimitedUseToken');
        expect(allStandardReqs.length).toBe(18);
        expect(allLimitedReqs.length).toBe(7);
        expect(allLimitedReqs.every((req) => !req.hasForceRefreshKey)).toBe(true);
        expect(reqs.every((req) => !req.hasSecretField)).toBe(true);
        expect(reqs.every((req) => req.projectId === PROJECT_ID)).toBe(true);

        expect(host.traffic.injectedFailures).toEqual([
          { method: 'appCheck.getToken', appId: APP_FAIL_RECOVER, code: 'appCheck/throttled' },
          { method: 'appCheck.getToken', appId: APP_OVERLAP_FAIL, code: 'appCheck/throttled' },
          { method: 'appCheck.getLimitedUseToken', appId: APP_OVERLAP_FAIL, code: 'appCheck/throttled' },
        ]);

        // 18 standard requests minus 2 injected failures = 16 replies (15 distinct JWTs + 1 host-cache hit).
        expect(host.traffic.standardReplies.length).toBe(16);
        const hostClockTokens = host.traffic.standardReplies
          .filter((reply) => reply.appId === APP_HOST_CLOCK)
          .map((reply) => reply.token);
        expect(hostClockTokens.length).toBe(3);
        expect(hostClockTokens[0]).toBe(hostClockTokens[1]);
        expect(hostClockTokens[2]).not.toBe(hostClockTokens[0]);

        const uniqueStandard = new Set(host.traffic.standardReplies.map((reply) => reply.token));
        expect(uniqueStandard.size).toBe(15);

        const adminAppCheck = getAppCheck(adminApp);
        const verifyClock = getClock(verifySandbox);
        for (const reply of host.traffic.standardReplies) {
          verifyClock.set(decodeJwtIatMillis(reply.token));
          const verified = await adminAppCheck.verifyToken(reply.token);
          expect(reply.appId).toBeDefined();
          expect(verified.appId).toBe(reply.appId ?? '');
          expect(verified.token.aud).toContain(`projects/${PROJECT_ID}`);
          expect(verified.token.aud).toContain('projects/424242424242');
          expect(verified.token.iss).toBe('https://firebaseappcheck.googleapis.com/424242424242');
          expect(ttlOf(verified)).toBe(STANDARD_TTL_SECONDS);
          expect(reply.expireTimeMillis).toBe((verified.token.exp as number) * 1000);
        }

        // 7 limited-use requests minus 1 injected failure = 6 distinct single-use JWTs.
        expect(host.traffic.limitedReplies.length).toBe(6);
        const limitedJtis = new Set<string>();
        for (const reply of host.traffic.limitedReplies) {
          expect(uniqueStandard.has(reply.token)).toBe(false);
          verifyClock.set(decodeJwtIatMillis(reply.token));
          const firstConsume = await adminAppCheck.verifyToken(reply.token, { consume: true });
          expect(reply.appId).toBeDefined();
          expect(firstConsume.appId).toBe(reply.appId ?? '');
          expect(firstConsume.alreadyConsumed).toBe(false);
          expect(firstConsume.token.aud).toContain(`projects/${PROJECT_ID}`);
          expect(ttlOf(firstConsume)).toBe(LIMITED_TTL_SECONDS);
          expect(typeof firstConsume.token.jti).toBe('string');
          expect((firstConsume.token.jti as string).length).toBeGreaterThan(0);
          limitedJtis.add(firstConsume.token.jti as string);

          const replay = await adminAppCheck.verifyToken(reply.token, { consume: true });
          expect(replay.alreadyConsumed).toBe(true);
        }
        expect(limitedJtis.size).toBe(6);

        expect(host.traffic.openedSockets).toBe(4);
        expect(host.traffic.closedSockets).toBe(4);
      } finally {
        await deleteApp(adminApp);
        verifySandbox.dispose();
        await host.close();
      }
    },
    180_000,
  );
});
