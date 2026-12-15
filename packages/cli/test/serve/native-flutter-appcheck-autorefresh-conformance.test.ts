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

const APP_WALL_CLOCK = '1:424242424242:android:arwallclock';
const APP_STREAM_PRIMARY = '1:424242424242:android:arstreamp';
const APP_STREAM_SECONDARY = '1:424242424242:ios:arstreams';
const APP_TOGGLE_A = '1:424242424242:android:artogglea';
const APP_TOGGLE_B = '1:424242424242:ios:artoggleb';
const APP_TOGGLE_C = '1:424242424242:android:artogglec';
const APP_CHAIN = '1:424242424242:android:archain';
const APP_REPLACE = '1:424242424242:android:arreplace';
const APP_INVALIDATE = '1:424242424242:android:arinvalidate';
const APP_RETRY = '1:424242424242:android:arretry';
const APP_SKIP_RETRY = '1:424242424242:android:arskipretry';
const APP_FAR_FUTURE = '1:424242424242:android:arfarfuture';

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

function standardFlagsFor(
  requests: LifecycleMintRequest[],
  appId: string,
): Array<boolean | undefined> {
  return requests
    .filter((req) => req.method === 'appCheck.getToken' && req.appId === appId)
    .map((req) => req.forceRefresh);
}

function limitedCountFor(requests: LifecycleMintRequest[], appId: string): number {
  return requests.filter(
    (req) => req.method === 'appCheck.getLimitedUseToken' && req.appId === appId,
  ).length;
}

