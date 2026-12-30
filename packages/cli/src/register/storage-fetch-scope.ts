/**
 * Active-project and storage-bucket scoping for `@pyric/cli/register`'s
 * server-side `fetch()` interceptor.
 *
 * Keeps bucket matching strict: only buckets belonging to the active sandbox
 * project (`<projectId>.appspot.com`, `<projectId>.firebasestorage.app`, or an
 * explicitly configured bucket for the active project) are routed to the local
 * hosted byte route. Unrelated third-party buckets pass through untouched.
 */
import { readFileSync } from 'node:fs';
import { findFirebaseProjectDir, resolveFirebaseProject } from '../cli/firebase-project.js';

/** Environment toggle that opts a process out of Storage URL fetch interception. */
export const STORAGE_FETCH_ENV = 'PYRIC_REGISTER_FETCH_STORAGE';

const DISABLED_TOGGLE_VALUES: ReadonlySet<string> = new Set(['0', 'false', 'off']);

/** Symbols shared with `pyric-admin/app` without importing it. */
const ADMIN_APP_REGISTRY = Symbol.for('pyric.admin.app.registry');
const ADMIN_CREDENTIAL_PROJECT_ID = Symbol.for('pyric.admin.credential.projectId');
const ADMIN_APP_CREDENTIAL_PROJECT_ID = Symbol.for('pyric.admin.app.credentialProjectId');

/** Symbol populated by `@pyric/cli/register/client/app` when client apps initialize in Node. */
export const CLIENT_APP_OPTIONS_REGISTRY = Symbol.for('pyric.register.clientAppOptions');

const DEFAULT_SANDBOX_BUCKET = 'pyric-default';
const DEFAULT_BUCKET_SUFFIXES = ['.appspot.com', '.firebasestorage.app'] as const;

export interface ClientAppScopeEntry {
  readonly projectId?: string;
  readonly storageBucket?: string;
}

export interface ActiveStorageScope {
  readonly projectIds: ReadonlySet<string>;
  readonly buckets: ReadonlySet<string>;
}

export interface PendingStorageTargetEntry {
  readonly bucketsByProject?: Record<string, readonly string[]>;
}

/** Whether `PYRIC_REGISTER_FETCH_STORAGE` disables fetch interception in `env`. */
export function isStorageFetchDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[STORAGE_FETCH_ENV];
  if (typeof raw !== 'string') return false;
  return DISABLED_TOGGLE_VALUES.has(raw.trim().toLowerCase());
}

/** Normalizes a bucket name (stripping `gs://`, trailing slashes, and case). */
export function normalizeBucketId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().replace(/^gs:\/\//i, '').replace(/\/+$/, '').toLowerCase();
  if (cleaned.length === 0 || cleaned === DEFAULT_SANDBOX_BUCKET) return undefined;
  return cleaned;
}

/** Normalizes a Firebase project ID to trimmed lowercase, or undefined when empty. */
export function normalizeProjectId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase();
  return cleaned.length > 0 ? cleaned : undefined;
}

/** Extracts `<projectId>` from `<projectId>.appspot.com` or `<projectId>.firebasestorage.app`. */
export function projectIdFromDefaultBucket(bucket: string): string | undefined {
  const normalized = normalizeBucketId(bucket);
  if (normalized === undefined) return undefined;
  for (const suffix of DEFAULT_BUCKET_SUFFIXES) {
    if (normalized.endsWith(suffix)) {
      const prefix = normalized.slice(0, -suffix.length);
      if (prefix.length > 0) return prefix;
    }
  }
  return undefined;
}

export function createEmptyStorageScope(): ActiveStorageScope {
  return { projectIds: new Set<string>(), buckets: new Set<string>() };
}

export function mergeStorageScopes(...scopes: readonly ActiveStorageScope[]): ActiveStorageScope {
  const projectIds = new Set<string>();
  const buckets = new Set<string>();
  for (const scope of scopes) {
    for (const projectId of scope.projectIds) projectIds.add(projectId);
    for (const bucket of scope.buckets) buckets.add(bucket);
  }
  return { projectIds, buckets };
}

/**
 * Returns true when `bucket` belongs to the active sandbox project scope:
 * either an explicitly configured bucket, or `<projectId>.appspot.com` /
 * `<projectId>.firebasestorage.app` for an active project ID.
 */
export function bucketBelongsToScope(bucket: string, scope: ActiveStorageScope): boolean {
  const normalized = normalizeBucketId(bucket);
  if (normalized === undefined) return false;
  if (scope.buckets.has(normalized)) return true;
  for (const projectId of scope.projectIds) {
    if (
      normalized === `${projectId}.appspot.com` ||
      normalized === `${projectId}.firebasestorage.app`
    ) {
      return true;
    }
  }
  // When only a default-form storageBucket was configured without an explicit
  // projectId, recognize its sibling default bucket for the same project.
  if (scope.projectIds.size === 0) {
    for (const configuredBucket of scope.buckets) {
      const inferred = projectIdFromDefaultBucket(configuredBucket);
      if (
        inferred !== undefined &&
        (normalized === `${inferred}.appspot.com` ||
          normalized === `${inferred}.firebasestorage.app`)
      ) {
        return true;
      }
    }
  }
  return false;
}

