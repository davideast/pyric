/**
 * Public `pyric/crashlytics` barrel mirroring `firebase/crashlytics`
 * (`@firebase/crashlytics@0.2.0` / `0.2.1` public preview).
 */
export {
  all,
  breadcrumbs,
  documentLoads,
  fetchRequests,
  lifecycleEvents,
  navigationTimings,
  routeChanges,
  userActions,
  webVitals,
  xhrRequests,
} from './breadcrumbs.js';

export {
  flush,
  getCrashlytics,
  log,
  recordError,
} from './client.js';

export type {
  AttributePrimitive,
  Attributes,
  AttributeValue,
  BreadcrumbInstrumentation,
  Crashlytics,
  CrashlyticsAttributes,
  CrashlyticsFeature,
  CrashlyticsOptions,
} from './types.js';
