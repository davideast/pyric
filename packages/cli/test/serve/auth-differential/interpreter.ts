/**
 * Executes an Auth `Sequence` against a single plane (`sandbox` or `hosted`)
 * and captures step outcomes, observer event streams, quiescent `currentUser`,
 * admin user pool, and bundle round-trip user pool.
 */

import { mintCustomToken } from 'pyric/sandbox/internal';
import type { StepOutcome, Trace } from './compare.js';
import { CUSTOM_UID_POOL, type AuthStep, type Sequence } from './sequence.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyFn = (...args: any[]) => any;

export interface AuthSurface {
  getAuth: AnyFn;
  createUserWithEmailAndPassword: AnyFn;
  signInWithEmailAndPassword: AnyFn;
  signInAnonymously: AnyFn;
  signInWithCustomToken: AnyFn;
  signOut: AnyFn;
  updateProfile: AnyFn;
  updateEmail: AnyFn;
  updatePassword: AnyFn;
  reauthenticateWithCredential: AnyFn;
  linkWithCredential: AnyFn;
  unlink: AnyFn;
  reload: AnyFn;
  deleteUser: AnyFn;
  getIdTokenResult: AnyFn;
  onAuthStateChanged: AnyFn;
  onIdTokenChanged: AnyFn;
  EmailAuthProvider: { credential(email: string, password: string): unknown };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export interface AdminUserSnapshot {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  displayName: string | null;
  photoURL: string | null;
  disabled: boolean;
  isAnonymous: boolean;
  customClaims: Record<string, unknown>;
  providerIds: string[];
}

export interface PlaneSession {
  auth: AuthSurface;
  app: unknown;
  adminUpdateUser(uid: string, patch: { customClaims?: Record<string, unknown>; disabled?: boolean }): Promise<void>;
  adminRevokeRefreshTokens(uid: string): Promise<void>;
  adminListUsers(): Promise<AdminUserSnapshot[]>;
  verifyBundleRoundTrip(): Promise<AdminUserSnapshot[]>;
  advanceClock(deltaMs: number): Promise<void>;
  settle(hasActiveListeners?: boolean): Promise<void>;
  close(): Promise<void>;
}

const RESERVED_CLAIMS = new Set([
  'aud',
  'auth_time',
  'email',
  'email_verified',
  'exp',
  'firebase',
  'iat',
  'iss',
  'name',
  'phone_number',
  'picture',
  'sub',
  'user_id',
]);

const CUSTOM_UID_SET = new Set<string>(CUSTOM_UID_POOL);

export function formatErrorOutcome(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code.length > 0) {
    return `code=${code}`;
  }
  if (error instanceof TypeError) {
    return 'TypeError';
  }
  const name = (error as { name?: unknown } | null)?.name;
  if (typeof name === 'string' && name.length > 0) {
    return `name=${name}`;
  }
  return `error=${String(error).slice(0, 80)}`;
}

interface UserLike {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  displayName: string | null;
  photoURL: string | null;
  isAnonymous: boolean;
  providerData?: ReadonlyArray<{ providerId?: string; email?: string | null; displayName?: string | null; photoURL?: string | null }>;
}

function serializeUser(user: UserLike | null | undefined): Record<string, unknown> | null {
  if (user === null || user === undefined) {
    return null;
  }
  const providerIds = [...new Set((user.providerData ?? []).map((p) => String(p.providerId ?? '')).filter(Boolean))].sort();
  return {
    uid: user.uid,
    email: user.email ?? null,
    emailVerified: Boolean(user.emailVerified),
    displayName: user.displayName ?? null,
    photoURL: user.photoURL ?? null,
    isAnonymous: Boolean(user.isAnonymous),
    providerIds,
  };
}

function extractCustomClaims(claims: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (claims === undefined) return out;
  for (const key of Object.keys(claims).sort()) {
    if (!RESERVED_CLAIMS.has(key)) {
      out[key] = claims[key];
    }
  }
  return out;
}