function addProjectId(target: Set<string>, raw: unknown): void {
  const projectId = normalizeProjectId(raw);
  if (projectId !== undefined) target.add(projectId);
}

function addBucket(target: Set<string>, raw: unknown): void {
  const bucket = normalizeBucketId(raw);
  if (bucket !== undefined) target.add(bucket);
}

/** Reads active project IDs and storage buckets from in-process Firebase Admin and client app registries. */
export function readProcessAppStorageScope(): ActiveStorageScope {
  const projectIds = new Set<string>();
  const buckets = new Set<string>();
  const globals = globalThis as unknown as Record<symbol, unknown>;

  const adminRegistry = globals[ADMIN_APP_REGISTRY];
  if (adminRegistry instanceof Map) {
    for (const app of adminRegistry.values()) {
      if (typeof app !== 'object' || app === null) continue;
      let options: Record<string, unknown> | undefined;
      try {
        const candidate = (app as { options?: unknown }).options;
        if (typeof candidate === 'object' && candidate !== null) {
          options = candidate as Record<string, unknown>;
        }
      } catch {
        // Skip deleted or throwing app handles.
        continue;
      }
      addProjectId(projectIds, options?.projectId);
      addBucket(buckets, options?.storageBucket);
      addProjectId(projectIds, (app as Record<symbol, unknown>)[ADMIN_APP_CREDENTIAL_PROJECT_ID]);
      const credential = options?.credential;
      if (typeof credential === 'object' && credential !== null) {
        addProjectId(
          projectIds,
          (credential as Record<symbol, unknown>)[ADMIN_CREDENTIAL_PROJECT_ID],
        );
      }
    }
  }

  const clientRegistry = globals[CLIENT_APP_OPTIONS_REGISTRY];
  if (clientRegistry instanceof Map) {
    for (const entry of clientRegistry.values()) {
      if (typeof entry !== 'object' || entry === null) continue;
      const typed = entry as ClientAppScopeEntry;
      addProjectId(projectIds, typed.projectId);
      addBucket(buckets, typed.storageBucket);
    }
  }

  return { projectIds, buckets };
}

function parseFirebaseConfigEnv(raw: string | undefined): { projectId?: unknown; storageBucket?: unknown } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    const text = trimmed.startsWith('{') ? trimmed : readFileSync(trimmed, 'utf8');
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as { projectId?: unknown; storageBucket?: unknown };
    }
  } catch {
    // Ignore unreadable or malformed FIREBASE_CONFIG.
  }
  return null;
}

/** Reads active project IDs and storage buckets from standard Firebase/Pyric environment variables. */
export function readEnvStorageScope(env: NodeJS.ProcessEnv = process.env): ActiveStorageScope {
  const projectIds = new Set<string>();
  const buckets = new Set<string>();
  const firebaseConfig = parseFirebaseConfigEnv(env.FIREBASE_CONFIG);
  if (firebaseConfig !== null) {
    addProjectId(projectIds, firebaseConfig.projectId);
    addBucket(buckets, firebaseConfig.storageBucket);
  }
  addProjectId(projectIds, env.PYRIC_PROJECT);
  addProjectId(projectIds, env.GOOGLE_CLOUD_PROJECT);
  addProjectId(projectIds, env.GCLOUD_PROJECT);
  return { projectIds, buckets };
}

/** Resolves the project ID configured in the workspace around `cwd`. */
export function resolveWorkspaceProjectId(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  try {
    const projectDir = findFirebaseProjectDir(cwd) ?? cwd;
    const resolved = resolveFirebaseProject({ projectDir, env });
    return normalizeProjectId(resolved.projectId);
  } catch {
    return undefined;
  }
}

/** Expands unresolved Storage deploy targets from `/__pyric/init.json` for every known active project ID. */
export function bucketsFromPendingTargets(
  pendingTargets: readonly PendingStorageTargetEntry[],
  projectIds: ReadonlySet<string>,
): ActiveStorageScope {
  const buckets = new Set<string>();
  if (pendingTargets.length === 0 || projectIds.size === 0) {
    return { projectIds: new Set<string>(), buckets };
  }
  for (const target of pendingTargets) {
    const byProject = target.bucketsByProject;
    if (typeof byProject !== 'object' || byProject === null) continue;
    for (const [rawProjectId, rawBuckets] of Object.entries(byProject)) {
      const normalizedProject = normalizeProjectId(rawProjectId);
      if (normalizedProject === undefined || !projectIds.has(normalizedProject)) continue;
      if (!Array.isArray(rawBuckets)) continue;
      for (const bucket of rawBuckets) addBucket(buckets, bucket);
    }
  }
  return { projectIds: new Set<string>(), buckets };
}
