/** Project-wide Auth data shared by app-local Auth session backends. */
import type { AuthAccountStanding } from '../../sandbox/internal/auth-accounts.js';
import type { AuthAccountHistory } from '../../sandbox/internal/auth-accounts.js';
import type { StoredUser } from '../sandbox-backend-types.js';
import type { AuthFlowResolver } from '../types.js';
import type { AvatarMint } from './default-avatar.js';
import type { SessionRecord } from './session-ledger.js';

export interface AuthProjectStore {
  readonly usersByEmail: Map<string, StoredUser>;
  readonly usersByUid: Map<string, StoredUser>;
  /**
   * Uids whose record was deleted, by `deleteUser` or `clearUsers`.
   * Production refuses a deleted account's refresh token, while a session
   * whose record this sandbox never stored (a session restored into a fresh
   * sandbox) keeps refreshing (#1515), so a missing record alone does not
   * mean deleted. A reset forgets them; a full-state restore replays the
   * ones its state carries.
   */
  readonly deletedUids: Set<string>;
  /**
   * Production's `tokensValidAfterTime` per uid, in epoch milliseconds on a
   * whole second: a session authenticated before it can no longer refresh.
   * Set by a password change, by `revokeRefreshTokens`, and by deleting the
   * record, so a session held across a delete and a re-create of the uid is
   * refused, as production's new account starts with a new `validSince`.
   */
  readonly tokensValidAfterMs: Map<string, number>;
  /**
   * Every session by its key, with its last authentication: what a revocation
   * is compared with. In-page persistence saves them, so a reload resumes a
   * session with the sign-in time it had (#2018).
   */
  readonly sessionRecords: Map<string, SessionRecord>;
  readonly userDbSubscribers: Set<() => void>;
  readonly providerConfig: Map<string, boolean>;
  readonly providerConfigSubscribers: Set<() => void>;
  readonly counters: {
    nextAdminUserId: number;
    nextSmsCodeId: number;
  };
  /** Outbound SMS verification messages recorded by `sandbox.sendAuthSms`. */
  readonly smsOutbox: unknown[];
  /**
   * The project the minted ID tokens name in `iss` and `aud`, read at each
   * mint because a served host learns it after Auth starts. `undefined`
   * mints for `SANDBOX_PROJECT_ID`.
   */
  projectId: () => string | undefined;
  /**
   * Optional Identity Platform blocking trigger hooks installed by a host
   * runtime (`beforeUserCreated`, `beforeUserSignedIn`, `beforeEmailSent`,
   * `beforeSmsSent`). `null` when no blocking functions are active.
   */
  blockingHooks: unknown;
  /** Per-uid page/client HTTP(S) origin recorded at detached session mint. */
  readonly photoOriginByUid: Map<string, string>;
  /** Last HTTP(S) origin recorded on this project store, used when a uid has no per-uid entry (#581, #1244). */
  fallbackPhotoOrigin: string | null;
  /** Host-level fallback AuthFlowResolver shared with app-scoped backends when no per-app resolver or mock is staged (#1802). */
  hostFlowResolver: AuthFlowResolver | null;
  /** Host-level avatar mint shared with app-scoped backends when no per-app mint override was installed. */
  defaultAvatarMint: AvatarMint | null;
  /** Project-level Email Enumeration Protection (`true` by default for new projects). */
  emailEnumerationProtection: boolean;
  readonly emailEnumerationProtectionSubscribers: Set<() => void>;
}

export function createAuthProjectStore(): AuthProjectStore {
  return {
    usersByEmail: new Map(),
    usersByUid: new Map(),
    deletedUids: new Set(),
    tokensValidAfterMs: new Map(),
    sessionRecords: new Map(),
    userDbSubscribers: new Set(),
    providerConfig: new Map([
      ['password', true],
      ['anonymous', true],
    ]),
    providerConfigSubscribers: new Set(),
    counters: {
      nextAdminUserId: 1,
      nextSmsCodeId: 1,
    },
    smsOutbox: [],
    projectId: () => undefined,
    blockingHooks: null,
    photoOriginByUid: new Map(),
    fallbackPhotoOrigin: null,
    hostFlowResolver: null,
    defaultAvatarMint: null,
    emailEnumerationProtection: true,
    emailEnumerationProtectionSubscribers: new Set(),
  };
}

/** Where an account stands for a token refresh or an admin revocation check. */
export function accountStanding(store: AuthProjectStore, uid: string): AuthAccountStanding {
  const stored = store.usersByUid.get(uid);
  const hasRecord = stored !== undefined;
  if (hasRecord && stored.disabled) return { kind: 'disabled' };
  if (hasRecord) return { kind: 'active', tokensValidAfterMs: store.tokensValidAfterMs.get(uid) ?? null };
  if (store.deletedUids.has(uid)) return { kind: 'deleted' };
  return { kind: 'unrecorded' };
}

/**
 * Revoke a uid's refresh tokens at `nowMs`, as production does: it stores the
 * revocation on a whole second, so a session authenticated in that second
 * stays valid.
 */
