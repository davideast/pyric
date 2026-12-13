import { getMessagingBroker } from 'pyric/messaging/internal';
import { doc, getFirestore } from 'pyric/firestore';
import {
  DEFAULT_FIRESTORE_DATABASE,
  declareFirestoreDatabase,
  isValidFirestoreDatabaseId,
  listDeclaredFirestoreDatabases,
  seedDocuments,
  setRules,
  snapshotDocuments,
} from 'pyric/sandbox/firestore';
import { rulesSourceRejection } from 'pyric/rules/internal';
import { rtdbRulesSourceRejection } from 'pyric/rules/internal/rtdb';
import { getAdminDatabase, sandbox as rtdbSandbox } from 'pyric/database';
import { heldDatabaseInstances } from 'pyric/database/internal';
import { sandbox as authOps, type SeedUser } from 'pyric/auth';
import {
  applyFirestoreIndexesUpdate,
  applyFirestoreRulesUpdate,
  firestoreRulesUpdateNotice,
  installServedFirestoreRules,
  type FirestoreIndexesUpdate,
  type FirestoreRulesUpdate,
} from '../firestore-rules-install.js';
import {
  applyStorageRulesUpdate,
  installServedStorageRules,
  storageRulesUpdateNotice,
  type StorageRulesUpdate,
} from '../storage-rules-install.js';
import { decodeSnapshotMap } from 'pyric/sandbox/internal';
import type { InitPayload } from '../namespace.js';
import { avatarMintForPayload } from '../assets/avatar-url.js';
import { ensureAuth, type HostCtx } from './host.js';
import { ensureConfiguredAiBroker } from './host-ai.js';
import { defaultInstanceNameOf, rtdbInstance } from './host/rtdb-instances.js';
import { liveCallValues } from './host/observe.js';
import {
  databaseInstanceRulesHost,
  deployFirestoreRulesToHost,
  firestoreRuleMessages,
  resolvePendingDatabaseTargets,
  setDatabaseRules,
  setDatabaseTargetRules,
} from './host/rules.js';
import { connectDatabaseInstanceRules, createPendingDatabaseTargets } from '../database-instance-rules-host.js';
import { buildLiveSessionCaptureFixture } from '../session-capture-fixture.js';
import { STATE_FIXTURE_SCHEMA } from '../../verify/file-format.js';
import { bindSandboxToCheckpointBackend } from './hosted-checkpoint-bind.js';

export {
  buildWorkerCtx,
  hydrateEventHistory,
  MAX_PRIMED_EVENTS,
  WORKER_PERSISTENCE_KEY,
  workerPersistenceKey,
  type WorkerBootEnv,
} from './worker-boot.js';

const CAPTURE_MAX_DELAY_MS = 2_000;

/** Injected environment — `fetch` is the only ambient the worker init needs. */
export interface ServeInitEnv {
  fetch: typeof fetch;
  /** Capture coalescing window (ms), measured from the first pending event. Default 400. */
  captureDebounceMs?: number;
}

/** Minimal EventSource surface the worker hot-reload needs. */
export interface EventSourceLike {
  addEventListener(type: string, listener: (ev: { data: string }) => void): void;
  close(): void;
}

/**
 * Re-deploy rules to the worker's sandbox when `pyric dev` hot-reloads rules.
 */