export function normalizeAdminUserRecord(record: Record<string, unknown>): AdminUserSnapshot {
  const rawProviders = Array.isArray(record.providerData) ? record.providerData : [];
  const providerIds = [
    ...new Set(
      rawProviders
        .map((p) => (p && typeof p === 'object' ? String((p as { providerId?: unknown }).providerId ?? '') : ''))
        .filter(Boolean),
    ),
  ].sort();
  const rawClaims = record.customClaims;
  const customClaims =
    rawClaims !== null && typeof rawClaims === 'object' && !Array.isArray(rawClaims)
      ? extractCustomClaims(rawClaims as Record<string, unknown>)
      : {};
  return {
    uid: String(record.uid ?? ''),
    email: typeof record.email === 'string' ? record.email : null,
    emailVerified: Boolean(record.emailVerified),
    displayName: typeof record.displayName === 'string' ? record.displayName : null,
    photoURL: typeof record.photoURL === 'string' ? record.photoURL : null,
    disabled: Boolean(record.disabled),
    isAnonymous: Boolean(record.isAnonymous),
    customClaims,
    providerIds,
  };
}

function resolveTargetUid(
  target: 'current' | 'known' | 'missing',
  targetIndex: number,
  currentUser: UserLike | null,
  knownUids: readonly string[],
): string {
  if (target === 'missing') {
    return 'missing-uid-999';
  }
  if (target === 'current' && currentUser !== null) {
    return currentUser.uid;
  }
  if (knownUids.length > 0) {
    return knownUids[targetIndex % knownUids.length]!;
  }
  return 'missing-uid-999';
}

export async function runSequence(sequence: Sequence, session: PlaneSession): Promise<Trace> {
  const auth = session.auth;
  const authHandle = auth.getAuth(session.app) as { currentUser: UserLike | null };

  const steps: StepOutcome[] = [];
  const events: Record<string, unknown[]> = {};
  const listeners = new Map<number, () => void>();
  const generatedUids: string[] = [];
  const knownUids: string[] = [];

  const rememberUid = (uid: string): void => {
    if (!CUSTOM_UID_SET.has(uid) && !generatedUids.includes(uid)) {
      generatedUids.push(uid);
    }
    if (!knownUids.includes(uid)) {
      knownUids.push(uid);
    }
  };

  for (const step of sequence.steps) {
    const hadListenersBefore = listeners.size > 0;
    try {
      const outcome = await executeStep(
        step,
        session,
        authHandle,
        events,
        listeners,
        knownUids,
        rememberUid,
      );
      steps.push({ ok: outcome });
    } catch (error) {
      steps.push({ error: formatErrorOutcome(error) });
    }
    if (hadListenersBefore || listeners.size > 0) {
      await session.settle(true);
    }
  }

  const hadEndListeners = listeners.size > 0;
  for (const unsubscribe of listeners.values()) {
    unsubscribe();
  }
  listeners.clear();
  if (hadEndListeners) {
    await session.settle(true);
  }

  // Ensure any remaining generated UIDs in the admin list are tracked deterministically.
  const adminUsers = await session.adminListUsers();
  const bundleUsers = await session.verifyBundleRoundTrip();

  return {
    seed: sequence.seed,
    steps,
    events,
    currentUser: serializeUser(authHandle.currentUser),
    adminUsers,
    bundleUsers,
    generatedUids,
  };
}

