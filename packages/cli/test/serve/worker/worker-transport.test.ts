import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { initializeSandbox } from 'pyric/sandbox';
import { getFirestore as getSandboxFirestore } from 'pyric/firestore';
import { getStorageSandbox } from 'pyric/storage';
import { bundleWorker } from '../../../src/serve/bundler.js';
import { useTempDirs } from '../../use-temp-dirs.js';
import {
  attachWorkerHost,
  isDedicatedWorkerScope,
  type DedicatedWorkerGlobalScopeLike,
  type HostCtx,
  type SharedWorkerGlobalScopeLike,
} from '../../../src/serve/worker/host.js';
import {
  disconnectClient,
  doc,
  getAuth,
  getBytes,
  getDoc,
  getFirestore,
  getStorage,
  getWorkerVersion,
  ref,
  retireWorkerRuntime,
  rtdbGet,
  rtdbGetDatabase,
  rtdbRef,
  rtdbSet,
  setDatabaseRules,
  setDoc,
  signInAnonymously,
  uploadString,
} from '../../../src/serve/worker/index.js';
import type { ClientPort } from '../../../src/serve/worker/client/handles.js';
import type { InboundMessage, OutboundMessage } from '../../../src/serve/worker/protocol.js';

interface GlobalWorkerConstructors {
  SharedWorker?: unknown;
  Worker?: unknown;
}

const globalScope = globalThis as unknown as GlobalWorkerConstructors;
const hadInitialSharedWorker = 'SharedWorker' in globalScope;
const initialSharedWorker = globalScope.SharedWorker;
const hadInitialWorker = 'Worker' in globalScope;
const initialWorker = globalScope.Worker;

function restoreWorkerGlobals(): void {
  if (hadInitialSharedWorker) {
    globalScope.SharedWorker = initialSharedWorker;
  } else {
    delete globalScope.SharedWorker;
  }
  if (hadInitialWorker) {
    globalScope.Worker = initialWorker;
  } else {
    delete globalScope.Worker;
  }
}

interface RecordedConstruction {
  readonly url: string | URL;
  readonly options: { type?: string; name?: string } | undefined;
}

interface FakeDedicatedWorkerHandle {
  readonly construction: RecordedConstruction;
  readonly scope: DedicatedWorkerGlobalScopeLike;
  readonly closeListeners: Array<() => void>;
  readonly postedToHost: InboundMessage[];
  emitError(message?: string): void;
  terminatedCount(): number;
  scopeClosed(): boolean;
  errorListenerCount(): number;
}

function installFakeDedicatedWorker(
  onSpawn?: (handle: FakeDedicatedWorkerHandle) => void,
): FakeDedicatedWorkerHandle[] {
  const handles: FakeDedicatedWorkerHandle[] = [];
  globalScope.Worker = class FakeDedicatedWorker {
    onmessage: ((event: MessageEvent<OutboundMessage>) => void) | null = null;
    private readonly errorListeners = new Set<(event: { message?: string }) => void>();
    private readonly closeListeners: Array<() => void> = [];
    private terminated = 0;
    private hostClosed = false;
    private readonly postedToHost: InboundMessage[] = [];
    private readonly scope: DedicatedWorkerGlobalScopeLike;

    constructor(url: string | URL, options?: { type?: string; name?: string }) {
      this.scope = {
        onmessage: null,
        postMessage: (message: OutboundMessage) => {
          if (this.terminated > 0) return;
          queueMicrotask(() => {
            if (this.terminated > 0) return;
            this.onmessage?.({ data: message } as MessageEvent<OutboundMessage>);
          });
        },
        close: () => {
          this.hostClosed = true;
        },
        addEventListener: (type: string, listener: () => void) => {
          if (type === 'close') this.closeListeners.push(listener);
        },
      };
      const handle: FakeDedicatedWorkerHandle = {
        construction: { url, options },
        scope: this.scope,
        closeListeners: this.closeListeners,
        postedToHost: this.postedToHost,
        emitError: (message?: string) => {
          for (const listener of [...this.errorListeners]) {
            listener({ message });
          }
        },
        terminatedCount: () => this.terminated,
        scopeClosed: () => this.hostClosed,
        errorListenerCount: () => this.errorListeners.size,
      };
      handles.push(handle);
      onSpawn?.(handle);
    }

    postMessage(message: InboundMessage): void {
      if (this.terminated > 0) return;
      this.postedToHost.push(message);
      queueMicrotask(() => {
        if (this.terminated > 0) return;
        this.scope.onmessage?.({ data: message } as MessageEvent<InboundMessage>);
      });
    }

    terminate(): void {
      this.terminated += 1;
    }

    addEventListener(type: string, listener: (event: { message?: string }) => void): void {
      if (type === 'error') this.errorListeners.add(listener);
    }

    removeEventListener(type: string, listener: (event: { message?: string }) => void): void {
      if (type === 'error') this.errorListeners.delete(listener);
    }
  };
  return handles;
}

