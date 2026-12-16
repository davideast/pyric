/**
 * Phone-number verification sessions, emulator-style test phone number overrides,
 * and OTP code validation for `pyric/auth`.
 *
 * State is attached to `AuthProjectStore` via a `WeakMap` so `sandbox-backend.ts`
 * and `project-store.ts` remain compact and decoupled.
 */
import { getClock } from '../../sandbox/clock.js';
import { randomUuid } from '../../sandbox/internal/random-uuid.js';
import { makeAuthError } from '../auth-errors.js';
import { ProviderId } from '../enums.js';
import { SandboxBackend } from '../sandbox-backend.js';
import { targetOf } from '../target.js';
import type { Auth, User } from '../types.js';
import type { ApplicationVerifier, PhoneInfoOptions } from '../types-mfa.js';
import { sendBlockedAuthSms } from './blocking-dispatch.js';
import {
  applyBeforeCreateResponseToInit,
  getAuthBlockingHooks,
  hasBeforeCreateHook,
  hasBeforeSignInHook,
} from './blocking-hooks.js';
import { runBeforeSignInHook } from './blocking-sign-in.js';
import type { AuthProjectStore } from './project-store.js';
import { normalizeTenantScope } from './tenant-isolation.js';

const DEFAULT_VERIFICATION_TTL_MS = 15 * 60 * 1000;
const E164_PHONE_PATTERN = /^\+[1-9]\d{4,14}$/;

export type PhoneVerificationKind = 'singleFactor' | 'mfa-enroll' | 'mfa-signIn' | 'any';

export interface PendingPhoneVerification {
  readonly verificationId: string;
  readonly phoneNumber: string;
  readonly code: string;
  readonly tenantId: string | null;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  consumed: boolean;
  readonly expired: boolean;
  readonly kind?: PhoneVerificationKind;
  readonly uid?: string;
  readonly enrollmentId?: string;
  readonly mfaPendingCredential?: string;
}

export interface MockPhoneVerificationSpec {
  readonly phoneNumber: string;
  readonly code: string;
  readonly tenantId?: string | null;
  readonly expired?: boolean;
  readonly expiresInMs?: number;
}

interface PhoneVerificationState {
  readonly verifications: Map<string, PendingPhoneVerification>;
  readonly testPhoneNumbers: Map<string, string>;
  nextSerial: number;
}

const PHONE_STORES = new WeakMap<AuthProjectStore, PhoneVerificationState>();

function phoneStoreFor(auth: Auth): { store: PhoneVerificationState; backend: SandboxBackend; nowMs: number } {
  const target = targetOf(auth);
  const projectStore = SandboxBackend.projectStoreOf(target.backend);
  let store = PHONE_STORES.get(projectStore);
  if (store === undefined) {
    store = {
      verifications: new Map(),
      testPhoneNumbers: new Map(),
      nextSerial: 1,
    };
    PHONE_STORES.set(projectStore, store);
  }
  return {
    store,
    backend: target.backend,
    nowMs: getClock(target.sandbox).now(),
  };
}

export function validatePhoneNumber(phoneNumber: unknown): string {
  if (typeof phoneNumber !== 'string' || phoneNumber.trim() === '') {
    throw makeAuthError('auth/missing-phone-number', 'Missing phone number.');
  }
  if (!E164_PHONE_PATTERN.test(phoneNumber)) {
    throw makeAuthError(
      'auth/invalid-phone-number',
      'The phone number must be a valid E.164 string.',
    );
  }
  return phoneNumber;
}

export function assertNonEmptyVerificationCode(code: unknown): string {
  if (typeof code !== 'string' || code.trim() === '') {
    throw makeAuthError(
      'auth/missing-verification-code',
      'The SMS verification code cannot be empty.',
    );
  }
  return code;
}

export function assertNonEmptyVerificationId(verificationId: unknown): string {
  if (typeof verificationId !== 'string' || verificationId.trim() === '') {
    throw makeAuthError(
      'auth/missing-verification-id',
      'The verification ID cannot be empty.',
    );
  }
  return verificationId;
}

