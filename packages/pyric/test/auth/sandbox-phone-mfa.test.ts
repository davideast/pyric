import { describe, expect, it } from 'bun:test';
import { getClock, initializeSandbox } from 'pyric/sandbox';
import { doc, getFirestore, setDoc } from 'pyric/firestore';
import { getAdminFirestore } from 'pyric/sandbox/admin-firestore';
import {
  FactorId,
  OperationType,
  PhoneAuthProvider,
  PhoneMultiFactorGenerator,
  RecaptchaVerifier,
  TotpMultiFactorGenerator,
  getAdditionalUserInfo,
  getAuth,
  getIdTokenResult,
  getMultiFactorResolver,
  initializeRecaptchaConfig,
  linkWithPhoneNumber,
  multiFactor,
  onAuthStateChanged,
  reauthenticateWithPhoneNumber,
  sandbox,
  signInAnonymously,
  signInWithEmailAndPassword,
  signInWithPhoneNumber,
  signOut,
  type MultiFactorError,
  type PhoneMultiFactorInfo,
} from 'pyric/auth';
import { generateTotpCode, hasInitializedRecaptchaConfig, setAuthBlockingHooks } from 'pyric/auth/internal';

describe('Phone MFA, linkWithPhoneNumber, reauthenticateWithPhoneNumber & initializeRecaptchaConfig', () => {
  it('initializeRecaptchaConfig populates project reCAPTCHA state and rejects invalid handles', async () => {
    const auth = getAuth(initializeSandbox());
    expect(hasInitializedRecaptchaConfig(auth)).toBe(false);
    await expect(initializeRecaptchaConfig(auth)).resolves.toBeUndefined();
    expect(hasInitializedRecaptchaConfig(auth)).toBe(true);
    await expect(initializeRecaptchaConfig(null as never)).rejects.toMatchObject({
      code: 'auth/argument-error',
    });
  });

  it('enrolls Phone MFA, verifies MULTI_FACTOR_ENROLLMENT & MULTI_FACTOR_SIGN_IN SMS, resolves sign-in, and enforces rules', async () => {
    const sb = initializeSandbox();
    const auth = getAuth(sb);
    const adminDb = getAdminFirestore(sb.withAuth(null));
    adminDb.setRules(`
      rules_version = '2';
      service cloud.firestore {
        match /databases/{database}/documents {
          match /phoneMfaOnly/{id} {
            allow write: if request.auth != null && request.auth.token.firebase.sign_in_second_factor == 'phone';
          }
        }
      }
    `);
    sandbox.seedUsers(auth, [
      { uid: 'u-pmfa', email: 'pmfa@example.com', password: 'password123', emailVerified: true },
    ]);

    const verifier = new RecaptchaVerifier(auth, 'recaptcha-container');
    expect(PhoneMultiFactorGenerator.FACTOR_ID).toBe(FactorId.PHONE);
    expect(() => PhoneMultiFactorGenerator.assertion({} as never)).toThrow();

    const smsTypes: string[] = [];
    setAuthBlockingHooks(auth, {
      beforeSendSms: async (event) => {
        smsTypes.push(event.smsType);
      },
    });

    const cred = await signInWithEmailAndPassword(auth, 'pmfa@example.com', 'password123');
    const session = await multiFactor(cred.user).getSession();
    const provider = new PhoneAuthProvider(auth);

    const enrollVid = await provider.verifyPhoneNumber(
      { phoneNumber: '+15550101010', session },
      verifier,
    );
    expect(smsTypes).toEqual(['MULTI_FACTOR_ENROLLMENT']);
    const enrollSms = sandbox.takeAuthSms(auth, '+15550101010');
    expect(enrollSms?.verificationId).toBe(enrollVid);

    // Wrong code does not enroll
    await expect(
      multiFactor(cred.user).enroll(
        PhoneMultiFactorGenerator.assertion(PhoneAuthProvider.credential(enrollVid, '000000')),
      ),
    ).rejects.toMatchObject({ code: 'auth/invalid-verification-code' });

    await multiFactor(cred.user).enroll(
      PhoneMultiFactorGenerator.assertion(PhoneAuthProvider.credential(enrollVid, enrollSms!.code)),
      'Work Phone',
    );

    const enrolled = multiFactor(cred.user).enrolledFactors;
    expect(enrolled).toHaveLength(1);
    expect(enrolled[0]).toMatchObject({
      displayName: 'Work Phone',
      factorId: FactorId.PHONE,
      phoneNumber: '+15550101010',
    });

    // Duplicate phone second factor rejected
    const dupSession = await multiFactor(cred.user).getSession();
    await expect(
      provider.verifyPhoneNumber({ phoneNumber: '+15550101010', session: dupSession }, verifier),
    ).rejects.toMatchObject({ code: 'auth/second-factor-already-in-use' });

    // Sign out and verify sign-in raises auth/multi-factor-auth-required with PhoneMultiFactorInfo hint
    await signOut(auth);
    const states: Array<string | null> = [];
    const unsub = onAuthStateChanged(auth, (u) => states.push(u?.uid ?? null));
    await Promise.resolve();

    let caught: unknown;
    try {
      await signInWithEmailAndPassword(auth, 'pmfa@example.com', 'password123');
    } catch (e) {
      caught = e;
    }
    expect(caught).toMatchObject({
      code: 'auth/multi-factor-auth-required',
      customData: { operationType: OperationType.SIGN_IN },
    });
    const resolver = getMultiFactorResolver(auth, caught as MultiFactorError);
    expect(resolver.hints).toHaveLength(1);
    expect((resolver.hints[0] as PhoneMultiFactorInfo).phoneNumber).toBe('+15550101010');

    const signInVid = await provider.verifyPhoneNumber(
      { multiFactorHint: resolver.hints[0], session: resolver.session },
      verifier,
    );
    expect(smsTypes).toEqual(['MULTI_FACTOR_ENROLLMENT', 'MULTI_FACTOR_SIGN_IN']);
    const signInSms = sandbox.takeAuthSms(auth, '+15550101010');
    expect(signInSms?.verificationId).toBe(signInVid);

    // Wrong code leaves challenge active for retry
    await expect(
      resolver.resolveSignIn(
        PhoneMultiFactorGenerator.assertion(PhoneAuthProvider.credential(signInVid, '999999')),
      ),
    ).rejects.toMatchObject({ code: 'auth/invalid-verification-code' });

    const resolved = await resolver.resolveSignIn(
      PhoneMultiFactorGenerator.assertion(PhoneAuthProvider.credential(signInVid, signInSms!.code)),
    );
    expect(resolved.user.uid).toBe('u-pmfa');
    expect(states).toEqual([null, 'u-pmfa']);
    const tokenRes = await getIdTokenResult(resolved.user);
    expect(tokenRes.signInSecondFactor).toBe('phone');
    expect((tokenRes.claims.firebase as Record<string, unknown>).sign_in_second_factor).toBe('phone');

    await setDoc(doc(getFirestore(sb), 'phoneMfaOnly/doc1'), { ok: true });
    await multiFactor(resolved.user).unenroll(enrolled[0]!.uid);
    expect(multiFactor(resolved.user).enrolledFactors).toEqual([]);
    unsub();
  });

  it('enforces eligibility, recent login, expiry, and combined 5-factor cap across Phone + TOTP', async () => {
    const sb = initializeSandbox();
    const auth = getAuth(sb);
    const clock = getClock(sb);
    const verifier = new RecaptchaVerifier(auth, 'recaptcha-container');
    sandbox.seedUsers(auth, [
      { uid: 'u-unv', email: 'unv@example.com', password: 'password123', emailVerified: false },
      { uid: 'u-cap', email: 'cap@example.com', password: 'password123', emailVerified: true },
    ]);

    const unv = await signInWithEmailAndPassword(auth, 'unv@example.com', 'password123');
    const unvSession = await multiFactor(unv.user).getSession();
    await expect(
      new PhoneAuthProvider(auth).verifyPhoneNumber({ phoneNumber: '+15550101111', session: unvSession }, verifier),
    ).rejects.toMatchObject({ code: 'auth/unverified-email' });

    const anon = await signInAnonymously(auth);
    const anonSession = await multiFactor(anon.user).getSession();
    await expect(
      new PhoneAuthProvider(auth).verifyPhoneNumber({ phoneNumber: '+15550101111', session: anonSession }, verifier),
    ).rejects.toMatchObject({ code: 'auth/operation-not-allowed' });

    const cap = await signInWithEmailAndPassword(auth, 'cap@example.com', 'password123');
    const provider = new PhoneAuthProvider(auth);
    // Enroll 3 phone factors + 2 TOTP factors = 5 total
    for (let i = 1; i <= 3; i += 1) {
      const phone = `+1555010200${i}`;
      sandbox.setTestPhoneNumber(auth, phone, '123456');
      const s = await multiFactor(cap.user).getSession();
      const vid = await provider.verifyPhoneNumber({ phoneNumber: phone, session: s }, verifier);
      await multiFactor(cap.user).enroll(
        PhoneMultiFactorGenerator.assertion(PhoneAuthProvider.credential(vid, '123456')),
      );
    }
    for (let i = 1; i <= 2; i += 1) {
      const s = await multiFactor(cap.user).getSession();
      const secret = await TotpMultiFactorGenerator.generateSecret(s);
      const code = await generateTotpCode(secret.secretKey, clock.now());
      await multiFactor(cap.user).enroll(TotpMultiFactorGenerator.assertionForEnrollment(secret, code));
    }
    expect(multiFactor(cap.user).enrolledFactors).toHaveLength(5);

    const overCapSession = await multiFactor(cap.user).getSession();
    await expect(
      provider.verifyPhoneNumber({ phoneNumber: '+15550102009', session: overCapSession }, verifier),
    ).rejects.toMatchObject({ code: 'auth/maximum-second-factor-count-exceeded' });

    // Recent login gate on unenroll
    clock.advance(6 * 60 * 1000);
    await expect(
      multiFactor(cap.user).unenroll(multiFactor(cap.user).enrolledFactors[0]!.uid),
    ).rejects.toMatchObject({ code: 'auth/requires-recent-login' });
  });

  it('supports linkWithPhoneNumber (including anonymous upgrade) and conflict/provider checks', async () => {
    const sb = initializeSandbox();
    const auth = getAuth(sb);
    const verifier = new RecaptchaVerifier(auth, 'recaptcha-container');
    sandbox.seedUsers(auth, [
      { uid: 'u-existing-phone', phoneNumber: '+15550107777', providerUserInfo: [{ providerId: 'phone' }] },
    ]);

    const anon = await signInAnonymously(auth);
    const anonUid = anon.user.uid;

    const linkConf = await linkWithPhoneNumber(anon.user, '+15550103333', verifier);
    const linkSms = sandbox.takeAuthSms(auth, '+15550103333');
    expect(linkSms?.verificationId).toBe(linkConf.verificationId);

    const linkedCred = await linkConf.confirm(linkSms!.code);
    expect(linkedCred.operationType).toBe(OperationType.LINK);
    expect(linkedCred.providerId).toBe('phone');
    expect(linkedCred.user.uid).toBe(anonUid);
    expect(linkedCred.user.isAnonymous).toBe(false);
    expect(linkedCred.user.phoneNumber).toBe('+15550103333');
    expect(linkedCred.user.providerData?.map((p) => p.providerId)).toEqual(['phone']);
    expect(getAdditionalUserInfo(linkedCred)?.isNewUser).toBe(true);
    expect(auth.currentUser?.phoneNumber).toBe('+15550103333');

    // Already linked -> auth/provider-already-linked before sending SMS
    await expect(linkWithPhoneNumber(linkedCred.user, '+15550104444', verifier)).rejects.toMatchObject({
      code: 'auth/provider-already-linked',
    });
    expect(sandbox.takeAuthSms(auth, '+15550104444')).toBeNull();

    // Conflict with another account's phone number -> auth/credential-already-in-use
    await signOut(auth);
    const emailCred = await signInWithEmailAndPassword(
      auth,
      ...(await (async () => {
        sandbox.seedUsers(auth, [
          { uid: 'u-email-link', email: 'linkphone@example.com', password: 'password123', emailVerified: true },
        ]);
        return ['linkphone@example.com', 'password123'] as const;
      })()),
    );
    const conflictConf = await linkWithPhoneNumber(emailCred.user, '+15550107777', verifier);
    const conflictSms = sandbox.takeAuthSms(auth, '+15550107777');
    await expect(conflictConf.confirm(conflictSms!.code)).rejects.toMatchObject({
      code: 'auth/credential-already-in-use',
    });

    // Disabled phone provider rejects linkWithPhoneNumber
    sandbox.setAuthProviderConfig(auth, 'phone', false);
    await expect(linkWithPhoneNumber(emailCred.user, '+15550105555', verifier)).rejects.toMatchObject({
      code: 'auth/operation-not-allowed',
    });
  });

  it('supports reauthenticateWithPhoneNumber, auth/user-mismatch, and MFA reauthentication', async () => {
    const sb = initializeSandbox();
    const auth = getAuth(sb);
    const clock = getClock(sb);
    const verifier = new RecaptchaVerifier(auth, 'recaptcha-container');
    sandbox.setTestPhoneNumber(auth, '+15550108888', '111222');
    sandbox.setTestPhoneNumber(auth, '+15550109999', '333444');

    const signConf = await signInWithPhoneNumber(auth, '+15550108888', verifier);
    const signed = await signConf.confirm('111222');
    const initialAuthTime = Date.parse((await getIdTokenResult(signed.user)).authTime);

    // Mismatched phone number rejects with auth/user-mismatch
    const mismatchConf = await reauthenticateWithPhoneNumber(signed.user, '+15550109999', verifier);
    await expect(mismatchConf.confirm('333444')).rejects.toMatchObject({
      code: 'auth/user-mismatch',
    });

    // Advance past 5-minute recent-login gate -> verifyPhoneNumber and enroll both enforce recent login
    const sPre = await multiFactor(signed.user).getSession();
    const enrollVidPre = await new PhoneAuthProvider(auth).verifyPhoneNumber(
      { phoneNumber: '+15550109999', session: sPre },
      verifier,
    );
    clock.advance(6 * 60 * 1000);
    await expect(
      new PhoneAuthProvider(auth).verifyPhoneNumber(
        { phoneNumber: '+15550109999', session: sPre },
        verifier,
      ),
    ).rejects.toMatchObject({ code: 'auth/requires-recent-login' });
    await expect(
      multiFactor(signed.user).enroll(
        PhoneMultiFactorGenerator.assertion(PhoneAuthProvider.credential(enrollVidPre, '333444')),
      ),
    ).rejects.toMatchObject({ code: 'auth/requires-recent-login' });

    const reauthConf = await reauthenticateWithPhoneNumber(signed.user, '+15550108888', verifier);
    const reauthed = await reauthConf.confirm('111222');
    expect(reauthed.operationType).toBe(OperationType.REAUTHENTICATE);
    expect(reauthed.providerId).toBe('phone');
    expect(Date.parse((await getIdTokenResult(reauthed.user)).authTime)).toBeGreaterThan(initialAuthTime);

    // Now enrollment succeeds; subsequent phone sign-in and reauth trigger MFA challenge
    const s2 = await multiFactor(reauthed.user).getSession();
    const enrollVid2 = await new PhoneAuthProvider(auth).verifyPhoneNumber(
      { phoneNumber: '+15550109999', session: s2 },
      verifier,
    );
    await multiFactor(reauthed.user).enroll(
      PhoneMultiFactorGenerator.assertion(PhoneAuthProvider.credential(enrollVid2, '333444')),
    );

    // Reauthentication with enrolled Phone MFA raises auth/multi-factor-auth-required with operationType 'reauthenticate'
    const mfaReauthConf = await reauthenticateWithPhoneNumber(reauthed.user, '+15550108888', verifier);
    let mfaReauthErr: unknown;
    try {
      await mfaReauthConf.confirm('111222');
    } catch (e) {
      mfaReauthErr = e;
    }
    expect(mfaReauthErr).toMatchObject({
      code: 'auth/multi-factor-auth-required',
      customData: { operationType: OperationType.REAUTHENTICATE },
    });
    const reauthResolver = getMultiFactorResolver(auth, mfaReauthErr as MultiFactorError);
    const reauthFactorVid = await new PhoneAuthProvider(auth).verifyPhoneNumber(
      { multiFactorHint: reauthResolver.hints[0], session: reauthResolver.session },
      verifier,
    );
    const resolvedReauth = await reauthResolver.resolveSignIn(
      PhoneMultiFactorGenerator.assertion(PhoneAuthProvider.credential(reauthFactorVid, '333444')),
    );
    expect(resolvedReauth.operationType).toBe(OperationType.REAUTHENTICATE);

    await signOut(auth);
    const phoneSignInConf = await signInWithPhoneNumber(auth, '+15550108888', verifier);
    let mfaErr: unknown;
    try {
      await phoneSignInConf.confirm('111222');
    } catch (e) {
      mfaErr = e;
    }
    expect(mfaErr).toMatchObject({
      code: 'auth/multi-factor-auth-required',
      customData: { operationType: OperationType.SIGN_IN },
    });
    const resolver = getMultiFactorResolver(auth, mfaErr as MultiFactorError);
    const factorVid = await new PhoneAuthProvider(auth).verifyPhoneNumber(
      { multiFactorHint: resolver.hints[0], session: resolver.session },
      verifier,
    );
    const resolved = await resolver.resolveSignIn(
      PhoneMultiFactorGenerator.assertion(PhoneAuthProvider.credential(factorVid, '333444')),
    );
    expect(resolved.user.uid).toBe(signed.user.uid);
    expect((await getIdTokenResult(resolved.user)).signInSecondFactor).toBe('phone');
  });
});
