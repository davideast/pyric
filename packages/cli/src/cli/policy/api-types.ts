/**
 * Structural TypeScript mirror of `@pyric/rules/experimental/policy`.
 * Kept separate so emitted `@pyric/cli` declarations contain zero undeclared
 * package import edges.
 */
import type {
  ExpressionCostBreakdown,
  FirestoreBindings,
  FirestoreTemplate,
  PlacementProblemDetail,
  PolicyMode,
  PolicyProgramKind,
  PolicySpan,
  PolicyWarning,
  ProveDivergence,
  ProvePolicyFuzzOptions,
  ProvePolicyScenario,
  RtdbBindings,
  StorageBindings,
  StorageTemplate,
} from './types.js';

export interface RawCheckedFunction {
  fn: {
    name: string;
    parameters: string[];
    exported: boolean;
    lets: Array<{ name: string; value: unknown; loc?: { line: number; col: number } }>;
    body: unknown;
    loc?: { line: number; col: number };
  };
}

export interface RawCheckedPolicyIR {
  program: {
    kind: PolicyProgramKind;
    transition?: {
      name: string;
      derivation?: unknown;
      requirements: Array<{
        name: string;
        location: string;
        source: string;
        loc?: { line: number; col: number };
      }>;
    };
  };
  expressionLimit: number;
  extensions: ReadonlySet<string>;
  functions: ReadonlyMap<string, RawCheckedFunction>;
  topoOrder: readonly string[];
  exports: readonly string[];
  requirementNames: readonly string[];
  warnings?: readonly PolicyWarning[];
}

export interface RawFirestoreRow {
  requirement: string;
  location: string;
  span: PolicySpan;
  source: string;
  features: string[];
  inputs: string[];
  origins: Record<string, string>;
  bindings: Record<string, unknown>;
  enforcement: string;
  reason: string;
  completeReason?: string;
  diagnostics: PlacementProblemDetail[];
  cost: ExpressionCostBreakdown;
  predicate?: string;
}

export interface RawStorageRow {
  requirement: string;
  location: string;
  source: string;
  features: string[];
  inputs: string[];
  origins: Record<string, string>;
  bindings: Record<string, unknown>;
  enforcement: string;
  reason: string;
  completeReason?: string;
  predicate?: string;
}

export interface RawRtdbRow {
  requirement: string;
  span: PolicySpan;
  source: string;
  features: string[];
  inputs: string[];
  bindings: Record<string, unknown>;
  enforcement: string;
  reason: string;
  diagnostics: PlacementProblemDetail[];
  cost: ExpressionCostBreakdown;
  predicate?: string;
}

export interface RawCompiledPolicy {
  ir: RawCheckedPolicyIR;
  standaloneModule(): { target: 'standalone'; moduleSource: string; exports: string[]; warnings?: PolicyWarning[] };
  firestore(bindings: FirestoreBindings, mode?: PolicyMode): RawFirestoreRow[];
  storage(bindings: StorageBindings, mode?: PolicyMode): RawStorageRow[];
  rtdb(bindings: RtdbBindings, mode?: PolicyMode): RawRtdbRow[];
  firestoreModule(bindings: FirestoreBindings): string;
  storageModule(bindings: StorageBindings): string;
  bind: {
    firestore(template: FirestoreTemplate): { rules: string; placements: unknown[] };
    storage(template: StorageTemplate): { rules: string; placements: unknown[] };
    rtdb(placement: { path: string; bindings: RtdbBindings; mode?: PolicyMode }): {
      verify(rules: { rules: unknown }): void;
    };
  };
}

export interface RawCompiledFunction {
  ir: RawCheckedPolicyIR;
  standaloneModule(): { target: 'standalone'; moduleSource: string; exports: string[]; warnings?: PolicyWarning[] };
  placement(): {
    name: string;
    target: 'Firestore' | 'standalone';
    firestoreLowerable: boolean;
    reason: string;
    diagnostics: PlacementProblemDetail[];
    cost: ExpressionCostBreakdown;
  };
  firestoreModule(): string;
  rtdbPredicate(bindings: RtdbBindings): string;
}

