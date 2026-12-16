import { FirebaseError } from 'pyric/app';
import * as inPage from 'pyric/auth';
import * as wc from '../worker/client/auth.js';
import * as workerPhone from '../worker/client/auth-phone.js';
import { afterPageBackend } from './page-backend-wait.js';
import { useWorker } from './worker-runtime.js';

export { PhoneAuthCredential, RecaptchaVerifier } from 'pyric/auth';

const WORKER_PROVIDER_AUTH = new WeakMap<ServedWorkerPhoneAuthProvider, inPage.Auth>();

class ServedWorkerPhoneAuthProvider {
  static readonly PROVIDER_ID = inPage.PhoneAuthProvider.PROVIDER_ID;
  static readonly PHONE_SIGN_IN_METHOD = inPage.PhoneAuthProvider.PHONE_SIGN_IN_METHOD;
  readonly providerId = inPage.PhoneAuthProvider.PROVIDER_ID;

  constructor(auth: inPage.Auth) {
    WORKER_PROVIDER_AUTH.set(this, auth);
  }

  verifyPhoneNumber(
    phoneOptions: inPage.PhoneInfoOptions | string,
    applicationVerifier?: inPage.ApplicationVerifier,
  ): Promise<string> {
    const auth = WORKER_PROVIDER_AUTH.get(this);
    if (auth === undefined) {
      return Promise.reject(new Error('PhoneAuthProvider: missing Auth instance.'));
    }
    let phoneNumber = '';
    if (typeof phoneOptions === 'string') {
      phoneNumber = phoneOptions;
    } else if (typeof phoneOptions === 'object' && phoneOptions !== null) {
      if ('session' in phoneOptions) {
        return Promise.reject(
          new FirebaseError(
            'auth/operation-not-supported-in-this-environment',
            'Multi-factor phone verification requires MFA session support.',
          ),
        );
      }
      if (typeof phoneOptions.phoneNumber === 'string') {
        phoneNumber = phoneOptions.phoneNumber;
      }
    }
    return workerPhone.verifyWorkerPhoneNumber(
      auth as unknown as wc.ClientAuth,
      phoneNumber,
      applicationVerifier,
    );
  }

  static credential(
    verificationId: string,
    verificationCode: string,
  ): inPage.PhoneAuthCredential {
    return inPage.PhoneAuthProvider.credential(verificationId, verificationCode);
  }

  static credentialFromResult(
    userCredential: inPage.UserCredential,
  ): inPage.AuthCredential | null {
    return inPage.PhoneAuthProvider.credentialFromResult(userCredential);
  }

  static credentialFromError(error: FirebaseError): inPage.AuthCredential | null {
    return inPage.PhoneAuthProvider.credentialFromError(error);
  }
}

async function workerSignInWithPhoneNumber(
  auth: inPage.Auth,
  phoneNumber: string,
  applicationVerifier?: inPage.ApplicationVerifier,
): Promise<inPage.ConfirmationResult> {
  const clientAuth = auth as unknown as wc.ClientAuth;
  const verificationId = await workerPhone.verifyWorkerPhoneNumber(
    clientAuth,
    phoneNumber,
    applicationVerifier,
  );
  return {
    verificationId,
    async confirm(verificationCode: string): Promise<inPage.UserCredential> {
      const credential = inPage.PhoneAuthProvider.credential(verificationId, verificationCode);
      return await wc.signInWithCredential(
        clientAuth,
        credential as never,
      ) as unknown as inPage.UserCredential;
    },
  };
}

export const PhoneAuthProvider = (
  useWorker ? ServedWorkerPhoneAuthProvider : inPage.PhoneAuthProvider
) as typeof inPage.PhoneAuthProvider;

export const signInWithPhoneNumber = (
  useWorker ? workerSignInWithPhoneNumber : afterPageBackend(inPage.signInWithPhoneNumber)
) as typeof inPage.signInWithPhoneNumber;
