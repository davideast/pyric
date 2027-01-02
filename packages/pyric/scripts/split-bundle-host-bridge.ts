/**
 * Named host-bridge symbol tables attached to `globalThis.__pyricCoreRuntime.__host`
 * and `globalThis.__pyricAuthRtdbRuntime` by `build-split-browser-bundles.ts`.
 *
 * Keeps the optional 4th classic-script bundle (`@pyric/cli`'s
 * `pyric-leader.iife.min.js`) sharing one singleton runtime with the 3-file
 * split `pyric` browser build without duplicating `pyric` or `@pyric/rules`
 * modules, and without pulling unused barrels (linter, stdlib, replay, zod).
 */
import { join } from 'node:path';

interface BridgeModuleSlice {
  readonly module: string;
  readonly symbols: readonly string[];
}

export interface BridgeSlotSpec {
  readonly slot: string;
  readonly slices: readonly BridgeModuleSlice[];
}

/** Core-only leaf imports exposed under `globalThis.__pyricCoreRuntime.__host`. */
export const CORE_HOST_BRIDGE_SLOTS: readonly BridgeSlotSpec[] = [
  {
    slot: 'sandbox',
    slices: [
      {
        module: 'sandbox/persistence/backends.js',
        symbols: ['createIndexedDBBackend', 'createMemoryBackend'],
      },
    ],
  },
  {
    slot: 'appInternal',
    slices: [
      {
        module: 'app/server-app-tokens.js',
        symbols: ['authStateFromServerIdToken'],
      },
    ],
  },
  {
    slot: 'aiInternal',
    slices: [
      {
        module: 'sandbox/internal/ai-evidence.js',
        symbols: ['getAiEvidence', 'setAiEvidence'],
      },
    ],
  },
  {
    slot: 'sandboxInternal',
    slices: [
      { module: 'sandbox/internal/root.js', symbols: ['createSandboxRoot'] },
      { module: 'sandbox/internal/observation-history.js', symbols: ['OBSERVATION_HISTORY_LIMITS'] },
      {
        module: 'firestore/sandbox/snapshot-listeners.js',
        symbols: ['computeDocumentChanges', 'createDocChanges'],
      },
      { module: 'firestore/sandbox/for-each-document.js', symbols: ['forEachDocument'] },
      { module: 'firestore/sandbox/auto-id.js', symbols: ['generateAutoId'] },
    ],
  },
  {
    slot: 'firestoreInternal',
    slices: [
      { module: 'firestore/types.js', symbols: ['CollectionReference', 'DocumentReference', 'Query'] },
      { module: 'firestore/sandbox/activity-query-value.js', symbols: ['activityValue'] },
      {
        module: 'firestore/sandbox/activity-structural-identity.js',
        symbols: ['activityStructuralIdentity'],
      },
      { module: 'firestore/snapshots.js', symbols: ['readWireSnapshotData'] },
      { module: 'firestore/internal/atomic-create.js', symbols: ['atomicWriterCreate'] },
      { module: 'firestore/cache-index-manager.js', symbols: ['markHandlePersistentCache'] },
      { module: 'firestore/init-settings.js', symbols: ['shouldIgnoreUndefinedForHandle'] },
      {
        module: 'firestore/sandbox/ssr-bundle-encoder.js',
        symbols: ['encodeDocumentSnapshotJson', 'encodeQuerySnapshotJson'],
      },
      { module: 'firestore/sandbox/query-execution.js', symbols: ['executeQuery'] },
      { module: 'firestore/sandbox/value-equality.js', symbols: ['firestoreValuesEqual'] },
      {
        module: 'firestore/sandbox/named-databases.js',
        symbols: [
          'DEFAULT_FIRESTORE_DATABASE',
          'assertValidFirestoreDatabaseDeclaration',
          'firestoreRecordSpaceKey',
          'firestoreRecordSpacePrefix',
          'getDatabaseAdmin',
          'getDatabaseEnv',
          'isFirestoreDatabaseDeclared',
          'listDeclaredFirestoreDatabases',
          'logMissingFirestoreDatabaseNoticeOnce',
          'missingFirestoreDatabaseNotFoundMessage',
          'normalizeFirestoreDatabaseId',
          'onNamedFirestorePersistenceChange',
          'parseFirestoreRecordSpaceKey',
        ],
      },
      {
        module: 'firestore/sandbox/named-databases-persistence.js',
        symbols: [
          'markAllNamedFirestoreDirty',
          'prepareNamedFirestorePersistence',
          'readFirestoreDeclaredFromMeta',
          'restoreNamedFirestorePersistence',
          'stampFirestoreDeclaredOnMeta',
        ],
      },
      {
        module: 'firestore/query-validation.js',
        symbols: [
          'assertOrderByAllowedAfterCursors',
          'findFieldValueSentinelError',
          'validateConflictingFilterOps',
          'validateExplicitCursorValues',
          'validateWebFieldPath',
          'validateWhereFilterOperand',
        ],
      },
    ],
  },
  {
    slot: 'firestoreImplicitOrder',
    slices: [
      { module: 'firestore/internal/implicit-order.js', symbols: ['normalizeQueryOrders'] },
    ],
  },
  {
    slot: 'firestoreUpdateFields',
    slices: [
      {
        module: 'firestore/internal/update-fields.js',
        symbols: [
          'fieldPathKey',
          'fieldPathKeySegments',
          'parseUpdateArguments',
          'parseWebMergeFields',
          'validateSetWriteData',
        ],
      },
    ],
  },
  {
    slot: 'firestoreValueCodec',
    slices: [
      {
        module: 'firestore/internal/value-codec.js',
        symbols: [
          'DOC_VALUE_ENCODING',
          'assertEncodedDocValueDepth',
          'copyUnescapedUserMapTag',
          'createArrayRemoveSentinel',
          'createArrayUnionSentinel',
          'createDeleteFieldSentinel',
          'createIncrementSentinel',
          'createMaximumSentinel',
          'createMinimumSentinel',
          'createServerTimestampSentinel',
          'decodeAggregateData',
          'decodeDocValue',
          'encodeAggregateData',
          'encodeDocValue',
          'hasCollidingFirestoreMarkerShape',
          'isUnescapedUserMap',
          'registerReferenceQueryValue',
          'rehydrateEncodedDocValue',
          'requireDocumentData',
        ],
      },
    ],
  },
];

