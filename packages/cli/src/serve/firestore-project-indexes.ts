/**
 * Per-database Firestore project index loading, install wiring, and hot-reload
 * controller for `createSandboxSession` and the in-process bridge.
 *
 * Mirrors #1452 fallback rules:
 * - object/array `firebase.json` firestore entries only enforce `indexes` files
 *   explicitly named in `firebase.json`.
 * - an absent `firestore` block (or no `firebase.json`) falls back to
 *   `<projectDir>/firestore.indexes.json` for `(default)` when present.
 * - a missing file on disk never blocks startup and leaves that database in
 *   warn-once mode (per issue #1374 decision 1).
 */
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { LocalSandbox } from 'pyric/sandbox';
import { declareFirestoreDatabase, setIndexes } from 'pyric/sandbox/firestore';
import {
  DEFAULT_FIRESTORE_DATABASE,
  firestoreRulesConfig,
  isValidFirestoreDatabaseConfigId,
  readIndexConfig,
  type FirestoreRulesConfig,
  type IndexesConfig,
} from 'pyric/sandbox/internal';
import { readFirebaseRcSync, type FirebaseJson, type FirebaseRc } from '../cli/firebase-json.js';
import type { RulesDestination } from './init-payload.js';
import type { FirestoreIndexesUpdate } from './firestore-rules-install.js';
import type { FirestoreRulesProject } from './firestore-project-rules.js';

export interface FirestoreIndexTarget {
  readonly database: string;
  readonly path: string;
}

export interface PendingFirestoreIndexTarget {
  readonly target: string;
  readonly path: string;
}

export interface LoadedProjectFirestoreIndexes {
  readonly targets: FirestoreIndexTarget[];
  readonly pendingTargets: PendingFirestoreIndexTarget[];
  readonly byDatabase: Map<string, IndexesConfig>;
  readonly byPendingTarget: Map<string, IndexesConfig>;
}

function projectPath(cwd: string, file: string): string {
  return isAbsolute(file) ? file : join(cwd, file);
}

function resolveTargets(
  cwd: string,
  config: FirebaseJson | null,
  project: FirestoreRulesProject = {},
): { targets: FirestoreIndexTarget[]; pendingTargets: PendingFirestoreIndexTarget[] } {
  let rc: FirebaseRc | null | undefined;
  const readRc = (): FirebaseRc | null => {
    if (rc === undefined) rc = project.readRc !== undefined ? project.readRc() : readFirebaseRcSync(cwd);
    return rc;
  };
  let resolved: FirestoreRulesConfig;
  try {
    resolved = firestoreRulesConfig(config?.firestore, {
      targetDatabases: (target) => {
        if (project.projectId === undefined) return [];
        return readRc()?.targets?.[project.projectId]?.firestore?.[target] ?? [];
      },
      resolveFile: (file) => projectPath(cwd, file),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`pyric sandbox: ${detail}`);
  }
  const targets: FirestoreIndexTarget[] = [];
  if (resolved.form === 'absent') {
    targets.push({ database: DEFAULT_FIRESTORE_DATABASE, path: join(cwd, 'firestore.indexes.json') });
  } else {
    for (const entry of resolved.databases) {
      if (!isValidFirestoreDatabaseConfigId(entry.database) || entry.indexesFile === undefined) continue;
      targets.push({ database: entry.database, path: entry.indexesFile });
    }
  }
  const pendingTargets: PendingFirestoreIndexTarget[] = [];
  for (const entry of resolved.unresolved) {
    if (entry.indexesFile !== undefined) {
      pendingTargets.push({ target: entry.target, path: entry.indexesFile });
    }
  }
  return { targets, pendingTargets };
}

function parseIndexes(raw: string, path: string): IndexesConfig {
  try {
    return structuredClone(readIndexConfig(JSON.parse(raw)));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`pyric sandbox: invalid Firestore indexes at ${path}: ${detail}`);
  }
}

