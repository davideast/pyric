/**
 * Metadata-only promotion and reference-safe `diff`/`promote` rollback for
 * SHA-256 Storage object references (#910 / ADR 0018).
 */
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'bun:test';

import { captureFullState, initializeSandbox, type LocalSandbox } from '../../../src/sandbox/index.js';
import { diff, discard, fork, promote } from '../../../src/sandbox/branches/index.js';
import { setInlineStorageLimitForTesting } from '../../../src/sandbox/internal/inline-storage-limit.js';
import { holdsBytesByReference } from '../../../src/sandbox/internal/storage-full-state.js';
import { getMetadata, ref as storageRef, updateMetadata } from '../../../src/storage/index.js';
import {
  DEFAULT_BUCKET,
  getAdminStorageSandbox,
  installStorageBackend,
  type StorageBackend,
  type StorageReferenceRecord,
  type StoredMetadata,
} from '../../../src/storage/internal.js';

const LARGE_SHA256 = 'a'.repeat(64);
const NAMED_SHA256 = 'b'.repeat(64);
const MISSING_SHA256 = 'c'.repeat(64);
const LARGE_SIZE = 500 * 1024 * 1024;

let restoreLimit: (() => void) | undefined;

afterEach(() => {
  restoreLimit?.();
  restoreLimit = undefined;
});

interface ReferenceEntry {
  sha256: string;
  size: number;
  mime: string;
  metadata: StoredMetadata;
}

/** In-memory content-addressed backend simulating hosted SQLite `references` + `putReference`. */
function createReferenceMockBackend(heldBlobs: Map<string, number>) {
  const entries = new Map<string, ReferenceEntry>();
  const keyOf = (bucket: string, path: string): string => `${bucket}/${path}`;
  let putReferenceCalls = 0;
  let getObjectCalls = 0;

  function view(scope?: string): StorageBackend {
    const defaultBucket = scope ?? DEFAULT_BUCKET;
    return {
      async put(path, blob, metadata) {
        const bucket = metadata.bucket || defaultBucket;
        const sha256 = 'd'.repeat(64);
        heldBlobs.set(sha256, blob.size);
        entries.set(keyOf(bucket, path), {
          sha256,
          size: blob.size,
          mime: blob.type,
          metadata: structuredClone(metadata),
        });
        return undefined;
      },
      async deleteIfGeneration() { return false; },
      async replaceIfGeneration() { return false; },
      async getBlob() {
        getObjectCalls++;
        return undefined;
      },
      async getMetadata(path, bucket = defaultBucket) {
        const found = entries.get(keyOf(bucket, path));
        return found === undefined ? undefined : structuredClone(found.metadata);
      },
      async getObject() {
        getObjectCalls++;
        return undefined;
      },
      async putMetadata(path, metadata, bucket = defaultBucket) {
        const found = entries.get(keyOf(bucket, path));
        if (found !== undefined) found.metadata = structuredClone(metadata);
      },
      async delete(path, bucket = defaultBucket) {
        entries.delete(keyOf(bucket, path));
      },
      async listByPrefix(prefix, bucket = defaultBucket) {
        const out: StoredMetadata[] = [];
        for (const [key, entry] of entries) {
          if (!key.startsWith(`${bucket}/`)) continue;
          if (entry.metadata.fullPath.startsWith(prefix)) out.push(structuredClone(entry.metadata));
        }
        return out.sort((a, b) => a.fullPath.localeCompare(b.fullPath));
      },
      async reset(bucket = scope) {
        if (bucket === undefined) {
          entries.clear();
          return;
        }
        for (const key of [...entries.keys()]) {
          if (key.startsWith(`${bucket}/`)) entries.delete(key);
        }
      },
      close() {},
      scoped: view,
      async references(bucket = defaultBucket): Promise<StorageReferenceRecord[]> {
        const out: StorageReferenceRecord[] = [];
        for (const [key, entry] of entries) {
          if (!key.startsWith(`${bucket}/`)) continue;
          out.push({
            sha256: entry.sha256,
            size: entry.size,
            blobType: entry.mime,
            metadata: structuredClone(entry.metadata),
          });
        }
        return out.sort((a, b) => a.metadata.fullPath.localeCompare(b.metadata.fullPath));
      },
      async putReference(path, reference, mime, metadata) {
        putReferenceCalls++;
        const heldSize = heldBlobs.get(reference.sha256);
        if (heldSize !== reference.size) {
          throw new Error(`Storage object '${path}' names bytes this store does not hold.`);
        }
        const bucket = metadata.bucket || defaultBucket;
        entries.set(keyOf(bucket, path), {
          sha256: reference.sha256,
          size: reference.size,
          mime,
          metadata: structuredClone(metadata),
        });
      },
    };
  }

  return {
    backend: view(),
    entries,
    get putReferenceCalls() { return putReferenceCalls; },
    get getObjectCalls() { return getObjectCalls; },
  };
}

