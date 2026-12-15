/**
 * Lazy in-page backend readiness wrappers for served Firestore, Storage, and
 * Database entries (`!useWorker`). Preserves the "first write raced ruleset"
 * invariant without pulling top-level await into Service Worker module graphs
 * (#1070).
 */
import type { DocumentData, DocumentReference, PartialWithFieldValue, SetOptions, UpdateData, WithFieldValue, WriteBatch } from 'pyric/firestore';
import type { FullMetadata, SettableMetadata, StorageObserver, StorageReference, TaskEvent, UploadTask, UploadTaskSnapshot } from 'pyric/storage';
import type { DatabaseReference, OnDisconnect, ThenableReference } from 'pyric/database';
import { startInPageRuntime } from './in-page-runtime.js';
import { pageBackendReady, startPageBackend } from './page-backend-wait.js';
import { useWorker } from './worker-runtime.js';

/**
 * Resolves once any pending in-page backend initialization settles; `null`
 * on worker/hosted/ServiceWorker paths or once the backend has already loaded.
 * Starts the in-page runtime if no page script published it yet.
 */
export function inPageBackendReady(): Promise<void> | null {
  if (useWorker) return null;
  if (globalThis.__PYRIC_PAGE_BACKEND_LOADED__ === true) return null;
  if (globalThis.__PYRIC_PAGE_BACKEND__ === undefined) {
    startPageBackend(startInPageRuntime());
  }
  return pageBackendReady();
}

/** Wrap an async in-page operation so it runs only after project rules and seed state load. */
export function afterInPageBackend<Args extends unknown[], Result>(
  call: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  return (...args) => {
    const ready = inPageBackendReady();
    if (ready === null) return call(...args);
    return ready.then(() => call(...args));
  };
}

/** Wrap an in-page listener so it attaches only after project rules and seed state load. */
export function subscribeAfterInPageBackend<Args extends unknown[]>(
  subscribe: (...args: Args) => () => void,
): (...args: Args) => () => void {
  return (...args) => {
    const ready = inPageBackendReady();
    if (ready === null) return subscribe(...args);
    let unsubscribe: (() => void) | null = null;
    let stopped = false;
    void ready.then(() => {
      if (!stopped) unsubscribe = subscribe(...args);
    });
    return () => {
      stopped = true;
      unsubscribe?.();
    };
  };
}

type BatchMutation =
  | { kind: 'set'; ref: DocumentReference<unknown>; data: unknown; options?: SetOptions }
  | { kind: 'update'; ref: DocumentReference<unknown>; args: unknown[] }
  | { kind: 'delete'; ref: DocumentReference<unknown> };

/** Defer `WriteBatch.commit()` until the in-page backend finishes deploying rules and databases. */
export function inPageWriteBatch(createBatch: () => WriteBatch): WriteBatch {
  const ready = inPageBackendReady();
  if (ready === null) return createBatch();
  const mutations: BatchMutation[] = [];
  let committed = false;
  const assertNotCommitted = (): void => {
    if (committed) {
      throw new Error('A write batch can no longer be used after commit() has been called.');
    }
  };
  const batch: WriteBatch = {
    set<T = DocumentData>(
      ref: DocumentReference<T>,
      data: PartialWithFieldValue<T> | WithFieldValue<T>,
      options?: SetOptions,
    ) {
      assertNotCommitted();
      mutations.push({
        kind: 'set',
        ref: ref as DocumentReference<unknown>,
        data,
        ...(options !== undefined ? { options } : {}),
      });
      return batch;
    },
    update(ref: DocumentReference<unknown>, ...args: unknown[]) {
      assertNotCommitted();
      mutations.push({ kind: 'update', ref, args });
      return batch;
    },
    delete(ref: DocumentReference<unknown>) {
      assertNotCommitted();
      mutations.push({ kind: 'delete', ref });
      return batch;
    },
    async commit() {
      assertNotCommitted();
      committed = true;
      await (inPageBackendReady() ?? ready);
      const inner = createBatch();
      for (const mutation of mutations) {
        if (mutation.kind === 'set') {
          inner.set(mutation.ref, mutation.data as PartialWithFieldValue<unknown>, mutation.options);
        } else if (mutation.kind === 'update') {
          (inner.update as (r: DocumentReference<unknown>, ...rest: unknown[]) => WriteBatch)(mutation.ref, ...mutation.args);
        } else {
          inner.delete(mutation.ref);
        }
      }
      return inner.commit();
    },
  };
  return batch;
}

