/**
 * Served & SharedWorker-plane Auth TOTP MFA integration tests (#157):
 * - Enrolling TOTP via `multiFactor(user)`, `TotpMultiFactorGenerator`, and `TotpSecret`
 * - Rejecting sign-in with `auth/multi-factor-auth-required` + `MultiFactorError.customData.operationType`
 * - Completing sign-in via `getMultiFactorResolver(auth, err).resolveSignIn(...)`
 * - Preserving `signInSecondFactor: 'totp'` on `getIdTokenResult(user)` across the worker port
 * - Reauthenticating via MFA (`operationType: 'reauthenticate'`) and unenrolling
 */
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'bun:test';
import { deleteApp, type FirebaseApp } from 'pyric/app';
import { createAppForSandbox } from 'pyric/app/internal';
import {
  EmailAuthProvider,
  FactorId,
  OperationType,
  getAuth as ipGetAuth,
  sandbox as ipSandbox,
  type MultiFactorError,
} from 'pyric/auth';
import { generateTotpCode } from 'pyric/auth/internal';
import { getClock } from 'pyric/sandbox/internal';
import { handleMessage, type HostCtx, type PortLike } from '../../../src/serve/worker/host.js';
import type { InboundMessage, OutboundMessage } from '../../../src/serve/worker/protocol.js';
import { makeHostCtx, portPair, until, type FakePort } from './integration-support.js';
import { restoreSharedWorker } from './oracle-captures/support.ts';

let activeHostCtx: HostCtx | null = null;
let appSeq = 0;

function installWorkerBridge(ctx: HostCtx): void {
  activeHostCtx = ctx;
  (globalThis as { SharedWorker?: unknown }).SharedWorker = class {
    port: FakePort;
    addEventListener() {}
    constructor(_url: unknown, _opts: unknown) {
      const targetCtx = activeHostCtx ?? ctx;
      const { a: clientPort, b: hostPort } = portPair();
      const hostPortLike: PortLike = {
        postMessage: (message: OutboundMessage) => hostPort.postMessage(message),
      };
      hostPort.onmessage = (event) => {
        void handleMessage(targetCtx, hostPortLike, event.data as InboundMessage);
      };
      this.port = clientPort;
    }
  };
}

function nextApp(ctx: HostCtx, label: string): FirebaseApp {
  appSeq += 1;
  return createAppForSandbox(
    ctx.sandbox,
    { projectId: 'demo-auth-totp-mfa', apiKey: 'demo-key' },
    `served-totp-${label}-${appSeq}`,
  );
}

