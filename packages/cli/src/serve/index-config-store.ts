import { createHash, randomUUID } from 'node:crypto';
import { readFile, mkdir, rename, writeFile, rm } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { analyzeServiceIndex, indexService, isDatabaseIndexQuery, readIndexConfig, type ServiceIndexQuery, type ServiceIndexConfig } from 'pyric/sandbox/internal';
import { readDatabaseIndexConfig, patchDatabaseIndex } from './database-index-config.js';
import { resolveWorkspacePath } from './studio/disk-workspace.js';

async function readOptional(path: string): Promise<string | null> {
  try { return await readFile(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

export type ConfiguredIndexRecord = {
  status: 'configured';
  service: 'firestore' | 'rtdb';
  path: string;
  config: ServiceIndexConfig;
  revision: string;
};

export type UnconfiguredIndexRecord = {
  status: 'unconfigured';
  service: 'firestore' | 'rtdb';
  path: null;
  config: null;
  revision: string;
};

/** A firebase.json this page cannot edit indexes for, with the reason. */
export type UnavailableIndexRecord = {
  status: 'unavailable';
  service: 'firestore' | 'rtdb';
  path: null;
  config: null;
  revision: string;
  reason: string;
};

export type IndexConfigRecord = ConfiguredIndexRecord | UnconfiguredIndexRecord | UnavailableIndexRecord;

/**
 * The distinct files a firebase.json section names in `field`. A section is
 * one object, or a list with one entry per database.
 */
function configuredPaths(section: unknown, field: 'rules' | 'indexes'): unknown[] {
  if (section === undefined || section === null) return [];
  const entries: unknown[] = Array.isArray(section) ? section : [section];
  const paths = entries.map(entry => (entry as Record<string, unknown> | null)?.[field]).filter(path => path !== undefined && path !== null);
  return [...new Set(paths)];
}

/** The existing Firebase config selects the only writable file. No path comes from the browser. */
export function createIndexConfigStore(
  projectDir: string,
  options: { onApplied?: (service: 'firestore' | 'rtdb') => Promise<void> | void } = {},
) {
  const root = resolve(projectDir);
  let queue = Promise.resolve();
  async function read(service?: 'firestore' | 'rtdb'): Promise<IndexConfigRecord> {
    const firebase = await readOptional(resolveWorkspacePath(root, 'firebase.json'));
    if (firebase === null) {
      return { status: 'unconfigured', service: service ?? 'firestore', path: null, config: null, revision: '' };
    }
    const setup = JSON.parse(firebase);
    const targetService: 'firestore' | 'rtdb' = service ?? (
      configuredPaths(setup.firestore, 'indexes').length > 0 ? 'firestore' :
      configuredPaths(setup.database, 'rules').length > 0 ? 'rtdb' :
      'firestore'
    );
    const key = targetService === 'rtdb' ? 'database.rules' : 'firestore.indexes';
    const paths = targetService === 'rtdb' ? configuredPaths(setup.database, 'rules') : configuredPaths(setup.firestore, 'indexes');
    if (paths.length === 0) {
      return { status: 'unconfigured', service: targetService, path: null, config: null, revision: '' };
    }
    if (paths.length > 1) {
      const files = targetService === 'rtdb' ? 'rules' : 'indexes';
      const reason = `The databases in firebase.json use different ${files} files (${paths.join(', ')}). Add the index to the file for the database the query runs on.`;
      return { status: 'unavailable', service: targetService, path: null, config: null, revision: '', reason };
    }
    const path = paths[0];
    if (typeof path !== 'string' || !path || isAbsolute(path)) throw new Error(`Set ${key} in firebase.json to a project-relative file.`);
    const absolute = resolveWorkspacePath(root, path);
    const contents = await readOptional(absolute);
    if (targetService === 'rtdb' && contents === null) throw new Error('The configured database rules file does not exist.');
    let config: ServiceIndexConfig;
    if (targetService === 'rtdb') config = readDatabaseIndexConfig(contents!);
    else config = readIndexConfig(contents === null ? { indexes: [], fieldOverrides: [] } : JSON.parse(contents));
    const revision = createHash('sha256').update(JSON.stringify([firebase, contents])).digest('hex');
    return { status: 'configured', service: targetService, path, config, revision };
  }
  async function preview(query: ServiceIndexQuery) {
    const current = await read(indexService(query));
    if (current.status === 'unavailable') throw new Error(current.reason);
    if (current.status === 'unconfigured' || !current.path || !current.config) {
      const key = indexService(query) === 'rtdb' ? 'database.rules' : 'firestore.indexes';
      throw new Error(`Set ${key} in firebase.json to a project-relative file.`);
    }
    const finding = analyzeServiceIndex(query, current.config);
    if (finding.status !== 'missing' || finding.editBlocked) return { ...current, finding, addition: null };
    return { ...current, finding, addition: finding.index };
  }
  function apply(query: ServiceIndexQuery, revision: string) {
    const action = queue.then(async () => {
      const current = await preview(query);
      if (current.revision !== revision) throw new Error('The index configuration changed. Preview the change again.');
      if (!current.addition) return current;
      const absolute = resolveWorkspacePath(root, current.path);
      await mkdir(dirname(absolute), { recursive: true });
      const temporary = `${absolute}.${randomUUID()}.tmp`;
      try {
        let contents: string;
        if (isDatabaseIndexQuery(query) && 'indexOn' in current.addition) {
          contents = patchDatabaseIndex(await readFile(absolute, 'utf8'), query, current.addition);
        } else if ('indexes' in current.config) {
          contents = `${JSON.stringify({ ...current.config, indexes: [...current.config.indexes, current.addition] }, null, 2)}\n`;
        } else {
          throw new Error('The configuration does not match the index service.');
        }
        await writeFile(temporary, contents, { flag: 'wx' });
        // Detect edits made while the preview was being prepared or written.
        if ((await read(indexService(query))).revision !== revision) throw new Error('The index configuration changed. Preview the change again.');
        await rename(temporary, resolveWorkspacePath(root, current.path));
      } finally { await rm(temporary, { force: true }); }
      try { await options.onApplied?.(indexService(query)); } catch { /* watcher / reload reports separately */ }
      return preview(query);
    });
    queue = action.then(() => {}, () => {});
    return action;
  }
  return { read, preview, apply };
}
export type IndexConfigStore = ReturnType<typeof createIndexConfigStore>;