/** Defer starting a resumable upload until the in-page backend finishes deploying Storage rules. */
export function inPageUploadBytesResumable(
  startUpload: () => UploadTask,
  storageRef: StorageReference,
  data: Blob | Uint8Array | ArrayBuffer,
  metadata?: SettableMetadata,
): UploadTask {
  const ready = inPageBackendReady();
  if (ready === null) return startUpload();
  const totalBytes = data instanceof Blob ? data.size : data.byteLength;
  let inner: UploadTask | null = null;
  let paused = false;
  let canceled = false;
  let resolveDone!: (snap: UploadTaskSnapshot) => void;
  let rejectDone!: (err: unknown) => void;
  const promise = new Promise<UploadTaskSnapshot>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  promise.catch(() => {});
  const queuedObservers: Array<{
    args: unknown[];
    unsub?: () => void;
    removed: boolean;
  }> = [];
  const placeholderMetadata = {
    bucket: storageRef.bucket,
    fullPath: storageRef.fullPath,
    name: storageRef.name,
    size: totalBytes,
    generation: '1',
    metageneration: '1',
    timeCreated: new Date().toISOString(),
    updated: new Date().toISOString(),
    md5Hash: '',
    contentType: metadata?.contentType ?? 'application/octet-stream',
    ref: storageRef,
  } as unknown as FullMetadata;
  const task: UploadTask = {
    [Symbol.toStringTag]: 'UploadTask',
    get snapshot(): UploadTaskSnapshot {
      if (inner !== null) return inner.snapshot;
      return {
        bytesTransferred: 0,
        totalBytes,
        state: canceled ? 'canceled' : paused ? 'paused' : 'running',
        metadata: placeholderMetadata,
        ref: storageRef,
        task,
      };
    },
    then: promise.then.bind(promise),
    catch: promise.catch.bind(promise),
    finally: promise.finally.bind(promise),
    pause() {
      if (inner !== null) return inner.pause();
      if (canceled || paused) return false;
      paused = true;
      return true;
    },
    resume() {
      if (inner !== null) return inner.resume();
      if (canceled || !paused) return false;
      paused = false;
      return true;
    },
    cancel() {
      if (inner !== null) return inner.cancel();
      if (canceled) return false;
      canceled = true;
      const err = Object.assign(new Error('Firebase Storage: User canceled the upload/download.'), {
        code: 'storage/canceled',
      });
      for (const entry of queuedObservers) {
        if (entry.removed) continue;
        const first = entry.args[0];
        const third = entry.args[1];
        if (typeof first === 'object' && first !== null && 'error' in first && typeof (first as { error?: unknown }).error === 'function') {
          (first as { error: (e: unknown) => void }).error(err);
        } else if (typeof third === 'function') {
          (third as (e: unknown) => void)(err);
        }
      }
      rejectDone(err);
      return true;
    },
    on(
      event: TaskEvent | string,
      nextOrObserver?:
        | null
        | ((snapshot: UploadTaskSnapshot) => unknown)
        | StorageObserver<UploadTaskSnapshot>,
      error?: null | ((error: Error) => unknown),
      complete?: null | (() => unknown),
    ) {
      if (inner !== null) {
        return inner.on(event as TaskEvent, nextOrObserver as never, error as never, complete as never);
      }
      const entry: { args: unknown[]; unsub?: () => void; removed: boolean } = {
        args: [nextOrObserver, error, complete],
        removed: false,
      };
      queuedObservers.push(entry);
      return () => {
        entry.removed = true;
        entry.unsub?.();
      };
    },
  } as UploadTask;

  void ready.then(() => {
    if (canceled) return;
    inner = startUpload();
    if (paused) inner.pause();
    for (const entry of queuedObservers) {
      if (entry.removed) continue;
      entry.unsub = (inner.on as (ev: string, ...rest: unknown[]) => () => void)(
        'state_changed',
        ...entry.args,
      );
    }
    inner.then(resolveDone, rejectDone);
  }, rejectDone);

  return task;
}

/** Wrap an `OnDisconnect` instance so queued disconnect registrations wait for in-page rules. */
export function inPageOnDisconnect(create: () => OnDisconnect): OnDisconnect {
  const ready = inPageBackendReady();
  const inner = create();
  if (ready === null) return inner;
  return {
    cancel: afterInPageBackend(() => inner.cancel()),
    remove: afterInPageBackend(() => inner.remove()),
    set: afterInPageBackend((value: unknown) => inner.set(value)),
    setWithPriority: afterInPageBackend((value: unknown, priority: string | number | null) =>
      inner.setWithPriority(value, priority)),
    update: afterInPageBackend((values: Record<string, unknown>) => inner.update(values)),
  } as OnDisconnect;
}

/** Defer `push(ref, value)`'s write until in-page rules deploy while keeping synchronous `.key`. */
export function inPagePush(
  pushRefOnly: (r: DatabaseReference) => ThenableReference,
  setValue: (r: DatabaseReference, value: unknown) => Promise<void>,
  r: DatabaseReference,
  value?: unknown,
  validateValue?: (r: DatabaseReference, value: unknown) => void,
): ThenableReference {
  const ready = inPageBackendReady();
  if (ready === null || value === undefined) {
    return pushRefOnly(r);
  }
  validateValue?.(r, value);
  const pushed = pushRefOnly(r);
  const promise = ready.then(() => setValue(pushed, value).then(() => pushed));
  pushed.then = promise.then.bind(promise) as ThenableReference['then'];
  pushed.catch = promise.catch.bind(promise) as ThenableReference['catch'];
  return pushed;
}
