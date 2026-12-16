/**
 * Worker-client Phone Auth and reCAPTCHA helpers.
 * Kept engine-free (no runtime imports from `pyric/auth`) so `@pyric/cli/serve/worker`
 * remains a leaf browser bundle.
 */

import { FirebaseError } from 'pyric/app';
import type { AuthCredential } from 'pyric/auth';
import type { ClientAuth, ClientUser, ClientUserCredential } from './auth.js';
import { linkWithCredential } from './auth-linking.js';
import { reauthenticateWithCredential } from './auth-reauthentication.js';
import {
  attachHeldUserIdentity,
  readPortAppVerificationDisabled,
  requireUserPort,
} from './auth-user-identity.js';
import { nextId, rpc } from './core.js';

export interface ClientApplicationVerifier {
  readonly type: string;
  verify(): Promise<string>;
}

export interface ClientConfirmationResult {
  readonly verificationId: string;
  confirm(verificationCode: string): Promise<ClientUserCredential>;
}

function makeWirePhoneCredential(verificationId: string, verificationCode: string): AuthCredential {
  return {
    providerId: 'phone',
    signInMethod: 'phone',
    toJSON() {
      const out: Record<string, unknown> = { providerId: 'phone' };
      if (verificationId.length > 0) out.verificationId = verificationId;
      if (verificationCode.length > 0) out.verificationCode = verificationCode;
      return out;
    },
  } as unknown as AuthCredential;
}

async function resolveVerifierTokenWithFlag(
  appVerificationDisabled: boolean,
  applicationVerifier: ClientApplicationVerifier | undefined,
): Promise<string | undefined> {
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

async function resolveClientApplicationVerifierToken(
  auth: ClientAuth,
  applicationVerifier: ClientApplicationVerifier | undefined,
): Promise<string | undefined> {
  return resolveVerifierTokenWithFlag(
    auth.settings?.appVerificationDisabledForTesting === true,
    applicationVerifier,
  );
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

export async function verifyWorkerMfaEnrollPhoneNumber(
  user: ClientUser,
  phoneNumber: string,
  applicationVerifier?: ClientApplicationVerifier,
): Promise<string> {
  const port = requireUserPort(user, 'PhoneAuthProvider.verifyPhoneNumber');
  if (typeof phoneNumber !== 'string' || phoneNumber.trim() === '') {
    throw new FirebaseError('auth/missing-phone-number', 'Missing phone number.');
  }
  const appVerificationDisabled = readPortAppVerificationDisabled(port);
  const recaptchaToken = await resolveVerifierTokenWithFlag(
    appVerificationDisabled,
    applicationVerifier,
  );
  return (await rpc(
    port,
    attachHeldUserIdentity(user, {
      t: 'op',
      id: nextId(),
      method: 'auth.verifyPhoneNumber',
      mfaEnrollSession: true,
      phoneNumber,
      recaptchaToken,
      appVerificationDisabledForTesting: appVerificationDisabled,
    }),
  )) as string;
}

export async function verifyWorkerMfaSignInPhoneNumber(
  auth: ClientAuth,
  mfaPendingCredential: string,
  mfaEnrollmentId: string | undefined,
  applicationVerifier?: ClientApplicationVerifier,
): Promise<string> {
  if (typeof mfaEnrollmentId !== 'string' || mfaEnrollmentId.trim() === '') {
    throw new FirebaseError(
      'auth/missing-multi-factor-info',
      'A multiFactorHint or multiFactorUid is required to verify a phone second factor.',
    );
  }
  const recaptchaToken = await resolveClientApplicationVerifierToken(auth, applicationVerifier);
  return (await rpc(auth.port, {
    t: 'op',
    id: nextId(),
    method: 'auth.verifyPhoneNumber',
    mfaPendingCredential,
    mfaEnrollmentId,
    recaptchaToken,
    appVerificationDisabledForTesting: auth.settings?.appVerificationDisabledForTesting === true,
    tenantId: auth.tenantId,
  })) as string;
}

export async function initializeWorkerRecaptchaConfig(auth: ClientAuth): Promise<void> {
  if (typeof auth !== 'object' || auth === null || !('port' in auth)) {
    throw new FirebaseError('auth/argument-error', 'initializeRecaptchaConfig: auth must be an Auth instance.');
  }
  await rpc(auth.port, {
    t: 'op',
    id: nextId(),
    method: 'auth.initializeRecaptchaConfig',
  });
}

export async function linkWorkerWithPhoneNumber(
  user: ClientUser,
  phoneNumber: string,
  applicationVerifier?: ClientApplicationVerifier,
): Promise<ClientConfirmationResult> {
  const port = requireUserPort(user, 'linkWithPhoneNumber');
  if (user.providerData?.some((entry) => entry.providerId === 'phone')) {
    throw new FirebaseError(
      'auth/provider-already-linked',
      'User can only be linked to one identity for the given provider (phone).',
    );
  }
  if (typeof phoneNumber !== 'string' || phoneNumber.trim() === '') {
    throw new FirebaseError('auth/missing-phone-number', 'Missing phone number.');
  }
  const appVerificationDisabled = readPortAppVerificationDisabled(port);
  const recaptchaToken = await resolveVerifierTokenWithFlag(
    appVerificationDisabled,
    applicationVerifier,
  );
  const verificationId = (await rpc(
    port,
    attachHeldUserIdentity(user, {
      t: 'op',
      id: nextId(),
      method: 'auth.verifyPhoneNumber',
      phoneNumber,
      recaptchaToken,
      appVerificationDisabledForTesting: appVerificationDisabled,
    }),
  )) as string;
  return {
    verificationId,
    confirm(verificationCode: string): Promise<ClientUserCredential> {
      return linkWithCredential(user, makeWirePhoneCredential(verificationId, verificationCode));
    },
  };
}

export async function reauthenticateWorkerWithPhoneNumber(
  user: ClientUser,
  phoneNumber: string,
  applicationVerifier?: ClientApplicationVerifier,
): Promise<ClientConfirmationResult> {
  const port = requireUserPort(user, 'reauthenticateWithPhoneNumber');
  if (typeof phoneNumber !== 'string' || phoneNumber.trim() === '') {
    throw new FirebaseError('auth/missing-phone-number', 'Missing phone number.');
  }
  const appVerificationDisabled = readPortAppVerificationDisabled(port);
  const recaptchaToken = await resolveVerifierTokenWithFlag(
    appVerificationDisabled,
    applicationVerifier,
  );
  const verificationId = (await rpc(
    port,
    attachHeldUserIdentity(user, {
      t: 'op',
      id: nextId(),
      method: 'auth.verifyPhoneNumber',
      phoneNumber,
      recaptchaToken,
      appVerificationDisabledForTesting: appVerificationDisabled,
    }),
  )) as string;
  return {
    verificationId,
    confirm(verificationCode: string): Promise<ClientUserCredential> {
      return reauthenticateWithCredential(
        user,
        makeWirePhoneCredential(verificationId, verificationCode),
      );
    },
  };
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
