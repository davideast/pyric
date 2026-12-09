import type { RtdbDenialContext } from 'pyric/sandbox';
import type { BackendState } from './backend-state.js';
import { joinPath, pathSegments, type JsonValue } from './data-tree.js';
import { listenerReadDependsOnPaths } from './listener-read-dependency.js';
import type { ChildListener, ValueListener } from './listener-types.js';
import { withPriorities, type InlinePriority } from './normalize.js';
import { denyResultFor, rtdbDenialContext, rtdbRulesDetail } from './operation-events.js';
import type { Priority } from '../internal/query-projection.js';
import type { RuleEvaluationDetails } from './rules-eval.js';
import { listenerPermissionDenied } from './value-listeners.js';

function updateDenialRank(evaluation: RuleEvaluationDetails): 0 | 1 | 2 | 3 | null {
  if (evaluation.check === 'allow') return null;
  const isValidate = evaluation.trace?.some((t) => t.kind === 'validate') ?? false;
  if (!isValidate) return evaluation.check !== 'unsupported' ? 0 : 2;
  return evaluation.check !== 'unsupported' ? 1 : 3;
}

/**
 * Select the highest-precedence non-allow result across an atomic multi-path
 * update: confirmed `.write` deny > confirmed `.validate` deny > `.write`
 * unsupported > `.validate` unsupported, breaking ties by first occurrence and
 * short-circuiting immediately on a confirmed `.write` deny.
 */
export function selectUpdateDenial<T extends { evaluation: RuleEvaluationDetails }>(
  entries: Iterable<T>,
): T | null {
  let best: T | null = null;
  let bestRank = 4;
  for (const entry of entries) {
    const rank = updateDenialRank(entry.evaluation);
    if (rank === null) continue;
    if (rank === 0) return entry;
    if (rank < bestRank) {
      best = entry;
      bestRank = rank;
    }
  }
  return best;
}

/**
 * Capture the pre-write metadata needed to rewind a commit at `path` when
 * simple `set(path, priorState)` would lose descendant `.priority` metadata or
 * an ancestor scalar primitive overwritten by a deeper path write.
 */
export function captureRewindDetail(
  state: BackendState,
  path: string,
  before: JsonValue,
  priorNodePriority: Priority,
  includeOwnPriority = false,
): Record<string, unknown> {
  const segments = pathSegments(path);
  const ancestorPriorities: Array<{ path: string; priority: Priority }> = [];
  for (let depth = 0; depth < segments.length; depth++) {
    const ancestorPath = joinPath(segments.slice(0, depth));
    const ancestorVal = state.tree.read(ancestorPath);
    const ancestorPriority = state.priorities.get(ancestorPath);
    if (ancestorVal !== null && typeof ancestorVal !== 'object') {
      return {
        overwrittenAncestor: {
          path: ancestorPath,
          state: withPriorities(ancestorVal, [{ segments: [], priority: ancestorPriority }]),
        },
        ...(ancestorPriorities.length > 0 ? { ancestorPriorities } : {}),
      };
    }
    if (ancestorPriority !== null) {
      ancestorPriorities.push({ path: ancestorPath, priority: ancestorPriority });
    }
  }
  const extra = ancestorPriorities.length > 0 ? { ancestorPriorities } : {};
  const below = state.prioritiesBelow(path);
  if (below.length > 0) {
    return {
      priorExport: withPriorities(before, [{ segments: [], priority: priorNodePriority }, ...below]),
      ...extra,
    };
  }
  if (includeOwnPriority && priorNodePriority !== null) {
    return { priorPriority: priorNodePriority, ...extra };
  }
  return extra;
}

/** Store the priorities a written value carries below `base`, on nodes the write kept. */
export function storeNestedPriorities(
  state: BackendState,
  base: string,
  nested: readonly InlinePriority[],
): void {
  for (const { segments, priority } of nested) {
    const path = joinPath([...pathSegments(base), ...segments]);
    state.priorities.set(path, state.tree.read(path) === null ? null : priority);
  }
}

/** Store the priorities an update patch carries, after the update is applied. */
export function storePatchPriorities(
  state: BackendState,
  inline: ReadonlyMap<string, readonly InlinePriority[]>,
): void {
  for (const [path, entries] of inline) {
    const own = entries.find((entry) => entry.segments.length === 0);
    if (own) state.priorities.set(path, state.tree.read(path) === null ? null : own.priority);
    storeNestedPriorities(state, path, entries.filter((entry) => entry.segments.length > 0));
  }
}

