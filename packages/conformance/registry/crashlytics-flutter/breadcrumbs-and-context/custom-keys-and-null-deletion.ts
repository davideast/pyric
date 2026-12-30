import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 20,
  api: "setCustomKey(key, value) / setCustomKeysAndValues(keysAndValues)",
  behavior: "Persists String, int, double, and bool custom keys on CrashlyticsBroker and deletes existing keys when null values are supplied via setCustomKeysAndValues.",
  featureKeys: ["FirebaseCrashlytics.setCustomKey", "FirebaseCrashlytics.setCustomKeysAndValues"],
  status: "conforms",
  evidence: "Verified in `packages/flutter-client/test/crashlytics/firebase_crashlytics_unit_test.dart`, `packages/flutter-client/test/crashlytics/crashlytics_breadcrumbs_and_context_unit_test.dart`, `packages/flutter-client/test/crashlytics/crashlytics_live_host_test.dart`, `packages/flutter-client/test/crashlytics/crashlytics_breadcrumbs_and_context_live_host_test.dart`, and `packages/pyric/test/crashlytics/broker-own-keys.test.ts` (scalar persistence, boundary doubles and safe integers, trimming and 1024-char surrogate-safe truncation, null deletion including fresh-instance broker deletion, 64-key per-instance cap parity with deletion-first batch replacement, and own prototype-named keys).",
  tests: [
    "packages/flutter-client/test/crashlytics/firebase_crashlytics_unit_test.dart",
    "packages/flutter-client/test/crashlytics/crashlytics_breadcrumbs_and_context_unit_test.dart",
    "packages/flutter-client/test/crashlytics/crashlytics_live_host_test.dart",
    "packages/flutter-client/test/crashlytics/crashlytics_breadcrumbs_and_context_live_host_test.dart",
    "packages/pyric/test/crashlytics/broker-own-keys.test.ts",
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
