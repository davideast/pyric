/**
 * The bundle the import map serves for `firebase/firestore`.
 *
 * Imports `./in-page-runtime.js` (no top-level await) so module Service Workers
 * evaluate cleanly (#1070), while in-page apps without SharedWorker still wait
 * for rules, seed state, and persistence to load before their first operation
 * completes. The SDK surface lives in `./firestore-surface.js`, which a Node
 * process activated via `@pyric/cli/register` shares without the page runtime.
 */
import './init.js';
import { ensurePageRuntimeStarted } from './in-page-runtime.js';
ensurePageRuntimeStarted();
export * from './firestore-surface.js';
