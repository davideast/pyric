// Verifies Firebase App Check tokens inside Vite dev SSR/server routes in
// production AI mode (#1561): the page obtains a real-format RS256 Firebase
// App Check token through firebase/app-check and posts it to a Vite SSR route.
// Under PYRIC_AI_MODE=production, firebase-admin's App Check verifier validates
// the token against the offline JWKS stand-in (zero outbound network), caches
// the public keys, keeps `consume: true` tracking local, rejects tampered
// signatures, and still verifies sandbox-minted tokens. Under sandbox AI mode,
// the same Firebase token fails closed with #1301's error and real
// firebase-admin never loads.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { scenario } from '../driver.ts';

interface VerifyBody {
  ok: boolean;
  appId?: string;
  claims?: string[];
  appIdClaim?: string;
  alreadyConsumed?: boolean | null;
  code?: string | null;
  message?: string;
  jwksRequests: number;
}

interface VerifyResponse {
  status: number;
  body: VerifyBody;
}

interface StandInStatus {
  served: string[];
  refused: string[];
  realAdminLoaded: boolean;
}

declare function fetchPageAppCheckToken(issued: string): Promise<string>;
declare function callSsrVerify(token: string, query?: string): Promise<VerifyResponse>;

const PROJECT_NUMBER = '123456789012';
const APP_ID = `1:${PROJECT_NUMBER}:web:abcdef0123456789`;
const KEY_ID = 'ViteSsrKey1';
const SIGNATURE_ERROR = 'The provided App Check token has invalid signature.';
const NOT_SANDBOX_ERROR =
  "This App Check token was not minted by the Pyric sandbox, so the sandbox's firebase-admin/app-check cannot verify it. " +
  'A page in production AI mode gets its App Check tokens from Firebase. Start this server in production AI mode too ' +
  '(PYRIC_AI_MODE=production) and Pyric verifies them with firebase-admin. In sandbox AI mode, page tokens come from the sandbox and verify here.';
const DECODED_CLAIMS = ['app_id', 'aud', 'exp', 'iat', 'iss', 'jti', 'lu', 'provider', 'sub'];

const base64url = (value: string | Buffer): string => Buffer.from(value).toString('base64url');

function signFirebaseShapedToken(privateKey: KeyObject): string {
  const iat = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: KEY_ID, typ: 'JWT' };
  const claims = {
    sub: APP_ID,
    aud: [`projects/${PROJECT_NUMBER}`, 'projects/my-real-project'],
    provider: 'recaptcha_enterprise',
    iss: `https://firebaseappcheck.googleapis.com/${PROJECT_NUMBER}`,
    exp: iat + 3600,
    iat,
    jti: randomBytes(24).toString('base64url'),
    lu: 'scenario-placeholder',
  };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const sig = sign('sha256', Buffer.from(signingInput), privateKey).toString('base64url');
  return `${signingInput}.${sig}`;
}

function tamperSignature(token: string): string {
  const [header = '', payload = '', sig = ''] = token.split('.');
  const mid = Math.floor(sig.length / 2);
  const swapped = sig[mid] === 'A' ? 'B' : 'A';
  return `${header}.${payload}.${sig.slice(0, mid)}${swapped}${sig.slice(mid + 1)}`;
}

function expectedVerified(extra: Partial<VerifyBody> = {}): VerifyBody {
  return {
    ok: true,
    appId: APP_ID,
    claims: DECODED_CLAIMS,
    appIdClaim: APP_ID,
    alreadyConsumed: null,
    jwksRequests: 0,
    ...extra,
  };
}

function expectedRefused(message: string): VerifyBody {
  return {
    ok: false,
    code: 'app-check/invalid-argument',
    message,
    jwksRequests: 0,
  };
}

async function readStandInStatus(baseUrl: string): Promise<StandInStatus> {
  const response = await fetch(`${baseUrl}/api/stand-in-status`);
  assert.equal(response.status, 200);
  return (await response.json()) as StandInStatus;
}

