import { describe, expect, it } from 'bun:test';
import { initializeSandbox, getClock } from 'pyric/sandbox';
import { getFirestore, doc, setDoc } from 'pyric/firestore';
import { getAdminFirestore } from 'pyric/sandbox/admin-firestore';
import {
  EmailAuthProvider,
  FactorId,
  GoogleAuthProvider,
  OperationType,
  TotpMultiFactorGenerator,
  TotpSecret,
  getAuth,
  getIdTokenResult,
  getMultiFactorResolver,
  multiFactor,
  onAuthStateChanged,
  reauthenticateWithCredential,
  sandbox,
  sendSignInLinkToEmail,
  signInAnonymously,
  signInWithCredential,
  signInWithEmailAndPassword,
  signInWithEmailLink,
  signInWithPopup,
  signOut,
  type MultiFactorError,
} from 'pyric/auth';
import { generateTotpCode } from 'pyric/auth/internal';

function setupVerifiedUser(email = 'mfa@example.com', password = 'password123') {
  const sb = initializeSandbox();
  const auth = getAuth(sb);
  sandbox.seedUsers(auth, [
    { uid: 'u-mfa', email, password, emailVerified: true },
  ]);
  return { sb, auth, clock: getClock(sb) };
}

describe('RFC 6238 WebCrypto TOTP & MFA lifecycle', () => {
  it('computes RFC 6238 SHA-1 test vector deterministically via WebCrypto', async () => {
    // RFC 6238 Appendix B test secret ASCII "12345678901234567890" -> Base32 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
    const rfcSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    expect(await generateTotpCode(rfcSecret, 59 * 1000, 30, 6)).toBe('287082');
    expect(await generateTotpCode(rfcSecret, 1111111109 * 1000, 30, 6)).toBe('081804');
    expect(await generateTotpCode(rfcSecret, 1234567890 * 1000, 30, 6)).toBe('005924');
    expect(TotpMultiFactorGenerator.FACTOR_ID).toBe(FactorId.TOTP);
  });

  it('enrolls TOTP, validates QR URI + clock skew, challenges sign-in, and sets signInSecondFactor', async () => {
    const { sb, auth, clock } = setupVerifiedUser();
    const adminDb = getAdminFirestore(sb.withAuth(null));
    adminDb.setRules(`
      rules_version = '2';
      service cloud.firestore {
        match /databases/{database}/documents {
          match /mfaOnly/{id} {
            allow write: if request.auth != null && request.auth.token.firebase.sign_in_second_factor == 'totp';
          }
        }
      }
    `);

    const cred = await signInWithEmailAndPassword(auth, 'mfa@example.com', 'password123');
    expect((await getIdTokenResult(cred.user)).signInSecondFactor).toBeNull();
    expect(multiFactor(cred.user).enrolledFactors).toEqual([]);

    const mfSession = await multiFactor(cred.user).getSession();
    const secret = await TotpMultiFactorGenerator.generateSecret(mfSession);
    expect(secret).toBeInstanceOf(TotpSecret);
    expect(secret.hashingAlgorithm).toBe('SHA1');
    expect(secret.codeLength).toBe(6);
    expect(secret.codeIntervalSeconds).toBe(30);
    expect(secret.secretKey.length).toBeGreaterThanOrEqual(16);
    expect(Number.isFinite(Date.parse(secret.enrollmentCompletionDeadline))).toBe(true);

    expect(secret.generateQrCodeUrl()).toBe(
      `otpauth://totp/[DEFAULT]:mfa@example.com?secret=${secret.secretKey}&issuer=[DEFAULT]&algorithm=SHA1&digits=6`,
    );
    expect(secret.generateQrCodeUrl('alice@acme.test', 'AcmeApp')).toBe(
      `otpauth://totp/AcmeApp:alice@acme.test?secret=${secret.secretKey}&issuer=AcmeApp&algorithm=SHA1&digits=6`,
    );

    // Rejects missing / invalid verification codes
    await expect(
      multiFactor(cred.user).enroll(TotpMultiFactorGenerator.assertionForEnrollment(secret, '')),
    ).rejects.toMatchObject({ code: 'auth/missing-verification-code' });
    await expect(
      multiFactor(cred.user).enroll(TotpMultiFactorGenerator.assertionForEnrollment(secret, '000000')),
    ).rejects.toMatchObject({ code: 'auth/invalid-verification-code' });

    // Clock skew +/- 1 window (30s) succeeds; enrolls factor
    const skewPrevCode = await generateTotpCode(secret.secretKey, clock.now() - 30_000);
    await multiFactor(cred.user).enroll(
      TotpMultiFactorGenerator.assertionForEnrollment(secret, skewPrevCode),
      'Authenticator App',
    );

    const enrolled = multiFactor(cred.user).enrolledFactors;
    expect(enrolled).toHaveLength(1);
    expect(enrolled[0]).toMatchObject({
      displayName: 'Authenticator App',
      factorId: FactorId.TOTP,
    });
    expect(enrolled[0]!.uid.length).toBeGreaterThan(0);

    // Sign out and attempt sign-in
    await signOut(auth);
    const states: Array<string | null> = [];
    const unsub = onAuthStateChanged(auth, (u) => states.push(u?.uid ?? null));
    await Promise.resolve();

    // Bad password still throws invalid-credential instead of MFA challenge
    await expect(
      signInWithEmailAndPassword(auth, 'mfa@example.com', 'wrongpass'),
    ).rejects.toMatchObject({ code: 'auth/invalid-credential' });

    let caught: unknown;
    try {
      await signInWithEmailAndPassword(auth, 'mfa@example.com', 'password123');
    } catch (e) {
      caught = e;
    }
    expect(caught).toMatchObject({
      code: 'auth/multi-factor-auth-required',
      customData: { operationType: OperationType.SIGN_IN },
    });
    expect(auth.currentUser).toBeNull();
    expect(states).toEqual([null]);

    const resolver = getMultiFactorResolver(auth, caught as MultiFactorError);
    expect(resolver.hints).toHaveLength(1);
    const factorUid = resolver.hints[0]!.uid;

    // Wrong code or wrong enrollmentId does not consume the pending challenge
    await expect(
      resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(factorUid, '999999')),
    ).rejects.toMatchObject({ code: 'auth/invalid-verification-code' });
    await expect(
      resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn('missing-id', '123456')),
    ).rejects.toMatchObject({ code: 'auth/multi-factor-info-not-found' });

    // Out-of-window code (+60s) fails
    const staleCode = await generateTotpCode(secret.secretKey, clock.now() + 60_000);
    await expect(
      resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(factorUid, staleCode)),
    ).rejects.toMatchObject({ code: 'auth/invalid-verification-code' });

    // +30s clock-skew code resolves sign-in
    const skewNextCode = await generateTotpCode(secret.secretKey, clock.now() + 30_000);
    const mfaCred = await resolver.resolveSignIn(
      TotpMultiFactorGenerator.assertionForSignIn(factorUid, skewNextCode),
    );
    expect(mfaCred.operationType).toBe(OperationType.SIGN_IN);
    expect(mfaCred.user.uid).toBe('u-mfa');
    expect(auth.currentUser?.uid).toBe('u-mfa');
    expect(states).toEqual([null, 'u-mfa']);

    const tokenRes = await getIdTokenResult(mfaCred.user);
    expect(tokenRes.signInSecondFactor).toBe('totp');
    expect((tokenRes.claims.firebase as Record<string, unknown>).sign_in_second_factor).toBe('totp');

    // Rules see firebase.sign_in_second_factor == 'totp'
    const db = getFirestore(sb);
    await setDoc(doc(db, 'mfaOnly/doc1'), { ok: true });
    unsub();
  });

  it('enforces email verification, anonymous block, recent login, factor limit, and expiry', async () => {
    const sb = initializeSandbox();
    const auth = getAuth(sb);
    const clock = getClock(sb);
    sandbox.seedUsers(auth, [
      { uid: 'u-unverified', email: 'unverified@example.com', password: 'password123', emailVerified: false },
      { uid: 'u-verified', email: 'verified@example.com', password: 'password123', emailVerified: true },
    ]);

    // Unverified email refused
    const unverified = await signInWithEmailAndPassword(auth, 'unverified@example.com', 'password123');
    const unverifiedSession = await multiFactor(unverified.user).getSession();
    await expect(TotpMultiFactorGenerator.generateSecret(unverifiedSession)).rejects.toMatchObject({
      code: 'auth/unverified-email',
    });

    // Anonymous user refused
    const anon = await signInAnonymously(auth);
    const anonSession = await multiFactor(anon.user).getSession();
    await expect(TotpMultiFactorGenerator.generateSecret(anonSession)).rejects.toMatchObject({
      code: 'auth/operation-not-allowed',
    });

    // Verified user: test recent-login gate & expiry & 5-factor cap
    const verified = await signInWithEmailAndPassword(auth, 'verified@example.com', 'password123');
    const session = await multiFactor(verified.user).getSession();
    const secret = await TotpMultiFactorGenerator.generateSecret(session);

    // Advance past 5-min recent-login gate -> requires-recent-login
    clock.advance(6 * 60 * 1000);
    const staleEnrollCode = await generateTotpCode(secret.secretKey, clock.now());
    await expect(
      multiFactor(verified.user).enroll(TotpMultiFactorGenerator.assertionForEnrollment(secret, staleEnrollCode)),
    ).rejects.toMatchObject({ code: 'auth/requires-recent-login' });

    // Reauthenticate at t=14m so auth_time is fresh, then advance past 15m secret deadline -> code-expired
    clock.advance(8 * 60 * 1000);
    await reauthenticateWithCredential(
      verified.user,
      EmailAuthProvider.credential('verified@example.com', 'password123'),
    );
    clock.advance(2 * 60 * 1000);
    const expiredCode = await generateTotpCode(secret.secretKey, clock.now());
    await expect(
      multiFactor(verified.user).enroll(TotpMultiFactorGenerator.assertionForEnrollment(secret, expiredCode)),
    ).rejects.toMatchObject({ code: 'auth/code-expired' });

    // Re-sign-in and test 5-factor limit
    const fresh = await signInWithEmailAndPassword(auth, 'verified@example.com', 'password123');
    for (let i = 0; i < 5; i += 1) {
      const s = await multiFactor(fresh.user).getSession();
      const totpSecret = await TotpMultiFactorGenerator.generateSecret(s);
      const otp = await generateTotpCode(totpSecret.secretKey, clock.now());
      await multiFactor(fresh.user).enroll(
        TotpMultiFactorGenerator.assertionForEnrollment(totpSecret, otp),
        `Device ${i + 1}`,
      );
    }
    expect(multiFactor(fresh.user).enrolledFactors).toHaveLength(5);
    const s6 = await multiFactor(fresh.user).getSession();
    await expect(TotpMultiFactorGenerator.generateSecret(s6)).rejects.toMatchObject({
      code: 'auth/maximum-second-factor-count-exceeded',
    });
  });

  it('challenges popup, credential, email-link, and reauthenticate flows and allows unenroll', async () => {
    const { auth, clock } = setupVerifiedUser('multi@example.com', 'password123');
    sandbox.setAuthProviderConfig(auth, 'google.com', true);
    const cred = await signInWithEmailAndPassword(auth, 'multi@example.com', 'password123');
    const session = await multiFactor(cred.user).getSession();
    const secret = await TotpMultiFactorGenerator.generateSecret(session);
    await multiFactor(cred.user).enroll(
      TotpMultiFactorGenerator.assertionForEnrollment(secret, await generateTotpCode(secret.secretKey, clock.now())),
      'Primary',
    );
    const factorUid = multiFactor(cred.user).enrolledFactors[0]!.uid;

    // Reauthenticate triggers MFA with operationType 'reauthenticate'
    clock.advance(6 * 60 * 1000);
    await expect(
      multiFactor(cred.user).unenroll(factorUid),
    ).rejects.toMatchObject({ code: 'auth/requires-recent-login' });

    let reauthErr: unknown;
    try {
      await reauthenticateWithCredential(
        cred.user,
        EmailAuthProvider.credential('multi@example.com', 'password123'),
      );
    } catch (e) {
      reauthErr = e;
    }
    expect(reauthErr).toMatchObject({
      code: 'auth/multi-factor-auth-required',
      customData: { operationType: OperationType.REAUTHENTICATE },
    });
    const reauthResolver = getMultiFactorResolver(auth, reauthErr as MultiFactorError);
    const reauthResult = await reauthResolver.resolveSignIn(
      TotpMultiFactorGenerator.assertionForSignIn(factorUid, await generateTotpCode(secret.secretKey, clock.now())),
    );
    expect(reauthResult.operationType).toBe(OperationType.REAUTHENTICATE);

    // Unenroll succeeds after MFA reauthentication
    await multiFactor(cred.user).unenroll(factorUid);
    expect(multiFactor(cred.user).enrolledFactors).toEqual([]);

    // Re-enroll to test popup & email-link MFA challenges
    const s2 = await multiFactor(cred.user).getSession();
    const secret2 = await TotpMultiFactorGenerator.generateSecret(s2);
    await multiFactor(cred.user).enroll(
      TotpMultiFactorGenerator.assertionForEnrollment(secret2, await generateTotpCode(secret2.secretKey, clock.now())),
    );
    const factor2Uid = multiFactor(cred.user).enrolledFactors[0]!.uid;
    await signOut(auth);

    // Popup sign-in triggers MFA challenge
    sandbox.mockSignInResult(auth, {
      user: cred.user,
      providerId: 'google.com',
      operationType: 'signIn',
    });
    let popupErr: unknown;
    try {
      await signInWithPopup(auth, new GoogleAuthProvider());
    } catch (e) {
      popupErr = e;
    }
    expect(popupErr).toMatchObject({ code: 'auth/multi-factor-auth-required' });
    const popupResolver = getMultiFactorResolver(auth, popupErr as MultiFactorError);
    await popupResolver.resolveSignIn(
      TotpMultiFactorGenerator.assertionForSignIn(factor2Uid, await generateTotpCode(secret2.secretKey, clock.now())),
    );
    expect(auth.currentUser?.uid).toBe('u-mfa');

    await signOut(auth);

    // Email-link sign-in triggers MFA challenge
    await sendSignInLinkToEmail(auth, 'multi@example.com', {
      url: 'https://example.com/finish',
      handleCodeInApp: true,
    });
    const mail = sandbox.takeAuthMail(auth, 'multi@example.com');
    expect(mail).not.toBeNull();
    let linkErr: unknown;
    try {
      await signInWithEmailLink(auth, 'multi@example.com', mail!.link);
    } catch (e) {
      linkErr = e;
    }
    expect(linkErr).toMatchObject({ code: 'auth/multi-factor-auth-required' });

    // Credential sign-in also triggers MFA challenge
    let credErr: unknown;
    try {
      await signInWithCredential(auth, EmailAuthProvider.credential('multi@example.com', 'password123'));
    } catch (e) {
      credErr = e;
    }
    expect(credErr).toMatchObject({ code: 'auth/multi-factor-auth-required' });
    const credResolver = getMultiFactorResolver(auth, credErr as MultiFactorError);
    const finalCred = await credResolver.resolveSignIn(
      TotpMultiFactorGenerator.assertionForSignIn(factor2Uid, await generateTotpCode(secret2.secretKey, clock.now())),
    );
    expect(finalCred.user.uid).toBe('u-mfa');

    // Unenroll by MultiFactorInfo object, then sign in without MFA and verify signInSecondFactor resets to null
    await multiFactor(finalCred.user).unenroll(multiFactor(finalCred.user).enrolledFactors[0]!);
    await signOut(auth);
    const plainCred = await signInWithEmailAndPassword(auth, 'multi@example.com', 'password123');
    expect((await getIdTokenResult(plainCred.user)).signInSecondFactor).toBeNull();
  });
});
