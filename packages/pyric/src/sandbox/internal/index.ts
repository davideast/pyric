/**
 * `pyric/sandbox/internal` - adapter-only protocol surface.
 *
 * Service adapter packages (`pyric-admin`, future `pyric/firestore`,
 * `pyric/auth`, etc.) consume this subpath to reach the underlying
 * `LocalEnvironment` and any other primitives that need to flow
 * through the sandbox boundary.
 *
 * **Not part of the public API.** The shape is subject to change
 * without breaking-change semantics across `pyric/sandbox` versions.
 * External adapter authors shouldn't rely on this - when the protocol
 * stabilizes (post-multi-service architecture) it'll be promoted.
 *
 * Documented in the design rationale section "Migration
 * scope summary".
 */
import { lintFirestoreRules, resolveModulesBrowser } from '@pyric/rules/internal/firestore-linter';
import { ensureFirestoreBackendRegistered } from '../../firestore/sandbox/register-backend.js';
import {
  registerFirestoreModuleResolver,
  registerFirestoreRulesLinter,
} from '../../firestore/sandbox/rules-linter-registry.js';

ensureFirestoreBackendRegistered();
registerFirestoreRulesLinter(lintFirestoreRules);
registerFirestoreModuleResolver(resolveModulesBrowser);

export { withDatabaseRulesPreservedOnReset } from "../../database/sandbox/backend-for.js";
export { getInternalEnv } from './sandbox-impl.js';
export { rehydrateSnapshotDocument } from './snapshot-firestore-docs.js';
export {
  applyUnescapedUserMapPaths,
  hasCollidingFirestoreMarkerShape,
  stampUnescapedUserMap,
} from '../../firestore/sandbox/unescaped-map.js';
export {
  getAuthLens,
  onAuthLensChanged,
  resolveAuthLensState,
  switchAuthLens,
  type ResolvedAuthLensState,
} from './auth-lens.js';
export { authAccountsFor, refreshRefusal, registerAuthAccounts, type AuthAccounts, type AuthAccountStanding, type RefreshRefusalCode } from './auth-accounts.js';
export type { ToolContext, ToolHandler, ToolParameters, ToolResult } from './tool-handler.js';
export {
  CHUNK_FORMAT_VERSION,
  checksumDocs,
  pathToBucketId,
} from '../persistence/chunk-format.js';
export { decodeImportBundle, validatePersistenceEncoding } from '../persistence/import-bundle.js';
export {
  deserializeRtdbRecords,
  isRtdbRecordId,
  serializeRtdbServiceToRecords,
  validateRtdbImportRecord,
} from '../persistence/rtdb-records.js';
export { validatePersistedService, persistedServiceHasData, UnsupportedPersistedServiceError } from '../persistence/validate-services.js';
export { assertCheckpointState } from '../checkpoints/validation.js';
export { seedUserSchema, storedMetadataSchema } from './state-schemas.js';
export {
  BY_REFERENCE_ALTERNATIVE,
  InlineStorageLimitError,
  MAX_INLINE_STORAGE_BYTES,
  assertInlineStorageFits,
  base64DecodedLength,
  inlineStorageLimit,
  setInlineStorageLimitForTesting,
  type InlineStorageDocument,
} from './inline-storage-limit.js';
export { captureIndexQuery, analyzeIndexQuery, readIndexConfig, type IndexQuery, type IndexFinding } from '../../indexes/query-analysis.js';
export type { IndexesConfig, IndexesConfigEntry } from '../../indexes/types.js';
export {
  analyzeServiceIndex, captureDatabaseIndexQuery, databaseIndexLocations, indexService, isDatabaseIndexQuery,
  type DatabaseIndexQuery, type DatabaseIndexDefinition, type DatabaseIndexConfig,
  type ServiceIndexQuery, type ServiceIndexConfig, type ServiceIndexDefinition, type ServiceIndexFinding,
} from '../../indexes/service-query.js';
export { observationService, type SdkObservation } from './sdk-observation.js';
export { runSdkWrite } from './sdk-write-activity.js';
export { createSdkRates, createSdkRateMonitor, sdkRates } from './sdk-rates.js';
export type { AiRequestObservation, SdkRateSnapshot, SdkServiceRate, SdkMethodRate, SdkRateBucket } from './sdk-rates.js';
export { sdkMethodCoverage } from './sdk-coverage.js';
export type { SdkMethodCoverage, SdkMethodCategory } from './sdk-coverage.js';
export {
  createSdkActivityJournal,
  finishSdkRead,
  sdkActivity,
  type SdkActivityEvent,
  type SdkActivityHandle,
  type SdkActivityRecord,
  type SdkActivitySource,
} from './sdk-activity.js';
// Listener attribution: the owner records pyric stamps onto its own listener
// events. Every mirrored surface with listeners reaches these, so they live in
// the cross-surface runtime rather than in one surface's backend.
export {
  configureListenerAttribution,
  listenerAttributionEnabled,
  listenerAttributionMode,
  type ListenerAttributionMode,
} from '../attribution/attribution-mode.js';
export {
  callerFrameFromStack,
  captureCreationFrame,
  listenerAttachOwners,
  tagOwnerFor,
  type ComponentOwnerInput,
  type ListenerAttribution,
  type ListenerOwnerHint,
  type RecordedListenerOwners,
} from '../attribution/listener-owners.js';
export {
  captureAttachStack,
  configureListenerOwnerFrames,
  DEFAULT_OWNER_FRAMES,
  type ListenerOwnerFramesPolicy,
} from '../attribution/owner-frames.js';
export { recordEffectRegions } from '../attribution/effect-regions.js';
export {
  isSelectableElement,
  ownerSelectorFor,
  tagNameOf,
  type SelectableElement,
} from '../attribution/element-selector.js';
export { ClockReading, getClock } from '../clock.js';
export { stampProvenance } from './provenance.js';
export {
  CALLER_SOURCE_LABELS, callerSource, callerSourceLabelOutsidePage, eventScope,
  type CallerSource, type EventScope, type ScopeClient, type ScopedEventFields,
} from './caller-source.js';
export {
  AGENTS_SCOPE_LABEL, EVERY_CLIENT_SCOPE, LIVE_CLIENT_CALLER_KINDS, PAGE_SCOPE, clientScopeOptions, inClientScope, isAgentCall, keepChosenOption,
  liveClientEmails, scopeClients, scopeFromValue, scopeValue, withClientLabel,
  type ClientScope, type ScopeOption, type ScopeOptionNames, type ScopeOptions,
} from './client-scope.js';
export { storageGsPath } from './storage-gs-path.js';
export { messagingRequestsLine } from './messaging-requests-line.js';
export type {
  LocalRtdbEvaluation,
  LocalStorageEvaluation,
  ObservedDeliverySummary,
  ObservedWriteValue,
} from '../types/observed-call.js';
export {
  OBSERVED_DISPOSITION, ObservedCallError, UNREAD_BUCKET, isProductionServed, observedCallEvent,
  observedListenerEvent, productionVerdict, readObservedCall,
  type ObservedListenerEvent, type ProductionVerdict,
} from './observed-call.js';
export {
  MAX_OBSERVED_DELIVERY_PATHS,
  isFirestoreDocumentPath,
  isLiveListenerDeliveryEvent,
  liveListenerIdOf,
  observedDeliveryOf,
  observedDetailListenerId,
  observedListenerTarget,
  trimObservedPath,
} from './observed-delivery.js';
export { isObservedRtdbListener, observedMethod, rtdbRulesMethod, rulesOperation, type ObservedMethod } from './observed-method.js';
export {
  billedCallKind, createBilledCallCounter, liveLabel, liveMismatchLine, livePassThroughLine, liveProjectOf,
  readLiveHostStatus,
  type BilledCallCount, type BilledCallCounter, type BilledCallKind, type LiveHostStatus,
} from './live-status.js';
export {
  MAX_NODE_UNOBSERVED_ENTRIES, NODE_UNOBSERVED_LIST_NAMES, boundNodeUnobservedList, readNodeUnobservedLists,
  type NodeUnobservedListName, type NodeUnobservedLists,
} from './node-unobserved.js';
export {
  LIVE_REFRESH_MS, LIVE_RETRY_MS, LIVE_TRAFFIC_REFRESH_MS, createLiveStatusPoller,
  type LiveStatusPoller, type LiveStatusTimers, type ReadLiveStatus,
} from './live-status-poller.js';
export { bindOperationContext } from '../sandbox-context.js';
export {
  provenanceForOperationContext,
  resolveOperationContext,
} from '../operation-record.js';

