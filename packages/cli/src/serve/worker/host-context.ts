import type { PersistedOperationMethod } from './operation-persistence.js';
import type { ClientVisibilityState, DeliveryStage } from 'pyric/messaging/internal';
/**
 * SharedWorker host — shared foundation (context + reply helpers).
 *
 * The `HostCtx` is the single per-worker context shared across ALL connected
 * ports and across the auth + event-stream subsystems. `PortLike`, `post`,
 * `ok`, and `fail` are the minimal port + reply primitives every subsystem
 * uses. This module imports NOTHING from the sibling `host-*` files, so it is
 * the dependency root (no circular imports).
 */

import type { Firestore } from 'pyric/firestore';
import type { Database } from 'pyric/database';
import type { LocalSandbox, PersistenceBackend } from 'pyric/sandbox';
import type { DatabaseInstanceRegistry } from 'pyric/sandbox/internal';
import type { CheckpointBackend } from 'pyric/sandbox/checkpoints';
import type { Auth, MintedSession } from 'pyric/auth';
import type { CrashlyticsBroker } from 'pyric/crashlytics/internal';
import type { FirebaseStorage } from 'pyric/storage';
import type { SandboxDispatch } from '../../bridge/client/dispatch.js';
import type { DatabaseTargetDeploy, PendingDatabaseTargets } from '../database-instance-rules-host.js';
import type { ObservedSessionDataStore } from '../observed-session/store.js';
import {
  serializeError,
  type OutboundMessage,
  type AuthPersistenceMode,
  type AiEngineConfigWire,
  type AiAppCheckWire,
  type AppConfigMessage,
} from './protocol.js';

// ─── AI broker (structural view) ──────────────────────────────────────────

/**
 * The worker host's view of `pyric/ai`'s `AiBroker` — the in-process
 * Gemini-wire answer seam (cdd-deltas #98.1: the broker lives with the
 * sandbox, i.e. HERE in the serve worker host). Structural because the
 * `AiBroker` class is not exported from `pyric/ai`'s public surface; the
 * host recovers the instance from a `getAI(sandbox)` handle via
 * `TARGET_SYMBOL` (see host-ai.ts). Requests/responses are the plain
 * Gemini-wire JSON the protocol's ai ops carry.
 */
interface AiBrokerCallOptions {
  signal?: AbortSignal;
  onStreamOpen?: () => void;
}

export interface AiBrokerLike {
  observationIdentity?(model: string): import('pyric/ai/internal').AiEvidence;
  /** AI Logic's App Check gate; a request with no claim passes. */
  admitAppCheck(model: string, appCheck: AiAppCheckWire | undefined): Promise<void>;
  generateContent(
    req: Record<string, unknown>,
    model: string,
    appCheck?: AiAppCheckWire,
    options?: AiBrokerCallOptions,
  ): Promise<Record<string, unknown>>;
  streamGenerateContent(
    req: Record<string, unknown>,
    model: string,
    appCheck?: AiAppCheckWire,
    options?: AiBrokerCallOptions,
  ): AsyncIterable<Record<string, unknown>>;
  countTokens(
    req: Record<string, unknown>,
    model: string,
    appCheck?: AiAppCheckWire,
    options?: AiBrokerCallOptions,
  ): Promise<Record<string, unknown>>;
}

// ─── Port interface ───────────────────────────────────────────────────────

/** Minimal postMessage interface. Fake ports in tests implement this. */
export interface PortLike {
  postMessage(msg: OutboundMessage): void;
}

/** Stable worker-lifetime activity identity for an app page/port. */
export function activityJourneyId(ctx: HostCtx, port: PortLike): string {
  const ids = (ctx.activityJourneyIds ??= new WeakMap());
  const existing = ids.get(port);
  if (existing) return existing;
  const id = `page-${(ctx.activityJourneySequence = (ctx.activityJourneySequence ?? 0) + 1)}`;
  ids.set(port, id);
  return id;
}

// ─── Host context ─────────────────────────────────────────────────────────