interface FakeSharedWorkerHandle {
  readonly construction: RecordedConstruction;
  readonly port: ClientPort;
  readonly postedToHost: InboundMessage[];
  emitError(message?: string): void;
  emitMessage(message: OutboundMessage): void;
  closedCount(): number;
  startedCount(): number;
  errorListenerCount(): number;
}

function installFakeSharedWorker(options?: {
  omitRemoveEventListener?: boolean;
}): {
  constructions: RecordedConstruction[];
  ports: ClientPort[];
  handles: FakeSharedWorkerHandle[];
} {
  const constructions: RecordedConstruction[] = [];
  const ports: ClientPort[] = [];
  const handles: FakeSharedWorkerHandle[] = [];
  const omitRemove = options?.omitRemoveEventListener === true;

  globalScope.SharedWorker = class FakeSharedWorker {
    readonly port: ClientPort;
    private readonly errorListeners = new Set<(event: { message?: string }) => void>();
    private readonly postedToHost: InboundMessage[] = [];
    private closed = 0;
    private started = 0;

    constructor(url: string | URL, init?: { type?: string; name?: string }) {
      const construction: RecordedConstruction = { url, options: init };
      const port: ClientPort = {
        onmessage: null,
        postMessage: (message: InboundMessage) => {
          if (this.closed > 0) return;
          this.postedToHost.push(message);
        },
        start: () => {
          this.started += 1;
        },
        close: () => {
          this.closed += 1;
        },
      };
      this.port = port;
      constructions.push(construction);
      ports.push(port);
      handles.push({
        construction,
        port,
        postedToHost: this.postedToHost,
        emitError: (message?: string) => {
          for (const listener of [...this.errorListeners]) {
            listener({ message });
          }
        },
        emitMessage: (message: OutboundMessage) => {
          if (this.closed > 0) return;
          port.onmessage?.({ data: message } as MessageEvent<OutboundMessage>);
        },
        closedCount: () => this.closed,
        startedCount: () => this.started,
        errorListenerCount: () => this.errorListeners.size,
      });
      if (omitRemove) {
        (this as { removeEventListener?: unknown }).removeEventListener = undefined;
      }
    }

    addEventListener(type: string, listener: (event: { message?: string }) => void): void {
      if (type === 'error') this.errorListeners.add(listener);
    }

    removeEventListener(type: string, listener: (event: { message?: string }) => void): void {
      if (type === 'error') this.errorListeners.delete(listener);
    }
  };
  return { constructions, ports, handles };
}

function createInProcessFallback(
  ctx: HostCtx,
  workerEpoch: string,
): {
  readonly port: ClientPort;
  readonly received: InboundMessage[];
  closeHost(): void;
} {
  const channel = new MessageChannel();
  const received: InboundMessage[] = [];
  const hostPort = channel.port2;
  const scope: SharedWorkerGlobalScopeLike = {
    onconnect: null,
    close() {
      hostPort.close();
    },
  };
  attachWorkerHost({
    scope,
    getCtx: async () => ctx,
    currentCtx: () => ctx,
    workerEpoch,
  });
  scope.onconnect?.({ ports: [hostPort] } as unknown as MessageEvent);
  const originalOnMessage = hostPort.onmessage;
  hostPort.onmessage = (event: MessageEvent<InboundMessage>) => {
    received.push(event.data);
    originalOnMessage?.call(hostPort, event);
  };
  return {
    port: channel.port1 as unknown as ClientPort,
    received,
    closeHost() {
      hostPort.close();
      channel.port1.close();
    },
  };
}

const AUTH_REQUIRED_STORAGE_RULES = `
rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /{path=**} {
      allow read, write: if request.auth != null;
    }
  }
}`;

function createHostContext(instanceId: string): HostCtx {
  const sandbox = initializeSandbox();
  const storage = getStorageSandbox(sandbox, {
    dbName: `worker-transport-${instanceId}`,
    rules: AUTH_REQUIRED_STORAGE_RULES,
  });
  return {
    sandbox,
    db: getSandboxFirestore(sandbox),
    storage,
    instanceId,
    subs: new Map(),
    portSessions: new Map(),
    flushPersistence: async () => {},
  };
}

const makeTempDir = useTempDirs('pyric-dedicated-worker-');
const activeSandboxes: Array<{ dispose(): void }> = [];
const activeCleanups: Array<() => void> = [];

afterEach(() => {
  restoreWorkerGlobals();
  while (activeCleanups.length > 0) {
    activeCleanups.pop()?.();
  }
  while (activeSandboxes.length > 0) {
    activeSandboxes.pop()?.dispose();
  }
});