// Pyric Studio event-unification seam: the provenance-stamping emit
// choke-point non-Firestore services (auth/storage/rtdb) call to land
// activity on the unified `onEvent`/`history()` stream. Firestore rides
// the env->sandbox fan-out and doesn't need this. `stampProvenance` is
// exported for callers that need to compute the stamped shape without
// dispatching (e.g. branch/replay tooling). See the design rationale.
// `makeServiceMutationEvent` builds the generic cross-service mutation
// envelope (id/at minted from the shared counter) auth/storage/rtdb emit.
export {
  emitSandboxEvent,
  primeEventHistory,
  makeSandboxCommitEvent,
  makeSandboxListenerEvent,
  makeSandboxOperationEvent,
  makeSandboxRuntimeErrorEvent,
  makeServiceMutationEvent,
} from './sandbox-impl.js';

// LocalEnvironment + its closest siblings moved here in Slice 7.
// Surfacing them through the /internal sub-path keeps the public
// surface narrow (consumers compose via `getFirestore(ctx)`, not by
// constructing LocalEnvironment directly) while letting adapter
// packages reach the runtime.
//
// Star re-exports because admin-compat (in sdk) reaches in for a
// long tail of helper symbols (DELETE_MARKER, KEEP,
// FIRESTORE_ERROR_CODES, etc.). Anyone changing the moved files'
// public exports automatically gets them propagated here.
// local-environment exports BatchResult as its own outer shape;
// local-state has a different (internal) BatchResult - alias the
// local-state one to disambiguate. Same trick for DocumentData
// (one canonical export from local-state; local-environment
// re-exports it).
export * from '../../firestore/sandbox/local-environment.js';
export {
  LocalState,
  type BatchOperation,
  type BatchResult as LocalStateBatchResult,
  type CreateResult,
  type UpdateResult,
  type SetResult,
  type DeleteResult,
} from '../../firestore/sandbox/local-state.js';
export * from '../../firestore/sandbox/event-log.js';
export { captureRulesEvidence } from '../../firestore/sandbox/rules-evidence.js';
export * from '../../firestore/sandbox/auto-id.js';
export * from '../../firestore/sandbox/transaction.js';
export * from '../../firestore/sandbox/transaction-merge.js';
export * from '../../firestore/sandbox/transaction-types.js';
export * from '../../firestore/sandbox/errors.js';
export * from '../../firestore/sandbox/value-resolver.js';
export * from '../../firestore/sandbox/converters/timestamp.js';
export * from '../../firestore/sandbox/converters/user-timestamp.js';
export * from '../../firestore/sandbox/converters/reference.js';
export * from '../../firestore/sandbox/converters/vector.js';
export * from '../../firestore/sandbox/converters/fieldvalue.js';
export * from '../../firestore/sandbox/converters/bytes-geopoint.js';
export * from '../../firestore/sandbox/snapshot-listeners.js';
// `DocumentSnapshot.get(fieldPath)` for every plane that rebuilds snapshots
// (the served worker client, the remote Admin arm), so each reads a field as
// the in-page snapshot does.
export { getSnapshotField, type SnapshotFieldPath } from '../../firestore/sandbox/admin-compat/field-path.js';
export { forEachDocument } from '../../firestore/sandbox/for-each-document.js';
// Wire-encoder: produces Firestore JSON wire-format from sandbox
// values. Used by the discover crawler's sandbox adapter (in
// pyric/firestore/discover) to bridge LocalEnvironment <-> the wire
// decoder.
export * from '../../firestore/sandbox/wire-encoder.js';

