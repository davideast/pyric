/**
 * SharedWorker host: resumable upload sessions for `storage.createUploadSession`.
 *
 * Sessions carry an optional exact `expectedSize` (from `metadata.contentLength`),
 * an optional allowed CORS `origin`, and a bounded TTL matching Cloud Storage's
 * 7-day resumable session window (configurable for tests). Expired sessions are
 * pruned on creation and lookup, and any abandoned staged upload is aborted.
 */

import { FirebaseError } from 'pyric/app';
import type { EventProvenance } from 'pyric/sandbox';
import { getClock, randomUuid } from 'pyric/sandbox/internal';
import { ref as storageRef, type FullMetadata, type SettableMetadata } from 'pyric/storage';
import {
  bindStorageOperationContext,
  getAdminStorageSandbox,
  getStorageService,
  targetOf,
  uploadObject,
} from 'pyric/storage/internal';

import { bestEffortFlush, type HostCtx } from '../host-context.js';
import {
  MAX_STORAGE_OBJECT_BYTES,
  mintCapabilityToken,
  storageQuotaExceeded,
} from '../protocol.js';

/** Default resumable upload session lifetime (7 days, matching Cloud Storage). */
export const DEFAULT_UPLOAD_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Optional per-host session timing overrides for tests. */
export interface UploadSessionConfig {
  ttlMs?: number;
  now?: () => number;
}

/** Public view of an active upload session consumed by the HTTP byte route. */
export interface UploadSessionLookup {
  token: string;
  origin?: string;
  uploadId?: string;
  expectedSize?: number;
}

/** Input to create a host upload session from `storage.createUploadSession`. */
export interface CreateUploadSessionInput {
  bucket: string;
  bucketName: string;
  path: string;
  settable: SettableMetadata;
  downloadTokens?: string;
  origin?: string;
  expectedSize?: number;
  metadata?: Record<string, unknown>;
  provenance?: EventProvenance;
}

interface UploadSession {
  bucket: string;
  bucketName: string;
  path: string;
  settable: SettableMetadata;
  downloadTokens?: string;
  origin?: string;
  expectedSize?: number;
  token: string;
  expiresAt: number;
  provenance?: EventProvenance;
  uploadId?: string;
}

const uploadSessionsByHost = new WeakMap<HostCtx, Map<string, UploadSession>>();
const sessionConfigByHost = new WeakMap<HostCtx, UploadSessionConfig>();

function uploadSessions(ctx: HostCtx): Map<string, UploadSession> {
  let sessions = uploadSessionsByHost.get(ctx);
  if (sessions === undefined) {
    sessions = new Map();
    uploadSessionsByHost.set(ctx, sessions);
  }
  return sessions;
}

function nowOf(ctx: HostCtx): number {
  return sessionConfigByHost.get(ctx)?.now?.() ?? getClock(ctx.sandbox).now();
}

function ttlOf(ctx: HostCtx): number {
  return sessionConfigByHost.get(ctx)?.ttlMs ?? DEFAULT_UPLOAD_SESSION_TTL_MS;
}

function resolveExpectedSize(
  path: string,
  expectedSize: number | undefined,
  metadata: Record<string, unknown> | undefined,
): number | undefined {
  if (expectedSize !== undefined) {
    if (typeof expectedSize !== 'number' || !Number.isSafeInteger(expectedSize) || expectedSize < 0) {
      throw new FirebaseError('storage/invalid-argument', `Invalid expected upload size: ${String(expectedSize)}`);
    }
    if (expectedSize > MAX_STORAGE_OBJECT_BYTES) {
      throw storageQuotaExceeded(expectedSize, `the upload session for '${path}'`);
    }
    return expectedSize;
  }
  const rawContentLength = metadata?.contentLength;
  if (
    typeof rawContentLength === 'number' &&
    Number.isSafeInteger(rawContentLength) &&
    rawContentLength >= 0
  ) {
    if (rawContentLength > MAX_STORAGE_OBJECT_BYTES) {
      throw storageQuotaExceeded(rawContentLength, `the upload session for '${path}'`);
    }
    return rawContentLength;
  }
  return undefined;
}

async function abortStagedUpload(ctx: HostCtx, bucket: string, uploadId: string): Promise<void> {
  try {
    const storage = getAdminStorageSandbox(ctx.sandbox, { bucket });
    const service = await getStorageService(storage);
    await service.backend.abortUpload?.(uploadId);
  } catch {
    // Best-effort cleanup of abandoned staged bytes.
  }
}

/** Configure TTL and clock overrides for upload sessions on a host context. */
export function configureUploadSessions(ctx: HostCtx, config: UploadSessionConfig | undefined): void {
  if (config === undefined) {
    sessionConfigByHost.delete(ctx);
    return;
  }
  if (config.ttlMs !== undefined && (!Number.isFinite(config.ttlMs) || config.ttlMs < 0)) {
    throw new RangeError(`Upload session TTL must be a non-negative finite number; received ${String(config.ttlMs)}.`);
  }
  sessionConfigByHost.set(ctx, { ...config });
}

/** Remove all expired upload sessions for a host and abort any staged uploads they opened. */
export function pruneExpiredUploadSessions(ctx: HostCtx, now: number = nowOf(ctx)): number {
  const sessions = uploadSessions(ctx);
  let pruned = 0;
  for (const [sessionId, session] of sessions) {
    if (session.expiresAt > now) continue;
    sessions.delete(sessionId);
    pruned += 1;
    if (session.uploadId !== undefined) {
      void abortStagedUpload(ctx, session.bucket, session.uploadId);
    }
  }
  return pruned;
}

