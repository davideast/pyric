// Isomorphic helpers for `provePolicy` and `createPolicyGuard`:
// standalone ES module instantiation, seeded value generation, and outcome normalization.
// Simulator bridges live in `target-evaluators.ts`. Zero Node-only imports.
import { EvalError, ResourceLimitError } from '../simulator/eval-error.js';
import type { CheckedPolicyIR } from './check.js';
import { toDiagnosticJsonValue } from './diagnostics.js';
import type { PolicyProgramKind } from './ir.js';
import type { Transition, Verdict } from './index.js';

export {
  createFirestoreEvaluator,
  createFirestorePredicateEvaluator,
  createRtdbEvaluator,
  createStorageEvaluator,
  generateStorageTransitionCase,
  inferStorageMethod,
  type StorageSimMethod,
  type TargetDecision,
} from './target-evaluators.js';

/**
 * Instantiate an emitted standalone ES module in-process without dynamic module loading or Node APIs.
 * Works identically in browsers, edge workers, Node, and Bun.
 */
export function instantiateStandaloneModule(
  moduleSource: string,
): Record<string, (...args: unknown[]) => unknown> {
  const exported: string[] = [];
  let rewritten = moduleSource.replace(
    /^export\s+\{\s*([A-Za-z0-9_$]+)\s+as\s+([A-Za-z0-9_$]+)\s*\};$/gm,
    (_m, local: string, alias: string) => {
      exported.push(`${JSON.stringify(alias)}: ${local}`);
      return '';
    },
  );
  rewritten = rewritten.replace(/^export\s+function\s+([A-Za-z0-9_$]+)\s*\(/gm, (_m, name: string) => {
    exported.push(`${JSON.stringify(name)}: ${name}`);
    return `function ${name}(`;
  });
  const factory = new Function(`"use strict";\n${rewritten}\nreturn { ${exported.join(', ')} };`);
  return factory() as Record<string, (...args: unknown[]) => unknown>;
}

function stripCommentsAndStrings(source: string): string {
  return source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, ' ');
}

