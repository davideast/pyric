import type { Probe } from '../../rigs/types.ts';
import type {
  GetBlobCallOutcome,
  GetBytesCallOutcome,
} from '../../src/storage-browser-client.ts';
import { withStorageBrowserSession } from '../../src/storage-browser-session.ts';
import { withStorageProbeSession } from '../../src/storage-probe-session.ts';
import {
  retryOnStorageUnauthorized,
  type RetryStorageUnauthorizedOptions,
} from '../../src/storage-rules-propagation.ts';

const TYPED_IMAGE_SUBPATH = 'getblob/item.png';
const TYPED_IMAGE_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const TYPED_TEXT_SUBPATH = 'getblob/item.txt';
const TYPED_TEXT_BYTES = new TextEncoder().encode('hello blob');

const DEFAULT_TYPE_SUBPATH = 'getblob/untyped.bin';
const DEFAULT_TYPE_BYTES = new Uint8Array([10, 20, 30, 40]);

const CAP_SUBPATH = 'getblob/payload.bin';
const CAP_BYTES = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);

const MISSING_SUBPATH = 'getblob/nonexistent.bin';

export interface StorageGetBlobReader {
  readBlob(subpath: string, maxDownloadSizeBytes?: number): Promise<GetBlobCallOutcome>;
  readBytes(subpath: string, maxDownloadSizeBytes?: number): Promise<GetBytesCallOutcome>;
}

export interface StorageGetBlobSubject {
  /** Uploads `bytes` (omitting metadata when `contentType` is undefined) and returns stored `contentType`. */
  seedPayload(subpath: string, bytes: Uint8Array, contentType?: string): Promise<string | null>;
  /** Opens the reader after all fixtures are seeded (passing `canarySubpath` for CORS preflight). */
  withReader<T>(canarySubpath: string, run: (reader: StorageGetBlobReader) => Promise<T>): Promise<T>;
  scrubRunPath(text: string): string;
}

interface RoundtripArm {
  uploadedLength: number;
  storedContentType: string | null;
  typeMatchesMetadata: boolean;
  blob: GetBlobCallOutcome;
}

interface CapComparisonArm {
  blob: GetBlobCallOutcome;
  getBytes: GetBytesCallOutcome;
  bytesMatchGetBytes: boolean;
}

function scrubMessageField<T extends { message: string | null }>(
  outcome: T,
  scrubRunPath: (text: string) => string,
): T {
  if (outcome.message === null) {
    return outcome;
  }
  return {
    ...outcome,
    message: scrubRunPath(outcome.message),
  };
}

function byteArraysEqual(left: readonly number[], right: readonly number[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) {
      return false;
    }
  }
  return true;
}

function buildRoundtripArm(
  uploadedLength: number,
  storedContentType: string | null,
  blob: GetBlobCallOutcome,
): RoundtripArm {
  const typeMatchesMetadata =
    !blob.threw && storedContentType !== null && blob.type === storedContentType;
  return {
    uploadedLength,
    storedContentType,
    typeMatchesMetadata,
    blob,
  };
}

function buildCapComparisonArm(
  blob: GetBlobCallOutcome,
  getBytes: GetBytesCallOutcome,
): CapComparisonArm {
  const bytesMatchGetBytes =
    !blob.threw &&
    !getBytes.threw &&
    blob.bytes !== null &&
    getBytes.bytes !== null &&
    blob.size === getBytes.byteLength &&
    byteArraysEqual(blob.bytes, getBytes.bytes);
  return {
    blob,
    getBytes,
    bytesMatchGetBytes,
  };
}

/**
 * Retries a read outcome reporting `storage/unauthorized` to absorb transient
 * Storage rules propagation after a fresh rules deploy. If every attempt still
 * returns `storage/unauthorized`, returns the last observed outcome so a
 * genuine production denial is never masked. Thrown errors (such as CORS or
 * `storage/retry-limit-exceeded`) propagate immediately.
 */
export async function readWithTransientUnauthorizedRetry<
  T extends { threw: boolean; code: string | null },
>(
  read: () => Promise<T>,
  options: RetryStorageUnauthorizedOptions = {},
): Promise<T> {
  const retrySentinel = Object.assign(new Error('transient storage/unauthorized outcome'), {
    code: 'storage/unauthorized',
  });
  let lastUnauthorized: T | null = null;
  try {
    return await retryOnStorageUnauthorized(async () => {
      const outcome = await read();
      if (outcome.threw && outcome.code === 'storage/unauthorized') {
        lastUnauthorized = outcome;
        throw retrySentinel;
      }
      return outcome;
    }, options);
  } catch (err) {
    if (err === retrySentinel && lastUnauthorized !== null) {
      return lastUnauthorized;
    }
    throw err;
  }
}

/**
 * Observes browser `firebase/storage` `getBlob(ref, maxDownloadSize?)` across:
 *   - `storage#58`: `Blob` return type, bytes, and `.type` vs stored metadata
 *     (explicit `image/png`, explicit `text/plain`, and omitted metadata)
 *   - `storage#59`: missing-path rejection (unbounded and with a cap)
 *   - `storage#60`: `maxDownloadSize` (unbounded, 0, 6, 16, 32 on a 16-byte
 *     object) compared side by side against `getBytes`, including `blob.type`
 */
