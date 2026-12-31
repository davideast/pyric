/**
 * Narrow `globalThis.fetch` interceptor installed by `@pyric/cli/register` in
 * sandbox mode only.
 *
 * Rewrites `GET` / `HEAD` fetches targeting production Firebase Storage / Cloud
 * Storage download URLs for buckets belonging to the active sandbox project onto
 * the connected hosted sandbox's HTTP(S) byte route, preserving method, `Range`
 * and conditional headers, `signal`, and pinned loopback TLS trust.
 *
 * All other URLs, non-GET/HEAD methods, non-project buckets, non-hosted or live
 * runs, and processes opting out via `PYRIC_REGISTER_FETCH_STORAGE=0` pass
 * straight through to the original `fetch` untouched.
 */
import type { HostTrust } from 'pyric/sandbox/internal';
import { parsePyricSandbox } from 'pyric/sandbox/internal/activation';
import { localStorageUrl, parseProductionStorageUrl } from 'pyric/storage/internal/byte-route';
import {
  honorsCertificatePin,
  isTrustedOrigin,
  trustedFetch,
  type HostFetch,
} from '../remote/loopback-tls.js';
import { resolveRemoteHost, type ResolvedRemoteHost } from '../remote/resolve-host.js';
import {
  resolveLoopbackTlsTrustForTarget,
  resolveSessionTokenForTarget,
} from '../serve/local-session-token.js';
import { isLiveRegisterActive } from './activation.js';
import {
  bucketBelongsToScope,
  bucketsFromPendingTargets,
  isStorageFetchDisabled,
  mergeStorageScopes,
  normalizeBucketId,
  normalizeProjectId,
  readEnvStorageScope,
  readProcessAppStorageScope,
  resolveWorkspaceProjectId,
  type ActiveStorageScope,
  type PendingStorageTargetEntry,
} from './storage-fetch-scope.js';

export { STORAGE_FETCH_ENV, isStorageFetchDisabled } from './storage-fetch-scope.js';

const STORAGE_FETCH_WRAPPED = Symbol.for('pyric.register.storageFetchWrapped');
const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);
const HOST_PROBE_TIMEOUT_MS = 2_000;
const MAX_CACHED_TRUSTED_FETCHERS = 8;

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface HostedTarget {
  readonly kind: 'hosted';
  readonly origin: string;
  readonly sessionToken?: string;
  readonly hostFetch: FetchLike;
  readonly hostScope: ActiveStorageScope;
  readonly pendingTargets: readonly PendingStorageTargetEntry[];
}

interface DisabledTarget {
  readonly kind: 'disabled';
  /** True for live hosts so interception never activates against them. */
  readonly sticky: boolean;
}

type ResolvedTarget = HostedTarget | DisabledTarget | null;

export interface StorageFetchInterceptOptions {
  /** Pinned `PYRIC_SANDBOX` activator value captured at register activation. */
  readonly activatedSandbox: string;
  /** Pinned `PYRIC_SANDBOX_INSTANCE` captured at register activation. */
  readonly activatedInstance?: string;
  /** Pinned `PYRIC_SESSION_TOKEN` captured at register activation. */
  readonly activatedSessionToken?: string;
  /** Underlying fetch to wrap and fall back to. Defaults to `globalThis.fetch`. */
  readonly originalFetch?: typeof fetch;
  /** Process environment. Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Working directory reader. Defaults to `PYRIC_LIVE_PROJECT_ROOT || process.cwd()`. */
  readonly cwd?: () => string;
  /** Live-register active check. Defaults to `isLiveRegisterActive`. */
  readonly isLiveActive?: () => boolean;
  /** Remote host resolver. Defaults to `resolveRemoteHost`. */
  readonly resolveHost?: (options: {
    cwd: string;
    configuredUrl?: string;
    instanceId?: string;
  }) => Promise<ResolvedRemoteHost>;
  /** Session token lookup for a resolved host base. */
  readonly resolveSessionToken?: (input: {
    cwd?: string;
    url?: string;
    env?: NodeJS.ProcessEnv;
    explicitToken?: string;
  }) => string | undefined;
  /** Loopback TLS trust lookup for an HTTPS host base. */
  readonly resolveTrust?: (input: { cwd?: string; url?: string }) => HostTrust | undefined;
  /** Whether the runtime checks pinned loopback TLS certificates. */
  readonly honorsPin?: () => boolean;
  /** Factory for pinned HTTPS fetchers. Defaults to `trustedFetch`. */
  readonly createTrustedFetch?: (trust: HostTrust) => HostFetch;
  /** Workspace project ID lookup for `cwd`. */
  readonly resolveProjectId?: (cwd: string, env: NodeJS.ProcessEnv) => string | undefined;
  /** Reads active project IDs / storage buckets from in-process Firebase app registries. */
  readonly readProcessApps?: () => ActiveStorageScope;
}

