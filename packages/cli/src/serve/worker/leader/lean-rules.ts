/**
 * Linter-free, Storage-free Firestore and RTDB rules deployment for the lean
 * main-thread leader host, persisted through `LeaderRulesStore` so deployed
 * rules survive leader failover without reverting to default-open rules.
 */

import { FirebaseError } from 'pyric/app';
import { sandbox as rtdbSandbox } from 'pyric/database';
import {
  DEFAULT_FIRESTORE_DATABASE,
  assertValidFirestoreDatabaseDeclaration,
  isFirestoreDatabaseDeclared,
  normalizeFirestoreDatabaseId,
} from 'pyric/firestore/internal';
import {
  rulesSourceRejection,
  type RulesSourceRejection,
} from 'pyric/rules/internal';
import { rtdbRulesSourceRejection } from 'pyric/rules/internal/rtdb';
import { setRules as setFirestoreSandboxRules } from 'pyric/sandbox/firestore';
import { parseRtdbRulesText } from '../../../rtdb/rules-json.js';
import {
  bestEffortFlush,
  fail,
  ok,
  type ActiveRulesState,
  type HostCtx,
  type PortLike,
} from '../host-context.js';
import { firestoreDatabaseEntry } from '../host/firestore-databases.js';
import { rtdbInstance } from '../host/rtdb-instances.js';
import { restoreFirestoreSubscriptions } from '../host/subscriptions.js';
import type { OpMessage } from '../protocol.js';
import { requestDatabaseId } from '../request-database-id.js';
import {
  DEFAULT_RTDB_RULES_KEY,
  type LeaderRulesStore,
  type PersistedLeaderRules,
  type RtdbRulesObject,
} from './rules-store.js';

const LEAN_RULES_METHODS = new Set<string>([
  'setRules',
  'setFirestoreRules',
  'setDatabaseRules',
  'getActiveRules',
  'getRulesStatus',
]);

export function isLeanRulesOp(method: OpMessage['method']): boolean {
  return LEAN_RULES_METHODS.has(method);
}

function formatFirestoreRejection(rejection: RulesSourceRejection): ActiveRulesState['messages'] {
  if (rejection.kind === 'parse') {
    return [{
      severity: 'error',
      text: `Firestore ${rejection.message}`,
      line: rejection.line,
      column: rejection.column,
    }];
  }
  return rejection.violations.map((violation) => {
    const entry: ActiveRulesState['messages'][number] = {
      severity: 'error',
      text: violation.message,
    };
    if (violation.line !== undefined) entry.line = violation.line;
    if (violation.column !== undefined) entry.column = violation.column;
    return entry;
  });
}

function normalizeRtdbRules(source: unknown): RtdbRulesObject | null {
  if (source === null) return null;
  if (typeof source === 'string') {
    return parseRtdbRulesText(
      source,
      (reason) => new Error(`RTDB rules did not parse: ${reason.message}.`),
    );
  }
  if (typeof source === 'object' && !Array.isArray(source)) {
    return source as RtdbRulesObject;
  }
  throw new Error('RTDB rules must be a rules JSON object or JSON string.');
}

function readFirestoreRulesState(ctx: HostCtx, normalizedDb: string): ActiveRulesState | undefined {
  if (normalizedDb === DEFAULT_FIRESTORE_DATABASE) {
    return ctx.activeRules?.firestore;
  }
  if (!isFirestoreDatabaseDeclared(ctx.sandbox, normalizedDb)) {
    return undefined;
  }
  return firestoreDatabaseEntry(ctx, normalizedDb).rules;
}

function writeFirestoreRulesState(
  ctx: HostCtx,
  normalizedDb: string,
  state: ActiveRulesState,
): void {
  if (normalizedDb === DEFAULT_FIRESTORE_DATABASE) {
    ctx.activeRules ??= {};
    ctx.activeRules.firestore = state;
    return;
  }
  firestoreDatabaseEntry(ctx, normalizedDb).rules = state;
}