export interface HostCtx {
  /** The single shared Firestore handle (sandbox-live — reads currentUser per op). */
  db: Firestore;
  /** The underlying Sandbox, for setRules + direct sandbox ops. */
  sandbox: LocalSandbox;
  /** Persistence acknowledgment policy supplied by the owning runtime. */
  flushPersistence?: () => Promise<void>;
  /** Records a caller-supplied default Storage bucket alias in durable host state. */
  onDefaultBucketName?: (name: string) => void;
  /** Stable worker-lifetime activity identity for each page/app port. */
  activityJourneyIds?: WeakMap<PortLike, string>;
  activityJourneySequence?: number;
  /** Ports a host admitted as something other than a page; see `host/caller.ts`. */
  portConnections?: WeakMap<PortLike, 'page' | 'node' | 'relay'>;
  /** The tab id each page port declared in its `appConfig`; see `host/caller.ts`. */
  portTabIds?: WeakMap<PortLike, string>;
  /** Stable per-SharedWorker instance id (see {@link INSTANCE_ID_KEY}). Reported
   *  via `getVersion` so the UI can identify which sandbox instance this is. */
  instanceId: string;
  /** Per-boot session capability token read from `/__pyric/init.json` when available. */
  sessionToken?: string;
  /** The shared Storage handle (Pyric Studio data browse). Lazily created on
   *  the first storage op via `getStorageSandbox(sandbox)`. */
  storage?: FirebaseStorage;
  /** Named Firestore databases served by this host, keyed by normalized database id. */
  firestoreDatabases?: Map<string, HostFirestoreDatabase>;
  /**
   * The RTDB instances the host serves, keyed by instance name. Each holds its
   * own sandbox store, rules and handles; the sandbox's one Auth session pool
   * authenticates every instance. Created on first use (see
   * `host/rtdb-instances.ts`).
   */
  rtdbInstances?: DatabaseInstanceRegistry<HostRtdbInstance>;
  /**
   * The default RTDB instance's name, as the project's `firebase.json`
   * resolves it. Absent, the host derives `<projectId>-default-rtdb` from the
   * first app port's options. Set it before naming the default instance by name.
   */
  defaultRtdbInstance?: string;
  /**
   * The project id the server resolved, when one is set. `<projectId>` names
   * the default RTDB instance as `<projectId>-default-rtdb` does; before this
   * is set, the host learns the project from the first app port's options.
   */
  rtdbProjectId?: string;
  /** Each declared RTDB instance's rules file, for messages that name it. */
  rtdbRulesFiles?: Record<string, string>;
  /**
   * The project's `firebase.json` deploy targets no project resolved when the
   * server started. The first app port's project id resolves them.
   */
  pendingDatabaseTargets?: PendingDatabaseTargets;
  /**
   * Called for each instance a deploy target's rules are set on, when the
   * target resolves or its rules file changes after it resolved.
   */
  onDatabaseTargetDeploy?: (deploy: DatabaseTargetDeploy) => void;
  /**
   * Access for an instance without rules: `deny` unless the runtime opted
   * into permissive access. Without permissive access, an instance with no
   * deployed rules is locked, as production creates one. Applies to instances
   * created after it is set; the default instance's policy is set where its
   * rules are.
   */
  rtdbDefaultPolicy?: 'allow' | 'deny';
  /** The host serves Storage bytes over its HTTP byte route, and refuses
   *  them as frames. A SharedWorker host has no route and takes frames. */
  storageByteRoute?: boolean;
  /** Ephemeral in-memory Crashlytics broker used when live-mode opts into local capture. */
  liveCrashlyticsBroker?: CrashlyticsBroker;
  /** Cached admin (rules-bypass) Storage handle for the `{ mode: 'admin' }`
   *  lens — `pyric/storage/internal`'s `getAdminStorageSandbox`, the handle
   *  the pyric-admin remote arm's storage ops resolve to. */
  adminStorage?: FirebaseStorage;
  /** Per-uid/token Storage handles for the impersonation lens (rules evaluate
   *  as that user). Mirrors {@link HostRtdbInstance.lenses}. */
  lensStorages?: Map<string, FirebaseStorage>;
  /** Per-session Storage handles so app-session rules see the initiating
   * port's authenticated identity. */
  sessionStorages?: Map<string, FirebaseStorage>;
  /** Storage handles for buckets other than the default one, keyed by bucket and lens. */
  bucketStorages?: Map<string, FirebaseStorage>;
  /** Cached genuinely-UNAUTHENTICATED Firestore handle for the
   *  `{ mode: 'anon' }` lens — `getFirestore(sandbox.withAuth(null))`, so
   *  rules evaluate with `request.auth == null`. The remote arm's
   *  `withAuth(null)`; distinct from an absent lens (the port's session). */
  anonDb?: Firestore;
  /** Cached unauthenticated Storage handle for the `{ mode: 'anon' }` lens. */
  anonStorage?: FirebaseStorage;
  /** Current active Firestore and default-bucket Storage rules metadata for
   *  shared-runtime diagnostics and revert. Each RTDB instance holds its own in
   *  {@link HostRtdbInstance}; per-bucket Storage rules live in {@link storageBucketRules}. */
  activeRules?: {
    firestore?: ActiveRulesState;
    storage?: ActiveRulesState;
  };
  /** Per-bucket Storage rules status metadata, keyed by normalized bucket name. */
  storageBucketRules?: Map<string, ActiveRulesState>;
  /** Live Mode's host-memory observed session store, used as pre-operation state for local rules evaluation. */
  observedSession?: ObservedSessionDataStore;
  /** Per-port subscription registry. Map<port, Map<subId, unsub>>. */
  subs: Map<PortLike, Map<string, () => void>>;
  /** Ports mirroring the sandbox clock. Created on the first `clock-subscribe`. */
  clockPorts?: Set<PortLike>;
  /** Ports whose app containers completed explicit deletion. */
  disconnectedPorts?: WeakSet<PortLike>;
  /** Virtual ports multiplexed over a browser tab for remote client sessions. */
  remoteClientPorts?: Map<string, PortLike>;
  /** Client session IDs that have explicitly completed disconnection. */
  disconnectedClientSessions?: Set<string>;
  /** Firebase options accepted by the first app-owned port. All named apps
   * and tabs share this one backend, so later app ports must match it. */
  appOptions?: Record<string, unknown>;
  /** True while `appOptions` has only been seeded by ports re-attaching from an earlier host instance. */
  appOptionsFromPriorHost?: boolean;
  /** True once `appOptions` has been confirmed or set by a client verified against this host instance. */
  appOptionsVerified?: boolean;
  /** True when `adoptAppDefaultRtdbInstance` derived `defaultRtdbInstance` from a provisional prior-host port. */
  defaultRtdbAdoptedFromPriorHost?: boolean;
  /** Re-attached prior-host ports provisionally sharing `appOptions` until a fresh client confirms or supersedes it. */
  priorHostConfigPorts?: Set<PortLike>;
  /** Ports whose bundles presented no host instance id, held provisionally until a verified current-host client attaches. */
  unverifiedConfigPorts?: Set<PortLike>;
  /** App ports that attempted to attach a different Firebase configuration. */
  rejectedConfigPorts?: WeakSet<PortLike>;
  /** Conflicting options supplied by each rejected port, used to name differing keys in errors. */
  rejectedConfigDetails?: WeakMap<PortLike, Record<string, unknown>>;
  /** Ports refused when they arrived, by the config they sent, so a lock that later adopts it accepts them again. */
  refusedConfigMessages?: Map<PortLike, AppConfigMessage>;
  /** Connected app ports whose config the host accepted; when the last one goes, the config is released. */
  configHolderPorts?: Set<PortLike>;
  /** The config released when its last client went; a later config must keep its projectId. */
  releasedAppOptions?: Record<string, unknown>;
  /** The pending release of `appOptions`, cancelled when a client with the config attaches. */
  configReleaseTimer?: ReturnType<typeof setTimeout>;
  /** How long `appOptions` outlives its last client before release; tests shorten it. */
  configReleaseGraceMs?: number;
  /**
   * The ONE shared auth handle for the worker — the USER POOL (who exists)
   * and the admin surface. Lazily created on first auth op or auth
   * subscription. Sessions (who a connection IS) are per-port: see
   * {@link HostCtx.portSessions} (#754). The handle's own `currentUser`
   * stays null in served mode.
   */
  auth?: Auth;
  /**
   * Per-connection identity (#754): each port's signed-in session, minted
   * via `sandbox.mintSession` (an authentic session — validated
   * credentials / a really-minted identity, NOT the impersonation lens).
   * A port absent from the map, or mapped to null, is signed out. The
   * user pool + data + rules stay shared across ports.
   */
  portSessions?: Map<PortLike, MintedSession | null>;
  /**
   * Re-establish a port's session-bound Firestore listeners under its NEW
   * session (#754) — set lazily by host.ts (which owns subs) and invoked by
   * host-auth.ts on every port session change, mirroring prod's stream
   * re-establishment on auth transitions: a sign-out re-evaluates live
   * listeners so an auth-gated stream loses access instead of leaking the
   * previous user's data. (A ctx hook, not an import — host-auth must not
   * import host.ts.)
   */
  resubscribePortSubs?: (port: PortLike) => void;
  /**
   * Per-session-token Firestore handles carrying a PORT SESSION's identity —
   * `getFirestore(sandbox.withAuth(session.state))`, so rules see the
   * session's uid AND its custom claims on `request.auth.token`. Keyed by
   * uid + token so distinct claim snapshots never share a handle; forced
   * refresh also clears the cache. Distinct from
   * {@link HostCtx.lensHandles}, which is the Studio debugging lens
   * (uid-only, caller-gated writes).
   */
  sessionDbs?: Map<string, Firestore>;
  /**
   * The backend used for named state branches (save/switch). Session
   * persistence is NOT here anymore: per-tab sessions persist client-side
   * in web storage (the page restores via `auth.restorePortSession`),
   * mirroring how the real SDK owns persistence in the client (#754).
   */
  sessionBackend?: PersistenceBackend;
  /** Hosted checkpoints use the project's shared directory backend. */
  checkpointBackend?: CheckpointBackend;
  /**
   * Accepted `auth.setPersistence` mode, kept for surface parity. The
   * worker itself no longer writes a session record — the CLIENT's
   * SessionStore honors the mode (which web storage slot, or none).
   */
  sessionMode?: AuthPersistenceMode;
  /**
   * Force an IMMEDIATE session-capture flush, bypassing the debounce — set
   * by `applyServeInit` when `--capture` is on (see the capture block in
   * serve-init.ts). The `resetAll` op invokes it so the server-persisted
   * capture (`.pyric/last-session.json`) records the post-reset (empty)
   * event history instead of the wiped session's traffic, which a rebooting
   * worker would otherwise re-prime via `hydrateEventHistory` (issue #359
   * extension). Absent when capture is off.
   */
  captureFlush?: () => Promise<void>;
  /**
   * Per-uid impersonation Firestore handles (Pyric Studio auth lens, T2).
   * Keyed by the impersonated uid. Each is a FROZEN-identity
   * `getFirestore(sandbox.withAuth({ uid }))` handle whose ops evaluate
   * security rules AS that user — the rules-debugging primitive. Cached so
   * repeated `{ mode: 'as', uid }` ops reuse one handle (and so the modular
   * layer's per-ctx ref cache stays warm). Lazily populated by `lensDb`.
   */
  lensHandles?: Map<string, Firestore>;
  /**
   * Cached admin (rules-bypass) Firestore handle for the `{ mode: 'admin' }`
   * lens (Pyric Studio, Gap #2). A modular `getAdminFirestore(sandbox)` handle
   * whose ops skip security-rule evaluation — Studio's "edit anything as admin"
   * (F2). Lazily populated by `lensDb`.
   */
  adminDb?: Firestore;
  /**
   * The sandbox's AiBroker (pyric/ai), lazily created on the first ai op /
   * ai stream sub via `getAI(ctx.sandbox, …)` — so the worker's broker IS the
   * mirror's per-sandbox broker (one instance, events land on the shared
   * sandbox's unified stream). See `ensureAiBroker` in host-ai.ts.
   */
  aiBroker?: AiBrokerLike;
  /**
   * Host-construction engine config for the AI broker (cdd-deltas #98.4).
   * When set (embedding/test hosts, or serve wiring), it WINS over any
   * op-carried `engine` field; absent, the first ai op's `engine` field is
   * honored; both absent ⇒ the zero-config scripted default.
   */
  aiEngine?: AiEngineConfigWire;
  /** Server-only OpenAI transport. Browser workers retain the same-origin proxy. */
  aiUpstream?: { baseUrl: string; fetch: typeof fetch };
  /**
   * The broker's engines run in the browser SharedWorker, which has no server
   * environment: the gemini engine sends through the dev server's gemini
   * proxy, which attaches the key (#1584). Set by the worker entry only; a
   * Node host and a Node repro replay leave it unset.
   */
  aiRunsInBrowser?: boolean;
  /**
   * Lazily-built agent tool dispatcher (the canonical sandbox tool set) bound to
   * THIS worker's sandbox. The bridge peer forwards `tool` messages here so the
   * agent executes against the one shared sandbox, not a separate in-page
   * backend. Cached so the handler array is built once per caller identity.
   */
  toolDispatch?: SandboxDispatch;
  /**
   * Messaging host capability. Normal serve producers enable it because
   * Messaging is in the canonical SDK swap. Absent/false answers
   * `messaging/disabled` for standalone host construction and focused tests.
   */
  messagingEnabled?: boolean;
  /**
   * Per-port broker client ids (the worker-host seam's visibility mapping):
   * a port that reports `messaging.setVisibility` becomes ONE window client
   * in the broker, so the captured routing rule — foreground iff ANY visible
   * client — spans tabs. `cleanupPort` removes the client so a closed tab
   * stops counting as visible. Lazily populated by host-messaging.ts.
   */
  messagingClients?: Map<PortLike, string>;
  /** Monotonic per-host sequence for {@link messagingClients} so fresh hosts mint deterministic ids. */
  messagingClientSequence?: number;
  /** Latest reported Messaging visibility state per port, captured across repro window rollovers. */
  messagingClientStates?: Map<PortLike, { state: ClientVisibilityState; recipientId?: string }>;
  messagingAcknowledgments?: Map<PortLike, Map<string, (messageId: string, stage: DeliveryStage) => boolean>>;
  /** Per-port App Check token cache keyed by `<projectId>::<appId>`. */
  appCheckTokens?: WeakMap<PortLike, Map<string, { token: string; expireTimeMillis: number }>>;
  /** Most recent App Check token attached to an inbound request on each port. */
  portAppCheckTokens?: WeakMap<PortLike, string>;
}

