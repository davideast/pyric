import type { AuthState } from 'pyric/sandbox';
import type { BackendState } from './backend-state.js';
import type { ChildListeners } from './child-listeners.js';
import { joinPath, pathSegments, type JsonValue } from './data-tree.js';
import { fanOutAllListeners } from './listener-fanout.js';
import { errorPrefix, normalizeWrite, withPriorities, writePriority, type InlinePriority } from './normalize.js';
import { canonicalPath, denyResultFor, rtdbDenialContext } from './operation-events.js';
import { validateNestedPriorities, validatePriority } from './priority-state.js';
import { PriorityWrites } from './priority-writes.js';
import { evaluateQueryRead, type Priority, type QueryReadResult, type QuerySpec } from '../internal/query-projection.js';
import { indexNotDefined } from './query-index.js';
import { permissionDenied, type RuleEvaluationDetails } from './rules-eval.js';
import { resolveSentinels } from './sentinels.js';
import type { ValueListeners } from './value-listeners.js';
import {
  applyExpandedUpdateToState,
  cancelDeniedListenersOnState,
  captureRewindDetail,
  selectUpdateDenial,
  storeNestedPriorities,
} from './write-plane-helpers.js';

export { captureRewindDetail };

export class WritePlane {
  private readonly priorityWrites: PriorityWrites;

  constructor(
    private readonly state: BackendState,
    private readonly values: ValueListeners,
    private readonly children: ChildListeners,
  ) {
    this.priorityWrites = new PriorityWrites(state, children, (paths, priors) => this.changed(paths, priors));
  }

  private resolveSetWrite(
    path: string,
    value: unknown,
    priority: Priority,
    now: number,
    dropOwnProto: boolean,
  ): {
    priorNodePriority: Priority;
    resolved: JsonValue;
    priority: Priority;
    inline: boolean;
    nested: InlinePriority[];
  } {
    const priorNodePriority = this.state.priorities.get(path);
    const resolvedInput = resolveSentinels(value, now, this.state.rulesSnapshotAt(path));
    const resolved = normalizeWrite(resolvedInput, path === '/' ? '' : path, undefined, { dropOwnProto });
    const resolvedArgPriority = resolveSentinels(priority, now, priorNodePriority) as Priority;
    validatePriority(resolvedArgPriority);
    const written = writePriority(resolvedInput, resolvedArgPriority);
    validatePriority(written.priority);
    validateNestedPriorities(pathSegments(path), written.nested);
    return {
      priorNodePriority,
      resolved,
      priority: written.priority,
      inline: written.inline,
      nested: written.nested,
    };
  }

  setData(seed: Record<string, JsonValue>): void {
    const priors = this.children.snapshotParents();
    this.state.tree.restore({});
    this.state.priorities.clear();
    const now = this.state.clock.now();
    for (const [path, value] of Object.entries(seed)) {
      const { resolved, priority, nested } = this.resolveSetWrite(path, value, null, now, false);
      this.state.tree.write(path, resolved);
      this.state.priorities.replace(path, this.state.tree.read(path) === null ? null : priority);
      storeNestedPriorities(this.state, path, nested);
    }
    this.state.mutations.mark('/');
    this.cancelDeniedListeners(['/']);
    this.fanOutAll(['/'], priors);
    this.state.notifyWrite();
  }

  setRules(rules: { rules: Record<string, unknown> } | null): void {
    const isRulesNull = rules === null;
    if (isRulesNull) {
      this.state.activeRules = null;
    } else {
      this.state.activeRules = structuredClone(rules);
    }
    this.state.rules.setRules(rules);
    this.cancelDeniedListeners();
    this.state.notifyWrite();
  }

  setDefaultPolicy(policy: 'allow' | 'deny'): void {
    this.state.rules.setDefaultPolicy(policy);
    this.cancelDeniedListeners();
    this.state.notifyWrite();
  }

  getActiveRules(): { rules: Record<string, unknown> } | null {
    const isRulesNull = this.state.activeRules === null;
    let result: { rules: Record<string, unknown> } | null = null;
    if (!isRulesNull) {
      result = structuredClone(this.state.activeRules);
    }
    return result;
  }

  snapshotState(options?: { includePriorities?: boolean }): JsonValue {
    const raw = this.state.tree.snapshot();
    if (options?.includePriorities !== true) return raw;
    const entries = [...this.state.priorities.entries()].map(([path, priority]) => ({
      segments: pathSegments(path),
      priority,
    }));
    return withPriorities(raw, entries);
  }

