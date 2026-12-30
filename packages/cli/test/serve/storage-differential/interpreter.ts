/**
 * Executes a Storage `Sequence` against a single plane (`sandbox` or `hosted`)
 * and captures every per-step result or error code, end-to-end `getDownloadURL`
 * byte fetches, quiescent client tree snapshot, admin cross-read snapshot,
 * and bundle round-trip snapshot.
 */

import { mintCustomToken } from 'pyric/sandbox/internal';
import type { StepOutcome, StoredObjectSnapshot, Trace } from './compare.js';
import {
  STORAGE_RULES_POOL,
  type MetadataPatchSpec,
  type Sequence,
  type StorageStep,
} from './sequence.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyFn = (...args: any[]) => any;

export interface StorageSurface {
  getStorage: AnyFn;
  ref: AnyFn;
  uploadBytes: AnyFn;
  uploadString: AnyFn;
  getMetadata: AnyFn;
  getBytes: AnyFn;
  getDownloadURL: AnyFn;
  list: AnyFn;
  listAll: AnyFn;
  deleteObject: AnyFn;
}

export interface AuthSurface {
  getAuth: AnyFn;
  signInWithCustomToken: AnyFn;
  signOut: AnyFn;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export interface PlaneSession {
  storage: StorageSurface;
  auth: AuthSurface;
  app: unknown;
  setRules(rulesSource: string): Promise<void>;
  updateMetadata(storageHandle: unknown, path: string, patch: MetadataPatchSpec): Promise<Record<string, unknown>>;
  readAdminObjects(): Promise<StoredObjectSnapshot[]>;
  verifyBundleRoundTrip(): Promise<StoredObjectSnapshot[]>;
  close(): Promise<void>;
}

export function formatErrorOutcome(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code.length > 0) {
    return `code=${code}`;
  }
  if (error instanceof TypeError) {
    return 'TypeError';
  }
  const name = (error as { name?: unknown } | null)?.name;
  if (typeof name === 'string' && name.length > 0) {
    return `name=${name}`;
  }
  return `error=${String(error).slice(0, 80)}`;
}

