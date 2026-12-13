/**
 * Firestore-specific controls for the public `pyric/sandbox/firestore`
 * subpath.
 *
 * Registers the full Firestore rules linter and `2+modules` resolver on import
 * and delegates execution to the linter-free runtime controls module.
 */
import type { LocalSandbox, RemoteSandbox } from 'pyric/sandbox';
import {
  lintFirestoreRules,
  resolveModulesBrowser,
} from '@pyric/rules/internal/firestore-linter';
import { ensureFirestoreBackendRegistered } from './sandbox/register-backend.js';
import {
  registerFirestoreModuleResolver,
  registerFirestoreRulesLinter,
} from './sandbox/rules-linter-registry.js';
import {
  DEFAULT_FIRESTORE_DATABASE,
  MAX_FIRESTORE_DATABASES,
  declareFirestoreDatabase,
  getIndexes as getIndexesRuntime,
  inspect as inspectRuntime,
  isFirestoreDatabaseDeclared,
  isValidFirestoreDatabaseId,
  listDeclaredFirestoreDatabases,
  normalizeFirestoreDatabaseId,
  redo as redoRuntime,
  seedDocuments as seedDocumentsRuntime,
  setIndexes as setIndexesRuntime,
  setRules as setRulesRuntime,
  snapshotDocuments as snapshotDocumentsRuntime,
  undeclareFirestoreDatabase,
  undo as undoRuntime,
  type FirestoreInspectOptions,
  type FirestoreInspectReport,
  type FirestoreRedoSummary,
  type FirestoreUndoSummary,
} from './sandbox-controls-runtime.js';
import type { IndexesConfig, IndexesConfigEntry, IndexField } from '../indexes/types.js';
import type { DocumentData, LintResult } from './types.js';

export type { IndexesConfig, IndexesConfigEntry, IndexField };

export {
  DEFAULT_FIRESTORE_DATABASE,
  MAX_FIRESTORE_DATABASES,
  declareFirestoreDatabase,
  isFirestoreDatabaseDeclared,
  isValidFirestoreDatabaseId,
  listDeclaredFirestoreDatabases,
  normalizeFirestoreDatabaseId,
  undeclareFirestoreDatabase,
  type FirestoreInspectOptions,
  type FirestoreInspectReport,
  type FirestoreRedoSummary,
  type FirestoreUndoSummary,
};

function ensureFullFirestoreControls(): void {
  ensureFirestoreBackendRegistered();
  registerFirestoreRulesLinter(lintFirestoreRules);
  registerFirestoreModuleResolver(resolveModulesBrowser);
}

ensureFullFirestoreControls();

/** Load Firestore Rules into one sandbox database (declaring it when named) and notify its live listeners. */
export function setRules(sandbox: LocalSandbox, source: string, databaseId?: string): LintResult {
  ensureFullFirestoreControls();
  return setRulesRuntime(sandbox, source, databaseId);
}

/** Install or clear a sandbox database's `firestore.indexes.json` config. */
export function setIndexes(sandbox: LocalSandbox, config: IndexesConfig | null, databaseId?: string): void {
  ensureFullFirestoreControls();
  setIndexesRuntime(sandbox, config, databaseId);
}

/** Read back the installed Firestore index config for a database, or null if unconfigured. */
export function getIndexes(sandbox: LocalSandbox, databaseId?: string): IndexesConfig | null {
  ensureFullFirestoreControls();
  return getIndexesRuntime(sandbox, databaseId);
}

/** Replace Firestore documents in bulk, preserving rules and bypassing evaluation. */
export function seedDocuments(
  sandbox: LocalSandbox,
  documents: Record<string, DocumentData>,
  databaseId?: string,
): LintResult {
  ensureFullFirestoreControls();
  return seedDocumentsRuntime(sandbox, documents, databaseId);
}

/** Snapshot only Firestore documents without traversing other sandbox services. */
export function snapshotDocuments(
  sandbox: LocalSandbox,
  databaseId?: string,
): Record<string, DocumentData> {
  ensureFullFirestoreControls();
  return snapshotDocumentsRuntime(sandbox, databaseId);
}

/** Inspect Firestore rules, documents, and recent requests in one sandbox. */
export function inspect(
  sandbox: LocalSandbox,
  options: FirestoreInspectOptions = {},
): FirestoreInspectReport {
  ensureFullFirestoreControls();
  return inspectRuntime(sandbox, options);
}

/** Undo the most recent write operation in `databaseId` (defaults to `(default)`). */
export function undo(sandbox: LocalSandbox, databaseId?: string): FirestoreUndoSummary {
  ensureFullFirestoreControls();
  return undoRuntime(sandbox, databaseId);
}

/** Redo the most recently undone write operation in `databaseId` (defaults to `(default)`). */
export function redo(sandbox: LocalSandbox, databaseId?: string): FirestoreRedoSummary {
  ensureFullFirestoreControls();
  return redoRuntime(sandbox, databaseId);
}

type Assert<T extends true> = T;
type RemoteSandboxIsRejectedByControls = Assert<
  RemoteSandbox extends Parameters<typeof setRules>[0] ? false : true
>;