  adminGet(path: string): JsonValue {
    const value = this.state.tree.read(path);
    this.state.events.operation(null, 'get', path, 'not-applicable', undefined, {
      at: this.state.clock.now(),
      origin: 'admin', resourceBefore: { data: value, exists: value !== null },
    });
    return value;
  }

  adminGetQuery(path: string, spec: QuerySpec): QueryReadResult {
    // Admin access bypasses rules, not the index requirement.
    const missingIndex = this.state.rules.missingQueryIndex(path, spec);
    if (missingIndex !== null) {
      this.state.events.operation(null, 'get', path, 'error', undefined, {
        at: this.state.clock.now(),
        origin: 'admin', request: { query: spec }, detail: { failure: 'missing-index' },
      });
      throw indexNotDefined(path, missingIndex);
    }
    const result = evaluateQueryRead(this.state.tree.read(path), spec, this.state.priorities.forChild(path));
    this.state.events.operation(null, 'get', path, 'not-applicable', undefined, {
      at: this.state.clock.now(),
      origin: 'admin', request: { query: spec },
      resourceBefore: { data: result.val, exists: result.val !== null },
    });
    return result;
  }

  adminSet(path: string, value: JsonValue): void {
    this.adminSetWithPriority(path, value, null, false);
  }

  adminSetWithPriority(
    path: string,
    value: JsonValue,
    priority: Priority,
    prioritySupplied = true,
  ): void {
    const now = this.state.clock.now();
    const before = this.state.tree.read(path);
    const written = this.resolveSetWrite(path, value, priority, now, false);
    const { priorNodePriority, resolved } = written;
    priority = written.priority;
    prioritySupplied ||= written.inline;
    const method = resolved === null ? 'remove' : 'set';
    this.state.events.operation(null, method, path, 'not-applicable', undefined, {
      at: now,
      origin: 'admin', request: { data: value, resourceData: value },
      resourceBefore: { data: before, exists: before !== null },
      resourceAfter: { data: resolved, exists: resolved !== null },
    });
    const priors = this.children.snapshotParents();
    const rewindDetail = captureRewindDetail(this.state, path, before, priorNodePriority);
    this.state.tree.write(path, resolved);
    this.state.priorities.replace(path, resolved === null ? null : priority, (p) => this.state.tree.read(p) !== null);
    storeNestedPriorities(this.state, path, written.nested);
    this.changed([path], priors);
    const after = this.state.tree.read(path);
    const hasPriority = prioritySupplied || priorNodePriority !== null;
    this.state.events.commit(null, after === null ? 'remove' : 'set', path, {
      data: value, priorState: before, nextState: after, replay: { requestTime: now },
      detail: {
        admin: true,
        ...(hasPriority ? { priority, priorPriority: priorNodePriority } : {}),
        ...rewindDetail,
      },
    });
    this.state.notifyWrite();
  }

  adminUpdate(path: string, patch: Record<string, JsonValue>): void {
    const now = this.state.clock.now();
    const before = this.state.tree.read(path);
    const priorNodePriority = this.state.priorities.get(path);
    const rewindDetail = captureRewindDetail(this.state, path, before, priorNodePriority, true);
    const { expanded, inline } = this.resolvePatch(path, patch, now);
    const multiPath = Object.keys(patch).some((key) => key.includes('/'));
    this.state.events.operation(null, 'update', path, 'not-applicable', undefined, {
      at: now,
      origin: 'admin', request: { data: patch, resourceData: patch },
      resourceBefore: { data: before, exists: before !== null },
      detail: multiPath
        ? { admin: true, multiPath: true, paths: Object.keys(expanded) }
        : { admin: true, multiPath: false, keys: Object.keys(patch) },
    });
    const priors = this.children.snapshotParents();
    const changedPaths = applyExpandedUpdateToState(this.state, path, expanded, multiPath, inline);
    this.changed(changedPaths, priors);
    const detail = multiPath
      ? { admin: true, multiPath: true, paths: Object.keys(expanded), ...rewindDetail }
      : { admin: true, multiPath: false, keys: Object.keys(patch), ...rewindDetail };
    const groupId = this.state.events.nextGroupId('update');
    this.state.events.commit(null, 'update', path, {
      data: patch, priorState: before, nextState: this.state.tree.read(path),
      groupId, groupKind: 'batch', replay: { requestTime: now }, detail,
    });
    this.state.notifyWrite();
  }

