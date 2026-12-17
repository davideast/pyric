// Public types and pure helpers for bounded-exhaustive BFS model checking (`model-check.ts`).
// Strictly isomorphic: pure ECMAScript, zero Node-only imports, zero zod imports.
import { toDiagnosticJsonValue, type PolicyFailureTrace } from './diagnostics.js';
import type { Transition } from './index.js';
import { normalizeError, outcomesEqual, type NormalizedOutcome } from './prove-helpers.js';
import type { ProveDivergence } from './prove-types.js';
import type { PolicyTargetName, SplitCaseOutcome } from './split-proof.js';

export interface ProvePolicyModelInvariant<TState> {
  name: string;
  check(state: TState, ctx: { initialIndex: number; depth: number }): boolean | string;
}

export interface ProvePolicyDeriveInvariant<TState, TAction> {
  name: string;
  check(
    derived: unknown,
    transition: Transition,
    state: TState,
    action: TAction,
  ): boolean | string;
}

export interface ProvePolicyModelOracleVerdict {
  allowed: boolean;
  requirement?: string;
  reason?: string;
}

export interface ProvePolicyModelOptions<TState = unknown, TAction = unknown> {
  initialStates: readonly TState[];
  actions(state: TState): readonly TAction[];
  isGated?(action: TAction, state: TState): boolean;
  apply(state: TState, action: TAction): TState;
  toTransition(state: TState, action: TAction, nextState: TState): Transition;
  stateKey(state: TState): string;
  labelAction?(action: TAction): unknown;
  invariants: readonly ProvePolicyModelInvariant<TState>[];
  oracle?(
    state: TState,
    action: TAction,
    nextState: TState,
  ): ProvePolicyModelOracleVerdict | undefined;
  deriveInvariants?: readonly ProvePolicyDeriveInvariant<TState, TAction>[];
  requireLiveness?: false | 'any' | 'each';
  requireExhaustive?: boolean;
  paritySample?: number;
  includeDurationMs?: boolean;
  limits?: {
    maxStates?: number;
    maxDepth?: number;
    maxDurationMs?: number;
  };
}

export interface PolicyModelCounterexample {
  kind: 'invariant' | 'oracle' | 'derive' | 'liveness' | 'runtime-error' | 'config-error';
  name: string;
  message: string;
  initialIndex: number;
  moves: unknown[];
  attemptedAction?: unknown;
  transition?: unknown;
  verdict?: unknown;
  trace?: PolicyFailureTrace;
  derived?: unknown;
  expected?: unknown;
}

export interface PolicyModelCheckReport {
  ok: boolean;
  exhaustive: boolean;
  truncated?: 'maxStates' | 'maxDepth' | 'maxDurationMs';
  statesVisited: number;
  transitionsChecked: number;
  allowedTransitions: number;
  deniedTransitions: number;
  ungatedTransitions: number;
  maxDepthReached: number;
  paritySampled?: number;
  durationMs?: number;
  counterexample?: PolicyModelCounterexample;
}

export interface SampledEdge {
  transition: Transition;
  initialIndex: number;
  nodeIndex: number;
  actionLabel: unknown;
}

export interface ValidatedVerdict {
  ok: boolean;
  requirement?: string;
  reason?: string;
  fatal?: boolean;
  trace?: PolicyFailureTrace;
}

export function clampBound(raw: number | undefined, lo: number, hi: number, fallback: number): number {
  if (raw === undefined) return fallback;
  if (!Number.isFinite(raw)) return raw > 0 ? hi : lo;
  return Math.min(hi, Math.max(lo, Math.trunc(raw)));
}

export function isValidVerdict(raw: unknown): raw is ValidatedVerdict {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  return typeof (raw as { ok?: unknown }).ok === 'boolean';
}

export function formatNormalizedError(err: unknown, norm: NormalizedOutcome): string {
  if (norm.kind === 'resource-limit') {
    return err instanceof Error && err.message ? err.message : 'Resource limit exceeded';
  }
  if (norm.kind === 'explicit-fail') return norm.message;
  return err instanceof Error && err.message ? err.message : String(err);
}

export function isViolation(result: boolean | string): boolean {
  return result === false || (typeof result === 'string' && result.length > 0);
}

function strideSelect<T>(items: readonly T[], count: number): T[] {
  if (count <= 0 || items.length === 0) return [];
  if (items.length <= count) return [...items];
  const out: T[] = [];
  for (let i = 0; i < count; i++) out.push(items[Math.floor((i * items.length) / count)]!);
  return out;
}