describe('native Flutter App Check token streams and auto-refresh live-host conformance', () => {
  test('mints distinct forced renewals before the 5-minute buffer and admits the renewed JWT after the initial token expires', async () => {
    const host = await startTokenLifecycleLiveHost();
    const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
    const adminApp = initializeApp(
      { sandbox: verifySandbox, projectId: PROJECT_ID },
      `flutter-appcheck-autorefresh-smoke-${Date.now()}`,
    );
    const socket = new WebSocket(host.bridgeUrl);
    const baseMs = Date.UTC(2026, 11, 14, 12, 0, 0);
    const appId = '1:424242424242:android:arsmoke';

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
          clientSessionId: 'flutter-appcheck-autorefresh-smoke',
          clientInfo: { platform: 'flutter' },
        } satisfies BridgeMessage),
      );
      await ackPromise;

      let seq = 0;
      const sendOp = (op: Record<string, unknown>): Promise<WorkerResFrame> => {
        seq += 1;
        const id = `fl-ar-${seq}`;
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
      const firstExpMs = baseMs + STANDARD_TTL_SECONDS * 1000;
      expect(first.expireTimeMillis).toBe(firstExpMs);

      // Even 1 ms before the host's 5-minute buffer, proactive forceRefresh: true bypasses the port cache.
      const advRes = await host.runClockMethod('sandbox.advanceClock', {
        ms: STANDARD_TTL_SECONDS * 1000 - REFRESH_BUFFER_MS - 1,
      });
      expect(advRes.ok, advRes.summary).toBe(true);

      const cachedRes = await sendOp({
        method: 'appCheck.getToken',
        appId,
        projectId: PROJECT_ID,
        provider: 'play-integrity',
        forceRefresh: false,
      });
      expect(cachedRes.ok).toBe(true);
      expect((cachedRes.value as { token: string }).token).toBe(first.token);

      const renewedRes = await sendOp({
        method: 'appCheck.getToken',
        appId,
        projectId: PROJECT_ID,
        provider: 'play-integrity',
        forceRefresh: true,
      });
      const sameSecondRes = await sendOp({
        method: 'appCheck.getToken',
        appId,
        projectId: PROJECT_ID,
        provider: 'play-integrity',
        forceRefresh: true,
      });
      expect(renewedRes.ok).toBe(true);
      expect(sameSecondRes.ok).toBe(true);
      const renewed = renewedRes.value as { token: string; expireTimeMillis: number };
      const sameSecond = sameSecondRes.value as { token: string; expireTimeMillis: number };
      expect(new Set([first.token, renewed.token, sameSecond.token]).size).toBe(3);

      const afterRenewRes = await sendOp({
        method: 'appCheck.getToken',
        appId,
        projectId: PROJECT_ID,
        provider: 'play-integrity',
        forceRefresh: false,
      });
      expect(afterRenewRes.ok).toBe(true);
      expect((afterRenewRes.value as { token: string }).token).toBe(sameSecond.token);

      // Once the initial token expires, both pyric-admin and the AI gate reject it and accept the renewal.
      const atExpiry = await host.runClockMethod('sandbox.setClock', {
        isoTime: new Date(firstExpMs).toISOString(),
      });
      expect(atExpiry.ok, atExpiry.summary).toBe(true);
      getClock(verifySandbox).set(firstExpMs);

      await expect(adminAppCheck.verifyToken(first.token)).rejects.toMatchObject({
        code: 'app-check/app-check-token-expired',
      });
      const verifiedRenewed = await adminAppCheck.verifyToken(sameSecond.token);
      expect(verifiedRenewed.appId).toBe(appId);
      expect(ttlOf(verifiedRenewed)).toBe(STANDARD_TTL_SECONDS);

      const aiExpired = await sendOp({
        method: 'ai.generateContent',
        model: 'gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'expired-token' }] }] },
        appCheckToken: first.token,
      });
      expect(aiExpired.ok).toBe(false);
      expect(aiExpired.error?.code).toBe('ai/UNAUTHENTICATED');

      const aiRenewed = await sendOp({
        method: 'ai.generateContent',
        model: 'gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'renewed-token' }] }] },
        appCheckToken: sameSecond.token,
      });
      expect(aiRenewed.ok).toBe(true);
    } finally {
      socket.terminate();
      await deleteApp(adminApp);
      verifySandbox.dispose();
      await host.close();
    }
  });

  test.skipIf(shouldSkipFlutterSubprocess)(
    'runs app_check_streams_and_autorefresh_live_host_test.dart and verifies renewal timing, wire counts, and every RS256 JWT',
    async () => {
      if (detectedFlutter === null) {
        throw new Error('PYRIC_REQUIRE_FLUTTER_LIVE=1 is set, but `flutter` was not found.');
      }
      const host = await startTokenLifecycleLiveHost();
      const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
      const adminApp = initializeApp(
        { sandbox: verifySandbox, projectId: PROJECT_ID },
        `flutter-appcheck-autorefresh-live-${Date.now()}`,
      );

      try {
        const childEnv = buildFlutterChildEnv(host.bridgeUrl);
        childEnv.PYRIC_LIVE_APPCHECK_LIFECYCLE = '1';
        const result = await runFlutterLiveTest(
          detectedFlutter,
          childEnv,
          'test/live_host/app_check_streams_and_autorefresh_live_host_test.dart',
        );
        expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);

        const reqs = host.traffic.mintRequests;
        expect(standardFlagsFor(reqs, APP_WALL_CLOCK)).toEqual([false, true]);
        expect(standardFlagsFor(reqs, APP_STREAM_PRIMARY)).toEqual([false, true, true, true, true]);
        expect(limitedCountFor(reqs, APP_STREAM_PRIMARY)).toBe(2);
        expect(standardFlagsFor(reqs, APP_STREAM_SECONDARY)).toEqual([false]);
        expect(standardFlagsFor(reqs, APP_TOGGLE_A)).toEqual([false, true, true]);
        expect(standardFlagsFor(reqs, APP_TOGGLE_B)).toEqual([false, true]);
        expect(standardFlagsFor(reqs, APP_TOGGLE_C)).toEqual([false]);
        expect(standardFlagsFor(reqs, APP_CHAIN)).toEqual([false, true, true]);
        expect(standardFlagsFor(reqs, APP_REPLACE)).toEqual([false, true]);
        expect(standardFlagsFor(reqs, APP_INVALIDATE)).toEqual([false, true]);
        expect(standardFlagsFor(reqs, APP_RETRY)).toEqual([false, true, true]);
        expect(standardFlagsFor(reqs, APP_SKIP_RETRY)).toEqual([false, true, true]);
        expect(standardFlagsFor(reqs, APP_FAR_FUTURE)).toEqual([false]);

        const allStandard = reqs.filter((req) => req.method === 'appCheck.getToken');
        const allLimited = reqs.filter((req) => req.method === 'appCheck.getLimitedUseToken');
        expect(allStandard.length).toBe(28);
        expect(allLimited.length).toBe(2);
        expect(allLimited.every((req) => !req.hasForceRefreshKey)).toBe(true);
        expect(reqs.every((req) => !req.hasSecretField)).toBe(true);
        expect(reqs.every((req) => req.projectId === PROJECT_ID)).toBe(true);

        expect(host.traffic.injectedFailures).toEqual([
          { method: 'appCheck.getToken', appId: APP_RETRY, code: 'appCheck/throttled' },
          { method: 'appCheck.getToken', appId: APP_SKIP_RETRY, code: 'appCheck/throttled' },
        ]);
        expect(host.traffic.replayedReplies.length).toBe(1);
        expect(host.traffic.replayedReplies[0]?.appId).toBe(APP_STREAM_PRIMARY);

        // Verify real wall-clock proactive refresh arrived at or after exp1 - 5m and fed opWithAppCheck.
        const wallReqs = allStandard.filter((req) => req.appId === APP_WALL_CLOCK);
        const wallReplies = host.traffic.standardReplies.filter(
          (reply) => reply.appId === APP_WALL_CLOCK,
        );
        expect(wallReqs.length).toBe(2);
        expect(wallReplies.length).toBe(2);
        const wallFirst = wallReplies[0];
        const wallSecond = wallReplies[1];
        const wallRenewReq = wallReqs[1];
        if (wallFirst === undefined || wallSecond === undefined || wallRenewReq === undefined) {
          throw new Error('Missing wall-clock proactive refresh records');
        }
        expect(wallRenewReq.receivedAtMs).toBeGreaterThanOrEqual(
          wallFirst.expireTimeMillis - REFRESH_BUFFER_MS - 20,
        );
        expect(host.traffic.attachedTokens).toEqual([
          { method: 'ai.generateContent', appCheckToken: wallSecond.token },
        ]);

        // 28 standard requests - 2 injected failures - 1 replay = 25 distinct real RS256 JWTs.
        expect(host.traffic.standardReplies.length).toBe(25);
        const uniqueStandard = new Set(host.traffic.standardReplies.map((reply) => reply.token));
        expect(uniqueStandard.size).toBe(25);

        const adminAppCheck = getAppCheck(adminApp);
        const verifyClock = getClock(verifySandbox);
        for (const reply of host.traffic.standardReplies) {
          verifyClock.set(decodeJwtIatMillis(reply.token));
          const verified = await adminAppCheck.verifyToken(reply.token);
          expect(verified.appId).toBe(reply.appId ?? '');
          expect(verified.token.aud).toContain(`projects/${PROJECT_ID}`);
          expect(verified.token.aud).toContain('projects/424242424242');
          expect(verified.token.iss).toBe('https://firebaseappcheck.googleapis.com/424242424242');
          expect(ttlOf(verified)).toBe(STANDARD_TTL_SECONDS);
          expect(reply.expireTimeMillis).toBe((verified.token.exp as number) * 1000);
        }

        // At wallFirst's expiry, wallFirst is expired while the auto-refreshed wallSecond remains valid.
        verifyClock.set(wallFirst.expireTimeMillis);
        await expect(adminAppCheck.verifyToken(wallFirst.token)).rejects.toMatchObject({
          code: 'app-check/app-check-token-expired',
        });
        expect((await adminAppCheck.verifyToken(wallSecond.token)).appId).toBe(APP_WALL_CLOCK);

        expect(host.traffic.limitedReplies.length).toBe(2);
        for (const reply of host.traffic.limitedReplies) {
          expect(uniqueStandard.has(reply.token)).toBe(false);
          verifyClock.set(decodeJwtIatMillis(reply.token));
          const firstConsume = await adminAppCheck.verifyToken(reply.token, { consume: true });
          expect(firstConsume.appId).toBe(APP_STREAM_PRIMARY);
          expect(firstConsume.alreadyConsumed).toBe(false);
          expect(ttlOf(firstConsume)).toBe(LIMITED_TTL_SECONDS);
          const replay = await adminAppCheck.verifyToken(reply.token, { consume: true });
          expect(replay.alreadyConsumed).toBe(true);
        }

        // 1 (wall-clock root) + 1 (streams) + 1 (toggles) + 1 (shared test 4) + 2 (invalidate emulator swaps).
        expect(host.traffic.openedSockets).toBe(6);
        expect(host.traffic.closedSockets).toBe(6);
      } finally {
        await deleteApp(adminApp);
        verifySandbox.dispose();
        await host.close();
      }
    },
    180_000,
  );
});
