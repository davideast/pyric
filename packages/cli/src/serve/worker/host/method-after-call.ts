/**
 * Post-call host side effects shared between the Node host (`hosted/runtime.ts`)
 * and the SharedWorker host (`worker/host/method.ts`) for method-record runs.
 *
 * Methods like `rules.set`, `sandbox.seed`, `sandbox.reset`, `sandbox.restore`,
 * `sandbox.seedFromFixture`, and `sandbox.promote` update active rules, Auth
 * port sessions, and Firestore snapshot listeners on `HostCtx`.
 */
import { sandbox as authSandbox } from 'pyric/auth';
import { sandbox as rtdbSandbox } from 'pyric/database';
import { heldDatabaseInstances } from 'pyric/database/internal';
import { getActiveRules as getActiveDatabaseRules } from 'pyric/sandbox/database';
import { LOCKED_DATABASE_RULES } from 'pyric/sandbox/internal';
import type { OperationResult } from '../../../bridge/surface/types.js';
import type { HostCtx } from '../host-context.js';
import { ensureAuth, setPortSession } from '../host-auth.js';
import {
  deployFirestoreRulesToHost,
  resetHostSandbox,
  setDatabaseRules,
  syncFirestoreActiveRules,
} from './rules.js';
import { rtdbInstance } from './rtdb-instances.js';
import { restoreFirestoreSubscriptions } from './subscriptions.js';

/** Sign out any port whose session UID no longer exists in the sandbox user pool. */
export function reconcileDeletedPortSessions(ctx: HostCtx): void {
  if (!ctx.portSessions || ctx.portSessions.size === 0) return;
  const knownUids = new Set(authSandbox.listUsers(ensureAuth(ctx)).map(user => user.uid));
  for (const [port, session] of [...ctx.portSessions.entries()]) {
    if (session !== null && !knownUids.has(session.user.uid)) {
      setPortSession(ctx, port, null);
      ctx.portSessions.delete(port);
    }
  }
}

/**
 * Synchronize the default RTDB instance's tracked active rules from the sandbox,
 * and re-apply named instance rules after checkpoint restore or branch promote.
 */
export function syncDatabaseActiveRulesFromSandbox(
  ctx: HostCtx,
  reapplyNamedInstances = false,
): void {
  const defaultRtdb = rtdbInstance(ctx);
  const active = getActiveDatabaseRules(defaultRtdb.live);
  if (active !== null) {
    defaultRtdb.rules = {
      source: structuredClone(active),
      lastKnownGood: structuredClone(active),
      updatedAt: Date.now(),
      status: 'active',
      messages: [],
    };
  } else {
    delete defaultRtdb.rules;
  }
  if (reapplyNamedInstances) {
    for (const heldName of heldDatabaseInstances(ctx.sandbox)) {
      rtdbInstance(ctx, heldName);
    }
    for (const [, instance] of ctx.rtdbInstances?.entries() ?? []) {
      if (instance.selector === undefined) continue;
      const activeNamed = getActiveDatabaseRules(instance.live);
      if (activeNamed !== null) {
        instance.rules = {
          source: structuredClone(activeNamed),
          lastKnownGood: structuredClone(activeNamed),
          updatedAt: Date.now(),
          status: 'active',
          messages: [],
        };
      } else {
        delete instance.rules;
        const policy = ctx.rtdbDefaultPolicy ?? 'deny';
        rtdbSandbox.setDefaultPolicy(instance.live, policy);
        rtdbSandbox.setRules(instance.live, policy === 'allow' ? null : LOCKED_DATABASE_RULES);
      }
    }
  }
}

export interface RecordedRuleEvent {
  service: 'firestore' | 'database' | 'storage';
  source: string | null;
  instance?: string;
}

export interface MethodAfterCallOptions {
  ctx: HostCtx;
  key: string;
  args: Record<string, unknown>;
  outcome: OperationResult;
  onRuleRecorded?: (event: RecordedRuleEvent) => void;
}

/** Apply shared host effects after a successful method-record call. */
export function applyMethodAfterCall(options: MethodAfterCallOptions): void {
  const { ctx, key, args, outcome, onRuleRecorded } = options;
  if (!outcome.ok) return;

  if (key === 'rules.set') {
    if (args.service === 'firestore' && typeof args.rules === 'string') {
      let targetDb: string | undefined;
      if (typeof args.database === 'string' && args.database !== '') {
        targetDb = args.database;
      }
      deployFirestoreRulesToHost(ctx, args.rules, targetDb);
      restoreFirestoreSubscriptions(ctx);
      onRuleRecorded?.({ service: 'firestore', source: args.rules });
    } else if (args.service === 'database') {
      const dbSource = typeof args.rules === 'string'
        ? args.rules
        : args.rules === undefined
          ? null
          : JSON.stringify(args.rules);
      const rawInstance = typeof args.instance === 'string' ? args.instance : undefined;
      setDatabaseRules(ctx, rawInstance, dbSource);
      const targetSelector = rtdbInstance(ctx, rawInstance).selector;
      onRuleRecorded?.({
        service: 'database',
        ...(targetSelector === undefined ? {} : { instance: targetSelector }),
        source: dbSource,
      });
    } else if (args.service === 'storage') {
      onRuleRecorded?.({
        service: 'storage',
        source: typeof args.rules === 'string' ? args.rules : null,
      });
    }
    return;
  }

  if (key === 'sandbox.seed' || key === 'sandbox.seedFromFixture' || key === 'sandbox.promote') {
    syncFirestoreActiveRules(ctx);
    syncDatabaseActiveRulesFromSandbox(ctx, key === 'sandbox.promote');
    reconcileDeletedPortSessions(ctx);
    restoreFirestoreSubscriptions(ctx);
  }
}

/** Execute `sandbox.reset` inside the worker host with rules preservation and listener/session sync. */
export async function runWorkerResetMethod(
  ctx: HostCtx,
  args: Record<string, unknown>,
  call: () => Promise<OperationResult>,
): Promise<OperationResult> {
  const scope = typeof args.scope === 'string' ? args.scope : 'all';
  const outcome = await resetHostSandbox(ctx, scope, call);
  if (!outcome.ok) return outcome;
  if (scope === 'all') {
    reconcileDeletedPortSessions(ctx);
    restoreFirestoreSubscriptions(ctx);
  } else if (scope === 'firestore') {
    restoreFirestoreSubscriptions(ctx);
  } else if (scope === 'auth') {
    reconcileDeletedPortSessions(ctx);
  }
  return outcome;
}
