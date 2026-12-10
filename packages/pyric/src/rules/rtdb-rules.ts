/**
 * `pyric/rules` wrapper around `@pyric/rules`'s `rtdbRules` (#1262).
 *
 * Refuses written data the client SDK rejects in `validateFirebaseData`
 * (invalid keys, `NaN`, `±Infinity`, `undefined`, functions, `.value` beside
 * real children) as `UNSUPPORTED` with the SDK's exact error text, reusing
 * `validateWriteFor` from the SDK plane (`database/sandbox/normalize.ts`)
 * rather than duplicating validation logic.
 */
import {
  rtdbRules as rawRtdbRules,
  type RtdbCase,
  type RtdbCaseResult,
  type RtdbExplanation,
  type RtdbFirebaseJsonOptions,
  type RtdbRulesConstructor,
  type RtdbRuleset,
  type RtdbSimulationSummary,
} from '@pyric/rules';
import { jsonEqual } from '@pyric/rules/internal/rtdb-runtime';
import { pathSegments, setOwnProperty } from '../database/sandbox/data-tree.js';
import { validateWriteFor } from '../database/sandbox/normalize.js';

type UpdateEntry = { path: string; value: unknown };

function isPatch(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbsoluteUpdateEntry(entry: unknown): entry is UpdateEntry {
  if (typeof entry !== 'object' || entry === null) return false;
  const path = (entry as { path?: unknown }).path;
  return typeof path === 'string' && path.length > 0 && path.startsWith('/');
}

function canonicalPath(path: string): string {
  return `/${pathSegments(path).join('/')}`;
}

function thrownMessage(fn: () => void): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Why the RTDB client SDK would refuse the written data of `c` before any rule
 * runs, or `null` when it would accept it.
 *
 * Mirrors `validateFirebaseData` via {@link validateWriteFor}:
 * - `write` / `validate` `newData` (when present) is checked as `set` at `c.path`;
 * - `update` patch values are checked as `update` at `<path>/<key>`;
 * - `updates` entries are checked as `update` at each entry's `path`.
 */
function writtenDataProblem(c: RtdbCase): string | null {
  if (typeof c !== 'object' || c === null) return null;
  const path: unknown = c.path;
  if (typeof path !== 'string') return null;

  if (c.operation === 'update') {
    if (!isPatch(c.newData)) return null;
    const base = pathSegments(path);
    for (const [key, value] of Object.entries(c.newData)) {
      const targetPath = `/${[...base, ...pathSegments(key)].join('/')}`;
      const problem = thrownMessage(() => validateWriteFor('update', value, targetPath));
      if (problem !== null) return problem;
    }
    return null;
  }

  if (c.operation !== 'write' && c.operation !== 'validate') return null;

  if (c.updates !== undefined) {
    const updates: unknown = c.updates;
    if (!Array.isArray(updates) || !updates.every(isAbsoluteUpdateEntry)) return null;
    for (const entry of updates) {
      const problem = thrownMessage(() => validateWriteFor('update', entry.value, entry.path));
      if (problem !== null) return problem;
    }
    return null;
  }

  if (Object.hasOwn(c, 'newData')) {
    return thrownMessage(() => validateWriteFor('set', c.newData, path));
  }

  return null;
}

function safeWrittenDataProblem(c: RtdbCase): string | null {
  try {
    return writtenDataProblem(c);
  } catch {
    return null;
  }
}

/**
 * Build a probe copy of `c` with valid placeholder written values so
 * `@pyric/rules`'s pre-evaluation checks (instance resolution, path syntax,
 * `/.info` writes, query checks, `updates` shape/overlap/mismatch, and
 * `update` patch key/overlap checks) keep their exact precedence over
 * written-data validation and resolve the target `instance`.
 */
function sanitizedProbeCase(c: RtdbCase): RtdbCase {
  const probe: RtdbCase = { ...c };
  if (c.operation === 'update' && isPatch(c.newData)) {
    const sanitizedPatch: Record<string, unknown> = {};
    for (const key of Object.keys(c.newData)) {
      setOwnProperty(sanitizedPatch, key, null);
    }
    probe.newData = sanitizedPatch;
    return probe;
  }

  if (Array.isArray(c.updates) && c.updates.every(isAbsoluteUpdateEntry)) {
    const own = c.updates.find((entry) => canonicalPath(entry.path) === canonicalPath(c.path));
    const disagrees = own !== undefined && c.newData !== undefined && !jsonEqual(c.newData, own.value);
    probe.updates = c.updates.map((entry) => ({ path: entry.path, value: disagrees ? 2 : null }));
    if (Object.hasOwn(c, 'newData')) {
      if (c.newData === undefined) {
        delete probe.newData;
      } else {
        probe.newData = disagrees ? 1 : null;
      }
    }
    return probe;
  }

  if (Object.hasOwn(c, 'newData')) {
    probe.newData = null;
  }
  return probe;
}

function refusedCaseResult(inner: RtdbRuleset, c: RtdbCase, dataProblem: string): RtdbCaseResult {
  const probeResult = inner.simulate([sanitizedProbeCase(c)]).cases[0]!;
  const isPostCaseValidationFailure =
    probeResult.reason.startsWith('the ruleset does not compile:')
    || /^No 'validate' rule found for path '/.test(probeResult.reason);
  const refusedBeforeWriteData =
    probeResult.unsupported
    && probeResult.trace.length === 0
    && !isPostCaseValidationFailure;
  if (refusedBeforeWriteData) {
    return { ...probeResult, case: c };
  }
  return {
    case: c,
    ...(c.description !== undefined ? { description: c.description } : {}),
    ...(probeResult.instance !== undefined ? { instance: probeResult.instance } : {}),
    expectation: c.expectation,
    decision: 'UNSUPPORTED',
    passed: false,
    unsupported: true,
    matchedPath: c.path,
    matchedRule: '',
    reason: dataProblem,
    trace: [],
  };
}

function wrapRtdbRuleset(inner: RtdbRuleset): RtdbRuleset {
  return {
    lint: () => inner.lint(),
    toJSON: () => inner.toJSON(),
    coverage: (results, options) => inner.coverage(results, options),
    simulate(cases: RtdbCase[]): RtdbSimulationSummary {
      const problems = cases.map((c) => safeWrittenDataProblem(c));
      if (problems.every((problem) => problem === null)) {
        return inner.simulate(cases);
      }

      const validCases: RtdbCase[] = [];
      const validIndices: number[] = [];
      for (let i = 0; i < cases.length; i += 1) {
        if (problems[i] === null) {
          validCases.push(cases[i]!);
          validIndices.push(i);
        }
      }

      const caseResults: RtdbCaseResult[] = new Array(cases.length);
      if (validCases.length > 0) {
        const validSummary = inner.simulate(validCases);
        for (let j = 0; j < validIndices.length; j += 1) {
          caseResults[validIndices[j]!] = validSummary.cases[j]!;
        }
      }

      for (let i = 0; i < cases.length; i += 1) {
        const problem = problems[i];
        if (problem !== null) {
          caseResults[i] = refusedCaseResult(inner, cases[i]!, problem);
        }
      }

      let passed = 0;
      let failed = 0;
      let unsupported = 0;
      for (const result of caseResults) {
        if (result.unsupported) unsupported += 1;
        else if (result.passed) passed += 1;
        else failed += 1;
      }

      return {
        passed,
        failed,
        unsupported,
        cases: caseResults,
        coverage: inner.coverage(caseResults),
      };
    },
    explain(oneCase: RtdbCase): RtdbExplanation {
      const problem = safeWrittenDataProblem(oneCase);
      if (problem === null) {
        return inner.explain(oneCase);
      }
      const result = refusedCaseResult(inner, oneCase, problem);
      return {
        ...(result.instance !== undefined ? { instance: result.instance } : {}),
        decision: result.decision,
        expectation: result.expectation,
        passed: result.passed,
        unsupported: result.unsupported,
        matchedPath: result.matchedPath,
        matchedRule: result.matchedRule,
        reason: result.reason,
        trace: result.trace,
      };
    },
  };
}

function buildRtdbRules(input: Parameters<RtdbRulesConstructor>[0]): RtdbRuleset {
  return wrapRtdbRuleset(rawRtdbRules(input));
}

function fromFirebaseJson(
  firebaseJsonPath: string,
  options?: RtdbFirebaseJsonOptions,
): RtdbRuleset {
  return wrapRtdbRuleset(rawRtdbRules.fromFirebaseJson(firebaseJsonPath, options));
}

export const rtdbRules: RtdbRulesConstructor = Object.assign(buildRtdbRules, { fromFirebaseJson });
