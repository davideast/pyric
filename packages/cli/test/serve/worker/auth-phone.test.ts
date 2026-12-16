import { describe, expect, it } from 'bun:test';
import { getAuth as ipGetAuth, PhoneAuthProvider, sandbox as ipSandbox } from 'pyric/auth';
import * as client from '../../../src/serve/worker/client.js';
import * as workerPhone from '../../../src/serve/worker/client/auth-phone.js';
import { takeAuthSms } from '../../../src/serve/worker/client/auth-action-codes.js';
import { connectClientToHost, makeHostCtx } from './integration-support.js';

async function signInWithPhoneCredentialViaWorker(
  auth: client.ClientAuth,
  verificationId: string,
  verificationCode: string,
): Promise<client.ClientUserCredential> {
  const credential = PhoneAuthProvider.credential(verificationId, verificationCode);
  return await client.signInWithCredential(auth, credential as never);
}

describe('SharedWorker Phone Auth RPCs', () => {
  it('completes phone verification via SMS outbox, test phone numbers, and error codes across the worker port', async () => {
    const ctx = await makeHostCtx();
    const { db } = connectClientToHost(ctx, 'worker://phone-auth');
    const auth = client.getAuth(db);

    // SMS outbox flow with ApplicationVerifier
    const verificationId = await workerPhone.verifyWorkerPhoneNumber(auth, '+15550201111', {
      type: 'recaptcha',
      verify: async () => 'worker-recaptcha-token',
    });
    expect(typeof verificationId).toBe('string');

    const sms = await takeAuthSms(auth, '+15550201111');
    expect(sms).not.toBeNull();
    expect(sms?.verificationId).toBe(verificationId);

    // Invalid code should fail without burning verificationId.
    await expect(
      signInWithPhoneCredentialViaWorker(auth, verificationId, '000000'),
    ).rejects.toMatchObject({ code: 'auth/invalid-verification-code' });

    const signedIn = await signInWithPhoneCredentialViaWorker(auth, verificationId, sms!.code);
    expect(signedIn.user.phoneNumber).toBe('+15550201111');
    expect(signedIn.providerId).toBe('phone');
    expect(auth.currentUser?.uid).toBe(signedIn.user.uid);

    // Emulator-style test phone number via worker RPC (also skips SMS outbox).
    await auth.signOut();
    workerPhone.setWorkerTestPhoneNumber(auth, '+15550202222', '246810');
    auth.settings.appVerificationDisabledForTesting = true;
    const testVerificationId = await workerPhone.verifyWorkerPhoneNumber(auth, '+15550202222');
    expect(await takeAuthSms(auth, '+15550202222')).toBeNull();

    const testSignedIn = await signInWithPhoneCredentialViaWorker(
      auth,
      testVerificationId,
      '246810',
    );
    expect(testSignedIn.user.phoneNumber).toBe('+15550202222');

    // Mocked expired code rejects with auth/code-expired.
    workerPhone.mockWorkerPhoneVerificationCode(auth, 'worker-vid-expired', {
      phoneNumber: '+15550203333',
      code: '777777',
      expired: true,
    });
    await expect(
      signInWithPhoneCredentialViaWorker(auth, 'worker-vid-expired', '777777'),
    ).rejects.toMatchObject({ code: 'auth/code-expired' });

    // Missing verificationId / verificationCode on real PhoneAuthCredential match in-page codes.
    await expect(
      signInWithPhoneCredentialViaWorker(auth, '', '123456'),
    ).rejects.toMatchObject({ code: 'auth/missing-verification-id' });
    await expect(
      signInWithPhoneCredentialViaWorker(auth, 'non-existent-vid', ''),
    ).rejects.toMatchObject({ code: 'auth/missing-verification-code' });

    // Unknown verificationId rejects with auth/invalid-verification-id.
    await expect(
      signInWithPhoneCredentialViaWorker(auth, 'non-existent-vid', '123456'),
    ).rejects.toMatchObject({ code: 'auth/invalid-verification-id' });

    // Provider disablement rejects verification and credential sign-in with auth/operation-not-allowed.
    ipSandbox.setAuthProviderConfig(ipGetAuth(ctx.sandbox), 'phone', false);
    await expect(
      workerPhone.verifyWorkerPhoneNumber(auth, '+15550204444'),
    ).rejects.toMatchObject({ code: 'auth/operation-not-allowed' });
    await expect(
      signInWithPhoneCredentialViaWorker(auth, 'non-existent-vid', '123456'),
    ).rejects.toMatchObject({ code: 'auth/operation-not-allowed' });
  });
});
