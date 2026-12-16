import { requireOptionalBoolean, requireOptionalString, requireString } from './fields.js';
import { assertAuthSendSmsArguments, assertAuthTakeSmsArguments } from './auth-blocking.js';

export type AuthPhoneValidatedMethod =
  | 'auth.verifyPhoneNumber'
  | 'auth.initializeRecaptchaConfig'
  | 'auth.setTestPhoneNumber'
  | 'auth.mockPhoneVerificationCode'
  | 'auth.sendSmsVerification'
  | 'auth.takeSms';

export function assertAuthPhoneArguments(
  method: AuthPhoneValidatedMethod,
  message: Record<string, unknown>,
): void {
  switch (method) {
    case 'auth.verifyPhoneNumber':
      if (typeof message.mfaPendingCredential === 'string') {
        requireString(message.mfaPendingCredential, 'mfaPendingCredential');
        requireOptionalString(message.mfaEnrollmentId, 'mfaEnrollmentId');
      } else {
        requireString(message.phoneNumber, 'phoneNumber');
        requireOptionalBoolean(message.mfaEnrollSession, 'mfaEnrollSession');
        requireOptionalString(message.uid, 'uid');
      }
      requireOptionalString(message.recaptchaToken, 'recaptchaToken');
      requireOptionalBoolean(message.appVerificationDisabledForTesting, 'appVerificationDisabledForTesting');
      return;
    case 'auth.initializeRecaptchaConfig':
      return;
    case 'auth.setTestPhoneNumber':
      requireString(message.phoneNumber, 'phoneNumber');
      requireString(message.verificationCode, 'verificationCode');
      return;
    case 'auth.mockPhoneVerificationCode':
      requireString(message.verificationId, 'verificationId');
      requireString(message.phoneNumber, 'phoneNumber');
      requireString(message.code, 'code');
      requireOptionalBoolean(message.expired, 'expired');
      return;
    case 'auth.sendSmsVerification':
      assertAuthSendSmsArguments(message);
      return;
    case 'auth.takeSms':
      assertAuthTakeSmsArguments(message);
      return;
  }
}
