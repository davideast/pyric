/**
 * Rules deployment + status over the worker port — Firestore and RTDB rulesets.
 */

import { nextId, rpc } from './core.js';
import { firestoreControlRpc, normalizeClientDatabaseId } from './firestore-database.js';
import type { ClientDb, ClientRtdb } from './handles.js';

// ─── setRules ────────────────────────────────────────────────────────────

/**
 * Deploy new rules to the worker's sandbox. Active onSnapshot listeners
 * that were allowed by the old rules may start receiving error callbacks
 * if the new rules deny them.
 */
export async function setRules(
  db: ClientDb,
  source: string,
  databaseId?: string,
): Promise<{ warnings: unknown[] }> {
  const effectiveDbId = normalizeClientDatabaseId(databaseId) ?? normalizeClientDatabaseId(db.databaseId);
  let targetDb: ClientDb;
  if (effectiveDbId === undefined) {
    targetDb = { __kind: 'client-db', type: 'firestore', port: db.port };
  } else {
    targetDb = { __kind: 'client-db', type: 'firestore', port: db.port, databaseId: effectiveDbId };
  }
  const result = await firestoreControlRpc(targetDb, {
    t: 'op',
    id: nextId(),
    method: 'setRules',
    source,
  });
  return result as { warnings: unknown[] };
}

export async function setFirestoreRules(
  db: ClientDb,
  source: string,
  databaseId?: string,
): Promise<{ ok: boolean; warnings: unknown[]; messages: unknown[] }> {
  const effectiveDbId = normalizeClientDatabaseId(databaseId) ?? normalizeClientDatabaseId(db.databaseId);
  let targetDb: ClientDb;
  if (effectiveDbId === undefined) {
    targetDb = { __kind: 'client-db', type: 'firestore', port: db.port };
  } else {
    targetDb = { __kind: 'client-db', type: 'firestore', port: db.port, databaseId: effectiveDbId };
  }
  const result = await firestoreControlRpc(targetDb, {
    t: 'op',
    id: nextId(),
    method: 'setFirestoreRules',
    source,
  });
  return result as { ok: boolean; warnings: unknown[]; messages: unknown[] };
}

export async function setDatabaseRules(
  db: ClientDb | ClientRtdb,
  source: unknown,
): Promise<{ ok: boolean; messages: unknown[] }> {
  const result = await rpc(db.port, {
    t: 'op',
    id: nextId(),
    method: 'setDatabaseRules',
    source,
  });
  return result as { ok: boolean; messages: unknown[] };
}

export interface RulesQueryOptions {
  instance?: string;
  bucket?: string;
}

export async function getActiveRules(
  db: ClientDb | ClientRtdb,
  service?: 'firestore' | 'database' | 'storage',
  options?: RulesQueryOptions,
): Promise<unknown> {
  const op = {
    t: 'op' as const,
    id: nextId(),
    method: 'getActiveRules' as const,
    service,
    ...(options?.instance !== undefined ? { instance: options.instance } : {}),
    ...(options?.bucket !== undefined ? { bucket: options.bucket } : {}),
  };
  if (service !== 'database' && service !== 'storage' && db.__kind === 'client-db' && db.databaseId !== undefined) {
    return firestoreControlRpc(db, op);
  }
  return rpc(db.port, op);
}

export async function getRulesStatus(
  db: ClientDb | ClientRtdb,
  service?: 'firestore' | 'database' | 'storage',
  options?: RulesQueryOptions,
): Promise<unknown> {
  const op = {
    t: 'op' as const,
    id: nextId(),
    method: 'getRulesStatus' as const,
    service,
    ...(options?.instance !== undefined ? { instance: options.instance } : {}),
    ...(options?.bucket !== undefined ? { bucket: options.bucket } : {}),
  };
  if (service !== 'database' && service !== 'storage' && db.__kind === 'client-db' && db.databaseId !== undefined) {
    return firestoreControlRpc(db, op);
  }
  return rpc(db.port, op);
}