export default scenario(async (app) => {
  const firebaseToken = await app.step('mint a Firebase-shaped RS256 App Check token and write offline JWKS', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: KEY_ID, use: 'sig', alg: 'RS256' };
    app.writeFile('jwks.json', JSON.stringify({ keys: [jwk] }));
    return signFirebaseShapedToken(privateKey);
  });

  const standInEnv = {
    NODE_OPTIONS: `--import ${pathToFileURL(join(app.dir, 'jwks-stand-in.mjs')).href}`,
    JWKS_FILE: join(app.dir, 'jwks.json'),
  };

  const prodHost = await app.step('start the hosted Vite dev server in production AI mode with offline JWKS stand-in', () =>
    app.devServer({ env: { PYRIC_AI_MODE: 'production', ...standInEnv } }));

  const page = await app.step('open the page and obtain the Firebase-shaped App Check token via firebase/app-check', async () => {
    const opened = await app.page(prodHost.url);
    await opened.waitForFunction(() => 'fetchPageAppCheckToken' in window);
    const pageToken = await opened.evaluate((issued) => fetchPageAppCheckToken(issued), firebaseToken);
    assert.equal(pageToken, firebaseToken);
    return opened;
  });

  await app.step('Vite SSR route verifies the page token via firebase-admin using cached offline JWKS and local consume', async () => {
    const first = await page.evaluate((token) => callSsrVerify(token), firebaseToken);
    assert.equal(first.status, 200, JSON.stringify(first));
    assert.deepEqual(first.body, expectedVerified({ jwksRequests: 1 }));

    const cached = await page.evaluate((token) => callSsrVerify(token), firebaseToken);
    assert.equal(cached.status, 200, JSON.stringify(cached));
    assert.deepEqual(cached.body, expectedVerified({ jwksRequests: 0 }));

    const envRunner = await page.evaluate((token) => callSsrVerify(token, '?runner=environment'), firebaseToken);
    assert.equal(envRunner.status, 200, JSON.stringify(envRunner));
    assert.deepEqual(envRunner.body, expectedVerified({ jwksRequests: 0 }));

    const tampered = await page.evaluate((token) => callSsrVerify(token), tamperSignature(firebaseToken));
    assert.equal(tampered.status, 401, JSON.stringify(tampered));
    assert.deepEqual(tampered.body, expectedRefused(SIGNATURE_ERROR));

    const consumeFirst = await page.evaluate((token) => callSsrVerify(token, '?consume=1'), firebaseToken);
    assert.equal(consumeFirst.status, 200, JSON.stringify(consumeFirst));
    assert.deepEqual(consumeFirst.body, expectedVerified({ alreadyConsumed: false, jwksRequests: 0 }));

    const consumeSecond = await page.evaluate((token) => callSsrVerify(token, '?consume=1'), firebaseToken);
    assert.equal(consumeSecond.status, 200, JSON.stringify(consumeSecond));
    assert.deepEqual(consumeSecond.body, expectedVerified({ alreadyConsumed: true, jwksRequests: 0 }));
  });

  await app.step('Vite SSR route still verifies sandbox-minted tokens and makes zero non-JWKS outbound requests', async () => {
    const sandboxRes = await fetch(`${prodHost.url}/api/verify-sandbox-token?appId=${encodeURIComponent(APP_ID)}`);
    assert.equal(sandboxRes.status, 200);
    const sandboxBody = (await sandboxRes.json()) as { valid: VerifyBody; tampered: VerifyBody };
    assert.deepEqual(sandboxBody.valid, expectedVerified({ jwksRequests: 0 }));
    assert.deepEqual(sandboxBody.tampered, expectedRefused(SIGNATURE_ERROR));

    const status = await readStandInStatus(prodHost.url);
    assert.deepEqual(status.served, ['firebaseappcheck.googleapis.com/v1/jwks']);
    assert.deepEqual(status.refused, []);
    assert.equal(status.realAdminLoaded, true);
  });

  await page.close();
  await prodHost.process.stop();

  const sandboxHost = await app.step('restart the hosted Vite dev server in sandbox AI mode with offline JWKS stand-in', () =>
    app.devServer({ env: { ...standInEnv } }));

  await app.step('in sandbox AI mode the Firebase token fails closed and real firebase-admin never loads', async () => {
    const response = await fetch(`${sandboxHost.url}/api/verify-app-check`, {
      method: 'POST',
      headers: { 'x-firebase-appcheck': firebaseToken },
    });
    assert.equal(response.status, 401);
    const body = (await response.json()) as VerifyBody;
    assert.deepEqual(body, expectedRefused(NOT_SANDBOX_ERROR));

    const sandboxRes = await fetch(`${sandboxHost.url}/api/verify-sandbox-token?appId=${encodeURIComponent(APP_ID)}`);
    assert.equal(sandboxRes.status, 200);
    const sandboxBody = (await sandboxRes.json()) as { valid: VerifyBody; tampered: VerifyBody };
    assert.deepEqual(sandboxBody.valid, expectedVerified({ jwksRequests: 0 }));
    assert.deepEqual(sandboxBody.tampered, expectedRefused(SIGNATURE_ERROR));

    const status = await readStandInStatus(sandboxHost.url);
    assert.deepEqual(status.served, []);
    assert.deepEqual(status.refused, []);
    assert.equal(status.realAdminLoaded, false);
  });
});
