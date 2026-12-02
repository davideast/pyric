/**
 * Optional registration seam for the Firestore rules linter.
 *
 * Keeps runtime-only browser bundles free of the full linter and inlined
 * stdlib `.rules` modules while preserving full lint diagnostics whenever
 * `pyric/sandbox/firestore` or `pyric/sandbox/internal` is loaded.
 */
import {
  parseToASTOrError,
  type LintOptions,
  type LintResult,
} from '@pyric/rules/internal/firestore-runtime';

export type FirestoreRulesLinter = (source: string, options?: LintOptions) => LintResult;
export type FirestoreModuleResolver = (
  source: string,
  options?: { targetService?: 'cloud.firestore' | 'firebase.storage' },
) => { success: true; data: { resolved: string } } | { success: false };

const LINTER_KEY = Symbol.for('pyric.firestore.rulesLinter');
const MODULE_RESOLVER_KEY = Symbol.for('pyric.firestore.moduleResolver');

/** Register the full Firestore rules linter on `globalThis`. */
export function registerFirestoreRulesLinter(linter: FirestoreRulesLinter): void {
  (globalThis as Record<symbol, unknown>)[LINTER_KEY] = linter;
}

/** Register the browser-safe `2+modules` resolver on `globalThis`. */
export function registerFirestoreModuleResolver(resolver: FirestoreModuleResolver): void {
  (globalThis as Record<symbol, unknown>)[MODULE_RESOLVER_KEY] = resolver;
}

/** Lower modular `2+modules` rules when a resolver is registered; otherwise pass through. */
export function resolveFirestoreModulesIfRegistered(
  source: string,
  targetService: 'cloud.firestore' | 'firebase.storage' = 'cloud.firestore',
): string {
  const registered = (globalThis as Record<symbol, unknown>)[MODULE_RESOLVER_KEY];
  if (typeof registered !== 'function') return source;
  const resolved = (registered as FirestoreModuleResolver)(source, { targetService });
  return resolved.success ? resolved.data.resolved : source;
}

/** Run the registered linter, or return a parse-only `LintResult` fallback. */
export function runFirestoreRulesLinter(source: string, options?: LintOptions): LintResult {
  const registered = (globalThis as Record<symbol, unknown>)[LINTER_KEY];
  if (typeof registered === 'function') {
    return (registered as FirestoreRulesLinter)(source, options);
  }
  const sourceSize = new TextEncoder().encode(source).byteLength;
  const metrics = {
    sourceSize,
    functionCount: 0,
    allowRuleCount: 0,
    maxChainDepth: 0,
    maxChainOp: '',
    maxLetBindings: 0,
    maxLetBindingsFunction: '',
    maxCallDepth: 0,
    maxEstimatedExpressions: 0,
    getCallCount: 0,
  };
  const parsed = parseToASTOrError(source);
  if (!parsed.ok) {
    return { warnings: [], metrics, parseError: parsed.error };
  }
  return { warnings: [], metrics };
}
