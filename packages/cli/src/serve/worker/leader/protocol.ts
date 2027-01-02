/**
 * Wire envelopes, runtime-boundary interfaces, naming, and per-session sequence
 * ordering for the main-thread leader host.
 */

import type { InboundMessage, OutboundMessage } from '../protocol.js';

export const LEADER_PROTOCOL_VERSION = 1 as const;
export const LEADER_NAMESPACE = 'pyric-leader' as const;
const DEFAULT_MAX_REORDER_BUFFER = 256;

export interface BroadcastMessageEventLike {
  readonly data: unknown;
}

/** Minimal `BroadcastChannel` boundary so callers and tests can inject transports. */
export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: BroadcastMessageEventLike) => void): void;
  removeEventListener(type: 'message', listener: (event: BroadcastMessageEventLike) => void): void;
  close(): void;
}

export interface LockRequestOptionsLike {
  readonly mode?: 'exclusive' | 'shared';
  readonly signal?: AbortSignal;
}

/** Minimal Web Locks `LockManager` boundary. */
export interface LockManagerLike {
  request<T>(
    name: string,
    options: LockRequestOptionsLike,
    callback: (lock: unknown) => Promise<T> | T,
  ): Promise<T>;
}

export interface PageTransitionEventLike {
  readonly persisted?: boolean;
}

/** Minimal page-lifecycle event target for `pagehide` and `pageshow`. */
export interface PageLifecycleLike {
  addEventListener(
    type: 'pagehide' | 'pageshow',
    listener: (event: PageTransitionEventLike) => void,
  ): void;
  removeEventListener(
    type: 'pagehide' | 'pageshow',
    listener: (event: PageTransitionEventLike) => void,
  ): void;
}

/** Identity advertised by the page currently holding the leader lock. */
export interface LeaderIdentity {
  readonly leaderId: string;
  readonly epoch: string;
  readonly term: number;
}

interface EnvelopeHeader {
  readonly v: typeof LEADER_PROTOCOL_VERSION;
  readonly ns: typeof LEADER_NAMESPACE;
}

export type LeaderEnvelope =
  | (EnvelopeHeader & {
      readonly kind: 'discover';
      readonly clientId: string;
    })
  | (EnvelopeHeader & {
      readonly kind: 'leader-ready';
      readonly leaderId: string;
      readonly epoch: string;
      readonly term: number;
    })
  | (EnvelopeHeader & {
      readonly kind: 'leader-leaving';
      readonly leaderId: string;
      readonly epoch: string;
      readonly term: number;
    })
  | (EnvelopeHeader & {
      readonly kind: 'attach';
      readonly leaderId: string;
      readonly clientId: string;
      readonly sessionId: string;
    })
  | (EnvelopeHeader & {
      readonly kind: 'attach-ack';
      readonly leaderId: string;
      readonly epoch: string;
      readonly term: number;
      readonly clientId: string;
      readonly sessionId: string;
    })
  | (EnvelopeHeader & {
      readonly kind: 'to-host';
      readonly leaderId: string;
      readonly clientId: string;
      readonly sessionId: string;
      readonly seq: number;
      readonly message: InboundMessage;
    })
  | (EnvelopeHeader & {
      readonly kind: 'to-client';
      readonly leaderId: string;
      readonly clientId: string;
      readonly sessionId: string;
      readonly seq: number;
      readonly message: OutboundMessage;
    })
  | (EnvelopeHeader & {
      readonly kind: 'detach';
      readonly leaderId: string;
      readonly clientId: string;
      readonly sessionId: string;
    });

export function leaderChannelName(name: string): string {
  return `pyric:leader:${name}`;
}

export function leaderLockName(name: string): string {
  return `pyric:leader-lock:${name}`;
}

export function leaderPersistenceKey(name: string): string {
  return `pyric-leader:${name}`;
}

export function leaderMetaKey(persistenceKey: string): string {
  return `${persistenceKey}:leader-meta`;
}

/**
 * Mint a 16-character lowercase hex epoch matching `retirement.ts`'s
 * replacement-epoch contract (`/^[a-f0-9]{16}$/`).
 */
export function mintLeaderEpoch(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function hasLeaderIdentity(rec: Record<string, unknown>): boolean {
  return (
    isNonEmptyString(rec.leaderId) &&
    isNonEmptyString(rec.epoch) &&
    isPositiveSafeInteger(rec.term)
  );
}

function hasSessionIdentity(rec: Record<string, unknown>): boolean {
  return (
    isNonEmptyString(rec.leaderId) &&
    isNonEmptyString(rec.clientId) &&
    isNonEmptyString(rec.sessionId)
  );
}

/** Validate an untrusted `BroadcastChannel` payload as a {@link LeaderEnvelope}. */
export function isLeaderEnvelope(value: unknown): value is LeaderEnvelope {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  if (rec.v !== LEADER_PROTOCOL_VERSION || rec.ns !== LEADER_NAMESPACE) {
    return false;
  }
  switch (rec.kind) {
    case 'discover':
      return isNonEmptyString(rec.clientId);
    case 'leader-ready':
    case 'leader-leaving':
      return hasLeaderIdentity(rec);
    case 'attach':
    case 'detach':
      return hasSessionIdentity(rec);
    case 'attach-ack':
      return hasLeaderIdentity(rec) && hasSessionIdentity(rec);
    case 'to-host':
    case 'to-client':
      return hasSessionIdentity(rec) && isPositiveSafeInteger(rec.seq) && 'message' in rec;
    default:
      return false;
  }
}

export interface SequenceGate<T> {
  push(seq: number, item: T): void;
  clear(): void;
}

/**
 * Deliver numbered frames strictly in order starting at `seq = 1`.
 *
 * `BroadcastChannel` is FIFO in browsers so frames normally take the fast path
 * without buffering. Duplicates (`seq < expected`) are ignored, and bounded
 * out-of-order buffering guards against unbounded memory growth if a frame is
 * ever missing.
 */
export function createSequenceGate<T>(
  deliver: (item: T) => void,
  options: { readonly maxBuffered?: number; readonly onOverflow?: () => void } = {},
): SequenceGate<T> {
  const maxBuffered = options.maxBuffered ?? DEFAULT_MAX_REORDER_BUFFER;
  let expected = 1;
  const buffered = new Map<number, T>();

  return {
    push(seq: number, item: T): void {
      if (!isPositiveSafeInteger(seq) || seq < expected) return;
      if (seq === expected) {
        expected += 1;
        deliver(item);
        while (buffered.has(expected)) {
          const next = buffered.get(expected)!;
          buffered.delete(expected);
          expected += 1;
          deliver(next);
        }
        return;
      }
      if (buffered.has(seq)) return;
      if (buffered.size >= maxBuffered) {
        buffered.clear();
        options.onOverflow?.();
        return;
      }
      buffered.set(seq, item);
    },
    clear(): void {
      buffered.clear();
    },
  };
}

/** Build a `MessageEvent`-shaped wrapper that also works in minimal realms without `MessageEvent`. */
export function makeDataEvent<T>(data: T): MessageEvent<T> {
  if (typeof MessageEvent === 'function') {
    return new MessageEvent<T>('message', { data });
  }
  return { data } as MessageEvent<T>;
}
