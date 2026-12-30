import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: "64-entry rolling breadcrumb cap, NaN/Infinity normalization & ArgumentError key validation",
  behavior: "Caps rolling breadcrumbs at 64 FIFO entries, normalizes NaN and Infinity doubles to string literals, and throws ArgumentError on blank custom keys or non-scalar values.",
  featureKeys: ["CrashlyticsWireCodec"],
  status: "conforms",
  evidence: "Verified in `packages/flutter-client/test/crashlytics/firebase_crashlytics_unit_test.dart`, `packages/flutter-client/test/crashlytics/crashlytics_breadcrumbs_and_context_unit_test.dart`, and `packages/flutter-client/test/crashlytics/crashlytics_breadcrumbs_and_context_live_host_test.dart` (64/65/70-entry and concurrent 70-log FIFO rollover, explicit empty `breadcrumbs` on fresh instances, `NaN`/`-NaN`/`Infinity`/`-Infinity` string normalization, and immediate atomic `ArgumentError` rejection on blank keys and non-scalar values with zero emitted wire frames for rejected calls).",
  tests: [
    "packages/flutter-client/test/crashlytics/firebase_crashlytics_unit_test.dart",
    "packages/flutter-client/test/crashlytics/crashlytics_breadcrumbs_and_context_unit_test.dart",
    "packages/flutter-client/test/crashlytics/crashlytics_breadcrumbs_and_context_live_host_test.dart",
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
