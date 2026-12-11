/**
 * Browser- and Node-safe zero-egress local no-op implementations for
 * `firebase/crashlytics` and its four official framework adapters when running
 * under `@pyric/live` with default `telemetry: 'noop'`.
 *
 * Installs zero `window`/`document` listeners and makes zero network requests.
 */

export const TELEMETRY_NOOP_MODULE_PREFIX = '\0pyric-live-noop:';

export type CrashlyticsTelemetrySpecifier =
  | 'firebase/crashlytics'
  | 'firebase/crashlytics/react'
  | 'firebase/crashlytics/next-navigation'
  | 'firebase/crashlytics/react-router'
  | 'firebase/crashlytics/angular';

const CLIENT_DIRECTIVE_SPECIFIERS = new Set<CrashlyticsTelemetrySpecifier>([
  'firebase/crashlytics/react',
  'firebase/crashlytics/next-navigation',
  'firebase/crashlytics/react-router',
]);

export function telemetryNoopModuleId(specifier: string): string {
  return `${TELEMETRY_NOOP_MODULE_PREFIX}${specifier}`;
}

export function telemetrySpecifierOfModuleId(
  id: string,
): CrashlyticsTelemetrySpecifier | undefined {
  if (!id.startsWith(TELEMETRY_NOOP_MODULE_PREFIX)) return undefined;
  const specifier = id.slice(TELEMETRY_NOOP_MODULE_PREFIX.length);
  if (
    specifier === 'firebase/crashlytics' ||
    specifier === 'firebase/crashlytics/react' ||
    specifier === 'firebase/crashlytics/next-navigation' ||
    specifier === 'firebase/crashlytics/react-router' ||
    specifier === 'firebase/crashlytics/angular'
  ) {
    return specifier;
  }
  return undefined;
}

const handles = new WeakMap<object, { readonly app: unknown }>();
let loggedNotice = false;

function logNoticeOnce(): void {
  if (loggedNotice) return;
  loggedNotice = true;
  if (typeof console !== 'undefined' && typeof console.info === 'function') {
    console.info('[pyric/live] Telemetry silenced locally (no egress): firebase/crashlytics');
  }
}

/** Test-only helper resetting the per-process console info notice guard. */
export function resetCrashlyticsNoopNoticeForTests(): void {
  loggedNotice = false;
}

/** Local no-op `getCrashlytics(app, options)`: caches handle per app and emits no traffic. */
export function getCrashlytics(app?: unknown, _options?: unknown): { readonly app: unknown } {
  logNoticeOnce();
  if (typeof app === 'object' && app !== null) {
    let existing = handles.get(app);
    if (existing === undefined) {
      existing = { app };
      handles.set(app, existing);
    }
    return existing;
  }
  return { app };
}

/** Local no-op `log()`. */
export function log(_crashlytics?: unknown, _message?: string, _attributes?: unknown): void {}

/** Local no-op `recordError()`. */
export function recordError(_crashlytics?: unknown, _error?: unknown, _attributes?: unknown): void {}

/** Local no-op `flush()`: resolves immediately with zero network traffic. */
export function flush(_crashlytics?: unknown): Promise<void> {
  return Promise.resolve();
}

/** Local no-op `breadcrumbs()` feature token. */
export function breadcrumbs(_options?: unknown): { readonly name: 'breadcrumbs' } {
  return { name: 'breadcrumbs' };
}

/** Local no-op breadcrumb instrumentation token for `firebase/crashlytics`. */
interface NoopBreadcrumbInstrumentation {
  readonly name: string;
  readonly kind: 'logger' | 'tracer' | 'framework' | 'core';
}

function noopInstrumentation(
  name: string,
  kind: NoopBreadcrumbInstrumentation['kind'],
): NoopBreadcrumbInstrumentation {
  return { name, kind };
}

