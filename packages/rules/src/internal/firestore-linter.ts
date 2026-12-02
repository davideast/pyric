/**
 * `@pyric/rules/internal/firestore-linter` — browser-safe Firestore rules
 * linter and `2+modules` stdlib resolver without `zod`-backed test specs.
 */
export { lintFirestoreRules } from '../linter/linter.js';
export type { LintOptions, LintResult, LintWarning, RulesMetrics } from '../linter/linter.js';
export { resolveModulesBrowser } from '../modules/resolver-browser.js';
export { rulesSourceRejection } from '../grammar/source-compile-limits.js';
export type { RulesSourceRejection } from '../grammar/source-compile-limits.js';
