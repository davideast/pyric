/**
 * Phone-number authentication: `PhoneAuthProvider` and `signInWithPhoneNumber`.
 *
 * Uses the sandbox's SMS verification outbox / test phone number registry
 * (mirroring the email-link outbox model) alongside `ApplicationVerifier`
 * (`RecaptchaVerifier`).
 */
import type { FirebaseError } from '../sandbox/internal/firebase-error.js';
import { AuthCredential, PhoneAuthCredential } from './credentials.js';
import { ProviderId, SignInMethod } from './enums.js';
import { startPhoneMfaVerification } from './sandbox/phone-mfa-verification.js';
import { startPhoneVerification } from './sandbox/phone-verification.js';
import { signInWithCredential } from './sign-in.js';
import type { Auth, UserCredential } from './types.js';
import type {
  ApplicationVerifier,
  ConfirmationResult,
  PhoneInfoOptions,
} from './types-mfa.js';

const PHONE_PROVIDER_AUTH = new WeakMap<PhoneAuthProvider, Auth>();

interface TaggedPhoneCredentialContainer {
  _tokenResponse?: {
    phoneNumber?: string;
    temporaryProof?: string;
  };
}

function credentialFromTaggedObject(source: unknown): AuthCredential | null {
  if (typeof source !== 'object' || source === null) {
    return null;
  }
  const tokenResponse = (source as TaggedPhoneCredentialContainer)._tokenResponse;
  if (typeof tokenResponse !== 'object' || tokenResponse === null) {
    return null;
  }
  const { phoneNumber, temporaryProof } = tokenResponse;
  if (
    typeof phoneNumber === 'string' &&
    phoneNumber.length > 0 &&
    typeof temporaryProof === 'string' &&
    temporaryProof.length > 0
  ) {
    return new PhoneAuthCredential({ phoneNumber, temporaryProof });
  }
  return null;
}

/**
 * Provider for generating a {@link PhoneAuthCredential} via SMS verification.
 * Mirrors `firebase/auth`'s `PhoneAuthProvider`.
 */
export class PhoneAuthProvider {
  static readonly PROVIDER_ID = ProviderId.PHONE;
  static readonly PHONE_SIGN_IN_METHOD = SignInMethod.PHONE;
  readonly providerId = PhoneAuthProvider.PROVIDER_ID;

  constructor(auth: Auth) {
    PHONE_PROVIDER_AUTH.set(this, auth);
  }

  verifyPhoneNumber(
    phoneOptions: PhoneInfoOptions | string,
    applicationVerifier?: ApplicationVerifier,
  ): Promise<string> {
    const auth = PHONE_PROVIDER_AUTH.get(this);
    if (auth === undefined) {
      return Promise.reject(new Error('PhoneAuthProvider: missing Auth instance.'));
    }
    if (typeof phoneOptions === 'object' && phoneOptions !== null && 'session' in phoneOptions) {
      return startPhoneMfaVerification(auth, phoneOptions, applicationVerifier);
    }
    return startPhoneVerification(auth, phoneOptions, applicationVerifier);
  }

  static credential(verificationId: string, verificationCode: string): PhoneAuthCredential {
    return new PhoneAuthCredential({ verificationId, verificationCode });
  }

  static credentialFromResult(userCredential: UserCredential): AuthCredential | null {
    return credentialFromTaggedObject(userCredential);
  }

  static credentialFromError(error: FirebaseError): AuthCredential | null {
    return credentialFromTaggedObject(error.customData ?? {});
  }
}

/**
 * Sign in (or sign up) with a phone number by dispatching an SMS verification
 * code and returning a {@link ConfirmationResult} whose `confirm(code)`
 * completes sign-in.
 */
export async function signInWithPhoneNumber(
  auth: Auth,
  phoneNumber: string,
  appVerifier?: ApplicationVerifier,
): Promise<ConfirmationResult> {
  const verificationId = await startPhoneVerification(auth, phoneNumber, appVerifier);
  return {
    verificationId,
    confirm(verificationCode: string): Promise<UserCredential> {
      return signInWithCredential(
        auth,
        PhoneAuthProvider.credential(verificationId, verificationCode),
      );
    },
  };
}