function applyLeanFirestoreRules(
  ctx: HostCtx,
  source: string,
  databaseId?: string,
): { ok: boolean; normalizedDb: string; warnings: unknown[]; messages: ActiveRulesState['messages'] } {
  const normalizedDb = assertValidFirestoreDatabaseDeclaration(databaseId ?? DEFAULT_FIRESTORE_DATABASE);
  const previous = readFirestoreRulesState(ctx, normalizedDb);
  const lastKnownGood = previous?.status === 'active' ? previous.source : previous?.lastKnownGood;
  const rejection = rulesSourceRejection(source);
  if (rejection !== null) {
    const messages = formatFirestoreRejection(rejection);
    const errorState: ActiveRulesState = {
      source: previous?.source,
      updatedAt: Date.now(),
      status: 'error',
      messages,
    };
    if (lastKnownGood !== undefined) errorState.lastKnownGood = lastKnownGood;
    if (normalizedDb === DEFAULT_FIRESTORE_DATABASE || isFirestoreDatabaseDeclared(ctx.sandbox, normalizedDb)) {
      writeFirestoreRulesState(ctx, normalizedDb, errorState);
    }
    return { ok: false, normalizedDb, warnings: [], messages };
  }

  const targetDb = normalizedDb === DEFAULT_FIRESTORE_DATABASE ? undefined : normalizedDb;
  const result = setFirestoreSandboxRules(ctx.sandbox, source, targetDb);
  const messages: ActiveRulesState['messages'] = [];
  for (const warning of result.warnings ?? []) {
    let severity: 'info' | 'warn' | 'error' = 'info';
    if (warning.severity === 'error') severity = 'error';
    else if (warning.severity === 'warning') severity = 'warn';
    messages.push({ severity, text: String(warning.message ?? warning) });
  }
  writeFirestoreRulesState(ctx, normalizedDb, {
    source,
    lastKnownGood: source,
    updatedAt: Date.now(),
    status: 'active',
    messages,
  });
  return { ok: true, normalizedDb, warnings: result.warnings ?? [], messages };
}

function applyLeanDatabaseRules(
  ctx: HostCtx,
  instance: string | undefined,
  source: unknown,
): { ok: boolean; storeKey: string; rules: RtdbRulesObject | null; messages: ActiveRulesState['messages'] } {
  const entry = rtdbInstance(ctx, instance);
  const storeKey = entry.selector ?? DEFAULT_RTDB_RULES_KEY;
  const rules = normalizeRtdbRules(source);
  const previous = entry.rules?.status === 'active' ? entry.rules.source : entry.rules?.lastKnownGood;
  const rejection = rules === null ? null : rtdbRulesSourceRejection(rules);
  if (rejection !== null) {
    const messages: ActiveRulesState['messages'] = [{ severity: 'error', text: rejection.message }];
    const errorState: ActiveRulesState = {
      source: entry.rules?.source,
      updatedAt: Date.now(),
      status: 'error',
      messages,
    };
    if (previous !== undefined) errorState.lastKnownGood = previous;
    entry.rules = errorState;
    return { ok: false, storeKey, rules: null, messages };
  }
  rtdbSandbox.setRules(entry.live, rules);
  const activeState: ActiveRulesState = {
    source: rules,
    lastKnownGood: rules,
    updatedAt: Date.now(),
    status: 'active',
    messages: [],
  };
  if (typeof source === 'string') activeState.rawText = source;
  entry.rules = activeState;
  return { ok: true, storeKey, rules, messages: [] };
}

