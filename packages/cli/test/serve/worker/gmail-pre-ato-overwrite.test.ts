/**
 * Served worker, Node host, and REST `accounts:signInWithIdp` regressions for
 * trusted `@gmail.com` Google sign-in overwrite on unverified accounts (#1814).
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { createServer, type Server } from 'node:http';
import { GoogleAuthProvider, getAuth, sandbox as authSandbox } from 'pyric/auth';
import { getFirestore } from 'pyric/firestore';
import { initializeSandbox } from 'pyric/sandbox';
import { encodeJson, getClock } from 'pyric/sandbox/internal';
import { createRestAuthRtdbHandler } from '../../../src/serve/rest-auth-rtdb.js';
import { handleMessage, type HostCtx, type PortLike } from '../../../src/serve/worker/host.js';
import type {
  InboundMessage,
  OutboundMessage,
  ResMessage,
  SerializedUserCredential,
} from '../../../src/serve/worker/protocol.js';
import { wirePort } from '../../../src/serve/worker/client/core.js';
import {
  createUserWithEmailAndPassword,
  getAuth as getClientAuth,
  signInWithCredential,
  signInWithEmailAndPassword,
  signOut,
  stageSignInResult,
  type ClientAuth,
  type ClientDb,
  type ClientPort,
} from '../../../src/serve/worker/client.js';
import { consumeStagedSignIn } from '../../../src/serve/worker/client/auth-staged.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const next = cleanups.pop();
    if (next !== undefined) await next();
  }
});

function createWorkerHarness() {
  const sandbox = initializeSandbox();
  cleanups.push(() => sandbox.dispose());
  const inPageAuth = getAuth(sandbox);
  authSandbox.setAuthProviderConfig(inPageAuth, 'google.com', true);
  authSandbox.setAuthProviderConfig(inPageAuth, 'github.com', true);

  const ctx: HostCtx = {
    db: getFirestore(sandbox),
    sandbox,
    subs: new Map(),
    sessionMode: 'LOCAL',
  };

  function connectClient(): ClientAuth {
    let clientPortRef: ClientPort | null = null;
    const hostPort: PortLike = {
      postMessage(msg: OutboundMessage) {
        if (clientPortRef !== null && clientPortRef.onmessage !== null) {
          clientPortRef.onmessage({ data: msg } as MessageEvent<OutboundMessage>);
        }
      },
    };
    const clientPort: ClientPort = {
      onmessage: null,
      postMessage(msg: InboundMessage) {
        void handleMessage(ctx, hostPort, msg);
      },
      start() {},
    };
    clientPortRef = clientPort;
    wirePort(clientPort);
    const clientDb: ClientDb = { __kind: 'client-db', port: clientPort };
    return getClientAuth(clientDb);
  }

  function connectRawPort() {
    const replies: OutboundMessage[] = [];
    const port: PortLike = {
      postMessage(msg: OutboundMessage) {
        replies.push(msg);
      },
    };
    async function sendOp(op: Record<string, unknown>): Promise<ResMessage> {
      const id = `op-${replies.length + 1}`;
      await handleMessage(ctx, port, { t: 'op', id, ...op } as InboundMessage);
      const found = replies.find((m): m is ResMessage => m.t === 'res' && m.id === id);
      if (found === undefined) {
        throw new Error(`Missing response for ${id}`);
      }
      return found;
    }
    return { port, sendOp };
  }

  return { sandbox, inPageAuth, ctx, connectClient, connectRawPort };
}

function providersOf(auth: ReturnType<typeof getAuth>, uid: string): string[] | undefined {
  return authSandbox
    .listUsers(auth)
    .find((record) => record.uid === uid)
    ?.providerUserInfo.map((entry) => entry.providerId);
}

function makeUnsignedOidcJwt(claims: Record<string, unknown>): string {
  return `${encodeJson({ alg: 'none', typ: 'JWT' })}.${encodeJson(claims)}.`;
}

async function startRestServer(ctx: HostCtx): Promise<string> {
  const handler = createRestAuthRtdbHandler({ ctx });
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    void handler(req, res, url).then((handled) => {
      if (!handled && !res.writableEnded) {
        res.statusCode = 404;
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Unexpected server address');
  }
  return `http://127.0.0.1:${address.port}`;
}

describe('served/worker/REST @gmail.com Google pre-ATO overwrite (#1814)', () => {
  it('overwrites an unverified @gmail.com password + GitHub account on served staged popup sign-in and revokes attacker port session', async () => {
    const { sandbox, inPageAuth, connectClient } = createWorkerHarness();
    const clock = getClock(sandbox);
    clock.set(Date.UTC(2026, 2, 1, 12, 0, 0));

    const attackerAuth = connectClient();
    const victimAuth = connectClient();
    const victimEmail = 'served-popup-victim@gmail.com';

    const attackerCred = await createUserWithEmailAndPassword(attackerAuth, victimEmail, 'attacker-pw');
    const attackerUid = attackerCred.user.uid;
    authSandbox.createSignInCredential(inPageAuth, { providerId: 'github.com', uid: attackerUid });

    // Advance past a whole second so revocation invalidates attacker's prior auth_time.
    clock.advance(2000);
    stageSignInResult(victimAuth, {
      user: { uid: attackerUid, email: victimEmail, emailVerified: true },
      providerId: 'google.com',
    });

    const victimCred = await consumeStagedSignIn(victimAuth, 'google.com');
    expect(victimCred).not.toBeNull();
    expect(victimCred!.user.uid).toBe(attackerUid);
    expect(victimCred!.user.emailVerified).toBe(true);
    expect(victimCred!.user.providerData.map((p) => p.providerId)).toEqual(['google.com']);
    expect((await victimCred!.user.getIdTokenResult()).claims.email_verified).toBe(true);
    expect(providersOf(inPageAuth, attackerUid)).toEqual(['google.com']);

    // Attacker's prior port session cannot refresh its token after credentials were stripped.
    await expect(attackerCred.user.getIdToken(true)).rejects.toMatchObject({
      code: 'auth/user-token-expired',
    });

    // Attacker's password no longer signs in.
    await signOut(victimAuth);
    await expect(signInWithEmailAndPassword(victimAuth, victimEmail, 'attacker-pw')).rejects.toMatchObject({
      code: 'auth/invalid-credential',
    });
  });

  it('overwrites an unverified @gmail.com password account on served staged signInWithCredential', async () => {
    const { inPageAuth, connectClient } = createWorkerHarness();
    const clientAuth = connectClient();
    const victimEmail = 'served-cred-victim@gmail.com';

    const created = await createUserWithEmailAndPassword(clientAuth, victimEmail, 'attacker-pw');
    await signOut(clientAuth);

    stageSignInResult(clientAuth, {
      user: { uid: created.user.uid, email: victimEmail, emailVerified: true },
      providerId: 'google.com',
    });

    const cred = await signInWithCredential(
      clientAuth,
      GoogleAuthProvider.credential('staged-google-id-token'),
    );
    expect(cred.user.uid).toBe(created.user.uid);
    expect(cred.user.emailVerified).toBe(true);
    expect(cred.user.providerData.map((p) => p.providerId)).toEqual(['google.com']);
    expect((await cred.user.getIdTokenResult()).claims.email_verified).toBe(true);
    expect(providersOf(inPageAuth, created.user.uid)).toEqual(['google.com']);

    await signOut(clientAuth);
    await expect(signInWithEmailAndPassword(clientAuth, victimEmail, 'attacker-pw')).rejects.toMatchObject({
      code: 'auth/invalid-credential',
    });
  });

  it('overwrites an unverified @GMAIL.COM password account on auth.acceptIdentity with emailVerified: true', async () => {
    const { inPageAuth, connectRawPort } = createWorkerHarness();
    const port = connectRawPort();

    const created = await port.sendOp({
      method: 'auth.createUser',
      email: 'UpperCase@GMAIL.COM',
      password: 'attacker-pw',
    });
    expect(created.ok).toBe(true);
    const uid = (created as { ok: true; value: SerializedUserCredential }).value.user.uid;

    const accepted = await port.sendOp({
      method: 'auth.acceptIdentity',
      identity: {
        uid,
        email: 'UpperCase@GMAIL.COM',
        displayName: null,
        photoURL: null,
        customClaims: {},
        providerId: 'google.com',
        emailVerified: true,
      },
    });
    expect(accepted.ok).toBe(true);
    const signedIn = (accepted as { ok: true; value: SerializedUserCredential }).value;
    expect(signedIn.user.emailVerified).toBe(true);
    expect(signedIn.user.providerData.map((p) => p.providerId)).toEqual(['google.com']);
    expect(providersOf(inPageAuth, uid)).toEqual(['google.com']);

    const refused = await port.sendOp({
      method: 'auth.signInEmail',
      email: 'UpperCase@GMAIL.COM',
      password: 'attacker-pw',
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe('auth/invalid-credential');
  });

  it('overwrites an unverified @gmail.com password account via REST accounts:signInWithIdp with email_verified: true and revokes prior REST refresh tokens', async () => {
    const { sandbox, inPageAuth, ctx, connectClient } = createWorkerHarness();
    const clock = getClock(sandbox);
    clock.set(Date.UTC(2026, 2, 1, 14, 0, 0));
    const clientAuth = connectClient();
    const victimEmail = 'rest-idp-victim@gmail.com';

    const created = await createUserWithEmailAndPassword(clientAuth, victimEmail, 'attacker-pw');
    const attackerUid = created.user.uid;
    await signOut(clientAuth);

    const baseUrl = await startRestServer(ctx);
    const githubToken = makeUnsignedOidcJwt({
      sub: 'github-attacker-sub',
      email: victimEmail,
      email_verified: false,
    });
    const attackerRestRes = await fetch(`${baseUrl}/v1/accounts:signInWithIdp?key=demo-api-key`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        postBody: `id_token=${encodeURIComponent(githubToken)}&providerId=github.com`,
        requestUri: 'http://localhost',
      }),
    });
    expect(attackerRestRes.status).toBe(200);
    const attackerRestBody = (await attackerRestRes.json()) as { refreshToken: string };
    expect(attackerRestBody.refreshToken.length).toBeGreaterThan(0);

    clock.advance(2000);
    const idToken = makeUnsignedOidcJwt({
      sub: 'google-oidc-sub-1814',
      email: victimEmail,
      email_verified: true,
      name: 'Victim User',
    });
    const res = await fetch(`${baseUrl}/v1/accounts:signInWithIdp?key=demo-api-key`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        postBody: `id_token=${encodeURIComponent(idToken)}&providerId=google.com`,
        requestUri: 'http://localhost',
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { localId: string; emailVerified: boolean };
    expect(body.localId).toBe(attackerUid);
    expect(body.emailVerified).toBe(true);
    expect(providersOf(inPageAuth, attackerUid)).toEqual(['google.com']);

    const refreshRes = await fetch(`${baseUrl}/v1/token?key=demo-api-key`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: attackerRestBody.refreshToken,
      }),
    });
    expect(refreshRes.status).toBe(400);

    await expect(signInWithEmailAndPassword(clientAuth, victimEmail, 'attacker-pw')).rejects.toMatchObject({
      code: 'auth/invalid-credential',
    });
  });

  it('preserves explicit emailVerified: false, verified @gmail.com, non-gmail domains, and non-Google providers', async () => {
    const { inPageAuth, connectRawPort } = createWorkerHarness();
    const port = connectRawPort();

    const cases = [
      { email: 'explicit-false@gmail.com', providerId: 'google.com', emailVerified: false, preVerified: false },
      { email: 'verified-owner@gmail.com', providerId: 'google.com', emailVerified: true, preVerified: true },
      { email: 'corp@example.com', providerId: 'google.com', emailVerified: true, preVerified: false },
      { email: 'lookalike@notgmail.com', providerId: 'google.com', emailVerified: true, preVerified: false },
      { email: 'evil@gmail.com.evil.example', providerId: 'google.com', emailVerified: true, preVerified: false },
      { email: 'gh-user@gmail.com', providerId: 'github.com', emailVerified: true, preVerified: false },
    ];

    for (const tc of cases) {
      const created = await port.sendOp({
        method: 'auth.createUser',
        email: tc.email,
        password: 'keep-this-password',
      });
      expect(created.ok).toBe(true);
      const uid = (created as { ok: true; value: SerializedUserCredential }).value.user.uid;
      if (tc.preVerified) {
        authSandbox.updateUser(inPageAuth, uid, { emailVerified: true });
      }

      const accepted = await port.sendOp({
        method: 'auth.acceptIdentity',
        identity: {
          uid,
          email: tc.email,
          displayName: null,
          photoURL: null,
          customClaims: {},
          providerId: tc.providerId,
          emailVerified: tc.emailVerified,
        },
      });
      expect(accepted.ok).toBe(true);
      const signedIn = (accepted as { ok: true; value: SerializedUserCredential }).value;
      expect(signedIn.user.emailVerified).toBe(tc.preVerified);
      expect(providersOf(inPageAuth, uid)).toEqual(['password', tc.providerId]);

      const pwOk = await port.sendOp({
        method: 'auth.signInEmail',
        email: tc.email,
        password: 'keep-this-password',
      });
      expect(pwOk.ok).toBe(true);
    }
  });
});