  adminRemove(path: string): void { this.adminSet(path, null); }

  adminSetPriority(path: string, priority: Priority): void {
    this.priorityWrites.adminSet(path, priority);
  }

  get(auth: AuthState, path: string): JsonValue {
    const at = this.state.clock.now();
    const value = this.state.tree.read(path);
    const evaluation = this.readEvaluation(auth, path);
    if (evaluation.check !== 'allow') {
      this.state.events.operation(auth, 'get', path, denyResultFor(evaluation.check), evaluation, {
        at, durationMs: this.state.clock.now() - at,
        resourceBefore: { data: value, exists: value !== null },
      });
      throw permissionDenied(rtdbDenialContext(evaluation, auth, 'get', path));
    }
    this.state.events.operation(auth, 'get', path, 'allow', evaluation, {
      at, durationMs: this.state.clock.now() - at,
      resourceBefore: { data: value, exists: value !== null },
    });
    return this.state.tree.read(path);
  }

  getQuery(auth: AuthState, path: string, spec: QuerySpec): QueryReadResult {
    const at = this.state.clock.now();
    const evaluation = this.readEvaluation(auth, path, spec);
    if (evaluation.check !== 'allow') {
      this.state.events.operation(auth, 'get', path, denyResultFor(evaluation.check), evaluation, {
        at, durationMs: this.state.clock.now() - at, request: { query: spec },
      });
      throw permissionDenied(rtdbDenialContext(evaluation, auth, 'get', path, { query: spec }));
    }
    const missingIndex = this.state.rules.missingQueryIndex(path, spec);
    if (missingIndex !== null) {
      this.state.events.operation(auth, 'get', path, 'error', undefined, {
        at, durationMs: this.state.clock.now() - at, request: { query: spec }, detail: { failure: 'missing-index' },
      });
      throw indexNotDefined(path, missingIndex);
    }
    const result = evaluateQueryRead(this.state.tree.read(path), spec, this.state.priorities.forChild(path));
    this.state.events.operation(auth, 'get', path, 'allow', evaluation, {
      at, durationMs: this.state.clock.now() - at, request: { query: spec },
      resourceBefore: { data: result.val, exists: result.val !== null },
    });
    return result;
  }

  set(auth: AuthState, path: string, value: JsonValue): void {
    this.setInternal(auth, path, value, 'set', null, false);
  }

  setWithPriority(auth: AuthState, path: string, value: JsonValue, priority: Priority): void {
    this.setInternal(auth, path, value, 'set', priority, true);
  }

  remove(auth: AuthState, path: string): void {
    this.setInternal(auth, path, null, 'remove', null, false);
  }

  setPriority(auth: AuthState, path: string, priority: Priority): void {
    this.priorityWrites.set(auth, path, priority);
  }

  /** Decide a `setPriority` by `auth` without writing or emitting an event. */
  validatePriority(auth: AuthState, path: string, priority: Priority): void {
    this.priorityWrites.validate(auth, path, priority);
  }

  /**
   * Decide a read by `auth` at `path`, with its query when it carried one,
   * without reading, emitting an event, or attaching anything. Throws the
   * permission error the read would have thrown.
   */
  validateRead(auth: AuthState, path: string, spec?: QuerySpec): void {
    const evaluation = this.readEvaluation(auth, path, spec);
    if (evaluation.check !== 'allow') {
      throw permissionDenied(rtdbDenialContext(evaluation, auth, 'get', path, spec ? { query: spec } : {}));
    }
  }

  validateSet(auth: AuthState, path: string, value: unknown, priority: Priority = null): void {
    const { evaluation, resolved } = this.setCheck(auth, path, value, priority);
    if (evaluation.check !== 'allow') {
      throw permissionDenied(rtdbDenialContext(evaluation, auth, 'onDisconnect', path, { data: resolved }));
    }
  }

  validateUpdate(auth: AuthState, path: string, patch: Record<string, unknown>): void {
    const denied = this.updateCheck(auth, path, patch);
    if (denied !== null) {
      throw permissionDenied(rtdbDenialContext(denied.evaluation, auth, 'onDisconnect', denied.path, { data: denied.value }));
    }
  }

