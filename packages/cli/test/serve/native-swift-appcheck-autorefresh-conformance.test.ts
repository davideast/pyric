import { describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import { getClock, initializeSandbox } from 'pyric/sandbox';
import { deleteApp, initializeApp } from 'pyric-admin/app';
import { getAppCheck } from 'pyric-admin/app-check';
import type { BridgeMessage, WorkerResFrame } from '../../src/bridge/protocol.js';
import {
  startTokenLifecycleLiveHost,
  type LifecycleMintRequest,
} from './native-flutter-appcheck-token-lifecycle-fixture.js';
import {
  SWIFT_LIVE_HOST_SCRATCH_SUBPATH,
  SWIFT_LIVE_HOST_TEST_TIMEOUT_MS,
  SWIFT_TEST_TIMEOUT_MS,
  buildSwiftLiveHostTests,
  collectProcessEnv,
  formatSubprocessFailure,
  probeSwiftLiveToolchain,
  runManagedSubprocess,
} from './swift-live-host-subprocess.ts';

const REPO_ROOT = resolve(import.meta.dir, '../../../..');
const SWIFT_CLIENT_DIR = resolve(REPO_ROOT, 'packages/swift-client');
const PROJECT_ID = 'demo-swift-appcheck';
const PROJECT_NUMBER = '424242424242';
const HOST_PROJECT_KEY = 'swift-appcheck-autorefresh-host';

const APP_WALL_CLOCK = '1:424242424242:ios:arwallclock';
const APP_NOTIFY_PRIMARY = '1:424242424242:ios:arnotifyp';
const APP_NOTIFY_SECONDARY = '1:424242424242:ios:arnotifys';
const APP_PLIST_FALSE = '1:424242424242:ios:arplistfalse';
const APP_TOGGLE_A = '1:424242424242:ios:artogglea';
const APP_TOGGLE_B = '1:424242424242:ios:artoggleb';
const APP_CHAIN = '1:424242424242:ios:archain';
const APP_REPLACE = '1:424242424242:ios:arreplace';
const APP_DELETE = '1:424242424242:ios:ardelete';
const APP_DELETE_IN_FLIGHT = '1:424242424242:ios:ardeleteflight';
const APP_RETRY = '1:424242424242:ios:arretry';
const APP_SKIP_RETRY = '1:424242424242:ios:arskipretry';
const APP_FAR_FUTURE = '1:424242424242:ios:arfarfuture';
const APP_EXPIRED_AT_RECEIPT = '1:424242424242:ios:arexpired';

const STANDARD_TTL_SECONDS = 3600;
const LIMITED_TTL_SECONDS = 300;
const REFRESH_BUFFER_MS = 5 * 60 * 1000;

const SWIFT_TOOLCHAIN = probeSwiftLiveToolchain();

function readNumericClaim(value: unknown, name: string): number {
  if (typeof value !== 'number') {
    throw new Error(`Expected numeric ${name} claim on verified App Check token`);
  }
  return value;
}

function readStringClaim(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Expected non-empty string ${name} claim on verified App Check token`);
  }
  return value;
}

function decodeJwtIatMillis(jwt: string): number {
  const segment = jwt.split('.')[1] ?? '';
  const payload = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as {
    iat?: unknown;
  };
  return readNumericClaim(payload.iat, 'iat') * 1000;
}

function standardFlagsFor(
  requests: readonly LifecycleMintRequest[],
  appId: string,
): Array<boolean | undefined> {
  return requests
    .filter((req) => req.method === 'appCheck.getToken' && req.appId === appId)
    .map((req) => req.forceRefresh);
}

function limitedCountFor(requests: readonly LifecycleMintRequest[], appId: string): number {
  return requests.filter(
    (req) => req.method === 'appCheck.getLimitedUseToken' && req.appId === appId,
  ).length;
}

function sortFailureKeys(
  failures: ReadonlyArray<{ method: string; appId: string; code: string }>,
): string[] {
  return failures.map((item) => `${item.method}:${item.appId}:${item.code}`).sort();
}

describe('native Swift App Check notifications and auto-refresh live-host conformance', () => {
  test('mints distinct forced iOS renewals before the 5-minute buffer, replays identical JWTs, and enforces expiry on AI gate', async () => {
    const host = await startTokenLifecycleLiveHost({
      projectId: PROJECT_ID,
      projectKey: HOST_PROJECT_KEY,
    });
    const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
    const adminApp = initializeApp(
      { sandbox: verifySandbox, projectId: PROJECT_ID },
      `swift-appcheck-autorefresh-smoke-${Date.now()}`,
    );
    const socket = new WebSocket(host.bridgeUrl);
    const baseMs = Date.UTC(2026, 11, 30, 12, 0, 0);
    const appId = '1:424242424242:ios:arsmoke';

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
          clientSessionId: 'swift-appcheck-autorefresh-smoke',
          clientInfo: { platform: 'swift' },
        } satisfies BridgeMessage),
      );
      await ackPromise;

      let seq = 0;
      const sendOp = (op: Record<string, unknown>): Promise<WorkerResFrame> => {
        seq += 1;
        const id = `swift-ar-smoke-${seq}`;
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
        provider: 'debug',
        forceRefresh: true,
      });
      expect(firstRes.ok).toBe(true);
      if (!firstRes.ok) {
        throw new Error('Expected initial appCheck.getToken to succeed');
      }
      const first = firstRes.value as { token: string; expireTimeMillis: number };
      const firstExpMs = baseMs + STANDARD_TTL_SECONDS * 1000;
      expect(first.expireTimeMillis).toBe(firstExpMs);

      const replayResp = await fetch(`${host.baseOrigin}/__test/replay-last`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appId, expireTimeMillis: firstExpMs + 60_000 }),
      });
      expect(replayResp.status).toBe(200);
      const replayedRes = await sendOp({
        method: 'appCheck.getToken',
        appId,
        projectId: PROJECT_ID,
        provider: 'debug',
        forceRefresh: true,
      });
      expect(replayedRes.ok).toBe(true);
      if (!replayedRes.ok) {
        throw new Error('Expected replayed appCheck.getToken to succeed');
      }
      const replayed = replayedRes.value as { token: string; expireTimeMillis: number };
      expect(replayed.token).toBe(first.token);
      expect(replayed.expireTimeMillis).toBe(firstExpMs + 60_000);

      // 1 ms before the host's 5-minute buffer, forceRefresh: true bypasses the port cache.
      const advRes = await host.runClockMethod('sandbox.advanceClock', {
        ms: STANDARD_TTL_SECONDS * 1000 - REFRESH_BUFFER_MS - 1,
      });
      expect(advRes.ok, advRes.summary).toBe(true);

      const cachedRes = await sendOp({
        method: 'appCheck.getToken',
        appId,
        projectId: PROJECT_ID,
        provider: 'debug',
        forceRefresh: false,
      });
      expect(cachedRes.ok).toBe(true);
      if (!cachedRes.ok) {
        throw new Error('Expected cached appCheck.getToken to succeed');
      }
      expect((cachedRes.value as { token: string }).token).toBe(first.token);

      const renewedRes = await sendOp({
        method: 'appCheck.getToken',
        appId,
        projectId: PROJECT_ID,
        provider: 'debug',
        forceRefresh: true,
      });
      const sameSecondRes = await sendOp({
        method: 'appCheck.getToken',
        appId,
        projectId: PROJECT_ID,
        provider: 'debug',
        forceRefresh: true,
      });
      expect(renewedRes.ok).toBe(true);
      expect(sameSecondRes.ok).toBe(true);
      if (!renewedRes.ok || !sameSecondRes.ok) {
        throw new Error('Expected forced renewals to succeed');
      }
      const renewed = renewedRes.value as { token: string };
      const sameSecond = sameSecondRes.value as { token: string };
      expect(new Set([first.token, renewed.token, sameSecond.token]).size).toBe(3);

      // At firstExpMs, both pyric-admin and the AI gate reject first and accept the renewal.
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
      expect(
        readNumericClaim(verifiedRenewed.token.exp, 'exp') -
          readNumericClaim(verifiedRenewed.token.iat, 'iat'),
      ).toBe(STANDARD_TTL_SECONDS);

      const aiExpired = await sendOp({
        method: 'ai.generateContent',
        model: 'gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'expired-token' }] }] },
        appCheckToken: first.token,
      });
      expect(aiExpired.ok).toBe(false);
      if (!aiExpired.ok) {
        expect(aiExpired.error?.code).toBe('ai/UNAUTHENTICATED');
      }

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

  test.skipIf(SWIFT_TOOLCHAIN.skip)(
    'runs AppCheckAutoRefreshLiveHostTests and verifies renewal timing, wire counts, and every JWT via pyric-admin',
    async () => {
      if (SWIFT_TOOLCHAIN.swiftBinary === null) {
        throw new Error('PYRIC_REQUIRE_SWIFT_LIVE=1 requires a runnable swift test toolchain.');
      }
      const swiftScratchDir = join(SWIFT_CLIENT_DIR, SWIFT_LIVE_HOST_SCRATCH_SUBPATH);
      const baseEnv = collectProcessEnv();
      const buildRun = await buildSwiftLiveHostTests({
        swiftBinary: SWIFT_TOOLCHAIN.swiftBinary,
        repoRoot: REPO_ROOT,
        swiftPackageDir: SWIFT_CLIENT_DIR,
        swiftScratchDir,
        env: baseEnv,
      });
      const buildDetails = formatSubprocessFailure('build', buildRun.attempt, buildRun.result);
      expect(buildRun.result.timedOut, buildDetails).toBe(false);
      expect(buildRun.result.exitCode, buildDetails).toBe(0);

      const host = await startTokenLifecycleLiveHost({
        projectId: PROJECT_ID,
        projectKey: HOST_PROJECT_KEY,
      });
      const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
      const adminApp = initializeApp(
        { sandbox: verifySandbox, projectId: PROJECT_ID },
        `swift-appcheck-autorefresh-live-${Date.now()}`,
      );

      try {
        const childEnv: Record<string, string> = {
          ...baseEnv,
          PYRIC_LIVE_APPCHECK_AUTOREFRESH_URL: host.bridgeUrl,
        };
        delete childEnv.PYRIC_LIVE_APPCHECK_BRIDGE_URL;
        delete childEnv.PYRIC_LIVE_APPCHECK_LIFECYCLE_URL;
        delete childEnv.PYRIC_EXPECT_DEBUG_TOKEN;
        delete childEnv.AppCheckDebugToken;
        delete childEnv.FIRAAppCheckDebugToken;

        const testResult = await runManagedSubprocess({
          command: SWIFT_TOOLCHAIN.swiftBinary,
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
            'AppCheckAutoRefreshLiveHostTests',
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

        const reqs = host.traffic.mintRequests;
        expect(standardFlagsFor(reqs, APP_WALL_CLOCK)).toEqual([true, true]);
        expect(standardFlagsFor(reqs, APP_NOTIFY_PRIMARY)).toEqual([true, true, true, true, true]);
        expect(limitedCountFor(reqs, APP_NOTIFY_PRIMARY)).toBe(2);
        expect(standardFlagsFor(reqs, APP_NOTIFY_SECONDARY)).toEqual([true]);
        expect(standardFlagsFor(reqs, APP_PLIST_FALSE)).toEqual([true, true, true]);
        expect(standardFlagsFor(reqs, APP_TOGGLE_A)).toEqual([true, true, true, true]);
        expect(standardFlagsFor(reqs, APP_TOGGLE_B)).toEqual([true, true]);
        expect(standardFlagsFor(reqs, APP_CHAIN)).toEqual([true, true, true]);
        expect(standardFlagsFor(reqs, APP_REPLACE)).toEqual([true, true]);
        expect(standardFlagsFor(reqs, APP_DELETE)).toEqual([true]);
        expect(standardFlagsFor(reqs, APP_DELETE_IN_FLIGHT)).toEqual([true, true]);
        expect(standardFlagsFor(reqs, APP_RETRY)).toEqual([true, true, true]);
        expect(standardFlagsFor(reqs, APP_SKIP_RETRY)).toEqual([true, true, true]);
        expect(standardFlagsFor(reqs, APP_FAR_FUTURE)).toEqual([true]);
        expect(standardFlagsFor(reqs, APP_EXPIRED_AT_RECEIPT)).toEqual([true]);

        const allStandard = reqs.filter((req) => req.method === 'appCheck.getToken');
        const allLimited = reqs.filter((req) => req.method === 'appCheck.getLimitedUseToken');
        expect(allStandard.length).toBe(33);
        expect(allLimited.length).toBe(2);
        expect(allLimited.every((req) => !req.hasForceRefreshKey)).toBe(true);
        expect(reqs.every((req) => !req.hasSecretField)).toBe(true);
        expect(reqs.every((req) => req.projectId === PROJECT_ID)).toBe(true);

        expect(sortFailureKeys(host.traffic.injectedFailures)).toEqual(
          sortFailureKeys([
            { method: 'appCheck.getToken', appId: APP_NOTIFY_PRIMARY, code: 'appCheck/throttled' },
            { method: 'appCheck.getToken', appId: APP_RETRY, code: 'appCheck/throttled' },
            {
              method: 'appCheck.getToken',
              appId: APP_SKIP_RETRY,
              code: 'appCheck/server-unreachable',
            },
          ]),
        );
        expect(host.traffic.replayedReplies.map((entry) => entry.appId).sort()).toEqual(
          [APP_NOTIFY_PRIMARY, APP_PLIST_FALSE].sort(),
        );

        // Real wall-clock proactive renewal arrived strictly before wallFirst expired and fed AI.
        const wallReqs = allStandard.filter((req) => req.appId === APP_WALL_CLOCK);
        const wallReplies = host.traffic.standardReplies.filter(
          (reply) => reply.appId === APP_WALL_CLOCK,
        );
        expect(wallReqs.length).toBe(2);
        expect(wallReplies.length).toBe(2);
        const wallFirstReq = wallReqs[0];
        const wallRenewReq = wallReqs[1];
        const wallFirst = wallReplies[0];
        const wallSecond = wallReplies[1];
        if (
          wallFirstReq === undefined ||
          wallRenewReq === undefined ||
          wallFirst === undefined ||
          wallSecond === undefined
        ) {
          throw new Error('Missing wall-clock proactive refresh records');
        }
        expect(wallRenewReq.receivedAtMs).toBeGreaterThan(wallFirstReq.receivedAtMs);
        expect(wallRenewReq.receivedAtMs).toBeLessThan(wallFirst.expireTimeMillis);
        expect(host.traffic.attachedTokens).toEqual([
          { method: 'ai.generateContent', appCheckToken: wallSecond.token },
        ]);

        // 33 standard requests - 3 injected failures - 2 replays = 28 distinct 1-hour RS256 JWTs.
        const adminAppCheck = getAppCheck(adminApp);
        const verifyClock = getClock(verifySandbox);
        expect(host.traffic.standardReplies.length).toBe(28);
        const seenJtis = new Set<string>();
        for (const reply of host.traffic.standardReplies) {
          verifyClock.set(decodeJwtIatMillis(reply.token));
          const expectedAppId = readStringClaim(reply.appId, 'appId');
          const verified = await adminAppCheck.verifyToken(reply.token);
          expect(verified.appId).toBe(expectedAppId);
          expect(verified.token.sub).toBe(expectedAppId);
          expect(verified.token.aud).toContain(`projects/${PROJECT_ID}`);
          expect(verified.token.aud).toContain(`projects/${PROJECT_NUMBER}`);
          expect(verified.token.iss).toBe(
            `https://firebaseappcheck.googleapis.com/${PROJECT_NUMBER}`,
          );
          const iat = readNumericClaim(verified.token.iat, 'iat');
          const exp = readNumericClaim(verified.token.exp, 'exp');
          expect(exp - iat).toBe(STANDARD_TTL_SECONDS);
          expect(reply.expireTimeMillis).toBe(exp * 1000);
          const jti = readStringClaim(verified.token.jti, 'jti');
          expect(seenJtis.has(jti)).toBe(false);
          seenJtis.add(jti);
        }

        // At wallFirst's expiry, wallFirst is expired while auto-refreshed wallSecond stays valid.
        verifyClock.set(wallFirst.expireTimeMillis);
        await expect(adminAppCheck.verifyToken(wallFirst.token)).rejects.toMatchObject({
          code: 'app-check/app-check-token-expired',
        });
        expect((await adminAppCheck.verifyToken(wallSecond.token)).appId).toBe(APP_WALL_CLOCK);

        expect(host.traffic.limitedReplies.length).toBe(2);
        for (const reply of host.traffic.limitedReplies) {
          verifyClock.set(decodeJwtIatMillis(reply.token));
          const expectedAppId = readStringClaim(reply.appId, 'appId');
          const firstConsume = await adminAppCheck.verifyToken(reply.token, { consume: true });
          expect(firstConsume.appId).toBe(expectedAppId);
          expect(firstConsume.alreadyConsumed).toBe(false);
          expect(firstConsume.token.aud).toContain(`projects/${PROJECT_ID}`);
          expect(firstConsume.token.aud).toContain(`projects/${PROJECT_NUMBER}`);
          const iat = readNumericClaim(firstConsume.token.iat, 'iat');
          const exp = readNumericClaim(firstConsume.token.exp, 'exp');
          expect(exp - iat).toBe(LIMITED_TTL_SECONDS);
          expect(reply.expireTimeMillis).toBe(exp * 1000);
          const jti = readStringClaim(firstConsume.token.jti, 'jti');
          expect(seenJtis.has(jti)).toBe(false);
          seenJtis.add(jti);

          const replayConsume = await adminAppCheck.verifyToken(reply.token, { consume: true });
          expect(replayConsume.alreadyConsumed).toBe(true);
        }
      } finally {
        await deleteApp(adminApp);
        verifySandbox.dispose();
        await host.close();
      }
    },
    SWIFT_LIVE_HOST_TEST_TIMEOUT_MS,
  );
});
