/**
 * Download + delete operations: `getBytes`, `getBlob`,
 * `getDownloadURL`, `deleteObject`.
 *
 * Rules are evaluated via `enforceRules`; denials surface as a
 * `StorageError` with `.code === 'storage/unauthorized'`. The other
 * failure modes — all `StorageError`-shaped now (ST-B1) — are:
 *
 *   - `storage/object-not-found` when no entry exists at the
 *     reference's `fullPath`.
 *   - `storage/invalid-root-operation` when `fullPath` is empty —
 *     matches Firebase's pre-flight on root refs.
 *   - When `maxDownloadSizeBytes` is set, returns at most that many
 *     bytes (truncates). Matches upstream `getBytesInternal` /
 *     `getBlobInternal`, which slice after fetch because GCS may ignore
 *     Range on small objects — see COMPAT row 55.
 */
import { getClock } from '../sandbox/clock.js';
import { emitSandboxEvent, makeServiceMutationEvent } from '../sandbox/internal/sandbox-impl.js';
import type { EventProvenance } from 'pyric/sandbox';
import { operationStorageOf } from './sandbox/cross-bucket-target.js';
import { getStorageService, storageAuth, storageOperationProvenance, targetOf } from './service.js';
import { enforceRules } from './enforce.js';
import { resourceFromStored } from './sandbox/rules-resources.js';
import { objectNotFound, invalidRootOperation } from './errors.js';
import { arrayBufferToBase64 } from './base64.js';
import type { StorageReference } from './reference.js';
import type { StoredMetadata } from './persistence.js';

/**
 * Read the blob at `ref` and return its contents as an
 * `ArrayBuffer`. Honors the optional `maxDownloadSizeBytes` cap by
 * truncating to that length.
 */
export function getBytes(
  ref: StorageReference,
  maxDownloadSizeBytes?: number,
): Promise<ArrayBuffer> {
  guardNonRoot(ref, 'getBytes');
  return fetchBlob(ref, maxDownloadSizeBytes).then((blob) => blob.arrayBuffer());
}

/**
 * Read the blob at `ref` and return it as a `Blob`. Same semantics
 * as `getBytes` but skips the `arrayBuffer()` conversion when the
 * caller wants a `Blob` directly (e.g. for streaming or
 * `URL.createObjectURL`). Note: this is the browser-side
 * counterpart of the JS SDK's `getBlob` — the v1 scope doesn't ship
 * a Node-stream variant.
 */
export function getBlob(
  ref: StorageReference,
  maxDownloadSizeBytes?: number,
): Promise<Blob> {
  guardNonRoot(ref, 'getBlob');
  return fetchBlob(ref, maxDownloadSizeBytes);
}

/**
 * Return a URL that reads the sandbox object, built from the same
 * rules-checked blob as {@link getBlob}.
 *
 * The URL is a `data:<contentType>;base64,<payload>` URI: the object's bytes
 * are carried inside the string itself. That makes it resolvable wherever the
 * string travels (Node.js, an SSR render, a worker, a page) rather than only
 * inside the realm that produced it. Production returns a token-signed HTTPS
 * URL served by Google Cloud Storage instead; a consumer can rely on `fetch`
 * of either form yielding the object's bytes and its content type.
 *
 * Objects stored without a content type read back as
 * `application/octet-stream`.
 */
export async function getDownloadURL(ref: StorageReference): Promise<string> {
  guardNonRoot(ref, 'getDownloadURL');
  const blob = await fetchBlob(ref, undefined);
  const contentType = blob.type || 'application/octet-stream';
  const base64 = arrayBufferToBase64(await blob.arrayBuffer());
  return `data:${contentType};base64,${base64}`;
}

/**
 * Delete the object at `ref`, removing both the blob and the metadata
 * atomically. Throws `storage/object-not-found` when no object exists at
 * `ref.fullPath`, after evaluating rules so unauthorized callers receive
 * `storage/unauthorized` without learning whether the object exists.
 *
 * `provenance` (host-only): op {@link EventProvenance} bound at ISSUE time,
 * threaded EXPLICITLY onto the emitted `object_delete` event. The delete
 * awaits the backend before emitting, so it escapes the sandbox's
 * synchronous ambient-provenance window; see the note on `uploadBytes`.
 */
export function deleteObject(
  ref: StorageReference,
  provenance?: EventProvenance,
): Promise<void> {
  guardNonRoot(ref, 'deleteObject');
  return performDeleteObject(ref, provenance);
}

