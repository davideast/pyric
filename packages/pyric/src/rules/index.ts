/**
 * `pyric/rules`: the engine moved to `@pyric/rules` (#1521).
 * This entry re-exports it, wrapping `rtdbRules` so simulation refuses written
 * data the RTDB client SDK refuses before any rule runs (#1262).
 */
export * from '@pyric/rules';
export { rtdbRules } from './rtdb-rules.js';
