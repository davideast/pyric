/**
 * SharedWorker protocol — Auth TOTP MFA wire types and operations.
 */

export interface SerializedMfaInfo {
  readonly uid: string;
  readonly displayName?: string | null;
  readonly enrollmentTime: string;
  readonly factorId: 'totp' | 'phone';
  readonly phoneNumber?: string;
}

export interface SerializedTotpStartResponse {
  readonly secretKey: string;
  readonly hashingAlgorithm: string;
  readonly codeLength: number;
  readonly codeIntervalSeconds: number;
  readonly enrollmentCompletionDeadline: string;
  readonly sessionInfo: string;
  readonly defaultAccountName: string;
  readonly defaultIssuer: string;
}

export type AuthMfaOpMessage =
  | {
      t: 'op';
      id: string;
      method: 'auth.mfaGetSession';
      uid?: string;
      tenantId?: string | null;
      sessionKey?: string;
    }
  | {
      t: 'op';
      id: string;
      method: 'auth.mfaStartTotpEnrollment';
      uid?: string;
      tenantId?: string | null;
      sessionKey?: string;
    }
  | {
      t: 'op';
      id: string;
      method: 'auth.mfaEnrollTotp';
      uid?: string;
      tenantId?: string | null;
      sessionKey?: string;
      sessionInfo: string;
      verificationCode: string;
      displayName?: string | null;
    }
  | {
      t: 'op';
      id: string;
      method: 'auth.mfaEnrollPhone';
      uid?: string;
      tenantId?: string | null;
      sessionKey?: string;
      verificationId: string;
      verificationCode: string;
      displayName?: string | null;
    }
  | {
      t: 'op';
      id: string;
      method: 'auth.mfaUnenroll';
      uid?: string;
      tenantId?: string | null;
      sessionKey?: string;
      mfaEnrollmentId: string;
    }
  | {
      t: 'op';
      id: string;
      method: 'auth.mfaResolveSignIn';
      mfaPendingCredential: string;
      mfaEnrollmentId?: string;
      factorId?: 'totp' | 'phone';
      verificationId?: string;
      verificationCode: string;
      tenantId?: string | null;
    };
