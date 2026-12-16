/**
 * Served & SharedWorker-plane Phone MFA, phone link/reauth, and
 * initializeRecaptchaConfig integration tests (#157).
 */
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'bun:test';
import { deleteApp, type FirebaseApp } from 'pyric/app';
import { createAppForSandbox } from 'pyric/app/internal';
import {
  FactorId,
  OperationType,
  getAuth as ipGetAuth,
  sandbox as ipSandbox,
  type MultiFactorError,
  type PhoneMultiFactorInfo,
} from 'pyric/auth';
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
    { projectId: 'demo-auth-phone-mfa', apiKey: 'demo-key' },
    `served-phone-mfa-${label}-${appSeq}`,
  );
}

describe('Served & SharedWorker Phone MFA, linkWithPhoneNumber, reauthenticateWithPhoneNumber & initializeRecaptchaConfig', () => {
  restoreSharedWorker();

  it('supports initializeRecaptchaConfig, Phone MFA enrollment/sign-in/reauth/unenroll, linkWithPhoneNumber, and reauthenticateWithPhoneNumber over SharedWorker', async () => {
    const ctx = await makeHostCtx();
    installWorkerBridge(ctx);
    const servedAuth = await import('../../../src/serve/entries/auth.js');
    const app = nextApp(ctx, 'roundtrip');
    const hostAuth = ipGetAuth(ctx.sandbox);
    ipSandbox.seedUsers(hostAuth, [
      { uid: 'worker-pmfa-uid', email: 'worker-pmfa@example.com', password: 'password123', emailVerified: true },
    ]);
    const clock = getClock(ctx.sandbox);

    try {
      const auth = servedAuth.getAuth(app);
      await expect(servedAuth.initializeRecaptchaConfig(auth)).resolves.toBeUndefined();
      const verifier = new servedAuth.RecaptchaVerifier(auth, 'recaptcha-container');

      // 1. Anonymous user -> linkWithPhoneNumber upgrades in place
      const anon = await servedAuth.signInAnonymously(auth);
      const anonUid = anon.user.uid;
      await until(() => auth.currentUser?.uid === anonUid);

      const linkConf = await servedAuth.linkWithPhoneNumber(anon.user, '+15550301111', verifier);
      const linkSms = ipSandbox.takeAuthSms(hostAuth, '+15550301111');
      expect(linkSms?.verificationId).toBe(linkConf.verificationId);
      const linked = await linkConf.confirm(linkSms!.code);
      expect(linked.operationType).toBe(OperationType.LINK);
      expect(linked.user.uid).toBe(anonUid);
      expect(linked.user.isAnonymous).toBe(false);
      expect(linked.user.phoneNumber).toBe('+15550301111');
      expect(linked.user.providerData?.map((p) => p.providerId)).toEqual(['phone']);

      // Already linked phone rejects with auth/provider-already-linked
      await expect(
        servedAuth.linkWithPhoneNumber(linked.user, '+15550302222', verifier),
      ).rejects.toMatchObject({ code: 'auth/provider-already-linked' });

      // 2. reauthenticateWithPhoneNumber verifies phone match and advances authTime
      const beforeAuthTime = Date.parse((await servedAuth.getIdTokenResult(linked.user)).authTime);
      clock.advance(6 * 60 * 1000);
      const mismatchConf = await servedAuth.reauthenticateWithPhoneNumber(linked.user, '+15550302222', verifier);
      const mismatchSms = ipSandbox.takeAuthSms(hostAuth, '+15550302222');
      await expect(mismatchConf.confirm(mismatchSms!.code)).rejects.toMatchObject({
        code: 'auth/user-mismatch',
      });

      const reauthConf = await servedAuth.reauthenticateWithPhoneNumber(linked.user, '+15550301111', verifier);
      const reauthSms = ipSandbox.takeAuthSms(hostAuth, '+15550301111');
      const reauthed = await reauthConf.confirm(reauthSms!.code);
      expect(reauthed.operationType).toBe(OperationType.REAUTHENTICATE);
      expect(reauthed.providerId).toBe('phone');
      expect(Date.parse((await servedAuth.getIdTokenResult(reauthed.user)).authTime)).toBeGreaterThan(
        beforeAuthTime,
      );

      // 3. Phone MFA enrollment, challenge on sign-in, resolver completion, and unenroll
      await servedAuth.signOut(auth);
      await until(() => auth.currentUser === null);

      const cred = await servedAuth.signInWithEmailAndPassword(auth, 'worker-pmfa@example.com', 'password123');
      await until(() => auth.currentUser?.uid === 'worker-pmfa-uid');

      const mfSession = await servedAuth.multiFactor(cred.user).getSession();
      const provider = new servedAuth.PhoneAuthProvider(auth);
      const enrollVid = await provider.verifyPhoneNumber(
        { phoneNumber: '+15550309999', session: mfSession },
        verifier,
      );
      const enrollSms = ipSandbox.takeAuthSms(hostAuth, '+15550309999');
      expect(enrollSms?.smsType).toBe('MULTI_FACTOR_ENROLLMENT');

      await servedAuth.multiFactor(cred.user).enroll(
        servedAuth.PhoneMultiFactorGenerator.assertion(
          servedAuth.PhoneAuthProvider.credential(enrollVid, enrollSms!.code),
        ),
        'Worker Phone',
      );
      const factors = servedAuth.multiFactor(cred.user).enrolledFactors;
      expect(factors).toHaveLength(1);
      expect(factors[0]).toMatchObject({
        displayName: 'Worker Phone',
        factorId: FactorId.PHONE,
        phoneNumber: '+15550309999',
      });

      // Sign out and verify sign-in raises auth/multi-factor-auth-required with phoneNumber hint
      await servedAuth.signOut(auth);
      await until(() => auth.currentUser === null);

      let mfaErr: unknown;
      try {
        await servedAuth.signInWithEmailAndPassword(auth, 'worker-pmfa@example.com', 'password123');
      } catch (e) {
        mfaErr = e;
      }
      expect(mfaErr).toMatchObject({
        code: 'auth/multi-factor-auth-required',
        customData: { operationType: OperationType.SIGN_IN },
      });
      const resolver = servedAuth.getMultiFactorResolver(auth, mfaErr as MultiFactorError);
      expect((resolver.hints[0] as PhoneMultiFactorInfo).phoneNumber).toBe('+15550309999');

      const signInVid = await provider.verifyPhoneNumber(
        { multiFactorHint: resolver.hints[0], session: resolver.session },
        verifier,
      );
      const signInSms = ipSandbox.takeAuthSms(hostAuth, '+15550309999');
      expect(signInSms?.smsType).toBe('MULTI_FACTOR_SIGN_IN');

      const resolved = await resolver.resolveSignIn(
        servedAuth.PhoneMultiFactorGenerator.assertion(
          servedAuth.PhoneAuthProvider.credential(signInVid, signInSms!.code),
        ),
      );
      expect(resolved.user.uid).toBe('worker-pmfa-uid');
      await until(() => auth.currentUser?.uid === 'worker-pmfa-uid');
      const tokenRes = await servedAuth.getIdTokenResult(resolved.user);
      expect(tokenRes.signInSecondFactor).toBe('phone');

      // Unenroll phone factor
      await servedAuth.multiFactor(resolved.user).unenroll(factors[0]!.uid);
      expect(servedAuth.multiFactor(resolved.user).enrolledFactors).toEqual([]);
    } finally {
      await deleteApp(app);
    }
  });

  it('keeps phone sign-in MFA precheck strictly read-only before MFA enrollment', async () => {
    const ctx = await makeHostCtx();
    installWorkerBridge(ctx);
    const servedAuth = await import('../../../src/serve/entries/auth.js');
    const app = nextApp(ctx, 'phone-precheck-readonly');
    const hostAuth = ipGetAuth(ctx.sandbox);

    try {
      const auth = servedAuth.getAuth(app);
      auth.settings.appVerificationDisabledForTesting = true;
      const conf = await servedAuth.signInWithPhoneNumber(auth, '+15550304444');
      const sms = ipSandbox.takeAuthSms(hostAuth, '+15550304444');
      const first = await conf.confirm(sms!.code);
      expect(servedAuth.getAdditionalUserInfo(first)?.isNewUser).toBe(true);
    } finally {
      await deleteApp(app);
    }
  });
});
