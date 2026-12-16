import { requireOptionalString, requireString } from './fields.js';

/** Validate wire arguments for `auth.mfa*` operations. */
export function assertAuthMfaArguments(
  method:
    | 'auth.mfaGetSession'
    | 'auth.mfaStartTotpEnrollment'
    | 'auth.mfaEnrollTotp'
    | 'auth.mfaUnenroll'
    | 'auth.mfaResolveSignIn',
  message: Record<string, unknown>,
): void {
  switch (method) {
    case 'auth.mfaGetSession':
    case 'auth.mfaStartTotpEnrollment':
      requireOptionalString(message.uid, 'uid');
      return;
    case 'auth.mfaEnrollTotp':
      requireOptionalString(message.uid, 'uid');
      requireString(message.sessionInfo, 'sessionInfo');
      requireString(message.verificationCode, 'verificationCode');
      if (message.displayName !== undefined && message.displayName !== null) {
        requireString(message.displayName, 'displayName');
      }
      return;
    case 'auth.mfaUnenroll':
      requireOptionalString(message.uid, 'uid');
      requireString(message.mfaEnrollmentId, 'mfaEnrollmentId');
      return;
    case 'auth.mfaResolveSignIn':
      requireString(message.mfaPendingCredential, 'mfaPendingCredential');
      requireString(message.mfaEnrollmentId, 'mfaEnrollmentId');
      requireString(message.verificationCode, 'verificationCode');
      return;
  }
}