  /**
   * Decide an `onDisconnect` registration by `auth` as production does, when
   * it is registered, and record it as an `onDisconnect.set`,
   * `onDisconnect.update` or `onDisconnect.remove` operation, allowed or
   * denied, so a captured session carries it. Throws the permission error a
   * denied registration rejects with. Writes nothing.
   */
  registerDisconnect(
    auth: AuthState,
    operation: { kind: 'set'; path: string; value: unknown; priority: Priority } | { kind: 'remove'; path: string }
      | { kind: 'update'; path: string; values: Record<string, unknown> },
  ): void {
    const at = this.state.clock.now();
    const method = `onDisconnect.${operation.kind}`;
    const data = operation.kind === 'set' ? operation.value : operation.kind === 'update' ? operation.values : null;
    const detail = operation.kind === 'set' && operation.priority !== null ? { priority: operation.priority } : undefined;
    let evaluation: RuleEvaluationDetails;
    let deniedAt: { path: string; data: unknown } | null = null;
    if (operation.kind === 'update') {
      if (Object.keys(operation.values).length === 0) return;
      // Evaluate .write across every path before falling back to any .validate failure.
      const evaluations = this.updateEvaluations(auth, operation.path, operation.values);
      const denied = selectUpdateDenial(evaluations);
      evaluation = (denied ?? evaluations.at(-1)!).evaluation;
      if (denied !== null) deniedAt = { path: denied.update.path, data: denied.update.value };
    } else {
      const value = operation.kind === 'set' ? operation.value : null;
      const checked = this.setCheck(auth, operation.path, value, operation.kind === 'set' ? operation.priority : null);
      evaluation = checked.evaluation;
      if (evaluation.check !== 'allow') deniedAt = { path: operation.path, data: checked.resolved };
    }
    const fields = { at, durationMs: this.state.clock.now() - at, request: { data, resourceData: data }, detail };
    if (deniedAt !== null) {
      this.state.events.operation(auth, method, operation.path, denyResultFor(evaluation.check), evaluation, fields);
      throw permissionDenied(rtdbDenialContext(evaluation, auth, 'onDisconnect', deniedAt.path, { data: deniedAt.data }));
    }
    this.state.events.operation(auth, method, operation.path, 'allow', evaluation, fields);
  }

  private setCheck(auth: AuthState, path: string, value: unknown, priority: Priority) {
    const now = this.state.clock.now();
    const written = this.resolveSetWrite(path, value, priority, now, true);
    const newData = withPriorities(written.resolved, [{ segments: [], priority: written.priority }, ...written.nested]);
    return { evaluation: this.writeEvaluation(auth, path, newData, now), resolved: written.resolved };
  }

  /** The first path of an update the rules deny, with its evaluation, or null when they allow every path. */
  private updateCheck(auth: AuthState, path: string, patch: Record<string, unknown>) {
    // The SDK resolves an empty update without contacting the server.
    if (Object.keys(patch).length === 0) return null;
    const denied = selectUpdateDenial(this.updateEvaluations(auth, path, patch));
    if (denied !== null) {
      return { evaluation: denied.evaluation, path: denied.update.path, value: denied.update.value };
    }
    return null;
  }

  private updateEvaluations(auth: AuthState, path: string, patch: Record<string, unknown>) {
    const now = this.state.clock.now();
    const mockData = this.state.rulesSnapshot();
    const entries = Object.entries(patch).map(([key, value]) => this.resolvePatchEntry(path, key, value, now));
    const updates = entries.map((entry) => ({
      path: entry.path,
      value: withPriorities(entry.value, entry.priorities),
    }));
    return updates.map((update) => ({
      update,
      evaluation: this.state.rules.evaluate('write', update.path, { auth, mockData, newData: update.value, updates, now }),
    }));
  }

