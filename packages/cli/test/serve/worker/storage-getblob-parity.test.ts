/**
 * Served-entry + SharedWorker conformance for `getBlob`
 * (`storage#58, #59, #60`, `storage-getblob-roundtrip-and-cap`).
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { deleteApp } from 'pyric/app';
import { createAppForSandbox } from 'pyric/app/internal';
import { handleMessage, type PortLike } from '../../../src/serve/worker/host.js';
import type { InboundMessage, OutboundMessage } from '../../../src/serve/worker/protocol.js';
import { type FakePort, makeHostCtx, portPair } from './integration-support.js';

interface BlobOutcome {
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

interface BytesOutcome {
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

interface RoundtripArm {
  uploadedLength: number;
  storedContentType: string | null;
  typeMatchesMetadata: boolean;
  blob: BlobOutcome;
}

interface CapArm {
  blob: BlobOutcome;
  getBytes: BytesOutcome;
  bytesMatchGetBytes: boolean;
}

function loadBehavior(name: string): Record<string, unknown> {
  const fileUrl = new URL(
    `../../../../conformance/observations/storage/${name}.json`,
    import.meta.url,
  );
  const parsed = JSON.parse(readFileSync(fileUrl, 'utf8')) as {
    behavior: Record<string, unknown>;
  };
  return parsed.behavior;
}

let appSeq = 0;

describe('served entry + SharedWorker getBlob parity (storage#58, #59, #60)', () => {
  let restoreSharedWorker: () => void = () => {};

  beforeEach(() => {
    const previous = (globalThis as { SharedWorker?: unknown }).SharedWorker;
    restoreSharedWorker = () => {
      (globalThis as { SharedWorker?: unknown }).SharedWorker = previous;
    };
  });

  afterEach(() => {
    restoreSharedWorker();
  });

  async function setupServedStorage() {
    const ctx = await makeHostCtx();

    (globalThis as { SharedWorker?: unknown }).SharedWorker = class {
      port: FakePort;
      addEventListener() {}
      constructor(_url: unknown, _opts: unknown) {
        const { a: clientPort, b: hostPort } = portPair();
        const hostPortLike: PortLike = {
          postMessage: (message: OutboundMessage) => hostPort.postMessage(message),
        };
        hostPort.onmessage = (event) => {
          void handleMessage(ctx, hostPortLike, event.data as InboundMessage);
        };
        this.port = clientPort;
      }
    };

    const served = await import('../../../src/serve/entries/storage.js');
    const app = createAppForSandbox(
      ctx.sandbox,
      { projectId: 'demo-storage', storageBucket: 'buckets-default' },
      `served-getblob-${++appSeq}`,
    );
    const storage = served.getStorage(app);

    return {
      ctx,
      served,
      storage,
      cleanup: async () => {
        await deleteApp(app);
        ctx.sandbox.dispose();
      },
    };
  }

  test('storage#58, #59, #60: replays storage-getblob-roundtrip-and-cap over SharedWorker and host storage.getBlob', async () => {
    const obs = loadBehavior('storage-getblob-roundtrip-and-cap');
    const roundtrip = obs.roundtrip as {
      typedImage: RoundtripArm;
      typedText: RoundtripArm;
      defaultContentType: RoundtripArm;
    };
    const expectedMissing = obs.missing as BlobOutcome;
    const expectedMissingWithCap = obs.missingWithCap as BlobOutcome;
    const expectedCaps = obs.maxDownloadSize as {
      uploadedLength: number;
      storedContentType: string | null;
      unbounded: CapArm;
      zeroMax0: CapArm;
      truncatedMax6: CapArm;
      exactMax16: CapArm;
      aboveMax32: CapArm;
    };

    const session = await setupServedStorage();
    const { served, storage } = session;

    async function readBlob(path: string, cap?: number): Promise<BlobOutcome> {
      const target = served.ref(storage, path);
      let pending: Promise<Blob>;
      try {
        pending = cap === undefined ? served.getBlob(target) : served.getBlob(target, cap);
      } catch (err) {
        const record = err as { code?: unknown; name?: unknown; message?: unknown };
        return {
          threw: true,
          threwSynchronously: true,
          code: typeof record.code === 'string' ? record.code : null,
          errorName: typeof record.name === 'string' ? record.name : null,
          isFirebaseError: record.name === 'FirebaseError',
          message: typeof record.message === 'string' ? record.message : null,
          isBlob: false,
          size: null,
          type: null,
          bytes: null,
        };
      }
      try {
        const blob = await pending;
        return {
          threw: false,
          threwSynchronously: false,
          code: null,
          errorName: null,
          isFirebaseError: false,
          message: null,
          isBlob: blob instanceof Blob,
          size: blob.size,
          type: blob.type,
          bytes: [...new Uint8Array(await blob.arrayBuffer())],
        };
      } catch (err) {
        const record = err as { code?: unknown; name?: unknown; message?: unknown };
        return {
          threw: true,
          threwSynchronously: false,
          code: typeof record.code === 'string' ? record.code : null,
          errorName: typeof record.name === 'string' ? record.name : null,
          isFirebaseError: record.name === 'FirebaseError',
          message: typeof record.message === 'string' ? record.message : null,
          isBlob: false,
          size: null,
          type: null,
          bytes: null,
        };
      }
    }

    async function readCapArm(path: string, cap?: number): Promise<CapArm> {
      const target = served.ref(storage, path);
      const blob = await readBlob(path, cap);
      const buf = cap === undefined ? await served.getBytes(target) : await served.getBytes(target, cap);
      const bytesOutcome: BytesOutcome = {
        threw: false,
        threwSynchronously: false,
        code: null,
        errorName: null,
        isFirebaseError: false,
        message: null,
        isArrayBuffer: buf instanceof ArrayBuffer,
        byteLength: buf.byteLength,
        bytes: [...new Uint8Array(buf)],
      };
      const bytesMatchGetBytes =
        !blob.threw &&
        blob.bytes !== null &&
        blob.size === bytesOutcome.byteLength &&
        blob.bytes.length === bytesOutcome.bytes!.length &&
        blob.bytes.every((value, index) => value === bytesOutcome.bytes![index]);
      return { blob, getBytes: bytesOutcome, bytesMatchGetBytes };
    }

    try {
      const imageBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      await served.uploadBytes(served.ref(storage, 'getblob/item.png'), imageBytes, {
        contentType: 'image/png',
      });
      const imageMeta = await served.getMetadata(served.ref(storage, 'getblob/item.png'));
      const imageBlob = await readBlob('getblob/item.png');
      expect({
        uploadedLength: imageBytes.byteLength,
        storedContentType: imageMeta.contentType ?? null,
        typeMatchesMetadata: imageBlob.type === imageMeta.contentType,
        blob: imageBlob,
      }).toEqual(roundtrip.typedImage);

      const textBytes = new TextEncoder().encode('hello blob');
      await served.uploadBytes(served.ref(storage, 'getblob/item.txt'), textBytes, {
        contentType: 'text/plain',
      });
      const textMeta = await served.getMetadata(served.ref(storage, 'getblob/item.txt'));
      const textBlob = await readBlob('getblob/item.txt');
      // Bun normalizes 'text/plain' to 'text/plain;charset=utf-8' in new Blob().
      const expectedTextType = new Blob([textBytes], {
        type: roundtrip.typedText.blob.type ?? '',
      }).type;
      expect(textMeta.contentType ?? null).toBe(roundtrip.typedText.storedContentType);
      expect(textBlob).toEqual({
        ...roundtrip.typedText.blob,
        type: expectedTextType,
      });

      const defaultBytes = new Uint8Array([10, 20, 30, 40]);
      await served.uploadBytes(served.ref(storage, 'getblob/untyped.bin'), defaultBytes);
      const defaultMeta = await served.getMetadata(served.ref(storage, 'getblob/untyped.bin'));
      const defaultBlob = await readBlob('getblob/untyped.bin');
      expect({
        uploadedLength: defaultBytes.byteLength,
        storedContentType: defaultMeta.contentType ?? null,
        typeMatchesMetadata: defaultBlob.type === defaultMeta.contentType,
        blob: defaultBlob,
      }).toEqual(roundtrip.defaultContentType);

      // MessagePort-only host `storage.getBlob` op also carries the default MIME type.
      const hostReplies: OutboundMessage[] = [];
      await handleMessage(
        session.ctx,
        { postMessage: (message) => hostReplies.push(message) },
        { t: 'op', id: 'direct-getblob-1', method: 'storage.getBlob', path: 'getblob/untyped.bin' },
      );
      const hostReply = hostReplies[0] as { t: string; ok?: boolean; value?: Blob } | undefined;
      expect(hostReply?.t).toBe('res');
      expect(hostReply?.ok).toBe(true);
      expect(hostReply?.value).toBeInstanceOf(Blob);
      expect(hostReply?.value?.type).toBe('application/octet-stream');
      expect(hostReply?.value?.size).toBe(4);

      // Missing-path reads reject asynchronously (unbounded and capped).
      for (const [actual, expected] of [
        [await readBlob('getblob/nonexistent.bin'), expectedMissing],
        [await readBlob('getblob/nonexistent.bin', 6), expectedMissingWithCap],
      ] as const) {
        expect(actual.threw).toBe(expected.threw);
        expect(actual.threwSynchronously).toBe(expected.threwSynchronously);
        expect(actual.code).toBe(expected.code);
        expect(actual.isBlob).toBe(expected.isBlob);
        expect(actual.size).toBe(expected.size);
        expect(actual.type).toBe(expected.type);
        expect(actual.bytes).toBe(expected.bytes);
      }

      // Capped reads clear Blob.type for 0, under, exact, and above size.
      const capBytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
      await served.uploadBytes(served.ref(storage, 'getblob/payload.bin'), capBytes, {
        contentType: 'application/octet-stream',
      });
      const capMeta = await served.getMetadata(served.ref(storage, 'getblob/payload.bin'));
      expect(capBytes.byteLength).toBe(expectedCaps.uploadedLength);
      expect(capMeta.contentType ?? null).toBe(expectedCaps.storedContentType);
      expect(await readCapArm('getblob/payload.bin')).toEqual(expectedCaps.unbounded);
      expect(await readCapArm('getblob/payload.bin', 0)).toEqual(expectedCaps.zeroMax0);
      expect(await readCapArm('getblob/payload.bin', 6)).toEqual(expectedCaps.truncatedMax6);
      expect(await readCapArm('getblob/payload.bin', 16)).toEqual(expectedCaps.exactMax16);
      expect(await readCapArm('getblob/payload.bin', 32)).toEqual(expectedCaps.aboveMax32);

      // Explicit undefined remains unbounded and preserves Blob.type.
      const explicitUndefined = await served.getBlob(
        served.ref(storage, 'getblob/payload.bin'),
        undefined,
      );
      expect(explicitUndefined.size).toBe(16);
      expect(explicitUndefined.type).toBe('application/octet-stream');

      // Untyped Blob upload also defaults to application/octet-stream.
      const untypedBlobRef = served.ref(storage, 'getblob/from-blob.bin');
      await served.uploadBytes(untypedBlobRef, new Blob([new Uint8Array([9, 8])]));
      expect((await served.getBlob(untypedBlobRef)).type).toBe('application/octet-stream');
    } finally {
      await session.cleanup();
    }
  });
});
