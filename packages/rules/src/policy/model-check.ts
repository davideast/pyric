// Isomorphic bounded-exhaustive BFS model checker for `provePolicy` transition policies.
// Reuses the already-instantiated standalone module in the hot loop and fetches a rich
// interpreter trace only when formatting a denied or errored counterexample.
// Strictly isomorphic: pure ECMAScript, zero Node-only imports, zero zod imports.
import { toDiagnosticJsonValue, type PolicyFailureTrace } from './diagnostics.js';
import type { Transition, Verdict } from './index.js';
import {
  canReachAllowed,
  clampBound,
  createModelConfigErrorReport,
  formatNormalizedError,
  isValidVerdict,
  isViolation,
  selectBalancedSamples,
  type PolicyModelCheckReport,
  type PolicyModelCounterexample,
  type ProvePolicyModelOptions,
  type ProvePolicyModelOracleVerdict,
  type SampledEdge,
} from './model-check-helpers.js';
import { normalizeError } from './prove-helpers.js';

export {
  createModelConfigErrorReport,
  evaluateModelParitySample,
  type PolicyModelCheckReport,
  type PolicyModelCounterexample,
  type ProvePolicyDeriveInvariant,
  type ProvePolicyModelInvariant,
  type ProvePolicyModelOptions,
  type ProvePolicyModelOracleVerdict,
} from './model-check-helpers.js';

interface ModelCheckRuntime {
  hasDerive: boolean;
  judge?: (transition: Transition) => unknown;
  derive?: (start: Pick<Transition, 'before' | 'input'>) => unknown;
  traceJudge?: (transition: Transition) => Verdict;
  checkParity?: (transition: Transition, sampleIndex: number) => { ok: boolean; message?: string };
}

const DEFAULT_MAX_STATES = 2000;
const MAX_STATES_CAP = 100000;
const DEFAULT_MAX_DEPTH = 16;
const MAX_DEPTH_CAP = 1024;
const DEFAULT_MAX_DURATION_MS = 2000;
const MAX_DURATION_MS_CAP = 60000;
const MAX_PARITY_SAMPLE = 512;
const MAX_SAMPLE_POOL = 2048;

interface QueueNode<TState> {
  state: TState;
  key: string;
  initialIndex: number;
  depth: number;
  parent: number;
  moveLabel: unknown;
}