export function applyExpandedUpdateToState(
  state: BackendState,
  path: string,
  expanded: Record<string, JsonValue>,
  multiPath: boolean,
  inline: ReadonlyMap<string, readonly InlinePriority[]>,
): string[] {
  const dataExpanded: Record<string, JsonValue> = {};
  const priorityUpdates: Array<{ nodePath: string; priority: Priority }> = [];
  const changedPaths: string[] = [];
  for (const [writePath, value] of Object.entries(expanded)) {
    const segs = pathSegments(writePath);
    if (segs.at(-1) === '.priority') {
      const nodePath = joinPath(segs.slice(0, -1));
      priorityUpdates.push({ nodePath, priority: value as Priority });
      changedPaths.push(nodePath);
    } else {
      dataExpanded[writePath] = value;
      changedPaths.push(writePath);
    }
  }
  if (Object.keys(dataExpanded).length > 0) {
    if (multiPath) {
      state.tree.multiUpdate(dataExpanded);
    } else {
      state.tree.shallowUpdate(path, Object.fromEntries(
        Object.entries(dataExpanded).map(([absolute, value]) => [pathSegments(absolute).at(-1)!, value]),
      ));
    }
  }
  const hasNode = (p: string): boolean => state.tree.read(p) !== null;
  state.priorities.applyUpdate(
    Object.entries(dataExpanded).map(([writePath, value]) => ({ path: writePath, value })),
    hasNode,
  );
  storePatchPriorities(state, inline);
  for (const { nodePath, priority } of priorityUpdates) {
    state.priorities.set(nodePath, hasNode(nodePath) ? priority : null);
  }
  return Array.from(new Set(changedPaths));
}

export function cancelDeniedListenersOnState(
  state: BackendState,
  changedPaths?: readonly string[],
): void {
  if (state.valueListeners.size === 0 && state.childListeners.size === 0) return;
  let candidateValues: ValueListener[];
  let candidateChildren: ChildListener[];
  if (changedPaths !== undefined) {
    if (state.activeRules === null) return;
    const canonicalChanged = changedPaths.map((path) => joinPath(pathSegments(path)));
    if (canonicalChanged.length === 0) return;
    const rulesRoot = state.activeRules.rules;
    candidateValues = [...state.valueListeners].filter(
      (listener) => !listener.admin && listenerReadDependsOnPaths(rulesRoot, listener.path, canonicalChanged),
    );
    candidateChildren = [...state.childListeners].filter(
      (listener) => !listener.admin && listenerReadDependsOnPaths(rulesRoot, listener.path, canonicalChanged),
    );
  } else {
    candidateValues = [...state.valueListeners].filter((listener) => !listener.admin);
    candidateChildren = [...state.childListeners].filter((listener) => !listener.admin);
  }
  if (candidateValues.length === 0 && candidateChildren.length === 0) return;
  const mockData = state.rulesSnapshot();
  const deniedValues: ValueListener[] = [];
  const contexts = new Map<ValueListener | ChildListener, RtdbDenialContext>();
  for (const listener of candidateValues) {
    const evaluation = state.rules.evaluate('read', listener.path, {
      auth: listener.auth, mockData, querySpec: listener.query,
    });
    if (evaluation.check === 'allow') continue;
    state.valueListeners.delete(listener);
    state.events.operation(listener.auth, 'listen', listener.path, denyResultFor(evaluation.check), evaluation, {
      origin: 'listener', request: listener.query ? { query: listener.query } : undefined, detail: { revoked: true },
    });
    const rulesObj = rtdbRulesDetail(evaluation);
    state.events.listener('errored', listener, listener.auth, {
      event: 'value', result: 'deny',
      error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED: Permission denied', reasons: evaluation.reasons },
      reasons: evaluation.reasons,
      rules: rulesObj,
    });
    contexts.set(listener, rtdbDenialContext(evaluation, listener.auth, 'listen', listener.path));
    deniedValues.push(listener);
  }
  const deniedChildren: ChildListener[] = [];
  for (const listener of candidateChildren) {
    const evaluation = state.rules.evaluate('read', listener.path, {
      auth: listener.auth, mockData, querySpec: listener.spec,
    });
    if (evaluation.check === 'allow') continue;
    state.childListeners.delete(listener);
    state.events.operation(listener.auth, 'listen', listener.path, denyResultFor(evaluation.check), evaluation, {
      origin: 'listener', request: listener.spec ? { query: listener.spec } : undefined, detail: { event: listener.event, revoked: true },
    });
    const rulesObj = rtdbRulesDetail(evaluation);
    state.events.listener('errored', listener, listener.auth, {
      event: listener.event, result: 'deny',
      error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED: Permission denied', reasons: evaluation.reasons },
      reasons: evaluation.reasons,
      rules: rulesObj,
    });
    contexts.set(listener, rtdbDenialContext(evaluation, listener.auth, 'listen', listener.path));
    deniedChildren.push(listener);
  }
  for (const listener of [...deniedValues, ...deniedChildren]) {
    try {
      if (listener.onCanceled) {
        listener.onCanceled();
      }
    } catch { /* isolated teardown */ }
    try {
      if (listener.cancelCallback) {
        listener.cancelCallback(listenerPermissionDenied(listener.path, contexts.get(listener)!));
      }
    } catch { /* isolated callback */ }
  }
}