/** One named Firestore database entry cached on the host: its handles and rules. */
export interface HostFirestoreDatabase {
  readonly id: string;
  readonly live: Firestore;
  admin?: Firestore;
  anon?: Firestore;
  rules?: ActiveRulesState;
}

/** One RTDB instance the host serves: its store's handles and its rules. */
export interface HostRtdbInstance {
  /** The instance name, or the registry's default key. */
  readonly key: string;
  /** The `getDatabase(sandbox, url)` argument that selects this instance's
   *  store: `undefined` for the default instance, the name otherwise. */
  readonly selector: string | undefined;
  /** The sandbox-live handle; reads the sandbox's current user per operation. */
  readonly live: Database;
  /** Rules-bypass handle for the `{ mode: 'admin' }` lens. */
  admin?: Database;
  /** Unauthenticated handle for the `{ mode: 'anon' }` lens. */
  anon?: Database;
  /** Handles carrying a port session's identity, keyed by session. */
  readonly sessions: Map<string, Database>;
  /** Handles for the Studio impersonation lens, keyed by lens. */
  readonly lenses: Map<string, Database>;
  /** The instance's deployed rules, for diagnostics, revert and reset. */
  rules?: ActiveRulesState;
  /** Whether the notice that the instance has no deployed rules was logged. */
  noticed?: boolean;
}

