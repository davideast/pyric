/**
 * Wire protocol and public options for cross-tab sandbox sync (`BroadcastChannel`).
 *
 * Every message extends {@link TabSyncEnvelope} (`kind` + `origin`) so future
 * causal-ordering metadata (e.g. Lamport clock stamps) can be added in one place
 * without reshaping individual service payloads.
 *
 * Cloud Storage is intentionally omitted from this protocol and stays per-page.
 */

import type { WriteSandboxEvent } from '../types/events.js';
import type { SandboxSnapshot } from '../types/persistence.js';

// ─── Public types ─────────────────────────────────────────────────────────

/**
 * Minimal interface that `BroadcastChannel` satisfies. Provided as an
 * injectable seam so tests can run without a real browser channel.
 *
 * The real `BroadcastChannel` global satisfies this interface out of the
 * box — pass it directly:
 *
 * ```ts
 * sandbox.enableTabSync({
 *   channel: new BroadcastChannel('pyric:tabsync'),
 * });
 * ```
 *
 * For SSR / Node environments, the default channel construction is guarded
 * (`typeof BroadcastChannel !== 'undefined'`) so the call site doesn't need
 * to branch — a missing global just means no sync, which is fine for server
 * renders that only care about initial data.
 */
export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void;
  close(): void;
}

/**
 * Options for `sandbox.enableTabSync(options?)`. All fields are optional;
 * the defaults provide a ready-to-use configuration for browser environments.
 */
export interface TabSyncOptions {
  /**
   * The broadcast channel to use. Defaults to
   * `new BroadcastChannel('pyric:tabsync')` when omitted and
   * `BroadcastChannel` is available in the global scope.
   *
   * Pass a custom implementation for tests or Node environments.
   */
  channel?: BroadcastChannelLike;

  /**
   * A string that uniquely identifies this tab's sandbox instance.
   * Used for echo suppression (messages with `origin === originId` are
   * silently dropped) and for directing `state` replies to the requesting tab.
   *
   * Defaults to `crypto.randomUUID()` when available, otherwise a
   * counter + timestamp fallback.
   */
  originId?: string;
}

// ─── Shared envelope & service payloads ───────────────────────────────────

/** Common header carried by every tab-sync message. */
export interface TabSyncEnvelope {
  readonly kind: string;
  readonly origin: string;
}

/** Plain JSON user-pool record mirrored across pages (never includes session state). */
export interface AuthSyncUser {
  uid: string;
  email?: string;
  password?: string;
  displayName?: string;
  photoUrl?: string;
  phoneNumber?: string;
  customClaims?: Record<string, unknown>;
  emailVerified?: boolean;
  disabled?: boolean;
  providerId?: string;
  providerUserInfo?: Array<{
    providerId: string;
    uid?: string;
    displayName?: string | null;
    email?: string | null;
    phoneNumber?: string | null;
    photoURL?: string | null;
  }>;
  tenantId?: string;
  createdAt?: string;
  lastLoginAt?: string | null;
}

/** Compact incremental Auth user-pool mutation broadcast across tabs. */
export interface AuthUsersDelta {
  readonly upserted: readonly AuthSyncUser[];
  readonly deletedUids: readonly string[];
  readonly revokedTokens?: Readonly<Record<string, number>>;
}

/** Full Auth user-pool slice carried in late-join `state` replies. */
export interface AuthUsersStatePayload {
  readonly users: readonly AuthSyncUser[];
  readonly deletedUids?: readonly string[];
  readonly tokensValidAfterMs?: Readonly<Record<string, number>>;
}

