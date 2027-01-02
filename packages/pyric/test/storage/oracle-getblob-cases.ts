/**
 * Oracle conformance replay cases for `getBlob` (`storage#58, #59, #60`):
 *   - `storage-getblob-roundtrip-and-cap` (`storage#58, #59, #60`)
 */
import { expect, it } from 'bun:test';
import {
  getBlob,
  getBytes,
  getMetadata,
  ref,
  uploadBytes,
  type FirebaseStorage,
  type StorageReference,
} from '../../src/storage/index.js';
import { restoreStorageState, seedStorageObject } from '../../src/storage/internal.js';

export interface OracleGetBlobSuiteContext {
  load: (name: string) => Record<string, unknown>;
  freshStorage: (label: string, rules?: string) => FirebaseStorage;
}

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

async function readBlobOutcome(target: StorageReference, cap?: number): Promise<BlobOutcome> {
  let pending: Promise<Blob>;
  try {
    pending = cap === undefined ? getBlob(target) : getBlob(target, cap);
  } catch (err) {
    const record = err as { code?: unknown; name?: unknown; message?: unknown };
    return {
      threw: true,
      threwSynchronously: true,
      code: typeof record.code === 'string' ? record.code : null,
      errorName: typeof record.name === 'string' ? record.name : null,
      isFirebaseError: false,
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
      isFirebaseError: false,
      message: typeof record.message === 'string' ? record.message : null,
      isBlob: false,
      size: null,
      type: null,
      bytes: null,
    };
  }
}

