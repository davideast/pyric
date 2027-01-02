/**
 * `pyric/storage/internal` -- host-only admin plane for the sandbox
 * storage backend.
 *
 * The public `pyric/storage` surface is deliberately rules-honest:
 * every operation on a handle from `getStorageSandbox` evaluates the
 * configured storage rules against the handle's context identity.
 * Hosts that must serve firebase-admin semantics (the SharedWorker
 * host resolving `actAs: { mode: 'admin' }` storage ops for
 * `pyric-admin`'s remote dispatch arm, Pyric Studio's admin lens)
 * need a rules-BYPASS handle onto the SAME per-sandbox store.
 *
 * This subpath exists so that bypass never leaks onto the public
 * modular surface -- mirroring how `pyric/sandbox/internal` carries
 * the sandbox's host-only seams.
 */

import type { Sandbox } from 'pyric/sandbox';
import { getClock } from '../sandbox/clock.js';
import { generationIssuer } from './generation.js';
import { ref } from './reference.js';
import { rulesBucketName } from '@pyric/rules/internal/storage';
import {
  deployStorageBucketRules,
  getStorageService,
  storageBucketsWithRules,
  targetOf,
  type FirebaseStorage,
} from './service.js';
import { cloneCustomMetadata } from './metadata.js';
import {
  computeCrc32cBase64,
  computeMd5Base64,
} from './digests.js';
import { buildStoredMetadata } from './upload.js';

export {
  bindStorageOperationContext,
  DEFAULT_STORAGE_BUCKET,
  getAdminStorageSandbox,
  getStorageDefaultPolicy,
  getStorageService,
  nameStorageBucket,
  noticeUndeployedStorageBucket,
  setStorageDefaultPolicy,
  storageAuth,
  storageOperationProvenance,
  targetOf,
  installStorageBackend,
  getStorageCrossServiceIam,
  getStorageRulesResolution,
  replaceCrossServiceIam,
  replaceStorageRules,
  deployStorageBucketRules,
  lockUndeployedStorageBuckets,
  storageBucketsWithRules,
  compiledStorageRulesForBucket,
  type StorageDefaultPolicy,
} from './service.js';
export { undeployedBucketNotice } from '../sandbox/internal/instances.js';
export {
  getActiveStorageRulesResolution,
  getBucketStorageRulesResolution,
  getDefaultStorageRulesResolution,
} from './rules-inspection.js';
export {
  enforceRules,
  normalizeRecordedStorageDeniedWrite,
  primeStorageDeniedWrites,
  storageDeniedWrites,
  storageFirestoreLookup,
  type RecordedStorageDeniedWrite,
} from './enforce.js';
export {
  emptyStorageObservation,
  evaluateStorageRules,
  type StorageEvaluationObservation,
} from '@pyric/rules/internal/storage';
export { requestResourceFor, resourceFromStored } from './sandbox/rules-resources.js';
export { parseBucketSpec } from './sandbox/bucket-spec.js';
export { bindRulesBucket, rulesBucketName } from '@pyric/rules/internal/storage';
export { clientContentEncoding, uploadContentDisposition } from './content-defaults.js';
export {
  cloneCustomMetadata,
  cloneSettableMetadata,
  defineOwnMetadataKey,
  patchObjectMetadata,
  toFullMetadata,
  type AdminMetadataPatch,
  type AdminSettableMetadataPatch,
} from './metadata.js';
export {
  attachPrecomputedDigests,
  attachPrecomputedMd5,
  computeBlobDigests,
  computeCrc32cBase64,
  computeMd5Base64,
  computeStorageEtag,
  createCrc32cHasher,
  precomputedDigestsOf,
  precomputedMd5Of,
  type Crc32cHasher,
  type PrecomputedBlobDigests,
} from './digests.js';
export {
  decodeString,
  defaultRawContentType,
  uploadObject,
  uploadObjectReplacing,
  type ReplacingUploadResult,
  type UploadObjectOptions,
} from './upload.js';
export { arrayBufferToBase64, base64ToBytes } from './base64.js';
export { validateListOptionsShape, type ValidatedListOptionsShape } from './list.js';
export { generationIssuer, higherGeneration, raisedMark, type GenerationIssuer } from './generation.js';
export {
  isStorageUrl,
  parseStorageUrl,
  refLocationOf,
  refPathOf,
  type ParsedRefInput,
  type StorageLocation,
} from './url.js';
export { joinStorageRefPaths, storageLastComponent } from './reference.js';
export {
  compileStorageRules,
  type CompiledStorageRules,
  type StorageRulesResolution,
} from '@pyric/rules/internal/storage';
export {
  snapshotStorageState, restoreStorageState, resetStorageState, referenceStorageState, restoreStorageReferences,
  type StorageStateRecord, type StorageReferenceRecord,
} from './sandbox/persistence-state.js';
export { DEFAULT_BUCKET, assertPriorAt, type StorageBackend, type StoredMetadata, type StoredObject } from './persistence.js';
export { copyObject } from './copy.js';
export { deleteObjectGeneration } from './download.js';
export {
  canceledRollbackFailed, keepReplacedObject, restoreObjectGeneration, rollBackCanceledCommit,
  undoCanceledCommit,
  type ReplacedAtCommit, type RollbackOutcome,
} from './upload-rollback.js';
export { fetchFromByteRoute, uploadOverByteRoute, type RemoteByteRoute, type RemoteReadRequest, type RemoteUploadRequest } from './remote-bytes.js';

