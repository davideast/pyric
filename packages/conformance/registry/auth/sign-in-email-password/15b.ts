import { row } from './section.ts';

const WRONG_PASSWORD_REJECTION = {
  threw: true,
  errorName: 'FirebaseError',
  isFirebaseError: true,
  code: 'auth/wrong-password',
  message: 'Firebase: Error (auth/wrong-password).',
  currentUserRemainsNull: true,
};

const USER_DISABLED_REJECTION = {
  threw: true,
  errorName: 'FirebaseError',
  isFirebaseError: true,
  code: 'auth/user-disabled',
  message: 'Firebase: Error (auth/user-disabled).',
  currentUserRemainsNull: true,
};

export default row({
  order: 35,
  rowNumber: 15,
  behavior:
    'When project-level Email Enumeration Protection is disabled (`sandbox.setEmailEnumerationProtection(auth, false)`), throws `auth/wrong-password` (`Firebase: Error (auth/wrong-password).`) when signing in via `signInWithEmailAndPassword` or `signInWithCredential` with a password that does not match the stored account (including passwordless accounts), while disabled accounts reject with `auth/user-disabled` (`Firebase: Error (auth/user-disabled).`) for both right and wrong passwords, leaving `auth.currentUser` null across in-page, SharedWorker, and Node-hosted planes.',
  status: 'conforms',
  evidence:
    '`oracle:auth-signin-email-enumeration-protection-off` (fb-js-sdk 13.5.0: `auth/wrong-password` for wrong password and passwordless accounts, `auth/user-disabled` with `Firebase: Error (auth/user-disabled).` for disabled accounts with right or wrong password, `currentUserRemainsNull: true` across both `signInWithEmailAndPassword` and `signInWithCredential`, replayed unpinned in `unit:auth-signin-email-enumeration-protection-off.test.ts` across in-page, SharedWorker, and Node-hosted WebSocket planes); `unit:email-enumeration-protection.test.ts`, `unit:password-sign-in.test.ts`, `unit:auth-email-enumeration-protection.test.ts` (SharedWorker + registered Node bridge).',
  risk: ['specific-value', 'error-code'],
  riskScore: 5,
  riskReasons: ['asserts 1 specific value(s)', 'asserts Firebase error code(s): `auth/wrong-password`'],
  automation: 'oracle-backed',
  oracleObservations: ['auth-signin-email-enumeration-protection-off'],
  conformanceTests: [
    'packages/pyric/test/auth/oracle-captures/auth-signin-email-enumeration-protection-off.test.ts',
    'packages/cli/test/serve/worker/oracle-captures/auth-signin-email-enumeration-protection-off.test.ts',
    'packages/pyric/test/auth/sandbox/email-enumeration-protection.test.ts',
    'packages/pyric/test/auth/sandbox/password-sign-in.test.ts',
    'packages/cli/test/serve/worker/auth-email-enumeration-protection.test.ts',
    'packages/cli/test/register/auth-email-enumeration-protection.test.ts',
  ],
  conformanceChecks: [
    {
      finding: 'AUTH-15B',
      observation: 'auth-signin-email-enumeration-protection-off',
      expect: {
        wrongPassword: {
          signInWithEmailAndPassword: WRONG_PASSWORD_REJECTION,
          signInWithCredential: WRONG_PASSWORD_REJECTION,
        },
        passwordlessAccount: {
          signInWithEmailAndPassword: WRONG_PASSWORD_REJECTION,
          signInWithCredential: WRONG_PASSWORD_REJECTION,
        },
        disabledAccount: {
          signInWithEmailAndPasswordRightPassword: USER_DISABLED_REJECTION,
          signInWithEmailAndPasswordWrongPassword: USER_DISABLED_REJECTION,
          signInWithCredentialRightPassword: USER_DISABLED_REJECTION,
          signInWithCredentialWrongPassword: USER_DISABLED_REJECTION,
        },
      },
      probe:
        'packages/pyric/test/auth/oracle-captures/auth-signin-email-enumeration-protection-off.test.ts',
      guards:
        'signInWithEmailAndPassword and signInWithCredential throw auth/wrong-password for wrong-password and passwordless accounts and auth/user-disabled (Firebase: Error (auth/user-disabled).) for disabled accounts with right or wrong password when Email Enumeration Protection is disabled.',
    },
  ],
});
