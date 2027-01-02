import { row } from './section.ts';

const USER_NOT_FOUND_REJECTION = {
  threw: true,
  errorName: 'FirebaseError',
  isFirebaseError: true,
  code: 'auth/user-not-found',
  message: 'Firebase: Error (auth/user-not-found).',
  currentUserRemainsNull: true,
};

export default row({
  order: 25,
  rowNumber: 14,
  behavior:
    'When project-level Email Enumeration Protection is disabled (`sandbox.setEmailEnumerationProtection(auth, false)`), throws `auth/user-not-found` (`Firebase: Error (auth/user-not-found).`) and leaves `auth.currentUser` null when signing in via `signInWithEmailAndPassword` or `signInWithCredential` with an email address no account holds across in-page, SharedWorker, and Node-hosted planes.',
  status: 'conforms',
  evidence:
    '`oracle:auth-signin-email-enumeration-protection-off` (fb-js-sdk 13.5.0: `code: "auth/user-not-found"`, `message: "Firebase: Error (auth/user-not-found)."`, `currentUserRemainsNull: true` for both `signInWithEmailAndPassword` and `signInWithCredential`, replayed unpinned in `unit:auth-signin-email-enumeration-protection-off.test.ts` across in-page, SharedWorker, and Node-hosted WebSocket planes); `unit:email-enumeration-protection.test.ts`, `unit:password-sign-in.test.ts`, `unit:auth-email-enumeration-protection.test.ts` (SharedWorker + registered Node bridge).',
  risk: ['specific-value', 'error-code'],
  riskScore: 5,
  riskReasons: ['asserts 1 specific value(s)', 'asserts Firebase error code(s): `auth/user-not-found`'],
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
      finding: 'AUTH-14A',
      observation: 'auth-signin-email-enumeration-protection-off',
      expect: {
        unknownEmail: {
          signInWithEmailAndPassword: USER_NOT_FOUND_REJECTION,
          signInWithCredential: USER_NOT_FOUND_REJECTION,
        },
      },
      probe:
        'packages/pyric/test/auth/oracle-captures/auth-signin-email-enumeration-protection-off.test.ts',
      guards:
        'signInWithEmailAndPassword and signInWithCredential throw auth/user-not-found with Firebase: Error (auth/user-not-found). and leave currentUser null for an unknown email when Email Enumeration Protection is disabled.',
    },
  ],
});
