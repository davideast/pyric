/**
 * Browser-side entrypoint bundled with `bun build --target=browser --format=iife`
 * by `storage-browser-session.ts` and executed inside headless Chromium.
 *
 * Uses only standard Web APIs and the upstream `firebase/*` browser bundles so
 * `getBlob` and `getBytes` run over Chromium's real `XMLHttpRequest` and `Blob`.
 * Node callers should import only types from this module so inert previews do
 * not load `firebase/*`.
 */
import {
  FirebaseError,
  deleteApp,
  initializeApp,
  type FirebaseApp,
  type FirebaseOptions,
} from 'firebase/app';
import {
  inMemoryPersistence,
  initializeAuth,
  signInWithCustomToken,
  signOut,
  type Auth,
} from 'firebase/auth';
import {
  getBlob,
  getBytes,
  getStorage,
  ref,
  type FirebaseStorage,
} from 'firebase/storage';

export interface GetBlobCallOutcome {
  threw: boolean;
  threwSynchronously: boolean;
  code: string | null;
  errorName: string | null;
  isFirebaseError: boolean;
  message: string | null;
  isBlob: boolean;
  size: number | null;
  type: string | null;
  bytes: number[] | null;
}

export interface GetBytesCallOutcome {
  threw: boolean;
  threwSynchronously: boolean;
  code: string | null;
  errorName: string | null;
  isFirebaseError: boolean;
  message: string | null;
  isArrayBuffer: boolean;
  byteLength: number | null;
  bytes: number[] | null;
}

export interface StorageBrowserOpenInput {
  appOptions: FirebaseOptions;
  customToken: string;
  maxOperationRetryTimeMs: number;
}

export type StorageBrowserOpenResult =
  | { ok: true }
  | { ok: false; code: string | null; name: string | null; message: string };

export interface StorageBrowserBridge {
  open(input: StorageBrowserOpenInput): Promise<StorageBrowserOpenResult>;
  readBlob(fullPath: string, maxDownloadSizeBytes: number | null): Promise<GetBlobCallOutcome>;
  readBytes(fullPath: string, maxDownloadSizeBytes: number | null): Promise<GetBytesCallOutcome>;
  close(): Promise<void>;
}

interface ExtractedError {
  code: string | null;
  errorName: string | null;
  isFirebaseError: boolean;
  message: string | null;
}

interface ActiveBrowserHandle {
  app: FirebaseApp;
  auth: Auth;
  storage: FirebaseStorage;
}

interface StorageBrowserGlobal {
  __pyricStorageBrowserProbe?: StorageBrowserBridge;
}

function extractError(
  err: unknown,
  firebaseErrorCtor: abstract new (...args: never[]) => Error,
): ExtractedError {
  let code: string | null = null;
  let errorName: string | null = null;
  let message: string | null = null;
  if (err !== null && typeof err === 'object') {
    const candidate = err as { code?: unknown; name?: unknown; message?: unknown };
    if (typeof candidate.code === 'string') {
      code = candidate.code;
    }
    if (typeof candidate.name === 'string') {
      errorName = candidate.name;
    }
    if (typeof candidate.message === 'string') {
      message = candidate.message;
    }
  } else if (err !== null && err !== undefined) {
    message = String(err);
  }
  return {
    code,
    errorName,
    isFirebaseError: err instanceof firebaseErrorCtor,
    message,
  };
}

export async function captureGetBlobOutcome(
  invoke: () => Promise<Blob>,
  firebaseErrorCtor: abstract new (...args: never[]) => Error = FirebaseError,
): Promise<GetBlobCallOutcome> {
  let pending: Promise<Blob>;
  try {
    pending = invoke();
  } catch (syncErr) {
    const details = extractError(syncErr, firebaseErrorCtor);
    return {
      threw: true,
      threwSynchronously: true,
      code: details.code,
      errorName: details.errorName,
      isFirebaseError: details.isFirebaseError,
      message: details.message,
      isBlob: false,
      size: null,
      type: null,
      bytes: null,
    };
  }

  let result: Blob;
  try {
    result = await pending;
  } catch (asyncErr) {
    const details = extractError(asyncErr, firebaseErrorCtor);
    return {
      threw: true,
      threwSynchronously: false,
      code: details.code,
      errorName: details.errorName,
      isFirebaseError: details.isFirebaseError,
      message: details.message,
      isBlob: false,
      size: null,
      type: null,
      bytes: null,
    };
  }

  const isBlob = result instanceof Blob;
  const buffer = await result.arrayBuffer();
  return {
    threw: false,
    threwSynchronously: false,
    code: null,
    errorName: null,
    isFirebaseError: false,
    message: null,
    isBlob,
    size: result.size,
    type: result.type,
    bytes: Array.from(new Uint8Array(buffer)),
  };
}

