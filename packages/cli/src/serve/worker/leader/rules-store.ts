/**
 * Durable leader metadata (monotonic election term + instance id), deployed
 * Firestore/RTDB rules persistence, and write fencing for retired leaders.
 *
 * Stored under a separate `PersistenceBackend` key (`<key>:leader-meta`) so
 * the sandbox's chunked snapshot loader never interprets metadata or rules as
 * Firestore document buckets.
 */

import { FirebaseError } from 'pyric/app';
import type { PersistenceBackend } from 'pyric/sandbox';
import { randomUuid } from 'pyric/sandbox/internal';

const META_RECORD = 'meta';
const RULES_RECORD = 'rules';
export const DEFAULT_RTDB_RULES_KEY = '(default)';

export interface RtdbRulesObject {
  rules: Record<string, unknown>;
}

export interface PersistedLeaderRules {
  readonly firestore: Record<string, string>;
  readonly database: Record<string, RtdbRulesObject | null>;
}

export interface LeaderTermState {
  readonly term: number;
  readonly instanceId: string;
}

export interface LeaderRulesStore {
  load(): Promise<PersistedLeaderRules>;
  saveFirestore(databaseId: string, source: string): Promise<void>;
  saveDatabase(instanceKey: string, rules: RtdbRulesObject | null): Promise<void>;
}

export interface FencedPersistenceBackend {
  readonly backend: PersistenceBackend;
  /** Permanently block any subsequent write or clear from this leader tenure. */
  fence(): void;
  isFenced(): boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function setOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function fencedError(): FirebaseError {
  return new FirebaseError('unavailable', 'The leader sandbox has stepped down and cannot persist writes.');
}

/**
 * Wrap a {@link PersistenceBackend} so a retired leader can never overwrite
 * IndexedDB records after releasing the Web Lock.
 */
export function createFencedBackend(underlying: PersistenceBackend): FencedPersistenceBackend {
  let fenced = false;
  const assertOpen = (): void => {
    if (fenced) throw fencedError();
  };

  const backend: PersistenceBackend = {
    get retryFailedFlush() {
      return fenced ? false : underlying.retryFailedFlush;
    },
    getRecord(key, recordId) {
      return underlying.getRecord(key, recordId);
    },
    listRecords(key) {
      return underlying.listRecords(key);
    },
    async putRecords(key, records) {
      assertOpen();
      await underlying.putRecords(key, records);
    },
    async deleteRecords(key, recordIds) {
      assertOpen();
      await underlying.deleteRecords(key, recordIds);
    },
    async clear(key) {
      assertOpen();
      await underlying.clear(key);
    },
  };

  if (underlying.applyChanges !== undefined) {
    const apply = underlying.applyChanges.bind(underlying);
    backend.applyChanges = async (key, changed, removed, serializedChanged) => {
      assertOpen();
      await apply(key, changed, removed, serializedChanged);
    };
  }
  if (underlying.estimate !== undefined) {
    backend.estimate = underlying.estimate.bind(underlying);
  }

  return {
    backend,
    fence(): void {
      fenced = true;
    },
    isFenced(): boolean {
      return fenced;
    },
  };
}

/**
 * Atomically (under the exclusive leader lock) increment and persist the
 * monotonic leader term while keeping a stable sandbox `instanceId`.
 */
export async function advanceLeaderTerm(
  backend: PersistenceBackend,
  metaKey: string,
  observedTerm: number,
): Promise<LeaderTermState> {
  const raw = await backend.getRecord(metaKey, META_RECORD);
  let previousTerm = 0;
  let instanceId = '';
  if (isRecord(raw)) {
    if (typeof raw.term === 'number' && Number.isSafeInteger(raw.term) && raw.term >= 0) {
      previousTerm = raw.term;
    }
    if (typeof raw.instanceId === 'string' && raw.instanceId.length > 0) {
      instanceId = raw.instanceId;
    }
  }
  if (instanceId.length === 0) {
    instanceId = randomUuid();
  }
  const term = Math.max(previousTerm, observedTerm) + 1;
  await backend.putRecords(metaKey, new Map([[META_RECORD, { term, instanceId }]]));
  return { term, instanceId };
}

function parsePersistedRules(raw: unknown): PersistedLeaderRules {
  const firestore: Record<string, string> = {};
  const database: Record<string, RtdbRulesObject | null> = {};
  if (!isRecord(raw)) return { firestore, database };

  if (isRecord(raw.firestore)) {
    for (const [dbId, source] of Object.entries(raw.firestore)) {
      if (typeof source === 'string') {
        setOwn(firestore, dbId, source);
      }
    }
  }
  if (isRecord(raw.database)) {
    for (const [instanceKey, entry] of Object.entries(raw.database)) {
      if (entry === null) {
        setOwn(database, instanceKey, null);
      } else if (isRecord(entry) && isRecord(entry.rules)) {
        setOwn(database, instanceKey, { rules: structuredClone(entry.rules) });
      }
    }
  }
  return { firestore, database };
}

/**
 * Create a serialized rules store so runtime `setRules` and `setDatabaseRules`
 * survive leader failover instead of reverting to default-open rules.
 */
export function createLeaderRulesStore(
  backend: PersistenceBackend,
  metaKey: string,
): LeaderRulesStore {
  let state: PersistedLeaderRules = { firestore: {}, database: {} };
  let writeChain: Promise<void> = Promise.resolve();

  const persist = (): Promise<void> => {
    const snapshot: PersistedLeaderRules = {
      firestore: structuredClone(state.firestore),
      database: structuredClone(state.database),
    };
    const next = writeChain.then(() =>
      backend.putRecords(metaKey, new Map([[RULES_RECORD, snapshot]])),
    );
    writeChain = next.then(
      () => {},
      () => {},
    );
    return next;
  };

  return {
    async load(): Promise<PersistedLeaderRules> {
      const raw = await backend.getRecord(metaKey, RULES_RECORD);
      state = parsePersistedRules(raw);
      return {
        firestore: structuredClone(state.firestore),
        database: structuredClone(state.database),
      };
    },
    saveFirestore(databaseId: string, source: string): Promise<void> {
      setOwn(state.firestore, databaseId, source);
      return persist();
    },
    saveDatabase(instanceKey: string, rules: RtdbRulesObject | null): Promise<void> {
      const cloned = rules === null ? null : structuredClone(rules);
      setOwn(state.database, instanceKey, cloned);
      return persist();
    },
  };
}
