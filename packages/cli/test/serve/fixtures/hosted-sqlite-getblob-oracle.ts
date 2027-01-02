import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { getFirestore } from 'pyric/firestore';
import { createSandboxRoot } from 'pyric/sandbox/internal';
import {
  getBlob as sandboxGetBlob,
  getBytes as sandboxGetBytes,
  getMetadata as sandboxGetMetadata,
  getStorageSandbox,
  ref as sandboxRef,
  uploadBytes as sandboxUploadBytes,
} from 'pyric/storage';
import { installStorageBackend, replaceStorageRules } from 'pyric/storage/internal';
import { createHostedPersistence } from '../../../src/serve/hosted/persistence.js';
import { createStorageByteRoute } from '../../../src/serve/hosted/storage-byte-route.js';
import { handleMessage, type HostCtx, type PortLike } from '../../../src/serve/worker/host.js';
import { uploadTokenOf } from '../../../src/serve/worker/host/storage.js';
import type { InboundMessage } from '../../../src/serve/worker/protocol.js';
import { wirePort } from '../../../src/serve/worker/client/core.js';
import type { ClientPort } from '../../../src/serve/worker/client/handles.js';
import {
  getBlob,
  getBytes,
  getMetadata,
  getStorage,
  ref,
  uploadBytes,
} from '../../../src/serve/worker/client/storage.js';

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

interface ReplaySurface {
  upload(path: string, data: Blob | Uint8Array | ArrayBuffer, contentType?: string): Promise<void>;
  contentTypeOf(path: string): Promise<string | null>;
  getBlob(path: string, cap?: number, explicitUndefined?: boolean): Promise<Blob>;
  getBytes(path: string, cap?: number): Promise<ArrayBuffer>;
}

function observation(name: string): Record<string, unknown> {
  const file = new URL(`../../../src/../../conformance/observations/storage/${name}.json`, import.meta.url);
  return (JSON.parse(readFileSync(file, 'utf8')) as { behavior: Record<string, unknown> }).behavior;
}