export async function resolveApplicationVerifierToken(
  auth: Auth,
  applicationVerifier: ApplicationVerifier | undefined,
): Promise<void> {
  const appVerificationDisabled = auth.settings?.appVerificationDisabledForTesting === true;
  if (applicationVerifier === undefined || applicationVerifier === null) {
    if (appVerificationDisabled) {
      return;
    }
    throw makeAuthError(
      'auth/missing-app-credential',
      'An ApplicationVerifier (such as RecaptchaVerifier) is required for phone authentication.',
    );
  }
  if (
    typeof applicationVerifier !== 'object' ||
    typeof applicationVerifier.verify !== 'function' ||
    typeof applicationVerifier.type !== 'string'
  ) {
    throw makeAuthError(
      'auth/argument-error',
      'applicationVerifier must implement ApplicationVerifier ({ type, verify() }).',
    );
  }
  const token = await applicationVerifier.verify();
  if (typeof token !== 'string' || token.trim() === '') {
    throw makeAuthError(
      'auth/invalid-app-credential',
      'ApplicationVerifier.verify() must resolve to a non-empty token string.',
    );
  }
}

/** Configure an emulator-style test phone number with a fixed OTP verification code. */
export function setTestPhoneNumber(
  auth: Auth,
  phoneNumber: string,
  verificationCode: string,
): void {
  const validPhone = validatePhoneNumber(phoneNumber);
  const validCode = assertNonEmptyVerificationCode(verificationCode);
  const { store } = phoneStoreFor(auth);
  store.testPhoneNumbers.set(validPhone, validCode);
}

/** Remove a configured test phone number. */
export function removeTestPhoneNumber(auth: Auth, phoneNumber: string): boolean {
  const { store } = phoneStoreFor(auth);
  return store.testPhoneNumbers.delete(phoneNumber);
}

/** Clear all configured test phone numbers on this sandbox project store. */
export function clearTestPhoneNumbers(auth: Auth): void {
  const { store } = phoneStoreFor(auth);
  store.testPhoneNumbers.clear();
}

/** List configured test phone numbers as `{ phoneNumber, verificationCode }` pairs. */
export function listTestPhoneNumbers(
  auth: Auth,
): Array<{ phoneNumber: string; verificationCode: string }> {
  const { store } = phoneStoreFor(auth);
  return [...store.testPhoneNumbers.entries()].map(([phoneNumber, verificationCode]) => ({
    phoneNumber,
    verificationCode,
  }));
}

/** Stage a known verification ID + OTP code (including `expired: true` for expiry tests). */
export function stagePhoneVerificationCode(
  auth: Auth,
  verificationId: string,
  spec: MockPhoneVerificationSpec,
): void {
  const validId = assertNonEmptyVerificationId(verificationId);
  const validPhone = validatePhoneNumber(spec.phoneNumber);
  const validCode = assertNonEmptyVerificationCode(spec.code);
  const { store, backend, nowMs } = phoneStoreFor(auth);
  const tenantId = normalizeTenantScope(
    spec.tenantId === undefined ? backend.getTenantId() : spec.tenantId,
  );
  const ttlMs = spec.expiresInMs ?? DEFAULT_VERIFICATION_TTL_MS;
  store.verifications.set(validId, {
    verificationId: validId,
    phoneNumber: validPhone,
    code: validCode,
    tenantId,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
    consumed: false,
    expired: spec.expired === true,
    kind: 'any',
  });
}

/** Read-only lookup of a pending phone verification session's phone number and tenant. */
export function peekPhoneVerification(
  auth: Auth,
  verificationId: string | undefined,
): { phoneNumber: string; tenantId: string | null; kind: PhoneVerificationKind } | null {
  if (typeof verificationId !== 'string' || verificationId.trim() === '') {
    return null;
  }
  const { store } = phoneStoreFor(auth);
  const entry = store.verifications.get(verificationId);
  if (entry === undefined) {
    return null;
  }
  return {
    phoneNumber: entry.phoneNumber,
    tenantId: entry.tenantId,
    kind: entry.kind ?? 'singleFactor',
  };
}

