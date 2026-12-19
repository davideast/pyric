import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FirebaseError } from 'pyric/app';
import {
  DEFAULT_BUCKET,
  assertPriorAt,
  higherGeneration,
  raisedMark,
  type GenerationIssuer,
  type StoredMetadata,
  type StoredObject,
} from 'pyric/storage/internal';
import {
  UploadOffsetError,
  type ScopedStorageBackend,
  type StorageGenerationMark,
  type StorageWrites,
} from '../../src/serve/hosted/persistence/storage.js';

interface InMemoryStagedUpload {
  readonly size: number;
  readonly mime: string;
  readonly chunks: Uint8Array[];
  received: number;
}

export function makeInMemoryHostedStorage(scratchDir: string): ScopedStorageBackend {
  const blobs = new Map<string, Blob>();
  const metadataMap = new Map<string, StoredMetadata>();
  const highWater = new Map<string, string>();
  const stagedUploads = new Map<string, InMemoryStagedUpload>();
  let fileSeq = 0;

  const keyOf = (bucket: string, path: string): string => `${bucket}\u0000${path}`;
  const objectAt = (key: string): StoredObject | undefined => {
    const blob = blobs.get(key);
    const meta = metadataMap.get(key);
    if (blob === undefined || meta === undefined) {
      return undefined;
    }
    return { blob, metadata: meta };
  };

  function view(scope?: string): ScopedStorageBackend {
    let defaultBucket = DEFAULT_BUCKET;
    if (scope !== undefined) {
      defaultBucket = scope;
    }
    const resolveBucket = (candidate?: string): string => {
      if (candidate !== undefined && candidate !== '') {
        return candidate;
      }
      return defaultBucket;
    };

    const writes: StorageWrites = {
      bytes(path, bytes, mime, metadata) {
        const bucket = resolveBucket(metadata.bucket);
        const key = keyOf(bucket, path);
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        blobs.set(key, new Blob([copy], { type: mime }));
        metadataMap.set(key, { ...metadata, bucket });
        highWater.set(key, raisedMark(highWater.get(key), metadata.generation));
      },
      file() {
        throw new Error('Unexpected file seed in memory storage test stub.');
      },
    };

    return {
      async put(path: string, blob: Blob, value: StoredMetadata, issue?: GenerationIssuer) {
        const bucket = resolveBucket(value.bucket);
        value.bucket = bucket;
        const key = keyOf(bucket, path);
        const replaced = objectAt(key);
        const mark = highWater.get(key);
        if (issue !== undefined) {
          value.generation = issue(higherGeneration(replaced?.metadata.generation, mark));
        }
        blobs.set(key, blob);
        metadataMap.set(key, { ...value });
        highWater.set(key, raisedMark(mark, value.generation));
        return replaced;
      },
      async deleteIfGeneration(path: string, generation: string, bucket?: string) {
        const key = keyOf(resolveBucket(bucket), path);
        const current = metadataMap.get(key);
        if (current === undefined || current.generation !== generation) {
          return false;
        }
        blobs.delete(key);
        metadataMap.delete(key);
        return true;
      },
      async replaceIfGeneration(path: string, generation: string, prior: StoredObject | undefined, bucket?: string) {
        const target = resolveBucket(bucket);
        if (prior !== undefined) {
          assertPriorAt(prior, target, path);
        }
        const key = keyOf(target, path);
        const current = metadataMap.get(key);
        if (current === undefined || current.generation !== generation) {
          return false;
        }
        blobs.delete(key);
        metadataMap.delete(key);
        if (prior !== undefined) {
          blobs.set(key, prior.blob);
          metadataMap.set(key, prior.metadata);
        }
        return true;
      },
      async mutate<T>(work: (w: StorageWrites) => T): Promise<T> {
        return work(writes);
      },
      async raiseMarks(marks: readonly StorageGenerationMark[]) {
        for (const item of marks) {
          const key = keyOf(item.bucket, item.path);
          highWater.set(key, raisedMark(highWater.get(key), item.generation));
        }
      },
      async getBlob(path: string, bucket?: string) {
        return blobs.get(keyOf(resolveBucket(bucket), path));
      },
      async getMetadata(path: string, bucket?: string) {
        const found = metadataMap.get(keyOf(resolveBucket(bucket), path));
        return found === undefined ? undefined : { ...found };
      },
      async getObject(path: string, bucket?: string) {
        return objectAt(keyOf(resolveBucket(bucket), path));
      },
      async putMetadata(path: string, value: StoredMetadata, bucket?: string) {
        const target = resolveBucket(bucket ?? value.bucket);
        const key = keyOf(target, path);
        if (metadataMap.has(key)) {
          metadataMap.set(key, { ...value, bucket: target });
        }
      },
      async delete(path: string, bucket?: string) {
        const key = keyOf(resolveBucket(bucket), path);
        blobs.delete(key);
        metadataMap.delete(key);
      },
      async listByPrefix(prefix: string, bucket?: string) {
        const targetPrefix = `${resolveBucket(bucket)}\u0000`;
        const matches: StoredMetadata[] = [];
        for (const [key, meta] of metadataMap.entries()) {
          if (key.startsWith(targetPrefix) && meta.fullPath.startsWith(prefix)) {
            matches.push({ ...meta });
          }
        }
        matches.sort((a, b) => a.fullPath.localeCompare(b.fullPath));
        return matches;
      },
      async reset(bucket?: string) {
        if (bucket === undefined) {
          blobs.clear();
          metadataMap.clear();
          return;
        }
        const prefix = `${bucket}\u0000`;
        for (const key of [...blobs.keys()]) {
          if (key.startsWith(prefix)) {
            blobs.delete(key);
            metadataMap.delete(key);
          }
        }
      },
      async beginUpload(_bucket: string, _path: string, size: number, mime?: string) {
        const uploadId = randomUUID();
        let resolvedMime = 'application/octet-stream';
        if (mime !== undefined && mime !== '') {
          resolvedMime = mime;
        }
        stagedUploads.set(uploadId, { size, mime: resolvedMime, chunks: [], received: 0 });
        return uploadId;
      },
      async readUpload(uploadId: string) {
        const staged = stagedUploads.get(uploadId);
        if (staged === undefined) {
          throw new FirebaseError('storage/object-not-found', `Upload '${uploadId}' not found.`);
        }
        if (staged.received !== staged.size) {
          throw new FirebaseError('storage/invalid-argument', 'Uploaded byte count mismatch.');
        }
        const merged = new Uint8Array(staged.size);
        let pos = 0;
        for (const chunk of staged.chunks) {
          merged.set(chunk, pos);
          pos += chunk.byteLength;
        }
        return new Blob([merged], { type: staged.mime });
      },
      async abortUpload(uploadId: string) {
        stagedUploads.delete(uploadId);
      },
      async appendUpload(uploadId: string, offset: number, bytes: Uint8Array) {
        const staged = stagedUploads.get(uploadId);
        if (staged === undefined) {
          throw new FirebaseError('storage/object-not-found', `Upload '${uploadId}' not found.`);
        }
        if (offset !== staged.received) {
          throw new UploadOffsetError(staged.received);
        }
        if (staged.received + bytes.byteLength > staged.size) {
          throw new FirebaseError('storage/invalid-argument', 'Upload exceeded declared size.');
        }
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        staged.chunks.push(copy);
        staged.received += copy.byteLength;
        return { received: staged.received, size: staged.size };
      },
      async uploadProgress(uploadId: string) {
        const staged = stagedUploads.get(uploadId);
        return staged === undefined ? undefined : { received: staged.received, size: staged.size };
      },
      async objectFile(bucket: string, path: string) {
        const stored = objectAt(keyOf(resolveBucket(bucket), path));
        if (stored === undefined) {
          return undefined;
        }
        const bytes = new Uint8Array(await stored.blob.arrayBuffer());
        fileSeq += 1;
        const filePath = join(scratchDir, `obj-${fileSeq}.bin`);
        writeFileSync(filePath, bytes);
        let mime = 'application/octet-stream';
        if (stored.metadata.contentType !== undefined && stored.metadata.contentType !== '') {
          mime = stored.metadata.contentType;
        }
        return { file: filePath, size: bytes.byteLength, mime, metadata: stored.metadata };
      },
      async references() {
        return [];
      },
      async putReference() {
        throw new Error('Unexpected putReference in memory storage test stub.');
      },
      close() {},
      scoped: view,
    };
  }

  return view();
}