export function setupWorkerHotReload(
  ctx: HostCtx,
  makeEventSource: (url: string) => EventSourceLike,
): () => void {
  const events = makeEventSource('/__pyric/events');
  events.addEventListener('rules-changed', (ev) => {
    try {
      const { rules } = JSON.parse(ev.data) as { rules: string; rulesHash?: string };
      const deployed = deployFirestoreRulesToHost(ctx, rules);
      if (deployed.rejectionMessage !== null) throw new Error(deployed.rejectionMessage);
    } catch (err) {
      let reason = String(err);
      if (err instanceof Error) reason = err.message;
      // eslint-disable-next-line no-console
      console.error('[pyric worker] rules hot-reload failed:', reason);
    }
  });
  events.addEventListener('firestore-rules-update', (ev) => {
    try {
      const update = JSON.parse(ev.data) as FirestoreRulesUpdate;
      applyFirestoreRulesUpdate(ctx.sandbox, update, (dbId, rules) => {
        const deployed = deployFirestoreRulesToHost(ctx, rules, dbId);
        if (deployed.rejectionMessage !== null) throw new Error(deployed.rejectionMessage);
      });
      // eslint-disable-next-line no-console
      console.info(`[pyric worker] ${firestoreRulesUpdateNotice(update)}`);
    } catch (err) {
      let reason = String(err);
      if (err instanceof Error) reason = err.message;
      // eslint-disable-next-line no-console
      console.error('[pyric worker] firestore rules hot-reload failed:', reason);
    }
  });
  events.addEventListener('firestore-indexes-update', (ev) => {
    try {
      applyFirestoreIndexesUpdate(ctx.sandbox, JSON.parse(ev.data) as FirestoreIndexesUpdate);
      // eslint-disable-next-line no-console
      console.info('[pyric worker] firestore indexes hot-reloaded');
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      // eslint-disable-next-line no-console
      console.error('[pyric worker] firestore indexes hot-reload failed:', reason);
    }
  });
  events.addEventListener('rtdb-rules-update', (ev) => {
    try {
      const { instance: name, target, rules, policy } = JSON.parse(ev.data) as {
        instance?: string;
        target?: string;
        rules: { rules: Record<string, unknown> } | null;
        rulesHash?: string | null;
        policy?: 'allow' | 'deny';
      };
      if (target !== undefined) {
        const deployed = setDatabaseTargetRules(ctx, target, rules);
        if (!deployed.ok) throw new Error(`Realtime Database rules not loaded: ${deployed.messages.map((message) => message.text).join('; ')}`);
        const verb = rules === null ? 'removed' : 'hot-reloaded';
        // eslint-disable-next-line no-console
        console.info(`[pyric worker] Realtime Database rules of deploy target "${target}" ${verb}`);
        return;
      }
      const label = name === undefined ? 'the default instance' : `instance "${name}"`;
      if (rules === null) {
        const instance = rtdbInstance(ctx, name);
        const resolvedPolicy = policy ?? 'deny';
        rtdbSandbox.setDefaultPolicy(instance.live, resolvedPolicy);
        rtdbSandbox.setRules(instance.live, null);
        delete instance.rules;
        // eslint-disable-next-line no-console
        console.info(`[pyric worker] Realtime Database rules of ${label} removed; reads/writes default to ${resolvedPolicy}`);
        return;
      }
      const deployed = setDatabaseRules(ctx, name, rules);
      if (!deployed.ok) {
        throw new Error(`Realtime Database rules not loaded: ${deployed.messages.map((message) => message.text).join('; ')}`);
      }
      // eslint-disable-next-line no-console
      console.info(`[pyric worker] Realtime Database rules of ${label} hot-reloaded`);
    } catch (err) {
      let errorMessage = String(err);
      if (err instanceof Error) errorMessage = err.message;
      // eslint-disable-next-line no-console
      console.error('[pyric worker] database rules hot-reload failed:', errorMessage);
    }
  });
  events.addEventListener('storage-rules-update', (ev) => {
    void (async () => {
      const update = JSON.parse(ev.data) as StorageRulesUpdate;
      await applyStorageRulesUpdate(ctx.sandbox, update);
      // eslint-disable-next-line no-console
      console.info(`[pyric worker] ${storageRulesUpdateNotice(update)}`);
    })().catch((err: unknown) => {
      let errorMessage = String(err);
      if (err instanceof Error) errorMessage = err.message;
      // eslint-disable-next-line no-console
      console.error('[pyric worker] storage rules hot-reload failed:', errorMessage);
    });
  });
  return () => events.close();
}

/** What `applyServeInit` did — surfaced for diagnostics + tests. */
export interface ServeInitResult {
  rulesDeployed: boolean;
  storageRulesDeployed: boolean;
  seededDocs: number;
  seededUsers: number;
  captureEnabled: boolean;
  messagingEnabled: boolean;
  rulesParseError: string | null;
  seedSkipped: 'existing-data' | null;
  dispose(): void;
}

function hasNonEmptyRtdbState(state: unknown): boolean {
  if (state === null || state === undefined) return false;
  if (Array.isArray(state)) return state.length > 0;
  if (typeof state === 'object') return Object.keys(state).length > 0;
  return true;
}

function sandboxHasExistingData(ctx: HostCtx): boolean {
  const docs = snapshotDocuments(ctx.sandbox);
  if (Object.keys(docs).length > 0) return true;
  for (const dbId of listDeclaredFirestoreDatabases(ctx.sandbox)) {
    if (Object.keys(snapshotDocuments(ctx.sandbox, dbId)).length > 0) return true;
  }
  const auth = ensureAuth(ctx);
  if (authOps.exportUsers(auth).length > 0) return true;
  if (hasNonEmptyRtdbState(rtdbSandbox.snapshotState(rtdbInstance(ctx).live))) return true;
  for (const name of heldDatabaseInstances(ctx.sandbox)) {
    const db = getAdminDatabase(ctx.sandbox, name);
    if (hasNonEmptyRtdbState(rtdbSandbox.snapshotState(db))) return true;
  }
  return false;
}

