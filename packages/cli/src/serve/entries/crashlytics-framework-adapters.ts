/**
 * Shared framework adapter factories for `firebase/crashlytics/{react,next-navigation,react-router,angular}`
 * across both sandbox served entries and live-mode local capture modules.
 */
import type { FirebaseApp } from 'pyric/app';
import type { Attributes, Crashlytics, CrashlyticsOptions } from 'pyric/crashlytics';
import {
  getRawPath,
  getSafeRoutePath,
  type AngularDestroyRefLike,
  type AngularErrorHandlerLike,
  type AngularNavigationEventLike,
  type AngularRouterLike,
  type CrashlyticsEnvironmentProviders,
} from 'pyric/crashlytics/angular';
import { validateCrashlyticsEndpointUrl } from 'pyric/crashlytics/internal';
import { getParameterizedRoute } from 'pyric/crashlytics/next-navigation';
import type { CrashlyticsReactElement, CrashlyticsRouteLocation } from 'pyric/crashlytics/react-router';
import {
  currentServedPathname,
  emitServedViewBoundary,
  matchServedReactRouterChildren,
} from './crashlytics-framework-runtime.js';

export interface CrashlyticsFrameworkCore {
  getCrashlytics(app?: FirebaseApp, options?: CrashlyticsOptions): Crashlytics;
  log(crashlytics: Crashlytics, message: string, attributes?: Attributes): void;
  recordError(crashlytics: Crashlytics, error: unknown, attributes?: Attributes): void;
}

interface BoundaryProps {
  onError: (error: unknown) => void;
  children: unknown;
}

interface BoundaryState {
  error: unknown;
}

interface ReactUpdaterLike {
  enqueueSetState?: (
    publicInstance: unknown,
    partialState: Partial<BoundaryState>,
    callback: (() => void) | undefined,
    callerName: string,
  ) => void;
}

class ServedCrashlyticsErrorBoundary {
  readonly props: BoundaryProps;
  state: BoundaryState;
  refs: Record<string, unknown> = {};
  updater?: ReactUpdaterLike;

  constructor(props: BoundaryProps, _context?: unknown, updater?: ReactUpdaterLike) {
    this.props = props;
    this.state = { error: null };
    this.updater = updater;
  }

  setState(partialState: Partial<BoundaryState>, callback?: () => void): void {
    this.updater?.enqueueSetState?.(this, partialState, callback, 'setState');
  }

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { error };
  }

  componentDidCatch(error: unknown): void {
    this.props.onError(error);
    throw error;
  }

  render(): unknown {
    if (this.state.error !== null) {
      return null;
    }
    return this.props.children;
  }
}

(
  ServedCrashlyticsErrorBoundary.prototype as unknown as { isReactComponent: Record<string, never> }
).isReactComponent = {};

function resolvePathname(
  locationProp: Partial<CrashlyticsRouteLocation> | string | undefined,
): string {
  if (typeof locationProp === 'string' && locationProp.length > 0) {
    return locationProp;
  }
  if (
    typeof locationProp === 'object' &&
    locationProp !== null &&
    typeof locationProp.pathname === 'string' &&
    locationProp.pathname.length > 0
  ) {
    return locationProp.pathname;
  }
  return currentServedPathname();
}

function isNavigationEnd(
  event: unknown,
): event is { readonly urlAfterRedirects: string } {
  if (typeof event !== 'object' || event === null) {
    return false;
  }
  const candidate = event as AngularNavigationEventLike;
  return typeof candidate.urlAfterRedirects === 'string';
}

function isMissingFirebaseAppError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  return (error as { code?: unknown }).code === 'app/no-app';
}

