/**
 * Replay plane hosts (`node` and `worker`) for `replayRepro`.
 *
 * Extracted from `replay.ts` so each replay module stays small and focused.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InitPayload } from '../init-payload.js';
import type { InboundMessage, OutboundMessage } from '../worker/protocol.js';
import type { PortLike } from '../worker/host-context.js';
import type { ReproBase } from './format.js';

const CLOCK_SESSION = '__repro_clock';

export interface Plane {
  send(session: string, frame: InboundMessage): void;
  /** Frames the host sent a session since the plane started. */
  received(session: string): OutboundMessage[];
  deployRules(service: 'firestore' | 'database' | 'storage', source: unknown, instance?: string): Promise<void>;
  clearActiveFirestoreRules(): void;
  disconnectClient(session: string, event: 'disconnect' | 'interrupted'): Promise<void>;
  stageUpload(uploadId: string, partIndex: number, offset: number, bytes: Uint8Array): Promise<void>;
  /** A custom token for `uid`, minted the way `createCustomToken` mints one, for this plane's project and clock. */
  mintCustomToken(uid: string, claims?: Record<string, unknown>): Promise<string>;
  /** Current sandbox clock instant in epoch milliseconds on this plane. */
  nowMillis(): Promise<number>;
  close(): Promise<void>;
}

