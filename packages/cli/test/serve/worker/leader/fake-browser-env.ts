/**
 * Deterministic in-memory `BroadcastChannel`, Web Locks, page-lifecycle, and
 * persistence-backend fakes for main-thread leader host unit tests.
 */
import type { PersistenceBackend } from 'pyric/sandbox';
import type {
  BroadcastChannelLike,
  BroadcastMessageEventLike,
  LockManagerLike,
  LockRequestOptionsLike,
  PageLifecycleLike,
  PageTransitionEventLike,
} from '../../../../src/serve/worker/leader/protocol.js';

export interface FakeChannelHandle extends BroadcastChannelLike {
  /** Stop sending and receiving on this endpoint without invoking `close()`. */
  isolate(): void;
  /** Resume sending and receiving after `isolate()`. */
  reconnect(): void;
  readonly isClosed: boolean;
}

export interface FakeBroadcastBus {
  open(name: string): FakeChannelHandle;
  /** Deliver a synthetic frame to every active, non-isolated subscriber on `name`. */
  inject(name: string, message: unknown): void;
  /** Filter or inspect outgoing frames; return `false` to drop delivery. */
  setFilter(filter: ((name: string, message: unknown, sender: FakeChannelHandle) => boolean) | null): void;
}

export function createFakeBroadcastBus(): FakeBroadcastBus {
  const topics = new Map<string, Set<{
    handle: FakeChannelHandle;
    deliver: (message: unknown) => void;
    isActive: () => boolean;
  }>>();
  let filter: ((name: string, message: unknown, sender: FakeChannelHandle) => boolean) | null = null;

  const getTopic = (name: string) => {
    let set = topics.get(name);
    if (set === undefined) {
      set = new Set();
      topics.set(name, set);
    }
    return set;
  };

  return {
    open(name: string): FakeChannelHandle {
      const listeners = new Set<(event: BroadcastMessageEventLike) => void>();
      let closed = false;
      let isolated = false;
      const topic = getTopic(name);

      const handle: FakeChannelHandle = {
        get isClosed() {
          return closed;
        },
        isolate() {
          isolated = true;
        },
        reconnect() {
          isolated = false;
        },
        postMessage(message: unknown): void {
          if (closed) {
            throw new DOMException('Channel is closed.', 'InvalidStateError');
          }
          if (isolated) return;
          const snapshot = structuredClone(message);
          if (filter !== null && !filter(name, snapshot, handle)) return;
          for (const member of [...topic]) {
            if (member.handle === handle || !member.isActive()) continue;
            const copy = structuredClone(snapshot);
            queueMicrotask(() => {
              if (member.isActive()) member.deliver(copy);
            });
          }
        },
        addEventListener(type, listener): void {
          if (type === 'message') listeners.add(listener);
        },
        removeEventListener(type, listener): void {
          if (type === 'message') listeners.delete(listener);
        },
        close(): void {
          if (closed) return;
          closed = true;
          listeners.clear();
          topic.delete(member);
        },
      };

      const member = {
        handle,
        isActive: () => !closed && !isolated,
        deliver(message: unknown): void {
          for (const listener of [...listeners]) {
            listener({ data: message });
          }
        },
      };
      topic.add(member);
      return handle;
    },
    inject(name: string, message: unknown): void {
      const topic = topics.get(name);
      if (topic === undefined) return;
      for (const member of [...topic]) {
        if (!member.isActive()) continue;
        const copy = structuredClone(message);
        queueMicrotask(() => {
          if (member.isActive()) member.deliver(copy);
        });
      }
    },
    setFilter(next): void {
      filter = next;
    },
  };
}

interface QueuedLockRequest {
  readonly grant: () => void;
  readonly cancel: () => void;
}

interface LockSlot {
  holderToken: symbol | null;
  readonly queue: QueuedLockRequest[];
}

export interface FakeLockManager extends LockManagerLike {
  /** Simulate an unloaded browsing context releasing its held exclusive lock immediately. */
  forceRelease(name: string): void;
  waiterCount(name: string): number;
}

function makeAbortError(): Error {
  const err = new Error('The lock request was aborted.');
  err.name = 'AbortError';
  return err;
}

