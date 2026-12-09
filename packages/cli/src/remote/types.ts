/**
 * Public types, error constructors, and drop-fate helpers for the Node remote
 * sandbox client.
 */
import type { AuthUserRecord, CreateUserRequest, UpdateUserRequest } from 'pyric/auth';
import type { RemoteSandbox as RemoteSandboxBase } from 'pyric/sandbox';
import type { HostTrust } from 'pyric/sandbox/internal';
import type { RemoteByteRoute } from 'pyric/storage/internal';
import type { BridgeMessage, WorkerOpPayload, WorkerSubPayload } from '../bridge/protocol.js';
import type { AnsweringHost, Discovered } from '../serve/discovery.js';
import { rtdbFateAtDrop, type DropFate } from '../serve/worker/rtdb-drop-fates.js';
import { formatNoTabMessage } from './app-origin.js';
import type { ReleasedOp } from './held-calls.js';
import type { RemoteStorage } from './storage.js';

/** Sits just above the bridge's own 30s `callTimeoutMs` so a legitimately
 *  slow worker op still completes (same layering as `mcp-proxy`'s 35s). */
export const DEFAULT_OP_TIMEOUT_MS = 35_000;

/** How long the attach handshake may take before connect() fails. */
export const ATTACH_TIMEOUT_MS = 5_000;

/** Why an op in flight at a drop failed: the host may have applied it. */
export const CONNECTION_LOST =
  'The remote sandbox connection was lost. Requests already sent may have completed; check state before retrying.';

/** The code of a connection the host refused (a policy close, 1008): final, never retried. */
export const REFUSED_CODE = 'permission-denied';

export function remoteError(
  code: string,
  message: string,
  denialContext?: unknown,
  envelope?: unknown,
): Error & { code: string; denialContext?: unknown; envelope?: unknown } {
  const err = new Error(message) as Error & { code: string; denialContext?: unknown; envelope?: unknown };
  err.code = code;
  // Structured denial context (spike gap 6): a relayed permission-denied
  // carries the same "why did this deny" frame a local SandboxError has —
  // plain JSON off the wire, re-attached here.
  if (denialContext !== undefined) err.denialContext = denialContext;
  if (envelope !== undefined) err.envelope = envelope;
  return err;
}

export function noTabError(serveUrl: string, appOrigin?: string): Error & { code: string } {
  return remoteError(
    'unavailable',
    formatNoTabMessage(serveUrl, appOrigin),
  );
}

/** An `rtdb.push` carries its key when `pyric-admin` minted it; one without asks the host to mint it. */
function isKeylessPush(payload: WorkerOpPayload): boolean {
  const isPush = payload.method === 'rtdb.push';
  if (!isPush) return false;
  return payload.key === undefined;
}

/**
 * What becomes of a call in flight at a drop. RTDB calls follow the shared
 * table, as on the web hosted client, except a push without a key: sent
 * again, the host would mint a second key and add a second child.
 */
export function fateAtDrop(payload: WorkerOpPayload): DropFate {
  if (isKeylessPush(payload)) return 'fail';
  return rtdbFateAtDrop(payload.method);
}