export function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export async function waitFor<T>(find: () => T | undefined, timeoutMs: number): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = find();
    if (found !== undefined) return found;
    if (Date.now() >= deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** The project configuration a plane boots with, as `/__pyric/init.json` would carry it. */
export function payloadFor(base: ReproBase, projectKey: string, hosted: boolean): InitPayload {
  const declared: Record<string, { rules: Record<string, unknown> }> = {};
  for (const [name, rules] of Object.entries(base.rules.database)) if (rules) declared[name] = rules;
  return {
    rules: base.rules.firestore, rulesHash: null,
    storageRules: base.rules.storage, storageRulesHash: null,
    databaseInstances: {
      defaultInstance: base.defaultInstance,
      ...(base.projectId !== undefined ? { projectId: base.projectId } : {}),
      rules: declared,
    },
    permissive: base.permissive,
    bridgeUrl: null, seed: null, capture: false, hosted, projectKey,
    messaging: base.messaging === true,
  };
}

async function installIndexedDb(): Promise<void> {
  const hasIndexedDb = typeof (globalThis as { indexedDB?: unknown }).indexedDB !== 'undefined';
  if (hasIndexedDb) return;
  const fake = await import('fake-indexeddb');
  Object.assign(globalThis, { indexedDB: fake.indexedDB, IDBKeyRange: fake.IDBKeyRange });
}

function collector() {
  const frames = new Map<string, OutboundMessage[]>();
  return {
    push(session: string, frame: OutboundMessage) {
      let list = frames.get(session);
      if (!list) {
        list = [];
        frames.set(session, list);
      }
      list.push(frame);
    },
    received(session: string): OutboundMessage[] {
      return frames.get(session) ?? [];
    },
  };
}

export async function startNodePlane(base: ReproBase): Promise<Plane> {
  const [{ createHostedRuntime }, { createHostedPersistence }] = await Promise.all([
    import('../hosted/runtime.js'),
    import('../hosted/persistence.js'),
  ]);
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'pyric-repro-')));
  const persistence = await createHostedPersistence(directory);
  const frames = collector();
  let runtime: Awaited<ReturnType<typeof createHostedRuntime>>;
  try {
    runtime = await createHostedRuntime(payloadFor(base, directory, true), 'http://127.0.0.1:1', (message) => {
      const isWorkerReply = message.type === 'worker-message-result' && message.clientSessionId !== undefined;
      if (isWorkerReply) frames.push(message.clientSessionId as string, message.message);
    }, directory, { record: false, persistence });
  } catch (error) {
    persistence.close();
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  const mintConnection = {};
  let clockSeq = 0;
  return {
    send(session, frame) {
      runtime.receive({ type: 'worker-message', clientSessionId: session, message: frame });
    },
    received: frames.received,
    async deployRules(service, source, instance) {
      await runtime.deployRules(service, source === null ? null : typeof source === 'string' ? source : JSON.stringify(source), instance);
    },
    clearActiveFirestoreRules() {
      runtime.clearActiveFirestoreRules();
    },
    async disconnectClient(session, event) {
      runtime.receive({
        type: event === 'disconnect' ? 'worker-client-disconnect' : 'worker-client-interrupted',
        clientSessionId: session,
      });
      await settle();
    },
    async stageUpload(uploadId, _partIndex, offset, bytes) {
      const progress = await persistence.storage.uploadProgress(uploadId);
      if (progress === undefined) return;
      await persistence.storage.appendUpload(uploadId, offset, bytes);
    },
    async mintCustomToken(uid, claims) {
      const minted = await runtime.runMethod({
        instanceId: runtime.instanceId, projectDir: directory, allowProduction: false,
        key: 'auth.createCustomToken', args: { uid, ...(claims ? { developerClaims: claims } : {}) },
      }, mintConnection);
      const token = (minted.data as { token?: unknown } | undefined)?.token;
      if (!minted.ok || typeof token !== 'string') throw new Error(`Replay could not mint a custom token: ${minted.summary}`);
      return token;
    },
    async nowMillis() {
      const id = `repro-clock-${++clockSeq}`;
      runtime.receive({
        type: 'worker-message',
        clientSessionId: CLOCK_SESSION,
        message: { t: 'op', id, method: 'sandbox.clock' } as InboundMessage,
      });
      const reply = await waitFor(
        () => frames.received(CLOCK_SESSION).find((msg) => msg.t === 'res' && msg.id === id),
        2000,
      );
      if (reply?.t === 'res' && reply.ok) {
        const now = (reply.value as { now?: unknown } | undefined)?.now;
        if (typeof now === 'number' && Number.isFinite(now)) return now;
      }
      return Date.now();
    },
    async close() {
      try {
        await runtime.close();
      } finally {
        persistence.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  };
}

export async function startWorkerPlane(base: ReproBase): Promise<Plane> {
  await installIndexedDb();
  const [
    { buildWorkerCtx },
    { cleanupPortWithDisconnect, handleMessage },
    { drainPortRtdbDisconnects },
    { setDatabaseRules, deployFirestoreRulesToHost, normalizeDatabaseRules },
    { createMemoryBackend, getClock },
    { getStorageSandbox },
    { getStorageService, replaceStorageRules },
    { getAuth },
    { mintCustomTokenFor },
  ] = await Promise.all([
    import('../worker/serve-init.js'),
    import('../worker/host.js'),
    import('../worker/host/rtdb.js'),
    import('../worker/host/rules.js'),
    import('pyric/sandbox'),
    import('pyric/storage'),
    import('pyric/storage/internal'),
    import('pyric/auth'),
    import('pyric/auth/internal'),
  ]);
  const payload = payloadFor(base, `pyric-repro-${crypto.randomUUID()}`, false);
  const fetchInit = (async (input: Parameters<typeof fetch>[0]) => {
    const isInit = String(input) === '/__pyric/init.json';
    return isInit ? Response.json(payload) : new Response(null, { status: 404 });
  }) as typeof fetch;
  const ctx = await buildWorkerCtx({ fetch: fetchInit, idb: createMemoryBackend(), makeEventSource: null });
  const frames = collector();
  const ports = new Map<string, { port: PortLike; pending: Promise<void> }>();
  function portFor(session: string) {
    let owned = ports.get(session);
    if (!owned) {
      owned = { port: { postMessage: (message: OutboundMessage) => frames.push(session, message) }, pending: Promise.resolve() };
      ports.set(session, owned);
    }
    return owned;
  }
  return {
    send(session, frame) {
      const owned = portFor(session);
      owned.pending = owned.pending.then(() => {
        if (frame.resumeSession === true) ctx.disconnectedPorts?.delete(owned.port);
        return handleMessage(ctx, owned.port, frame);
      }).catch(() => {});
    },
    received: frames.received,
    async deployRules(service, source, instance) {
      if (service === 'storage') {
        await replaceStorageRules(ctx.sandbox, typeof source === 'string' ? source : null);
      } else if (service === 'database') {
        const deployed = setDatabaseRules(ctx, instance, normalizeDatabaseRules(source));
        if (!deployed.ok) throw new Error(deployed.messages.map((message) => message.text).join('; '));
      } else if (typeof source === 'string') {
        const deployed = deployFirestoreRulesToHost(ctx, source);
        if (!deployed.ok) {
          const errorMessages = deployed.messages.filter((m) => m.severity === 'error').map((m) => m.text).filter(Boolean);
          throw new Error(deployed.rejectionMessage ?? (errorMessages.length > 0 ? errorMessages.join('; ') : 'Invalid Firestore security rules.'));
        }
      }
    },
    clearActiveFirestoreRules() {
      if (ctx.activeRules) delete ctx.activeRules.firestore;
    },
    async disconnectClient(session, event) {
      const owned = ports.get(session);
      if (!owned) return;
      if (event === 'disconnect') {
        ports.delete(session);
        await owned.pending.then(() => cleanupPortWithDisconnect(ctx, owned.port)).catch(() => {});
      } else {
        owned.pending = owned.pending.then(() => drainPortRtdbDisconnects(ctx, owned.port)).catch(() => {});
        await owned.pending;
      }
      await settle();
    },
    async stageUpload(uploadId, partIndex, _offset, bytes) {
      const service = await getStorageService(getStorageSandbox(ctx.sandbox));
      if (!service.backend.putPart) return;
      try {
        await service.backend.putPart(uploadId, partIndex, bytes);
      } catch {
        // Orphaned upload chunks from before a window rollover have no open upload on replay.
      }
    },
    async mintCustomToken(uid, claims) {
      return mintCustomTokenFor(getAuth(ctx.sandbox), uid, claims);
    },
    async nowMillis() {
      return getClock(ctx.sandbox).now();
    },
    async close() {
      ctx.sandbox.dispose();
    },
  };
}
