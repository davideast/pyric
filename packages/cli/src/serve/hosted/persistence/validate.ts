import { bundleRecords } from 'pyric/sandbox';
import { BRANCH_NAME_PATTERN } from 'pyric/sandbox/branches/store';
import { CHECKPOINT_FORMAT, CHECKPOINT_NAME_PATTERN, isCheckpointEnvelope } from 'pyric/sandbox/checkpoints';
import {
  assertCheckpointState,
  CHUNK_FORMAT_VERSION,
  decodeImportBundle,
  isRtdbRecordId,
  storedMetadataSchema,
  validatePersistedService,
} from 'pyric/sandbox/internal';
import {
  DEFAULT_FIRESTORE_DATABASE,
  firestoreRecordSpaceKey,
  parseFirestoreRecordSpaceKey,
  readFirestoreDeclaredFromMeta,
} from 'pyric/firestore/internal';
import { createHash } from 'node:crypto';
import { computeCrc32cBase64, type StoredMetadata } from 'pyric/storage/internal';
import type { openHostedDatabase } from './database.js';
import { sqlText } from './sqlite.js';
import { storedObjects, type StoredObjectRow, type StoredObjects } from './stored-objects.js';
import { MAX_STORAGE_OBJECT_BYTES } from '../../worker/protocol/storage.js';

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** One Storage object whose recorded size disagreed with its stored bytes. */
export interface StorageMetadataRepair {
  bucket: string;
  path: string;
  recordedSize: number;
  actualSize: number;
}

/** The bytes are the object; the fields derived from them follow the bytes. */
export function repairedStorageMetadata(metadata: StoredMetadata, bytes: Uint8Array): StoredMetadata {
  const repaired: StoredMetadata = { ...metadata, size: bytes.byteLength };
  const hashed = typeof metadata.md5Hash === 'string';
  // Base64 MD5, the encoding `FullMetadata.md5Hash` carries. This store runs only under Node.
  if (hashed) repaired.md5Hash = createHash('md5').update(bytes).digest('base64');
  if (typeof metadata.crc32c === 'string') repaired.crc32c = computeCrc32cBase64(bytes);
  return repaired;
}

