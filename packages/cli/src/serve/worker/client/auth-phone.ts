/**
 * Worker-client Phone Auth and reCAPTCHA helpers.
 * Kept engine-free (no runtime imports from `pyric/auth`) so `@pyric/cli/serve/worker`
 * remains a leaf browser bundle.
 */

import { FirebaseError } from 'pyric/app';
import type { ClientAuth } from './auth.js';
import { nextId, rpc } from './core.js';

export interface ClientApplicationVerifier {
  readonly type: string;
  verify(): Promise<string>;
}

export async function resolveClientApplicationVerifierToken(
  auth: ClientAuth,
  applicationVerifier: ClientApplicationVerifier | undefined,
): Promise<string | undefined> {
  const appVerificationDisabled = auth.settings?.appVerificationDisabledForTesting === true;
  if (applicationVerifier === undefined || applicationVerifier === null) {
    if (appVerificationDisabled) {
      return undefined;
    }
    throw new FirebaseError(
      'auth/missing-app-credential',
      'An ApplicationVerifier (such as RecaptchaVerifier) is required for phone authentication.',
    );
  }
  if (
    typeof applicationVerifier !== 'object' ||
    typeof applicationVerifier.verify !== 'function' ||
    typeof applicationVerifier.type !== 'string'
  ) {
    throw new FirebaseError(
      'auth/argument-error',
      'applicationVerifier must implement ApplicationVerifier ({ type, verify() }).',
    );
  }
  const token = await applicationVerifier.verify();
  if (typeof token !== 'string' || token.trim() === '') {
    throw new FirebaseError(
      'auth/invalid-app-credential',
      'ApplicationVerifier.verify() must resolve to a non-empty token string.',
    );
  }
  return token;
}

export async function verifyWorkerPhoneNumber(
  auth: ClientAuth,
  phoneNumber: string,
  applicationVerifier?: ClientApplicationVerifier,
): Promise<string> {
  if (typeof phoneNumber !== 'string' || phoneNumber.trim() === '') {
    throw new FirebaseError('auth/missing-phone-number', 'Missing phone number.');
  }
  const recaptchaToken = await resolveClientApplicationVerifierToken(auth, applicationVerifier);
  return await rpc(auth.port, {
    t: 'op',
    id: nextId(),
    method: 'auth.verifyPhoneNumber',
    phoneNumber,
    recaptchaToken,
    appVerificationDisabledForTesting: auth.settings?.appVerificationDisabledForTesting === true,
    tenantId: auth.tenantId,
  }) as string;
}

export function setWorkerTestPhoneNumber(
  auth: ClientAuth,
  phoneNumber: string,
  verificationCode: string,
): void {
  void rpc(auth.port, {
    t: 'op',
    id: nextId(),
    method: 'auth.setTestPhoneNumber',
    phoneNumber,
    verificationCode,
  });
}

export function mockWorkerPhoneVerificationCode(
  auth: ClientAuth,
  verificationId: string,
  spec: { phoneNumber: string; code: string; expired?: boolean; tenantId?: string | null },
): void {
  void rpc(auth.port, {
    t: 'op',
    id: nextId(),
    method: 'auth.mockPhoneVerificationCode',
    verificationId,
    phoneNumber: spec.phoneNumber,
    code: spec.code,
    expired: spec.expired,
    tenantId: spec.tenantId,
  });
}
