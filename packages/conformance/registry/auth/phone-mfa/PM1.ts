import { row } from './section.ts';

export default row({
  order: 10,
  featureKeys: [
    'PhoneMultiFactorGenerator',
    'linkWithPhoneNumber',
    'reauthenticateWithPhoneNumber',
    'initializeRecaptchaConfig',
  ],
  api: 'PhoneMultiFactorGenerator / linkWithPhoneNumber / reauthenticateWithPhoneNumber / initializeRecaptchaConfig',
  behavior:
    'Phone MFA enrollment and challenge resolution (`PhoneMultiFactorGenerator.assertion()`, `PhoneAuthProvider.verifyPhoneNumber` with `PhoneMultiFactorEnrollInfoOptions` / `PhoneMultiFactorSignInInfoOptions`, `multiFactor(user).enroll()` / `unenroll()`, `getMultiFactorResolver(auth, error).resolveSignIn()`, and `signInSecondFactor: "phone"` claims), phone linking (`linkWithPhoneNumber`), phone reauthentication (`reauthenticateWithPhoneNumber`), and `initializeRecaptchaConfig(auth)` across both in-page and worker-served Auth.',
  evidence:
    '`unit:sandbox-phone-mfa.test.ts` + `unit:auth-phone-mfa.test.ts` (covers Phone MFA enrollment, sign-in and reauth challenges, `PhoneMultiFactorInfo.phoneNumber`, `signInSecondFactor: "phone"`, anonymous-to-phone `linkWithPhoneNumber` and conflict checks, `reauthenticateWithPhoneNumber` and `auth/user-mismatch`, `initializeRecaptchaConfig`, and SharedWorker round-trip).',
});