/** Detect policy kind from source syntax when `options.kind` is omitted. */
export function detectPolicyKind(source: string): PolicyProgramKind {
  const cleaned = stripCommentsAndStrings(source);
  if (/(^|[\s;])transition\s+[A-Za-z_][A-Za-z0-9_]*\s*\{/.test(cleaned)) return 'transition';
  if (/(^|[\s;])export\s+function\b/.test(cleaned)) return 'module';
  const fnMatches = cleaned.match(/(^|[\s;])function\s+[A-Za-z_]/g);
  if (fnMatches && fnMatches.length > 1) return 'module';
  return 'function';
}

/**
 * Reject module or standalone function sources passed to `createPolicyGuard()`
 * with a clear kind-mismatch diagnostic instead of an EOF grammar error.
 */
export function assertTransitionGuardSource(source: string): void {
  const cleaned = stripCommentsAndStrings(source);
  if (/(^|[\s;])transition\s+[A-Za-z_][A-Za-z0-9_]*\s*\{/.test(cleaned)) return;
  if (/(^|[\s;])export\s+function\b/.test(cleaned)) {
    throw new Error(
      'createPolicyGuard() requires a transition policy, received a module policy; use compileBoundedModule() or interpretModule() instead',
    );
  }
  const fnMatches = cleaned.match(/(^|[\s;])function\s+[A-Za-z_][A-Za-z0-9_]*\s*\(/g);
  if (fnMatches && fnMatches.length > 1) {
    throw new Error(
      'createPolicyGuard() requires a transition policy, received a module policy; use compileBoundedModule() or interpretModule() instead',
    );
  }
  if (fnMatches && fnMatches.length === 1) {
    throw new Error(
      'createPolicyGuard() requires a transition policy, received a function policy; use compileFunction() instead',
    );
  }
}

/**
 * Unify false-outcome deny reason formatting inside `createPolicyGuard()` so
 * interpreter and standalone engines emit identical `reason` strings (including
 * on scalar numeric `==` failures) without altering rich `trace` operands.
 */
export function normalizeGuardVerdict(verdict: Verdict, reqSources: ReadonlyMap<string, string>): Verdict {
  if (verdict.ok || verdict.fatal || verdict.trace?.outcome !== 'false') return verdict;
  const reqSource = reqSources.get(verdict.requirement);
  if (reqSource === undefined) return verdict;
  const canonical = 'Requirement failed: ' + reqSource;
  return verdict.reason === canonical ? verdict : { ...verdict, reason: canonical };
}

/** Default number of deterministic fuzz cases when `options.fuzz.cases` is omitted. */
const DEFAULT_FUZZ_CASES = 64;
/** Hard upper bound on `options.fuzz.cases` so fuzz runs stay bounded within `MAX_FUZZ_DURATION_MS`. */
export const MAX_FUZZ_CASES = 2000;
/** Default wall-clock budget (ms) for the fuzz loop when `options.fuzz.maxDurationMs` is omitted. */
const DEFAULT_FUZZ_DURATION_MS = 10000;
/** Minimum wall-clock budget (ms) accepted for `options.fuzz.maxDurationMs`. */
const MIN_FUZZ_DURATION_MS = 100;
/** Maximum wall-clock budget (ms) accepted for `options.fuzz.maxDurationMs`. */
const MAX_FUZZ_DURATION_MS = 60000;

/** Clamp and normalize caller-supplied fuzz case count and wall-clock deadline. */
export function resolveFuzzBudget(fuzz?: { cases?: number; maxDurationMs?: number }) {
  const rawCases = fuzz?.cases ?? DEFAULT_FUZZ_CASES;
  const casesRequested = Number.isFinite(rawCases) ? rawCases : rawCases > 0 ? Number.MAX_SAFE_INTEGER : 0;
  const fuzzCases = Number.isFinite(rawCases)
    ? Math.min(Math.max(0, Math.trunc(rawCases)), MAX_FUZZ_CASES)
    : rawCases > 0 ? MAX_FUZZ_CASES : 0;
  const casesClamped = fuzz?.cases !== undefined && fuzzCases !== rawCases;
  const rawDurationMs = fuzz?.maxDurationMs;
  const effDuration = rawDurationMs ?? DEFAULT_FUZZ_DURATION_MS;
  const maxDurationMs = Number.isFinite(effDuration)
    ? Math.min(Math.max(MIN_FUZZ_DURATION_MS, effDuration), MAX_FUZZ_DURATION_MS)
    : effDuration > 0 ? MAX_FUZZ_DURATION_MS : MIN_FUZZ_DURATION_MS;
  const durationClamped = rawDurationMs !== undefined && maxDurationMs !== rawDurationMs;
  return { casesRequested, fuzzCases, casesClamped, rawDurationMs, maxDurationMs, durationClamped };
}

export interface ExportFuzzCoverage {
  cases: number;
  ok: number;
  evalError: number;
  resourceLimit: number;
  explicitFail: number;
}

export interface ProveFuzzCoverage {
  allowCount?: number;
  denyCount?: number;
  boundaryErrorCount?: number;
  /**
   * Requirements that produced any non-ok verdict during fuzzing (union of
   * `deniedRequirements` and `evalErrorRequirements`). Kept for backwards
   * compatibility; inspect `deniedRequirements` to exclude eval-error/fatal hits.
   */
  exercisedRequirements?: string[];
  /** Requirements that never produced a non-ok verdict during fuzzing. */
  unexercisedRequirements?: string[];
  /** Requirements that produced at least one clean boolean deny (`false`) during fuzzing. */
  deniedRequirements?: string[];
  /** Requirements that produced at least one `eval-error` or `fatal` resource-limit verdict during fuzzing. */
  evalErrorRequirements?: string[];
  okCount?: number;
  evalErrorCount: number;
  resourceLimitCount: number;
  explicitFailCount?: number;
  fuzzedExports?: string[];
  unfuzzedExports?: string[];
  byExport?: Record<string, ExportFuzzCoverage>;
  warnings: string[];
}

function formatNamePreview(names: readonly string[]): string {
  const preview = names.slice(0, 8).join(', ');
  return names.length > 8 ? `${preview} (+${names.length - 8} more)` : preview;
}

export function createTransitionCoverageTracker(
  allRequirements: readonly string[],
  options?: { hasPassingScenario?: boolean },
) {
  let cases = 0;
  let allowCount = 0;
  let denyCount = 0;
  let evalErrorCount = 0;
  let resourceLimitCount = 0;
  let boundaryErrorCount = 0;
  const exercised = new Set<string>();
  const denied = new Set<string>();
  const evalErrored = new Set<string>();
  return {
    record(rawVerdict: Verdict | undefined, outcome: NormalizedOutcome): void {
      cases++;
      if (rawVerdict) {
        if (rawVerdict.ok) {
          allowCount++;
        } else {
          exercised.add(rawVerdict.requirement);
          if (rawVerdict.fatal || rawVerdict.trace?.outcome === 'resource-limit') {
            resourceLimitCount++;
            evalErrored.add(rawVerdict.requirement);
          } else if (rawVerdict.trace?.outcome === 'eval-error') {
            evalErrorCount++;
            evalErrored.add(rawVerdict.requirement);
          } else {
            denyCount++;
            denied.add(rawVerdict.requirement);
          }
        }
        return;
      }
      boundaryErrorCount++;
      if (outcome.kind === 'resource-limit') resourceLimitCount++;
      else if (outcome.kind === 'eval-error') evalErrorCount++;
    },
    finish(): ProveFuzzCoverage {
      const exercisedRequirements = allRequirements.filter((r) => exercised.has(r));
      const unexercisedRequirements = allRequirements.filter((r) => !exercised.has(r));
      const deniedRequirements = allRequirements.filter((r) => denied.has(r));
      const evalErrorRequirements = allRequirements.filter((r) => evalErrored.has(r));
      const evalErrorOnly = evalErrorRequirements.filter((r) => !denied.has(r));
      const warnings: string[] = [];
      if (cases > 0 && allowCount === 0) {
        warnings.push(
          options?.hasPassingScenario
            ? `No fuzz transition cases returned ALLOW (0/${cases}) despite passing scenarios; supply a schema or broader scenarios for positive-path fuzz coverage.`
            : `No fuzz transition cases returned ALLOW (0/${cases}); supply scenarios or targeted inputs for positive-path coverage.`,
        );
      }
      if (cases > 0 && unexercisedRequirements.length > 0) {
        warnings.push(
          `Unexercised requirements during fuzzing (${unexercisedRequirements.length}/${allRequirements.length}): ${formatNamePreview(unexercisedRequirements)}`,
        );
      }
      if (cases > 0 && evalErrorOnly.length > 0) {
        warnings.push(
          `Requirements hit only by eval-error/fatal outcomes (no boolean deny) (${evalErrorOnly.length}/${allRequirements.length}): ${formatNamePreview(evalErrorOnly)}`,
        );
      }
      return {
        allowCount,
        denyCount,
        evalErrorCount,
        resourceLimitCount,
        boundaryErrorCount,
        exercisedRequirements,
        unexercisedRequirements,
        deniedRequirements,
        evalErrorRequirements,
        warnings,
      };
    },
  };
}

export function createFunctionCoverageTracker(targetExports: readonly string[]) {
  let cases = 0;
  let okCount = 0;
  let evalErrorCount = 0;
  let resourceLimitCount = 0;
  let explicitFailCount = 0;
  const counts = new Map<string, ExportFuzzCoverage>();
  for (const name of targetExports) {
    counts.set(name, { cases: 0, ok: 0, evalError: 0, resourceLimit: 0, explicitFail: 0 });
  }
  return {
    record(fnName: string, outcome: NormalizedOutcome): void {
      cases++;
      let row = counts.get(fnName);
      if (!row) {
        row = { cases: 0, ok: 0, evalError: 0, resourceLimit: 0, explicitFail: 0 };
        counts.set(fnName, row);
      }
      row.cases++;
      if (outcome.kind === 'ok') { okCount++; row.ok++; }
      else if (outcome.kind === 'resource-limit') { resourceLimitCount++; row.resourceLimit++; }
      else if (outcome.kind === 'explicit-fail') { explicitFailCount++; row.explicitFail++; }
      else { evalErrorCount++; row.evalError++; }
    },
    finish(): ProveFuzzCoverage {
      const fuzzedExports: string[] = [];
      const unfuzzedExports: string[] = [];
      const byExport: Record<string, ExportFuzzCoverage> = {};
      for (const [name, row] of counts) {
        if (row.cases > 0) fuzzedExports.push(name);
        else unfuzzedExports.push(name);
        Object.defineProperty(byExport, name, { value: row, enumerable: true, writable: true, configurable: true });
      }
      const warnings: string[] = [];
      if (cases > 0 && okCount === 0) {
        warnings.push(
          `No fuzz calls returned a value (0/${cases}); generated inputs may not satisfy expected input shapes (supply schema or scenarios).`,
        );
      }
      if (cases > 0 && unfuzzedExports.length > 0) {
        warnings.push(
          `Unfuzzed exports (${unfuzzedExports.length}/${targetExports.length}); increase fuzz.cases (max ${MAX_FUZZ_CASES}): ${formatNamePreview(unfuzzedExports)}`,
        );
      }
      return {
        okCount,
        evalErrorCount,
        resourceLimitCount,
        explicitFailCount,
        fuzzedExports,
        unfuzzedExports,
        byExport,
        warnings,
      };
    },
  };
}

/** Append clamping/timeout warnings and evaluate opt-in fuzz coverage gates. */
export function applyFuzzCoverageGates(params: {
  kind: PolicyProgramKind;
  coverage: ProveFuzzCoverage;
  casesRequested: number;
  fuzzCases: number;
  casesRun: number;
  casesClamped: boolean;
  rawDurationMs: number | undefined;
  maxDurationMs: number;
  durationClamped: boolean;
  timedOut: boolean;
  allRequirements: readonly string[];
  requireAllow: boolean;
  requireOk: boolean;
  requireFullCoverage: boolean;
}): boolean {
  const { coverage, kind } = params;
  if (params.casesClamped) {
    coverage.warnings.push(
      `Requested fuzz.cases (${params.casesRequested}) was clamped to ${params.fuzzCases} (allowed range 0..${MAX_FUZZ_CASES}).`,
    );
  }
  if (params.durationClamped) {
    coverage.warnings.push(
      `Requested fuzz.maxDurationMs (${String(params.rawDurationMs)}) was clamped to ${params.maxDurationMs} ms (allowed range ${MIN_FUZZ_DURATION_MS}..${MAX_FUZZ_DURATION_MS}).`,
    );
  }
  if (params.timedOut) {
    coverage.warnings.push(
      `Fuzzing stopped early after ${params.casesRun}/${params.fuzzCases} cases because maxDurationMs (${params.maxDurationMs} ms) was reached.`,
    );
  }
  let ok = true;
  if (kind === 'transition') {
    if (params.requireAllow && (coverage.allowCount ?? 0) === 0) {
      ok = false;
      coverage.warnings.push(
        `Coverage gate failed (requireAllow): expected at least one ALLOW fuzz case, got 0/${params.casesRun}.`,
      );
    }
    if (params.requireFullCoverage) {
      const deniedSet = new Set(coverage.deniedRequirements ?? []);
      const missing = params.allRequirements.filter((r) => !deniedSet.has(r));
      if (missing.length > 0) {
        ok = false;
        coverage.warnings.push(
          `Coverage gate failed (requireFullCoverage): ${missing.length}/${params.allRequirements.length} requirement(s) had no clean boolean deny: ${formatNamePreview(missing)}`,
        );
      }
    }
  } else {
    if (params.requireOk && (coverage.okCount ?? 0) === 0) {
      ok = false;
      coverage.warnings.push(
        `Coverage gate failed (requireOk): expected at least one ok fuzz call, got 0/${params.casesRun}.`,
      );
    }
    if (params.requireFullCoverage) {
      const unfuzzed = coverage.unfuzzedExports ?? [];
      if (unfuzzed.length > 0) {
        ok = false;
        const total = (coverage.fuzzedExports?.length ?? 0) + unfuzzed.length;
        coverage.warnings.push(
          `Coverage gate failed (requireFullCoverage): ${unfuzzed.length}/${total} export(s) were not fuzzed: ${formatNamePreview(unfuzzed)}`,
        );
      }
    }
  }
  return ok;
}

export type NormalizedOutcome =
  | { kind: 'ok'; value: unknown }
  | { kind: 'verdict'; ok: boolean; requirement?: string; fatal: boolean }
  | { kind: 'eval-error' }
  | { kind: 'resource-limit' }
  | { kind: 'explicit-fail'; message: string };

export function normalizeError(err: unknown): NormalizedOutcome {
  if (err instanceof ResourceLimitError) return { kind: 'resource-limit' };
  if (err instanceof Error && err.constructor.name === 'ResourceLimitError') return { kind: 'resource-limit' };
  if (err instanceof EvalError) return { kind: 'eval-error' };
  if (err instanceof Error && err.constructor.name === 'RuleError') return { kind: 'eval-error' };
  return { kind: 'explicit-fail', message: err instanceof Error ? err.message : String(err) };
}

export function normalizeVerdict(v: Verdict): NormalizedOutcome {
  if (v.ok) return { kind: 'verdict', ok: true, fatal: false };
  return { kind: 'verdict', ok: false, requirement: v.requirement, fatal: Boolean(v.fatal) };
}

export function outcomesEqual(a: NormalizedOutcome, b: NormalizedOutcome): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'verdict' && b.kind === 'verdict') {
    return a.ok === b.ok && a.fatal === b.fatal && (a.ok || a.requirement === b.requirement);
  }
  if (a.kind === 'ok' && b.kind === 'ok') {
    return JSON.stringify(toDiagnosticJsonValue(a.value)) === JSON.stringify(toDiagnosticJsonValue(b.value));
  }
  if (a.kind === 'explicit-fail' && b.kind === 'explicit-fail') {
    return a.message === b.message;
  }
  return true;
}

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ADVERSARIAL_SCALARS: readonly unknown[] = [
  0,
  -0,
  1,
  -1,
  2,
  10,
  1.5,
  -0.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  2 ** 53,
  '',
  'a',
  'vip',
  true,
  false,
  null,
  [],
  [0, 1],
  [1, 2, 3, 4, 5],
];

export const FORBIDDEN_PATH_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** Define an enumerable data property while skipping forbidden prototype-pollution keys. */
export function defineSafeProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (!key || FORBIDDEN_PATH_KEYS.has(key)) return;
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

export function setNestedPath(target: Record<string, unknown>, segments: readonly string[], value: unknown): void {
  let cur = target;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    if (FORBIDDEN_PATH_KEYS.has(seg)) return;
    const existing = Object.hasOwn(cur, seg) ? cur[seg] : undefined;
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      const next: Record<string, unknown> = {};
      defineSafeProperty(cur, seg, next);
      cur = next;
    } else {
      cur = existing as Record<string, unknown>;
    }
  }
  const last = segments[segments.length - 1];
  if (last) defineSafeProperty(cur, last, value);
}