export type PolicyTargetName = 'firestore' | 'rtdb' | 'storage';
export type SplitEnforcementMode = 'complete' | 'split' | 'gateway-only';
export type StorageSimMethod = 'create' | 'update' | 'delete';

export interface SplitTargetPlan {
  readonly target: PolicyTargetName;
  readonly mode: SplitEnforcementMode;
  readonly databaseRequirements: string[];
  readonly residualRequirements: string[];
  readonly databasePredicate?: string;
  readonly residualExports: string[];
  readonly residualModuleBytes: number;
  readonly storageMethod?: StorageSimMethod;
}

export interface SplitNormalizedVerdict {
  readonly kind: 'verdict' | 'eval-error' | 'resource-limit' | 'explicit-fail';
  readonly ok?: boolean;
  readonly requirement?: string;
  readonly outcome?: 'allow' | 'false' | 'eval-error' | 'resource-limit';
  readonly fatal: boolean;
  readonly message?: string;
}

export interface SplitCaseOutcome {
  readonly target: PolicyTargetName;
  readonly parityOk: boolean;
  readonly dbDecision: 'ALLOW' | 'DENY' | 'SKIPPED' | 'UNSUPPORTED';
  readonly residual: SplitNormalizedVerdict;
  readonly composed: {
    readonly decision: 'ALLOW' | 'DENY' | 'UNSUPPORTED';
    readonly fatal: boolean;
  };
  readonly fullStandalone: SplitNormalizedVerdict;
  readonly dbDeniedBeforeResidualFatal?: boolean;
  readonly mismatch?: string;
}

export interface SplitDivergence {
  readonly source: 'scenario' | 'fuzz' | 'model';
  readonly nameOrIndex: string | number;
  readonly input: unknown;
  readonly outcome: SplitCaseOutcome;
}

export interface SplitPathCounts {
  allow: number;
  deny: number;
  recoverableError: number;
  fatalBudget: number;
}

export interface SplitTargetProofSummary {
  readonly target: PolicyTargetName;
  readonly ok: boolean;
  readonly plan: SplitTargetPlan;
  readonly checked: number;
  readonly passed: number;
  readonly skippedUnsupported: number;
  readonly pathCounts: SplitPathCounts;
  readonly fatalOrderDifferences: number;
  readonly divergences: SplitDivergence[];
}

export type PolicyProveSplitReport = Partial<Record<PolicyTargetName, SplitTargetProofSummary>>;
export type PolicyProveTargetErrors = Partial<Record<PolicyTargetName, string>>;

export interface RawProveReport {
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
  split?: PolicyProveSplitReport;
  targetErrors?: PolicyProveTargetErrors;
  scenarios: {
    total: number;
    passed: number;
    failed: number;
    results: Array<{
      name: string;
      ok: boolean;
      parityOk: boolean;
      interpreter: unknown;
      standalone: unknown;
      firestore?: string;
      rtdb?: string;
      mismatch?: string;
    }>;
  };
  fuzz: {
    enabled: boolean;
    seed: number;
    casesRun: number;
    passed: number;
    divergences: ProveDivergence[];
  };
}

export interface PolicyExperimentalApi {
  detectPolicyKind(source: string): PolicyProgramKind;
  parsePolicyIR(source: string, kind: PolicyProgramKind): unknown;
  checkPolicyIR(ir: unknown, options?: { expressionLimit?: number }): RawCheckedPolicyIR;
  emitStandaloneModule(checked: RawCheckedPolicyIR): {
    target: 'standalone';
    moduleSource: string;
    exports: string[];
    warnings?: PolicyWarning[];
  };
  compilePolicy(source: string, options?: { expressionLimit?: number }): RawCompiledPolicy;
  compileFunction(source: string, options?: { expressionLimit?: number }): RawCompiledFunction;
  emitStorageModule(
    name: string,
    rows: readonly { requirement: string; predicate?: string }[],
  ): string;
  provePolicy(
    source: string,
    options?: {
      kind?: PolicyProgramKind;
      expressionLimit?: number;
      firestore?: FirestoreBindings;
      rtdb?: RtdbBindings;
      verifySplit?: boolean;
      scenarios?: readonly ProvePolicyScenario[];
      fuzz?: ProvePolicyFuzzOptions;
    },
  ): RawProveReport;
}
