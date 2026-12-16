/**
 * Phone MFA assertion generator (`PhoneMultiFactorGenerator`) and phone
 * account-linking / reauthentication flows (`linkWithPhoneNumber`,
 * `reauthenticateWithPhoneNumber`) for `pyric/auth`.
 */

import { requireSandboxUser } from './action-codes.js';
import { makeAuthError } from './auth-errors.js';
import {
  PhoneAuthCredential,
  readPhoneCredentialData,
  type PhoneCredentialData,
} from './credentials.js';
import { ProviderId } from './enums.js';
import { FactorId } from './factor-id.js';
import { linkWithCredential } from './linking.js';
import { readBackendAuthHandle } from './mfa-store.js';
import { PhoneAuthProvider } from './phone.js';
import { reauthenticateWithCredential } from './reauth.js';
import { startPhoneVerification } from './sandbox/phone-verification.js';
import { TARGET_SYMBOL, type Auth, type User, type UserCredential } from './types.js';
import type {
  ApplicationVerifier,
  ConfirmationResult,
  PhoneMultiFactorAssertion,
} from './types-mfa.js';

const phoneAssertions = new WeakMap<PhoneMultiFactorAssertion, PhoneCredentialData>();

/** Read internal phone verification fields attached to a `PhoneMultiFactorAssertion`. */
export function readPhoneAssertionPayload(
  assertion: unknown,
): PhoneCredentialData | undefined {
  if (typeof assertion !== 'object' || assertion === null) {
    return undefined;
  }
  return phoneAssertions.get(assertion as PhoneMultiFactorAssertion);
}

/**
 * Provider for generating a {@link PhoneMultiFactorAssertion} from a
 * {@link PhoneAuthCredential} (`@firebase/auth` parity).
 */
export class PhoneMultiFactorGenerator {
  static readonly FACTOR_ID = FactorId.PHONE;

  private constructor() {}

  static assertion(credential: PhoneAuthCredential): PhoneMultiFactorAssertion {
    if (!(credential instanceof PhoneAuthCredential)) {
      throw makeAuthError(
        'auth/argument-error',
        'PhoneMultiFactorGenerator.assertion: credential must be a PhoneAuthCredential instance.',
      );
    }
    const data = readPhoneCredentialData(credential) ?? {};
    const assertion: PhoneMultiFactorAssertion = { factorId: FactorId.PHONE };
    phoneAssertions.set(assertion, data);
    return assertion;
  }
}

/**
 * Link a phone number to `user` by sending an SMS verification code and
 * returning a {@link ConfirmationResult} whose `confirm(code)` completes linking.
 */
export async function linkWithPhoneNumber(
  user: User,
  phoneNumber: string,
  appVerifier?: ApplicationVerifier,
): Promise<ConfirmationResult> {
  const target = requireSandboxUser(user, 'linkWithPhoneNumber');
  const stored = target.backend.findByUid(user.uid);
  if (stored === undefined) {
    throw makeAuthError('auth/user-not-found', `linkWithPhoneNumber: no user found for uid ${user.uid}.`);
  }
  if (stored.disabled) {
    throw makeAuthError(
      'auth/user-disabled',
      'The user account has been disabled by an administrator.',
    );
  }
  if (stored.providerUserInfo.some((p) => p.providerId === ProviderId.PHONE)) {
    throw makeAuthError(
      'auth/provider-already-linked',
      `User can only be linked to one identity for the given provider (${ProviderId.PHONE}).`,
    );
  }
  const authHandle =
    readBackendAuthHandle(target.backend) ??
    ({
      [TARGET_SYMBOL]: target,
      settings: { appVerificationDisabledForTesting: false },
    } as unknown as Auth);
  const verificationId = await startPhoneVerification(
    authHandle,
    phoneNumber,
    appVerifier,
    user.tenantId ?? target.backend.getTenantId(),
  );
  return {
    verificationId,
    confirm(verificationCode: string): Promise<UserCredential> {
      return linkWithCredential(user, PhoneAuthProvider.credential(verificationId, verificationCode));
    },
  };
}

/**
 * Reauthenticate `user` with a phone number by sending an SMS verification code
 * and returning a {@link ConfirmationResult} whose `confirm(code)` completes reauthentication.
 */
export async function reauthenticateWithPhoneNumber(
  user: User,
  phoneNumber: string,
  appVerifier?: ApplicationVerifier,
): Promise<ConfirmationResult> {
  const target = requireSandboxUser(user, 'reauthenticateWithPhoneNumber');
  const stored = target.backend.findByUid(user.uid);
  if (stored === undefined) {
    throw makeAuthError(
      'auth/user-not-found',
      `reauthenticateWithPhoneNumber: no user found for uid ${user.uid}.`,
    );
  }
  if (stored.disabled) {
    throw makeAuthError(
      'auth/user-disabled',
      'The user account has been disabled by an administrator.',
    );
  }
  const authHandle =
    readBackendAuthHandle(target.backend) ??
    ({
      [TARGET_SYMBOL]: target,
      settings: { appVerificationDisabledForTesting: false },
    } as unknown as Auth);
  const verificationId = await startPhoneVerification(
    authHandle,
    phoneNumber,
    appVerifier,
    user.tenantId ?? target.backend.getTenantId(),
  );
  return {
    verificationId,
    confirm(verificationCode: string): Promise<UserCredential> {
      return reauthenticateWithCredential(
        user,
        PhoneAuthProvider.credential(verificationId, verificationCode),
      );
    },
  };
}