async function readIndexesIfPresent(path: string): Promise<IndexesConfig | null> {
  try {
    return parseIndexes(await readFile(path, 'utf8'), path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function loadProjectFirestoreIndexes(
  cwd: string,
  config: FirebaseJson | null,
  project: FirestoreRulesProject = {},
): Promise<LoadedProjectFirestoreIndexes> {
  const { targets, pendingTargets } = resolveTargets(cwd, config, project);
  const byDatabase = new Map<string, IndexesConfig>();
  const byPendingTarget = new Map<string, IndexesConfig>();
  const cache = new Map<string, IndexesConfig | null>();
  const load = async (path: string): Promise<IndexesConfig | null> => {
    if (cache.has(path)) {
      const cached = cache.get(path) ?? null;
      return cached === null ? null : structuredClone(cached);
    }
    const loaded = await readIndexesIfPresent(path);
    cache.set(path, loaded);
    return loaded === null ? null : structuredClone(loaded);
  };
  for (const target of targets) {
    const loaded = await load(target.path);
    if (loaded !== null) byDatabase.set(target.database, loaded);
  }
  for (const target of pendingTargets) {
    const loaded = await load(target.path);
    if (loaded !== null) byPendingTarget.set(target.target, loaded);
  }
  return { targets, pendingTargets, byDatabase, byPendingTarget };
}

export function loadInProcessFirestoreProjectIndexes(
  sandbox: LocalSandbox,
  cwd: string,
  config: FirebaseJson | null,
  project: FirestoreRulesProject,
  onWarning: (message: string) => void,
): void {
  const { targets } = resolveTargets(cwd, config, project);
  for (const target of targets) {
    if (!existsSync(target.path)) continue;
    try {
      const parsed = parseIndexes(readFileSync(target.path, 'utf8'), target.path);
      if (target.database !== DEFAULT_FIRESTORE_DATABASE) {
        declareFirestoreDatabase(sandbox, target.database, { locked: true });
        setIndexes(sandbox, parsed, target.database);
      } else {
        setIndexes(sandbox, parsed);
      }
    } catch (error) {
      onWarning(error instanceof Error ? error.message : String(error));
    }
  }
}

export interface FirestoreIndexesReloadResult {
  readonly file: string;
  readonly database?: string;
  readonly target?: string;
  readonly kind: 'reloaded' | 'removed' | 'unchanged' | 'rejected';
  readonly clients?: number;
  readonly error?: Error;
}

export interface FirestoreIndexesControllerDeps {
  readonly loaded: LoadedProjectFirestoreIndexes;
  readonly broadcast: (event: string, data: unknown) => void;
  readonly clientCount: () => number;
  readonly deployHosted?: (source: string | null, destination?: RulesDestination) => Promise<void>;
}

export function createFirestoreIndexesController(deps: FirestoreIndexesControllerDeps) {
  const liveByDb = new Map<string, IndexesConfig>(deps.loaded.byDatabase);
  const liveByTarget = new Map<string, IndexesConfig>(deps.loaded.byPendingTarget);

  const payloadMap = (): Record<string, IndexesConfig> | undefined => {
    if (liveByDb.size === 0) return undefined;
    const out: Record<string, IndexesConfig> = {};
    for (const [dbId, config] of liveByDb) out[dbId] = structuredClone(config);
    return out;
  };

  const pendingIndexes = (target: string): IndexesConfig | null => {
    const found = liveByTarget.get(target);
    return found === undefined ? null : structuredClone(found);
  };

  const files = (): string[] => [
    ...new Set([
      ...deps.loaded.targets.map((t) => t.path),
      ...deps.loaded.pendingTargets.map((t) => t.path),
    ]),
  ];

  const reloadOne = async (
    file: string,
    kind: 'database' | 'target',
    name: string,
  ): Promise<FirestoreIndexesReloadResult> => {
    const map = kind === 'database' ? liveByDb : liveByTarget;
    const base = kind === 'database' ? { file, database: name } : { file, target: name };
    let next: IndexesConfig | null;
    try {
      next = await readIndexesIfPresent(file);
    } catch (error) {
      return { ...base, kind: 'rejected', error: error instanceof Error ? error : new Error(String(error)) };
    }
    const prev = map.get(name) ?? null;
    const nextJson = next === null ? null : JSON.stringify(next);
    const prevJson = prev === null ? null : JSON.stringify(prev);
    if (nextJson === prevJson) return { ...base, kind: 'unchanged' };
    const destination: RulesDestination | undefined = kind === 'target'
      ? { target: name }
      : (name === DEFAULT_FIRESTORE_DATABASE ? undefined : name);
    try {
      await deps.deployHosted?.(nextJson, destination);
    } catch (error) {
      return { ...base, kind: 'rejected', error: error instanceof Error ? error : new Error(String(error)) };
    }
    if (next === null) map.delete(name);
    else map.set(name, next);
    const update: FirestoreIndexesUpdate = kind === 'target'
      ? { target: name, indexes: next }
      : { database: name, indexes: next };
    deps.broadcast('firestore-indexes-update', update);
    return { ...base, kind: next === null ? 'removed' : 'reloaded', clients: deps.clientCount() };
  };

  const reload = async (changedFile?: string): Promise<FirestoreIndexesReloadResult[]> => {
    const results: FirestoreIndexesReloadResult[] = [];
    for (const target of deps.loaded.targets) {
      if (changedFile !== undefined && target.path !== changedFile) continue;
      results.push(await reloadOne(target.path, 'database', target.database));
    }
    for (const target of deps.loaded.pendingTargets) {
      if (changedFile !== undefined && target.path !== changedFile) continue;
      results.push(await reloadOne(target.path, 'target', target.target));
    }
    return results;
  };

  return { payloadMap, pendingIndexes, files, reload };
}

export type FirestoreIndexesController = ReturnType<typeof createFirestoreIndexesController>;
