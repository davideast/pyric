import { describe, expect, it } from 'bun:test';
import { FirebaseError } from 'pyric/app';
import { getClock, initializeSandbox } from 'pyric/sandbox';
import {
  AuthCredential,
  getAdditionalUserInfo,
  getAuth,
  PhoneAuthCredential,
  PhoneAuthProvider,
  RecaptchaVerifier,
  sandbox as authSandbox,
  signInWithCredential,
  signInWithPhoneNumber,
  type ApplicationVerifier,
} from 'pyric/auth';
import { setAuthBlockingHooks } from 'pyric/auth/internal';

function expectAuthErrorCode(err: unknown, expectedCode: string): void {
  expect(err).toBeInstanceOf(FirebaseError);
  expect((err as FirebaseError).code).toBe(expectedCode);
}

describe('RecaptchaVerifier + Phone Auth sandbox flow', () => {
  it('RecaptchaVerifier works cleanly in headless JS runtimes and cleans up on clear()', async () => {
    const auth = getAuth(initializeSandbox());
    const callbacks: string[] = [];
    const verifier = new RecaptchaVerifier(auth, 'recaptcha-container', {
      callback: (token) => {
        callbacks.push(token);
      },
    });
    expect(verifier.type).toBe('recaptcha');

    const widgetA = await verifier.render();
    const widgetB = await verifier.render();
    expect(typeof widgetA).toBe('number');
    expect(widgetB).toBe(widgetA);

    const token = await verifier.verify();
    expect(typeof token).toBe('string');
    expect(token.length).toBeGreaterThan(0);
    expect(callbacks).toEqual([token]);

    verifier.clear();
    await expect(verifier.verify()).rejects.toMatchObject({ code: 'auth/internal-error' });
    await expect(verifier.render()).rejects.toMatchObject({ code: 'auth/internal-error' });
  });

  it('RecaptchaVerifier validates DOM containers when globalThis.document is present', async () => {
    const auth = getAuth(initializeSandbox());
    const appended: unknown[] = [];
    const removed: unknown[] = [];
    const emptyElement = {
      hasChildNodes: () => appended.length > 0,
      appendChild: (node: unknown) => {
        appended.push(node);
        return node;
      },
      removeChild: (node: unknown) => {
        removed.push(node);
        const idx = appended.indexOf(node);
        if (idx >= 0) appended.splice(idx, 1);
        return node;
      },
      ownerDocument: {
        createElement: (_tag: string) => ({
          attrs: new Map<string, string>(),
          setAttribute(k: string, v: string) {
            this.attrs.set(k, v);
          },
        }),
      },
    };
    const busyElement = { hasChildNodes: () => true };
    const prevDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      getElementById: (id: string) => {
        if (id === 'empty-box') return emptyElement;
        if (id === 'busy-box') return busyElement;
        return null;
      },
    };
    try {
      expect(() => new RecaptchaVerifier(auth, 'missing-id')).toThrow();
      expect(() => new RecaptchaVerifier(auth, 'busy-box')).toThrow();
      expect(() => new RecaptchaVerifier(auth, '')).toThrow();
      expect(
        () => new RecaptchaVerifier(auth, 'empty-box', { sitekey: 'forbidden' }),
      ).toThrow();

      // Invisible reCAPTCHA allows non-empty containers.
      const invisible = new RecaptchaVerifier(auth, 'busy-box', { size: 'invisible' });
      expect(invisible.type).toBe('recaptcha');

      // Visible reCAPTCHA mounts and unmounts its node on render/clear.
      const visible = new RecaptchaVerifier(auth, 'empty-box');
      await visible.render();
      expect(appended).toHaveLength(1);
      visible.clear();
      expect(removed).toHaveLength(1);
      expect(appended).toHaveLength(0);
    } finally {
      if (prevDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = prevDocument;
      }
    }
  });

  it('signInWithPhoneNumber delivers OTP via SMS outbox, confirms, and re-signs in', async () => {
    const sb = initializeSandbox();
    const auth = getAuth(sb);
    const verifier = new RecaptchaVerifier(auth, 'recaptcha-container');

    const confirmation = await signInWithPhoneNumber(auth, '+15550101234', verifier);
    expect(typeof confirmation.verificationId).toBe('string');
    expect(confirmation.verificationId.length).toBeGreaterThan(0);

    const sms = authSandbox.takeAuthSms(auth, '+15550101234');
    expect(sms).not.toBeNull();
    expect(sms?.verificationId).toBe(confirmation.verificationId);
    expect(authSandbox.takeAuthSms(auth, '+15550101234')).toBeNull();

    // Wrong code rejects without consuming verification session.
    try {
      await confirmation.confirm('000000');
      throw new Error('expected invalid code error');
    } catch (err) {
      expectAuthErrorCode(err, 'auth/invalid-verification-code');
    }

    const firstSignIn = await confirmation.confirm(sms!.code);
    expect(firstSignIn.user.phoneNumber).toBe('+15550101234');
    expect(firstSignIn.providerId).toBe('phone');
    expect(firstSignIn.user.providerData.map((p) => p.providerId)).toEqual(['phone']);
    expect(getAdditionalUserInfo(firstSignIn)?.isNewUser).toBe(true);

    // Consuming a verification session twice fails as expired.
    try {
      await confirmation.confirm(sms!.code);
      throw new Error('expected code-expired on reuse');
    } catch (err) {
      expectAuthErrorCode(err, 'auth/code-expired');
    }

    // Subsequent verification resolves the same UID and sets isNewUser: false.
    const secondConfirmation = await signInWithPhoneNumber(auth, '+15550101234', verifier);
    const secondSms = authSandbox.takeAuthSms(auth, '+15550101234');
    const secondSignIn = await secondConfirmation.confirm(secondSms!.code);
    expect(secondSignIn.user.uid).toBe(firstSignIn.user.uid);
    expect(getAdditionalUserInfo(secondSignIn)?.isNewUser).toBe(false);
  });

  it('supports emulator-style test phone numbers without enqueueing SMS outbox', async () => {
    const auth = getAuth(initializeSandbox());
    const verifier = new RecaptchaVerifier(auth, 'recaptcha-container');

    authSandbox.setTestPhoneNumber(auth, '+15550109999', '654321');
    expect(authSandbox.listTestPhoneNumbers(auth)).toEqual([
      { phoneNumber: '+15550109999', verificationCode: '654321' },
    ]);

    const confirmation = await signInWithPhoneNumber(auth, '+15550109999', verifier);
    expect(authSandbox.takeAuthSms(auth)).toBeNull();

    const userCred = await confirmation.confirm('654321');
    expect(userCred.user.phoneNumber).toBe('+15550109999');

    expect(authSandbox.removeTestPhoneNumber(auth, '+15550109999')).toBe(true);
    expect(authSandbox.listTestPhoneNumbers(auth)).toEqual([]);

    authSandbox.setTestPhoneNumber(auth, '+15550108888', '111222');
    authSandbox.clearTestPhoneNumbers(auth);
    expect(authSandbox.listTestPhoneNumbers(auth)).toEqual([]);
  });

  it('supports PhoneAuthProvider + PhoneAuthCredential serialization and signInWithCredential', async () => {
    const auth = getAuth(initializeSandbox());
    const provider = new PhoneAuthProvider(auth);
    expect(provider.providerId).toBe('phone');
    expect(PhoneAuthProvider.PROVIDER_ID).toBe('phone');
    expect(PhoneAuthProvider.PHONE_SIGN_IN_METHOD).toBe('phone');

    auth.settings!.appVerificationDisabledForTesting = true;
    const verificationId = await provider.verifyPhoneNumber('+15550102222');
    const sms = authSandbox.takeAuthSms(auth, '+15550102222');
    expect(sms?.verificationId).toBe(verificationId);

    const cred = PhoneAuthProvider.credential(verificationId, sms!.code);
    expect(cred).toBeInstanceOf(PhoneAuthCredential);
    expect(cred.providerId).toBe('phone');
    expect(cred.signInMethod).toBe('phone');
    expect(Object.keys(cred)).toEqual(['providerId', 'signInMethod']);

    const roundTripped = PhoneAuthCredential.fromJSON(cred.toJSON() as Record<string, unknown>);
    expect(roundTripped).toBeInstanceOf(PhoneAuthCredential);
    expect(AuthCredential.fromJSON(cred.toJSON() as Record<string, unknown>)).toBeInstanceOf(
      PhoneAuthCredential,
    );

    const result = await signInWithCredential(auth, roundTripped!);
    expect(result.user.phoneNumber).toBe('+15550102222');
    expect(PhoneAuthProvider.credentialFromResult(result)).toBeNull();
  });

  it('enforces auth/code-expired via mockPhoneVerificationCode and sandbox clock expiry', async () => {
    const sb = initializeSandbox();
    const auth = getAuth(sb);
    const verifier = new RecaptchaVerifier(auth, 'recaptcha-container');

    authSandbox.mockPhoneVerificationCode(auth, 'vid-expired', {
      phoneNumber: '+15550103333',
      code: '999888',
      expired: true,
    });
    const expiredCred = PhoneAuthProvider.credential('vid-expired', '999888');
    await expect(signInWithCredential(auth, expiredCred)).rejects.toMatchObject({
      code: 'auth/code-expired',
    });

    const confirmation = await signInWithPhoneNumber(auth, '+15550104444', verifier);
    const sms = authSandbox.takeAuthSms(auth, '+15550104444');
    getClock(sb).advance(20 * 60 * 1000);
    await expect(confirmation.confirm(sms!.code)).rejects.toMatchObject({
      code: 'auth/code-expired',
    });
  });

  it('enforces phone validation, verifier checks, provider config, and unknown verificationId errors', async () => {
    const auth = getAuth(initializeSandbox());
    const verifier = new RecaptchaVerifier(auth, 'recaptcha-container');

    await expect(signInWithPhoneNumber(auth, '', verifier)).rejects.toMatchObject({
      code: 'auth/missing-phone-number',
    });
    await expect(signInWithPhoneNumber(auth, '555-1234', verifier)).rejects.toMatchObject({
      code: 'auth/invalid-phone-number',
    });
    await expect(signInWithPhoneNumber(auth, '+15550105555')).rejects.toMatchObject({
      code: 'auth/missing-app-credential',
    });
    const emptyTokenVerifier: ApplicationVerifier = {
      type: 'recaptcha',
      verify: async () => '',
    };
    await expect(
      signInWithPhoneNumber(auth, '+15550105555', emptyTokenVerifier),
    ).rejects.toMatchObject({
      code: 'auth/invalid-app-credential',
    });

    const unknownCred = PhoneAuthProvider.credential('unknown-vid', '123456');
    await expect(signInWithCredential(auth, unknownCred)).rejects.toMatchObject({
      code: 'auth/invalid-verification-id',
    });

    authSandbox.setAuthProviderConfig(auth, 'phone', false);
    await expect(signInWithPhoneNumber(auth, '+15550105555', verifier)).rejects.toMatchObject({
      code: 'auth/operation-not-allowed',
    });
    await expect(signInWithCredential(auth, unknownCred)).rejects.toMatchObject({
      code: 'auth/operation-not-allowed',
    });
  });

  it('isolates phone verification sessions by tenantId and runs blocking hooks', async () => {
    const sb = initializeSandbox();
    const auth = getAuth(sb);
    const verifier = new RecaptchaVerifier(auth, 'recaptcha-container');
    let sawSmsType: string | undefined;

    setAuthBlockingHooks(auth, {
      beforeSendSms: async (event) => {
        sawSmsType = event.smsType;
      },
      beforeCreate: async () => ({
        customClaims: { phoneCreated: true },
      }),
      beforeSignIn: async () => ({
        sessionClaims: { phoneSessionClaim: 'verified' },
      }),
    });

    auth.tenantId = 'tenant-a';
    const confirmation = await signInWithPhoneNumber(auth, '+15550106666', verifier);
    expect(sawSmsType).toBe('SIGN_IN_OR_SIGN_UP');
    const sms = authSandbox.takeAuthSms(auth, '+15550106666');

    auth.tenantId = 'tenant-b';
    await expect(confirmation.confirm(sms!.code)).rejects.toMatchObject({
      code: 'auth/tenant-id-mismatch',
    });

    auth.tenantId = 'tenant-a';
    const cred = await confirmation.confirm(sms!.code);
    expect(cred.user.tenantId).toBe('tenant-a');
    const tokenResult = await cred.user.getIdTokenResult();
    expect(tokenResult.claims['phoneCreated']).toBe(true);
    expect(tokenResult.claims['phoneSessionClaim']).toBe('verified');
  });
});