async function seedReference(
  sandbox: LocalSandbox,
  bucket: string,
  path: string,
  sha256: string,
  customMetadata: Record<string, string>,
): Promise<void> {
  const storage = bucket === DEFAULT_BUCKET
    ? getAdminStorageSandbox(sandbox)
    : getAdminStorageSandbox(sandbox, { bucket });
  const service = await (await import('../../../src/storage/internal.js')).getStorageService(storage);
  await service.backend.putReference!(path, { sha256, size: LARGE_SIZE }, 'video/mp4', {
    bucket,
    fullPath: path,
    name: path.slice(path.lastIndexOf('/') + 1),
    size: LARGE_SIZE,
    generation: '5',
    metageneration: '1',
    timeCreated: '2026-10-07T00:00:00.000Z',
    updated: '2026-10-07T00:00:00.000Z',
    contentType: 'video/mp4',
    customMetadata,
  });
}

describe('branch reference promotion and rollback (#910)', () => {
  it('promotes metadata changes on 500 MiB references via putReference across default and named buckets with zero byte reads', async () => {
    restoreLimit = setInlineStorageLimitForTesting(16);
    const heldBlobs = new Map<string, number>([
      [LARGE_SHA256, LARGE_SIZE],
      [NAMED_SHA256, LARGE_SIZE],
    ]);
    const mock = createReferenceMockBackend(heldBlobs);
    const live = initializeSandbox();
    installStorageBackend(live, mock.backend);

    try {
      await seedReference(live, DEFAULT_BUCKET, 'videos/keynote.mp4', LARGE_SHA256, { speaker: 'alice' });
      await seedReference(live, 'media-assets', 'clips/intro.mp4', NAMED_SHA256, { cut: 'v1' });

      const baseState = await captureFullState(live, { storage: 'reference' });
      expect(baseState.storage).toHaveLength(2);
      for (const entry of baseState.storage) expect(holdsBytesByReference(entry)).toBe(true);

      const branch = await fork(baseState);
      try {
        expect(await diff(branch, live)).toEqual([]);
        await updateMetadata(storageRef(getAdminStorageSandbox(branch.sandbox), 'videos/keynote.mp4'), {
          customMetadata: { speaker: 'bob' },
        });
        await updateMetadata(
          storageRef(getAdminStorageSandbox(branch.sandbox, { bucket: 'media-assets' }), 'clips/intro.mp4'),
          { customMetadata: { cut: 'final' } },
        );

        const changes = await diff(branch, live);
        expect(changes.filter((entry) => entry.service === 'storage').length).toBeGreaterThan(0);

        const callsBefore = mock.putReferenceCalls;
        await promote(branch, live);
        expect(mock.putReferenceCalls).toBe(callsBefore + 2);
        expect(mock.getObjectCalls).toBe(0);

        const liveDefault = await getMetadata(storageRef(getAdminStorageSandbox(live), 'videos/keynote.mp4'));
        expect(liveDefault.customMetadata).toEqual({ speaker: 'bob' });
        expect(liveDefault.size).toBe(LARGE_SIZE);

        const liveNamed = await getMetadata(
          storageRef(getAdminStorageSandbox(live, { bucket: 'media-assets' }), 'clips/intro.mp4'),
        );
        expect(liveNamed.customMetadata).toEqual({ cut: 'final' });
        expect(liveNamed.size).toBe(LARGE_SIZE);
      } finally {
        discard(branch);
      }
    } finally {
      live.dispose();
    }
  });

  it('rolls back target via reference capture when reference promotion fails for a missing blob', async () => {
    restoreLimit = setInlineStorageLimitForTesting(16);
    const heldBlobs = new Map<string, number>([[LARGE_SHA256, LARGE_SIZE]]);
    const mock = createReferenceMockBackend(heldBlobs);
    const live = initializeSandbox();
    installStorageBackend(live, mock.backend);

    try {
      await seedReference(live, DEFAULT_BUCKET, 'videos/keynote.mp4', LARGE_SHA256, { speaker: 'alice' });
      const baseState = await captureFullState(live, { storage: 'reference' });
      const brokenState = structuredClone(baseState);
      brokenState.storage.push({
        path: 'videos/missing.mp4',
        sha256: MISSING_SHA256,
        size: LARGE_SIZE,
        contentType: 'video/mp4',
        customMetadata: {},
        blobType: 'video/mp4',
        metadata: {
          bucket: DEFAULT_BUCKET,
          name: 'missing.mp4',
          size: LARGE_SIZE,
          timeCreated: '2026-10-07T00:00:00.000Z',
          updated: '2026-10-07T00:00:00.000Z',
          generation: '1',
          metageneration: '1',
        },
      });

      const branch = await fork(brokenState);
      // Rebind base so `videos/missing.mp4` and `videos/keynote.mp4` are both promoted in one call.
      const mutableBranch = branch as { base: typeof baseState };
      mutableBranch.base = baseState;
      try {
        await updateMetadata(storageRef(getAdminStorageSandbox(branch.sandbox), 'videos/keynote.mp4'), {
          customMetadata: { speaker: 'rolled-back' },
        });
        await expect(promote(branch, live)).rejects.toThrow('names bytes this store does not hold');
        expect(branch.discarded).toBe(false);
        const restored = await getMetadata(storageRef(getAdminStorageSandbox(live), 'videos/keynote.mp4'));
        expect(restored.customMetadata).toEqual({ speaker: 'alice' });
      } finally {
        discard(branch);
      }
    } finally {
      live.dispose();
    }
  });

  it('refuses promoting a modified SHA-256 reference onto a non-reference Storage backend', async () => {
    const live = initializeSandbox();
    const baseState = await captureFullState(live);
    baseState.storage = [{
      path: 'videos/keynote.mp4',
      sha256: LARGE_SHA256,
      size: LARGE_SIZE,
      contentType: 'video/mp4',
      customMetadata: { speaker: 'alice' },
      blobType: 'video/mp4',
      metadata: {
        bucket: DEFAULT_BUCKET,
        name: 'keynote.mp4',
        size: LARGE_SIZE,
        timeCreated: '2026-10-07T00:00:00.000Z',
        updated: '2026-10-07T00:00:00.000Z',
        generation: '5',
        metageneration: '1',
      },
    }];

    const branch = await fork(baseState);
    try {
      await updateMetadata(storageRef(getAdminStorageSandbox(branch.sandbox), 'videos/keynote.mp4'), {
        customMetadata: { speaker: 'bob' },
      });
      await expect(promote(branch, live)).rejects.toThrow('holds no object files to promote it onto');
      expect(branch.discarded).toBe(false);
    } finally {
      discard(branch);
      live.dispose();
    }
  });
});
