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
const HOST_PROJECT_KEY = 'swift-appcheck-token-lifecycle-host';

const APP_CACHE = '1:424242424242:ios:lctokencache';
const APP_REAL_EXPIRY = '1:424242424242:ios:lcrealexpiry';
const APP_FORCE = '1:424242424242:ios:lcforce';
const APP_LIMITED = '1:424242424242:ios:lclimited';
const APP_PRECONNECT = '1:424242424242:ios:lcpreconnect';
const APP_COALESCE_PRIMARY = '1:424242424242:ios:lccoalesce1';
const APP_COALESCE_SECONDARY = '1:424242424242:ios:lccoalesce2';
const APP_FAIL_RECOVER = '1:424242424242:ios:lcfailrecover';
const APP_OUT_OF_ORDER = '1:424242424242:ios:lcoutoforder';
const APP_OVERLAP_FAIL = '1:424242424242:ios:lcoverlapfail';

const STANDARD_TTL_SECONDS = 3600;
const LIMITED_TTL_SECONDS = 300;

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

async function postControl(
  baseOrigin: string,
  path: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${baseOrigin}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(response.status, `${path} status`).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

function sortFailureKeys(
  failures: ReadonlyArray<{ method: string; appId: string; code: string }>,
): string[] {
  return failures.map((item) => `${item.method}:${item.appId}:${item.code}`).sort();
}

describe('native Swift App Check token-lifecycle live-host conformance', () => {
  test('holds, reorders, faults, and back-dates iOS App Check JWTs on HostedRuntime', async () => {
    const host = await startTokenLifecycleLiveHost({
      projectId: PROJECT_ID,
      projectKey: HOST_PROJECT_KEY,
    });
    const verifySandbox = initializeSandbox({ projectId: PROJECT_ID });
    const adminApp = initializeApp(
      { sandbox: verifySandbox, projectId: PROJECT_ID },
      `swift-appcheck-lifecycle-smoke-${Date.now()}`,
    );
    const socket = new WebSocket(host.bridgeUrl);
    const smokeAppId = '1:424242424242:ios:lcsmoke';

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
          clientSessionId: 'swift-appcheck-lifecycle-smoke',
          clientInfo: { platform: 'swift' },
        } satisfies BridgeMessage),
      );
      await ackPromise;

      let seq = 0;
      const sendOp = (op: Record<string, unknown>): Promise<WorkerResFrame> => {
        seq += 1;
        const id = `swift-lc-smoke-${seq}`;
        return new Promise<WorkerResFrame>((resolveReply) => {
          replies.set(id, resolveReply);
          socket.send(JSON.stringify({ type: 'worker-op', id, op } as BridgeMessage));
        });
      };

      // Back-dated host clock mints a 1-hour JWT that is already expired at wall-clock now.
      const pastIso = new Date(Date.now() - 3_605_000).toISOString();
      await postControl(host.baseOrigin, '/__test/clock/set', { isoTime: pastIso });
      const expiredRes = await sendOp({
        method: 'appCheck.getToken',
        appId: smokeAppId,
        projectId: PROJECT_ID,
        provider: 'debug',
        forceRefresh: true,
      });
      await postControl(host.baseOrigin, '/__test/clock/reset', {});
      expect(expiredRes.ok).toBe(true);
      if (!expiredRes.ok) {
        throw new Error('Expected back-dated appCheck.getToken to succeed');
      }
      const expiredVal = expiredRes.value as { token: string; expireTimeMillis: number };
      await expect(adminAppCheck.verifyToken(expiredVal.token)).rejects.toMatchObject({
        code: 'app-check/app-check-token-expired',
      });
      getClock(verifySandbox).set(decodeJwtIatMillis(expiredVal.token));
      const verifiedAtIat = await adminAppCheck.verifyToken(expiredVal.token);
      expect(verifiedAtIat.appId).toBe(smokeAppId);
      expect(
        readNumericClaim(verifiedAtIat.token.exp, 'exp') -
          readNumericClaim(verifiedAtIat.token.iat, 'iat'),
      ).toBe(STANDARD_TTL_SECONDS);
      getClock(verifySandbox).reset();

      // Hold a standard mint while a limited-use mint and an armed failure complete.
      await postControl(host.baseOrigin, '/__test/hold', { appId: smokeAppId, enabled: true });
      const heldPromise = sendOp({
        method: 'appCheck.getToken',
        appId: smokeAppId,
        projectId: PROJECT_ID,
        provider: 'debug',
        forceRefresh: true,
      });
      const waited = await postControl(host.baseOrigin, '/__test/wait-held', {
        appId: smokeAppId,
        count: 1,
      });
      expect(waited.seqs).toEqual([0]);

      const limitedRes = await sendOp({
        method: 'appCheck.getLimitedUseToken',
        appId: smokeAppId,
        projectId: PROJECT_ID,
        provider: 'debug',
      });
      expect(limitedRes.ok).toBe(true);
      if (!limitedRes.ok) {
        throw new Error('Expected appCheck.getLimitedUseToken to succeed while standard is held');
      }
      const limitedVal = limitedRes.value as { token: string; expireTimeMillis: number };
      const firstConsume = await adminAppCheck.verifyToken(limitedVal.token, { consume: true });
      const replayConsume = await adminAppCheck.verifyToken(limitedVal.token, { consume: true });
      expect(firstConsume.alreadyConsumed).toBe(false);
      expect(replayConsume.alreadyConsumed).toBe(true);
      expect(
        readNumericClaim(firstConsume.token.exp, 'exp') -
          readNumericClaim(firstConsume.token.iat, 'iat'),
      ).toBe(LIMITED_TTL_SECONDS);

      await postControl(host.baseOrigin, '/__test/fail-next', {
        method: 'appCheck.getToken',
        appId: smokeAppId,
        code: 'appCheck/throttled',
        message: 'Smoke throttle.',
      });
      const failedPromise = sendOp({
        method: 'appCheck.getToken',
        appId: smokeAppId,
        projectId: PROJECT_ID,
        provider: 'debug',
        forceRefresh: true,
      });
      await postControl(host.baseOrigin, '/__test/wait-held', { appId: smokeAppId, count: 2 });
      await postControl(host.baseOrigin, '/__test/hold', { appId: smokeAppId, enabled: false });

      await postControl(host.baseOrigin, '/__test/release', { appId: smokeAppId, seq: 1 });
      const failedRes = await failedPromise;
      expect(failedRes.ok).toBe(false);
      if (!failedRes.ok) {
        expect(failedRes.error?.code).toBe('appCheck/throttled');
      }

      await postControl(host.baseOrigin, '/__test/release', { appId: smokeAppId, seq: 0 });
      const heldRes = await heldPromise;
      expect(heldRes.ok).toBe(true);
      if (!heldRes.ok) {
        throw new Error('Expected held appCheck.getToken to succeed');
      }
      const heldVal = heldRes.value as { token: string; expireTimeMillis: number };
      const verifiedHeld = await adminAppCheck.verifyToken(heldVal.token);
      expect(verifiedHeld.token.aud).toContain(`projects/${PROJECT_ID}`);
      expect(verifiedHeld.token.aud).toContain(`projects/${PROJECT_NUMBER}`);
      expect(heldVal.expireTimeMillis).toBe(
        readNumericClaim(verifiedHeld.token.exp, 'exp') * 1000,
      );
    } finally {
      socket.terminate();
      await deleteApp(adminApp);
      verifySandbox.dispose();
      await host.close();
    }
  });

  test.skipIf(SWIFT_TOOLCHAIN.skip)(
    'runs AppCheckTokenLifecycleLiveHostTests and verifies exact wire coalescing and every JWT via pyric-admin',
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
        `swift-appcheck-lifecycle-live-${Date.now()}`,
      );

      try {
        const childEnv: Record<string, string> = {
          ...baseEnv,
          PYRIC_LIVE_APPCHECK_LIFECYCLE_URL: host.bridgeUrl,
        };
        delete childEnv.PYRIC_LIVE_APPCHECK_BRIDGE_URL;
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
            'AppCheckTokenLifecycleLiveHostTests',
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
        expect(standardFlagsFor(reqs, APP_CACHE)).toEqual([true, true, true]);
        expect(limitedCountFor(reqs, APP_CACHE)).toBe(0);

        expect(standardFlagsFor(reqs, APP_REAL_EXPIRY)).toEqual([true, true]);
        expect(limitedCountFor(reqs, APP_REAL_EXPIRY)).toBe(0);

        expect(standardFlagsFor(reqs, APP_FORCE)).toEqual([true, true, true, true]);
        expect(limitedCountFor(reqs, APP_FORCE)).toBe(0);

        expect(standardFlagsFor(reqs, APP_LIMITED)).toEqual([true]);
        expect(limitedCountFor(reqs, APP_LIMITED)).toBe(5);

        expect(standardFlagsFor(reqs, APP_PRECONNECT)).toEqual([true]);
        expect(limitedCountFor(reqs, APP_PRECONNECT)).toBe(0);

        expect(standardFlagsFor(reqs, APP_COALESCE_PRIMARY)).toEqual([true]);
        expect(limitedCountFor(reqs, APP_COALESCE_PRIMARY)).toBe(1);

        expect(standardFlagsFor(reqs, APP_COALESCE_SECONDARY)).toEqual([true]);
        expect(limitedCountFor(reqs, APP_COALESCE_SECONDARY)).toBe(0);

        expect(standardFlagsFor(reqs, APP_FAIL_RECOVER)).toEqual([true, true]);
        expect(limitedCountFor(reqs, APP_FAIL_RECOVER)).toBe(0);

        expect(standardFlagsFor(reqs, APP_OUT_OF_ORDER)).toEqual([true, true]);
        expect(limitedCountFor(reqs, APP_OUT_OF_ORDER)).toBe(0);

        expect(standardFlagsFor(reqs, APP_OVERLAP_FAIL)).toEqual([true, true]);
        expect(limitedCountFor(reqs, APP_OVERLAP_FAIL)).toBe(0);

        const allStandardReqs = reqs.filter((req) => req.method === 'appCheck.getToken');
        const allLimitedReqs = reqs.filter((req) => req.method === 'appCheck.getLimitedUseToken');
        expect(allStandardReqs.length).toBe(19);
        expect(allLimitedReqs.length).toBe(6);
        expect(allLimitedReqs.every((req) => !req.hasForceRefreshKey)).toBe(true);
        expect(reqs.every((req) => !req.hasSecretField)).toBe(true);
        expect(reqs.every((req) => req.projectId === PROJECT_ID)).toBe(true);

        expect(sortFailureKeys(host.traffic.injectedFailures)).toEqual(
          sortFailureKeys([
            { method: 'appCheck.getToken', appId: APP_FORCE, code: 'appCheck/throttled' },
            {
              method: 'appCheck.getLimitedUseToken',
              appId: APP_LIMITED,
              code: 'appCheck/server-unreachable',
            },
            {
              method: 'appCheck.getToken',
              appId: APP_FAIL_RECOVER,
              code: 'appCheck/server-unreachable',
            },
            { method: 'appCheck.getToken', appId: APP_OVERLAP_FAIL, code: 'appCheck/throttled' },
          ]),
        );

        const adminAppCheck = getAppCheck(adminApp);
        const realExpiryReplies = host.traffic.standardReplies.filter(
          (reply) => reply.appId === APP_REAL_EXPIRY,
        );
        expect(realExpiryReplies.length).toBe(2);
        const backDatedToken = realExpiryReplies[0]!.token;
        const freshAfterExpiryToken = realExpiryReplies[1]!.token;
        await expect(adminAppCheck.verifyToken(backDatedToken)).rejects.toMatchObject({
          code: 'app-check/app-check-token-expired',
        });
        const verifiedFresh = await adminAppCheck.verifyToken(freshAfterExpiryToken);
        expect(verifiedFresh.appId).toBe(APP_REAL_EXPIRY);

        // 19 standard requests minus 3 injected failures = 16 distinct 1-hour RS256 JWTs.
        expect(host.traffic.standardReplies.length).toBe(16);
        const seenJtis = new Set<string>();
        for (const reply of host.traffic.standardReplies) {
          if (reply.token === backDatedToken) {
            getClock(verifySandbox).set(decodeJwtIatMillis(reply.token));
          } else {
            getClock(verifySandbox).reset();
          }
          const expectedAppId = readStringClaim(reply.appId, 'appId');
          const verified = await adminAppCheck.verifyToken(reply.token);
          expect(verified.appId).toBe(expectedAppId);
          expect(verified.token.sub).toBe(expectedAppId);
          expect(verified.token.aud).toContain(`projects/${PROJECT_ID}`);
          expect(verified.token.aud).toContain(`projects/${PROJECT_NUMBER}`);
          const iat = readNumericClaim(verified.token.iat, 'iat');
          const exp = readNumericClaim(verified.token.exp, 'exp');
          expect(exp - iat).toBe(STANDARD_TTL_SECONDS);
          expect(reply.expireTimeMillis).toBe(exp * 1000);
          const jti = readStringClaim(verified.token.jti, 'jti');
          expect(seenJtis.has(jti)).toBe(false);
          seenJtis.add(jti);
        }
        getClock(verifySandbox).reset();

        // 6 limited-use requests minus 1 injected failure = 5 distinct single-use 5-minute JWTs.
        expect(host.traffic.limitedReplies.length).toBe(5);
        for (const reply of host.traffic.limitedReplies) {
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

        // After a failed forced refresh, opWithAppCheck still attaches the last committed token.
        const forceReplies = host.traffic.standardReplies.filter(
          (reply) => reply.appId === APP_FORCE,
        );
        expect(forceReplies.length).toBe(3);
        const getDocAttached = host.traffic.attachedTokens.filter(
          (entry) => entry.method === 'getDoc',
        );
        expect(getDocAttached).toEqual([
          { method: 'getDoc', appCheckToken: forceReplies[2]!.token },
        ]);
      } finally {
        await deleteApp(adminApp);
        verifySandbox.dispose();
        await host.close();
      }
    },
    SWIFT_LIVE_HOST_TEST_TIMEOUT_MS,
  );
});
