import { z } from 'zod';
import { isAiSnapshot } from '../../ai/persistence.js';
import { DOC_VALUE_ENCODING } from '../../firestore/internal/value-codec.js';
import { isCrashlyticsSnapshot } from '../../crashlytics/persistence.js';
import { isFunctionsSnapshot } from '../../functions/persistence.js';
import { isMessagingSnapshot } from '../../messaging/broker/persistence.js';
import { isAppCheckSnapshot } from '../internal/app-check-token.js';
import { rulesSourceRejection } from '../../rules/internal/index.js';
import { rtdbRulesSourceRejection } from '../../rules/internal/rtdb.js';
import { base64ToBytes } from '../../storage/base64.js';
import { DEFAULT_BUCKET } from '../../storage/persistence.js';
import { normalizePath } from '../../storage/reference.js';
import { compileStorageRules, rulesBucketName } from '@pyric/rules/internal/storage';
import type { FullSandboxState, StorageObjectState } from '../full-state.js';
import { seedUserSchema, storedMetadataSchema } from '../internal/state-schemas.js';
import { decodeStateDocument } from '../internal/state-values.js';
import { SandboxError } from '../types/errors.js';

const storageFields = {
  bucket: z
    .string()
    .min(1)
    .refine(
      bucket => bucket !== DEFAULT_BUCKET && rulesBucketName(bucket, bucket) === bucket,
      'Expected a normalized non-default bucket name',
    )
    .optional(),
  path: z.string().min(1).refine(path => normalizePath(path) === path, 'Expected a canonical object path'),
  contentType: z.string().optional(),
  customMetadata: z.record(z.string(), z.string()),
  metadata: storedMetadataSchema.omit({ fullPath: true, contentType: true, customMetadata: true }).optional(),
  blobType: z.string().optional(),
} satisfies Record<keyof StorageObjectState, z.ZodType<unknown>>;

/** A Storage entry carries its bytes inline, or names them by SHA-256 with its metadata. */
const storageObjectSchema = z.union([
  z.object({
    ...storageFields,
    contentBase64: z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
      'Expected standard padded base64'),
  }),
  z.object({
    ...storageFields,
    sha256: z.string().regex(/^[0-9a-f]{64}$/, 'Expected a SHA-256 hex digest'),
    size: z.number().int().nonnegative(),
    metadata: storageFields.metadata.unwrap(),
  }),
]);

const singleDatabaseEnvelopeSchema = z.object({
  '.pyricRtdbPersistence': z.literal(1),
  data: z.unknown().refine(value => value !== undefined, 'Required'),
  priorities: z.record(z.string(), z.union([z.string(), z.number().finite()])),
});

function hasSupportedSingleDatabaseEnvelope(value: unknown): boolean {
  const isObject = value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!isObject) return value !== undefined;
  if (!('.pyricRtdbPersistence' in value)) return true;
  return singleDatabaseEnvelopeSchema.safeParse(value).success;
}

const databaseEnvelopeSchema = singleDatabaseEnvelopeSchema.extend({
  instances: z
    .record(z.string(), z.unknown().refine(hasSupportedSingleDatabaseEnvelope, 'Invalid RTDB persistence envelope'))
    .optional(),
});

/** Legacy trees have no marker; a marked record must use the supported envelope. */
function hasSupportedDatabaseEnvelope(value: unknown): boolean {
  const isObject = value !== null && typeof value === 'object' && !Array.isArray(value);
  const isTreeValue = !isObject;
  if (isTreeValue) return value !== undefined;
  const hasMarker = '.pyricRtdbPersistence' in value;
  const isLegacyTree = !hasMarker;
  if (isLegacyTree) return true;
  return databaseEnvelopeSchema.safeParse(value).success;
}