// Pre-mortem H3 - the star re-exports above are NOT auditable by
// reading this file. If two of the re-exported modules introduce a
// same-named symbol, `tsc --noEmit` fails loudly at build time (this
// has happened: BatchResult / DocumentData collisions, both
// disambiguated above). When adding a new symbol to any of the
// listed modules, check for collisions against the other modules in
// this list first. Future-us should consider replacing the stars
// with explicit named re-exports once the admin-compat layer's
// surface stops drifting.
export { createSandboxRoot } from './root.js';

export { assertCompleteHistory } from './history-integrity.js';
export { EventHistory } from './event-history.js';
export { firestoreReadUsage } from './usage-evidence.js';
export type { UsageEvidence } from './usage-evidence.js';
export { measureObservedUsage } from './observed-usage.js';
export { coverageMethodOf } from './admin-methods.js';
export type { ObservedUsage } from '../types/observed-call.js';

export { OBSERVATION_HISTORY_LIMITS } from './observation-history.js';
export { observationPayload } from './observation-payload.js';

export { aiCompletionUsage } from './usage-evidence.js';
export { requestStatusLabel } from '../types/request-observation.js';

export { createActiveListenerState } from '../active-listeners.js';
export { asSentence } from './sentence.js';
export { randomUuid } from './random-uuid.js';
export { assertNoReservedCustomClaims, RESERVED_CUSTOM_CLAIMS } from './auth-token-claims.js';
export {
  accountTokenClaims, idTokenAudience, parseClaimJson, SANDBOX_PROJECT_ID, stringifyClaimJson, tokenClaimAccount, rulesTokenFromIdToken, withIdTokenClaims,
  type TokenClaimAccount, type TokenClaimRecord,
} from '@pyric/rules/internal';
export { providerVerifiesEmail } from './provider-email-verification.js';
// Realtime Database replay: re-applies recorded sandbox events to a fresh
// instance and reports where the replayed tree drifts from the recorded one.
export { replay, rewoundRtdbTree, rtdbReplaySteps, rtdbStateDrift } from '../../database/replay.js';
export type {
  RtdbReplayDivergence,
  RtdbReplayOptions,
  RtdbReplayResult,
  RtdbReplayStep,
} from '../../database/replay.js';
export { absolutePhotoUrl, realmOrigin } from './photo-url.js';
// Realtime Database instance identity: the instance name production and
// firebase.json use, and the per-instance registry sandbox and served hosts share.
export {
  UNNAMED_DEFAULT_DATABASE_INSTANCE,
  createDatabaseInstanceRegistry,
  databaseInstanceKey,
  databaseInstanceNamed,
  defaultDatabaseInstance,
  defaultDatabaseInstanceName,
  LOCKED_DATABASE_RULES,
  isCustomDatabaseHost,
  isDefaultDatabaseInstance,
  undeployedInstanceNotice,
  parseDatabaseLocationUrl,
  parseDatabaseUrl,
  resolveDatabaseInstance,
  type DatabaseInstance,
  type DatabaseInstanceRegistry,
  type DatabaseLocationUrl,
} from './instances.js';
// The Realtime Database rules a firebase.json deploys to each instance, shared
// by the dev server and `rtdbRules.fromFirebaseJson`.
export {
  DEFAULT_DATABASE_RULES_FILE,
  databaseRulesConfig,
  type DatabaseRulesConfig,
  type DatabaseRulesConfigOptions,
  type DatabaseRulesFileTarget,
  type UnresolvedDatabaseRulesTarget,
} from './database-rules-config.js';
export {
  DEFAULT_FIRESTORE_DATABASE,
  DEFAULT_FIRESTORE_RULES_FILE,
  FIRESTORE_NAMED_DATABASES_ISSUE,
  FIRESTORE_RULES_OVERRIDE_KEY,
  MAX_CONFIGURED_FIRESTORE_DATABASES,
  defaultFirestoreDatabase,
  firestoreRulesConfig,
  invalidFirestoreDatabaseWarnings,
  isValidFirestoreDatabaseConfigId,
  unservedFirestoreDatabaseWarnings,
  type FirestoreDatabaseConfig,
  type FirestoreRulesConfig,
  type FirestoreRulesConfigOptions,
  type UnresolvedFirestoreTarget,
} from './firestore-rules-config.js';
// The Storage rules a firebase.json deploys to each bucket, shared by every
// plane that loads them.
export {
  DEFAULT_STORAGE_RULES_FILE,
  storageRulesConfig,
  type StorageRulesBucketTarget,
  type StorageRulesConfig,
  type StorageRulesConfigOptions,
  type StorageRulesFile,
  type UnresolvedStorageRulesTarget,
} from './storage-rules-config.js';
export {
  FIREBASE_PROJECT_FIXES,
  FIREBASE_PROJECT_ROOT_MARKERS,
  FIREBASE_PROJECT_SOURCES_TRIED,
  describeFirebaseProject,
  parseFirebaseToolsActiveProjects,
  parsePyricConfigProject,
  selectFirebaseProject,
  type FirebaseProjectRc,
  type FirebaseProjectResolution,
  type FirebaseProjectSource,
  type FirebaseToolsActiveLookup,
  type SelectFirebaseProjectInput,
} from './firebase-project.js';
export {
  LAZY_DEFAULT_AMBIENT_APP,
  parsePyricSandbox,
  isRemoteActivation,
  type PyricSandboxActivation,
} from './sandbox-activation.js';
export {
  clearProcessActivation,
  installProcessActivation,
  onProcessActivationEnd,
  processActivation,
  type HostTrust,
  type ProcessActivation,
} from './process-activation.js';
export {
  appCheckProjectNumber,
  checkAppCheckToken,
  clearConsumedAppCheckTokens,
  consumeAppCheckToken,
  isAppCheckSnapshot,
  isConsumedAppCheckSnapshot,
  listConsumedAppCheckTokens,
  MAX_CONSUMED_TOKEN_ID_LENGTH,
  mintAppCheckToken,
  resetAppCheckState,
  restoreAppCheckSnapshot,
  signAppCheckToken,
  type AppCheckIdentity,
  type AppCheckSnapshot,
  type AppCheckTokenCheck,
  type AppCheckTokenClaims,
  type AppCheckTokenParts,
  type ConsumedAppCheckSnapshot,
  type MintedAppCheckToken,
} from './app-check-token.js';
export {
  MAX_APP_CHECK_TOKEN_RECORDS,
  clearAppCheckTokenRecords,
  emitAppCheckEvent,
  extractAppCheckTokenClaimsMeta,
  isAppCheckTokenRecord,
  isRawJwtLike,
  listAppCheckTokenRecords,
  recordAppCheckTokenMint,
  restoreAppCheckTokenRecords,
  snapshotAppCheckTokenRecords,
  type AppCheckTokenIssuer,
  type AppCheckTokenRecord,
  type DecodedAppCheckTokenMeta,
  type ListAppCheckTokenOptions,
} from './app-check-observability.js';
export { consumedTokenDiffKey } from '../branches/state-diff-services.js';
export {
  normalizeAiSnapshot,
  normalizeAppCheckSnapshot,
  normalizeCrashlyticsSnapshot,
  normalizeFunctionsSnapshot,
  normalizeMessagingSnapshot,
} from './service-full-state.js';
// The JWT codec and sandbox signer every sandbox token kind shares.
export {
  base64url,
  checkSandboxJwt,
  encodeJson,
  JWS_SHAPE,
  latin1FromBase64url,
  SANDBOX_JWT_KID,
  sandboxSignature,
  sandboxSignatureSync,
  signSandboxJwt,
  signSandboxJwtSync,
  utf8FromBase64url,
  type SandboxJwtCheck,
  type SandboxJwtParts,
  type SandboxSigningKey,
} from './sandbox-jwt.js';
export {
  checkIdToken, ID_TOKEN_LIFETIME_MS, isPastIdTokenRefreshPoint, mintIdToken, signIdToken,
  TOKEN_REFRESH_BUFFER_MS, type IdTokenCheck,
} from './id-token.js';
export { idTokenIssuer, type IdTokenIssuer } from './id-token-issuer.js';
export {
  CUSTOM_TOKEN_AUDIENCE, CUSTOM_TOKEN_LIFETIME_SEC, customTokenIssuer, mintCustomToken, readCustomToken,
  type CustomTokenReading, type CustomTokenRequest, type SandboxCustomToken,
} from './custom-token.js';
export {
  appCheckActivationOf,
  appCheckTokenFor,
  recordAppCheckActivation,
  type AppCheckActivation,
  type AppCheckTokenOptions,
} from './app-check-activation.js';
export {
  coversPattern,
  matchesConcrete,
  overlapsPattern,
  parseResourcePattern,
  renderResourcePattern,
  resourceShapeKey,
  unifyPatterns,
  type AssuranceService,
  type CoversPatternOptions,
  type OverlapsPatternOptions,
  type PatternSegment,
  type ResourcePattern,
  type UnifyPatternsOptions,
} from './resource-pattern.js';
export {
  shouldFailOnDiagnostic,
  sortAssuranceDiagnostics,
  type AssuranceDiagnostic,
  type DiagnosticCertainty,
  type DiagnosticFailPolicy,
  type DiagnosticRuntimeSite,
  type DiagnosticSeverity,
} from './assurance-diagnostic.js';
export {
  decodeBase64ToBytes,
  decodeSnapshotMap,
  decodeSnapshotMapForEnv,
  encodeBytesToBase64,
  encodeSnapshotMap,
  encodeSnapshotValue,
  type EncodedMap,
  type ReferenceDecoder,
} from './snapshot-value-codec.js';
export {
  DEFAULT_SNAPSHOT_RESOURCE,
  captureSandboxSnapshot,
  forkSandbox,
  restoreSandboxSnapshot,
  summarizeSandboxSnapshot,
  type AuthInspectionSummary,
  type AuthUserSummaryEntry,
  type CaptureSnapshotOptions,
  type DatabaseInspectionSummary,
  type FirestoreInspectionSummary,
  type MultiServiceInspectionSummary,
  type RestoreSnapshotOptions,
  type SandboxSnapshot,
  type SnapshotStorageObject,
  type SnapshotUserRecord,
  type StorageInspectionSummary,
  type StorageObjectSummaryEntry,
  type SummarizeSnapshotOptions,
} from './snapshot-codec.js';
