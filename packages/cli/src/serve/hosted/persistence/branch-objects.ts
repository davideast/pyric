import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  BRANCH_FORMAT,
  BRANCH_NAME_PATTERN,
  BranchNameError,
} from 'pyric/sandbox/branches/store';
import type { BranchObjectReference, BranchObjectsStore } from '../../../bridge/surface/types.js';
import { hashFile, type BlobStore } from './blob-store.js';
import type { Commit } from './commits.js';
import { inTransaction, sqlText, type SqlConnection } from './sqlite.js';

const SHA256_HEX = /^[0-9a-f]{64}$/;
const QUARANTINE_REASON = 'Object bytes do not match their hash; the file was copied to quarantine';

/**
 * Storage blob hashes referenced by on-disk branches under `.pyric/state/branches/`.
 * Kept in SQLite so the startup sweep retains blobs pinned by any active branch.
 */
export const BRANCH_OBJECTS_TABLE = `
  CREATE TABLE branch_objects (
    name TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    PRIMARY KEY (name, sha256)
  ) STRICT;
`;

function assertBranchObjectName(name: string): void {
  if (!BRANCH_NAME_PATTERN.test(name)) {
    throw new BranchNameError(name);
  }
}

/** Extract valid SHA-256 Storage references from one parsed `storage.json` file. */
function readStorageFileReferences(filePath: string): BranchObjectReference[] {
  if (!existsSync(filePath)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const refs: BranchObjectReference[] = [];
  for (const entry of parsed) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.sha256 !== 'string' || !SHA256_HEX.test(record.sha256)) continue;
    const size = typeof record.size === 'number' && Number.isSafeInteger(record.size) && record.size >= 0
      ? record.size
      : undefined;
    const path = typeof record.path === 'string' ? record.path : undefined;
    refs.push({ sha256: record.sha256, ...(size !== undefined ? { size } : {}), ...(path !== undefined ? { path } : {}) });
  }
  return refs;
}

/** Read every valid SHA-256 Storage reference from a branch directory's base and current states. */
export function readBranchDirectoryReferences(branchDir: string): BranchObjectReference[] {
  const byHash = new Map<string, BranchObjectReference>();
  for (const sub of ['base', 'state'] as const) {
    for (const ref of readStorageFileReferences(join(branchDir, sub, 'storage.json'))) {
      if (!byHash.has(ref.sha256)) byHash.set(ref.sha256, ref);
    }
  }
  return [...byHash.values()].sort((a, b) => a.sha256.localeCompare(b.sha256));
}

