import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 40,
  api: "FirebaseAI.useAIEmulator(host, port)",
  behavior: "Validates non-empty host and 1..65535 port bounds, brackets IPv6 hosts, disconnects previously owned bridge clients, and connects to ws://<host>:<port>/__pyric/sandbox.",
  featureKeys: ["FirebaseAI.useAIEmulator"],
  status: "conforms",
  evidence: "Verified in `packages/flutter-client/test/ai/firebase_ai_test.dart` and `packages/flutter-client/test/live_host/ai_instance_and_emulator_live_host_test.dart` (validates host/port bounds, trims and brackets IPv6 hosts, disconnects owned bridges while preserving shared clients, and executes live unary and streaming AI operations over IPv4 and IPv6).",
  tests: [
    "packages/flutter-client/test/ai/firebase_ai_test.dart",
    "packages/flutter-client/test/live_host/ai_instance_and_emulator_live_host_test.dart",
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
