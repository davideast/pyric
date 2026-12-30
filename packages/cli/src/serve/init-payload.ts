import type { IndexesConfig } from 'pyric/sandbox/internal';
import type { AiEngineConfigWire } from './worker/protocol.js';
import type { OwnersConfig } from './owners-config.js';

/** A Realtime Database ruleset as `database.rules.json` holds it. */
export type RtdbRulesJson = { rules: Record<string, unknown> };

/** The Realtime Database instances a project deploys rules to, read as the Firebase CLI reads `firebase.json`. */
export interface DatabaseInstancesRules {
  /** The instance `getDatabase()` selects without a URL. */
  defaultInstance: string;
  /**
   * The project the server resolved, when one is set. `<projectId>` names the
   * default instance as `<projectId>-default-rtdb` does, so the sandbox
   * recognizes it before an app names its project.
   */
  projectId?: string;
  /** Each declared instance's rules, keyed by instance name; null while its rules file does not exist. */
  rules: Record<string, RtdbRulesJson | null>;
  /** Each declared instance's rules file, relative to the project directory, for messages that name it. */
  rulesFiles?: Record<string, string>;
  /** `firebase.json` target entries no project resolved when the server started. */
  pendingTargets?: PendingDatabaseTargetRules[];
}

/** Where a database ruleset deploys: an instance name, absent for the
 *  default instance, or an unresolved deploy target. */
type DatabaseRulesDestination = string | { target: string };

/** Where a ruleset deploys on the Node host: a database destination, or a
 *  Storage bucket by name (absent for the default bucket). A Storage ruleset
 *  with `{ target }` deploys to a pending Storage deploy target. */
export type RulesDestination = DatabaseRulesDestination | { bucket: string };

/**
 * A `firebase.json` deploy target the server could not map to instances,
 * because no project was set or the project does not map it. The sandbox
 * applies its rules once the page's app config names a project.
 */
export interface PendingDatabaseTargetRules {
  /** The deploy target name. */
  target: string;
  /** The target's rules; null while its rules file does not exist. */
  rules: RtdbRulesJson | null;
  /** The instance names `.firebaserc` maps the target to, by project id. */
  instancesByProject: Record<string, string[]>;
}

/** A `firebase.json` Storage deploy target the server could not map to buckets. */
export interface PendingStorageTargetRules {
  /** The deploy target name. */
  target: string;
  /** The target's rules source; null while its rules file does not exist. */
  rules: string | null;
  /** The bucket names `.firebaserc` maps the target to, by project id. */
  bucketsByProject: Record<string, string[]>;
}

/** The named Firestore databases a project declares in `firebase.json`, with each database's rules. */
export interface FirestoreDatabasesRules {
  /** Every valid named Firestore database `firebase.json` declares, whether or not it deploys rules. */
  declared: string[];
  /** Each declared named database's rules, keyed by database id; null when declared with no rules file. */
  rules: Record<string, { rules: string; rulesHash: string } | null>;
  /** Each configured database's rules file, relative to the project directory, for diagnostics. */
  rulesFiles?: Record<string, string>;
}

/** A `firebase.json` Firestore deploy target the server could not map to databases at startup. */
export interface PendingFirestoreTargetRules {
  /** The deploy target name. */
  target: string;
  /** The target's prepared rules source; null when omitted or while its rules file does not exist. */
  rules: string | null;
  /** Hash of `rules` when non-null. */
  rulesHash?: string | null;
  /** The target's parsed `firestore.indexes.json` when configured and present on disk. */
  indexes?: IndexesConfig | null;
  /** The database ids `.firebaserc` maps the target to, by project id. */
  databasesByProject: Record<string, string[]>;
}