/** Auth/RTDB-side imports exposed under `globalThis.__pyricAuthRtdbRuntime`. */
export const AUTH_RTDB_HOST_BRIDGE_SLOTS: readonly BridgeSlotSpec[] = [
  {
    slot: 'authInternal',
    slices: [
      {
        module: 'auth/internal.js',
        symbols: [
          'absoluteProviderPhotoUrls',
          'assertMatchingTenant',
          'createBlockedAnonymousUser',
          'createBlockedEmailPasswordUser',
          'extractBlockingCredentialContext',
          'hasBeforeCreateHook',
          'hasBeforeSignInHook',
          'isFederatedProviderId',
          'isTrustedGmailGoogleSignIn',
          'makeAuthBlockingRejectionError',
          'mfaInfoForUser',
          'noMockConfiguredError',
          'normalizeTenantScope',
          'recordAuthPhotoOrigin',
          'resolveBlockedCustomTokenIdentity',
          'resolveBlockedEmailLinkIdentity',
          'resolveBlockedFederatedIdentity',
          'resolveBlockedOidcJwtIdentity',
          'resolveCustomTokenIdentity',
          'resolveEmailLinkIdentity',
          'resolveOidcJwtIdentity',
          'sessionKeyOf',
          'setAuthBlockingHooks',
          'signInBlockedEmailPasswordUser',
          'verifyPhoneCodeAndResolveUser',
        ],
      },
    ],
  },
  {
    slot: 'databaseInternal',
    slices: [
      {
        module: 'database/internal.js',
        symbols: [
          'DELETED_DATABASE_USE_EMULATOR_ERROR',
          'DisconnectOperationQueue',
          'assertGettablePath',
          'coerceArrays',
          'emitClientDatabaseLog',
          'enableLogging',
          'evaluateEmulatorConnect',
          'evaluateQueryRead',
          'executeDisconnectOperation',
          'executeQuery',
          'indexedOrderValueChanged',
          'isCustomDatabaseHost',
          'isDefaultQuerySpec',
          'isInfoPath',
          'jsonEqual',
          'listenIndexWarning',
          'loadsAllData',
          'logDatabaseWarning',
          'normalizeNode',
          'parseDatabaseLocationUrl',
          'queryIdentifier',
          'renderSnapshotVal',
          'resolveSentinels',
          'scheduleCallbackErrorRethrow',
          'setOwnProperty',
          'validateUpdatePaths',
          'validateWritablePath',
          'valueChildren',
          'writePriority',
        ],
      },
    ],
  },
  {
    slot: 'sandboxInternal',
    slices: [
      { module: 'sandbox/internal/random-uuid.js', symbols: ['randomUuid'] },
      { module: 'sandbox/internal/photo-url.js', symbols: ['absolutePhotoUrl', 'realmOrigin'] },
      { module: 'sandbox/internal/id-token.js', symbols: ['isPastIdTokenRefreshPoint'] },
      { module: 'indexes/service-query.js', symbols: ['captureDatabaseIndexQuery'] },
      {
        module: 'sandbox/internal/instances.js',
        symbols: [
          'LOCKED_DATABASE_RULES',
          'UNNAMED_DEFAULT_DATABASE_INSTANCE',
          'createDatabaseInstanceRegistry',
          'databaseInstanceNamed',
          'defaultDatabaseInstanceName',
          'isDefaultDatabaseInstance',
          'undeployedInstanceNotice',
        ],
      },
    ],
  },
];

/** Render aliased named-import lines and a frozen object expression for a bridge. */
export function renderHostBridge(
  distDir: string,
  prefix: string,
  slots: readonly BridgeSlotSpec[],
): { imports: string[]; expression: string } {
  const imports: string[] = [];
  const slotEntries: string[] = [];
  let counter = 0;

  for (const { slot, slices } of slots) {
    const props: string[] = [];
    for (const slice of slices) {
      const specifiers: string[] = [];
      for (const symbol of slice.symbols) {
        const alias = `${prefix}${counter}`;
        counter += 1;
        specifiers.push(`${symbol} as ${alias}`);
        props.push(`${symbol}: ${alias}`);
      }
      imports.push(
        `import { ${specifiers.join(', ')} } from ${JSON.stringify(join(distDir, slice.module))};`,
      );
    }
    slotEntries.push(`  ${slot}: Object.freeze({ ${props.join(', ')} }),`);
  }

  return {
    imports,
    expression: `Object.freeze({\n${slotEntries.join('\n')}\n})`,
  };
}
