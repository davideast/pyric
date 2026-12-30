// Host upload session lifecycle tests: expectedSize enforcement from
// `storage.createUploadSession`, bounded 7-day default TTL, clock/TTL injection,
// pruning on creation and lookup (aborting abandoned staged uploads), and
// inbound argument validation for `expectedSize`.

import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'bun:test';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { getFirestore } from 'pyric/firestore';
import { initializeSandbox } from 'pyric/sandbox';
import { getClock } from 'pyric/sandbox/internal';
import { getStorageSandbox } from 'pyric/storage';
import { getAdminStorageSandbox, getStorageService } from 'pyric/storage/internal';

import { createStorageByteRoute } from '../../../src/serve/hosted/storage-byte-route.js';
import { UploadOffsetError, type UploadProgress } from '../../../src/serve/hosted/persistence/storage.js';
import { handleMessage, type HostCtx, type PortLike } from '../../../src/serve/worker/host.js';
import {
  activeUploadSessionCount,
  configureUploadSessions,
  DEFAULT_UPLOAD_SESSION_TTL_MS,
  finishUploadSession,
  openUploadSession,
  pruneExpiredUploadSessions,
  uploadSessionOf,
} from '../../../src/serve/worker/host/upload-sessions.js';
import { assertOperationArguments } from '../../../src/serve/worker/inbound-validation/operation-arguments.js';
import {
  MAX_STORAGE_OBJECT_BYTES,
  type InboundMessage,
  type OutboundMessage,
} from '../../../src/serve/worker/protocol.js';

const ORIGIN = 'http://localhost:5173';
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

let seq = 0;

interface SessionHostHarness {
  ctx: HostCtx;
  base: string;
  abortedUploads: string[];
  createSession: (fields: Record<string, unknown>) => Promise<{ uploadUrl: string }>;
  readObject: (path: string, bucket?: string) => Promise<{ bytes: Uint8Array; contentType?: string; customMetadata?: Record<string, string> } | undefined>;
}

