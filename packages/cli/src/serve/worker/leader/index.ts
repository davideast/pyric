/**
 * Main-thread leader host for same-origin pages when Web Workers are blocked.
 *
 * Pure re-export barrel for `@pyric/cli/serve/worker/leader`.
 */

export {
  connectLeaderSandbox,
  type ConnectLeaderSandboxOptions,
  type LeaderSandboxSession,
  type LeaderSessionMode,
  type LeaderSessionRole,
  type LeaderSessionState,
} from './runtime.js';
export {
  createMainThreadWorkerScope,
  type LocalLeaderLink,
  type MainThreadWorkerScope,
  type MainThreadWorkerScopeOptions,
} from './scope.js';
export {
  detectLeaderCapabilities,
  isRestrictedOriginError,
  startLeaderElection,
  type LeaderCapabilities,
  type LeaderCapabilityOverrides,
  type LeaderElectionHandle,
  type LeaderElectionOptions,
  type LeaderFallbackReason,
  type LeaderLease,
} from './election.js';
export {
  createLeaderClientPort,
  type LeaderClientPortHandle,
  type LeaderClientPortOptions,
  type LeaderConnectionState,
} from './client-port.js';
export {
  LEADER_NAMESPACE,
  LEADER_PROTOCOL_VERSION,
  isLeaderEnvelope,
  leaderChannelName,
  leaderLockName,
  leaderMetaKey,
  leaderPersistenceKey,
  mintLeaderEpoch,
  type BroadcastChannelLike,
  type BroadcastMessageEventLike,
  type LeaderEnvelope,
  type LeaderIdentity,
  type LockManagerLike,
  type LockRequestOptionsLike,
  type PageLifecycleLike,
  type PageTransitionEventLike,
} from './protocol.js';
export type { RtdbRulesObject } from './rules-store.js';