/** Issue and store a pending phone verification session (single-factor or MFA). */
export async function issuePhoneVerificationCode(
  auth: Auth,
  params: {
    phoneNumber: string;
    smsType: 'SIGN_IN_OR_SIGN_UP' | 'MULTI_FACTOR_ENROLLMENT' | 'MULTI_FACTOR_SIGN_IN';
    kind: PhoneVerificationKind;
    applicationVerifier?: ApplicationVerifier;
    explicitTenantId?: string | null;
    uid?: string;
    enrollmentId?: string;
    mfaPendingCredential?: string;
    requirePhoneProvider?: boolean;
  },
): Promise<string> {
  const phoneNumber = validatePhoneNumber(params.phoneNumber);
  const { store, backend, nowMs } = phoneStoreFor(auth);
  if (params.requirePhoneProvider !== false) {
    backend.assertProviderEnabled(ProviderId.PHONE);
  }
  await resolveApplicationVerifierToken(auth, params.applicationVerifier);

  const effectiveTenant = normalizeTenantScope(
    params.explicitTenantId === undefined ? backend.getTenantId() : params.explicitTenantId,
  );
  const fixedTestCode = store.testPhoneNumbers.get(phoneNumber);

  let verificationId: string;
  let code: string;
  if (fixedTestCode !== undefined) {
    verificationId = `sandbox-phone-test-${store.nextSerial++}`;
    code = fixedTestCode;
  } else {
    const sms = await sendBlockedAuthSms(auth, {
      phoneNumber,
      smsType: params.smsType,
      uid: params.uid,
      tenantId: effectiveTenant,
    });
    verificationId = sms.verificationId;
    code = sms.code;
  }

  store.verifications.set(verificationId, {
    verificationId,
    phoneNumber,
    code,
    tenantId: effectiveTenant,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + DEFAULT_VERIFICATION_TTL_MS,
    consumed: false,
    expired: false,
    kind: params.kind,
    uid: params.uid,
    enrollmentId: params.enrollmentId,
    mfaPendingCredential: params.mfaPendingCredential,
  });
  return verificationId;
}

/** Verify `(verificationId, verificationCode)` against pending phone verifications without mutating users. */
export function verifyPhoneVerificationCode(
  auth: Auth,
  params: {
    verificationId?: string;
    verificationCode?: string;
    tenantId?: string | null;
    allowedKinds?: readonly PhoneVerificationKind[];
    requirePhoneProvider?: boolean;
  },
): PendingPhoneVerification | null {
  const { store, backend, nowMs } = phoneStoreFor(auth);
  if (params.requirePhoneProvider !== false) {
    backend.assertProviderEnabled(ProviderId.PHONE);
  }
  const verificationId = assertNonEmptyVerificationId(params.verificationId);
  const verificationCode = assertNonEmptyVerificationCode(params.verificationCode);

  const entry = store.verifications.get(verificationId);
  if (entry === undefined) {
    return null;
  }
  const entryKind = entry.kind ?? 'singleFactor';
  if (
    params.allowedKinds !== undefined &&
    entryKind !== 'any' &&
    !params.allowedKinds.includes(entryKind)
  ) {
    throw makeAuthError(
      'auth/invalid-verification-id',
      'The verification ID used to create the phone auth credential is invalid.',
    );
  }
  if (entry.expired || entry.consumed || nowMs > entry.expiresAtMs) {
    throw makeAuthError(
      'auth/code-expired',
      'The SMS verification code has expired. Please re-send the verification code to try again.',
    );
  }
  if (verificationCode !== entry.code) {
    throw makeAuthError(
      'auth/invalid-verification-code',
      'The SMS verification code used to create the phone auth credential is invalid.',
    );
  }
  const effectiveTenant = normalizeTenantScope(
    params.tenantId === undefined ? backend.getTenantId() : params.tenantId,
  );
  if (entry.tenantId !== effectiveTenant) {
    throw makeAuthError(
      'auth/tenant-id-mismatch',
      "The provided tenant ID does not match the verification session's tenant ID.",
    );
  }
  entry.consumed = true;
  return entry;
}

/**
 * Start a single-factor phone verification flow: validate phone/verifier,
 * check provider enablement, dispatch SMS (or match a test phone number),
 * and record the pending verification session.
 */
export async function startPhoneVerification(
  auth: Auth,
  options: PhoneInfoOptions | string,
  applicationVerifier?: ApplicationVerifier,
  explicitTenantId?: string | null,
): Promise<string> {
  let rawPhone: unknown;
  if (typeof options === 'string') {
    rawPhone = options;
  } else if (typeof options === 'object' && options !== null) {
    if ('session' in options) {
      throw makeAuthError(
        'auth/operation-not-supported-in-this-environment',
        'Multi-factor phone verification requires MFA session support.',
      );
    }
    rawPhone = options.phoneNumber;
  }
  const phoneNumber = validatePhoneNumber(rawPhone);
  return await issuePhoneVerificationCode(auth, {
    phoneNumber,
    smsType: 'SIGN_IN_OR_SIGN_UP',
    kind: 'singleFactor',
    applicationVerifier,
    explicitTenantId,
    requirePhoneProvider: true,
  });
}