export { observeStorageOperation, storageTaskProgress, storageTaskResult } from '../sandbox/internal/storage-activity.js';
export {
  localStorageUrl,
  parseProductionStorageUrl,
  storageObjectPath,
  STORAGE_ROUTE_PREFIX,
  type ProductionStorageTarget,
} from './byte-route.js';

const SERVICE_CACHES_KEY = Symbol.for('pyric.storage.service-caches');

interface MutableStorageBucketRuleCaches {
  bucketRules?: WeakMap<Sandbox, Map<string, unknown>>;
  defaultStoreNames?: WeakMap<Sandbox, string>;
  claimedDefaultNames?: WeakMap<Sandbox, Set<string>>;
  undeployedPolicies?: WeakMap<Sandbox, string>;
  noticedUndeployedBuckets?: WeakMap<Sandbox, Set<string>>;
}

/**
 * Remove per-bucket Storage rules not present in `keepBuckets`. When zero
 * named-bucket rules remain on `sandbox`, clears the per-sandbox bucket-rules
 * map entry so undeployed buckets revert to unlocked default rules resolution.
 */
export function pruneStorageBucketRules(
  sandbox: Sandbox,
  keepBuckets: ReadonlySet<string>,
): void {
  const normalizedKeep = new Set<string>();
  for (const bucket of keepBuckets) {
    normalizedKeep.add(rulesBucketName(bucket, bucket));
  }
  for (const deployed of storageBucketsWithRules(sandbox)) {
    if (!normalizedKeep.has(deployed)) {
      deployStorageBucketRules(sandbox, deployed, null);
    }
  }
  const holder = globalThis as { [SERVICE_CACHES_KEY]?: MutableStorageBucketRuleCaches };
  const caches = holder[SERVICE_CACHES_KEY];
  if (storageBucketsWithRules(sandbox).length === 0) {
    caches?.bucketRules?.delete(sandbox);
    caches?.defaultStoreNames?.delete(sandbox);
    caches?.claimedDefaultNames?.delete(sandbox);
    caches?.undeployedPolicies?.delete(sandbox);
    caches?.noticedUndeployedBuckets?.delete(sandbox);
    return;
  }
  const pinnedDefault = caches?.defaultStoreNames?.get(sandbox);
  if (pinnedDefault !== undefined && !normalizedKeep.has(pinnedDefault)) {
    caches?.defaultStoreNames?.delete(sandbox);
  }
  const claimed = caches?.claimedDefaultNames?.get(sandbox);
  if (claimed !== undefined) {
    for (const candidate of [...claimed]) {
      if (!normalizedKeep.has(candidate)) {
        claimed.delete(candidate);
      }
    }
    if (claimed.size === 0) {
      caches?.claimedDefaultNames?.delete(sandbox);
    }
  }
  const noticed = caches?.noticedUndeployedBuckets?.get(sandbox);
  if (noticed !== undefined) {
    for (const candidate of [...noticed]) {
      if (!normalizedKeep.has(candidate)) {
        noticed.delete(candidate);
      }
    }
    if (noticed.size === 0) {
      caches?.noticedUndeployedBuckets?.delete(sandbox);
    }
  }
}

/**
 * Seed an object directly onto `storage`'s backing store without evaluating
 * Storage rules or emitting synthetic SDK operation/mutation history events.
 */
export async function seedStorageObject(
  storage: FirebaseStorage,
  path: string,
  bytes: Uint8Array,
  settable?: {
    readonly contentType?: string;
    readonly cacheControl?: string;
    readonly contentDisposition?: string;
    readonly contentEncoding?: string;
    readonly contentLanguage?: string;
    readonly customMetadata?: Readonly<Record<string, string>>;
  },
): Promise<void> {
  const objectRef = ref(storage, path);
  if (objectRef.fullPath === '') {
    throw new Error('Cannot seed a Storage object at the bucket root.');
  }
  const target = targetOf(storage);
  const uploadedAt = getClock(target.sandbox).date();
  const blob = new Blob([bytes as BlobPart], { type: settable?.contentType || 'application/octet-stream' });
  let customMetadata: Record<string, string> | undefined;
  if (settable?.customMetadata !== undefined) {
    customMetadata = cloneCustomMetadata(settable.customMetadata);
  }
  const stored = buildStoredMetadata({
    ref: objectRef,
    blob,
    settable: {
      contentType: settable?.contentType,
      cacheControl: settable?.cacheControl,
      contentDisposition: settable?.contentDisposition,
      contentEncoding: settable?.contentEncoding,
      contentLanguage: settable?.contentLanguage,
      customMetadata,
    },
    now: uploadedAt,
    md5Hash: computeMd5Base64(bytes),
    crc32c: computeCrc32cBase64(bytes),
  });
  const service = await getStorageService(storage);
  await service.backend.put(
    objectRef.fullPath,
    blob,
    stored,
    generationIssuer(uploadedAt.getTime()),
  );
}
