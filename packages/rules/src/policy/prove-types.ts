// Public option and report types for `provePolicy` and `verifySplitEnforcement`.
// Extracted from `prove.ts` to keep policy modules within the 600-line ceiling.
import type {
  BoundedOpCostDetail,
  ExpressionCostBreakdown,
  PlacementProblemDetail,
} from './diagnostics.js';
import type { FirestoreBindings } from './firestore.js';
import type { ProvePolicySchema } from './fuzz-schema.js';
import type { SnapshotBindings, Transition } from './index.js';
import type { PolicyProgramKind } from './ir.js';
import type { PolicyModelCheckReport, ProvePolicyModelOptions } from './model-check-helpers.js';
import type { ProveFuzzCoverage, StorageSimMethod } from './prove-helpers.js';
import type {
  PolicyTargetName,
  SplitCaseOutcome,
  SplitTargetProofSummary,
} from './split-proof.js';
import type { StorageBindings } from './storage.js';
import type { PolicyWarning } from './warnings.js';

export interface PolicyPlacementRow {
  requirement: string;
  enforcement: string;
  reason: string;
  diagnostics: PlacementProblemDetail[];
  cost: ExpressionCostBreakdown;
  completeReason?: string;
}

export interface ProvePolicyScenario {
  name: string;
  transition?: Transition;
  functionName?: string;
  args?: unknown[];
  expectOk?: boolean;
  expectRequirement?: string;
  expectValue?: unknown;
  expectError?: boolean;
}

export interface ProvePolicyFuzzOptions {
  enabled?: boolean;
  seed?: number;
  /** Number of fuzz cases to run (default 64; clamped to 0..2000, reported via `casesRequested` and `clamped`). */
  cases?: number;
  includeAdversarial?: boolean;
  /** Wall-clock deadline in milliseconds for the fuzz loop (default 10000; clamped to 100..60000). */
  maxDurationMs?: number;
  /** Transitions only: fail `report.ok` when fuzzing runs and produces zero ALLOW cases (default false). */
  requireAllow?: boolean;
  /** Functions/modules only: fail `report.ok` when fuzzing runs and produces zero ok return values (default false). */
  requireOk?: boolean;
  /**
   * Fail `report.ok` when fuzzing leaves any transition requirement without a clean
   * boolean deny (ignoring eval-error/fatal-only hits), or any function/module export
   * unfuzzed (default false).
   */
  requireFullCoverage?: boolean;
}

export interface ProvePolicyOptions<TState = unknown, TAction = unknown> {
  kind?: PolicyProgramKind;
  expressionLimit?: number;
  firestore?: FirestoreBindings;
  rtdb?: SnapshotBindings;
  storage?: StorageBindings;
  storageMethod?: StorageSimMethod;
  verifySplit?: boolean;
  /** Optional plain JSON-serializable input schema guiding deterministic fuzz generation. */
  schema?: ProvePolicySchema;
  scenarios?: readonly ProvePolicyScenario[];
  fuzz?: ProvePolicyFuzzOptions;
  /** Optional bounded-exhaustive BFS model checker for transition policies. */
  model?: ProvePolicyModelOptions<TState, TAction>;
}

export interface ProveScenarioResult {
  name: string;
  ok: boolean;
  parityOk: boolean;
  interpreter: unknown;
  standalone: unknown;
  firestore?: string;
  rtdb?: string;
  storage?: string;
  split?: Partial<Record<PolicyTargetName, SplitCaseOutcome>>;
  mismatch?: string;
}

export interface ProveDivergence {
  caseIndex: number;
  functionName?: string;
  input: unknown;
  interpreter: unknown;
  standalone: unknown;
  firestore?: string;
  rtdb?: string;
  storage?: string;
  split?: Partial<Record<PolicyTargetName, SplitCaseOutcome>>;
}

export interface PolicyProofReport {
  ok: boolean;
  kind: PolicyProgramKind;
  staticCheck: {
    ok: boolean;
    error?: string;
    extensions: string[];
    functions: string[];
    topoOrder: string[];
    exports: string[];
    requirements: string[];
    hasDerive: boolean;
    acyclic: boolean;
    expressionLimit: number;
    warnings?: PolicyWarning[];
  };
  standalone: {
    ok: boolean;
    exports: string[];
    moduleBytes: number;
    error?: string;
  };
  placement: {
    firestore?: PolicyPlacementRow[];
    rtdb?: PolicyPlacementRow[];
    storage?: PolicyPlacementRow[];
    functions?: Array<{
      name: string;
      exported: boolean;
      estimatedUnits: number;
      boundedOps: BoundedOpCostDetail[];
      firestoreLowerable?: boolean;
      firestoreReason?: string;
    }>;
  };
  split?: Partial<Record<PolicyTargetName, SplitTargetProofSummary>>;
  targetErrors?: Partial<Record<PolicyTargetName, string>>;
  scenarios: {
    total: number;
    passed: number;
    failed: number;
    results: ProveScenarioResult[];
  };
  fuzz: {
    enabled: boolean;
    seed: number;
    casesRequested: number;
    casesRun: number;
    passed: number;
    clamped?: boolean;
    timedOut?: boolean;
    divergences: ProveDivergence[];
    coverage?: ProveFuzzCoverage;
  };
  /** Present only when `options.model` is supplied. */
  model?: PolicyModelCheckReport;
}

export interface VerifySplitOptions {
  expressionLimit?: number;
  firestore?: FirestoreBindings;
  rtdb?: SnapshotBindings;
  storage?: StorageBindings;
  storageMethod?: StorageSimMethod;
  scenarios?: readonly ProvePolicyScenario[];
  fuzz?: ProvePolicyFuzzOptions;
}

export interface VerifySplitReport {
  ok: boolean;
  targets: Partial<Record<PolicyTargetName, SplitTargetProofSummary>>;
  scenarios: PolicyProofReport['scenarios'];
  fuzz: PolicyProofReport['fuzz'];
}