  update(auth: AuthState, path: string, patch: Record<string, JsonValue>): void {
    // The SDK resolves an empty update without contacting the server, so no
    // rule is evaluated and nothing is written.
    if (Object.keys(patch).length === 0) return;
    const now = this.state.clock.now();
    const { expanded, inline } = this.resolvePatch(path, patch, now);
    const multiPath = Object.keys(patch).some((key) => key.includes('/'));
    const mockData = this.state.rulesSnapshot();
    const updates = Object.entries(expanded).map(([writePath, value]) => ({ path: writePath, value }));
    const ruleUpdates = updates.map((update) => ({
      path: update.path, value: withPriorities(update.value, inline.get(update.path) ?? []),
    }));
    const shallowPatch = Object.fromEntries(Object.entries(expanded).map(([absolute, value]) => [
      pathSegments(absolute).at(-1)!, value,
    ]));
    const groupId = this.state.events.nextGroupId('update');
    // The update is atomic: a path's allow is recorded only once every path
    // in it is allowed, so a denied update records its denial alone.
    const allowed: Array<() => void> = [];
    const evaluatePaths = function* (this: WritePlane) {
      for (const [index, update] of updates.entries()) {
        const at = this.state.clock.now();
        const before = this.state.tree.read(update.path);
        const evaluation = this.state.rules.evaluate('write', update.path, {
          auth, mockData, newData: ruleUpdates[index]!.value, updates: ruleUpdates, now,
        });
        const fields = {
          at, durationMs: this.state.clock.now() - at, origin: 'batch' as const,
          request: { data: update.value, resourceData: update.value },
          resourceBefore: { data: before, exists: before !== null },
          resourceAfter: { data: update.value, exists: update.value !== null },
          groupId, groupKind: 'batch' as const,
          detail: multiPath
            ? { multiPath: true, rootPath: canonicalPath(path) }
            : { multiPath: false, rootPath: canonicalPath(path), key: pathSegments(update.path).at(-1)! },
        };
        if (evaluation.check !== 'allow') {
          // The denial carries the whole patch as the caller wrote it, so the
          // update can be decided again as the one request production decides.
          const denied = { ...fields, detail: { ...fields.detail, patch } };
          yield {
            evaluation,
            failNow: (): never => {
              this.state.events.operation(auth, 'update', update.path, denyResultFor(evaluation.check), evaluation, denied);
              throw permissionDenied(rtdbDenialContext(evaluation, auth, 'update', update.path, { data: update.value }));
            },
          };
          continue;
        }
        allowed.push(() => this.state.events.operation(auth, 'update', update.path, 'allow', evaluation, fields));
      }
    }.bind(this);
    const denied = selectUpdateDenial(evaluatePaths());
    if (denied !== null) denied.failNow();
    for (const record of allowed) record();
    const before = this.state.tree.read(path);
    const priorNodePriority = this.state.priorities.get(path);
    const rewindDetail = captureRewindDetail(this.state, path, before, priorNodePriority, true);
    const priors = this.children.snapshotParents();
    const changedPaths = applyExpandedUpdateToState(this.state, path, expanded, multiPath, inline);
    this.changed(changedPaths, priors);
    const after = this.state.tree.read(path);
    this.state.events.commit(auth, 'update', path, {
      data: patch, priorState: before, nextState: after, groupId, groupKind: 'batch',
      replay: { requestTime: now },
      detail: multiPath
        ? { multiPath: true, paths: Object.keys(expanded), ...rewindDetail }
        : { multiPath: false, keys: Object.keys(shallowPatch), ...rewindDetail },
    });
    this.state.events.mutation(auth, 'update', canonicalPath(path), {
      after: multiPath ? expanded : shallowPatch,
      detail: multiPath
        ? { multiPath: true, paths: Object.keys(expanded) }
        : { multiPath: false, keys: Object.keys(shallowPatch) },
    });
    this.state.notifyWrite();
  }

  private setInternal(
    auth: AuthState, path: string, value: JsonValue,
    op: 'set' | 'remove', priority: Priority, prioritySupplied: boolean,
  ): void {
    const now = this.state.clock.now();
    const before = this.state.tree.read(path);
    const written = this.resolveSetWrite(path, value, priority, now, true);
    const { priorNodePriority, resolved } = written;
    priority = written.priority;
    prioritySupplied ||= written.inline;
    const at = this.state.clock.now();
    const newData = withPriorities(resolved, [{ segments: [], priority }, ...written.nested]);
    const evaluation = this.writeEvaluation(auth, path, newData, now);
    const common = {
      at, durationMs: this.state.clock.now() - at,
      request: { data: value, resourceData: value },
      resourceBefore: { data: before, exists: before !== null },
      resourceAfter: { data: resolved, exists: resolved !== null },
    };
    if (evaluation.check !== 'allow') {
      // The denial carries the priority the write would have set, so it can be decided again with it.
      const denied = prioritySupplied ? { ...common, detail: { priority } } : common;
      this.state.events.operation(auth, op, path, denyResultFor(evaluation.check), evaluation, denied);
      throw permissionDenied(rtdbDenialContext(evaluation, auth, op, path, { data: value }));
    }
    this.state.events.operation(auth, op, path, 'allow', evaluation, common);
    const priors = this.children.snapshotParents();
    const rewindDetail = captureRewindDetail(this.state, path, before, priorNodePriority);
    this.state.tree.write(path, resolved);
    this.state.priorities.replace(path, resolved === null ? null : priority, (p) => this.state.tree.read(p) !== null);
    storeNestedPriorities(this.state, path, written.nested);
    this.changed([path], priors);
    const after = this.state.tree.read(path);
    const effectiveOp = after === null ? 'remove' : op;
    const hasPriority = prioritySupplied || priorNodePriority !== null;
    const detail = {
      ...(hasPriority ? { priority, priorPriority: priorNodePriority } : {}),
      ...rewindDetail,
    };
    this.state.events.commit(auth, effectiveOp, path, {
      data: value, priorState: before, nextState: after, replay: { requestTime: now },
      detail: Object.keys(detail).length > 0 ? detail : undefined,
    });
    this.state.events.mutation(auth, effectiveOp, canonicalPath(path), { before, after });
    this.state.notifyWrite();
  }