/** Run deterministic bounded-exhaustive BFS model checking over a transition policy. */
export function runModelCheck<TState, TAction>(
  options: ProvePolicyModelOptions<TState, TAction>,
  runtime: ModelCheckRuntime,
): PolicyModelCheckReport {
  const includeDurationMs = options.includeDurationMs ?? false;
  const startedAt = Date.now();
  const maxStates = clampBound(options.limits?.maxStates, 0, MAX_STATES_CAP, DEFAULT_MAX_STATES);
  const maxDepth = clampBound(options.limits?.maxDepth, 0, MAX_DEPTH_CAP, DEFAULT_MAX_DEPTH);
  const maxDurationMs = clampBound(options.limits?.maxDurationMs, 1, MAX_DURATION_MS_CAP, DEFAULT_MAX_DURATION_MS);
  const deadline = startedAt + maxDurationMs;
  const requireLiveness = options.requireLiveness ?? false;
  const requireExhaustive = options.requireExhaustive ?? false;
  const parityLimit = clampBound(options.paritySample, 0, MAX_PARITY_SAMPLE, 0);
  const deriveInvariants = options.deriveInvariants ?? [];

  if (!runtime.judge) {
    return createModelConfigErrorReport('standalone-unavailable', 'Standalone judge() is unavailable for model checking.', includeDurationMs);
  }
  if (deriveInvariants.length > 0 && (!runtime.hasDerive || !runtime.derive)) {
    return createModelConfigErrorReport(
      'missing-derive',
      'model.deriveInvariants requires a transition policy with a derive block (hasDerive is false).',
      includeDurationMs,
    );
  }
  if (!Array.isArray(options.initialStates) || options.initialStates.length === 0) {
    return createModelConfigErrorReport('empty-initial-states', 'model.initialStates must contain at least one state.', includeDurationMs);
  }

  const queue: QueueNode<TState>[] = [];
  const visited = new Set<string>();
  const initialKeys: Array<string | undefined> = [];
  const stateCanAllow = new Set<string>();
  const stateEdges = requireLiveness === 'each' ? new Map<string, string[]>() : undefined;
  const allowedSamples: SampledEdge[] = [];
  const deniedSamples: SampledEdge[] = [];

  let statesVisited = 0;
  let transitionsChecked = 0;
  let allowedTransitions = 0;
  let deniedTransitions = 0;
  let ungatedTransitions = 0;
  let maxDepthReached = 0;
  let paritySampled = 0;
  let anyAllowed = false;
  let truncated: PolicyModelCheckReport['truncated'];

  const finish = (ok: boolean, exhaustive: boolean, counterexample?: PolicyModelCounterexample): PolicyModelCheckReport => ({
    ok,
    exhaustive,
    ...(truncated ? { truncated } : {}),
    statesVisited,
    transitionsChecked,
    allowedTransitions,
    deniedTransitions,
    ungatedTransitions,
    maxDepthReached,
    ...(parityLimit > 0 ? { paritySampled } : {}),
    ...(includeDurationMs ? { durationMs: Math.max(0, Date.now() - startedAt) } : {}),
    ...(counterexample ? { counterexample } : {}),
  });

  const reconstructMoves = (nodeIndex: number): unknown[] => {
    const moves: unknown[] = [];
    let cur = nodeIndex;
    while (cur >= 0) {
      const n = queue[cur]!;
      if (n.parent < 0) break;
      moves.push(n.moveLabel);
      cur = n.parent;
    }
    moves.reverse();
    return moves;
  };

  const labelOf = (action: TAction): unknown => {
    try {
      return toDiagnosticJsonValue(options.labelAction ? options.labelAction(action) : action);
    } catch (err) {
      return { $error: err instanceof Error ? err.message : String(err) };
    }
  };

  const fetchTrace = (transition: Transition, fallback?: PolicyFailureTrace): PolicyFailureTrace | undefined => {
    if (runtime.traceJudge) {
      try {
        const v = runtime.traceJudge(transition);
        if (!v.ok && v.trace) return toDiagnosticJsonValue(v.trace) as PolicyFailureTrace;
      } catch {
        // Keep fallback trace when interpreter also throws on a hostile boundary input.
      }
    }
    return fallback ? (toDiagnosticJsonValue(fallback) as PolicyFailureTrace) : undefined;
  };

  const recordEdge = (fromKey: string, toKey: string): void => {
    if (!stateEdges || fromKey === toKey) return;
    const list = stateEdges.get(fromKey);
    if (list) list.push(toKey);
    else stateEdges.set(fromKey, [toKey]);
  };

  const checkInvariants = (
    state: TState,
    initialIndex: number,
    depth: number,
  ): { kind: 'invariant' | 'runtime-error'; name: string; message: string } | undefined => {
    for (const inv of options.invariants) {
      let res: boolean | string;
      try {
        res = inv.check(state, { initialIndex, depth });
      } catch (err) {
        const norm = normalizeError(err);
        return { kind: 'runtime-error', name: inv.name, message: `Invariant "${inv.name}" threw: ${formatNormalizedError(err, norm)}` };
      }
      if (isViolation(res)) {
        return {
          kind: 'invariant',
          name: inv.name,
          message: typeof res === 'string' ? res : `Invariant "${inv.name}" failed.`,
        };
      }
    }
    return undefined;
  };

  const runtimeFail = (
    name: string,
    message: string,
    initialIndex: number,
    nodeIndex: number,
    extras?: Partial<PolicyModelCounterexample>,
  ): PolicyModelCheckReport =>
    finish(false, false, {
      kind: 'runtime-error',
      name,
      message,
      initialIndex,
      moves: reconstructMoves(nodeIndex),
      ...extras,
    });

  // Seed FIFO queue with initial states, verifying invariants on every initial state.
  for (let i = 0; i < options.initialStates.length; i++) {
    const init = options.initialStates[i]!;
    if (maxStates === 0) {
      truncated ??= 'maxStates';
      initialKeys.push(undefined);
      continue;
    }
    let key: string;
    try {
      key = options.stateKey(init);
    } catch (err) {
      const norm = normalizeError(err);
      return runtimeFail('stateKey-error', `stateKey() threw: ${formatNormalizedError(err, norm)}`, i, -1);
    }
    if (!visited.has(key) && visited.size >= maxStates) {
      truncated ??= 'maxStates';
      initialKeys.push(undefined);
      continue;
    }
    const invErr = checkInvariants(init, i, 0);
    if (invErr) {
      return finish(false, false, { kind: invErr.kind, name: invErr.name, message: invErr.message, initialIndex: i, moves: [] });
    }
    initialKeys.push(key);
    if (!visited.has(key)) {
      visited.add(key);
      queue.push({ state: init, key, initialIndex: i, depth: 0, parent: -1, moveLabel: null });
    }
  }

  // Index-cursor FIFO BFS (avoids O(n) Array.shift()).
  let cursor = 0;
  let timedOut = false;
  while (cursor < queue.length && !timedOut) {
    if (statesVisited > 0 && Date.now() > deadline) {
      truncated = 'maxDurationMs';
      break;
    }
    const nodeIndex = cursor++;
    const node = queue[nodeIndex]!;
    statesVisited++;
    if (node.depth > maxDepthReached) maxDepthReached = node.depth;

    let actions: readonly TAction[];
    try {
      actions = options.actions(node.state);
    } catch (err) {
      const norm = normalizeError(err);
      return runtimeFail('actions-error', `actions() threw: ${formatNormalizedError(err, norm)}`, node.initialIndex, nodeIndex);
    }
    if (node.depth >= maxDepth) {
      if (actions.length > 0) truncated ??= 'maxDepth';
      continue;
    }

    for (let aIdx = 0; aIdx < actions.length; aIdx++) {
      if (transitionsChecked + ungatedTransitions > 0 && Date.now() > deadline) {
        truncated = 'maxDurationMs';
        timedOut = true;
        break;
      }
      const action = actions[aIdx]!;
      let gated: boolean;
      let nextState: TState;
      try {
        gated = options.isGated ? options.isGated(action, node.state) : true;
        nextState = options.apply(node.state, action);
      } catch (err) {
        const norm = normalizeError(err);
        return runtimeFail('apply-error', `Model transition callback threw: ${formatNormalizedError(err, norm)}`, node.initialIndex, nodeIndex, {
          attemptedAction: labelOf(action),
        });
      }

      const nextDepth = node.depth + 1;
      const enqueueNext = (actionLabel: unknown): PolicyModelCheckReport | undefined => {
        let nextKey: string;
        try {
          nextKey = options.stateKey(nextState);
        } catch (err) {
          const norm = normalizeError(err);
          return runtimeFail('stateKey-error', `stateKey() threw: ${formatNormalizedError(err, norm)}`, node.initialIndex, nodeIndex, {
            attemptedAction: actionLabel,
          });
        }
        recordEdge(node.key, nextKey);
        if (!visited.has(nextKey)) {
          if (visited.size >= maxStates) {
            truncated ??= 'maxStates';
          } else {
            visited.add(nextKey);
            queue.push({ state: nextState, key: nextKey, initialIndex: node.initialIndex, depth: nextDepth, parent: nodeIndex, moveLabel: actionLabel });
          }
        }
        return undefined;
      };

      if (!gated) {
        ungatedTransitions++;
        const invErr = checkInvariants(nextState, node.initialIndex, nextDepth);
        if (invErr) {
          return finish(false, false, {
            kind: invErr.kind, name: invErr.name, message: invErr.message,
            initialIndex: node.initialIndex, moves: reconstructMoves(nodeIndex),
            attemptedAction: labelOf(action),
          });
        }
        const enqErr = enqueueNext(labelOf(action));
        if (enqErr) return enqErr;
        continue;
      }

      let transition: Transition;
      try {
        transition = options.toTransition(node.state, action, nextState);
      } catch (err) {
        const norm = normalizeError(err);
        return runtimeFail('toTransition-error', `toTransition() threw: ${formatNormalizedError(err, norm)}`, node.initialIndex, nodeIndex, {
          attemptedAction: labelOf(action),
        });
      }

      transitionsChecked++;
      let rawVerdict: unknown;
      try {
        rawVerdict = runtime.judge(transition);
      } catch (err) {
        const norm = normalizeError(err);
        const trace = fetchTrace(transition);
        return runtimeFail(
          norm.kind === 'resource-limit' ? 'resource-limit' : 'judge-error',
          `judge() threw: ${formatNormalizedError(err, norm)}`,
          node.initialIndex, nodeIndex,
          {
            attemptedAction: labelOf(action),
            transition: toDiagnosticJsonValue(transition),
            verdict: toDiagnosticJsonValue(norm),
            ...(trace ? { trace } : {}),
          },
        );
      }

      if (!isValidVerdict(rawVerdict)) {
        const trace = fetchTrace(transition);
        return runtimeFail('malformed-verdict', 'judge() returned a malformed verdict (expected object with boolean ok).', node.initialIndex, nodeIndex, {
          attemptedAction: labelOf(action),
          transition: toDiagnosticJsonValue(transition),
          verdict: toDiagnosticJsonValue(rawVerdict),
          ...(trace ? { trace } : {}),
        });
      }

      const isFatal = !rawVerdict.ok && (rawVerdict.fatal === true || rawVerdict.trace?.outcome === 'resource-limit');
      if (isFatal) {
        deniedTransitions++;
        const trace = fetchTrace(transition, rawVerdict.trace);
        return runtimeFail(
          'resource-limit',
          rawVerdict.reason ?? `Policy hit fatal resource limit${rawVerdict.requirement ? ` at ${rawVerdict.requirement}` : ''}.`,
          node.initialIndex, nodeIndex,
          {
            attemptedAction: labelOf(action),
            transition: toDiagnosticJsonValue(transition),
            verdict: toDiagnosticJsonValue(rawVerdict),
            ...(trace ? { trace } : {}),
          },
        );
      }

      if (rawVerdict.ok) {
        allowedTransitions++;
        anyAllowed = true;
        stateCanAllow.add(node.key);
      } else {
        deniedTransitions++;
      }

      if (deriveInvariants.length > 0) {
        let derived: unknown;
        try {
          derived = runtime.derive!({ before: transition.before, input: transition.input });
        } catch (err) {
          const norm = normalizeError(err);
          const trace = !rawVerdict.ok ? fetchTrace(transition, rawVerdict.trace) : undefined;
          return runtimeFail(
            norm.kind === 'resource-limit' ? 'resource-limit' : 'derive-error',
            `derive() threw: ${formatNormalizedError(err, norm)}`,
            node.initialIndex, nodeIndex,
            {
              attemptedAction: labelOf(action),
              transition: toDiagnosticJsonValue(transition),
              verdict: toDiagnosticJsonValue(rawVerdict),
              derived: toDiagnosticJsonValue(norm),
              ...(trace ? { trace } : {}),
            },
          );
        }
        for (const dInv of deriveInvariants) {
          let dRes: boolean | string;
          try {
            dRes = dInv.check(derived, transition, node.state, action);
          } catch (err) {
            const norm = normalizeError(err);
            return runtimeFail(dInv.name, `Derive invariant "${dInv.name}" threw: ${formatNormalizedError(err, norm)}`, node.initialIndex, nodeIndex, {
              attemptedAction: labelOf(action),
              transition: toDiagnosticJsonValue(transition),
              verdict: toDiagnosticJsonValue(rawVerdict),
              derived: toDiagnosticJsonValue(derived),
            });
          }
          if (isViolation(dRes)) {
            const trace = !rawVerdict.ok ? fetchTrace(transition, rawVerdict.trace) : undefined;
            return finish(false, false, {
              kind: 'derive',
              name: dInv.name,
              message: typeof dRes === 'string' ? dRes : `Derive invariant "${dInv.name}" failed.`,
              initialIndex: node.initialIndex,
              moves: reconstructMoves(nodeIndex),
              attemptedAction: labelOf(action),
              transition: toDiagnosticJsonValue(transition),
              verdict: toDiagnosticJsonValue(rawVerdict),
              derived: toDiagnosticJsonValue(derived),
              ...(trace ? { trace } : {}),
            });
          }
        }
      }

      if (options.oracle) {
        let expected: ProvePolicyModelOracleVerdict | undefined;
        try {
          expected = options.oracle(node.state, action, nextState);
        } catch (err) {
          const norm = normalizeError(err);
          return runtimeFail('oracle-error', `oracle() threw: ${formatNormalizedError(err, norm)}`, node.initialIndex, nodeIndex, {
            attemptedAction: labelOf(action),
            transition: toDiagnosticJsonValue(transition),
            verdict: toDiagnosticJsonValue(rawVerdict),
          });
        }
        if (expected !== undefined) {
          const reqMismatch = !expected.allowed && expected.requirement !== undefined && rawVerdict.requirement !== expected.requirement;
          if (rawVerdict.ok !== expected.allowed || reqMismatch) {
            const trace = !rawVerdict.ok ? fetchTrace(transition, rawVerdict.trace) : undefined;
            const detail = rawVerdict.ok !== expected.allowed
              ? `Oracle expected allowed=${expected.allowed}, got ok=${rawVerdict.ok}`
              : `Oracle expected requirement=${expected.requirement}, got ${rawVerdict.requirement ?? 'none'}`;
            return finish(false, false, {
              kind: 'oracle',
              name: expected.requirement ?? 'oracle',
              message: expected.reason ? `${detail}: ${expected.reason}` : `${detail}.`,
              initialIndex: node.initialIndex,
              moves: reconstructMoves(nodeIndex),
              attemptedAction: labelOf(action),
              transition: toDiagnosticJsonValue(transition),
              verdict: toDiagnosticJsonValue(rawVerdict),
              expected: toDiagnosticJsonValue(expected),
              ...(trace ? { trace } : {}),
            });
          }
        }
      }

      const actionLabel = (parityLimit > 0 || rawVerdict.ok) ? labelOf(action) : undefined;
      if (parityLimit > 0 && runtime.checkParity) {
        const pool = rawVerdict.ok ? allowedSamples : deniedSamples;
        if (pool.length < MAX_SAMPLE_POOL) {
          pool.push({ transition, initialIndex: node.initialIndex, nodeIndex, actionLabel });
        }
      }

      if (rawVerdict.ok) {
        const invErr = checkInvariants(nextState, node.initialIndex, nextDepth);
        if (invErr) {
          return finish(false, false, {
            kind: invErr.kind, name: invErr.name, message: invErr.message,
            initialIndex: node.initialIndex, moves: reconstructMoves(nodeIndex),
            attemptedAction: actionLabel,
            transition: toDiagnosticJsonValue(transition),
            verdict: toDiagnosticJsonValue(rawVerdict),
          });
        }
        const enqErr = enqueueNext(actionLabel);
        if (enqErr) return enqErr;
      }
    }
  }

  const exhaustive = truncated === undefined;

  if (parityLimit > 0 && runtime.checkParity) {
    const samples = selectBalancedSamples(allowedSamples, deniedSamples, parityLimit);
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i]!;
      paritySampled++;
      const res = runtime.checkParity(sample.transition, i);
      if (!res.ok) {
        return finish(false, exhaustive, {
          kind: 'runtime-error',
          name: 'parity-divergence',
          message: res.message ?? 'Cross-engine parity divergence on sampled reachable transition.',
          initialIndex: sample.initialIndex,
          moves: reconstructMoves(sample.nodeIndex),
          attemptedAction: sample.actionLabel,
          transition: toDiagnosticJsonValue(sample.transition),
        });
      }
    }
  }

  if (requireLiveness === 'any' && !anyAllowed) {
    return finish(false, exhaustive, {
      kind: 'liveness',
      name: 'requireLiveness:any',
      message: 'No gated transition was allowed from any initial state.',
      initialIndex: 0,
      moves: [],
    });
  }
  if (requireLiveness === 'each') {
    for (let i = 0; i < initialKeys.length; i++) {
      const key = initialKeys[i];
      if (key === undefined || !canReachAllowed(key, stateCanAllow, stateEdges!)) {
        return finish(false, exhaustive, {
          kind: 'liveness',
          name: 'requireLiveness:each',
          message: `No gated transition was allowed from initialStates[${i}].`,
          initialIndex: i,
          moves: [],
        });
      }
    }
  }

  return finish(exhaustive || !requireExhaustive, exhaustive);
}
