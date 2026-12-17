/**
 * Standalone full in-page browser bundle entrypoint (`pyric/browser`).
 *
 * Exposes `initializeSandbox`, sandbox clock/error primitives, and the six
 * in-process Firebase client mirrors plus linter-free sandbox controls so
 * single-file ESM and classic IIFE CDN builds run with zero bare specifiers,
 * zero static `node:` imports, zero `import.meta`, and zero `zod`.
 */
export { initializeSandbox, SandboxError, getClock } from '../sandbox/index.js';
export type {
  AuthState,
  DenialContext,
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

import type * as firestoreSandboxTypes from '../firestore/sandbox-controls.js';
import * as firestoreSandboxRuntime from '../firestore/sandbox-controls-runtime.js';

export * as app from '../app/index.js';
export * as auth from '../auth/index.js';
export * as firestore from '../firestore/index.js';
/** Linter-free runtime Firestore sandbox controls (same surface as `pyric/sandbox/firestore`). */
export const firestoreSandbox: typeof firestoreSandboxTypes = firestoreSandboxRuntime;
export * as database from '../database/index.js';
export * as databaseSandbox from '../database/sandbox-controls.js';
export * as storage from '../storage/index.js';
export * as messaging from '../messaging/index.js';
export * as ai from '../ai/index.js';
export * as aiScripting from '../ai/scripting.js';
