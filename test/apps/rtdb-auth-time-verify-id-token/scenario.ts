// Drives the #1504 fixes (RA-1 and AU-7) through real app entry points (#1516):
// 1. An RTDB rule requiring sign-in within 5 minutes (`auth.token.auth_time`)
//    allows an initial write, denies after advancing the sandbox clock past 5
//    minutes, stays denied after a forced token refresh (which advances `iat`
//    while preserving `auth_time`), and allows again after reauthentication.
// 2. A `node --import @pyric/cli/register` process calling
//    `firebase-admin/auth`'s `verifyIdToken()` returns the token's own
//    `auth_time`, `iat`, and `exp` claims unchanged after the clock advances.
import assert from 'node:assert/strict';
import { scenario, type App } from '../driver.ts';

interface WriteOutcome {
  ok: boolean;
  value?: unknown;
  code?: string | null;
  message?: string;
}

interface VerifiedClaimSet {
  uid: string;
  auth_time: number;
  iat: number;
  exp: number;
  aud: string;
  iss: string;
}

interface TokenTimestamps {
  auth_time: number;
  iat: number;
  exp: number;
}

declare function signInUser(email: string, password: string): Promise<{ uid: string; idToken: string }>;
declare function writeRecent(uid: string, value: unknown): Promise<WriteOutcome>;
declare function forceRefreshToken(): Promise<string>;
declare function reauthUser(email: string, password: string): Promise<string>;

const EMAIL = 'ada@example.com';
const PASSWORD = 'secret-pw';
const SIX_MINUTES_MS = 6 * 60 * 1000;
const SIX_MINUTES_SEC = SIX_MINUTES_MS / 1000;

function decodeTokenTimes(token: string): TokenTimestamps {
  const payloadSegment = token.split('.')[1] ?? '';
  const payload = JSON.parse(Buffer.from(payloadSegment, 'base64url').toString('utf8')) as TokenTimestamps;
  assert.equal(typeof payload.auth_time, 'number', `missing numeric auth_time in ${JSON.stringify(payload)}`);
  assert.equal(typeof payload.iat, 'number', `missing numeric iat in ${JSON.stringify(payload)}`);
  assert.equal(typeof payload.exp, 'number', `missing numeric exp in ${JSON.stringify(payload)}`);
  return { auth_time: payload.auth_time, iat: payload.iat, exp: payload.exp };
}

async function verifyTokensUnderRegister(
  app: App,
  hostUrl: string,
  tokens: readonly string[],
): Promise<VerifiedClaimSet[]> {
  const { output } = await app.serverScript('verify-token.mjs', [...tokens], {
    env: { PYRIC_SANDBOX: `remote:${hostUrl}` },
    timeoutMs: 30_000,
  });
  const line = output.match(/^verified (.*)$/m);
  assert.ok(line, `no verified line in:\n${output}`);
  return JSON.parse(line[1]!) as VerifiedClaimSet[];
}