interface ExtractedRequest {
  readonly url: string;
  readonly method: string;
  readonly isRequestObject: boolean;
}

function extractRequest(input: RequestInfo | URL, init?: RequestInit): ExtractedRequest | null {
  if (typeof input === 'string') {
    return { url: input, method: (init?.method ?? 'GET').toUpperCase(), isRequestObject: false };
  }
  if (input instanceof URL) {
    return { url: input.href, method: (init?.method ?? 'GET').toUpperCase(), isRequestObject: false };
  }
  if (input instanceof Request) {
    return {
      url: input.url,
      method: (init?.method ?? input.method ?? 'GET').toUpperCase(),
      isRequestObject: true,
    };
  }
  return null;
}

/** Fast substring pre-filter before URL parsing to keep non-Storage fetches near zero-cost. */
function mayBeProductionStorageUrl(url: string): boolean {
  const lower = url.toLowerCase();
  if (!lower.startsWith('https://') && !lower.startsWith('http://')) return false;
  return (
    lower.includes('firebasestorage.googleapis.com') ||
    lower.includes('storage.googleapis.com') ||
    lower.includes('storage.cloud.google.com')
  );
}

function extractHostScope(
  health: Record<string, unknown>,
  init: Record<string, unknown>,
): { hostScope: ActiveStorageScope; pendingTargets: PendingStorageTargetEntry[] } {
  const projectIds = new Set<string>();
  const buckets = new Set<string>();
  const dbInstances = init.databaseInstances;
  if (typeof dbInstances === 'object' && dbInstances !== null) {
    const projectId = normalizeProjectId((dbInstances as { projectId?: unknown }).projectId);
    if (projectId !== undefined) projectIds.add(projectId);
  }
  // Ignore bridge's default placeholder label `'sandbox'` unless it came from init.json.
  const healthProject = normalizeProjectId(health.project);
  if (healthProject !== undefined && healthProject !== 'sandbox') {
    projectIds.add(healthProject);
  }
  const bucketRules = init.storageBucketRules;
  if (typeof bucketRules === 'object' && bucketRules !== null && !Array.isArray(bucketRules)) {
    for (const rawBucket of Object.keys(bucketRules)) {
      const bucket = normalizeBucketId(rawBucket);
      if (bucket !== undefined) buckets.add(bucket);
    }
  }
  const pendingTargets: PendingStorageTargetEntry[] = [];
  if (Array.isArray(init.storagePendingTargets)) {
    for (const entry of init.storagePendingTargets) {
      if (typeof entry === 'object' && entry !== null) {
        pendingTargets.push(entry as PendingStorageTargetEntry);
      }
    }
  }
  return { hostScope: { projectIds, buckets }, pendingTargets };
}

function buildRewrittenInit(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  method: string,
  sessionToken: string | undefined,
): { nextInit: RequestInit; signal: AbortSignal | undefined } {
  const sourceHeaders =
    init?.headers !== undefined
      ? init.headers
      : input instanceof Request
        ? input.headers
        : undefined;
  const headers = new Headers(sourceHeaders);
  // Drop caller authority/fetch-site headers so loopback routing uses the local host authority.
  headers.delete('host');
  headers.delete('origin');
  headers.delete('sec-fetch-site');
  if (!headers.has('x-pyric-byte-route')) {
    headers.set('x-pyric-byte-route', '1');
  }
  if (
    sessionToken !== undefined &&
    sessionToken.length > 0 &&
    !headers.has('x-pyric-session-token')
  ) {
    headers.set('x-pyric-session-token', sessionToken);
  }
  let signal: AbortSignal | undefined;
  if (init !== undefined && 'signal' in init) {
    signal = init.signal ?? undefined;
  } else if (input instanceof Request) {
    signal = input.signal;
  }
  const nextInit: RequestInit = {
    ...(init ?? {}),
    method,
    headers,
  };
  if (nextInit.redirect === undefined && input instanceof Request) {
    nextInit.redirect = input.redirect;
  }
  if (signal !== undefined) {
    nextInit.signal = signal;
  } else {
    delete nextInit.signal;
  }
  delete nextInit.body;
  return { nextInit, signal };
}

async function readJsonSafe(response: Response): Promise<Record<string, unknown> | null> {
  if (!response.ok) return null;
  try {
    const parsed: unknown = await response.json();
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Malformed or non-JSON reply.
  }
  return null;
}

/**
 * Creates a narrow `fetch` wrapper for sandbox Storage URL interception.
 * Exported separately from {@link installStorageFetchIntercept} for unit tests.
 */