/** Local no-op `navigationTimings()` breadcrumb instrumentation. */
export function navigationTimings(): NoopBreadcrumbInstrumentation {
  return noopInstrumentation('navigationTimings', 'logger');
}

/** Local no-op `webVitals()` breadcrumb instrumentation. */
export function webVitals(): NoopBreadcrumbInstrumentation {
  return noopInstrumentation('webVitals', 'logger');
}

/** Local no-op `userActions()` breadcrumb instrumentation. */
export function userActions(): NoopBreadcrumbInstrumentation {
  return noopInstrumentation('userActions', 'logger');
}

/** Local no-op `fetchRequests()` breadcrumb instrumentation. */
export function fetchRequests(): NoopBreadcrumbInstrumentation {
  return noopInstrumentation('fetchRequests', 'tracer');
}

/** Local no-op `xhrRequests()` breadcrumb instrumentation. */
export function xhrRequests(): NoopBreadcrumbInstrumentation {
  return noopInstrumentation('xhrRequests', 'tracer');
}

/** Local no-op `documentLoads()` breadcrumb instrumentation. */
export function documentLoads(): NoopBreadcrumbInstrumentation {
  return noopInstrumentation('documentLoads', 'tracer');
}

/** Local no-op `routeChanges()` breadcrumb instrumentation. */
export function routeChanges(): NoopBreadcrumbInstrumentation {
  return noopInstrumentation('routeChanges', 'framework');
}

/** Local no-op `lifecycleEvents()` breadcrumb instrumentation. */
export function lifecycleEvents(): NoopBreadcrumbInstrumentation {
  return noopInstrumentation('lifecycleEvents', 'core');
}

/** Local no-op `all()` breadcrumb instrumentation preset. */
export function all(): NoopBreadcrumbInstrumentation[] {
  return [
    navigationTimings(),
    webVitals(),
    userActions(),
    fetchRequests(),
    xhrRequests(),
    documentLoads(),
    routeChanges(),
    lifecycleEvents(),
  ];
}

/** Local no-op `firebase/crashlytics/react` `<FirebaseCrashlytics />`. */
export function FirebaseCrashlytics(props: {
  firebaseApp?: unknown;
  crashlyticsOptions?: unknown;
}): null {
  getCrashlytics(props?.firebaseApp, props?.crashlyticsOptions);
  return null;
}

/** Pure route parameterization helper matching `firebase/crashlytics/next-navigation`. */
export function getParameterizedRoute(
  pathname: string | null,
  params: Record<string, string | string[] | undefined> | null,
): string {
  const base = typeof pathname === 'string' && pathname.length > 0 ? pathname : '/';
  if (params === null || typeof params !== 'object') return base;
  const segments = base.split('/');
  for (const [key, raw] of Object.entries(params)) {
    if (typeof raw === 'string' && raw.length > 0) {
      const idx = segments.indexOf(raw);
      if (idx !== -1) segments[idx] = `:${key}`;
    } else if (Array.isArray(raw) && raw.length > 0) {
      const joined = raw.join('/');
      const current = segments.join('/');
      if (current.includes(joined)) {
        return current.replace(joined, `:${key}*`);
      }
    }
  }
  return segments.join('/') || '/';
}

/** Local no-op `firebase/crashlytics/next-navigation` `<CrashlyticsRoutes />`. */
export function nextCrashlyticsRoutes(props: {
  firebaseApp?: unknown;
  crashlyticsOptions?: unknown;
}): null {
  getCrashlytics(props?.firebaseApp, props?.crashlyticsOptions);
  return null;
}

/** Local no-op `firebase/crashlytics/react-router` `<CrashlyticsRoutes />` passing children through. */
export function reactRouterCrashlyticsRoutes(props: {
  firebaseApp?: unknown;
  crashlyticsOptions?: unknown;
  children?: unknown;
}): unknown {
  getCrashlytics(props?.firebaseApp, props?.crashlyticsOptions);
  return props?.children ?? null;
}