describe('Served & SharedWorker TOTP MFA', () => {
  restoreSharedWorker();

  it('supports enrollment, MFA sign-in challenge, resolver completion, reauth, and unenroll over SharedWorker', async () => {
    const ctx = await makeHostCtx();
    installWorkerBridge(ctx);
    const servedAuth = await import('../../../src/serve/entries/auth.js');
    const app = nextApp(ctx, 'roundtrip');
    const hostAuth = ipGetAuth(ctx.sandbox);
    ipSandbox.seedUsers(hostAuth, [
      { uid: 'worker-mfa-uid', email: 'worker-mfa@example.com', password: 'password123', emailVerified: true },
    ]);
    const clock = getClock(ctx.sandbox);

    try {
      const auth = servedAuth.getAuth(app);
      const cred = await servedAuth.signInWithEmailAndPassword(auth, 'worker-mfa@example.com', 'password123');
      await until(() => auth.currentUser?.uid === 'worker-mfa-uid');

      expect(servedAuth.multiFactor(cred.user).enrolledFactors).toEqual([]);
      const mfSession = await servedAuth.multiFactor(cred.user).getSession();
      const secret = await servedAuth.TotpMultiFactorGenerator.generateSecret(mfSession);
      expect(secret).toBeInstanceOf(servedAuth.TotpSecret);
      expect(secret.hashingAlgorithm).toBe('SHA1');
      expect(secret.codeLength).toBe(6);
      expect(secret.codeIntervalSeconds).toBe(30);
      expect(secret.generateQrCodeUrl()).toContain(`otpauth://totp/`);

      // Invalid OTP rejected before enrollment
      await expect(
        servedAuth.multiFactor(cred.user).enroll(
          servedAuth.TotpMultiFactorGenerator.assertionForEnrollment(secret, '000000'),
        ),
      ).rejects.toMatchObject({ code: 'auth/invalid-verification-code' });

      // Valid OTP enrolls factor and updates ClientUser.enrolledFactors
      const enrollOtp = await generateTotpCode(secret.secretKey, clock.now());
      await servedAuth.multiFactor(cred.user).enroll(
        servedAuth.TotpMultiFactorGenerator.assertionForEnrollment(secret, enrollOtp),
        'Worker Authenticator',
      );
      const factors = servedAuth.multiFactor(cred.user).enrolledFactors;
      expect(factors).toHaveLength(1);
      expect(factors[0]).toMatchObject({
        displayName: 'Worker Authenticator',
        factorId: FactorId.TOTP,
      });
      const factorUid = factors[0]!.uid;

      // Sign out and verify sign-in raises auth/multi-factor-auth-required with customData
      await servedAuth.signOut(auth);
      await until(() => auth.currentUser === null);

      let caught: unknown;
      try {
        await servedAuth.signInWithEmailAndPassword(auth, 'worker-mfa@example.com', 'password123');
      } catch (e) {
        caught = e;
      }
      expect(caught).toMatchObject({
        code: 'auth/multi-factor-auth-required',
        customData: { operationType: OperationType.SIGN_IN },
      });
      expect(auth.currentUser).toBeNull();

      const resolver = servedAuth.getMultiFactorResolver(auth, caught as MultiFactorError);
      expect(resolver.hints).toHaveLength(1);
      expect(resolver.hints[0]!.uid).toBe(factorUid);

      // Wrong code leaves challenge active for retry
      await expect(
        resolver.resolveSignIn(
          servedAuth.TotpMultiFactorGenerator.assertionForSignIn(factorUid, '999999'),
        ),
      ).rejects.toMatchObject({ code: 'auth/invalid-verification-code' });

      // Valid +30s skew code completes sign-in and sets signInSecondFactor: 'totp'
      const signInOtp = await generateTotpCode(secret.secretKey, clock.now() + 30_000);
      const resolvedCred = await resolver.resolveSignIn(
        servedAuth.TotpMultiFactorGenerator.assertionForSignIn(factorUid, signInOtp),
      );
      expect(resolvedCred.user.uid).toBe('worker-mfa-uid');
      expect(servedAuth.multiFactor(resolvedCred.user).enrolledFactors).toHaveLength(1);
      await until(() => auth.currentUser?.uid === 'worker-mfa-uid');

      const tokenRes = await servedAuth.getIdTokenResult(resolvedCred.user);
      expect(tokenRes.signInSecondFactor).toBe('totp');
      expect((tokenRes.claims.firebase as Record<string, unknown>).sign_in_second_factor).toBe('totp');

      // Reauthenticate triggers MFA challenge with operationType 'reauthenticate'
      clock.advance(6 * 60 * 1000);
      let reauthErr: unknown;
      try {
        await servedAuth.reauthenticateWithCredential(
          resolvedCred.user,
          EmailAuthProvider.credential('worker-mfa@example.com', 'password123'),
        );
      } catch (e) {
        reauthErr = e;
      }
      expect(reauthErr).toMatchObject({
        code: 'auth/multi-factor-auth-required',
        customData: { operationType: OperationType.REAUTHENTICATE },
      });
      const reauthResolver = servedAuth.getMultiFactorResolver(auth, reauthErr as MultiFactorError);
      const reauthOtp = await generateTotpCode(secret.secretKey, clock.now());
      const reauthCred = await reauthResolver.resolveSignIn(
        servedAuth.TotpMultiFactorGenerator.assertionForSignIn(factorUid, reauthOtp),
      );
      expect(reauthCred.operationType).toBe(OperationType.REAUTHENTICATE);

      // Unenroll succeeds after MFA reauth, and next sign-in requires no MFA
      await servedAuth.multiFactor(resolvedCred.user).unenroll(factorUid);
      expect(servedAuth.multiFactor(resolvedCred.user).enrolledFactors).toEqual([]);
      await servedAuth.signOut(auth);
      await until(() => auth.currentUser === null);

      const plainCred = await servedAuth.signInWithEmailAndPassword(auth, 'worker-mfa@example.com', 'password123');
      expect((await servedAuth.getIdTokenResult(plainCred.user)).signInSecondFactor).toBeNull();
    } finally {
      await deleteApp(app);
    }
  });

  it('keeps new OIDC JWT sign-ins side-effect-free before MFA enrollment and challenges after enrollment', async () => {
    const ctx = await makeHostCtx();
    const clock = getClock(ctx.sandbox);
    const b64u = (obj: Record<string, unknown>) =>
      Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
    const oidcJwt = `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u({
      sub: 'oidc-mfa-uid',
      email: 'oidc-mfa@example.com',
      email_verified: true,
      name: 'OIDC User',
    })}.`;

    const replies: OutboundMessage[] = [];
    const port: PortLike = { postMessage: (msg) => replies.push(msg) };
    const sendOp = async (op: Record<string, unknown>) => {
      const id = `op-${replies.length + 1}`;
      await handleMessage(ctx, port, { t: 'op', id, ...op } as unknown as InboundMessage);
      return replies.find((m) => m.t === 'res' && m.id === id) as
        | { t: 'res'; id: string; ok: true; value: Record<string, unknown> }
        | { t: 'res'; id: string; ok: false; error: { code?: string; customData?: Record<string, unknown> } };
    };

    // First sign-in with OIDC JWT must not pre-create the user during MFA precheck.
    const first = await sendOp({
      method: 'auth.signInWithCredential',
      credential: { providerId: 'google.com', signInMethod: 'google.com', idToken: oidcJwt },
      tenantId: null,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect((first.value.additionalUserInfo as { isNewUser?: boolean })?.isNewUser).toBe(true);

    // Enroll TOTP on the OIDC user, then sign out.
    const start = await sendOp({ method: 'auth.mfaStartTotpEnrollment', uid: 'oidc-mfa-uid' });
    expect(start.ok).toBe(true);
    if (!start.ok) return;
    const init = start.value as { sessionInfo: string; secretKey: string };
    const enrollCode = await generateTotpCode(init.secretKey, clock.now());
    const enrolled = await sendOp({
      method: 'auth.mfaEnrollTotp',
      uid: 'oidc-mfa-uid',
      sessionInfo: init.sessionInfo,
      verificationCode: enrollCode,
      displayName: 'OIDC Totp',
    });
    expect(enrolled.ok).toBe(true);
    expect((await sendOp({ method: 'auth.signOut' })).ok).toBe(true);

    // Subsequent OIDC JWT sign-in must raise auth/multi-factor-auth-required.
    const challenged = await sendOp({
      method: 'auth.signInWithCredential',
      credential: { providerId: 'google.com', signInMethod: 'google.com', idToken: oidcJwt },
      tenantId: null,
    });
    expect(challenged.ok).toBe(false);
    if (challenged.ok) return;
    expect(challenged.error.code).toBe('auth/multi-factor-auth-required');
    const serverResp = challenged.error.customData?._serverResponse as {
      mfaPendingCredential: string;
      mfaInfo: Array<{ mfaEnrollmentId: string }>;
    };
    const signInCode = await generateTotpCode(init.secretKey, clock.now());
    const resolved = await sendOp({
      method: 'auth.mfaResolveSignIn',
      mfaPendingCredential: serverResp.mfaPendingCredential,
      mfaEnrollmentId: serverResp.mfaInfo[0]!.mfaEnrollmentId,
      verificationCode: signInCode,
    });
    expect(resolved.ok).toBe(true);
  });
});
