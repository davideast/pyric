import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { bundleRecords, serializeToBuckets } from 'pyric/sandbox';
import { CHECKPOINT_FORMAT, CHECKPOINT_NAME_PATTERN, isCheckpointEnvelope } from 'pyric/sandbox/checkpoints';
import {
  assertCheckpointState,
  CHUNK_FORMAT_VERSION,
  decodeImportBundle,
  deserializeRtdbRecords,
  isRtdbRecordId,
  validatePersistenceEncoding,
  validateRtdbImportRecord,
  storedMetadataSchema,
  validatePersistedService,
  persistedServiceHasData,
  UnsupportedPersistedServiceError,
} from 'pyric/sandbox/internal';
import {
  DEFAULT_FIRESTORE_DATABASE,
  firestoreRecordSpaceKey,
  parseFirestoreRecordSpaceKey,
  readFirestoreDeclaredFromMeta,
  serializeNamedFirestoreDocsToBuckets,
  stampFirestoreDeclaredOnMeta,
} from 'pyric/firestore/internal';
import { claimProjectState } from '../project-ownership.js';
import { createBlobStore, hashFile } from './blob-store.js';
import { salvageBranchObjects } from './branch-objects.js';
import { writeCheckpointRow } from './checkpoints.js';
import { openHostedDatabase, READABLE_HOSTED_SCHEMA_VERSIONS } from './database.js';
import { openNodeSqlite, sqlText, type SqlConnection } from './sqlite.js';
import type { StorageGenerationMark } from './storage.js';
import { storedObjects } from './stored-objects.js';
import { repairedStorageMetadata, validateHostedDatabase, type StorageMetadataRepair } from './validate.js';

export interface RecoveryReport {
  recoveredDocuments: number;
  recoveredServices: number;
  recoveredObjects: number;
  recoveredCheckpoints: number;
  repairedObjects: StorageMetadataRepair[];
  excluded: Array<{ namespace: string; id: string; reason: string }>;
  /** Object files whose content does not match their hash, copied to `file` in the output. */
  quarantined: Array<{ bucket: string; path: string; sha256: string; file: string }>;
}

const QUARANTINE_REASON = 'Object bytes do not match their hash; the file was copied to quarantine';
const SHA256_HEX = /^[0-9a-f]{64}$/;