/** Pure Angular URL decoration stripper matching `firebase/crashlytics/angular`. */
export function getRawPath(url: string): string {
  const withoutHash = url.split('#', 1)[0] ?? '';
  const withoutQuery = withoutHash.split('?', 1)[0] ?? '';
  const withoutMatrix = withoutQuery.replace(/;[^/]*/g, '');
  return withoutMatrix.length > 0 ? withoutMatrix : '/';
}

/** Pure Angular activated-route template helper matching `firebase/crashlytics/angular`. */
export function getSafeRoutePath(router: {
  readonly routerState?: {
    readonly snapshot?: {
      readonly root?: {
        readonly firstChild?: unknown;
        readonly pathFromRoot?: ReadonlyArray<{ readonly routeConfig?: { readonly path?: string } | null }>;
      };
    };
  };
}): string {
  let current = router?.routerState?.snapshot?.root as
    | {
        readonly firstChild?: unknown;
        readonly pathFromRoot?: ReadonlyArray<{ readonly routeConfig?: { readonly path?: string } | null }>;
      }
    | undefined;
  while (current?.firstChild) {
    current = current.firstChild as typeof current;
  }
  const segments: string[] = [];
  for (const node of current?.pathFromRoot ?? []) {
    const path = node.routeConfig?.path;
    if (typeof path === 'string' && path.length > 0) segments.push(path);
  }
  return `/${segments.join('/')}`;
}

/** Local no-op Angular `ErrorHandler` reporting nothing off-machine. */
export class FirebaseErrorHandler {
  constructor(app?: unknown, crashlyticsOptions?: unknown) {
    getCrashlytics(app, crashlyticsOptions);
  }
  handleError(_error: unknown): void {}
}

/** Local no-op `setupCrashlyticsRoutes()` for Angular. */
export function setupCrashlyticsRoutes(options: {
  firebaseApp?: unknown;
  crashlyticsOptions?: unknown;
}): void {
  getCrashlytics(options?.firebaseApp, options?.crashlyticsOptions);
}

/** Local no-op `provideCrashlytics()` returning an Angular-branded empty provider token. */
export function provideCrashlytics(
  _getAppFn?: () => unknown,
  _options?: unknown,
): { readonly ['\u0275brand']: 'EnvironmentProviders'; readonly ['\u0275providers']: unknown[] } {
  logNoticeOnce();
  return {
    '\u0275brand': 'EnvironmentProviders',
    '\u0275providers': [],
  };
}

const EXPORT_CLAUSES: Readonly<Record<CrashlyticsTelemetrySpecifier, string>> = {
  'firebase/crashlytics':
    'export { all, breadcrumbs, documentLoads, fetchRequests, flush, getCrashlytics, lifecycleEvents, log, navigationTimings, recordError, routeChanges, userActions, webVitals, xhrRequests }',
  'firebase/crashlytics/react':
    'export { FirebaseCrashlytics }',
  'firebase/crashlytics/next-navigation':
    'export { getParameterizedRoute, nextCrashlyticsRoutes as CrashlyticsRoutes }',
  'firebase/crashlytics/react-router':
    'export { reactRouterCrashlyticsRoutes as CrashlyticsRoutes }',
  'firebase/crashlytics/angular':
    'export { FirebaseErrorHandler, getRawPath, getSafeRoutePath, provideCrashlytics, setupCrashlyticsRoutes }',
};

/** Generate virtual ESM source for a silenced `firebase/crashlytics*` specifier. */
export function crashlyticsNoopModuleSource(
  specifier: CrashlyticsTelemetrySpecifier,
  noopFileUrl: string,
): string {
  const lines: string[] = [];
  if (CLIENT_DIRECTIVE_SPECIFIERS.has(specifier)) {
    lines.push("'use client';");
  }
  lines.push(`${EXPORT_CLAUSES[specifier]} from ${JSON.stringify(noopFileUrl)};`);
  lines.push('');
  return lines.join('\n');
}