export function createFakeLockManager(): FakeLockManager {
  const slots = new Map<string, LockSlot>();

  const getSlot = (name: string): LockSlot => {
    let slot = slots.get(name);
    if (slot === undefined) {
      slot = { holderToken: null, queue: [] };
      slots.set(name, slot);
    }
    return slot;
  };

  const pump = (name: string): void => {
    const slot = getSlot(name);
    if (slot.holderToken !== null) return;
    const next = slot.queue.shift();
    if (next === undefined) return;
    next.grant();
  };

  return {
    request<T>(
      name: string,
      options: LockRequestOptionsLike,
      callback: (lock: unknown) => Promise<T> | T,
    ): Promise<T> {
      const signal = options.signal;
      if (signal?.aborted) {
        return Promise.reject(makeAbortError());
      }
      const slot = getSlot(name);
      return new Promise<T>((resolve, reject) => {
        let granted = false;
        const onAbort = (): void => {
          if (granted) return;
          const idx = slot.queue.indexOf(entry);
          if (idx !== -1) slot.queue.splice(idx, 1);
          reject(makeAbortError());
        };
        const entry: QueuedLockRequest = {
          grant(): void {
            granted = true;
            signal?.removeEventListener('abort', onAbort);
            const token = Symbol(name);
            slot.holderToken = token;
            const release = (): void => {
              if (slot.holderToken !== token) return;
              slot.holderToken = null;
              queueMicrotask(() => pump(name));
            };
            queueMicrotask(() => {
              let result: Promise<T>;
              try {
                result = Promise.resolve(callback({ name, mode: options.mode ?? 'exclusive' }));
              } catch (error) {
                result = Promise.reject(error);
              }
              result.then(
                (value) => {
                  release();
                  resolve(value);
                },
                (error: unknown) => {
                  release();
                  reject(error);
                },
              );
            });
          },
          cancel: onAbort,
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        slot.queue.push(entry);
        pump(name);
      });
    },
    forceRelease(name: string): void {
      const slot = slots.get(name);
      if (slot === undefined || slot.holderToken === null) return;
      slot.holderToken = null;
      queueMicrotask(() => pump(name));
    },
    waiterCount(name: string): number {
      return slots.get(name)?.queue.length ?? 0;
    },
  };
}

export interface FakePageLifecycle extends PageLifecycleLike {
  dispatch(type: 'pagehide' | 'pageshow', persisted: boolean): void;
}

export function createFakePageLifecycle(): FakePageLifecycle {
  const listeners: Record<'pagehide' | 'pageshow', Set<(event: PageTransitionEventLike) => void>> = {
    pagehide: new Set(),
    pageshow: new Set(),
  };
  return {
    addEventListener(type, listener): void {
      listeners[type].add(listener);
    },
    removeEventListener(type, listener): void {
      listeners[type].delete(listener);
    },
    dispatch(type, persisted): void {
      for (const listener of [...listeners[type]]) {
        listener({ persisted });
      }
    },
  };
}

export interface WriteGate {
  readonly entered: Promise<void>;
  release(): void;
}

export interface ControllableBackend {
  readonly backend: PersistenceBackend;
  failNextWrite(error: Error): void;
  /** Pause writes matching `predicate` until `release()` is called. */
  gateWrites(predicate?: (key: string) => boolean): WriteGate;
  /** Permanently reject all subsequent writes (simulates a dead peer). */
  cutOff(): void;
  writeCount(): number;
}

export function createControllableBackend(inner: PersistenceBackend): ControllableBackend {
  let nextError: Error | null = null;
  let dead = false;
  let writes = 0;
  let activeGate: {
    predicate: (key: string) => boolean;
    wait: Promise<void>;
    markEntered: () => void;
  } | null = null;

  const beforeWrite = async (key: string): Promise<void> => {
    if (dead) {
      throw new Error('Simulated dead peer backend.');
    }
    if (nextError !== null) {
      const err = nextError;
      nextError = null;
      throw err;
    }
    const gate = activeGate;
    if (gate !== null && gate.predicate(key)) {
      gate.markEntered();
      await gate.wait;
      if (dead) {
        throw new Error('Simulated dead peer backend.');
      }
    }
    writes += 1;
  };

  const backend: PersistenceBackend = {
    retryFailedFlush: inner.retryFailedFlush,
    getRecord(key, recordId) {
      return inner.getRecord(key, recordId);
    },
    listRecords(key) {
      return inner.listRecords(key);
    },
    async putRecords(key, records) {
      await beforeWrite(key);
      await inner.putRecords(key, records);
    },
    async deleteRecords(key, recordIds) {
      await beforeWrite(key);
      await inner.deleteRecords(key, recordIds);
    },
    async clear(key) {
      await beforeWrite(key);
      await inner.clear(key);
    },
  };

  if (inner.applyChanges !== undefined) {
    const apply = inner.applyChanges.bind(inner);
    backend.applyChanges = async (key, changed, removed, serializedChanged) => {
      await beforeWrite(key);
      await apply(key, changed, removed, serializedChanged);
    };
  }

  return {
    backend,
    failNextWrite(error: Error): void {
      nextError = error;
    },
    gateWrites(predicate = () => true): WriteGate {
      let resolveEntered!: () => void;
      let resolveWait!: () => void;
      const entered = new Promise<void>((resolve) => {
        resolveEntered = resolve;
      });
      const wait = new Promise<void>((resolve) => {
        resolveWait = resolve;
      });
      const gate = { predicate, wait, markEntered: resolveEntered };
      activeGate = gate;
      return {
        entered,
        release(): void {
          if (activeGate === gate) activeGate = null;
          resolveWait();
        },
      };
    },
    cutOff(): void {
      dead = true;
    },
    writeCount(): number {
      return writes;
    },
  };
}

export async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for: ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}
