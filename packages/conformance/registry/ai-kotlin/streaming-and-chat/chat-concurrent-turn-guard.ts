import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: "Chat concurrent in-flight turn guard (InvalidStateException)",
  behavior: "Rejects overlapping sendMessage or sendMessageStream calls on the same Chat instance with InvalidStateException and releases the turn lock after completion or failure.",
  featureKeys: ["InvalidStateException"],
  status: "conforms",
  evidence: "Verified in `packages/kt-client/src/test/kotlin/dev/pyric/ai/ChatSessionAndFunctionCallTest.kt` (rejectsInvalidPromptRolesAndConcurrentActiveRequests) and `packages/kt-client/src/test/kotlin/dev/pyric/e2e/AiLiveHostConcurrencyConformanceTest.kt` (chatConcurrentTurnGuardRejectsOverlappingUnaryCallsAndReleasesLockOnCompleteFailureTimeoutAndCancel, chatConcurrentTurnGuardRejectsOverlapsDuringLiveStreamAndReleasesOnCompleteErrorAndCancel).",
  tests: [
    "packages/kt-client/src/test/kotlin/dev/pyric/ai/ChatSessionAndFunctionCallTest.kt",
    "packages/kt-client/src/test/kotlin/dev/pyric/e2e/AiLiveHostConcurrencyConformanceTest.kt",
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
