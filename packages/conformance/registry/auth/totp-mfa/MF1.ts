import { row } from './section.ts';

export default row({
  order: 10,
  featureKeys: [
    'multiFactor',
    'getMultiFactorResolver',
    'TotpMultiFactorGenerator',
    'TotpSecret',
  ],
  api: 'multiFactor / getMultiFactorResolver / TotpMultiFactorGenerator / TotpSecret',
  behavior:
    'Deterministic local RFC 6238 WebCrypto HMAC-SHA1 TOTP MFA across both in-page and worker-served Auth. Supports `multiFactor(user).getSession()`, `TotpMultiFactorGenerator.generateSecret()`, `TotpSecret.generateQrCodeUrl()`, `assertionForEnrollment()` / `enroll()` (with +/-1 window clock skew, email-verification, recent-login, and 5-factor limit checks), `unenroll()`, `auth/multi-factor-auth-required` challenges on sign-in and reauthentication, `getMultiFactorResolver(auth, error).resolveSignIn()`, and `signInSecondFactor: "totp"` token claims.',
  evidence:
    '`unit:sandbox-totp-mfa.test.ts` + `unit:auth-totp-mfa.test.ts` (verifies RFC 6238 WebCrypto test vectors, enrollment QR URI, clock skew +/-30s vs +/-60s, missing/invalid OTPs, expiry, unverified/stale rejections, sign-in & reauth MFA challenges, `signInSecondFactor: "totp"`, unenroll, and SharedWorker round-trip).',
});