export function createStorageFetchWrapper(options: StorageFetchInterceptOptions): typeof fetch {
  const originalFetch = options.originalFetch ?? globalThis.fetch;
  const env = options.env ?? process.env;
  const getCwd = options.cwd ?? (() => env.PYRIC_LIVE_PROJECT_ROOT || process.cwd());
  const isLiveActive = options.isLiveActive ?? isLiveRegisterActive;
  const resolveHost = options.resolveHost ?? resolveRemoteHost;
  const resolveSessionToken = options.resolveSessionToken ?? resolveSessionTokenForTarget;
  const resolveTrust = options.resolveTrust ?? resolveLoopbackTlsTrustForTarget;
  const honorsPin = options.honorsPin ?? honorsCertificatePin;
  const createTrustedFetch = options.createTrustedFetch ?? trustedFetch;
  const resolveProjectId = options.resolveProjectId ?? resolveWorkspaceProjectId;
  const readProcessApps = options.readProcessApps ?? readProcessAppStorageScope;

  const activation = parsePyricSandbox(options.activatedSandbox);
  const isRemoteSandbox = activation.mode === 'remote';
  const configuredUrl = activation.mode === 'remote' ? activation.url : undefined;

  const trustedFetchers = new Map<string, FetchLike>();
  const trustedFetchFor = (trust: HostTrust): FetchLike => {
    const key = `${trust.origin}\0${trust.fingerprint256}`;
    let fetcher = trustedFetchers.get(key);
    if (fetcher === undefined) {
      if (trustedFetchers.size >= MAX_CACHED_TRUSTED_FETCHERS) trustedFetchers.clear();
      const rawHostFetch = createTrustedFetch(trust);
      fetcher = (input, init) => rawHostFetch(input instanceof Request ? input.url : input, init);
      trustedFetchers.set(key, fetcher);
    }
    return fetcher;
  };

  let cachedTarget: Promise<ResolvedTarget> | undefined;
  let cachedWorkspaceDir: string | undefined;
  let cachedWorkspaceProjectId: string | undefined;

  const workspaceProjectScope = (cwd: string): ActiveStorageScope => {
    if (cachedWorkspaceDir !== cwd) {
      cachedWorkspaceDir = cwd;
      cachedWorkspaceProjectId = resolveProjectId(cwd, env);
    }
    const projectIds = new Set<string>();
    if (cachedWorkspaceProjectId !== undefined) projectIds.add(cachedWorkspaceProjectId);
    return { projectIds, buckets: new Set<string>() };
  };

  const probeHostedTarget = async (): Promise<ResolvedTarget> => {
    if (!isRemoteSandbox) return { kind: 'disabled', sticky: true };
    const cwd = getCwd();
    let resolved: ResolvedRemoteHost;
    try {
      resolved = await resolveHost({
        cwd,
        configuredUrl,
        instanceId: options.activatedInstance,
      });
    } catch {
      return null;
    }

    const base = resolved.wsBase.replace(/\/$/, '');
    let origin: string;
    try {
      origin = new URL(base).origin;
    } catch {
      return null;
    }

    const initialToken =
      resolved.token ??
      options.activatedSessionToken ??
      resolveSessionToken({ url: base, cwd, env });

    const candidateTrust =
      base.startsWith('https://') && honorsPin()
        ? resolveTrust({ cwd, url: base })
        : undefined;
    const trust =
      candidateTrust !== undefined && isTrustedOrigin(candidateTrust, base)
        ? candidateTrust
        : undefined;
    const hostFetch: FetchLike = trust === undefined ? originalFetch : trustedFetchFor(trust);

    const probeHeaders: Record<string, string> = { accept: 'application/json' };
    if (initialToken !== undefined && initialToken.length > 0) {
      probeHeaders['x-pyric-session-token'] = initialToken;
    }
    const probeInit = (): RequestInit => ({
      method: 'GET',
      headers: probeHeaders,
      signal: AbortSignal.timeout(HOST_PROBE_TIMEOUT_MS),
    });

    let healthRes: Response;
    let initRes: Response;
    try {
      [healthRes, initRes] = await Promise.all([
        hostFetch(`${base}/__pyric/health`, probeInit()),
        hostFetch(`${base}/__pyric/init.json`, probeInit()),
      ]);
    } catch {
      return null;
    }

    const health = await readJsonSafe(healthRes);
    if (health === null) return null;
    const isLiveHost =
      health.mode !== 'sandbox' || (health.live !== undefined && health.live !== null);
    if (isLiveHost) {
      return { kind: 'disabled', sticky: true };
    }

    const init = await readJsonSafe(initRes);
    if (init === null || init.hosted !== true) {
      return { kind: 'disabled', sticky: false };
    }

    const initToken =
      typeof init.sessionToken === 'string' && init.sessionToken.length > 0
        ? init.sessionToken
        : undefined;
    const { hostScope, pendingTargets } = extractHostScope(health, init);

    return {
      kind: 'hosted',
      origin,
      sessionToken: initialToken ?? initToken,
      hostFetch,
      hostScope,
      pendingTargets,
    };
  };

  const getHostedTarget = async (): Promise<ResolvedTarget> => {
    if (cachedTarget === undefined) {
      const pending = probeHostedTarget();
      cachedTarget = pending;
      const result = await pending;
      // Do not latch transient discovery failures or non-sticky non-hosted replies.
      const shouldEvict = result === null || (result.kind === 'disabled' && !result.sticky);
      if (shouldEvict && cachedTarget === pending) {
        cachedTarget = undefined;
      }
      return result;
    }
    return cachedTarget;
  };

  const matchesActiveProject = (bucket: string, target: HostedTarget): boolean => {
    const cwd = getCwd();
    const baseScope = mergeStorageScopes(
      target.hostScope,
      readProcessApps(),
      readEnvStorageScope(env),
      workspaceProjectScope(cwd),
    );
    const pendingScope = bucketsFromPendingTargets(target.pendingTargets, baseScope.projectIds);
    const fullScope = mergeStorageScopes(baseScope, pendingScope);
    return bucketBelongsToScope(bucket, fullScope);
  };

  const wrapped = async function fetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    if (!isRemoteSandbox || isStorageFetchDisabled(env) || isLiveActive()) {
      return originalFetch(input, init);
    }
    const extracted = extractRequest(input, init);
    if (extracted === null || !READ_METHODS.has(extracted.method)) {
      return originalFetch(input, init);
    }
    if (!mayBeProductionStorageUrl(extracted.url)) {
      return originalFetch(input, init);
    }
    const parsed = parseProductionStorageUrl(extracted.url);
    if (parsed === undefined) {
      return originalFetch(input, init);
    }

    const target = await getHostedTarget();
    if (target === null || target.kind !== 'hosted') {
      return originalFetch(input, init);
    }
    if (!matchesActiveProject(parsed.bucket, target)) {
      return originalFetch(input, init);
    }

    const localUrl = localStorageUrl(extracted.url, target.origin);
    if (localUrl === undefined) {
      return originalFetch(input, init);
    }

    const { nextInit, signal } = buildRewrittenInit(
      input,
      init,
      extracted.method,
      target.sessionToken,
    );
    try {
      return await target.hostFetch(localUrl, nextInit);
    } catch (error) {
      if (signal?.aborted) throw error;
      // A hosted dev server may have restarted on a new port or certificate;
      // clear cache and retry this idempotent GET/HEAD once against fresh discovery.
      cachedTarget = undefined;
      const refreshed = await getHostedTarget();
      if (refreshed === null || refreshed.kind !== 'hosted') throw error;
      if (!matchesActiveProject(parsed.bucket, refreshed)) throw error;
      const refreshedLocalUrl = localStorageUrl(extracted.url, refreshed.origin);
      if (refreshedLocalUrl === undefined) throw error;
      const refreshedRequest = buildRewrittenInit(
        input,
        init,
        extracted.method,
        refreshed.sessionToken,
      );
      return refreshed.hostFetch(refreshedLocalUrl, refreshedRequest.nextInit);
    }
  };

  Object.defineProperty(wrapped, 'name', { value: 'fetch', configurable: true });
  const typedWrapped = wrapped as typeof fetch;
  if ('preconnect' in originalFetch && typeof originalFetch.preconnect === 'function') {
    typedWrapped.preconnect = originalFetch.preconnect.bind(originalFetch);
  }
  Object.defineProperty(typedWrapped, STORAGE_FETCH_WRAPPED, { value: true });
  return typedWrapped;
}

/**
 * Installs the narrow Storage URL `globalThis.fetch` interceptor once per
 * sandbox-activated process. No-ops in live mode, local in-process sandbox mode,
 * or when `PYRIC_REGISTER_FETCH_STORAGE` disables interception.
 */
export function installStorageFetchIntercept(options: StorageFetchInterceptOptions): void {
  const env = options.env ?? process.env;
  if (isStorageFetchDisabled(env)) return;
  if ((options.isLiveActive ?? isLiveRegisterActive)()) return;
  if (parsePyricSandbox(options.activatedSandbox).mode !== 'remote') return;
  const currentFetch = globalThis.fetch;
  if (typeof currentFetch !== 'function') return;
  if ((currentFetch as unknown as Record<symbol, unknown>)[STORAGE_FETCH_WRAPPED] === true) return;
  globalThis.fetch = createStorageFetchWrapper({
    ...options,
    originalFetch: currentFetch,
  });
}
