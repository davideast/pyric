import { LIVE_HOST_CONFORMANCE_TEST } from '../defaults.ts';
import { row } from './section.ts';

export default row({
  order: 30,
  api: "ChatSession FIFO pipelined turn queue, lazy onListen reservation, and mid-stream cancel rollback",
  behavior: "Serializes pipelined sendMessageStream and sendMessage turns in FIFO order, defers queue reservation until Stream.listen, and excludes cancelled or mid-stream errored turns without poisoning later turns.",
  featureKeys: ["ChatSession.pipelining"],
  status: "conforms",
  evidence: "Verified in `packages/flutter-client/test/ai/ai_chat_session_test.dart`, `packages/flutter-client/test/ai/ai_concurrent_streams_test.dart`, and `packages/flutter-client/test/live_host/ai_streaming_and_chat_live_host_test.dart` (defensively clones initial history, defers queue reservation until Stream.listen, serializes pipelined turns in FIFO order, and excludes queued/mid-stream cancelled or errored turns without poisoning later turns).",
  tests: [
    "packages/flutter-client/test/ai/ai_chat_session_test.dart",
    "packages/flutter-client/test/ai/ai_concurrent_streams_test.dart",
    "packages/flutter-client/test/live_host/ai_streaming_and_chat_live_host_test.dart",
    LIVE_HOST_CONFORMANCE_TEST,
  ],
  hostConformanceTests: [LIVE_HOST_CONFORMANCE_TEST],
});
