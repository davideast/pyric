/**
 * Breadcrumb feature and instrumentation factories mirroring
 * `@firebase/crashlytics@0.2.1` (`firebase@13.5.0`) while remaining backwards
 * compatible with zero-argument `breadcrumbs()` from `@firebase/crashlytics@0.2.0`
 * (`firebase@13.4.0`).
 */
import type { BreadcrumbInstrumentation, CrashlyticsFeature } from './types.js';

const BREADCRUMBS_FEATURE_TAG = Symbol('pyric.crashlytics.breadcrumbs');

type BreadcrumbInstrumentationKind = 'logger' | 'tracer' | 'framework' | 'core';

interface InstrumentationDescriptor extends BreadcrumbInstrumentation {
  readonly name: string;
  readonly kind: BreadcrumbInstrumentationKind;
}

function createInstrumentation(
  name: string,
  kind: BreadcrumbInstrumentationKind,
): BreadcrumbInstrumentation {
  return Object.freeze({ name, kind } satisfies InstrumentationDescriptor);
}

/** Captures browser navigation timing for page loads as breadcrumb logs. */
export function navigationTimings(): BreadcrumbInstrumentation {
  return createInstrumentation('navigationTimings', 'logger');
}

/** Captures Core Web Vitals as breadcrumb logs. */
export function webVitals(): BreadcrumbInstrumentation {
  return createInstrumentation('webVitals', 'logger');
}

/** Captures user actions (clicks) as breadcrumb logs. */
export function userActions(): BreadcrumbInstrumentation {
  return createInstrumentation('userActions', 'logger');
}

/** Captures `fetch` requests as spans. */
export function fetchRequests(): BreadcrumbInstrumentation {
  return createInstrumentation('fetchRequests', 'tracer');
}

/** Captures `XMLHttpRequest` requests as spans. */
export function xhrRequests(): BreadcrumbInstrumentation {
  return createInstrumentation('xhrRequests', 'tracer');
}

/** Captures document load timing as spans. */
export function documentLoads(): BreadcrumbInstrumentation {
  return createInstrumentation('documentLoads', 'tracer');
}

/**
 * Captures route changes (navigation events) as breadcrumb logs when paired
 * with a Crashlytics framework integration (React Router, Next.js, or Angular).
 */
export function routeChanges(): BreadcrumbInstrumentation {
  return createInstrumentation('routeChanges', 'framework');
}

/** Captures page lifecycle events (foreground / background) as breadcrumb logs. */
export function lifecycleEvents(): BreadcrumbInstrumentation {
  return createInstrumentation('lifecycleEvents', 'core');
}

/** Returns every available breadcrumb instrumentation for `breadcrumbs({ capture: all() })`. */
export function all(): BreadcrumbInstrumentation[] {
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

function normalizeInstrumentations(capture: readonly unknown[]): BreadcrumbInstrumentation[] {
  const seen = new Set<string>();
  const filtered: InstrumentationDescriptor[] = [];
  for (const item of capture) {
    if (item === null || typeof item !== 'object') {
      continue;
    }
    const name = (item as { name?: unknown }).name;
    if (typeof name !== 'string' || name.length === 0 || seen.has(name)) {
      continue;
    }
    seen.add(name);
    filtered.push(item as InstrumentationDescriptor);
  }
  filtered.sort((a, b) => {
    if (a.name < b.name) return -1;
    if (a.name > b.name) return 1;
    return 0;
  });
  return filtered;
}

/**
 * Enables Crashlytics breadcrumb collection when passed in `CrashlyticsOptions.features`.
 *
 * Accepts `{ capture: BreadcrumbInstrumentation[] }` (matching `@firebase/crashlytics@0.2.1`
 * / `firebase@13.5.0`) as well as zero arguments for compatibility with `@firebase/crashlytics@0.2.0`
 * (`firebase@13.4.0`).
 */
export function breadcrumbs(options?: {
  capture: BreadcrumbInstrumentation[];
}): CrashlyticsFeature {
  let feature: Record<string, unknown>;
  if (options === undefined) {
    feature = { name: 'breadcrumbs' };
  } else {
    if (options === null || typeof options !== 'object' || !Array.isArray(options.capture)) {
      throw new Error(
        'breadcrumbs() requires a `capture` array (e.g. breadcrumbs({ capture: all() }))',
      );
    }
    feature = {
      name: 'breadcrumbs',
      instrumentations: normalizeInstrumentations(options.capture),
    };
  }
  Object.defineProperty(feature, BREADCRUMBS_FEATURE_TAG, {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return Object.freeze(feature);
}

/** Returns whether `feature` is a Crashlytics breadcrumbs plugin descriptor. */
function isBreadcrumbsFeature(feature: unknown): boolean {
  if (typeof feature !== 'object' || feature === null) {
    return false;
  }
  if (BREADCRUMBS_FEATURE_TAG in feature) {
    return true;
  }
  if ((feature as { name?: unknown }).name === 'breadcrumbs') {
    return true;
  }
  for (const sym of Object.getOwnPropertySymbols(feature)) {
    if (sym.description === 'pyric.crashlytics.breadcrumbs') {
      return true;
    }
  }
  return false;
}

/** Returns whether `features` includes a breadcrumbs plugin. */
export function hasBreadcrumbsFeature(features: readonly unknown[] | undefined): boolean {
  return Array.isArray(features) && features.some(isBreadcrumbsFeature);
}

/**
 * Returns whether the breadcrumbs feature in `features` captures the named
 * instrumentation. Legacy zero-argument `breadcrumbs()` (which omits an
 * explicit `instrumentations` list) captures all sandbox breadcrumb streams.
 */
export function breadcrumbsCaptures(
  features: readonly unknown[] | undefined,
  instrumentationName: string,
): boolean {
  if (!Array.isArray(features)) {
    return false;
  }
  for (const feature of features) {
    if (!isBreadcrumbsFeature(feature)) {
      continue;
    }
    const list = (feature as { instrumentations?: unknown }).instrumentations;
    if (!Array.isArray(list)) {
      return true;
    }
    for (const entry of list) {
      if (
        entry !== null &&
        typeof entry === 'object' &&
        (entry as { name?: unknown }).name === instrumentationName
      ) {
        return true;
      }
    }
    return false;
  }
  return false;
}
