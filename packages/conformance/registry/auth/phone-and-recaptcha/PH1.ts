import { row } from './section.ts';

export default row({
  order: 10,
  featureKeys: ['PhoneAuthProvider', 'PhoneAuthCredential', 'signInWithPhoneNumber', 'RecaptchaVerifier'],
  api: 'PhoneAuthProvider / PhoneAuthCredential / signInWithPhoneNumber / RecaptchaVerifier',
  behavior:
    'Local sandbox phone authentication and reCAPTCHA verification across both in-page and worker-served Auth. `RecaptchaVerifier` validates container elements when a DOM is present and resolves deterministic sandbox tokens in headless environments; `signInWithPhoneNumber` and `PhoneAuthProvider.verifyPhoneNumber` route verification codes through Pyric’s SMS outbox (`sandbox.takeAuthSms`) and emulator-style test phone number registry (`sandbox.setTestPhoneNumber`), while `PhoneAuthProvider.credential()` and `ConfirmationResult.confirm()` verify code validity, expiry, provider enablement, and tenant isolation.',
  evidence:
    '`unit:sandbox-phone-recaptcha.test.ts` + `unit:auth-phone.test.ts` (covers `RecaptchaVerifier`, `signInWithPhoneNumber`, `PhoneAuthProvider`, `PhoneAuthCredential.toJSON()` / `fromJSON()`, test phone numbers, `auth/invalid-verification-code`, `auth/code-expired`, `auth/operation-not-allowed`, tenant isolation, and SharedWorker round-trip).',
});