/** Validate every hosted payload before normal startup or repaired-state activation. */
export function validateHostedDatabase(database: Awaited<ReturnType<typeof openHostedDatabase>>): StorageMetadataRepair[] {
  const namespaces = database.connection.prepare('SELECT DISTINCT namespace FROM records').all();
  const namedIds: string[] = [];
  for (const row of namespaces) {
    const ns = sqlText(row, 'namespace');
    const parsedDbId = parseFirestoreRecordSpaceKey('hosted', ns);
    if (parsedDbId === null) {
      throw new Error('Unsupported hosted persistence namespace.');
    }
    if (parsedDbId !== DEFAULT_FIRESTORE_DATABASE) {
      namedIds.push(parsedDbId);
    }
  }
  const records = database.readRecords('hosted');
  const hasState = records.size > 0;
  if (hasState) {
    const snapshot = decodeImportBundle(bundleRecords(records));
    for (const [name, value] of Object.entries(snapshot.services)) validatePersistedService(name, value);
    readFirestoreDeclaredFromMeta(records.get('meta'));
  }
  const syntheticMeta = { version: CHUNK_FORMAT_VERSION, savedAt: 0, services: {} };
  for (const dbId of namedIds) {
    const namedNamespace = firestoreRecordSpaceKey('hosted', dbId);
    const namedRecords = database.readRecords(namedNamespace);
    for (const recordId of namedRecords.keys()) {
      if (recordId === 'meta' || isRtdbRecordId(recordId)) {
        throw new Error(`Unsupported record '${recordId}' in hosted Firestore namespace '${namedNamespace}'.`);
      }
    }
    if (namedRecords.size > 0) {
      const verificationRecords = new Map<string, unknown>([['meta', syntheticMeta], ...namedRecords]);
      decodeImportBundle(bundleRecords(verificationRecords));
    }
  }
  const repairs: StorageMetadataRepair[] = [];
  const repairedRows: StoredObjectRow[] = [];
  const stored = storedObjects(database.connection, database.objects, database.schemaVersion());
  for (const row of stored.rows()) {
    const metadata = storedMetadataSchema.parse(JSON.parse(row.metadata));
    const wrongIdentity = metadata.bucket !== row.bucket || metadata.fullPath !== row.path;
    // The limit applies to the bytes the row holds, not to the size it records.
    const oversize = row.size > MAX_STORAGE_OBJECT_BYTES;
    const invalid = wrongIdentity || oversize;
    if (invalid) throw new Error('Persisted Storage object does not match its metadata.');
    const sha256 = row.sha256;
    const inFile = sha256 !== undefined;
    if (inFile) {
      // A missing file has no size, so it fails the same check as a truncated one.
      const fileSize = database.objects.size(sha256);
      const mismatchedFile = fileSize !== row.size;
      if (mismatchedFile) throw new Error(`Persisted Storage object '${row.bucket}/${row.path}' ${fileSize === undefined ? 'has no file' : 'has a file of the wrong size'}.`);
    }
    const recordsTheBytes = metadata.size === row.size;
    if (recordsTheBytes) continue;
    repairs.push({ bucket: row.bucket, path: row.path, recordedSize: metadata.size, actualSize: row.size });
    repairedRows.push(row);
  }
  const hasCheckpointsTable =
    database.connection.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='checkpoints'").get() !== undefined;
  if (hasCheckpointsTable) {
    const checkpointRows = database.connection.prepare('SELECT name, at, counts, state FROM checkpoints ORDER BY name').all();
    for (const row of checkpointRows) {
      const name = sqlText(row, 'name');
      const at = Number(row.at);
      const validEnvelope =
        CHECKPOINT_NAME_PATTERN.test(name)
        && (typeof row.at === 'number' || typeof row.at === 'bigint')
        && Number.isFinite(at);
      if (!validEnvelope) {
        throw new Error(`Persisted checkpoint '${name}' has invalid metadata.`);
      }
      const counts: unknown = JSON.parse(sqlText(row, 'counts'));
      const state: unknown = JSON.parse(sqlText(row, 'state'));
      const candidate = { format: CHECKPOINT_FORMAT, at, counts, state };
      if (!isCheckpointEnvelope(candidate)) {
        throw new Error(`Persisted checkpoint '${name}' is not a valid checkpoint envelope.`);
      }
      assertCheckpointState(candidate.state);
      for (const entry of candidate.state.storage) {
        if ('sha256' in entry) {
          const fileSize = database.objects.size(entry.sha256);
          if (fileSize !== entry.size) {
            throw new Error(
              `Persisted checkpoint '${name}' object '${entry.path}' ${fileSize === undefined ? 'has no file' : 'has a file of the wrong size'}.`,
            );
          }
        }
      }
    }
  }
  const hasBranchObjectsTable =
    database.connection.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='branch_objects'").get() !== undefined;
  if (hasBranchObjectsTable) {
    const branchRows = database.connection.prepare('SELECT name, sha256 FROM branch_objects ORDER BY name, sha256').all();
    for (const row of branchRows) {
      const name = sqlText(row, 'name');
      const sha256 = sqlText(row, 'sha256');
      if (!BRANCH_NAME_PATTERN.test(name) || !SHA256_HEX.test(sha256)) {
        throw new Error(`Persisted branch object entry '${name}/${sha256}' is invalid.`);
      }
      if (database.objects.size(sha256) === undefined) {
        throw new Error(`Persisted branch '${name}' object '${sha256}' has no file.`);
      }
    }
  }
  // A read-only export reports the repair its next writable startup performs.
  const writesRepairs = repairs.length > 0 && !database.readOnly;
  if (writesRepairs) writeRepairs(database, stored, repairedRows);
  return repairs;
}

function writeRepairs(database: Awaited<ReturnType<typeof openHostedDatabase>>, stored: StoredObjects, rows: readonly StoredObjectRow[]): void {
  const update = database.connection.prepare('UPDATE storage_objects SET metadata=? WHERE bucket=? AND path=?');
  database.commit(() => {
    for (const row of rows) {
      const metadata = storedMetadataSchema.parse(JSON.parse(row.metadata));
      update.run(JSON.stringify(repairedStorageMetadata(metadata, stored.bytes(row))), row.bucket, row.path);
    }
  });
}
