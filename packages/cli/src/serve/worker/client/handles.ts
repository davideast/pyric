/**
 * Worker-client handle types — the opaque, port-carrying references the client
 * surface hands back to callers. Shared by every API family (firestore, auth,
 * rtdb, storage), so they live in one leaf module with no runtime dependencies
 * beyond the wire-protocol descriptor types.
 */
import type {
  DocRef,
  CollRef,
  QueryDescriptor,
  RtdbQuerySpec,
  InboundMessage,
  OutboundMessage,
  OpMessage,
} from '../protocol.js';
import type { FirestoreDataConverter, DocumentData } from 'pyric/firestore';

/** MessagePort delivery, with optional connectivity observation for network transports. */
export interface ClientPort {
  onmessage: ((event: MessageEvent<OutboundMessage>) => void) | null;
  postMessage(message: InboundMessage): void;
  start(): void;
  close(): void;
  observeConnection?(listener: (connected: boolean) => void): () => void;
  /** Last reported Messaging visibility, replayed with observers after reconnect. */
  messagingVisibility?: Extract<OpMessage, { method: 'messaging.setVisibility' }>;
  /**
   * Forgets a subscription's `sub` frame that the transport holds unsent. True
   * when one was held, so a cancel sends nothing (ADR-0019, 2026-10-17, D10).
   */
  withdrawSubscription?(subId: string): boolean;
  /** Restore this app's Auth state before a replacement host receives data operations. */
  restoreAuth?(request: (message: OpMessage) => Promise<unknown>): Promise<void>;
  /** Replay still-open `@pyric/live` listener attaches when reattaching to a replacement host. */
  restoreObservedListeners?(request: (message: InboundMessage) => Promise<unknown>): void;
  /**
   * Present when the host moves Storage bytes over its HTTP byte route: the
   * origin that serves it, and the page's session token for its own reads.
   */
  byteRoute?: ByteRouteAccess;
  /**
   * Until the transport knows whether {@link byteRoute} applies, a promise
   * that settles when it does: at the first attachment, or when the connection
   * ends. Undefined once known. Absent on transports that never have a byte route.
   */
  byteRouteSettled?(): Promise<void> | undefined;
  /** Maximum encoded bridge frame size in bytes advertised by the connected host. */
  maxFrameBytes?: number;
  /** Set to `false` on transports without a dev server to skip POSTing `/__pyric/denials`. */
  relayDenials?: boolean;
}

/** How a client reaches the host's HTTP byte route. */
export interface ByteRouteAccess {
  baseUrl: string;
  sessionToken(): Promise<string | null>;
  /** How requests reach the host, when not the global fetch (see `HostedSocketRealm.fetch`). */
  fetch?: (input: string | URL, init?: RequestInit) => Promise<Response>;
}

/** Opaque client-side Firestore handle. Holds the MessagePort to the worker. */
export interface ClientDb {
  readonly __kind: 'client-db';
  readonly type?: 'firestore';
  readonly port: ClientPort;
  readonly databaseId?: string;
}

/** The RTDB instance a served handle reads and writes. */
export interface ClientRtdbInstance {
  /** The instance name the protocol's `instance` field carries; absent is
   *  the host's default instance. */
  readonly name?: string;
  /** The instance's root URL as the SDK reports it (`RepoInfo.toURLString()`). */
  readonly url: string;
}

export interface ClientRtdb {
  readonly __kind: 'client-rtdb';
  readonly port: ClientPort;
  /** Absent for a handle that names no URL, such as Studio's; it reads and
   *  writes the default instance. */
  readonly instance?: ClientRtdbInstance;
}

export interface RtdbRefHandle {
  readonly __kind: 'rtdb-ref';
  readonly port: ClientPort;
  /** The instance the reference belongs to; see {@link ClientRtdb.instance}. */
  readonly instance?: ClientRtdbInstance;
  readonly path: string;
  /** Firebase-mirror internal path consumed by the pure query builder. */
  readonly _path: string;
  readonly _spec: RtdbQuerySpec;
  readonly ref: RtdbRefHandle;
  readonly key: string | null;
  readonly parent: RtdbRefHandle | null;
  readonly root: RtdbRefHandle;
  isEqual(other: RtdbRefHandle | { readonly ref: RtdbRefHandle; readonly _spec: RtdbQuerySpec } | null): boolean;
  toJSON(): string;
  toString(): string;
}

export interface RtdbDataSnapshot {
  readonly key: string | null;
  readonly size: number;
  readonly priority: string | number | null;
  exists(): boolean;
  val(): unknown;
  child(path: string): RtdbDataSnapshot;
  hasChild(path: string): boolean;
  hasChildren(): boolean;
  exportVal(): unknown;
  toJSON(): unknown;
  forEach(cb: (child: RtdbDataSnapshot) => boolean | void): boolean;
  readonly ref: RtdbRefHandle;
}

/** Client-side document reference -- carries a DocRef descriptor + port. */
export interface DocRefHandle<_T = DocumentData> {
  readonly __kind: 'doc-ref';
  readonly type: 'document';
  readonly firestore: ClientDb;
  readonly descriptor: DocRef;
  readonly port: ClientPort;
  readonly databaseId?: string;
  readonly id: string;
  readonly path: string;
  readonly converter: FirestoreDataConverter<unknown> | null;
  readonly parent: CollRefHandle<_T>;
  withConverter<T, D extends DocumentData = DocumentData>(converter: FirestoreDataConverter<T, D>): DocRefHandle<T>;
  withConverter(converter: null): DocRefHandle;
}

/** Client-side collection reference. */
export interface CollRefHandle<_T = DocumentData> {
  readonly __kind: 'coll-ref';
  readonly type: 'collection';
  readonly firestore: ClientDb;
  readonly descriptor: CollRef;
  readonly port: ClientPort;
  readonly databaseId?: string;
  readonly id: string;
  readonly path: string;
  readonly converter: FirestoreDataConverter<unknown> | null;
  readonly parent: DocRefHandle | null;
  withConverter<T, D extends DocumentData = DocumentData>(converter: FirestoreDataConverter<T, D>): CollRefHandle<T>;
  withConverter(converter: null): CollRefHandle;
}

/** Client-side query. */
export interface QueryHandle<_T = DocumentData> {
  readonly __kind: 'query';
  readonly type: 'query';
  readonly firestore: ClientDb;
  readonly descriptor: QueryDescriptor;
  readonly port: ClientPort;
  readonly databaseId?: string;
  readonly converter: FirestoreDataConverter<unknown> | null;
  withConverter<T, D extends DocumentData = DocumentData>(converter: FirestoreDataConverter<T, D>): QueryHandle<T>;
  withConverter(converter: null): QueryHandle;
}

/** Union of all client handles. */
export type AnyHandle = ClientDb | DocRefHandle | CollRefHandle | QueryHandle;

/** Unsubscribe function returned by every streaming subscription. */
export type Unsubscribe = () => void;

export function lastSegment(path: string): string {
  return path.split('/').at(-1) ?? path;
}