/** Browser-safe wire contract served by `/__pyric/init.json`. */
export interface InitPayload {
  /**
   * This host boot's identity, on a Node host. A Node process presents it on
   * attach, as a page presents the one stamped into its HTML, so the host
   * knows the process is verified against this boot.
   */
  instanceId?: string;
  /** This payload went to a client on another machine, which gets no project data. */
  remotePeer?: boolean;
  /** Per-server capability for the warning-only activity report endpoint. */
  activityToken?: string;
  /** Per-boot session capability token required on workspace and project endpoints. */
  sessionToken?: string;
  rules: string | null;
  rulesHash: string | null;
  /** Named Firestore databases declared in `firebase.json` and each database's deployed rules. */
  firestoreDatabases?: FirestoreDatabasesRules | null;
  /** Firestore deploy targets no project resolved at startup; resolved once app config names a project. */
  firestorePendingTargets?: PendingFirestoreTargetRules[];
  /** Parsed `firestore.indexes.json` configs by database id (`(default)` or named) for files present on disk. */
  firestoreIndexes?: Record<string, IndexesConfig> | null;
  /** The default instance's Realtime Database rules, for consumers that serve one database. */
  databaseRules?: RtdbRulesJson | null;
  databaseRulesHash?: string | null;
  /** Every Realtime Database instance `firebase.json` deploys rules to, with its rules. */
  databaseInstances?: DatabaseInstancesRules | null;
  /** Explicit opt-in to permissive default access when rules are unconfigured. */
  permissive?: boolean;
  /** Storage rules installed before the first Storage operation. A dev server
   *  replaces them over `storage-rules-update` when the rules file changes. */
  storageRules: string | null;
  storageRulesHash: string | null;
  /**
   * The Storage rules each bucket `firebase.json` names gets, by bucket name.
   * The default bucket's are `storageRules`. A bucket in neither is locked,
   * or open when `permissive` is set.
   * A dev server replaces one bucket's over `storage-rules-update` with its
   * `bucket` named. Absent on older servers.
   */
  storageBucketRules?: Record<string, { rules: string; rulesHash: string }> | null;
  /** Storage deploy targets no project resolved at startup. Their buckets stay locked (open when `permissive` is set) until the page's app config names a project `.firebaserc` maps them for. */
  storagePendingTargets?: PendingStorageTargetRules[];
  /**
   * Local project identity -- the served project directory. Scopes the
   * storage IndexedDB database name (`pyric-storage:<projectKey>`, issue
   * #359): IndexedDB is origin-scoped, so without this every project served
   * on one localhost port shared one storage database. Local-only (a dev
   * server path never leaves the machine). Absent/null on older servers --
   * consumers fall back to the legacy shared name.
   */
  projectKey?: string | null;
  bridgeUrl: string | null;
  /** Configured maximum bridge frame size in bytes when different from the 64 MiB default. */
  maxFrameBytes?: number;
  /** Explicit Node ownership; browser startup must not select a local store. */
  hosted?: boolean;
  persistenceUnhealthy?: boolean;
  seed: Record<string, Record<string, unknown>> | null;
  persist?: boolean;
  /** Current saved state version on `/__pyric/state` when persistence is enabled. */
  stateVersion?: number;
  seedState?: unknown | null;
  authUsers?: ReadonlyArray<Record<string, unknown>> | null;
  capture?: boolean;
  messaging?: boolean;
  /**
   * True exactly when `/__pyric/assets/avatar/<uid>` is mounted (`avatars`
   * was not explicitly disabled -- see `avatars-config.ts`). Only this flag
   * travels to the page; the resolved set directory or source never does,
   * mirroring the AI proxy's server-only-config asymmetry. A browser
   * consumer that backfills `photoURL` from this flag is a later task.
   */
  avatars?: boolean;
  /**
   * True exactly when this server's avatars config carries a `source`, the
   * only configuration whose images can arrive after the first request: a
   * generated image supersedes the placeholder the browser was served while
   * it ran. `avatars` says the route is mounted; this says an upgrade is
   * possible at all. The page decides on this flag whether to open a
   * listener, so the default and set-only configurations -- final on the first
   * request -- open no connection.
   */
  avatarUpgrades?: boolean;
  /**
   * Plugin-level AI config (`@pyric/cli/vite`'s `ai.engine`). Only the ENGINE
   * travels here -- the OpenAI proxy upstream is a server-side namespace option
   * that never reaches the page. The worker host reads `ai.engine` into
   * `ctx.aiEngine`, which wins over any op-carried `engine` (see host-ai.ts).
   * Absent under `pyric dev` (no CLI surface) and whenever the plugin sets no
   * engine. The in-page fallback path receives the same engine synchronously
   * via the injected `globalThis.__PYRIC_AI_ENGINE__` (init.json can't be read
   * synchronously by the served `getAI`).
   */
  ai?: { engine?: AiEngineConfigWire } | null;
}

/**
 * Synchronous page transport selection, injected before application modules.
 * It also carries the project's listener-owner settings, which must be in
 * force before the application opens its first listener.
 */
export type WorkerInitPayload = Pick<
  InitPayload,
  'hosted' | 'projectKey' | 'bridgeUrl' | 'persistenceUnhealthy' | 'instanceId' | 'sessionToken' | 'maxFrameBytes'
> & {
  /** `owners` from `pyric.json` or the Vite plugin; absent when neither sets it. */
  owners?: OwnersConfig;
};

declare global {
  var __PYRIC_WORKER_INIT__: WorkerInitPayload | undefined;
  var __PYRIC_HOST_INSTANCE_ID__: string | undefined;
}