export function revokeTokensAt(store: AuthProjectStore, uid: string, nowMs: number): void {
  store.tokensValidAfterMs.set(uid, Math.floor(nowMs / 1000) * 1000);
}

/** Record that the uid's record was deleted at `nowMs`. */
export function recordDeletion(store: AuthProjectStore, uid: string, nowMs: number): void {
  store.deletedUids.add(uid);
  revokeTokensAt(store, uid, nowMs);
}

/** Forget every deletion and revocation, for a reset or a full-state restore. */
export function forgetAccountHistory(store: AuthProjectStore): void {
  store.deletedUids.clear();
  store.tokensValidAfterMs.clear();
  store.photoOriginByUid.clear();
  store.smsOutbox.length = 0;
  store.emailEnumerationProtection = true;
}

/** Each account's revocation time and the deleted uids, as plain JSON. */
export function accountHistory(store: AuthProjectStore): AuthAccountHistory {
  const uids = [...store.tokensValidAfterMs.keys()].sort();
  const tokensValidAfterMs: Record<string, number> = {};
  for (const uid of uids) {
    const validAfterMs = store.tokensValidAfterMs.get(uid);
    if (validAfterMs !== undefined) {
      tokensValidAfterMs[uid] = validAfterMs;
    }
  }
  const out: AuthAccountHistory = {
    tokensValidAfterMs,
    deletedUids: [...store.deletedUids].sort(),
  };
  if (!store.emailEnumerationProtection) {
    out.emailEnumerationProtection = false;
  }
  return out;
}

/** Replace the store's deletions and revocations with `history`'s. */
export function replayAccountHistory(store: AuthProjectStore, history: AuthAccountHistory): void {
  forgetAccountHistory(store);
  for (const [uid, validAfterMs] of Object.entries(history.tokensValidAfterMs)) {
    store.tokensValidAfterMs.set(uid, validAfterMs);
  }
  for (const uid of history.deletedUids) store.deletedUids.add(uid);
  store.emailEnumerationProtection = history.emailEnumerationProtection !== false;
}

/** A session as persistence saves it. */
export interface PersistedSession {
  key: string;
  uid: string;
  authenticatedAtMs: number;
}

/**
 * The sessions with a sign-in time of their own. A session restored without
 * one has nothing to save: restoring it again without a match is the same.
 */
export function persistedSessions(store: AuthProjectStore): PersistedSession[] {
  const saved: PersistedSession[] = [];
  for (const record of store.sessionRecords.values()) {
    if (!Number.isFinite(record.authenticatedAtMs)) continue;
    saved.push({ key: record.key, uid: record.uid, authenticatedAtMs: record.authenticatedAtMs });
  }
  return saved;
}

function isPersistedSession(value: unknown): value is PersistedSession {
  const session = value as Partial<PersistedSession> | null;
  return typeof session === 'object' && session !== null
    && typeof session.key === 'string'
    && typeof session.uid === 'string'
    && typeof session.authenticatedAtMs === 'number' && Number.isFinite(session.authenticatedAtMs);
}

/**
 * Add the saved sessions a reload hands back, each sign-in time moved by
 * `shiftMs` ({@link persistedTimeShift}). A session already held keeps its
 * own record.
 */
export function restorePersistedSessions(store: AuthProjectStore, sessions: unknown, shiftMs = 0): void {
  if (!Array.isArray(sessions)) return;
  for (const session of sessions) {
    const restorable = isPersistedSession(session) && !store.sessionRecords.has(session.key);
    if (!restorable) continue;
    const authenticatedAtMs = session.authenticatedAtMs + shiftMs;
    store.sessionRecords.set(session.key, { key: session.key, uid: session.uid, authenticatedAtMs });
  }
}

/**
 * How far to move the saved times when they load onto a clock that is not
 * the one they were read on: a reload starts the sandbox on the wall clock,
 * and the saved state may have been written on a clock advanced past it.
 * Moving every saved time by the same whole seconds keeps their order against
 * each other and against new sign-ins, and keeps revocations on a whole
 * second. Zero when the save carries no clock reading.
 */
export function persistedTimeShift(savedClockMs: unknown, nowMs: number): number {
  const hasReading = typeof savedClockMs === 'number' && Number.isFinite(savedClockMs);
  if (!hasReading) return 0;
  return Math.floor((nowMs - savedClockMs) / 1000) * 1000;
}

/** `history` with every revocation time moved by `shiftMs`. */
export function shiftedHistory(history: AuthAccountHistory, shiftMs: number): AuthAccountHistory {
  const tokensValidAfterMs = Object.fromEntries(
    Object.entries(history.tokensValidAfterMs).map(([uid, validAfterMs]) => [uid, validAfterMs + shiftMs]),
  );
  const out: AuthAccountHistory = {
    tokensValidAfterMs,
    deletedUids: [...history.deletedUids],
  };
  if (history.emailEnumerationProtection === false) {
    out.emailEnumerationProtection = false;
  }
  return out;
}
