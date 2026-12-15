/**
 * `pyric dev` in-page runtime -- top-level-await entrypoint loaded dynamically
 * by `./page.ts` (and evaluated directly in tests that expect module evaluation
 * to settle only after rules, seed state, and persistence are installed).
 *
 * Served SDK entries (`firebase/firestore`, `firebase/storage`,
 * `firebase/database`, `firebase/functions`) MUST NOT import this module
 * statically so Service Workers never encounter top-level await (#1070); they
 * import `./in-page-runtime.js` instead.
 */
import { startInPageRuntime } from './in-page-runtime.js';

export { sandbox, databaseRules, initPayload, type ServeDiagnostics } from './in-page-runtime.js';

await startInPageRuntime();