export interface ConnectRemoteSandboxOptions {
  /** Project root for `.pyric/serve.json` discovery. Default: `process.cwd()`. */
  cwd?: string;
  /** Explicit serve base URL (e.g. `http://127.0.0.1:5000`) — skips discovery. */
  url?: string;
  /**
   * Serve base URL from configuration (`PYRIC_SANDBOX=remote:<url>`), which may
   * be stale. It is used when the host answering there is this project's host
   * or the one `instanceId` pins. Otherwise the connect falls back to this
   * project's running host, with one warning per URL, or fails naming the URL
   * as stale. Ignored when `url` is set.
   */
  configuredUrl?: string;
  /** Host identity the launcher that set `configuredUrl` pinned (`PYRIC_SANDBOX_INSTANCE`). */
  instanceId?: string;
  /** Discovery of this project's host. Injected in tests; defaults to the shared serve discovery. */
  discover?: (cwd: string) => Promise<Discovered | null>;
  /** Health probe of an explicit `url`. Injected in tests. */
  probe?: (url: string) => Promise<AnsweringHost | null>;
  /** Where the stale-URL fallback warning goes. Default: stderr. */
  warn?: (message: string) => void;
  /** Per-op timeout in ms on the Node side (default 35s, above the bridge's 30s). */
  opTimeoutMs?: number;
  /**
   * Called once when an attached connection closes without the client asking
   * (the host stopped or restarted). When set, the close settles each op in
   * flight by its fate at a drop and hands the caller, as `resend`, the RTDB
   * writes and reads to send again on its next connection; it leaves listeners
   * quiet, so the caller can reconnect and resubscribe them. When absent, the
   * close rejects every pending op except an RTDB onDisconnect, which stays
   * unsettled, and ends every listener with `unavailable`.
   */
  onConnectionLost?: (reason: string, resend: ReleasedOp[]) => void;
  /**
   * The certificate an HTTPS host in this process serves, trusted for dials
   * to its origin only (a Vite dev server with `server.https`, #1220).
   */
  trust?: HostTrust;
  /** Explicit per-boot capability token for the bridge WS and HTTP byte routes. */
  sessionToken?: string;
  /** Optional browser origin of the child app server when separate from the sandbox host (#1200). */
  appOrigin?: string;
}

/**
 * The raw relay channel: any worker-protocol op or snap-delivering
 * subscription, verbatim. The typed conveniences below are built on this;
 * checkpoint 2's `pyric-admin` remote-dispatch arm consumes it directly.
 */
export interface RemoteSandboxChannel {
  /** Dispatch one worker op. Resolves with the worker's `res.value`;
   *  rejects with an Error carrying `.code`. NOTE: callers choose their own
   *  `actAs` lens — nothing is pinned here. */
  op(op: WorkerOpPayload): Promise<unknown>;
  /**
   * Register a worker subscription. `onSnap` receives each snap value;
   * an establishment failure (the worker host's `{ __error }` snap) routes
   * to `onError` instead. Returns the unsubscribe function.
   */
  subscribe(
    sub: WorkerSubPayload,
    onSnap: (value: unknown) => void,
    onError?: (err: Error & { code: string }) => void,
  ): () => void;
  /**
   * The host's HTTP byte route for Storage bytes, once attached, or undefined
   * when the host takes bytes as frames (a browser tab's SharedWorker).
   */
  byteRoute?(): Promise<RemoteByteRoute | undefined>;
}

/** Wire shape of an RTDB snapshot as the worker host serializes it. */
export interface RemoteRtdbSnapshot {
  key: string | null;
  exists: boolean;
  value: unknown;
  size: number;
}

/**
 * Thin RTDB conveniences over the channel. Every call pins
 * `actAs: { mode: 'admin' }` — firebase-admin's rules-bypass semantics,
 * matching what `pyric-admin`'s database backend needs. Use the raw
 * `channel` for lensed (rules-evaluated) access.
 */
export interface RemoteRtdb {
  /** Read the value at `path` (null when absent). */
  get(path: string): Promise<unknown>;
  set(path: string, value: unknown): Promise<void>;
  update(path: string, values: Record<string, unknown>): Promise<void>;
  remove(path: string): Promise<void>;
  /** Push `value` under a CLIENT-minted 20-char push id (the worker-protocol
   *  contract: `rtdb.push` carries the key, so `.key` is known synchronously
   *  on the pyric-admin side). Resolves with the minted key + full path. */
  push(path: string, value?: unknown): Promise<{ key: string; path: string }>;
  /** Subscribe to the value at `path` (initial snapshot + every change). */
  onValue(
    path: string,
    callback: (snapshot: RemoteRtdbSnapshot) => void,
    onError?: (err: Error & { code: string }) => void,
  ): () => void;
  /** The same conveniences on the RTDB instance named `name`. */
  forInstance(name: string): RemoteRtdb;
}