const stateFields = {
  firestore: z.record(z.string(), z.record(z.string(), z.unknown())),
  firestoreEncoding: z.literal(DOC_VALUE_ENCODING).optional(),
  database: z.unknown().refine(hasSupportedDatabaseEnvelope, 'Invalid RTDB persistence envelope'),
  storage: z.array(storageObjectSchema),
  auth: z.object({
    users: z.array(seedUserSchema),
    providers: z.record(z.string(), z.boolean()),
    // Absent in states written before revocations were captured (#2021).
    history: z.object({
      tokensValidAfterMs: z.record(z.string(), z.number().finite()),
      deletedUids: z.array(z.string()),
    }).optional(),
  }),
  rules: z.object({
    firestore: z.string(),
    database: z.object({ rules: z.record(z.string(), z.unknown()) }).nullable(),
    databaseInstances: z.record(z.string(), z.object({ rules: z.record(z.string(), z.unknown()) }).nullable()).optional(),
    storage: z.string().nullable(),
    storageBuckets: z.record(z.string(), z.string()).optional(),
    storageUndeployedPolicy: z.enum(['allow', 'deny']).optional(),
    storageCrossServiceIam: z.enum(['granted', 'denied']).optional(),
  }),
  messaging: z.unknown().refine(isMessagingSnapshot, 'Invalid Messaging snapshot').optional(),
  crashlytics: z.unknown().refine(isCrashlyticsSnapshot, 'Invalid Crashlytics snapshot').optional(),
  'app-check': z.unknown().refine(isAppCheckSnapshot, 'Invalid App Check snapshot').optional(),
  ai: z.unknown().refine(isAiSnapshot, 'Invalid AI Logic snapshot').optional(),
  functions: z.unknown().refine(isFunctionsSnapshot, 'Invalid Cloud Functions snapshot').optional(),
  clock: z.object({ mode: z.enum(['wall', 'fixed', 'offset']),
    fixedAt: z.number().finite(), offsetMs: z.number().finite() }).optional(),
} satisfies Record<keyof FullSandboxState, z.ZodType<unknown>>;

const checkpointStateSchema = z.object(stateFields);

/** Validate serialized state and fallible service inputs before resetting healthy state. */
export function assertCheckpointState(state: unknown): void {
  const result = checkpointStateSchema.safeParse(state);
  const isInvalidState = !result.success;
  if (isInvalidState) {
    const details = result.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new SandboxError('invalid-argument', `Invalid checkpoint state (${details}).`);
  }
  try {
    for (const document of Object.values(result.data.firestore)) {
      decodeStateDocument(document, result.data.firestoreEncoding);
    }
  } catch (error) {
    throw new SandboxError('invalid-argument', `Invalid checkpoint Firestore values: ${String(error)}`);
  }
  for (const object of result.data.storage) {
    const declaredSize = object.metadata?.size;
    const isLegacyObject = declaredSize === undefined;
    if (isLegacyObject) continue;
    const actualSize = 'contentBase64' in object ? base64ToBytes(object.contentBase64).byteLength : object.size;
    const hasWrongSize = actualSize !== declaredSize;
    if (hasWrongSize) {
      throw new SandboxError('invalid-argument', `Invalid checkpoint Storage size for '${object.path}'.`);
    }
  }
  const firestoreRules = result.data.rules.firestore;
  if (firestoreRules.length > 0) {
    const rejection = rulesSourceRejection(firestoreRules);
    if (rejection !== null) {
      throw new SandboxError('invalid-argument', `Invalid checkpoint Firestore rules: ${rejection.message}`);
    }
  }
  const databaseRules = result.data.rules.database;
  if (databaseRules !== null) {
    const rejection = rtdbRulesSourceRejection(databaseRules);
    if (rejection !== null) {
      throw new SandboxError('invalid-argument', `Invalid checkpoint Realtime Database rules: ${rejection.message}`);
    }
  }
  for (const [instanceName, instanceRules] of Object.entries(result.data.rules.databaseInstances ?? {})) {
    if (instanceRules !== null) {
      const rejection = rtdbRulesSourceRejection(instanceRules);
      if (rejection !== null) {
        throw new SandboxError(
          'invalid-argument',
          `Invalid checkpoint Realtime Database rules for '${instanceName}': ${rejection.message}`,
        );
      }
    }
  }
  const storageRules = result.data.rules.storage;
  const hasStorageRules = storageRules !== null;
  if (hasStorageRules) {
    try {
      compileStorageRules(storageRules);
    } catch (error) {
      throw new SandboxError('invalid-argument', `Invalid checkpoint Storage rules: ${String(error)}`);
    }
  }
  for (const [bucketName, bucketSource] of Object.entries(result.data.rules.storageBuckets ?? {})) {
    try {
      compileStorageRules(bucketSource);
    } catch (error) {
      throw new SandboxError(
        'invalid-argument',
        `Invalid checkpoint Storage rules for '${bucketName}': ${String(error)}`,
      );
    }
  }
}