const metadataShape = z.object({
  version: z.literal(CHUNK_FORMAT_VERSION),
  services: z.record(z.string(), z.unknown()),
  firestoreDeclared: z.unknown().optional(),
});
const bucketShape = z.object({ docs: z.record(z.string(), z.unknown()), encoding: z.string().optional(), checksum: z.number().optional() });
const emptyMeta = { version: CHUNK_FORMAT_VERSION, savedAt: 0, services: {} };

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  const same = path === '';
  const outside = isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`);
  return same || !outside;
}

/** The object directory may nest directories, and nothing in it may be a link. */
function assertRegularTree(directory: string): void {
  for (const name of readdirSync(directory)) {
    const entry = lstatSync(join(directory, name));
    const nested = entry.isDirectory();
    if (nested) { assertRegularTree(join(directory, name)); continue; }
    const regular = entry.isFile();
    const unsafeEntry = !regular;
    if (unsafeEntry) throw new Error('Recovery source objects must be regular files, not symlinks.');
  }
}

/**
 * Explicit partial recovery on a disposable copy of the database; never writes
 * to the source. Object files are read in place, since they are never modified.
 */
export async function salvageHostedState(sourceInput: string, outputInput: string): Promise<RecoveryReport> {
  const source = realpathSync(sourceInput);
  const output = resolve(realpathSync(dirname(outputInput)), basename(outputInput));
  const outputExists = existsSync(output);
  if (outputExists) throw new Error('Recovery output already exists; choose a new directory.');
  const overlaps = contains(source, output) || contains(output, source);
  if (overlaps) throw new Error('Recovery output must be separate from the source directory.');
  const objectsDirectory = join(source, 'objects');
  for (const name of readdirSync(source)) {
    const entry = lstatSync(join(source, name));
    const holdsObjects = name === 'objects' && entry.isDirectory();
    if (holdsObjects) { assertRegularTree(objectsDirectory); continue; }
    const regular = entry.isFile();
    const unsafeEntry = !regular;
    if (unsafeEntry) throw new Error('Recovery source must contain regular files and an objects directory, not symlinks or other directories.');
  }
  // Standard active/archived directories hold the Node host's state files.
  const inProjectState = basename(dirname(source)) === 'state' && basename(dirname(dirname(source))) === '.pyric';
  const owner = inProjectState ? await claimProjectState(dirname(dirname(dirname(source))), 'host') : undefined;
  let scratch: string | undefined;
  let outputCreated = false;
  try {
    scratch = mkdtempSync(join(tmpdir(), 'pyric-salvage-'));
    const copy = join(scratch, 'source');
    cpSync(source, copy, { recursive: true, filter: path => path !== objectsDirectory });
    const input = await openNodeSqlite(join(copy, 'state.sqlite'), true);
    try {
      const version = input.prepare('PRAGMA user_version').get()?.user_version;
      const unsupported = !READABLE_HOSTED_SCHEMA_VERSIONS.has(Number(version));
      if (unsupported) throw new Error(`Unsupported hosted database version ${String(version)}; recovery was not attempted.`);
      const corrupt = input.prepare('PRAGMA quick_check').all().some(row => row.quick_check !== 'ok');
      if (corrupt) throw new Error('Physical SQLite corruption prevents this recovery. The original directory is unchanged.');
      const report: RecoveryReport = {
        recoveredDocuments: 0, recoveredServices: 0, recoveredObjects: 0, recoveredCheckpoints: 0,
        repairedObjects: [], excluded: [], quarantined: [],
      };
      const documents: Record<string, Record<string, unknown>> = {};
      const namedDocuments = new Map<string, Record<string, Record<string, unknown>>>();
      const namedDuplicates = new Map<string, Set<string>>();
      let recoveredDeclared: string[] = [];
      const services: Record<string, unknown> = {};
      const salvagedRtdbRecords: Array<[string, unknown]> = [];
      const duplicatePaths = new Set<string>();
      const rows = input.prepare('SELECT namespace, id, payload FROM records ORDER BY namespace, id').all();
      const hasRecords = rows.length > 0;
      const hasMetadata = rows.some(row => row.namespace === 'hosted' && row.id === 'meta');
      const missingMetadata = hasRecords && !hasMetadata;
      if (missingMetadata) throw new Error('Missing hosted metadata; recovery cannot establish the payload format.');
      for (const row of rows) {
        const namespace = sqlText(row, 'namespace');
        const id = sqlText(row, 'id');
        const parsedDbId = parseFirestoreRecordSpaceKey('hosted', namespace);
        if (parsedDbId === null) {
          throw new Error(`Unsupported persistence namespace '${namespace}'.`);
        }
        const isNamedSpace = parsedDbId !== DEFAULT_FIRESTORE_DATABASE;
        let value: unknown;
        try { value = JSON.parse(sqlText(row, 'payload')); }
        catch {
          const isMetadata = !isNamedSpace && id === 'meta';
          if (isMetadata) throw new Error('Malformed metadata; recovery cannot establish the payload format.');
          report.excluded.push({ namespace, id, reason: 'Invalid JSON' });
          continue;
        }
        if (isNamedSpace && (id === 'meta' || isRtdbRecordId(id))) {
          report.excluded.push({
            namespace,
            id,
            reason: 'Unexpected metadata or RTDB record in named Firestore namespace',
          });
          continue;
        }
        const isMetadata = id === 'meta';
        if (isMetadata) {
          const metadata = metadataShape.safeParse(value);
          const invalidMetadata = !metadata.success;
          if (invalidMetadata) throw new Error('Unsupported or malformed metadata; recovery cannot establish the payload format.');
          if (metadata.data.firestoreDeclared !== undefined) {
            try {
              recoveredDeclared = readFirestoreDeclaredFromMeta({ firestoreDeclared: metadata.data.firestoreDeclared });
            } catch {
              report.excluded.push({
                namespace: 'hosted',
                id: 'firestoreDeclared',
                reason: 'Named Firestore declaration list validation failed',
              });
            }
          }
          for (const [name, data] of Object.entries(metadata.data.services)) {
            if (name === 'rtdb') {
              report.excluded.push({ namespace: 'services', id: name, reason: 'Inline RTDB metadata service is unsupported' });
              continue;
            }
            try {
              validatePersistedService(name, data);
              services[name] = data;
              const recoveredState = persistedServiceHasData(name, data);
              if (recoveredState) report.recoveredServices++;
            }
            catch (error) {
              const unsupported = error instanceof UnsupportedPersistedServiceError;
              if (unsupported) throw error;
              report.excluded.push({ namespace: 'services', id: name, reason: 'Service validation failed' });
            }
          }
          continue;
        }
        if (isRtdbRecordId(id)) {
          try {
            validateRtdbImportRecord(id, value);
            salvagedRtdbRecords.push([id, value]);
          } catch {
            report.excluded.push({ namespace, id, reason: 'RTDB record integrity or value validation failed' });
          }
          continue;
        }
        const bucket = bucketShape.safeParse(value);
        const invalidBucket = !bucket.success;
        if (invalidBucket) { report.excluded.push({ namespace, id, reason: 'Invalid document bucket' }); continue; }
        validatePersistenceEncoding(bucket.data.encoding);
        // A checksum mismatch cannot establish which bytes were corrupted.
        const checksummed = bucket.data.checksum !== undefined;
        if (checksummed) {
          try { decodeImportBundle(bundleRecords(new Map<string, unknown>([['meta', emptyMeta], [id, value]]))); }
          catch { report.excluded.push({ namespace, id, reason: 'Bucket integrity or value validation failed' }); continue; }
        }
        let targetDocs = documents;
        let targetDuplicates = duplicatePaths;
        if (isNamedSpace) {
          let existingDocs = namedDocuments.get(parsedDbId);
          if (existingDocs === undefined) {
            existingDocs = {};
            namedDocuments.set(parsedDbId, existingDocs);
          }
          let existingDuplicates = namedDuplicates.get(parsedDbId);
          if (existingDuplicates === undefined) {
            existingDuplicates = new Set<string>();
            namedDuplicates.set(parsedDbId, existingDuplicates);
          }
          targetDocs = existingDocs;
          targetDuplicates = existingDuplicates;
        }
        for (const [path, data] of Object.entries(bucket.data.docs)) {
          try {
            const record = { docs: { [path]: data }, encoding: bucket.data.encoding };
            const decoded = decodeImportBundle(bundleRecords(new Map<string, unknown>([['meta', emptyMeta], [id, record]])));
            const previouslyExcluded = targetDuplicates.has(path);
            if (previouslyExcluded) continue;
            const duplicate = Object.hasOwn(targetDocs, path);
            if (duplicate) {
              delete targetDocs[path];
              report.recoveredDocuments--;
              targetDuplicates.add(path);
              report.excluded.push({ namespace, id: path, reason: 'Duplicate document path; all versions excluded' });
              continue;
            }
            targetDocs[path] = decoded.firestore[path];
            report.recoveredDocuments++;
          } catch { report.excluded.push({ namespace, id: path, reason: 'Document validation failed' }); }
        }
      }
      if (salvagedRtdbRecords.length > 0) {
        const rtdbState = deserializeRtdbRecords(salvagedRtdbRecords);
        if (rtdbState !== undefined) {
          try {
            validatePersistedService('rtdb', rtdbState);
            services.rtdb = rtdbState;
            if (persistedServiceHasData('rtdb', rtdbState)) {
              report.recoveredServices++;
            }
          } catch (error) {
            const unsupported = error instanceof UnsupportedPersistedServiceError;
            if (unsupported) throw error;
            report.excluded.push({ namespace: 'services', id: 'rtdb', reason: 'Service validation failed' });
          }
        }
      }
      mkdirSync(output);
      outputCreated = true;
      const recovered = await openHostedDatabase(output);
      try {
        const sourceObjects = createBlobStore(objectsDirectory);
        const objects = storedObjects(input, sourceObjects, Number(version));
        for (const row of objects.rows()) {
          const id = `${row.bucket}/${row.path}`;
          try {
            const metadata = storedMetadataSchema.parse(JSON.parse(row.metadata));
            const mismatchedBucket = metadata.bucket !== row.bucket;
            if (mismatchedBucket) throw new Error('Invalid bucket');
            const sha256 = row.sha256;
            const inFile = sha256 !== undefined;
            let content: Uint8Array<ArrayBuffer>;
            if (inFile) {
              // A file is read whole whatever size its row records, and trusted
              // only if it still hashes to its name.
              const file = sourceObjects.path(sha256);
              content = readFileSync(file) as Uint8Array<ArrayBuffer>;
              const rotted = createHash('sha256').update(content).digest('hex') !== sha256;
              if (rotted) {
                mkdirSync(join(output, 'quarantine'), { recursive: true });
                copyFileSync(file, join(output, 'quarantine', sha256));
                report.quarantined.push({ bucket: row.bucket, path: row.path, sha256, file: `quarantine/${sha256}` });
                report.excluded.push({ namespace: 'storage', id, reason: QUARANTINE_REASON });
                continue;
              }
            } else {
              content = objects.bytes(row);
            }
            // The bytes are the object; a size they disagree with is repaired
            // rather than costing the object its place in the recovery.
            const wrongSize = metadata.size !== content.byteLength;
            const stored = wrongSize ? repairedStorageMetadata(metadata, content) : metadata;
            await recovered.storage.put(row.path, new Blob([content], { type: row.mime }), stored);
            report.recoveredObjects++;
            if (wrongSize) report.repairedObjects.push({ bucket: row.bucket, path: row.path, recordedSize: metadata.size, actualSize: content.byteLength });
          } catch { report.excluded.push({ namespace: 'storage', id, reason: 'Object validation failed' }); }
        }
        await recovered.storage.raiseMarks(generationMarks(input));
        const hasCheckpointsTable = input.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='checkpoints'").get() !== undefined;
        const hasCheckpointObjectsTable = input.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='checkpoint_objects'").get() !== undefined;
        if (hasCheckpointsTable) {
          const checkpointRows = input.prepare('SELECT name, at, counts, state FROM checkpoints ORDER BY name').all();
          const checkpointObjectRows = hasCheckpointObjectsTable
            ? input.prepare('SELECT sha256 FROM checkpoint_objects WHERE name=? ORDER BY sha256')
            : undefined;
          for (const row of checkpointRows) {
            let name: string;
            try { name = sqlText(row, 'name'); }
            catch { report.excluded.push({ namespace: 'checkpoints', id: String(row.name), reason: 'Invalid checkpoint name' }); continue; }
            const at = Number(row.at);
            const validEnvelope = CHECKPOINT_NAME_PATTERN.test(name)
              && (typeof row.at === 'number' || typeof row.at === 'bigint')
              && Number.isFinite(at);
            if (!validEnvelope) {
              report.excluded.push({ namespace: 'checkpoints', id: name, reason: 'Invalid checkpoint metadata' });
              continue;
            }
            let rawCounts: unknown;
            let rawState: unknown;
            try {
              rawCounts = JSON.parse(sqlText(row, 'counts'));
              rawState = JSON.parse(sqlText(row, 'state'));
            } catch {
              report.excluded.push({ namespace: 'checkpoints', id: name, reason: 'Invalid JSON' });
              continue;
            }
            const candidate = { format: CHECKPOINT_FORMAT, at, counts: rawCounts, state: rawState };
            let validCheckpointState = isCheckpointEnvelope(candidate);
            if (validCheckpointState) {
              try {
                assertCheckpointState(rawState);
              } catch {
                validCheckpointState = false;
              }
            }
            if (!validCheckpointState || !isCheckpointEnvelope(candidate)) {
              report.excluded.push({ namespace: 'checkpoints', id: name, reason: 'Checkpoint validation failed' });
              continue;
            }
            const entriesByHash = new Map<string, { bucket: string; path: string; size?: number }>();
            const hashes = new Set<string>();
            let invalidReference = false;
            for (const entry of candidate.state.storage) {
              const isEntryObject = entry !== null && typeof entry === 'object' && !Array.isArray(entry);
              if (!isEntryObject) { invalidReference = true; break; }
              const record = entry as unknown as Record<string, unknown>;
              const hasHash = 'sha256' in record;
              if (!hasHash) continue;
              const hash = record.sha256;
              const validHash = typeof hash === 'string' && SHA256_HEX.test(hash);
              if (!validHash) { invalidReference = true; break; }
              hashes.add(hash);
              const meta = record.metadata as Record<string, unknown> | undefined;
              const bucket = typeof meta?.bucket === 'string' ? meta.bucket : 'pyric-default';
              const entryPath = typeof record.path === 'string' ? record.path : (typeof meta?.fullPath === 'string' ? meta.fullPath : hash);
              const size = typeof record.size === 'number' ? record.size : undefined;
              entriesByHash.set(hash, { bucket, path: entryPath, size });
            }
            if (!invalidReference && checkpointObjectRows !== undefined) {
              for (const objectRow of checkpointObjectRows.all(name)) {
                let hash: string;
                try { hash = sqlText(objectRow, 'sha256'); }
                catch { invalidReference = true; break; }
                const validHash = SHA256_HEX.test(hash);
                if (!validHash) { invalidReference = true; break; }
                hashes.add(hash);
              }
            }
            if (invalidReference) {
              report.excluded.push({ namespace: 'checkpoints', id: name, reason: 'Checkpoint object validation failed' });
              continue;
            }
            let brokenReason: string | undefined;
            const verifiedFiles: Array<{ sha256: string; file: string; size: number }> = [];
            for (const sha256 of hashes) {
              const file = sourceObjects.path(sha256);
              const info = entriesByHash.get(sha256) ?? { bucket: 'pyric-default', path: `${name}/${sha256}` };
              const exists = existsSync(file);
              if (!exists) {
                brokenReason = 'Missing checkpoint object file';
                break;
              }
              const rotted = hashFile(file) !== sha256;
              if (rotted) {
                mkdirSync(join(output, 'quarantine'), { recursive: true });
                copyFileSync(file, join(output, 'quarantine', sha256));
                const alreadyQuarantined = report.quarantined.some(item => item.sha256 === sha256 && item.bucket === info.bucket && item.path === info.path);
                if (!alreadyQuarantined) {
                  report.quarantined.push({ bucket: info.bucket, path: info.path, sha256, file: `quarantine/${sha256}` });
                }
                brokenReason = QUARANTINE_REASON;
                break;
              }
              const actualSize = statSync(file).size;
              const wrongSize = info.size !== undefined && info.size !== actualSize;
              if (wrongSize) {
                brokenReason = 'Checkpoint object size mismatch';
                break;
              }
              verifiedFiles.push({ sha256, file, size: actualSize });
            }
            if (brokenReason !== undefined) {
              report.excluded.push({ namespace: 'checkpoints', id: name, reason: brokenReason });
              continue;
            }
            for (const verified of verifiedFiles) {
              const missingInOutput = recovered.objects.size(verified.sha256) === undefined;
              if (missingInOutput) recovered.objects.importFile(verified.file, { sha256: verified.sha256, size: verified.size });
            }
            const sortedHashes = [...hashes].sort();
            recovered.commit(() => writeCheckpointRow(recovered.connection, name, at, candidate.counts, candidate.state, sortedHashes));
            report.recoveredCheckpoints++;
          }
        }
        const recoveredBranchObjects = salvageBranchObjects(input, sourceObjects, recovered, output, report);
        const emptyRecovery =
          report.recoveredDocuments +
            report.recoveredServices +
            report.recoveredObjects +
            report.recoveredCheckpoints +
            recoveredBranchObjects +
            recoveredDeclared.length ===
          0;
        if (emptyRecovery) throw new Error('No recoverable state was found; no empty replacement was produced.');
        if (hasRecords) {
          const records: Map<string, unknown> = serializeToBuckets(documents, services, Date.now());
          if (recoveredDeclared.length > 0 && records.has('meta')) {
            records.set(
              'meta',
              stampFirestoreDeclaredOnMeta(records.get('meta') as Record<string, unknown>, recoveredDeclared),
            );
          }
          const decoded = decodeImportBundle(bundleRecords(records));
          for (const [name, data] of Object.entries(decoded.services)) validatePersistedService(name, data);
          await recovered.records.putRecords('hosted', records);
          for (const [dbId, dbDocs] of namedDocuments) {
            if (Object.keys(dbDocs).length === 0) continue;
            const dbBuckets = serializeNamedFirestoreDocsToBuckets(dbDocs);
            await recovered.records.putRecords(firestoreRecordSpaceKey('hosted', dbId), dbBuckets);
          }
        }
        validateHostedDatabase(recovered);
        recovered.connection.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } finally { recovered.close(); }
      const defaultBucketsFile = join(source, 'default-buckets.json');
      if (existsSync(defaultBucketsFile)) copyFileSync(defaultBucketsFile, join(output, 'default-buckets.json'));
      writeFileSync(join(output, 'recovery-report.json'), JSON.stringify(report, null, 2));
      return report;
    } finally { input.close(); }
  } catch (error) {
    if (outputCreated) rmSync(output, { recursive: true, force: true });
    throw error;
  } finally {
    const cleanupDirectory = scratch;
    const hasScratch = cleanupDirectory !== undefined;
    if (hasScratch) rmSync(cleanupDirectory, { recursive: true, force: true });
    owner?.close();
  }
}

/**
 * The Storage generation marks a version-6 or later source keeps, so the
 * recovered store never reissues a generation the source already issued, even
 * for an object deleted before the salvage. A mark that is not a generation is
 * left out; the recovered objects' own generations still bound their paths.
 */
function generationMarks(input: SqlConnection): StorageGenerationMark[] {
  const hasMarks = input.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='storage_generations'").get() !== undefined;
  if (!hasMarks) return [];
  const marks: StorageGenerationMark[] = [];
  for (const row of input.prepare('SELECT bucket, path, generation FROM storage_generations').all()) {
    const generation = row.generation;
    const valid = typeof row.bucket === 'string' && typeof row.path === 'string' && typeof generation === 'string' && /^[0-9]+$/.test(generation);
    if (valid) marks.push({ bucket: row.bucket as string, path: row.path as string, generation: generation as string });
  }
  return marks;
}