export function randomScalar(next: () => number, includeAdversarial: boolean): unknown {
  if (includeAdversarial && next() < 0.35) {
    return ADVERSARIAL_SCALARS[Math.floor(next() * ADVERSARIAL_SCALARS.length)];
  }
  const bucket = Math.floor(next() * 6);
  if (bucket === 0) return Math.floor(next() * 21) - 5;
  if (bucket === 1) return Math.round((next() * 20 - 5) * 4) / 4;
  if (bucket === 2) return next() < 0.5;
  if (bucket === 3) return ['a', 'b', 'vip', ''][Math.floor(next() * 4)];
  if (bucket === 4) return null;
  const len = Math.floor(next() * 5);
  return Array.from({ length: len }, () => Math.floor(next() * 10) - 2);
}

export function generateTransitionCase(
  checked: CheckedPolicyIR,
  next: () => number,
  includeAdversarial: boolean,
): Transition {
  const roots: Record<'before' | 'after' | 'input', Record<string, unknown>> = {
    before: {},
    after: {},
    input: {},
  };
  const allPaths = new Set<string>();
  for (const set of checked.reads.values()) {
    for (const p of set) allPaths.add(p);
  }
  for (const path of allPaths) {
    const [root, ...rest] = path.split('.');
    if (root !== 'before' && root !== 'after' && root !== 'input') continue;
    if (!rest.length) continue;
    if (includeAdversarial && next() < 0.15) continue;
    setNestedPath(roots[root], rest, randomScalar(next, includeAdversarial));
  }
  return roots;
}