/** Deterministically pick an interleaved, evenly strided sample of allowed and denied edges. */
export function selectBalancedSamples(
  allowed: readonly SampledEdge[],
  denied: readonly SampledEdge[],
  limit: number,
): SampledEdge[] {
  if (limit <= 0) return [];
  const halfAllow = Math.ceil(limit / 2);
  const halfDeny = limit - halfAllow;
  let takeAllow = Math.min(allowed.length, halfAllow);
  let takeDeny = Math.min(denied.length, halfDeny);
  if (takeAllow < halfAllow) takeDeny = Math.min(denied.length, limit - takeAllow);
  if (takeDeny < halfDeny) takeAllow = Math.min(allowed.length, limit - takeDeny);
  const a = strideSelect(allowed, takeAllow);
  const d = strideSelect(denied, takeDeny);
  const out: SampledEdge[] = [];
  const maxLen = Math.max(a.length, d.length);
  for (let i = 0; i < maxLen; i++) {
    if (i < a.length) out.push(a[i]!);
    if (i < d.length) out.push(d[i]!);
  }
  return out;
}

/** Check whether any state with an allowed gated edge is reachable from `startKey` via accepted edges. */
export function canReachAllowed(
  startKey: string,
  stateCanAllow: ReadonlySet<string>,
  edges: ReadonlyMap<string, string[]>,
): boolean {
  if (stateCanAllow.has(startKey)) return true;
  const seen = new Set<string>([startKey]);
  const q = [startKey];
  let idx = 0;
  while (idx < q.length) {
    const cur = q[idx++]!;
    for (const nxt of edges.get(cur) ?? []) {
      if (stateCanAllow.has(nxt)) return true;
      if (!seen.has(nxt)) {
        seen.add(nxt);
        q.push(nxt);
      }
    }
  }
  return false;
}

/** Compare interpreter `derive` and standalone `derive` for a sampled transition. */
function checkDeriveParity(
  transition: Transition,
  interpDerive: (start: Pick<Transition, 'before' | 'input'>) => unknown,
  standDerive: (start: Pick<Transition, 'before' | 'input'>) => unknown,
): { ok: boolean; interp: NormalizedOutcome; stand: NormalizedOutcome } {
  const start = { before: transition.before, input: transition.input };
  let interp: NormalizedOutcome;
  let stand: NormalizedOutcome;
  try {
    interp = { kind: 'ok', value: interpDerive(start) };
  } catch (err) {
    interp = normalizeError(err);
  }
  try {
    stand = { kind: 'ok', value: standDerive(start) };
  } catch (err) {
    stand = normalizeError(err);
  }
  return { ok: outcomesEqual(interp, stand), interp, stand };
}

/** Verify cross-engine `judge` (plus optional `derive`) parity on a sampled reachable transition. */
export function evaluateModelParitySample(params: {
  transition: Transition;
  sampleIndex: number;
  run: {
    interp: NormalizedOutcome;
    stand: NormalizedOutcome;
    fsDecision?: string;
    rtdbDecision?: string;
    storageDecision?: string;
    splitMap?: Partial<Record<PolicyTargetName, SplitCaseOutcome>>;
    parityOk: boolean;
  };
  interpDerive?: (start: Pick<Transition, 'before' | 'input'>) => unknown;
  standDerive?: (start: Pick<Transition, 'before' | 'input'>) => unknown;
  divergences: ProveDivergence[];
}): { ok: boolean; message?: string } {
  const { transition, sampleIndex, run, interpDerive, standDerive, divergences } = params;
  if (!run.parityOk) {
    if (divergences.length < 16) {
      divergences.push({
        caseIndex: sampleIndex,
        input: toDiagnosticJsonValue(transition),
        interpreter: run.interp,
        standalone: run.stand,
        ...(run.fsDecision ? { firestore: run.fsDecision } : {}),
        ...(run.rtdbDecision ? { rtdb: run.rtdbDecision } : {}),
        ...(run.storageDecision ? { storage: run.storageDecision } : {}),
        ...(run.splitMap ? { split: run.splitMap } : {}),
      });
    }
    const splitMsg = run.splitMap ? Object.values(run.splitMap).find((s) => s && !s.parityOk)?.mismatch : undefined;
    return { ok: false, message: splitMsg ?? 'Cross-engine judge parity divergence on sampled model transition.' };
  }
  if (interpDerive && standDerive) {
    const dp = checkDeriveParity(transition, interpDerive, standDerive);
    if (!dp.ok) {
      if (divergences.length < 16) {
        divergences.push({
          caseIndex: sampleIndex,
          functionName: 'derive',
          input: toDiagnosticJsonValue({ before: transition.before, input: transition.input }),
          interpreter: toDiagnosticJsonValue(dp.interp),
          standalone: toDiagnosticJsonValue(dp.stand),
        });
      }
      return { ok: false, message: 'Cross-engine derive parity divergence on sampled model transition.' };
    }
  }
  return { ok: true };
}

/** Build a non-throwing `config-error` model-check report (e.g. non-transition policy or missing derive). */
export function createModelConfigErrorReport(
  name: string,
  message: string,
  includeDurationMs = false,
): PolicyModelCheckReport {
  return {
    ok: false,
    exhaustive: false,
    statesVisited: 0,
    transitionsChecked: 0,
    allowedTransitions: 0,
    deniedTransitions: 0,
    ungatedTransitions: 0,
    maxDepthReached: 0,
    ...(includeDurationMs ? { durationMs: 0 } : {}),
    counterexample: { kind: 'config-error', name, message, initialIndex: -1, moves: [] },
  };
}
