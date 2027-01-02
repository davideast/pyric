/**
 * Classic-script IIFE entry for `pyric-leader.iife.min.js`.
 *
 * Loaded after `pyric-rules.iife.min.js`, `pyric-core.iife.min.js`, and
 * `pyric-auth-rtdb.iife.min.js`. Attaches `globalThis.Pyric.leader` with the
 * main-thread leader host plus the matching Firestore, Auth, and Realtime
 * Database worker-client functions.
 */

import * as firestoreRefs from '../client/firestore-refs.js';
import * as firestoreReads from '../client/firestore-reads.js';
import * as firestoreWrites from '../client/firestore-writes.js';
import { withDatabaseId } from '../client/firestore-database.js';
import {
  getActiveRules,
  getRulesStatus,
  setDatabaseRules,
  setFirestoreRules,
  setRules,
} from '../client/rules.js';
import * as authClient from '../client/auth.js';
import { rtdbChild, rtdbGetDatabase, rtdbRef } from '../client/rtdb-references.js';
import { rtdbGet } from '../client/rtdb-reads.js';
import {
  rtdbPush,
  rtdbRemove,
  rtdbSet,
  rtdbSetPriority,
  rtdbSetWithPriority,
  rtdbUpdate,
} from '../client/rtdb-writes.js';
import {
  rtdbOff,
  rtdbOnChildAdded,
  rtdbOnChildChanged,
  rtdbOnChildMoved,
  rtdbOnChildRemoved,
  rtdbOnValue,
} from '../client/rtdb-listeners.js';
import { rtdbRunTransaction } from '../client/rtdb-transactions.js';
import { rtdbServerTimestamp } from '../client/rtdb-controls.js';
import { detectLeaderCapabilities } from './election.js';
import { connectLeaderSandbox } from './runtime.js';

export type PyricLeaderFirestore = Readonly<
  typeof firestoreRefs &
  typeof firestoreReads &
  typeof firestoreWrites & {
    withDatabaseId: typeof withDatabaseId;
    setRules: typeof setRules;
    setFirestoreRules: typeof setFirestoreRules;
    getActiveRules: typeof getActiveRules;
    getRulesStatus: typeof getRulesStatus;
  }
>;

export type PyricLeaderDatabase = Readonly<{
  getDatabase: typeof rtdbGetDatabase;
  ref: typeof rtdbRef;
  child: typeof rtdbChild;
  get: typeof rtdbGet;
  set: typeof rtdbSet;
  setPriority: typeof rtdbSetPriority;
  setWithPriority: typeof rtdbSetWithPriority;
  update: typeof rtdbUpdate;
  remove: typeof rtdbRemove;
  push: typeof rtdbPush;
  onValue: typeof rtdbOnValue;
  onChildAdded: typeof rtdbOnChildAdded;
  onChildChanged: typeof rtdbOnChildChanged;
  onChildMoved: typeof rtdbOnChildMoved;
  onChildRemoved: typeof rtdbOnChildRemoved;
  off: typeof rtdbOff;
  runTransaction: typeof rtdbRunTransaction;
  serverTimestamp: typeof rtdbServerTimestamp;
  setRules: typeof setDatabaseRules;
  getActiveRules: typeof getActiveRules;
  getRulesStatus: typeof getRulesStatus;
}>;

export interface PyricLeaderNamespace {
  readonly connect: typeof connectLeaderSandbox;
  readonly detectCapabilities: typeof detectLeaderCapabilities;
  readonly firestore: PyricLeaderFirestore;
  readonly auth: Readonly<typeof authClient>;
  readonly database: PyricLeaderDatabase;
}

export const leader: PyricLeaderNamespace = Object.freeze({
  connect: connectLeaderSandbox,
  detectCapabilities: detectLeaderCapabilities,
  firestore: Object.freeze({
    ...firestoreRefs,
    ...firestoreReads,
    ...firestoreWrites,
    withDatabaseId,
    setRules,
    setFirestoreRules,
    getActiveRules,
    getRulesStatus,
  }),
  auth: Object.freeze({
    ...authClient,
  }),
  database: Object.freeze({
    getDatabase: rtdbGetDatabase,
    ref: rtdbRef,
    child: rtdbChild,
    get: rtdbGet,
    set: rtdbSet,
    setPriority: rtdbSetPriority,
    setWithPriority: rtdbSetWithPriority,
    update: rtdbUpdate,
    remove: rtdbRemove,
    push: rtdbPush,
    onValue: rtdbOnValue,
    onChildAdded: rtdbOnChildAdded,
    onChildChanged: rtdbOnChildChanged,
    onChildMoved: rtdbOnChildMoved,
    onChildRemoved: rtdbOnChildRemoved,
    off: rtdbOff,
    runTransaction: rtdbRunTransaction,
    serverTimestamp: rtdbServerTimestamp,
    setRules: setDatabaseRules,
    getActiveRules,
    getRulesStatus,
  }),
});

const target = (globalThis as { Pyric?: Record<string, unknown> }).Pyric;
if (target !== undefined && target !== null && typeof target === 'object') {
  target.leader = leader;
}