function normalizeCustomMetadata(raw: unknown): Record<string, string> | null {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const entries = Object.entries(raw as Record<string, unknown>)
    .map(([k, v]): [string, string] => [k, String(v)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) return null;
  return Object.fromEntries(entries);
}

/**
 * Normalize FullMetadata fields that must agree identically across planes.
 * Note: `metageneration` is checked separately for monotonic positive progression
 * because hosts with an HTTP byte route mint persistent `downloadTokens` on
 * first `getDownloadURL` (bumping metageneration), whereas in-process sandboxes
 * return `data:` URIs without bumping metageneration.
 */
export function normalizeMetadataView(raw: Record<string, unknown>): Record<string, unknown> {
  const metaGen = Number.parseInt(String(raw.metageneration ?? '0'), 10);
  return {
    fullPath: String(raw.fullPath ?? ''),
    name: String(raw.name ?? ''),
    size: typeof raw.size === 'number' ? raw.size : -1,
    contentType: typeof raw.contentType === 'string' ? raw.contentType : null,
    cacheControl: typeof raw.cacheControl === 'string' ? raw.cacheControl : null,
    contentDisposition: typeof raw.contentDisposition === 'string' ? raw.contentDisposition : null,
    contentEncoding: typeof raw.contentEncoding === 'string' ? raw.contentEncoding : null,
    contentLanguage: typeof raw.contentLanguage === 'string' ? raw.contentLanguage : null,
    customMetadata: normalizeCustomMetadata(raw.customMetadata),
    md5Hash: typeof raw.md5Hash === 'string' ? raw.md5Hash : null,
    hasValidMetageneration: Number.isInteger(metaGen) && metaGen >= 1,
  };
}

export function normalizeStoredObject(
  meta: Record<string, unknown>,
  bytes: Uint8Array,
): StoredObjectSnapshot {
  const view = normalizeMetadataView(meta);
  return {
    fullPath: view.fullPath as string,
    name: view.name as string,
    size: view.size as number,
    contentType: view.contentType as string | null,
    cacheControl: view.cacheControl as string | null,
    contentDisposition: view.contentDisposition as string | null,
    contentEncoding: view.contentEncoding as string | null,
    contentLanguage: view.contentLanguage as string | null,
    customMetadata: view.customMetadata as Record<string, string> | null,
    md5Hash: view.md5Hash as string | null,
    bytesB64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
  };
}

async function listAllPathsRecursive(
  storageSurface: StorageSurface,
  storageHandle: unknown,
  prefix = '',
): Promise<string[]> {
  const res = (await storageSurface.listAll(storageSurface.ref(storageHandle, prefix))) as {
    items: Array<{ fullPath: string }>;
    prefixes: Array<{ fullPath: string }>;
  };
  const paths = res.items.map((item) => item.fullPath);
  for (const sub of res.prefixes) {
    paths.push(...(await listAllPathsRecursive(storageSurface, storageHandle, sub.fullPath)));
  }
  return paths.sort();
}

export async function runSequence(sequence: Sequence, session: PlaneSession): Promise<Trace> {
  const st = session.storage;
  const auth = session.auth;
  const storageHandle = st.getStorage(session.app);
  const authHandle = auth.getAuth(session.app);

  const initialRules = STORAGE_RULES_POOL[sequence.initialRules] ?? STORAGE_RULES_POOL[0]!;
  await session.setRules(initialRules);

  const steps: StepOutcome[] = [];
  for (const step of sequence.steps) {
    try {
      const outcome = await executeStep(step, session, storageHandle, authHandle);
      steps.push({ ok: outcome });
    } catch (error) {
      steps.push({ error: formatErrorOutcome(error) });
    }
  }

  // Open rules at end of sequence so client scan matches full stored tree.
  await session.setRules(STORAGE_RULES_POOL[0]!);
  const allPaths = await listAllPathsRecursive(st, storageHandle, '');
  const clientObjects: StoredObjectSnapshot[] = [];
  for (const path of allPaths) {
    const ref = st.ref(storageHandle, path);
    const meta = (await st.getMetadata(ref)) as Record<string, unknown>;
    const ab = (await st.getBytes(ref)) as ArrayBuffer;
    clientObjects.push(normalizeStoredObject(meta, new Uint8Array(ab)));
  }

  const adminObjects = await session.readAdminObjects();
  const bundleObjects = await session.verifyBundleRoundTrip();

  return {
    seed: sequence.seed,
    steps,
    clientObjects,
    adminObjects,
    bundleObjects,
  };
}

async function executeStep(
  step: StorageStep,
  session: PlaneSession,
  storageHandle: unknown,
  authHandle: unknown,
): Promise<unknown> {
  const st = session.storage;
  const auth = session.auth;

  switch (step.op) {
    case 'uploadBytes': {
      const ref = st.ref(storageHandle, step.path);
      const metadata: Record<string, unknown> = {};
      if (step.contentType !== undefined) metadata.contentType = step.contentType;
      if (step.cacheControl !== undefined) metadata.cacheControl = step.cacheControl;
      if (step.customMetadata !== undefined) metadata.customMetadata = { ...step.customMetadata };
      const hasMeta = Object.keys(metadata).length > 0;
      const res = (await st.uploadBytes(
        ref,
        new Uint8Array(step.bytes),
        hasMeta ? metadata : undefined,
      )) as { metadata: Record<string, unknown> };
      return normalizeMetadataView(res.metadata);
    }

    case 'uploadString': {
      const ref = st.ref(storageHandle, step.path);
      const metadata: Record<string, unknown> = {};
      if (step.contentType !== undefined) metadata.contentType = step.contentType;
      if (step.customMetadata !== undefined) metadata.customMetadata = { ...step.customMetadata };
      const hasMeta = Object.keys(metadata).length > 0;
      const res = (await st.uploadString(
        ref,
        step.value,
        step.format,
        hasMeta ? metadata : undefined,
      )) as { metadata: Record<string, unknown> };
      return normalizeMetadataView(res.metadata);
    }

    case 'getMetadata': {
      const ref = st.ref(storageHandle, step.path);
      const meta = (await st.getMetadata(ref)) as Record<string, unknown>;
      return normalizeMetadataView(meta);
    }

    case 'updateMetadata': {
      const updated = await session.updateMetadata(storageHandle, step.path, step.patch);
      return normalizeMetadataView(updated);
    }

    case 'getBytes': {
      const ref = st.ref(storageHandle, step.path);
      const ab = (
        step.maxDownloadSizeBytes !== undefined
          ? await st.getBytes(ref, step.maxDownloadSizeBytes)
          : await st.getBytes(ref)
      ) as ArrayBuffer;
      const bytes = new Uint8Array(ab);
      return {
        length: bytes.byteLength,
        b64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
      };
    }

    case 'getDownloadURL': {
      const ref = st.ref(storageHandle, step.path);
      const url = (await st.getDownloadURL(ref)) as string;
      const validScheme = url.startsWith('data:') || url.startsWith('http://') || url.startsWith('https://');
      if (!validScheme) {
        throw new Error(`Unexpected download URL scheme: ${url.slice(0, 64)}`);
      }
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Download URL fetch failed with status ${response.status}`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      return {
        length: bytes.byteLength,
        b64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
      };
    }

    case 'list': {
      const ref = st.ref(storageHandle, step.prefix);
      const pages: Array<{ items: string[]; prefixes: string[]; hasNext: boolean }> = [];
      let pageToken: string | undefined;
      for (let p = 0; p < step.pages; p++) {
        const opts: { maxResults?: number; pageToken?: string } = {};
        if (step.maxResults !== undefined) opts.maxResults = step.maxResults;
        if (pageToken !== undefined) opts.pageToken = pageToken;
        const page = (await st.list(ref, opts)) as {
          items: Array<{ fullPath: string }>;
          prefixes: Array<{ fullPath: string }>;
          nextPageToken?: string;
        };
        pages.push({
          items: page.items.map((item) => item.fullPath),
          prefixes: page.prefixes.map((sub) => sub.fullPath),
          hasNext: typeof page.nextPageToken === 'string' && page.nextPageToken.length > 0,
        });
        if (!page.nextPageToken) break;
        pageToken = page.nextPageToken;
      }
      return pages;
    }

    case 'listAll': {
      const ref = st.ref(storageHandle, step.prefix);
      const res = (await st.listAll(ref)) as {
        items: Array<{ fullPath: string }>;
        prefixes: Array<{ fullPath: string }>;
      };
      return {
        items: res.items.map((item) => item.fullPath),
        prefixes: res.prefixes.map((sub) => sub.fullPath),
      };
    }

    case 'deleteObject': {
      const ref = st.ref(storageHandle, step.path);
      await st.deleteObject(ref);
      return null;
    }

    case 'signIn': {
      const token = mintCustomToken({
        uid: step.uid,
        ...(step.claims !== undefined ? { claims: step.claims } : {}),
      });
      const cred = await auth.signInWithCustomToken(authHandle, token);
      return String(cred.user.uid);
    }

    case 'signOut': {
      await auth.signOut(authHandle);
      return null;
    }

    case 'rules': {
      const ruleSource = STORAGE_RULES_POOL[step.rules] ?? STORAGE_RULES_POOL[0]!;
      await session.setRules(ruleSource);
      return null;
    }
  }
}