export interface ActiveRulesState {
  source: unknown;
  rawText?: string;
  updatedAt: number;
  status: 'active' | 'error';
  messages: Array<{ severity: 'info' | 'warn' | 'error'; text: string; line?: number; column?: number }>;
  lastKnownGood?: unknown;
}

// ─── Utility: post a typed reply to a port ───────────────────────────────

/** The project id the host serves: the server's, else the first app port's. */
export function hostProjectId(ctx: HostCtx): string | undefined {
  if (ctx.rtdbProjectId) return ctx.rtdbProjectId;
  const fromApp = ctx.appOptions?.projectId;
  return typeof fromApp === 'string' && fromApp.length > 0 ? fromApp : undefined;
}

export function post(port: PortLike, msg: OutboundMessage): void {
  port.postMessage(msg);
}

/** Drop every RTDB instance's session handles, so each rebuilds from its port's current session. */
export function clearRtdbSessionHandles(ctx: HostCtx): void {
  for (const [, instance] of ctx.rtdbInstances?.entries() ?? []) instance.sessions.clear();
}

export function ok(port: PortLike, id: string, value: unknown): void {
  post(port, { t: 'res', id, ok: true, value });
}

export function fail(port: PortLike, id: string, err: unknown): void {
  // The serialized error carries `denialContext` when present (spike gap 6) —
  // post it whole so the structured denial frame reaches remote consumers.
  post(port, { t: 'res', id, ok: false, error: serializeError(err) });
}

/**
 * Flush before acknowledgment. The owning runtime may require persistence
 * failures to reach the caller. SharedWorker retains its existing policy:
 * await the flush, but log storage failures and acknowledge the memory write.
 * Flushing here avoids relying on a debounce timer that worker termination
 * could interrupt after the caller has already received success.
 */
export async function bestEffortFlush(ctx: HostCtx, method: PersistedOperationMethod | 'disconnect'): Promise<void> {
  const flushPersistence = ctx.flushPersistence;
  const hasRuntimePolicy = flushPersistence !== undefined;
  if (hasRuntimePolicy) return flushPersistence();
  try {
    await ctx.sandbox.flush?.();
  } catch (e) {
    console.warn(`[pyric worker] persistence flush after ${method} failed:`, e);
  }
}
