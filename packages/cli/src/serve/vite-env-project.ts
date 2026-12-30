/**
 * Auto-discovers a fallback Firebase project id (or `.firebaserc` alias) from
 * Vite's loaded `.env` environment without importing Vite at runtime.
 *
 * Leaf module so `@pyric/cli/vite` keeps a minimal cold-boot module graph.
 * Never mutates `process.env`, and never folds shell `process.env.PYRIC_PROJECT`
 * into the fallback (shell `PYRIC_PROJECT` has higher precedence in
 * `resolveFirebaseProject`).
 */
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import {
  describeFirebaseProject,
  type FirebaseProjectResolution,
} from '../cli/firebase-project.js';
import { sanitizeForTerminal } from './ai-terminal-text.js';

/**
 * Env variable names consulted inside Vite's `.env` files, in precedence order.
 *
 * `PYRIC_PROJECT` in `.env` / `.env.local` takes priority over generic
 * `VITE_FIREBASE_*` client vars within `.env` so an app can keep its client
 * `VITE_FIREBASE_PROJECT_ID` in `.env` and override the Pyric project locally
 * in `.env.local` with `PYRIC_PROJECT`. All of these sit below `options.project`,
 * `process.env.PYRIC_PROJECT`, `pyric.json#project`, `firebase use`, and
 * `.firebaserc` when passed into `resolveFirebaseProject`.
 */
export const VITE_ENV_PROJECT_KEYS = [
  'PYRIC_PROJECT',
  'VITE_FIREBASE_PROJECT_ID',
  'VITE_FIREBASE_PROJECT',
] as const;

export type ViteEnvProjectKey = (typeof VITE_ENV_PROJECT_KEYS)[number];

export interface ViteEnvProjectMatch {
  readonly project: string;
  readonly key: ViteEnvProjectKey;
}

export interface ViteEnvProjectConfig {
  mode?: string;
  root?: string;
  envDir?: string | false;
  env?: Record<string, unknown>;
}

function isFilesystemError(error: unknown): boolean {
  return error instanceof Error && 'code' in error;
}

function viteDotEnvFilenames(mode: string): string[] {
  const names = ['.env', '.env.local'];
  if (mode.length > 0 && mode !== 'local') {
    names.push(`.env.${mode}`, `.env.${mode}.local`);
  }
  return names;
}

function resolveDotEnvDir(config: ViteEnvProjectConfig): string | null {
  if (config.envDir === false) {
    return null;
  }
  if (typeof config.envDir === 'string' && config.envDir.length > 0) {
    const baseRoot = typeof config.root === 'string' && config.root.length > 0
      ? config.root
      : process.cwd();
    return path.resolve(baseRoot, config.envDir);
  }
  if (typeof config.root === 'string' && config.root.length > 0) {
    return path.resolve(config.root);
  }
  return null;
}

function readDotEnvFiles(mode: string, envDir: string): Record<string, string> {
  const loaded: Record<string, string> = {};
  for (const filename of viteDotEnvFilenames(mode)) {
    const filePath = path.join(envDir, filename);
    let raw: string;
    try {
      if (!statSync(filePath).isFile()) continue;
      raw = readFileSync(filePath, 'utf8');
    } catch (error) {
      if (isFilesystemError(error)) continue;
      throw error;
    }
    const parsed = parseEnv(raw);
    for (const [key, val] of Object.entries(parsed)) {
      if (val !== undefined) {
        loaded[key] = val;
      }
    }
  }
  return loaded;
}

/**
 * Discovers a Firebase project id (or `.firebaserc` alias) from Vite's `.env`
 * files and `resolved.env`, respecting `mode`, `root`, and `envDir`.
 */
export function resolveViteEnvProject(
  config: ViteEnvProjectConfig,
): ViteEnvProjectMatch | undefined {
  const mode = typeof config.mode === 'string' && config.mode.length > 0
    ? config.mode
    : 'development';
  const envDir = resolveDotEnvDir(config);
  const merged: Record<string, string> = envDir === null ? {} : readDotEnvFiles(mode, envDir);
  const viteEnv = config.env;
  if (viteEnv !== undefined && viteEnv !== null && typeof viteEnv === 'object') {
    for (const key of VITE_ENV_PROJECT_KEYS) {
      const value = viteEnv[key];
      if (typeof value === 'string') {
        merged[key] = value;
      }
    }
  }
  for (const key of VITE_ENV_PROJECT_KEYS) {
    const raw = merged[key];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      return { project: trimmed, key };
    }
  }
  return undefined;
}

/**
 * Formats the startup status line announcing the resolved Firebase project
 * when Vite's dev server boots. Returns `null` when no project was resolved.
 */
export function formatViteProjectStatusNote(
  resolution: FirebaseProjectResolution,
  viteEnvMatch?: ViteEnvProjectMatch,
): string | null {
  if (resolution.projectId === undefined || resolution.projectId.length === 0) {
    return null;
  }
  const safeResolution: FirebaseProjectResolution = {
    projectId: sanitizeForTerminal(resolution.projectId),
    source: resolution.source,
    ...(resolution.alias !== undefined
      ? { alias: sanitizeForTerminal(resolution.alias) }
      : {}),
  };
  let described = describeFirebaseProject(safeResolution);
  if (resolution.source === 'vite-env' && viteEnvMatch !== undefined) {
    const safeKey = sanitizeForTerminal(viteEnvMatch.key);
    described = described.replace(/\(from Vite \.env/, `(from Vite .env ${safeKey}`);
  }
  return `  [pyric] project: ${described}`;
}