export interface VerifiedPhoneSignInOutcome {
  readonly user: User;
  readonly isNewUser: boolean;
  readonly sessionClaims?: Record<string, unknown>;
}

/**
 * Verify a `(verificationId, verificationCode)` pair against pending phone
 * verification sessions and resolve or create the tenant-scoped phone user.
 * Returns `null` when `verificationId` is not a recorded session so
 * `signInWithCredential` can fall back to `sandbox.mockSignInResult` if staged.
 */
export async function verifyPhoneCodeAndResolveUser(
  auth: Auth,
  params: {
    verificationId?: string;
    verificationCode?: string;
    tenantId?: string | null;
    stageForCurrentUser?: boolean;
  },
): Promise<VerifiedPhoneSignInOutcome | null> {
  const entry = verifyPhoneVerificationCode(auth, {
    verificationId: params.verificationId,
    verificationCode: params.verificationCode,
    tenantId: params.tenantId,
    allowedKinds: ['singleFactor', 'any'],
    requirePhoneProvider: true,
  });
  if (entry === null) {
    return null;
  }
  const { backend, nowMs } = phoneStoreFor(auth);
  const effectiveTenant = entry.tenantId;
  const projectStore = SandboxBackend.projectStoreOf(backend);
  const existing = [...projectStore.usersByUid.values()].find(
    (candidate) =>
      normalizeTenantScope(candidate.tenantId) === effectiveTenant &&
      candidate.phoneNumber === entry.phoneNumber,
  );

  if (existing !== undefined) {
    backend.assertSignInAllowed(existing.uid);
    if (!existing.providerUserInfo.some((p) => p.providerId === ProviderId.PHONE)) {
      existing.providerUserInfo.push({ providerId: ProviderId.PHONE });
    }
    if (hasBeforeSignInHook(auth)) {
      const outcome = await runBeforeSignInHook(auth, {
        uid: existing.uid,
        signInMethod: ProviderId.PHONE,
        tenantId: effectiveTenant,
        stageForCurrentUser: params.stageForCurrentUser,
      });
      return {
        user: outcome.user,
        isNewUser: false,
        sessionClaims: outcome.sessionClaims,
      };
    }
    return {
      user: backend.buildUserFromStored(existing),
      isNewUser: false,
    };
  }

  const uid = `phone-${randomUuid()}`;
  const beforeCreate = getAuthBlockingHooks(auth)?.beforeCreate;
  let created;
  if (beforeCreate !== undefined) {
    const createdAtIso = new Date(nowMs).toISOString();
    const response = await beforeCreate({
      userRecord: {
        uid,
        email: null,
        emailVerified: false,
        displayName: null,
        photoURL: null,
        phoneNumber: entry.phoneNumber,
        disabled: false,
        creationTime: createdAtIso,
        lastSignInTime: null,
        providerData: [
          {
            uid: entry.phoneNumber,
            phoneNumber: entry.phoneNumber,
            providerId: ProviderId.PHONE,
          },
        ],
        tenantId: effectiveTenant,
      },
      signInMethod: ProviderId.PHONE,
      tenantId: effectiveTenant,
    });
    const { init, clearPhotoUrl } = applyBeforeCreateResponseToInit(
      {
        uid,
        phoneNumber: entry.phoneNumber,
        tenantId: effectiveTenant,
        providerUserInfo: [{ providerId: ProviderId.PHONE }],
      },
      response,
    );
    created = SandboxBackend.commitBlockedAccount(backend, init, {
      signInProviderId: ProviderId.PHONE,
      clearPhotoUrl,
    });
  } else {
    created = SandboxBackend.commitBlockedAccount(
      backend,
      {
        uid,
        phoneNumber: entry.phoneNumber,
        tenantId: effectiveTenant,
        providerUserInfo: [{ providerId: ProviderId.PHONE }],
      },
      { signInProviderId: ProviderId.PHONE },
    );
  }

  backend.assertSignInAllowed(created.uid);
  if (hasBeforeSignInHook(auth)) {
    const outcome = await runBeforeSignInHook(auth, {
      uid: created.uid,
      signInMethod: ProviderId.PHONE,
      tenantId: effectiveTenant,
      stageForCurrentUser: params.stageForCurrentUser,
    });
    return {
      user: outcome.user,
      isNewUser: true,
      sessionClaims: outcome.sessionClaims,
    };
  }
  return {
    user: backend.buildUserFromStored(created),
    isNewUser: true,
  };
}