/** Committed RTDB mutation applied atomically on receiving peers. */
export type RtdbSyncMutation =
  | {
      readonly method: 'set' | 'remove' | 'transaction';
      readonly path: string;
      /** Post-commit subtree at `path` (carrying inline `.priority`/`.value` when present), or `null` on delete. */
      readonly value: unknown;
      readonly groupId?: string;
      readonly groupKind?: 'batch' | 'transaction';
    }
  | {
      readonly method: 'update';
      readonly path: string;
      /** Resolved absolute-path entries (including `.priority` leaves and inline priorities) for atomic apply. */
      readonly entries: Readonly<Record<string, unknown>>;
      readonly multiPath: boolean;
      readonly groupId?: string;
      readonly groupKind?: 'batch' | 'transaction';
    }
  | {
      readonly method: 'setPriority';
      readonly path: string;
      readonly priority: string | number | null;
    };

/** Firestore state slice carried in late-join `state` replies. */
export interface FirestoreStatePayload {
  readonly documents: Readonly<Record<string, Record<string, unknown>>>;
  readonly wrappers?: Readonly<Record<string, readonly (readonly (string | number)[])[]>>;
  readonly unescapedMaps?: Readonly<Record<string, readonly (readonly (string | number)[])[]>>;
}

/** RTDB state slice across the default and named instances for late-join `state` replies. */
export interface DatabaseStatePayload {
  readonly default?: unknown;
  readonly instances?: Readonly<Record<string, unknown>>;
}

// ─── Concrete messages ────────────────────────────────────────────────────

/** Single committed Firestore write (preserved for backward compatibility). */
export interface FirestoreWriteMessage extends TabSyncEnvelope {
  readonly kind: 'write';
  readonly event: WriteSandboxEvent;
}

/** Atomic Firestore batch or transaction commit — broadcast and applied as one unit. */
export interface FirestoreGroupMessage extends TabSyncEnvelope {
  readonly kind: 'firestore-group';
  readonly groupId: string;
  readonly groupKind: 'batch' | 'transaction';
  readonly events: readonly WriteSandboxEvent[];
}

/** Committed RTDB mutation targeting either the default instance or a named instance. */
export interface RtdbCommitMessage extends TabSyncEnvelope {
  readonly kind: 'rtdb-commit';
  readonly instance?: string;
  readonly mutation: RtdbSyncMutation;
}

/** Incremental Auth user-pool update (signed-in `currentUser` stays strictly per page). */
export interface AuthUsersMessage extends TabSyncEnvelope {
  readonly kind: 'auth-users';
  readonly delta: AuthUsersDelta;
}

/** Sent on attach: "I just joined, please send me your current state." */
export interface HelloMessage extends TabSyncEnvelope {
  readonly kind: 'hello';
}

/** Reply to a `hello`: carries Firestore, RTDB (all named instances), and Auth user pool. */
export interface StateMessage extends TabSyncEnvelope {
  readonly kind: 'state';
  /** The `originId` of the tab that sent `hello` — only that tab applies this reply. */
  readonly to: string;
  /** Legacy Firestore snapshot field preserved for backward compatibility. */
  readonly snapshot: SandboxSnapshot;
  /** Firestore document state with wrapper/unescaped-map fidelity metadata. */
  readonly firestore?: FirestoreStatePayload;
  /** Realtime Database trees across the default and every named instance. */
  readonly database?: DatabaseStatePayload;
  /** Auth user pool snapshot (never carries active `currentUser` sessions). */
  readonly authUsers?: AuthUsersStatePayload;
}

export type TabSyncMessage =
  | FirestoreWriteMessage
  | FirestoreGroupMessage
  | RtdbCommitMessage
  | AuthUsersMessage
  | HelloMessage
  | StateMessage;

/** Shared re-entrancy guard that suppresses echo loops across all synced services. */
export interface TabSyncGuard {
  isApplying(): boolean;
  run<T>(fn: () => T): T;
}

/** Runtime guard checking that an incoming channel payload has a valid tab-sync envelope. */
export function isTabSyncMessage(v: unknown): v is TabSyncMessage {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as Record<string, unknown>).kind === 'string' &&
    typeof (v as Record<string, unknown>).origin === 'string'
  );
}
