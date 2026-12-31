import { LIVE_HOST_INSTANCE_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 40,
  api: "useCrashlyticsEmulator(host, port) / useEmulator(host, port) / offline store fallback",
  behavior: "Connects a dedicated PyricBridgeClient via useCrashlyticsEmulator (rejecting empty hosts or non-positive ports with invalid-argument) and falls back to CrashlyticsLocalStore when no bridge host is attached.",
  featureKeys: ["FirebaseCrashlytics.useCrashlyticsEmulator", "FirebaseCrashlytics.useEmulator", "CrashlyticsLocalStore"],
  status: "conforms",
  evidence: "Verified in `packages/flutter-client/test/crashlytics/firebase_crashlytics_unit_test.dart`, `packages/flutter-client/test/crashlytics/crashlytics_instance_and_collection_unit_test.dart`, and `packages/flutter-client/test/crashlytics/crashlytics_emulator_and_offline_live_host_test.dart` (full offline `LocalCrashlyticsStore` fallback with zero outbound sockets and 256-entry ring caps when no bridge is attached, immediate `invalid-argument` rejection for empty/malformed hosts and ports outside 1..65535 without replacing the active client, trimmed IPv4 and bare/bracketed IPv6 connections via `useCrashlyticsEmulator` and `useEmulator`, FIFO host switching across two live hosts, owned-bridge disconnection while preserving shared clients, fail-closed `unavailable` mapping and recovery on unreachable ports, and async `disposed` rejection).",
  tests: [
    "packages/flutter-client/test/crashlytics/firebase_crashlytics_unit_test.dart",
    "packages/flutter-client/test/crashlytics/crashlytics_instance_and_collection_unit_test.dart",
    "packages/flutter-client/test/crashlytics/crashlytics_emulator_and_offline_live_host_test.dart",
    LIVE_HOST_INSTANCE_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_INSTANCE_CONFORMANCE_TEST],
});
