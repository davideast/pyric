/**
 * Resolve and plan the project's local `firebase` install for production AI mode.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** The project's resolved `firebase` package. */
export interface ProjectFirebase {
  /** The package directory, as resolved from the project. */
  root: string;
  version: string;
}

interface ResolveProjectFirebaseOptions {
  env?: NodeJS.ProcessEnv;
  /** Optional ancestor directory at which upward `node_modules` resolution stops (inclusive). */
  stopDir?: string;
}

export interface ProjectFirebasePlan {
  /** Pass to `bundleSdk`; absent when the real-SDK build is skipped. */
  projectFirebase?: { projectDir: string };
  /** One line to log when the build is skipped. */
  warning?: string;
}

/**
 * The environment setting(s) that turned production AI mode on, for messages.
 * Names both when both `PYRIC_AI_MODE=production` and `PYRIC_AI_PASSTHROUGH=1`
 * are set so unsetting only one does not silently leave production mode on.
 */
export function productionModeSetting(env: NodeJS.ProcessEnv): string {
  const isModeSet = env.PYRIC_AI_MODE === 'production';
  const isPassthroughSet = env.PYRIC_AI_PASSTHROUGH === '1';
  if (isModeSet && isPassthroughSet) {
    return 'PYRIC_AI_MODE=production and PYRIC_AI_PASSTHROUGH=1';
  }
  if (isModeSet) return 'PYRIC_AI_MODE=production';
  return 'PYRIC_AI_PASSTHROUGH=1';
}

/** Variable name(s) the user should unset to return to sandbox AI mode. */
export function productionModeUnsetHint(env: NodeJS.ProcessEnv): string {
  const isModeSet = env.PYRIC_AI_MODE === 'production';
  const isPassthroughSet = env.PYRIC_AI_PASSTHROUGH === '1';
  if (isModeSet && isPassthroughSet) {
    return 'PYRIC_AI_MODE and PYRIC_AI_PASSTHROUGH';
  }
  if (isModeSet) return 'PYRIC_AI_MODE';
  return 'PYRIC_AI_PASSTHROUGH';
}

/**
 * Find the `firebase` package the project's own code resolves, walking up
 * `node_modules` directories from `projectDir` as Node does (stopping after
 * `options.stopDir` when provided). Throws a message telling the user to
 * install it when none resolves.
 */
export function resolveProjectFirebase(
  projectDir: string,
  options: ResolveProjectFirebaseOptions = {},
): ProjectFirebase {
  const env = options.env ?? process.env;
  const stopDir = options.stopDir !== undefined ? resolve(options.stopDir) : undefined;
  let dir = resolve(projectDir);
  while (true) {
    const manifest = join(dir, 'node_modules', 'firebase', 'package.json');
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string };
      return { root: dirname(manifest), version: pkg.version ?? '0.0.0' };
    }
    if (stopDir !== undefined && dir === stopDir) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    `pyric sandbox: production AI mode (${productionModeSetting(env)}) serves the Firebase SDK from this project, ` +
      `but no firebase package resolves from ${projectDir}. Install it with \`npm install firebase\`, ` +
      `or unset ${productionModeUnsetHint(env)} to answer firebase/ai from the Pyric sandbox.`,
  );
}

/**
 * Decide whether production AI mode builds the Firebase SDK. Plain
 * `pyric sandbox` serves the page itself, so a missing `firebase` throws.
 * With a child command the child resolves `firebase` on its own, so a
 * missing one only skips the build and warns.
 */
export function planProjectFirebase(
  projectDir: string,
  hasChildCommand: boolean,
  env: NodeJS.ProcessEnv = process.env,
  options: { stopDir?: string } = {},
): ProjectFirebasePlan {
  try {
    resolveProjectFirebase(projectDir, { env, stopDir: options.stopDir });
  } catch (error) {
    if (!hasChildCommand) throw error;
    return {
      warning:
        `  \u26a0 production AI mode (${productionModeSetting(env)}): no firebase package resolves from ${projectDir}, ` +
        `so the Firebase SDK is not built. Pages the sandbox serves itself (import map) need firebase installed where pyric starts; ` +
        `your command resolves firebase on its own.`,
    };
  }
  return { projectFirebase: { projectDir } };
}
