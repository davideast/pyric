import { LIVE_HOST_SECURITY_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 20,
  api: "FirebaseException (plugin: 'firebase_crashlytics') bridge error mapping & dispose()",
  behavior: "Normalizes rejected crashlytics.* bridge operations into FirebaseException(plugin: 'firebase_crashlytics') with stripped error code prefixes and cleans up state on dispose().",
  featureKeys: ["FirebaseCrashlytics.dispose"],
  status: "conforms",
  evidence: "Verified in `packages/flutter-client/test/crashlytics/firebase_crashlytics_unit_test.dart`, `packages/flutter-client/test/crashlytics/crashlytics_security_and_isolation_unit_test.dart`, and `packages/flutter-client/test/crashlytics/crashlytics_errors_and_dispose_live_host_test.dart` (real `HostedRuntime` live-mode `PYRIC_LIVE_REFUSED` refusal across all 8 mutating ops while allowing read-only inspection, `persistence-unhealthy`, `resource-exhausted` operation-budget refusal, `invalid-argument` inbound validation, scoped `crashlytics/`, `firebase_crashlytics/`, and `firebase-crashlytics/` prefix stripping to lowercase kebab-case and `unknown` for blank/trailing-slash codes, foreign `FirebaseException` re-mapping, concise `toString()` without embedded `stackTrace`, `deadline-exceeded` timeouts, `unavailable` on malformed replies/disconnects/unreachable ports, atomic local state on failed mutations including `crash()`, and memoized `dispose()` draining queued ops, clearing `LocalCrashlyticsStore`, disconnecting owned bridges while keeping shared bridges open, and guarding every entry point with `disposed` without invoking `informationCollector` or sending wire frames).",
  tests: [
    "packages/flutter-client/test/crashlytics/firebase_crashlytics_unit_test.dart",
    "packages/flutter-client/test/crashlytics/crashlytics_security_and_isolation_unit_test.dart",
    "packages/flutter-client/test/crashlytics/crashlytics_errors_and_dispose_live_host_test.dart",
    LIVE_HOST_SECURITY_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_SECURITY_CONFORMANCE_TEST],
});