export default scenario(async (app) => {
  const host = await app.step('start the hosted dev server', () => app.devServer());

  const page = await app.step('open the page', async () => {
    const opened = await app.page(host.url);
    await opened.waitForFunction(() => 'signInUser' in window);
    return opened;
  });

  const initial = await app.step('sign in and verify the initial RTDB write is allowed within 5 minutes', async () => {
    const signedIn = await page.evaluate(([email, password]) => signInUser(email, password), [EMAIL, PASSWORD] as const);
    const times = decodeTokenTimes(signedIn.idToken);
    assert.equal(times.exp - times.iat, 3600, JSON.stringify(times));
    assert.ok(times.auth_time <= times.iat, JSON.stringify(times));

    const outcome = await page.evaluate(([uid]) => writeRecent(uid, { stage: 'initial' }), [signedIn.uid] as const);
    assert.deepEqual(outcome, { ok: true, value: { stage: 'initial' } });
    return { ...signedIn, times };
  });

  await app.step('a registered Node process verifies the initial token and gets its own timestamps back', async () => {
    const [decoded] = await verifyTokensUnderRegister(app, host.url, [initial.idToken]);
    assert.deepEqual(decoded, {
      uid: initial.uid,
      auth_time: initial.times.auth_time,
      iat: initial.times.iat,
      exp: initial.times.exp,
      aud: 'demo-auth-time',
      iss: 'https://securetoken.google.com/demo-auth-time',
    });
  });

  await app.step('advance the sandbox clock 6 minutes past the 5-minute RTDB auth_time window', async () => {
    const result = await app.pyric(['sandbox', 'advanceClock', '--ms', String(SIX_MINUTES_MS)]);
    assert.equal(result.code, 0, result.output);
  });

  await app.step('RTDB denies the write once sign-in auth_time is older than 5 minutes', async () => {
    const outcome = await page.evaluate(([uid]) => writeRecent(uid, { stage: 'stale' }), [initial.uid] as const);
    assert.equal(outcome.ok, false, JSON.stringify(outcome));
    assert.match(`${outcome.code ?? ''} ${outcome.message ?? ''}`, /PERMISSION_DENIED/i, JSON.stringify(outcome));
  });

  const refreshed = await app.step('a forced token refresh advances iat while keeping auth_time, so RTDB still denies', async () => {
    const token = await page.evaluate(() => forceRefreshToken());
    const times = decodeTokenTimes(token);
    assert.equal(times.auth_time, initial.times.auth_time, `auth_time shifted on refresh: ${JSON.stringify({ initial: initial.times, refreshed: times })}`);
    assert.ok(times.iat >= initial.times.iat + SIX_MINUTES_SEC, `iat did not advance: ${JSON.stringify({ initial: initial.times, refreshed: times })}`);
    assert.equal(times.exp - times.iat, 3600, JSON.stringify(times));

    const outcome = await page.evaluate(([uid]) => writeRecent(uid, { stage: 'after-refresh' }), [initial.uid] as const);
    assert.equal(outcome.ok, false, JSON.stringify(outcome));
    assert.match(`${outcome.code ?? ''} ${outcome.message ?? ''}`, /PERMISSION_DENIED/i, JSON.stringify(outcome));
    return { token, times };
  });

  await app.step('after advancing the clock, verifyIdToken under register still returns each token own auth_time, iat, and exp', async () => {
    const [decodedInitial, decodedRefreshed] = await verifyTokensUnderRegister(app, host.url, [
      initial.idToken,
      refreshed.token,
    ]);
    assert.deepEqual(
      { auth_time: decodedInitial?.auth_time, iat: decodedInitial?.iat, exp: decodedInitial?.exp },
      initial.times,
      `verifyIdToken overwrote initial token timestamps: ${JSON.stringify({ decodedInitial, expected: initial.times })}`,
    );
    assert.deepEqual(
      { auth_time: decodedRefreshed?.auth_time, iat: decodedRefreshed?.iat, exp: decodedRefreshed?.exp },
      refreshed.times,
      `verifyIdToken overwrote refreshed token timestamps: ${JSON.stringify({ decodedRefreshed, expected: refreshed.times })}`,
    );
    assert.ok(
      (decodedRefreshed?.auth_time ?? 0) < (decodedRefreshed?.iat ?? 0),
      `expected auth_time < iat on refreshed token: ${JSON.stringify(decodedRefreshed)}`,
    );
  });

  await app.step('reauthentication refreshes auth_time so RTDB allows writes again and verifyIdToken reports the new auth_time', async () => {
    const reauthedToken = await page.evaluate(([email, password]) => reauthUser(email, password), [EMAIL, PASSWORD] as const);
    const reauthedTimes = decodeTokenTimes(reauthedToken);
    assert.ok(
      reauthedTimes.auth_time >= initial.times.auth_time + SIX_MINUTES_SEC,
      `reauth did not advance auth_time: ${JSON.stringify({ initial: initial.times, reauthed: reauthedTimes })}`,
    );

    const outcome = await page.evaluate(([uid]) => writeRecent(uid, { stage: 'reauthed' }), [initial.uid] as const);
    assert.deepEqual(outcome, { ok: true, value: { stage: 'reauthed' } });

    const [decodedReauthed] = await verifyTokensUnderRegister(app, host.url, [reauthedToken]);
    assert.deepEqual(
      { auth_time: decodedReauthed?.auth_time, iat: decodedReauthed?.iat, exp: decodedReauthed?.exp },
      reauthedTimes,
    );
  });
});