  private resolvePatchEntry(
    path: string,
    key: string,
    value: unknown,
    now: number,
  ): { path: string; value: JsonValue; priorities: InlinePriority[] } {
    const segs = [...pathSegments(path), ...pathSegments(key)];
    const absolute = joinPath(segs);
    const isPriorityWrite = segs.at(-1) === '.priority';
    let currentVal: JsonValue;
    if (isPriorityWrite) {
      currentVal = this.state.priorities.get(joinPath(segs.slice(0, -1)));
    } else {
      currentVal = this.state.rulesSnapshotAt(absolute);
    }
    const resolvedInput = resolveSentinels(value, now, currentVal);
    const resolved = normalizeWrite(resolvedInput, absolute, errorPrefix('update', 'values'));
    if (isPriorityWrite) {
      validatePriority(resolved as Priority);
      return { path: absolute, value: resolved, priorities: [] };
    }
    const { priority, inline, nested } = writePriority(resolvedInput, null);
    validatePriority(priority);
    validateNestedPriorities(segs, nested);
    const priorities: InlinePriority[] = [];
    if (inline) priorities.push({ segments: [], priority });
    priorities.push(...nested);
    return { path: absolute, value: resolved, priorities };
  }

  private resolvePatch(
    path: string,
    patch: Record<string, unknown>,
    now: number,
  ): { expanded: Record<string, JsonValue>; inline: Map<string, InlinePriority[]> } {
    const expanded: Record<string, JsonValue> = {};
    const inline = new Map<string, InlinePriority[]>();
    for (const [key, value] of Object.entries(patch)) {
      const entry = this.resolvePatchEntry(path, key, value, now);
      expanded[entry.path] = entry.value;
      inline.set(entry.path, entry.priorities);
    }
    return { expanded, inline };
  }

  /**
   * Publish a data write already applied to the tree at `paths`: mark it for
   * transaction conflict checks, revoke the listeners whose `.read` it now
   * denies, then deliver it to the rest, so the write never reaches a
   * listener the rules no longer allow. Sets, updates, priority writes, their
   * admin forms and transaction commits all publish through here.
   */
  changed(paths: string[], priors: ReturnType<ChildListeners['snapshotParents']>): void {
    this.state.mutations.mark(paths);
    this.cancelDeniedListeners(paths);
    this.fanOutAll(paths, priors);
  }

  /**
   * Fan out listener notifications in Firebase's SyncTree order:
   * deepest path first, plain-reference view before query views on the same
   * path, and within each view:
   * `child_removed` -> `child_added` -> `child_moved` -> `child_changed` -> `value`.
   */
  fanOutAll(paths: string[], priors: ReturnType<ChildListeners['snapshotParents']>): void {
    fanOutAllListeners(this.state, this.children, this.values, paths, priors);
  }

  cancelDeniedListeners(changedPaths?: readonly string[]): void {
    cancelDeniedListenersOnState(this.state, changedPaths);
  }

  private readEvaluation(auth: AuthState, path: string, spec?: QuerySpec) {
    return this.state.rules.evaluate('read', path === '/' ? '/' : path, {
      auth,
      mockData: this.state.rulesSnapshot(),
      querySpec: spec,
    });
  }

  /** `newData` carries its priorities as `.priority` keys (see `withPriorities`). */
  private writeEvaluation(auth: AuthState, path: string, newData: JsonValue, now: number) {
    return this.state.rules.evaluate('write', path === '/' ? '/' : path, {
      auth, mockData: this.state.rulesSnapshot(), newData, now,
    });
  }
}
