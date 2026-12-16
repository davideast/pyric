/**
 * Standalone RTDB-only browser bundle entrypoint (`pyric/browser/rtdb`).
 *
 * Exposes `initializeSandbox`, sandbox clock/error primitives, `app`,
 * `database`, and `databaseSandbox` controls without bundling Firestore,
 * offline linters, `zod`, `import.meta`, or `node:` imports.
 */
export { initializeSandbox, SandboxError, getClock } from '../sandbox/index.js';
export type {
  AuthState,
  LocalSandbox,
  RtdbDenialContext,
  Sandbox,
  SandboxConfig,
  SandboxContext,
  SandboxEvent,
  SandboxSnapshot,
  TabSyncHandle,
  TabSyncOptions,
  WriteStamp,
} from '../sandbox/index.js';

export * as app from '../app/index.js';
export * as database from '../database/index.js';
export * as databaseSandbox from '../database/sandbox-controls.js';