async function makeSessionHost(): Promise<SessionHostHarness> {
  const sandbox = initializeSandbox();
  getStorageSandbox(sandbox, {
    dbName: `pyric-upload-sessions-${++seq}-${Math.random().toString(36).slice(2, 8)}`,
  });
  const ctx: HostCtx = {
    db: getFirestore(sandbox),
    sandbox,
    instanceId: `upload-sessions-test-${seq}`,
    subs: new Map(),
    storageByteRoute: true,
  };

  // In-memory staged upload tracking mirroring SQLite persistence's staging API.
  const staged = new Map<string, { size: number; bytes: number[]; contentType: string }>();
  const abortedUploads: string[] = [];

  const adminStorage = getAdminStorageSandbox(sandbox);
  const service = await getStorageService(adminStorage);
  let stageSeq = 0;
  service.backend.beginUpload = async (_bucket, _path, size, mime) => {
    const id = `staged-${++stageSeq}`;
    staged.set(id, { size, bytes: [], contentType: mime ?? 'application/octet-stream' });
    return id;
  };
  service.backend.readUpload = async (uploadId) => {
    const entry = staged.get(uploadId);
    if (entry === undefined) throw new Error(`Missing staged upload ${uploadId}`);
    return new Blob([Uint8Array.from(entry.bytes)], { type: entry.contentType });
  };
  service.backend.abortUpload = async (uploadId) => {
    abortedUploads.push(uploadId);
    staged.delete(uploadId);
  };

  const progressOf = (uploadId: string): UploadProgress | undefined => {
    const entry = staged.get(uploadId);
    return entry ? { received: entry.bytes.length, size: entry.size } : undefined;
  };

  const route = createStorageByteRoute({
    sessionToken: undefined,
    uploadToken: () => undefined,
    storage: {
      async objectFile() {
        return undefined;
      },
      async uploadProgress(uploadId) {
        return progressOf(uploadId);
      },
      async appendUpload(uploadId, offset, bytes) {
        const entry = staged.get(uploadId);
        if (entry === undefined) throw new Error(`Missing staged upload ${uploadId}`);
        if (offset !== entry.bytes.length) throw new UploadOffsetError(entry.bytes.length);
        if (entry.bytes.length + bytes.byteLength > entry.size) {
          throw new Error('Upload exceeded declared size');
        }
        entry.bytes.push(...bytes);
        return { received: entry.bytes.length, size: entry.size };
      },
    },
    sessions: {
      get: (sessionId) => uploadSessionOf(ctx, sessionId),
      open: (sessionId, size) => openUploadSession(ctx, sessionId, size),
      finish: (sessionId) => finishUploadSession(ctx, sessionId),
    },
  });

  const server = createServer((req, res) => {
    void route(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'));
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}`;

  let opSeq = 0;
  async function createSession(fields: Record<string, unknown>): Promise<{ uploadUrl: string }> {
    const id = `op-${++opSeq}`;
    let response: OutboundMessage | undefined;
    const port: PortLike = {
      postMessage(msg: OutboundMessage) {
        if (msg.t === 'res' && msg.id === id) response = msg;
      },
    };
    const msg = {
      t: 'op',
      id,
      method: 'storage.createUploadSession',
      actAs: { mode: 'admin' },
      ...fields,
    } as unknown as InboundMessage;
    await handleMessage(ctx, port, msg);
    if (response === undefined || response.t !== 'res') {
      throw new Error('No response from worker host');
    }
    if (!response.ok) {
      const err = new Error(response.error.message) as Error & { code?: string };
      err.code = response.error.code;
      throw err;
    }
    return response.value as { uploadUrl: string };
  }

  async function readObject(path: string, bucket?: string) {
    const obj = await service.backend.getObject(path, bucket);
    if (obj === undefined) return undefined;
    return {
      bytes: new Uint8Array(await obj.blob.arrayBuffer()),
      contentType: obj.metadata.contentType,
      customMetadata: obj.metadata.customMetadata,
    };
  }

  return { ctx, base, abortedUploads, createSession, readObject };
}

describe('worker host storage upload sessions (expectedSize + TTL)', () => {
  it('enforces expectedSize over HTTP PUT and Content-Range, preserving CORS and committing exact bytes', async () => {
    const h = await makeSessionHost();
    const { uploadUrl } = await h.createSession({
      path: 'uploads/item-1.bin',
      contentType: 'application/octet-stream',
      metadata: { customMetadata: { owner: 'u1' } },
      expectedSize: 8,
      origin: ORIGIN,
    });
    const fullUrl = new URL(uploadUrl, h.base).href;

    const mismatch = await fetch(fullUrl, {
      method: 'PUT',
      headers: { origin: ORIGIN },
      body: new Uint8Array(16).fill(0x2a),
    });
    expect(mismatch.status).toBe(400);
    expect(mismatch.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(await h.readObject('uploads/item-1.bin')).toBeUndefined();

    const wrongRange = await fetch(fullUrl, {
      method: 'PUT',
      headers: { origin: ORIGIN, 'content-range': 'bytes 0-3/12' },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(wrongRange.status).toBe(400);
    expect(wrongRange.headers.get('access-control-allow-origin')).toBe(ORIGIN);

    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const ok = await fetch(fullUrl, {
      method: 'PUT',
      headers: { origin: ORIGIN },
      body: payload,
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('access-control-allow-origin')).toBe(ORIGIN);

    const stored = await h.readObject('uploads/item-1.bin');
    expect(stored).toBeDefined();
    expect([...stored!.bytes]).toEqual([...payload]);
    expect(stored!.contentType).toBe('application/octet-stream');
    expect(stored!.customMetadata).toEqual({ owner: 'u1' });
    expect(activeUploadSessionCount(h.ctx)).toBe(0);
  });

  it('also reads metadata.contentLength directly on wire storage.createUploadSession and keeps flexible sizing when absent', async () => {
    const h = await makeSessionHost();
    const bounded = await h.createSession({
      path: 'uploads/from-meta.bin',
      metadata: { contentType: 'text/plain', contentLength: 5 },
    });
    const boundedUrl = new URL(bounded.uploadUrl, h.base).href;
    expect((await fetch(boundedUrl, { method: 'PUT', body: 'too-long' })).status).toBe(400);
    expect((await fetch(boundedUrl, { method: 'PUT', body: 'hello' })).status).toBe(200);

    const flexible = await h.createSession({
      path: 'uploads/flexible.bin',
      metadata: { contentType: 'text/plain' },
    });
    const flexUrl = new URL(flexible.uploadUrl, h.base).href;
    expect((await fetch(flexUrl, { method: 'PUT', body: 'any length works' })).status).toBe(200);
    expect(new TextDecoder().decode((await h.readObject('uploads/flexible.bin'))!.bytes)).toBe('any length works');
  });

  it('expires sessions after the default 7-day TTL via the sandbox clock', async () => {
    const h = await makeSessionHost();
    const clock = getClock(h.ctx.sandbox);
    clock.set(1_700_000_000_000);

    const { uploadUrl } = await h.createSession({ path: 'uploads/ttl-default.bin' });
    const fullUrl = new URL(uploadUrl, h.base).href;
    const sessionId = new URL(fullUrl).searchParams.get('upload_id')!;

    // Still active 1 ms before expiry (even when sandbox clock is pinned in the past).
    clock.set(1_700_000_000_000 + DEFAULT_UPLOAD_SESSION_TTL_MS - 1);
    expect(uploadSessionOf(h.ctx, sessionId)).toBeDefined();
    const stillOpen = await fetch(fullUrl, {
      method: 'PUT',
      headers: { 'content-range': 'bytes */*' },
    });
    expect(stillOpen.status).toBe(308);

    // Expired at exact TTL boundary; lookup prunes it and HTTP PUT returns 404.
    clock.set(1_700_000_000_000 + DEFAULT_UPLOAD_SESSION_TTL_MS);
    const res = await fetch(fullUrl, { method: 'PUT', body: 'late' });
    expect(res.status).toBe(404);
    expect(activeUploadSessionCount(h.ctx)).toBe(0);
    expect(await h.readObject('uploads/ttl-default.bin')).toBeUndefined();
  });

  it('prunes expired sessions on creation and lookup with custom TTL/clock and aborts staged uploads', async () => {
    const h = await makeSessionHost();
    let fakeNow = 50_000;
    configureUploadSessions(h.ctx, { ttlMs: 1_000, now: () => fakeNow });

    const first = await h.createSession({ path: 'uploads/abandoned.bin', expectedSize: 8 });
    const firstUrl = new URL(first.uploadUrl, h.base).href;
    // Upload partial slice so a staged backend upload is opened.
    const partial = await fetch(firstUrl, {
      method: 'PUT',
      headers: { 'content-range': 'bytes 0-3/8' },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(partial.status).toBe(308);
    expect(activeUploadSessionCount(h.ctx)).toBe(1);

    // Advance past TTL and create a fresh session: creation prunes the abandoned session and aborts its staged file.
    fakeNow = 51_000;
    const second = await h.createSession({ path: 'uploads/fresh.bin', expectedSize: 4 });
    expect(activeUploadSessionCount(h.ctx)).toBe(1);
    await Promise.resolve();
    expect(h.abortedUploads).toHaveLength(1);

    // Old session URL is now rejected with 404; new session still works.
    const staleRes = await fetch(firstUrl, {
      method: 'PUT',
      headers: { 'content-range': 'bytes 4-7/8' },
      body: new Uint8Array([5, 6, 7, 8]),
    });
    expect(staleRes.status).toBe(404);

    const freshRes = await fetch(new URL(second.uploadUrl, h.base).href, {
      method: 'PUT',
      body: new Uint8Array([9, 8, 7, 6]),
    });
    expect(freshRes.status).toBe(200);
    expect(pruneExpiredUploadSessions(h.ctx)).toBe(0);
    configureUploadSessions(h.ctx, undefined);
  });

  it('rejects invalid expectedSize on storage.createUploadSession and inbound argument validation', async () => {
    const h = await makeSessionHost();
    await expect(
      h.createSession({ path: 'uploads/neg.bin', expectedSize: -1 }),
    ).rejects.toThrow(/Invalid expected upload size/);
    await expect(
      h.createSession({ path: 'uploads/frac.bin', expectedSize: 1.5 }),
    ).rejects.toThrow(/Invalid expected upload size/);
    await expect(
      h.createSession({ path: 'uploads/huge.bin', expectedSize: MAX_STORAGE_OBJECT_BYTES + 1 }),
    ).rejects.toThrow(/512 MiB/);

    expect(() =>
      assertOperationArguments({
        method: 'storage.createUploadSession',
        path: 'uploads/ok.bin',
        expectedSize: 1024,
      }),
    ).not.toThrow();
    expect(() =>
      assertOperationArguments({
        method: 'storage.createUploadSession',
        path: 'uploads/bad.bin',
        expectedSize: '1024',
      }),
    ).toThrow(/expectedSize/);
    expect(() =>
      assertOperationArguments({
        method: 'storage.createUploadSession',
        path: 'uploads/inf.bin',
        expectedSize: Number.POSITIVE_INFINITY,
      }),
    ).toThrow(/expectedSize/);
  });
});