/** Admin auth user-CRUD passthrough (never lensed — auth ops operate the
 *  worker's user pool directly, mirroring `pyric/auth`'s sandbox ops). */
export interface RemoteAuthAdmin {
  listUsers(): Promise<AuthUserRecord[]>;
  createUser(request: CreateUserRequest): Promise<AuthUserRecord>;
  updateUser(uid: string, request: UpdateUserRequest): Promise<AuthUserRecord>;
  deleteUser(uid: string): Promise<void>;
  clearUsers(): Promise<void>;
}

/**
 * The Node-side remote sandbox handle. Extends `pyric/sandbox`'s branded
 * {@link RemoteSandboxBase} — structurally a full `Sandbox`, so it can be
 * passed to `pyric-admin/app`'s `initializeApp({ sandbox })`, whose RTDB and
 * Auth backends dispatch on the brand and route through {@link channel}.
 */
export interface RemoteSandbox extends RemoteSandboxBase {
  /** The raw worker op/sub relay channel (narrowed to the wire payload types). */
  readonly channel: RemoteSandboxChannel;
  /** RTDB conveniences (admin lens pinned). */
  readonly rtdb: RemoteRtdb;
  /** Storage conveniences (admin lens pinned). */
  readonly storage: RemoteStorage;
  /** Admin auth user CRUD. */
  readonly auth: RemoteAuthAdmin;
  /** Close the connection. In-flight ops reject, except an RTDB onDisconnect, which never settles; subscriptions stop. */
  close(): void;
}

/** Minimal transport the core writes to. `connectRemoteSandbox` adapts a
 *  `ws` socket; tests inject an in-process pipe to a `ConsumerSession`. */
export interface RemoteTransport {
  send(msg: BridgeMessage): void;
  /**
   * OPTIONAL event-loop hold hooks (exit-hang fix). The WS adapter unrefs
   * its socket once connected so an IDLE remote client never pins the Node
   * event loop (a finished script exits); the core calls `ref()` when work
   * becomes outstanding (first pending op / live subscription) and
   * `unref()` when the last one settles, so in-flight delivery keeps the
   * process alive. Pure in-process transports (tests) may omit both.
   */
  ref?(): void;
  unref?(): void;
}

export interface RemoteSandboxCore {
  /** Feed one parsed message from the transport into the core. */
  handleMessage(msg: BridgeMessage): void;
  /** Send the attach handshake. `ready` settles on the ack. */
  start(): void;
  /** The capabilities the attach acknowledgement advertised. */
  capabilities(): readonly string[];
  /** Resolves on `attach-ack`; rejects when no browser tab is connected. */
  ready: Promise<void>;
  channel: RemoteSandboxChannel;
  /** Report a transport failure to pending calls and active listeners, as `code` (default `unavailable`); an onDisconnect stays unsettled. */
  fail(reason: string, code?: string): void;
  /** Close explicitly; reject pending calls (as `code`, default `unavailable`) except an onDisconnect, which stays unsettled, and quietly detach listeners. Idempotent. */
  dispose(reason?: string, code?: string): void;
  /**
   * Settle a drop the caller reconnects from: every call in flight meets its
   * fate (`fateAtDrop`), listeners detach quietly, and the calls to send again
   * are returned unsettled, in issue order. Idempotent: a second call returns
   * none.
   */
  releaseInFlight(lostMessage: string): ReleasedOp[];
}

/**
 * {@link remoteSandbox}'s return type: the branded handle plus `ready` for
 * eager checkers. `ready` kicks off the connection when first accessed and
 * settles with the same fail-fast errors {@link connectRemoteSandbox} throws
 * (no serve discovered / no browser tab connected).
 */
export interface LazyRemoteSandbox extends RemoteSandbox {
  readonly ready: Promise<void>;
}