/** Build the four framework subpath adapters bound to a Crashlytics core (`getCrashlytics`, `log`, `recordError`). */
export function createCrashlyticsFrameworkAdapters(core: CrashlyticsFrameworkCore) {
  function FirebaseCrashlytics({
    firebaseApp,
    crashlyticsOptions,
  }: {
    firebaseApp: FirebaseApp;
    crashlyticsOptions?: CrashlyticsOptions;
  }): null {
    core.getCrashlytics(firebaseApp, crashlyticsOptions);
    return null;
  }

  function nextCrashlyticsRoutes({
    firebaseApp,
    crashlyticsOptions,
  }: {
    firebaseApp: FirebaseApp;
    crashlyticsOptions?: CrashlyticsOptions;
  }): null {
    const crashlytics = core.getCrashlytics(firebaseApp, crashlyticsOptions);
    const pattern = getParameterizedRoute(currentServedPathname(), null);
    emitServedViewBoundary(core.log, crashlytics, firebaseApp, pattern, crashlyticsOptions);
    return null;
  }

  function reactRouterCrashlyticsRoutes({
    firebaseApp,
    crashlyticsOptions,
    children,
    location,
  }: {
    firebaseApp: FirebaseApp;
    crashlyticsOptions?: CrashlyticsOptions;
    children?: unknown;
    location?: Partial<CrashlyticsRouteLocation> | string;
  }): CrashlyticsReactElement | null {
    const crashlytics = core.getCrashlytics(firebaseApp, crashlyticsOptions);
    const pathname = resolvePathname(location);
    const matched = matchServedReactRouterChildren(children, pathname);

    emitServedViewBoundary(core.log, crashlytics, firebaseApp, matched.pattern, crashlyticsOptions);

    if (matched.rendered === null || matched.rendered === undefined) {
      return null;
    }

    if (matched.elementSymbol !== undefined) {
      const boundaryElement = {
        $$typeof: matched.elementSymbol,
        type: ServedCrashlyticsErrorBoundary,
        key: pathname,
        ref: null,
        props: {
          onError: (error: unknown) => {
            core.recordError(crashlytics, error);
          },
          children: matched.rendered,
        },
        _owner: null,
        _store: {},
      };
      return boundaryElement as unknown as CrashlyticsReactElement;
    }

    return matched.rendered as CrashlyticsReactElement;
  }

  const errorHandlerCrashlytics = new WeakMap<AngularErrorHandlerLike, Crashlytics>();

  class FirebaseErrorHandler implements AngularErrorHandlerLike {
    constructor(app: FirebaseApp, crashlyticsOptions?: CrashlyticsOptions) {
      errorHandlerCrashlytics.set(this, core.getCrashlytics(app, crashlyticsOptions));
    }

    handleError(error: unknown): void {
      const crashlytics = errorHandlerCrashlytics.get(this);
      if (crashlytics !== undefined) {
        core.recordError(crashlytics, error);
      }
    }
  }

  function setupCrashlyticsRoutes({
    firebaseApp,
    router,
    destroyRef,
    crashlyticsOptions,
  }: {
    firebaseApp: FirebaseApp;
    router: AngularRouterLike;
    destroyRef: AngularDestroyRefLike;
    crashlyticsOptions?: CrashlyticsOptions;
  }): void {
    const crashlytics = core.getCrashlytics(firebaseApp, crashlyticsOptions);

    let lastRawPath: string | undefined;
    if (router.navigated) {
      const initialPattern = getSafeRoutePath(router);
      lastRawPath = getRawPath(router.url);
      emitServedViewBoundary(core.log, crashlytics, firebaseApp, initialPattern, crashlyticsOptions, true);
    }

    const subscription = router.events.subscribe((event: unknown) => {
      if (isNavigationEnd(event)) {
        const currentRawPath = getRawPath(event.urlAfterRedirects);
        if (currentRawPath !== lastRawPath) {
          lastRawPath = currentRawPath;
          const pattern = getSafeRoutePath(router);
          emitServedViewBoundary(core.log, crashlytics, firebaseApp, pattern, crashlyticsOptions, true);
        }
      }
    });

    destroyRef.onDestroy(() => {
      subscription.unsubscribe();
    });
  }

  function provideCrashlytics(
    getAppFn: () => FirebaseApp,
    options?: CrashlyticsOptions,
  ): CrashlyticsEnvironmentProviders {
    validateCrashlyticsEndpointUrl(options?.endpointUrl);
    try {
      const app = getAppFn();
      core.getCrashlytics(app, options);
    } catch (error) {
      if (!isMissingFirebaseAppError(error)) {
        throw error;
      }
      queueMicrotask(() => {
        try {
          const deferredApp = getAppFn();
          core.getCrashlytics(deferredApp, options);
        } catch (deferredError) {
          if (!isMissingFirebaseAppError(deferredError)) {
            throw deferredError;
          }
        }
      });
    }
    const providers: unknown[] = [];
    const envProviders: Record<string, unknown> = {};
    envProviders['\u0275brand'] = 'EnvironmentProviders';
    envProviders['\u0275providers'] = providers;
    return envProviders as unknown as CrashlyticsEnvironmentProviders;
  }

  return {
    react: {
      FirebaseCrashlytics,
    },
    nextNavigation: {
      CrashlyticsRoutes: nextCrashlyticsRoutes,
      getParameterizedRoute,
    },
    reactRouter: {
      CrashlyticsRoutes: reactRouterCrashlyticsRoutes,
    },
    angular: {
      FirebaseErrorHandler,
      getRawPath,
      getSafeRoutePath,
      provideCrashlytics,
      setupCrashlyticsRoutes,
    },
  };
}