async function readBlobOutcome(surface: ReplaySurface, path: string, cap?: number): Promise<BlobOutcome> {
  let pending: Promise<Blob>;
  try {
    pending = cap === undefined ? surface.getBlob(path) : surface.getBlob(path, cap);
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

async function readCapArm(surface: ReplaySurface, path: string, cap?: number): Promise<CapArm> {
  const blob = await readBlobOutcome(surface, path, cap);
  const buf = cap === undefined ? await surface.getBytes(path) : await surface.getBytes(path, cap);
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

async function replayGetBlob(surface: ReplaySurface, prefix: string, produced: Record<string, unknown>): Promise<void> {
  const roundtrip = produced.roundtrip as {
    typedImage: RoundtripArm;
    typedText: RoundtripArm;
    defaultContentType: RoundtripArm;
  };
  const expectedMissing = produced.missing as BlobOutcome;
  const expectedMissingWithCap = produced.missingWithCap as BlobOutcome;
  const expectedCaps = produced.maxDownloadSize as {
    uploadedLength: number;
    storedContentType: string | null;
    unbounded: CapArm;
    zeroMax0: CapArm;
    truncatedMax6: CapArm;
    exactMax16: CapArm;
    aboveMax32: CapArm;
  };

  const imagePath = `${prefix}/item.png`;
  const imageBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  await surface.upload(imagePath, imageBytes, 'image/png');
  const imageStored = await surface.contentTypeOf(imagePath);
  const imageBlob = await readBlobOutcome(surface, imagePath);
  assert.deepEqual(
    {
      uploadedLength: imageBytes.byteLength,
      storedContentType: imageStored,
      typeMatchesMetadata: imageBlob.type === imageStored,
      blob: imageBlob,
    },
    roundtrip.typedImage,
  );

  // Under Node, Blob.type preserves exact 'text/plain' (matching Chromium).
  const textPath = `${prefix}/item.txt`;
  const textBytes = new TextEncoder().encode('hello blob');
  await surface.upload(textPath, textBytes, 'text/plain');
  const textStored = await surface.contentTypeOf(textPath);
  const textBlob = await readBlobOutcome(surface, textPath);
  assert.deepEqual(
    {
      uploadedLength: textBytes.byteLength,
      storedContentType: textStored,
      typeMatchesMetadata: textBlob.type === textStored,
      blob: textBlob,
    },
    roundtrip.typedText,
  );

  const defaultPath = `${prefix}/untyped.bin`;
  const defaultBytes = new Uint8Array([10, 20, 30, 40]);
  await surface.upload(defaultPath, defaultBytes);
  const defaultStored = await surface.contentTypeOf(defaultPath);
  const defaultBlob = await readBlobOutcome(surface, defaultPath);
  assert.deepEqual(
    {
      uploadedLength: defaultBytes.byteLength,
      storedContentType: defaultStored,
      typeMatchesMetadata: defaultBlob.type === defaultStored,
      blob: defaultBlob,
    },
    roundtrip.defaultContentType,
  );

  const untypedBlobPath = `${prefix}/from-blob.bin`;
  await surface.upload(untypedBlobPath, new Blob([new Uint8Array([1, 2, 3])]));
  assert.equal((await surface.getBlob(untypedBlobPath)).type, 'application/octet-stream');

  const missingPath = `${prefix}/nonexistent.bin`;
  for (const [actual, expected] of [
    [await readBlobOutcome(surface, missingPath), expectedMissing],
    [await readBlobOutcome(surface, missingPath, 6), expectedMissingWithCap],
  ] as const) {
    assert.equal(actual.threw, expected.threw);
    assert.equal(actual.threwSynchronously, expected.threwSynchronously);
    assert.equal(actual.code, expected.code);
    assert.equal(actual.isBlob, expected.isBlob);
    assert.equal(actual.size, expected.size);
    assert.equal(actual.type, expected.type);
    assert.equal(actual.bytes, expected.bytes);
  }

  const capPath = `${prefix}/payload.bin`;
  const capBytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  await surface.upload(capPath, capBytes, 'application/octet-stream');
  assert.equal(capBytes.byteLength, expectedCaps.uploadedLength);
  assert.equal(await surface.contentTypeOf(capPath), expectedCaps.storedContentType);
  assert.deepEqual(await readCapArm(surface, capPath), expectedCaps.unbounded);
  assert.deepEqual(await readCapArm(surface, capPath, 0), expectedCaps.zeroMax0);
  assert.deepEqual(await readCapArm(surface, capPath, 6), expectedCaps.truncatedMax6);
  assert.deepEqual(await readCapArm(surface, capPath, 16), expectedCaps.exactMax16);
  assert.deepEqual(await readCapArm(surface, capPath, 32), expectedCaps.aboveMax32);

  const explicitUndefined = await surface.getBlob(capPath, undefined, true);
  assert.equal(explicitUndefined.size, 16);
  assert.equal(explicitUndefined.type, 'application/octet-stream');
}

const rawRootArg = process.argv[2] ?? '.';
const SESSION = 'session-token-getblob-oracle';

const persistence = await createHostedPersistence(join(rawRootArg, 'project'));
const sandbox = createSandboxRoot({ mutations: 100, spans: 100 });
installStorageBackend(sandbox, persistence.storage);
await replaceStorageRules(sandbox, `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /pyric_oracle/{rest=**} { allow read, write: if true; }
  }
}`);

const ctx: HostCtx = {
  sandbox,
  db: getFirestore(sandbox),
  instanceId: 'getblob-oracle',
  subs: new Map(),
  storageByteRoute: true,
};
const route = createStorageByteRoute({
  storage: persistence.storage,
  sessionToken: SESSION,
  uploadToken: (id) => uploadTokenOf(ctx, id),
});
const server = createServer((request, response) => {
  const parsedUrl = new URL(request.url ?? '/', 'http://localhost');
  void route(request, response, parsedUrl).then((handled) => {
    if (!handled) {
      response.writeHead(404).end();
    }
  });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert.ok(address && typeof address === 'object');
const base = `http://127.0.0.1:${address.port}`;

let clientPort: ClientPort;
const hostPort: PortLike = {
  postMessage(message: unknown) {
    queueMicrotask(() => clientPort.onmessage?.(new MessageEvent('message', { data: message })));
  },
};
clientPort = {
  onmessage: null,
  start() {},
  close() {},
  postMessage(message: unknown) {
    void handleMessage(ctx, hostPort, message as InboundMessage);
  },
  byteRoute: { baseUrl: base, sessionToken: async () => SESSION },
};
wirePort(clientPort);
const hostedStorage = getStorage({ __kind: 'client-db', port: clientPort } as never);
const directStorage = getStorageSandbox(sandbox);

try {
  const produced = observation('storage-getblob-roundtrip-and-cap');

  // 1. Hosted HTTP byte route + worker client under Node.
  await replayGetBlob(
    {
      async upload(path, data, contentType) {
        const target = ref(hostedStorage, path);
        if (contentType === undefined) {
          await uploadBytes(target, data);
        } else {
          await uploadBytes(target, data, { contentType });
        }
      },
      async contentTypeOf(path) {
        return (await getMetadata(ref(hostedStorage, path))).contentType ?? null;
      },
      getBlob(path, cap, explicitUndefined) {
        const target = ref(hostedStorage, path);
        if (explicitUndefined) return getBlob(target, undefined);
        return cap === undefined ? getBlob(target) : getBlob(target, cap);
      },
      getBytes(path, cap) {
        const target = ref(hostedStorage, path);
        return cap === undefined ? getBytes(target) : getBytes(target, cap);
      },
    },
    'pyric_oracle/hosted/getblob',
    produced,
  );

  // 2. Direct pyric/storage under Node (exercises native Blob.slice clearing .type and exact text/plain).
  await replayGetBlob(
    {
      async upload(path, data, contentType) {
        const target = sandboxRef(directStorage, path);
        if (contentType === undefined) {
          await sandboxUploadBytes(target, data);
        } else {
          await sandboxUploadBytes(target, data, { contentType });
        }
      },
      async contentTypeOf(path) {
        return (await sandboxGetMetadata(sandboxRef(directStorage, path))).contentType ?? null;
      },
      getBlob(path, cap, explicitUndefined) {
        const target = sandboxRef(directStorage, path);
        if (explicitUndefined) return sandboxGetBlob(target, undefined);
        return cap === undefined ? sandboxGetBlob(target) : sandboxGetBlob(target, cap);
      },
      getBytes(path, cap) {
        const target = sandboxRef(directStorage, path);
        return cap === undefined ? sandboxGetBytes(target) : sandboxGetBytes(target, cap);
      },
    },
    'pyric_oracle/direct/getblob',
    produced,
  );
} finally {
  server.close();
  sandbox.dispose();
  persistence.close();
}

console.log('GetBlob oracle replay passed');