async function readBytesOutcome(target: StorageReference, cap?: number): Promise<BytesOutcome> {
  const buf = cap === undefined ? await getBytes(target) : await getBytes(target, cap);
  return {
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
}

async function readCapArm(target: StorageReference, cap?: number): Promise<CapArm> {
  const blob = await readBlobOutcome(target, cap);
  const bytesOutcome = await readBytesOutcome(target, cap);
  const bytesMatchGetBytes =
    !blob.threw &&
    blob.bytes !== null &&
    bytesOutcome.bytes !== null &&
    blob.size === bytesOutcome.byteLength &&
    blob.bytes.length === bytesOutcome.bytes.length &&
    blob.bytes.every((value, index) => value === bytesOutcome.bytes![index]);
  return { blob, getBytes: bytesOutcome, bytesMatchGetBytes };
}

export function registerOracleGetBlobSuite({
  load,
  freshStorage,
}: OracleGetBlobSuiteContext): void {
  it('storage#58, #59, #60: storage-getblob-roundtrip-and-cap matches Blob.type, missing-path errors, and capped reads', async () => {
    const obs = load('storage-getblob-roundtrip-and-cap.json');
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

    const storage = freshStorage('getblob-roundtrip-and-cap');

    // storage#58: round-trip typedImage, typedText, and omitted contentType
    const imageBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const imageRef = ref(storage, 'pyric_oracle/run/getblob/item.png');
    await uploadBytes(imageRef, imageBytes, { contentType: 'image/png' });
    const imageMeta = await getMetadata(imageRef);
    const imageBlob = await readBlobOutcome(imageRef);
    expect({
      uploadedLength: imageBytes.byteLength,
      storedContentType: imageMeta.contentType ?? null,
      typeMatchesMetadata: imageBlob.type === imageMeta.contentType,
      blob: imageBlob,
    }).toEqual(roundtrip.typedImage);

    const textBytes = new TextEncoder().encode('hello blob');
    const textRef = ref(storage, 'pyric_oracle/run/getblob/item.txt');
    await uploadBytes(textRef, textBytes, { contentType: 'text/plain' });
    const textMeta = await getMetadata(textRef);
    const textBlob = await readBlobOutcome(textRef);
    // Bun's Blob constructor normalizes 'text/plain' to 'text/plain;charset=utf-8'
    // (same runtime quirk noted in reference.test.ts). Node (hosted-sqlite.test.ts)
    // and Chromium (test/apps/storage-getblob-roundtrip) assert exact 'text/plain'.
    const expectedTextBlobType = new Blob([textBytes], {
      type: roundtrip.typedText.blob.type ?? '',
    }).type;
    expect(roundtrip.typedText.typeMatchesMetadata).toBe(true);
    expect(roundtrip.typedText.blob.type).toBe('text/plain');
    expect(textBytes.byteLength).toBe(roundtrip.typedText.uploadedLength);
    expect(textMeta.contentType ?? null).toBe(roundtrip.typedText.storedContentType);
    expect(textBlob).toEqual({
      ...roundtrip.typedText.blob,
      type: expectedTextBlobType,
    });

    const defaultBytes = new Uint8Array([10, 20, 30, 40]);
    const defaultRef = ref(storage, 'pyric_oracle/run/getblob/untyped.bin');
    await uploadBytes(defaultRef, defaultBytes);
    const defaultMeta = await getMetadata(defaultRef);
    const defaultBlob = await readBlobOutcome(defaultRef);
    expect({
      uploadedLength: defaultBytes.byteLength,
      storedContentType: defaultMeta.contentType ?? null,
      typeMatchesMetadata: defaultBlob.type === defaultMeta.contentType,
      blob: defaultBlob,
    }).toEqual(roundtrip.defaultContentType);

    // storage#59: missing-path rejection (unbounded and capped).
    // Note: pyric/storage throws StorageError (plain Error subclass, storage#105)
    // rather than FirebaseError, while matching async rejection and `.code`.
    const missingRef = ref(storage, 'pyric_oracle/run/getblob/nonexistent.bin');
    const missingCases: Array<[BlobOutcome, BlobOutcome]> = [
      [await readBlobOutcome(missingRef), expectedMissing],
      [await readBlobOutcome(missingRef, 6), expectedMissingWithCap],
    ];
    for (const [actual, expected] of missingCases) {
      expect(expected.errorName).toBe('FirebaseError');
      expect(expected.isFirebaseError).toBe(true);
      expect(expected.message).toContain('pyric_oracle/<runId>/getblob/nonexistent.bin');
      expect(actual.threw).toBe(expected.threw);
      expect(actual.threwSynchronously).toBe(expected.threwSynchronously);
      expect(actual.code).toBe(expected.code);
      expect(actual.errorName).toBe('StorageError');
      expect(actual.message).toContain('pyric_oracle/run/getblob/nonexistent.bin');
      expect(actual.isBlob).toBe(expected.isBlob);
      expect(actual.size).toBe(expected.size);
      expect(actual.type).toBe(expected.type);
      expect(actual.bytes).toBe(expected.bytes);
    }

    // storage#60: maxDownloadSize (unbounded, 0, 6, 16, 32) vs getBytes
    const capBytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    const capRef = ref(storage, 'pyric_oracle/run/getblob/payload.bin');
    await uploadBytes(capRef, capBytes, { contentType: 'application/octet-stream' });
    const capMeta = await getMetadata(capRef);
    expect(capBytes.byteLength).toBe(expectedCaps.uploadedLength);
    expect(capMeta.contentType ?? null).toBe(expectedCaps.storedContentType);
    expect(await readCapArm(capRef)).toEqual(expectedCaps.unbounded);
    expect(await readCapArm(capRef, 0)).toEqual(expectedCaps.zeroMax0);
    expect(await readCapArm(capRef, 6)).toEqual(expectedCaps.truncatedMax6);
    expect(await readCapArm(capRef, 16)).toEqual(expectedCaps.exactMax16);
    expect(await readCapArm(capRef, 32)).toEqual(expectedCaps.aboveMax32);

    // Explicit undefined stays unbounded and retains Blob.type.
    const explicitUndefined = await getBlob(capRef, undefined);
    expect(explicitUndefined.size).toBe(16);
    expect(explicitUndefined.type).toBe('application/octet-stream');

    // Capped read on text/plain and empty typed objects also clears Blob.type.
    const cappedText = await getBlob(textRef, 5);
    expect(cappedText.size).toBe(5);
    expect(cappedText.type).toBe('');

    const emptyRef = ref(storage, 'pyric_oracle/run/getblob/empty.png');
    await uploadBytes(emptyRef, new Uint8Array([]), { contentType: 'image/png' });
    const cappedEmpty = await getBlob(emptyRef, 0);
    expect(cappedEmpty.size).toBe(0);
    expect(cappedEmpty.type).toBe('');

    // Untyped Blob, ArrayBuffer, empty contentType hint, seeded object, and
    // legacy restored record with blobType '' all default to application/octet-stream.
    const untypedBlobRef = ref(storage, 'pyric_oracle/run/getblob/from-blob.bin');
    await uploadBytes(untypedBlobRef, new Blob([new Uint8Array([1, 2])]));
    expect((await getBlob(untypedBlobRef)).type).toBe('application/octet-stream');

    const arrayBufferRef = ref(storage, 'pyric_oracle/run/getblob/from-ab.bin');
    await uploadBytes(arrayBufferRef, new Uint8Array([3, 4]).buffer);
    expect((await getBlob(arrayBufferRef)).type).toBe('application/octet-stream');

    const emptyHintRef = ref(storage, 'pyric_oracle/run/getblob/empty-hint.bin');
    await uploadBytes(emptyHintRef, new Uint8Array([5, 6]), { contentType: '' });
    expect((await getBlob(emptyHintRef)).type).toBe('application/octet-stream');

    await seedStorageObject(storage, 'pyric_oracle/run/getblob/seeded.bin', new Uint8Array([7, 8]));
    expect((await getBlob(ref(storage, 'pyric_oracle/run/getblob/seeded.bin'))).type).toBe(
      'application/octet-stream',
    );

    const legacyStorage = freshStorage('getblob-legacy-blobtype');
    await restoreStorageState(legacyStorage, [
      {
        dataBase64: 'AQID',
        blobType: '',
        metadata: {
          bucket: 'pyric-default',
          fullPath: 'items/legacy.bin',
          name: 'legacy.bin',
          size: 3,
          contentType: 'application/octet-stream',
          generation: '1',
          metageneration: '1',
          timeCreated: '2027-01-01T00:00:00.000Z',
          updated: '2027-01-01T00:00:00.000Z',
        },
      },
    ]);
    const legacyRef = ref(legacyStorage, 'items/legacy.bin');
    expect((await getBlob(legacyRef)).type).toBe('application/octet-stream');
    expect((await getBlob(legacyRef, 3)).type).toBe('');
  });
}
