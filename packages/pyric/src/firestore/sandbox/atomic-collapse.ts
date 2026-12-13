import type { BatchOperation } from './local-state.js';

export type AtomicRuleMethod = 'create' | 'update' | 'delete';
export type AtomicWriteMethod = BatchOperation['method'];

type ExistencePrecondition = 'none' | 'must-exist' | 'must-not-exist';

interface RunningCollapse {
  readonly firstPrecondition: ExistencePrecondition;
  readonly deletes: boolean;
}

function preconditionOf(method: AtomicWriteMethod): ExistencePrecondition {
  if (method === 'create') return 'must-not-exist';
  if (method === 'update') return 'must-exist';
  return 'none';
}

function verbLabel(state: RunningCollapse): AtomicWriteMethod {
  if (state.deletes) return 'delete';
  if (state.firstPrecondition === 'must-exist') return 'update';
  if (state.firstPrecondition === 'must-not-exist') return 'create';
  return 'set';
}

/**
 * Validates per-document same-commit ordering as atomic writes accumulate in
 * `prepare()`. Firestore's atomic commit executes `writes` in order and
 * collapses multiple mutations on one document before rules run; combinations
 * whose later precondition contradicts the earlier write's projected existence
 * (such as delete-then-update or write-then-create) fail with `invalid-argument`
 * ahead of rule evaluation and pre-commit existence checks.
 */
export class AtomicCollapseValidator {
  private readonly byPath = new Map<string, RunningCollapse>();

  record(path: string, method: AtomicWriteMethod): void {
    const prior = this.byPath.get(path);
    if (prior === undefined) {
      this.byPath.set(path, {
        firstPrecondition: preconditionOf(method),
        deletes: method === 'delete',
      });
      return;
    }
    const nextPrecondition = preconditionOf(method);
    const compatible =
      nextPrecondition === 'none'
      || (nextPrecondition === 'must-exist' && !prior.deletes)
      || (nextPrecondition === 'must-not-exist' && prior.deletes);
    if (!compatible) {
      throw new Error(`Cannot ${verbLabel(prior)} then ${method} an entity in the same request.`);
    }
    this.byPath.set(path, {
      firstPrecondition: prior.firstPrecondition,
      deletes: method === 'delete',
    });
  }
}

export interface CollapsedPathPlan {
  readonly ruleMethod: AtomicRuleMethod;
  readonly opCount: number;
  readonly existedPreCommit: boolean;
}

/**
 * Net security-rule verb per touched path in an atomic commit.
 *
 * `getAfter()` and `request.resource` both observe the post-commit document,
 * and collapsed intermediate writes are not authorized independently:
 *   - a net delete always evaluates `allow delete` (with no `request.resource`
 *     and the pre-commit `resource`, or missing when creating-then-deleting);
 *   - a net write whose first op is `create` or `update` keeps that
 *     precondition's verb (so precondition failures like `already-exists` and
 *     `not-found` still follow the corresponding rule check, per A1);
 *   - a net write whose first op has no existence precondition (`set` or
 *     `delete`, including `delete` then `set`/`create`) resolves as an upsert
 *     against pre-commit existence.
 */
export function planCollapsedPaths(
  inputs: ReadonlyArray<{ readonly path: string; readonly method: AtomicWriteMethod }>,
  existsPreCommit: (path: string) => boolean,
): Map<string, CollapsedPathPlan> {
  const firstByPath = new Map<string, AtomicWriteMethod>();
  const lastByPath = new Map<string, AtomicWriteMethod>();
  const countByPath = new Map<string, number>();
  for (const input of inputs) {
    if (!firstByPath.has(input.path)) firstByPath.set(input.path, input.method);
    lastByPath.set(input.path, input.method);
    countByPath.set(input.path, (countByPath.get(input.path) ?? 0) + 1);
  }

  const plans = new Map<string, CollapsedPathPlan>();
  for (const [path, firstMethod] of firstByPath) {
    const lastMethod = lastByPath.get(path)!;
    const existed = existsPreCommit(path);
    let ruleMethod: AtomicRuleMethod;
    if (lastMethod === 'delete') {
      ruleMethod = 'delete';
    } else if (firstMethod === 'create') {
      ruleMethod = 'create';
    } else if (firstMethod === 'update') {
      ruleMethod = 'update';
    } else {
      ruleMethod = existed ? 'update' : 'create';
    }
    plans.set(path, {
      ruleMethod,
      opCount: countByPath.get(path) ?? 1,
      existedPreCommit: existed,
    });
  }
  return plans;
}

/**
 * Per-op write verb for committed `WriteSandboxEvent` emission. Unlike
 * `ruleMethod`, this tracks each step's own action so `set` preceding a
 * `delete` (or `delete` preceding a `set`) is not mislabeled as the collapsed
 * verb in history and replay. A `set` resolves to `create`/`update` against
 * sequential intra-batch existence, matching standalone atomic `set` events.
 */
export function resolvePerOpWriteMethods(
  inputs: ReadonlyArray<{ readonly path: string; readonly method: AtomicWriteMethod }>,
  plans: ReadonlyMap<string, CollapsedPathPlan>,
): AtomicRuleMethod[] {
  const intraExists = new Map<string, boolean>();
  return inputs.map((input) => {
    const existsBefore = intraExists.get(input.path) ?? plans.get(input.path)?.existedPreCommit ?? false;
    if (input.method === 'delete') {
      intraExists.set(input.path, false);
      return 'delete';
    }
    intraExists.set(input.path, true);
    if (input.method === 'set') return existsBefore ? 'update' : 'create';
    return input.method;
  });
}

export function collapseNote(plan: CollapsedPathPlan): string {
  return `Atomic collapse: ${plan.opCount} writes to this document evaluated as ${plan.ruleMethod}.`;
}