/** Apply initial defaults and overlay any persisted runtime rules before serving traffic. */
export function restoreLeanLeaderRules(
  ctx: HostCtx,
  persisted: PersistedLeaderRules,
  defaults: {
    readonly firestoreRules?: string;
    readonly databaseRules?: RtdbRulesObject | null;
  },
): void {
  if (
    defaults.firestoreRules !== undefined &&
    !Object.hasOwn(persisted.firestore, DEFAULT_FIRESTORE_DATABASE)
  ) {
    const applied = applyLeanFirestoreRules(ctx, defaults.firestoreRules);
    if (!applied.ok) {
      throw new Error(applied.messages.map((m) => m.text).join('; '));
    }
  }
  for (const [dbId, source] of Object.entries(persisted.firestore)) {
    const applied = applyLeanFirestoreRules(ctx, source, dbId);
    if (!applied.ok) {
      throw new Error(applied.messages.map((m) => m.text).join('; '));
    }
  }

  if (
    defaults.databaseRules !== undefined &&
    !Object.hasOwn(persisted.database, DEFAULT_RTDB_RULES_KEY)
  ) {
    const applied = applyLeanDatabaseRules(ctx, undefined, defaults.databaseRules);
    if (!applied.ok) {
      throw new Error(applied.messages.map((m) => m.text).join('; '));
    }
  }
  for (const [storeKey, rules] of Object.entries(persisted.database)) {
    const instance = storeKey === DEFAULT_RTDB_RULES_KEY ? undefined : storeKey;
    const applied = applyLeanDatabaseRules(ctx, instance, rules);
    if (!applied.ok) {
      throw new Error(applied.messages.map((m) => m.text).join('; '));
    }
  }
}

export async function handleLeanRulesOp(
  ctx: HostCtx,
  port: PortLike,
  msg: OpMessage,
  rulesStore: LeaderRulesStore,
): Promise<void> {
  switch (msg.method) {
    case 'setRules':
    case 'setFirestoreRules': {
      try {
        const dbId = requestDatabaseId(msg);
        const deployed = applyLeanFirestoreRules(ctx, msg.source, dbId);
        if (deployed.ok) {
          restoreFirestoreSubscriptions(ctx);
          await rulesStore.saveFirestore(deployed.normalizedDb, msg.source);
          if (dbId !== undefined) {
            await bestEffortFlush(ctx, msg.method);
          }
        }
        ok(port, msg.id, {
          warnings: deployed.warnings,
          messages: deployed.messages,
          ok: deployed.ok,
        });
      } catch (error) {
        fail(port, msg.id, error);
      }
      return;
    }
    case 'setDatabaseRules': {
      try {
        const deployed = applyLeanDatabaseRules(ctx, msg.instance, msg.source);
        if (deployed.ok) {
          await rulesStore.saveDatabase(deployed.storeKey, deployed.rules);
          await bestEffortFlush(ctx, msg.method);
        }
        ok(port, msg.id, { ok: deployed.ok, messages: deployed.messages });
      } catch (error) {
        fail(port, msg.id, error);
      }
      return;
    }
    case 'getActiveRules':
    case 'getRulesStatus': {
      try {
        if (msg.service === 'storage') {
          throw new FirebaseError(
            'unimplemented',
            'Cloud Storage is not included in the lean main-thread leader host.',
          );
        }
        const normalizedDb = normalizeFirestoreDatabaseId(requestDatabaseId(msg));
        const firestoreRules = readFirestoreRulesState(ctx, normalizedDb);
        if (msg.service === 'firestore') {
          ok(port, msg.id, firestoreRules ?? null);
          return;
        }
        const databaseRules = rtdbInstance(ctx, msg.instance).rules;
        if (msg.service === 'database') {
          ok(port, msg.id, databaseRules ?? null);
          return;
        }
        const combined: Record<string, unknown> = {};
        if (firestoreRules !== undefined) combined.firestore = firestoreRules;
        if (databaseRules !== undefined) combined.database = databaseRules;
        ok(port, msg.id, combined);
      } catch (error) {
        fail(port, msg.id, error);
      }
      return;
    }
    default:
      fail(port, msg.id, new Error(`Unknown method: ${String((msg as { method: unknown }).method)}`));
  }
}