describe('worker transport selection and dedicated Worker fallback', () => {
  it('uses SharedWorker by default under transport "auto" when SharedWorker is available, and returns the raw port when no fallback remains', () => {
    const shared = installFakeSharedWorker();
    const dedicated = installFakeDedicatedWorker();

    const autoDb = getFirestore('/worker.js', 'shared-session');
    expect(shared.constructions).toEqual([
      { url: '/worker.js', options: { type: 'classic', name: 'shared-session' } },
    ]);
    expect(dedicated).toHaveLength(0);
    expect(shared.handles[0]!.startedCount()).toBe(1);
    expect(shared.handles[0]!.postedToHost).toEqual([{ t: 'clock-subscribe' }]);

    const explicitDb = getFirestore('/worker.js', 'shared-explicit', { transport: 'shared' });
    expect(explicitDb.port).toBe(shared.ports[1]!);

    delete globalScope.Worker;
    const soleTierDb = getFirestore('/worker.js', 'shared-sole');
    expect(soleTierDb.port).toBe(shared.ports[2]!);
  });

  it('forwards custom workerType to SharedWorker and dedicated Worker', () => {
    const shared = installFakeSharedWorker();
    const dedicated = installFakeDedicatedWorker();

    getFirestore('/worker.mjs', 'shared-mod', { transport: 'shared', workerType: 'module' });
    getFirestore('/worker.mjs', 'dedicated-mod', { transport: 'dedicated', workerType: 'module' });

    expect(shared.constructions).toEqual([
      { url: '/worker.mjs', options: { type: 'module', name: 'shared-mod' } },
    ]);
    expect(dedicated.map((h) => h.construction)).toEqual([
      { url: '/worker.mjs', options: { type: 'module', name: 'dedicated-mod' } },
    ]);
  });

  it('falls back to dedicated Worker under transport "auto" when SharedWorker is undefined and round-trips RPCs + teardown', async () => {
    delete globalScope.SharedWorker;
    const ctx = createHostContext('dedicated-auto-instance');
    activeSandboxes.push(ctx.sandbox);

    const handles = installFakeDedicatedWorker((handle) => {
      const attached = attachWorkerHost({
        scope: handle.scope,
        getCtx: async () => ctx,
        currentCtx: () => ctx,
        workerEpoch: 'epoch-auto-1',
      });
      expect(attached.mode).toBe('dedicated');
    });

    const db = getFirestore('/worker.js', 'auto-fallback');
    expect(handles).toHaveLength(1);
    expect(handles[0]!.construction).toEqual({
      url: '/worker.js',
      options: { type: 'classic', name: 'auto-fallback' },
    });

    await expect(getWorkerVersion(db)).resolves.toBe('epoch-auto-1');

    const itemRef = doc(db, 'items/item-1');
    await setDoc(itemRef, { title: 'first', count: 1 });
    const snapshot = await getDoc(itemRef);
    expect(snapshot.exists()).toBe(true);
    expect(snapshot.data()).toEqual({ title: 'first', count: 1 });

    await disconnectClient(db);
    expect(handles[0]!.terminatedCount()).toBe(1);

    // Calling close() again is idempotent and does not terminate twice.
    db.port.close();
    expect(handles[0]!.terminatedCount()).toBe(1);

    // Operations started after disconnect reject instead of posting to the dead worker.
    const postedBefore = handles[0]!.postedToHost.length;
    await expect(getWorkerVersion(db)).rejects.toMatchObject({ code: 'app/app-deleted' });
    expect(handles[0]!.postedToHost.length).toBe(postedBefore);
  });

  it('creates isolated dedicated Workers under transport "dedicated" even when SharedWorker exists, and shares one Worker across services via ClientDb', async () => {
    const shared = installFakeSharedWorker();
    const contexts: HostCtx[] = [];
    const handles = installFakeDedicatedWorker((handle) => {
      const ctx = createHostContext(`dedicated-isolated-${contexts.length + 1}`);
      contexts.push(ctx);
      activeSandboxes.push(ctx.sandbox);
      attachWorkerHost({
        scope: handle.scope,
        getCtx: async () => ctx,
        currentCtx: () => ctx,
        workerEpoch: `epoch-${contexts.length}`,
      });
    });

    const dbA = getFirestore('/worker.js', 'rooms-session', { transport: 'dedicated' });
    const dbB = getFirestore('/worker.js', 'rooms-session', { transport: 'dedicated' });

    expect(shared.constructions).toHaveLength(0);
    expect(handles).toHaveLength(2);
    expect(dbA.port).not.toBe(dbB.port);

    // Multi-service sharing over a single ClientDb uses the exact same dedicated Worker.
    const authA = getAuth(dbA);
    const storageA = getStorage(dbA);
    const rtdbA = rtdbGetDatabase(dbA);
    expect(authA.port).toBe(dbA.port);
    expect(storageA.port).toBe(dbA.port);
    expect(rtdbA.port).toBe(dbA.port);
    expect(handles).toHaveLength(2);

    const cred = await signInAnonymously(authA);
    expect(cred.user.isAnonymous).toBe(true);

    await setDoc(doc(dbA, 'users/u1'), { name: 'alpha' });
    await setDatabaseRules(dbA, { rules: { '.read': 'auth != null', '.write': 'auth != null' } });
    await rtdbSet(rtdbRef(rtdbA, 'rooms/r1/status'), 'open');
    const fileRef = ref(storageA, 'items/readme.txt');
    await uploadString(fileRef, 'hello worker');

    expect((await getDoc(doc(dbA, 'users/u1'))).data()).toEqual({ name: 'alpha' });
    expect((await getDoc(doc(dbB, 'users/u1'))).exists()).toBe(false);
    expect((await rtdbGet(rtdbRef(rtdbA, 'rooms/r1/status'))).val()).toBe('open');
    expect(new TextDecoder().decode(await getBytes(fileRef))).toBe('hello worker');

    await disconnectClient(dbA);
    expect(handles[0]!.terminatedCount()).toBe(1);
    expect(handles[1]!.terminatedCount()).toBe(0);

    await disconnectClient(dbB);
    expect(handles[1]!.terminatedCount()).toBe(1);
  });

  it('reuses the shared transport opener for standalone URL calls to getAuth, getStorage, and rtdbGetDatabase', () => {
    delete globalScope.SharedWorker;
    const handles = installFakeDedicatedWorker();

    const auth = getAuth('/worker.js', 'auth-only', { workerType: 'module' });
    const storage = getStorage('/worker.js', 'storage-only', 'items-bucket', true, undefined, {
      transport: 'dedicated',
    });
    const rtdb = rtdbGetDatabase('/worker.js', 'rtdb-only');

    expect(handles.map((h) => h.construction)).toEqual([
      { url: '/worker.js', options: { type: 'module', name: 'auth-only' } },
      { url: '/worker.js', options: { type: 'classic', name: 'storage-only' } },
      { url: '/worker.js', options: { type: 'classic', name: 'rtdb-only' } },
    ]);

    auth.port.close();
    storage.port.close();
    rtdb.port.close();
    expect(handles.every((h) => h.terminatedCount() === 1)).toBe(true);
  });

  it('throws clear errors when the requested or fallback worker constructors are unavailable', () => {
    delete globalScope.SharedWorker;
    installFakeDedicatedWorker();
    expect(() => getFirestore('/worker.js', undefined, { transport: 'shared' })).toThrow(
      /SharedWorker is not available/,
    );

    installFakeSharedWorker();
    delete globalScope.Worker;
    expect(() => getFirestore('/worker.js', undefined, { transport: 'dedicated' })).toThrow(
      /Worker is not available/,
    );

    delete globalScope.SharedWorker;
    delete globalScope.Worker;
    expect(() => getFirestore('/worker.js')).toThrow(
      /Neither SharedWorker nor Worker is available/,
    );
    expect(() => getAuth('/worker.js')).toThrow(
      /Neither SharedWorker nor Worker is available/,
    );
    expect(() => getStorage('/worker.js')).toThrow(
      /Neither SharedWorker nor Worker is available/,
    );
  });

  it('surfaces dedicated Worker error events via onError and detaches the listener on close', () => {
    delete globalScope.SharedWorker;
    const handles = installFakeDedicatedWorker();
    const errors: Error[] = [];

    const db = getFirestore('/worker.js', 'err-worker', {
      onError: (error) => errors.push(error),
    });

    expect(handles[0]!.errorListenerCount()).toBe(1);
    handles[0]!.emitError('script load failure');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('Pyric Worker error: script load failure');

    db.port.close();
    expect(handles[0]!.errorListenerCount()).toBe(0);
    handles[0]!.emitError('late error after close');
    expect(errors).toHaveLength(1);
  });

  it('terminates a dedicated Worker even when disconnectClient times out waiting for ack', async () => {
    delete globalScope.SharedWorker;
    const handles = installFakeDedicatedWorker();

    const db = getFirestore('/worker.js', 'silent-worker');
    await expect(disconnectClient(db, { ackTimeoutMs: 5 })).rejects.toMatchObject({
      code: 'app/delete-timeout',
    });
    expect(handles[0]!.terminatedCount()).toBe(1);
  });

  it('falls through synchronously from SharedWorker SecurityError to dedicated Worker under transport "auto"', async () => {
    let sharedAttempts = 0;
    globalScope.SharedWorker = class BlockedSharedWorker {
      constructor() {
        sharedAttempts += 1;
        throw new DOMException('SharedWorker is blocked in opaque origin', 'SecurityError');
      }
    };

    const ctx = createHostContext('sync-shared-security-error');
    activeSandboxes.push(ctx.sandbox);
    const handles = installFakeDedicatedWorker((handle) => {
      attachWorkerHost({
        scope: handle.scope,
        getCtx: async () => ctx,
        currentCtx: () => ctx,
        workerEpoch: 'epoch-sync-dedicated',
      });
    });

    const db = getFirestore('/worker.js', 'sandboxed-frame');
    expect(sharedAttempts).toBe(1);
    expect(handles).toHaveLength(1);

    await expect(getWorkerVersion(db)).resolves.toBe('epoch-sync-dedicated');
    await setDoc(doc(db, 'items/item-sync'), { ok: true });
    expect((await getDoc(doc(db, 'items/item-sync'))).data()).toEqual({ ok: true });

    await disconnectClient(db);
    expect(handles[0]!.terminatedCount()).toBe(1);
  });

  it('falls through synchronously to fallbackPort when both SharedWorker and Worker throw SecurityError, and throws with cause detail when omitted', async () => {
    const sharedErr = new DOMException('SharedWorker denied by sandbox', 'SecurityError');
    const dedicatedErr = new DOMException('Worker denied by sandbox', 'SecurityError');
    globalScope.SharedWorker = class BlockedSharedWorker {
      constructor() {
        throw sharedErr;
      }
    };
    globalScope.Worker = class BlockedDedicatedWorker {
      constructor() {
        throw dedicatedErr;
      }
    };

    let thrown: Error | undefined;
    try {
      getFirestore('/worker.js', 'no-fallback');
    } catch (error) {
      thrown = error as Error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown!.message).toContain('shared, dedicated');
    expect(thrown!.message).toContain('Worker denied by sandbox');
    expect(thrown!.cause).toBe(dedicatedErr);

    const ctx = createHostContext('sync-in-process-fallback');
    activeSandboxes.push(ctx.sandbox);
    const fallback = createInProcessFallback(ctx, 'epoch-in-process');
    activeCleanups.push(() => fallback.closeHost());

    let fallbackCalls = 0;
    const db = getFirestore('/worker.js', 'with-fallback', {
      fallbackPort: () => {
        fallbackCalls += 1;
        return fallback.port;
      },
    });
    expect(fallbackCalls).toBe(1);
    expect(db.port).toBe(fallback.port);

    await expect(getWorkerVersion(db)).resolves.toBe('epoch-in-process');
    await setDoc(doc(db, 'users/u1'), { role: 'member' });
    expect((await getDoc(doc(db, 'users/u1'))).data()).toEqual({ role: 'member' });

    await disconnectClient(db);
  });

  it('replays pre-handshake buffered messages in order to dedicated Worker when SharedWorker fires async error', async () => {
    const shared = installFakeSharedWorker();
    const ctx = createHostContext('async-shared-fallback');
    activeSandboxes.push(ctx.sandbox);
    const dedicated = installFakeDedicatedWorker((handle) => {
      attachWorkerHost({
        scope: handle.scope,
        getCtx: async () => ctx,
        currentCtx: () => ctx,
        workerEpoch: 'epoch-async-dedicated',
      });
    });
    const errors: Error[] = [];

    const db = getFirestore('/worker.js', 'async-csp', {
      onError: (error) => errors.push(error),
    });
    expect(shared.handles).toHaveLength(1);
    expect(dedicated).toHaveLength(0);

    const writePromise = setDoc(doc(db, 'items/item-1'), { label: 'first', count: 2 });
    const readPromise = getDoc(doc(db, 'items/item-1'));

    expect(shared.handles[0]!.postedToHost).toHaveLength(3);
    const expectedOrder = shared.handles[0]!.postedToHost.map((msg) =>
      msg.t === 'op' ? `${msg.t}:${msg.method}:${msg.id}` : msg.t,
    );

    shared.handles[0]!.emitError('CSP blocked SharedWorker script');

    expect(shared.handles[0]!.closedCount()).toBe(1);
    expect(shared.handles[0]!.errorListenerCount()).toBe(0);
    expect(errors).toHaveLength(0);
    expect(dedicated).toHaveLength(1);

    const replayedOrder = dedicated[0]!.postedToHost.map((msg) =>
      msg.t === 'op' ? `${msg.t}:${msg.method}:${msg.id}` : msg.t,
    );
    expect(replayedOrder).toEqual(expectedOrder);

    await writePromise;
    const snap = await readPromise;
    expect(snap.exists()).toBe(true);
    expect(snap.data()).toEqual({ label: 'first', count: 2 });

    await disconnectClient(db);
    expect(dedicated[0]!.terminatedCount()).toBe(1);
  });

  it('cascades pre-handshake async errors across SharedWorker -> dedicated Worker -> fallbackPort preserving message order', async () => {
    const shared = installFakeSharedWorker();
    const dedicated = installFakeDedicatedWorker();
    const ctx = createHostContext('async-cascade-fallback');
    activeSandboxes.push(ctx.sandbox);
    const fallback = createInProcessFallback(ctx, 'epoch-cascade-fallback');
    activeCleanups.push(() => fallback.closeHost());
    const errors: Error[] = [];

    const db = getFirestore('/worker.js', 'cascade-csp', {
      onError: (error) => errors.push(error),
      fallbackPort: () => fallback.port,
    });

    const writePromise = setDoc(doc(db, 'rooms/r1'), { state: 'ready' });
    const versionPromise = getWorkerVersion(db);

    shared.handles[0]!.emitError('SharedWorker script failed');
    expect(shared.handles[0]!.closedCount()).toBe(1);
    expect(dedicated).toHaveLength(1);
    expect(errors).toHaveLength(0);

    // Send an additional message while the dedicated Worker is still pre-handshake.
    const readPromise = getDoc(doc(db, 'rooms/r1'));
    const expectedOrder = dedicated[0]!.postedToHost.map((msg) =>
      msg.t === 'op' ? `${msg.t}:${msg.method}:${msg.id}` : msg.t,
    );
    expect(expectedOrder).toHaveLength(4);

    dedicated[0]!.emitError('Worker script failed');
    expect(dedicated[0]!.terminatedCount()).toBe(1);
    expect(dedicated[0]!.errorListenerCount()).toBe(0);
    expect(errors).toHaveLength(0);

    const [, version, snap] = await Promise.all([writePromise, versionPromise, readPromise]);
    expect(version).toBe('epoch-cascade-fallback');
    expect(snap.exists()).toBe(true);
    expect(snap.data()).toEqual({ state: 'ready' });

    const receivedOrder = fallback.received.slice(0, expectedOrder.length).map((msg) =>
      msg.t === 'op' ? `${msg.t}:${msg.method}:${msg.id}` : msg.t,
    );
    expect(receivedOrder).toEqual(expectedOrder);

    await disconnectClient(db);
  });

  it('reports fallback exhaustion via onError when SharedWorker errors asynchronously and dedicated Worker throws synchronously without fallbackPort', () => {
    const shared = installFakeSharedWorker();
    const dedicatedErr = new DOMException('Worker blocked', 'SecurityError');
    globalScope.Worker = class BlockedDedicatedWorker {
      constructor() {
        throw dedicatedErr;
      }
    };
    const errors: Error[] = [];

    const db = getFirestore('/worker.js', 'exhausted-async', {
      onError: (error) => errors.push(error),
    });
    shared.handles[0]!.emitError('SharedWorker CSP error');

    expect(shared.handles[0]!.closedCount()).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('SharedWorker CSP error');
    expect(errors[0]!.message).toContain('Worker blocked');
    expect(errors[0]!.cause).toBe(dedicatedErr);
    db.port.close();
  });

  it('does not fall back on post-handshake error events and forwards them to onError', () => {
    const shared = installFakeSharedWorker();
    const dedicated = installFakeDedicatedWorker();
    const errors: Error[] = [];

    const db = getFirestore('/worker.js', 'post-handshake', {
      onError: (error) => errors.push(error),
    });

    // Deliver the first inbound message to complete the handshake.
    shared.handles[0]!.emitMessage({
      t: 'clock',
      state: { mode: 'real', anchorWallMs: 0, anchorVirtualMs: 0 },
    } as OutboundMessage);

    shared.handles[0]!.emitError('runtime worker fault');

    expect(dedicated).toHaveLength(0);
    expect(shared.handles[0]!.closedCount()).toBe(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('Pyric SharedWorker error: runtime worker fault');

    db.port.close();
    expect(shared.handles[0]!.closedCount()).toBe(1);
  });

  it('prevents a late pre-handshake error event after close() from spawning a fallback worker', () => {
    const shared = installFakeSharedWorker({ omitRemoveEventListener: true });
    const dedicated = installFakeDedicatedWorker();
    const errors: Error[] = [];
    let fallbackCalled = 0;

    const db = getFirestore('/worker.js', 'closed-before-handshake', {
      onError: (error) => errors.push(error),
      fallbackPort: () => {
        fallbackCalled += 1;
        return { onmessage: null, postMessage() {}, start() {}, close() {} };
      },
    });

    db.port.close();
    db.port.close();
    expect(shared.handles[0]!.closedCount()).toBe(1);

    shared.handles[0]!.emitError('late error after close');
    expect(dedicated).toHaveLength(0);
    expect(fallbackCalled).toBe(0);
    expect(errors).toHaveLength(0);
  });

  it('does not silently fall back when explicit transport "shared" or "dedicated" throws SecurityError', () => {
    const sharedErr = new DOMException('SharedWorker forbidden', 'SecurityError');
    const dedicatedErr = new DOMException('Worker forbidden', 'SecurityError');
    let dedicatedConstructed = 0;
    let fallbackCalled = 0;

    globalScope.SharedWorker = class BlockedSharedWorker {
      constructor() {
        throw sharedErr;
      }
    };
    globalScope.Worker = class CountingDedicatedWorker {
      constructor() {
        dedicatedConstructed += 1;
        throw dedicatedErr;
      }
    };

    const fallbackPort = (): ClientPort => {
      fallbackCalled += 1;
      return { onmessage: null, postMessage() {}, start() {}, close() {} };
    };

    expect(() =>
      getFirestore('/worker.js', 'explicit-shared', {
        transport: 'shared',
        fallbackPort,
      }),
    ).toThrow('SharedWorker forbidden');
    expect(dedicatedConstructed).toBe(0);
    expect(fallbackCalled).toBe(0);

    expect(() =>
      getFirestore('/worker.js', 'explicit-dedicated', {
        transport: 'dedicated',
        fallbackPort,
      }),
    ).toThrow('Worker forbidden');
    expect(dedicatedConstructed).toBe(1);
    expect(fallbackCalled).toBe(0);
  });

  it('forwards optional ClientPort properties through the auto-fallback proxy', () => {
    const byteRoute = {
      baseUrl: 'http://byte-route.local',
      sessionToken: async () => 'tok-1',
    };
    const rawPort: ClientPort = {
      onmessage: null,
      postMessage() {},
      start() {},
      close() {},
      byteRoute,
    };
    globalScope.SharedWorker = class ByteRouteSharedWorker {
      port = rawPort;
      addEventListener() {}
      removeEventListener() {}
    };
    installFakeDedicatedWorker();

    const db = getFirestore('/worker.js', 'byte-route-proxy');
    expect(db.port).not.toBe(rawPort);
    expect(db.port.byteRoute).toBe(byteRoute);
    expect(db.port.observeConnection).toBeUndefined();
    expect(db.port.byteRouteSettled).toBeUndefined();

    const restoreAuth: NonNullable<ClientPort['restoreAuth']> = async () => {};
    db.port.restoreAuth = restoreAuth;
    expect(rawPort.restoreAuth).toBe(restoreAuth);
    expect(db.port.restoreAuth).toBe(restoreAuth);

    db.port.close();
  });

  it('reuses the active auto-fallback proxy when SharedWorker returns the same port instance or an existing proxy, and releases on close', () => {
    const sharedPort: ClientPort = {
      onmessage: null,
      postMessage() {},
      start() {},
      close() {},
    };
    let returnedPort: ClientPort = sharedPort;
    globalScope.SharedWorker = class SamePortSharedWorker {
      port = returnedPort;
      addEventListener() {}
      removeEventListener() {}
    };
    installFakeDedicatedWorker();

    const first = getFirestore('/worker.js', 'same-port-a');
    const second = getFirestore('/worker.js', 'same-port-b');
    expect(second.port).toBe(first.port);

    returnedPort = first.port;
    const nested = getFirestore('/worker.js', 'nested-proxy');
    expect(nested.port).toBe(first.port);

    first.port.close();
    returnedPort = sharedPort;
    const reopened = getFirestore('/worker.js', 'reopened-port');
    expect(reopened.port).not.toBe(first.port);
    reopened.port.close();
  });
});

describe('attachWorkerHost dual-scope detection and lifecycle', () => {
  it('detects shared scopes (including minimal bundle-realm stubs) vs dedicated scopes', () => {
    const sharedScope: SharedWorkerGlobalScopeLike = {
      onconnect: null,
      close() {},
    };
    const minimalRealmStub = {
      close() {},
    } as unknown as SharedWorkerGlobalScopeLike;
    const dedicatedScope: DedicatedWorkerGlobalScopeLike = {
      onmessage: null,
      postMessage() {},
      close() {},
    };

    expect(isDedicatedWorkerScope(sharedScope)).toBe(false);
    expect(isDedicatedWorkerScope(minimalRealmStub)).toBe(false);
    expect(isDedicatedWorkerScope(dedicatedScope)).toBe(true);
  });

  it('answers getRuntimeEpoch before getCtx resolves, refuses invalid frames, cleans up on close, and retires dedicated scopes', async () => {
    delete globalScope.SharedWorker;
    let releaseCtx: ((ctx: HostCtx) => void) | undefined;
    const deferredCtx = new Promise<HostCtx>((resolve) => {
      releaseCtx = resolve;
    });
    let resolvedCtx: HostCtx | null = null;
    let attachedPortClose: (() => void) | undefined;

    const handles = installFakeDedicatedWorker((handle) => {
      const attached = attachWorkerHost({
        scope: handle.scope,
        getCtx: () => deferredCtx,
        currentCtx: () => resolvedCtx,
        workerEpoch: 'abc12345',
      });
      expect(attached.mode).toBe('dedicated');
      attachedPortClose = () => attached.port?.close?.();
    });

    const db = getFirestore('/worker.js', 'epoch-before-ctx');
    await expect(getWorkerVersion(db)).resolves.toBe('abc12345');

    // Invalid frames are refused directly by the dedicated scope binding.
    const invalidReplies: OutboundMessage[] = [];
    const originalPost = handles[0]!.scope.postMessage;
    handles[0]!.scope.postMessage = (msg) => {
      if (msg.t === 'res' && msg.id === 'bad-frame') invalidReplies.push(msg);
      originalPost(msg);
    };
    handles[0]!.scope.onmessage?.({
      data: { t: 'op', id: 'bad-frame', method: 42 },
    } as unknown as MessageEvent<InboundMessage>);
    expect(invalidReplies).toHaveLength(1);
    expect(invalidReplies[0]).toMatchObject({
      t: 'res',
      id: 'bad-frame',
      ok: false,
      error: { code: 'invalid-argument' },
    });

    // Resolve context and verify retirement closes the dedicated scope.
    const ctx = createHostContext('dedicated-retire');
    activeSandboxes.push(ctx.sandbox);
    resolvedCtx = ctx;
    releaseCtx?.(ctx);

    await retireWorkerRuntime(db, '0123456789abcdef');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(handles[0]!.scopeClosed()).toBe(true);

    // Port close callback delegates to scope.close().
    attachedPortClose?.();
    expect(handles[0]!.scopeClosed()).toBe(true);
    db.port.close();
  });

  it('cleans up host subscriptions when a dedicated scope fires close', async () => {
    const ctx = createHostContext('dedicated-close-event');
    activeSandboxes.push(ctx.sandbox);
    const closeListeners: Array<() => void> = [];
    const scope: DedicatedWorkerGlobalScopeLike = {
      onmessage: null,
      postMessage() {},
      close() {},
      addEventListener(type, listener) {
        if (type === 'close') closeListeners.push(listener);
      },
    };

    const attached = attachWorkerHost({
      scope,
      getCtx: async () => ctx,
      currentCtx: () => ctx,
    });
    expect(attached.mode).toBe('dedicated');
    expect(attached.port).not.toBeNull();

    let stopped = 0;
    ctx.subs.set(attached.port!, new Map([['sub-1', () => { stopped += 1; }]]));

    for (const listener of closeListeners) listener();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(stopped).toBe(1);
    expect(ctx.subs.has(attached.port!)).toBe(false);
    expect(attached.portLifecycle.isPortClosed(attached.port!)).toBe(true);
  });

  it('boots the bundled entry.ts in a DedicatedWorkerGlobalScope without onconnect', async () => {
    const dir = makeTempDir();
    const { outFile } = await bundleWorker({ outDir: dir, noCache: true, minify: false });
    const src = readFileSync(outFile, 'utf8');
    const replies: OutboundMessage[] = [];
    let closed = false;
    const workerSelf: DedicatedWorkerGlobalScopeLike = {
      onmessage: null,
      postMessage(message) {
        replies.push(message);
      },
      close() {
        closed = true;
      },
    };
    const fetchStub = async () => ({ ok: false, status: 404, json: async () => ({}) });
    const evaluate = new Function(
      'self', 'indexedDB', 'fetch',
      'process', 'global', 'Buffer', 'window', 'module', 'exports', 'require', 'define', 'EventSource',
      src,
    );
    evaluate(
      workerSelf, globalThis.indexedDB, fetchStub,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    );

    expect('onconnect' in workerSelf).toBe(false);
    expect(typeof workerSelf.onmessage).toBe('function');

    workerSelf.onmessage?.({
      data: { t: 'op', id: 'dedicated-epoch', method: 'getRuntimeEpoch' },
    } as MessageEvent<InboundMessage>);

    const epochReply = replies.find((m) => m.t === 'res' && m.id === 'dedicated-epoch');
    expect(epochReply).toBeDefined();
    expect(epochReply?.t === 'res' && epochReply.ok).toBe(true);

    workerSelf.onmessage?.({
      data: { t: 'op', id: 'dedicated-write', method: 'setDoc', path: 'items/dedicated-bundle', data: { ok: true } },
    } as MessageEvent<InboundMessage>);
    const deadline = Date.now() + 5_000;
    while (!replies.some((m) => m.t === 'res' && m.id === 'dedicated-write')) {
      if (Date.now() > deadline) throw new Error('timed out waiting for dedicated bundle write');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const writeReply = replies.find((m) => m.t === 'res' && m.id === 'dedicated-write');
    expect(writeReply).toMatchObject({ t: 'res', id: 'dedicated-write', ok: true });
    expect(closed).toBe(false);
  }, 30_000);
});
