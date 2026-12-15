/**
 * `firebase/functions` under the served sandbox: connects the page runtime as
 * the sandbox peer and routes callable requests to Pyric's gateway across
 * sandbox and production AI modes, without top-level await.
 */
import './init.js';
import { ensurePageRuntimeStarted } from './in-page-runtime.js';
ensurePageRuntimeStarted();
export * from './functions-surface.js';