export async function observeStorageGetBlobRoundtripAndCap(
  subject: StorageGetBlobSubject,
): Promise<Record<string, unknown>> {
  const imageStoredType = await subject.seedPayload(
    TYPED_IMAGE_SUBPATH,
    TYPED_IMAGE_BYTES,
    'image/png',
  );
  const textStoredType = await subject.seedPayload(
    TYPED_TEXT_SUBPATH,
    TYPED_TEXT_BYTES,
    'text/plain',
  );
  const defaultStoredType = await subject.seedPayload(DEFAULT_TYPE_SUBPATH, DEFAULT_TYPE_BYTES);
  const capStoredType = await subject.seedPayload(
    CAP_SUBPATH,
    CAP_BYTES,
    'application/octet-stream',
  );

  return subject.withReader(CAP_SUBPATH, async (reader) => {
    const readBlob = async (
      subpath: string,
      maxDownloadSizeBytes?: number,
    ): Promise<GetBlobCallOutcome> => {
      const raw = await reader.readBlob(subpath, maxDownloadSizeBytes);
      return scrubMessageField(raw, subject.scrubRunPath);
    };

    const readBytes = async (
      subpath: string,
      maxDownloadSizeBytes?: number,
    ): Promise<GetBytesCallOutcome> => {
      const raw = await reader.readBytes(subpath, maxDownloadSizeBytes);
      return scrubMessageField(raw, subject.scrubRunPath);
    };

    const compareCap = async (maxDownloadSizeBytes?: number): Promise<CapComparisonArm> => {
      const blob = await readBlob(CAP_SUBPATH, maxDownloadSizeBytes);
      const bytesOutcome = await readBytes(CAP_SUBPATH, maxDownloadSizeBytes);
      return buildCapComparisonArm(blob, bytesOutcome);
    };

    const typedImageBlob = await readBlob(TYPED_IMAGE_SUBPATH);
    const typedTextBlob = await readBlob(TYPED_TEXT_SUBPATH);
    const defaultTypeBlob = await readBlob(DEFAULT_TYPE_SUBPATH);

    const missing = await readBlob(MISSING_SUBPATH);
    const missingWithCap = await readBlob(MISSING_SUBPATH, 6);

    const unbounded = await compareCap();
    const zeroMax0 = await compareCap(0);
    const truncatedMax6 = await compareCap(6);
    const exactMax16 = await compareCap(16);
    const aboveMax32 = await compareCap(32);

    return {
      roundtrip: {
        typedImage: buildRoundtripArm(TYPED_IMAGE_BYTES.byteLength, imageStoredType, typedImageBlob),
        typedText: buildRoundtripArm(TYPED_TEXT_BYTES.byteLength, textStoredType, typedTextBlob),
        defaultContentType: buildRoundtripArm(
          DEFAULT_TYPE_BYTES.byteLength,
          defaultStoredType,
          defaultTypeBlob,
        ),
      },
      missing,
      missingWithCap,
      maxDownloadSize: {
        uploadedLength: CAP_BYTES.byteLength,
        storedContentType: capStoredType,
        unbounded,
        zeroMax0,
        truncatedMax6,
        exactMax16,
        aboveMax32,
      },
    };
  });
}

export const probe: Probe = {
  rig: 'storage-browser',
  requires: ['web-config'],
  oracleTier: 'live-firebase-backend',
  matrixRow: 'storage#58, #59, #60',
  rowIds: ['storage#58', 'storage#59', 'storage#60'],
  description:
    'firebase/storage browser-bundle getBlob(ref, maxDownloadSize?) in headless Chromium: observes Blob return type, byte fidelity, and .type against stored metadata (image/png, text/plain, and omitted contentType), missing-path rejection (unbounded and capped), and maxDownloadSize (unbounded, 0, 6, 16, 32 on a 16-byte object) alongside getBytes.',
  async observe() {
    return withStorageProbeSession(
      async ({
        runId,
        storageBucket,
        appOptions,
        storageSdk,
        objectPath,
        objectRef,
        scrubRunPath,
        getIdToken,
        mintSessionCustomToken,
      }) => {
        const encodedPrefix = `pyric_oracle%2F${runId}`;
        const scrubAll = (text: string): string =>
          scrubRunPath(text).split(encodedPrefix).join('pyric_oracle%2F<runId>');

        return observeStorageGetBlobRoundtripAndCap({
          async seedPayload(subpath, bytes, contentType) {
            const targetRef = objectRef(subpath);
            await retryOnStorageUnauthorized(async () => {
              if (contentType === undefined) {
                await storageSdk.uploadBytes(targetRef, bytes);
              } else {
                await storageSdk.uploadBytes(targetRef, bytes, { contentType });
              }
            });
            const metadata = await retryOnStorageUnauthorized(() =>
              storageSdk.getMetadata(targetRef),
            );
            return metadata.contentType ?? null;
          },
          async withReader(canarySubpath, run) {
            const [idToken, customToken] = await Promise.all([
              getIdToken(),
              mintSessionCustomToken(),
            ]);
            return withStorageBrowserSession(
              {
                appOptions,
                customToken,
                storageBucket,
                corsCanary: {
                  objectPath: objectPath(canarySubpath),
                  idToken,
                },
              },
              (browser) =>
                run({
                  readBlob: (subpath, maxDownloadSizeBytes) =>
                    readWithTransientUnauthorizedRetry(() =>
                      browser.readBlob(objectPath(subpath), maxDownloadSizeBytes),
                    ),
                  readBytes: (subpath, maxDownloadSizeBytes) =>
                    readWithTransientUnauthorizedRetry(() =>
                      browser.readBytes(objectPath(subpath), maxDownloadSizeBytes),
                    ),
                }),
            );
          },
          scrubRunPath: scrubAll,
        });
      },
      { logLabel: '[storage-browser]' },
    );
  },
};