async function executeStep(
  step: AuthStep,
  session: PlaneSession,
  authHandle: { currentUser: UserLike | null },
  events: Record<string, unknown[]>,
  listeners: Map<number, () => void>,
  knownUids: readonly string[],
  rememberUid: (uid: string) => void,
): Promise<unknown> {
  const auth = session.auth;

  switch (step.op) {
    case 'createUser': {
      const cred = await auth.createUserWithEmailAndPassword(authHandle, step.email, step.password);
      rememberUid(String(cred.user.uid));
      return serializeUser(cred.user);
    }

    case 'signInEmail': {
      const cred = await auth.signInWithEmailAndPassword(authHandle, step.email, step.password);
      rememberUid(String(cred.user.uid));
      return serializeUser(cred.user);
    }

    case 'signInAnon': {
      const cred = await auth.signInAnonymously(authHandle);
      rememberUid(String(cred.user.uid));
      return serializeUser(cred.user);
    }

    case 'signInCustom': {
      const token = step.malformed
        ? 'not-a-valid-jwt'
        : mintCustomToken({
            uid: step.uid,
            ...(step.claims !== undefined ? { claims: step.claims } : {}),
          });
      const cred = await auth.signInWithCustomToken(authHandle, token);
      rememberUid(String(cred.user.uid));
      return serializeUser(cred.user);
    }

    case 'updateProfile': {
      const user = authHandle.currentUser;
      if (user === null) {
        return 'no-user';
      }
      const patch: { displayName?: string | null; photoURL?: string | null } = {};
      if ('displayName' in step) patch.displayName = step.displayName;
      if ('photoURL' in step) patch.photoURL = step.photoURL;
      await auth.updateProfile(user, patch);
      return serializeUser(authHandle.currentUser);
    }

    case 'updateEmail': {
      const user = authHandle.currentUser;
      if (user === null) {
        return 'no-user';
      }
      await auth.updateEmail(user, step.email);
      return serializeUser(authHandle.currentUser);
    }

    case 'updatePassword': {
      const user = authHandle.currentUser;
      if (user === null) {
        return 'no-user';
      }
      await auth.updatePassword(user, step.password);
      return serializeUser(authHandle.currentUser);
    }

    case 'reauthenticate': {
      const user = authHandle.currentUser;
      if (user === null) {
        return 'no-user';
      }
      const cred = auth.EmailAuthProvider.credential(step.email, step.password);
      const res = await auth.reauthenticateWithCredential(user, cred);
      return { operationType: res.operationType, user: serializeUser(res.user) };
    }

    case 'linkEmail': {
      const user = authHandle.currentUser;
      if (user === null) {
        return 'no-user';
      }
      const cred = auth.EmailAuthProvider.credential(step.email, step.password);
      const res = await auth.linkWithCredential(user, cred);
      return { operationType: res.operationType, user: serializeUser(res.user) };
    }

    case 'unlinkProvider': {
      const user = authHandle.currentUser;
      if (user === null) {
        return 'no-user';
      }
      const updated = await auth.unlink(user, step.providerId);
      return serializeUser(updated);
    }

    case 'getTokenResult': {
      const user = authHandle.currentUser;
      if (user === null) {
        return 'no-user';
      }
      const res = (await auth.getIdTokenResult(user, step.forceRefresh)) as {
        token: string;
        signInProvider: string | null;
        claims: Record<string, unknown>;
      };
      return {
        hasToken: typeof res.token === 'string' && res.token.length > 0,
        signInProvider: res.signInProvider ?? null,
        customClaims: extractCustomClaims(res.claims),
      };
    }

    case 'reload': {
      const user = authHandle.currentUser;
      if (user === null) {
        return 'no-user';
      }
      await auth.reload(user);
      return serializeUser(authHandle.currentUser);
    }

    case 'signOut': {
      await auth.signOut(authHandle);
      return serializeUser(authHandle.currentUser);
    }

    case 'deleteUser': {
      const user = authHandle.currentUser;
      if (user === null) {
        return 'no-user';
      }
      await auth.deleteUser(user);
      return serializeUser(authHandle.currentUser);
    }

    case 'adminSetClaims': {
      const uid = resolveTargetUid(step.target, step.targetIndex, authHandle.currentUser, knownUids);
      await session.adminUpdateUser(uid, { customClaims: step.claims });
      return { uid, customClaims: step.claims };
    }

    case 'adminSetDisabled': {
      const uid = resolveTargetUid(step.target, step.targetIndex, authHandle.currentUser, knownUids);
      await session.adminUpdateUser(uid, { disabled: step.disabled });
      return { uid, disabled: step.disabled };
    }

    case 'adminRevokeTokens': {
      const uid = resolveTargetUid(step.target, step.targetIndex, authHandle.currentUser, knownUids);
      // Advance by 2 seconds so tokensValidAfterTime strictly exceeds auth_time
      // (production stores revocation on whole-second boundaries).
      await session.advanceClock(2_000);
      await session.adminRevokeRefreshTokens(uid);
      return { uid, revoked: true };
    }

    case 'advanceClock': {
      await session.advanceClock(step.deltaMs);
      return { deltaMs: step.deltaMs };
    }

    case 'listenAuth': {
      const key = `L${step.id} ${step.kind}`;
      const log: unknown[] = [];
      events[key] = log;
      const subscribe = step.kind === 'authState' ? auth.onAuthStateChanged : auth.onIdTokenChanged;
      const unsub = subscribe(authHandle, (u: UserLike | null) => {
        log.push(serializeUser(u));
      });
      listeners.set(step.id, unsub);
      return null;
    }

    case 'unlistenAuth': {
      const unsub = listeners.get(step.id);
      if (unsub !== undefined) {
        unsub();
        listeners.delete(step.id);
      }
      return null;
    }
  }
}