/** Number of currently tracked upload sessions on this host (without pruning). */
export function activeUploadSessionCount(ctx: HostCtx): number {
  return uploadSessions(ctx).size;
}

/** Create a new upload session after pruning any expired sessions on this host. */
export function createUploadSession(
  ctx: HostCtx,
  input: CreateUploadSessionInput,
): { sessionId: string; token: string; expiresAt: number } {
  const expectedSize = resolveExpectedSize(input.path, input.expectedSize, input.metadata);
  const now = nowOf(ctx);
  pruneExpiredUploadSessions(ctx, now);
  const sessionId = randomUuid();
  const token = mintCapabilityToken();
  const expiresAt = now + ttlOf(ctx);
  uploadSessions(ctx).set(sessionId, {
    bucket: input.bucket,
    bucketName: input.bucketName,
    path: input.path,
    settable: input.settable,
    token,
    expiresAt,
    ...(input.downloadTokens !== undefined ? { downloadTokens: input.downloadTokens } : {}),
    ...(input.origin !== undefined ? { origin: input.origin } : {}),
    ...(expectedSize !== undefined ? { expectedSize } : {}),
    ...(input.provenance !== undefined ? { provenance: input.provenance } : {}),
  });
  return { sessionId, token, expiresAt };
}

/** What the byte route needs of an active upload session, or undefined once missing or expired. */
export function uploadSessionOf(ctx: HostCtx, sessionId: string): UploadSessionLookup | undefined {
  pruneExpiredUploadSessions(ctx);
  const session = uploadSessions(ctx).get(sessionId);
  if (session === undefined) return undefined;
  return {
    token: session.token,
    ...(session.origin !== undefined ? { origin: session.origin } : {}),
    ...(session.uploadId !== undefined ? { uploadId: session.uploadId } : {}),
    ...(session.expectedSize !== undefined ? { expectedSize: session.expectedSize } : {}),
  };
}

function sessionOf(ctx: HostCtx, sessionId: string): UploadSession {
  pruneExpiredUploadSessions(ctx);
  const session = uploadSessions(ctx).get(sessionId);
  if (session === undefined) {
    throw new FirebaseError('storage/object-not-found', `Upload session '${sessionId}' not found or has expired.`);
  }
  return session;
}

/** Begin the upload that holds a session's `size` bytes, once the first request names its size. */
export async function openUploadSession(ctx: HostCtx, sessionId: string, size: number): Promise<string> {
  const session = sessionOf(ctx, sessionId);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new FirebaseError('storage/invalid-argument', `Invalid upload size: ${String(size)}`);
  }
  if (session.expectedSize !== undefined && size !== session.expectedSize) {
    throw new FirebaseError(
      'storage/invalid-argument',
      `Upload session expects ${session.expectedSize} bytes, received ${size}.`,
    );
  }
  const begun = session.uploadId !== undefined;
  if (begun) return session.uploadId!;
  const tooLarge = size > MAX_STORAGE_OBJECT_BYTES;
  if (tooLarge) throw storageQuotaExceeded(size, `the upload session for '${session.path}'`);
  const storage = getAdminStorageSandbox(ctx.sandbox, { bucket: session.bucket });
  const service = await getStorageService(storage);
  if (!service.backend.beginUpload) {
    throw new FirebaseError('storage/unsupported', 'Current storage backend does not support chunked uploads.');
  }
  const contentType = session.settable.contentType ?? 'application/octet-stream';
  session.uploadId = await service.backend.beginUpload(
    targetOf(storage).bucket,
    session.path,
    size,
    contentType,
    session.settable.customMetadata,
  );
  return session.uploadId;
}

/** Create a session's object on the admin plane from its complete upload. */
export async function finishUploadSession(ctx: HostCtx, sessionId: string): Promise<FullMetadata> {
  const session = sessionOf(ctx, sessionId);
  const uploadId = session.uploadId;
  if (uploadId === undefined) {
    throw new FirebaseError('storage/invalid-argument', `Upload session '${sessionId}' has received no bytes.`);
  }
  const storage = bindStorageOperationContext(
    getAdminStorageSandbox(ctx.sandbox, { bucket: session.bucket }),
    session.provenance,
  );
  const service = await getStorageService(storage);
  if (!service.backend.readUpload) {
    throw new FirebaseError('storage/unsupported', 'Current storage backend does not support chunked uploads.');
  }
  const staged = await service.backend.readUpload(uploadId);
  if (session.expectedSize !== undefined && staged.size !== session.expectedSize) {
    throw new FirebaseError(
      'storage/invalid-argument',
      `Upload session expects ${session.expectedSize} bytes, received ${staged.size}.`,
    );
  }
  const result = await uploadObject(storageRef(storage, session.path), staged, session.settable, {
    ...(session.downloadTokens !== undefined ? { downloadTokens: session.downloadTokens } : {}),
  });
  uploadSessions(ctx).delete(sessionId);
  await service.backend.abortUpload?.(uploadId);
  await bestEffortFlush(ctx, 'storage.finishUpload');
  return { ...result.metadata, bucket: session.bucketName };
}
