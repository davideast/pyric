/** RTDB-specific owner controls for the public `pyric/sandbox/database` seam. */
import type { LocalSandbox } from 'pyric/sandbox';

import { getOrCreateBackend } from './sandbox/backend-for.js';
import type { RtdbBackend } from './sandbox/backend.js';
import type { JsonValue } from './sandbox/data-tree.js';
import { TARGET_SYMBOL, targetOf } from './routing.js';
import { notifySandboxSeeded } from '../sandbox/tab-sync/seed-state.js';

export { stripJsonComments, toStrictRulesJson } from '@pyric/rules/internal/rtdb-runtime';

export type RtdbRulesJson = { rules: Record<string, unknown> };

/** Target accepting either a LocalSandbox root or a branded Database handle. */
export type RtdbTarget = LocalSandbox | { [TARGET_SYMBOL]: unknown };

function backendOf(target: RtdbTarget): RtdbBackend {
  if (target && typeof target === 'object' && TARGET_SYMBOL in target) {
    return targetOf(target).backend;
  }
  return getOrCreateBackend(target as LocalSandbox);
}

/** Set default access policy when no rules are loaded ('allow' or 'deny'). Internal test/dev harness control. */
export function setDefaultPolicy(
  target: RtdbTarget,
  policy: 'allow' | 'deny',
): void {
  backendOf(target).setDefaultPolicy(policy);
}

/** Replace the active RTDB rules. Pass `null` to restore default deny. */
export function setRules(
  target: RtdbTarget,
  rules: RtdbRulesJson | null,
): void {
  backendOf(target).setRules(rules);
}

/** Read the currently active rules as detached JSON. */
export function getActiveRules(target: RtdbTarget): RtdbRulesJson | null {
  return backendOf(target).getActiveRules();
}

/** Replace RTDB data in bulk without applying security rules. */
export function setData(
  target: RtdbTarget,
  data: Record<string, unknown>,
): void {
  const backend = backendOf(target);
  backend.setData(data as Record<string, JsonValue>);
  const sandbox = backend.persistenceBackendState().sandbox;
  if (sandbox !== undefined) {
    notifySandboxSeeded(sandbox, 'rtdb');
  }
}

/** Snapshot the complete RTDB tree without applying security rules. */
export function snapshotState(
  target: RtdbTarget,
  options?: { includePriorities?: boolean },
): JsonValue {
  return backendOf(target).snapshotState(options);
}
