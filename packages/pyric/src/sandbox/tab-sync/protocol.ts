/**
 * Wire protocol and public options for cross-tab sandbox sync (`BroadcastChannel`).
 *
 * Every message extends {@link TabSyncEnvelope} (`kind` + `origin`). Mutation
 * messages carry a per-sandbox Lamport {@link WriteStamp} (`{ lamport, origin }`)
 * for deterministic last-writer-wins convergence across concurrent writers, and
 * late-join `state` replies carry `{ lamport, stamps, hasLiveMutation }` so
 * startup-seeded peers cleanly adopt live peer state.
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
 * Logical clock stamp attached to every replicated mutation and tracked per
 * key for deterministic concurrent-writer convergence.
 *
 * Higher `lamport` wins; ties break lexicographically on `origin`.
 * Seeded fixture data carries `{ lamport: 0, origin: '' }`, which is strictly
 * older than every live mutation (`lamport >= 1`).
 */
export interface WriteStamp {
  readonly lamport: number;
  readonly origin: string;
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
   * silently dropped), for deterministic LWW tie-breaking when two peers
   * write concurrently at the same Lamport clock value, and for directing
   * `state` replies to the requesting tab.
   *
   * Defaults to `crypto.randomUUID()` when available, otherwise a
   * counter + timestamp fallback.
   */
  originId?: string;

  /**
   * Optional timeout in milliseconds for `handle.ready` to wait for an
   * existing peer's `state` reply before resolving with `false` (no peer
   * adopted). Defaults to `50` when `.ready` is accessed.
   */
  waitForPeerMs?: number;
}

/**
 * Callable handle returned by `sandbox.enableTabSync(options?)`.
 *
 * Backward-compatible with `() => void`: invoke directly to detach all local
 * subscriptions, remove channel and `pagehide` listeners, and close internally
 * created channels. Optionally await `.ready` when you want to wait briefly
 * for a peer `state` reply before running custom startup logic.
 */
export interface TabSyncHandle {
  /** Detach tab sync and stop propagating writes in either direction. */
  (): void;
  /**
   * Resolves to `true` once a peer `state` reply is adopted, or `false` after
   * `waitForPeerMs` elapses without a peer reply (or immediately if disabled
   * or `BroadcastChannel` is unavailable).
   */
  readonly ready: Promise<boolean>;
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
  readonly stamp?: WriteStamp;
  readonly event: WriteSandboxEvent;
}

/** Atomic Firestore batch or transaction commit — broadcast and applied as one unit. */
export interface FirestoreGroupMessage extends TabSyncEnvelope {
  readonly kind: 'firestore-group';
  readonly stamp?: WriteStamp;
  readonly groupId: string;
  readonly groupKind: 'batch' | 'transaction';
  readonly events: readonly WriteSandboxEvent[];
}

/** Committed RTDB mutation targeting either the default instance or a named instance. */
export interface RtdbCommitMessage extends TabSyncEnvelope {
  readonly kind: 'rtdb-commit';
  readonly stamp?: WriteStamp;
  readonly instance?: string;
  readonly mutation: RtdbSyncMutation;
}

/** Incremental Auth user-pool update (signed-in `currentUser` stays strictly per page). */
export interface AuthUsersMessage extends TabSyncEnvelope {
  readonly kind: 'auth-users';
  readonly stamp?: WriteStamp;
  /** True when produced by `auth.sandbox.seedUsers()` (stamped at `lamport: 0`, never overwrites live writes). */
  readonly seed?: boolean;
  readonly delta: AuthUsersDelta;
}

/** Sent on attach: "I just joined, please send me your current state." */
export interface HelloMessage extends TabSyncEnvelope {
  readonly kind: 'hello';
}

/** Reply to a `hello`: carries Firestore, RTDB (all named instances), Auth user pool, and clock/stamps. */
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
  /** Sender's current Lamport logical clock value. */
  readonly lamport?: number;
  /** Per-key LWW write stamps across Firestore, RTDB, and Auth user pool. */
  readonly stamps?: Readonly<Record<string, WriteStamp>>;
  /** True when the sender has executed or observed at least one non-seed mutation. */
  readonly hasLiveMutation?: boolean;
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