async function performDeleteObject(
  ref: StorageReference,
  provenance?: EventProvenance,
): Promise<void> {
  const operationStorage = operationStorageOf(ref);
  const target = targetOf(operationStorage);
  const operationProvenance = storageOperationProvenance(target, provenance);
  const service = await getStorageService(operationStorage);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const existing = await service.backend.getMetadata(ref.fullPath);
    let options: { record: 'denials' } | undefined;
    if (attempt > 0) {
      if (existing === undefined) {
        throw objectNotFound(ref.fullPath);
      }
      options = { record: 'denials' };
    }
    enforceRules(service, {
      request: {
        auth: storageAuth(target),
        method: 'delete',
        path: ref.fullPath,
      },
      resource: resourceFromStored(existing),
    }, target, operationProvenance, options);
    if (existing === undefined) {
      throw objectNotFound(ref.fullPath);
    }
    const deleted = await service.backend.deleteIfGeneration(ref.fullPath, existing.generation);
    if (deleted) {
      emitObjectDelete(ref, existing, operationProvenance);
      return;
    }
  }
  throw objectNotFound(ref.fullPath);
}

/**
 * Delete the object at `ref` only while it is still `generation`, without
 * evaluating rules. This is the host's rollback of a canceled upload's own
 * write, which production never stores and so never deletes through the
 * rules; the host decides who may call it. Resolves false, deleting nothing,
 * when the object is gone or a later write replaced that generation.
 */
export async function deleteObjectGeneration(
  ref: StorageReference,
  generation: string,
  provenance?: EventProvenance,
): Promise<boolean> {
  guardNonRoot(ref, 'deleteObject');
  const operationStorage = operationStorageOf(ref);
  const target = targetOf(operationStorage);
  const service = await getStorageService(operationStorage);
  // Read for the event only; the delete below checks the generation itself,
  // in one transaction, so a later write is never removed.
  const existing = await service.backend.getMetadata(ref.fullPath);
  const deleted = await service.backend.deleteIfGeneration(ref.fullPath, generation);
  if (deleted) {
    emitObjectDelete(ref, existing, storageOperationProvenance(target, provenance), true);
  }
  return deleted;
}

function emitObjectDelete(
  ref: StorageReference,
  existing: StoredMetadata | undefined,
  operationProvenance: ReturnType<typeof storageOperationProvenance>,
  rollback = false,
): void {
  const target = targetOf(operationStorageOf(ref));
  const detail: Record<string, unknown> = { bucket: target.bucket };
  if (rollback) {
    detail.rollback = true;
  }
  try {
    emitSandboxEvent(
      target.sandbox,
      makeServiceMutationEvent({
        at: getClock(target.sandbox).now(),
        service: 'storage',
        op: 'object_delete',
        path: ref.fullPath,
        auth: storageAuth(target),
        before: existing ?? undefined,
        detail,
      }),
      operationProvenance,
    );
  } catch {
    // Observational — never let event emission break a storage delete.
  }
}

// ─── Helpers ───────────────────────────────────────────────────────

async function fetchBlob(
  ref: StorageReference,
  maxDownloadSizeBytes: number | undefined,
): Promise<Blob> {
  const operationStorage = operationStorageOf(ref);
  const target = targetOf(operationStorage);
  const operationProvenance = storageOperationProvenance(target);
  const service = await getStorageService(operationStorage);
  // Rule check uses the existing object's metadata (when present)
  // as `resource`. `unauthorized` supersedes `not-found`: the rule
  // check runs FIRST, so an unauthorized read of a missing path
  // reports `unauthorized`, not `not-found`. This matches prod — the
  // server won't disclose object existence to a caller that lacks
  // read permission.
  const existing = await service.backend.getMetadata(ref.fullPath);
  enforceRules(service, {
    request: {
      auth: storageAuth(target),
      method: 'get',
      path: ref.fullPath,
    },
    resource: resourceFromStored(existing),
  }, target, operationProvenance);
  const blob = await service.backend.getBlob(ref.fullPath);
  if (!blob) {
    throw objectNotFound(ref.fullPath);
  }
  // Upstream `getBlobInternal` / `getBytesInternal` calls
  // `blob.slice(0, maxDownloadSizeBytes)` whenever `maxDownloadSizeBytes` is
  // not `undefined` (even at 0, exact size, or above size), because GCS may
  // not honor Range for small files. That clears `Blob.type` to '' in browsers
  // and Node; Bun's `Blob.prototype.slice` retains the source `.type` (even
  // with `slice(0, n, '')` or `new Blob([sliced])`), so rewrap with
  // `{ type: '' }` when the runtime preserves it. Clamp caps above `blob.size`
  // so `Infinity` does not collapse to 0 in Node.
  if (maxDownloadSizeBytes !== undefined) {
    const end = maxDownloadSizeBytes > blob.size ? blob.size : maxDownloadSizeBytes;
    const sliced = blob.slice(0, end);
    if (sliced.type !== '') {
      return new Blob([sliced], { type: '' });
    }
    return sliced;
  }
  if (blob.type === '') {
    return new Blob([blob], { type: existing?.contentType || 'application/octet-stream' });
  }
  return blob;
}

function guardNonRoot(ref: StorageReference, op: string): void {
  if (ref.fullPath === '') {
    throw invalidRootOperation(op);
  }
}