const SANDBOX_SEED_SECTION_KEYS: ReadonlySet<string> = new Set([
  'firestore',
  'firestoreDatabases',
  'firestoreDeclared',
  'database',
  'users',
  'storage',
  'firestoreRules',
  'firestoreDatabaseRules',
  'databaseRules',
  'storageRules',
]);

function isPlainSeedObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSeedableDatabaseRoot(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return true;
  return isPlainSeedObject(value);
}

function isSandboxSeedEnvelope(seed: Record<string, unknown>): boolean {
  if ('version' in seed) return false;
  if ('schema' in seed && seed.schema !== STATE_FIXTURE_SCHEMA) return false;
  const keys = Object.keys(seed);
  if (keys.length === 0) return false;
  return keys.every((key) => key === 'schema' || SANDBOX_SEED_SECTION_KEYS.has(key));
}

function decodeSeedDocuments(
  ctx: HostCtx,
  rawDocs: Record<string, Record<string, unknown>>,
  databaseId?: string,
): Record<string, Record<string, unknown>> {
  let targetDb = ctx.db;
  if (databaseId !== undefined && databaseId !== DEFAULT_FIRESTORE_DATABASE) {
    targetDb = getFirestore(ctx.sandbox, databaseId);
  }
  const referenceDecoder = {
    create: (refPath: string, refDatabaseId?: string) => {
      if (refDatabaseId !== undefined && refDatabaseId !== DEFAULT_FIRESTORE_DATABASE) {
        return doc(getFirestore(ctx.sandbox, refDatabaseId), refPath);
      }
      return doc(targetDb, refPath);
    },
  };
  const decoded: Record<string, Record<string, unknown>> = {};
  for (const [docPath, rawDoc] of Object.entries(rawDocs)) {
    if (!isPlainSeedObject(rawDoc)) continue;
    Object.defineProperty(decoded, docPath, {
      value: decodeSnapshotMap(rawDoc, referenceDecoder),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return decoded;
}

/**
 * Apply the init payload to the worker's sandbox.
 */
export function applyServeInit(
  ctx: HostCtx,
  payload: InitPayload,
  env: ServeInitEnv = { fetch: globalThis.fetch },
): ServeInitResult {
  bindSandboxToCheckpointBackend(ctx.checkpointBackend, ctx.sandbox);
  const result: ServeInitResult = {
    rulesDeployed: false,
    storageRulesDeployed: false,
    seededDocs: 0,
    seededUsers: 0,
    captureEnabled: false,
    messagingEnabled: false,
    rulesParseError: null,
    seedSkipped: null,
    dispose: () => {},
  };

  if (payload.messaging === true) {
    getMessagingBroker(ctx.sandbox);
    ctx.messagingEnabled = true;
    result.messagingEnabled = true;
  }

  if (ctx.aiEngine === undefined && payload.ai?.engine !== undefined) {
    ctx.aiEngine = payload.ai.engine;
  }
  if (ctx.aiEngine !== undefined) {
    ensureConfiguredAiBroker(ctx);
  }

  const avatarMint = avatarMintForPayload(payload.avatars);
  if (avatarMint) {
    authOps.setAvatarMint(ensureAuth(ctx), avatarMint);
  }

  if (payload.rules) {
    const rejection = rulesSourceRejection(payload.rules);
    if (rejection !== null) {
      result.rulesParseError = `Firestore ${rejection.message}`;
      console.error(
        '[pyric worker] firestore.rules not loaded, running WITHOUT your rules:',
        result.rulesParseError,
      );
    } else {
      const lint = setRules(ctx.sandbox, payload.rules);
      result.rulesDeployed = true;
      ctx.activeRules ??= {};
      ctx.activeRules.firestore = {
        source: payload.rules,
        lastKnownGood: payload.rules,
        updatedAt: Date.now(),
        status: 'active',
        messages: firestoreRuleMessages(lint),
      };
    }
  }
  const hostFirestoreDeploy = (dbId: string, rules: string): void => {
    const deployed = deployFirestoreRulesToHost(ctx, rules, dbId);
    if (deployed.rejectionMessage !== null) {
      throw new Error(deployed.rejectionMessage);
    }
  };
  for (const notice of installServedFirestoreRules(ctx.sandbox, payload, hostFirestoreDeploy)) {
    console.info(`[pyric] ${notice}`);
  }
  if (Object.keys(payload.firestoreDatabases?.rules ?? {}).length > 0) {
    result.rulesDeployed = true;
  }

  ctx.rtdbDefaultPolicy = payload.permissive ? 'allow' : 'deny';
  const instances = payload.databaseInstances;
  if (instances) ctx.defaultRtdbInstance = instances.defaultInstance;
  if (instances?.projectId) ctx.rtdbProjectId = instances.projectId;
  if (instances?.rulesFiles) ctx.rtdbRulesFiles = instances.rulesFiles;
  const rtdb = rtdbInstance(ctx);
  rtdbSandbox.setDefaultPolicy(rtdb.live, ctx.rtdbDefaultPolicy);
  if (instances) {
    ctx.pendingDatabaseTargets = createPendingDatabaseTargets(instances.pendingTargets);
    try {
      connectDatabaseInstanceRules(databaseInstanceRulesHost(ctx), instances);
    } catch (error) {
      let detail: string;
      if (error instanceof Error) {
        detail = error.message;
      } else {
        detail = String(error);
      }
      throw new Error(`database rules not loaded in the sandbox: ${detail}`);
    }
    resolvePendingDatabaseTargets(ctx);
  } else if (payload.databaseRules) {
    const refusal = rtdbRulesSourceRejection(payload.databaseRules);
    if (refusal !== null) throw new Error(`database.rules.json not loaded in the sandbox: ${refusal.message}`);
    rtdbSandbox.setRules(rtdb.live, payload.databaseRules);
    rtdb.rules = {
      source: payload.databaseRules,
      updatedAt: Date.now(),
      status: 'active',
      messages: [],
    };
  }

  for (const notice of installServedStorageRules(ctx.sandbox, payload)) console.info(`[pyric] ${notice}`);
  const deploysBucketRules = Object.keys(payload.storageBucketRules ?? {}).length > 0;
  if (payload.storageRules || deploysBucketRules) {
    result.storageRulesDeployed = true;
  }

  const hasSeedDocuments = payload.seed !== null && Object.keys(payload.seed).length > 0;
  const hasAuthUsers = Boolean(payload.authUsers?.length);
  const hasFixtureData = hasSeedDocuments || hasAuthUsers;
  const hasExistingData = hasFixtureData && sandboxHasExistingData(ctx);
  const restoresAuthUsers = payload.persist || Boolean(payload.seedState);
  const skipsFixture = hasExistingData && (hasSeedDocuments || !restoresAuthUsers);
  if (skipsFixture) {
    result.seedSkipped = 'existing-data';
    console.info(
      '[pyric worker] --seed skipped: the sandbox already has restored data (persisted state or ' +
        'an earlier session in this browser) — the fixture would have overwritten it. Use ' +
        '`--persist --fresh` to discard existing state and re-seed from scratch.',
    );
  }

  const mayRestoreUsers = !hasExistingData || restoresAuthUsers;
  if (hasAuthUsers && mayRestoreUsers) {
    const auth = ensureAuth(ctx);
    const existing = authOps.exportUsers(auth);
    const users = (payload.authUsers as unknown as ReadonlyArray<SeedUser>).filter(user =>
      !existing.some(record => record.tenantId === user.tenantId && (
        record.uid === user.uid || (user.email && record.email?.toLowerCase() === user.email.toLowerCase())
      )),
    );
    authOps.seedUsers(auth, users);
    result.seededUsers = users.length;
  }

  if (!hasExistingData && payload.seed && Object.keys(payload.seed).length > 0) {
    const rawSeed = payload.seed as Record<string, unknown>;
    if (isSandboxSeedEnvelope(rawSeed)) {
      let firestoreSection: Record<string, Record<string, unknown>> = {};
      if (isPlainSeedObject(rawSeed.firestore)) {
        firestoreSection = rawSeed.firestore as Record<string, Record<string, unknown>>;
      }
      const decodedDocs = decodeSeedDocuments(ctx, firestoreSection);
      if (Object.keys(decodedDocs).length > 0) {
        seedDocuments(ctx.sandbox, decodedDocs);
        result.seededDocs += Object.keys(decodedDocs).length;
      }
      if (Array.isArray(rawSeed.firestoreDeclared)) {
        for (const rawId of rawSeed.firestoreDeclared) {
          if (typeof rawId === 'string' && rawId !== DEFAULT_FIRESTORE_DATABASE && isValidFirestoreDatabaseId(rawId)) {
            declareFirestoreDatabase(ctx.sandbox, rawId);
          }
        }
      }
      if (isPlainSeedObject(rawSeed.firestoreDatabaseRules)) {
        for (const [dbId, ruleSource] of Object.entries(rawSeed.firestoreDatabaseRules)) {
          if (dbId === DEFAULT_FIRESTORE_DATABASE || !isValidFirestoreDatabaseId(dbId)) continue;
          if (typeof ruleSource !== 'string' || ruleSource.length === 0) continue;
          deployFirestoreRulesToHost(ctx, ruleSource, dbId);
        }
      }
      if (isPlainSeedObject(rawSeed.firestoreDatabases)) {
        for (const [dbId, rawDbDocs] of Object.entries(rawSeed.firestoreDatabases)) {
          if (dbId === DEFAULT_FIRESTORE_DATABASE || !isValidFirestoreDatabaseId(dbId)) continue;
          if (!isPlainSeedObject(rawDbDocs)) continue;
          declareFirestoreDatabase(ctx.sandbox, dbId);
          const decodedNamed = decodeSeedDocuments(
            ctx,
            rawDbDocs as Record<string, Record<string, unknown>>,
            dbId,
          );
          if (Object.keys(decodedNamed).length > 0) {
            seedDocuments(ctx.sandbox, decodedNamed, dbId);
            result.seededDocs += Object.keys(decodedNamed).length;
          }
        }
      }
      if (isPlainSeedObject(rawSeed.database)) {
        rtdbSandbox.setData(rtdb.live, rawSeed.database);
      } else if (isSeedableDatabaseRoot(rawSeed.database)) {
        rtdbSandbox.setData(rtdb.live, { '/': rawSeed.database });
      }
    } else {
      const decodedDocs = decodeSeedDocuments(ctx, payload.seed);
      seedDocuments(ctx.sandbox, decodedDocs);
      result.seededDocs = Object.keys(decodedDocs).length;
    }
  }

  if (payload.capture) {
    const captureIntervalMs = env.captureDebounceMs ?? 400;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight: Promise<void> | null = null;
    let dirty = false;
    let dirtySince: number | undefined;
    let disposed = false;

    const postCapture = async (): Promise<void> => {
      const auth = ensureAuth(ctx);
      const defaultStorageBucket =
        typeof ctx.appOptions?.storageBucket === 'string' ? ctx.appOptions.storageBucket : undefined;
      const body = JSON.stringify(buildLiveSessionCaptureFixture({
        sandbox: ctx.sandbox,
        defaultDatabase: rtdbInstance(ctx).live,
        defaultInstance: defaultInstanceNameOf(ctx),
        ...(defaultStorageBucket !== undefined ? { defaultStorageBucket } : {}),
        authState: {
          users: authOps.exportUsers(auth),
          currentUser: ctx.sandbox.currentUser,
        },
        capturedBy: ctx.instanceId,
        observedCalls: Object.fromEntries(liveCallValues(ctx.sandbox)),
      }));
      const captureHeaders: Record<string, string> = {
        'content-type': 'application/json',
      };
      if (payload.sessionToken) {
        captureHeaders['x-pyric-session-token'] = payload.sessionToken;
      }
      const controller = new AbortController();
      const deadline = setTimeout(() => controller.abort(), CAPTURE_MAX_DELAY_MS);
      try {
        await env.fetch('/__pyric/capture', {
          method: 'POST',
          headers: captureHeaders,
          body,
          signal: controller.signal,
        }).catch(() => {});
      } finally {
        clearTimeout(deadline);
      }
    };

    const schedule = (): void => {
      if (disposed || timer !== null || inFlight !== null) return;
      const startedAt = dirtySince ?? performance.now();
      const remaining = startedAt + CAPTURE_MAX_DELAY_MS - performance.now();
      const delay = Math.max(0, Math.min(captureIntervalMs, remaining));
      timer = setTimeout(() => { timer = null; void flush().catch(() => {}); }, delay);
    };

    const flush = async (): Promise<void> => {
      while (inFlight) await inFlight;
      if (disposed) return;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      dirty = false;
      dirtySince = undefined;
      inFlight = postCapture();
      try { await inFlight; }
      finally {
        inFlight = null;
        if (dirty) schedule();
      }
    };

    const unsub = ctx.sandbox.onEvent(() => {
      dirty = true;
      dirtySince ??= performance.now();
      schedule();
    });

    result.captureEnabled = true;
    ctx.captureFlush = flush;
    result.dispose = (): void => {
      disposed = true;
      if (timer) clearTimeout(timer);
      unsub();
      ctx.captureFlush = undefined;
    };
  }

  return result;
}