function hasValidBranchManifest(branchDir: string): boolean {
  const manifestPath = join(branchDir, 'manifest.json');
  if (!existsSync(manifestPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { format?: unknown };
    return parsed !== null && typeof parsed === 'object' && parsed.format === BRANCH_FORMAT;
  } catch {
    return false;
  }
}

/** Version 7 to 8: create `branch_objects` so GC sweeps retain blobs pinned by branches. */
export function addBranchObjectsTable(connection: SqlConnection, version: number): void {
  inTransaction(connection, () => {
    connection.exec(`${BRANCH_OBJECTS_TABLE} PRAGMA user_version=${version};`);
  });
}

/**
 * Reconcile `branch_objects` against `.pyric/state/branches/` on startup before the
 * background sweep runs. Any branch directory on disk pins its existing blob files;
 * branches removed while the host was stopped release their rows.
 */
export function syncBranchObjectsFromDirectory(
  connection: SqlConnection,
  objects: BlobStore,
  branchDirectory: string,
): void {
  const rows: Array<[string, string]> = [];
  if (existsSync(branchDirectory)) {
    for (const entry of readdirSync(branchDirectory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !BRANCH_NAME_PATTERN.test(entry.name)) continue;
      const dir = join(branchDirectory, entry.name);
      if (!hasValidBranchManifest(dir)) continue;
      for (const ref of readBranchDirectoryReferences(dir)) {
        const fileSize = objects.size(ref.sha256);
        const present = fileSize !== undefined && (ref.size === undefined || fileSize === ref.size);
        if (present) rows.push([entry.name, ref.sha256]);
      }
    }
  }
  rows.sort((left, right) => left[0].localeCompare(right[0]) || left[1].localeCompare(right[1]));
  inTransaction(connection, () => {
    connection.exec('DELETE FROM branch_objects');
    const insert = connection.prepare('INSERT INTO branch_objects (name, sha256) VALUES (?, ?)');
    for (const [name, sha256] of rows) insert.run(name, sha256);
  });
}

/** SQLite-backed branch blob root tracker used by hosted `sandbox.{fork,apply,promote,discard}`. */
export function createHostedBranchObjects(
  connection: SqlConnection,
  commit: Commit,
  objects: BlobStore,
): BranchObjectsStore {
  return {
    storage: 'reference',
    set(branchName, references) {
      assertBranchObjectName(branchName);
      const unique = new Map<string, BranchObjectReference>();
      for (const ref of references) {
        if (!SHA256_HEX.test(ref.sha256)) {
          throw new Error(`Branch '${branchName}' names an invalid SHA-256 object hash '${String(ref.sha256)}'.`);
        }
        if (!unique.has(ref.sha256)) unique.set(ref.sha256, ref);
      }
      const hashes = [...unique.keys()].sort();
      for (const sha256 of hashes) {
        const ref = unique.get(sha256)!;
        const fileSize = objects.size(sha256);
        const present = fileSize !== undefined && (ref.size === undefined || fileSize === ref.size);
        if (!present) {
          const label = ref.path ?? sha256;
          throw new Error(`Branch '${branchName}' names object '${label}', whose file is missing.`);
        }
      }
      commit(() => {
        connection.prepare('DELETE FROM branch_objects WHERE name=?').run(branchName);
        const insert = connection.prepare('INSERT INTO branch_objects (name, sha256) VALUES (?, ?)');
        for (const sha256 of hashes) insert.run(branchName, sha256);
      });
    },
    remove(branchName) {
      assertBranchObjectName(branchName);
      commit(() => {
        connection.prepare('DELETE FROM branch_objects WHERE name=?').run(branchName);
      });
    },
    list(branchName) {
      assertBranchObjectName(branchName);
      return connection
        .prepare('SELECT sha256 FROM branch_objects WHERE name=? ORDER BY sha256')
        .all(branchName)
        .map(row => sqlText(row, 'sha256'));
    },
  };
}

export interface SalvageBranchObjectsReport {
  excluded: Array<{ namespace: string; id: string; reason: string }>;
  quarantined: Array<{ bucket: string; path: string; sha256: string; file: string }>;
}

/** Recover valid `branch_objects` rows and import their verified blob files during salvage. */
export function salvageBranchObjects(
  input: SqlConnection,
  sourceObjects: BlobStore,
  recovered: { connection: SqlConnection; objects: BlobStore; commit: Commit },
  output: string,
  report: SalvageBranchObjectsReport,
): number {
  const hasTable =
    input.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='branch_objects'").get() !== undefined;
  if (!hasTable) return 0;
  const rows = input.prepare('SELECT name, sha256 FROM branch_objects ORDER BY name, sha256').all();
  const validRows: Array<[string, string]> = [];
  for (const row of rows) {
    let name: string;
    let sha256: string;
    try {
      name = sqlText(row, 'name');
      sha256 = sqlText(row, 'sha256');
    } catch {
      report.excluded.push({ namespace: 'branches', id: String(row.name), reason: 'Invalid branch object row' });
      continue;
    }
    if (!BRANCH_NAME_PATTERN.test(name) || !SHA256_HEX.test(sha256)) {
      report.excluded.push({ namespace: 'branches', id: `${name}/${sha256}`, reason: 'Branch object validation failed' });
      continue;
    }
    const file = sourceObjects.path(sha256);
    if (!existsSync(file)) {
      report.excluded.push({ namespace: 'branches', id: `${name}/${sha256}`, reason: 'Missing branch object file' });
      continue;
    }
    if (hashFile(file) !== sha256) {
      mkdirSync(join(output, 'quarantine'), { recursive: true });
      copyFileSync(file, join(output, 'quarantine', sha256));
      const path = `${name}/${sha256}`;
      const alreadyQuarantined = report.quarantined.some(
        item => item.sha256 === sha256 && item.bucket === 'pyric-default' && item.path === path,
      );
      if (!alreadyQuarantined) {
        report.quarantined.push({ bucket: 'pyric-default', path, sha256, file: `quarantine/${sha256}` });
      }
      report.excluded.push({ namespace: 'branches', id: path, reason: QUARANTINE_REASON });
      continue;
    }
    const actualSize = statSync(file).size;
    if (recovered.objects.size(sha256) === undefined) {
      recovered.objects.importFile(file, { sha256, size: actualSize });
    }
    validRows.push([name, sha256]);
  }
  if (validRows.length > 0) {
    recovered.commit(() => {
      const insert = recovered.connection.prepare('INSERT OR IGNORE INTO branch_objects (name, sha256) VALUES (?, ?)');
      for (const [name, sha256] of validRows) insert.run(name, sha256);
    });
  }
  return validRows.length;
}