export async function captureGetBytesOutcome(
  invoke: () => Promise<ArrayBuffer>,
  firebaseErrorCtor: abstract new (...args: never[]) => Error = FirebaseError,
): Promise<GetBytesCallOutcome> {
  let pending: Promise<ArrayBuffer>;
  try {
    pending = invoke();
  } catch (syncErr) {
    const details = extractError(syncErr, firebaseErrorCtor);
    return {
      threw: true,
      threwSynchronously: true,
      code: details.code,
      errorName: details.errorName,
      isFirebaseError: details.isFirebaseError,
      message: details.message,
      isArrayBuffer: false,
      byteLength: null,
      bytes: null,
    };
  }

  let result: ArrayBuffer;
  try {
    result = await pending;
  } catch (asyncErr) {
    const details = extractError(asyncErr, firebaseErrorCtor);
    return {
      threw: true,
      threwSynchronously: false,
      code: details.code,
      errorName: details.errorName,
      isFirebaseError: details.isFirebaseError,
      message: details.message,
      isArrayBuffer: false,
      byteLength: null,
      bytes: null,
    };
  }

  const isArrayBuffer = result instanceof ArrayBuffer;
  return {
    threw: false,
    threwSynchronously: false,
    code: null,
    errorName: null,
    isFirebaseError: false,
    message: null,
    isArrayBuffer,
    byteLength: result.byteLength,
    bytes: Array.from(new Uint8Array(result)),
  };
}

function createStorageBrowserBridge(): StorageBrowserBridge {
  let active: ActiveBrowserHandle | null = null;
  let seq = 0;

  async function closeActive(): Promise<void> {
    const current = active;
    active = null;
    if (!current) {
      return;
    }
    // Sign out only; the Node session deletes tracked objects and the shared
    // run-scoped Auth user after the browser closes.
    await signOut(current.auth).catch(() => undefined);
    await deleteApp(current.app).catch(() => undefined);
  }

  function requireStorage(): FirebaseStorage {
    if (!active) {
      throw new Error('Storage browser probe bridge is not open');
    }
    return active.storage;
  }

  return {
    async open(input: StorageBrowserOpenInput): Promise<StorageBrowserOpenResult> {
      await closeActive();
      seq += 1;
      const app = initializeApp(input.appOptions, `storage-browser-probe-${seq}`);
      try {
        const auth = initializeAuth(app, { persistence: inMemoryPersistence });
        await signInWithCustomToken(auth, input.customToken);
        const storage = getStorage(app);
        storage.maxOperationRetryTime = input.maxOperationRetryTimeMs;
        active = { app, auth, storage };
        return { ok: true };
      } catch (err) {
        await deleteApp(app).catch(() => undefined);
        const details = extractError(err, FirebaseError);
        const message = details.message ?? 'Unknown browser sign-in failure';
        return {
          ok: false,
          code: details.code,
          name: details.errorName,
          message,
        };
      }
    },

    async readBlob(
      fullPath: string,
      maxDownloadSizeBytes: number | null,
    ): Promise<GetBlobCallOutcome> {
      const storage = requireStorage();
      const targetRef = ref(storage, fullPath);
      return captureGetBlobOutcome(() => {
        if (maxDownloadSizeBytes === null) {
          return getBlob(targetRef);
        }
        return getBlob(targetRef, maxDownloadSizeBytes);
      });
    },

    async readBytes(
      fullPath: string,
      maxDownloadSizeBytes: number | null,
    ): Promise<GetBytesCallOutcome> {
      const storage = requireStorage();
      const targetRef = ref(storage, fullPath);
      return captureGetBytesOutcome(() => {
        if (maxDownloadSizeBytes === null) {
          return getBytes(targetRef);
        }
        return getBytes(targetRef, maxDownloadSizeBytes);
      });
    },

    close: closeActive,
  };
}

if (typeof window !== 'undefined') {
  (globalThis as StorageBrowserGlobal).__pyricStorageBrowserProbe = createStorageBrowserBridge();
}
