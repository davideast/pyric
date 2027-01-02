/**
 * Builds the optional 4th classic-script (`IIFE`) browser bundle
 * `dist/browser/pyric-leader.iife.min.js` (plus `pyric-leader-iife.d.ts`).
 *
 * Bridges every `pyric/*` import onto the globals exposed by `pyric`'s 3-file
 * split classic-script build (`pyric-rules`, `pyric-core`, `pyric-auth-rtdb`)
 * so zero `pyric` or `@pyric/rules` runtime code is duplicated and the output
 * stays deterministic from `packages/cli` inputs alone.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { gzipSync } from 'node:zlib';
import { DELIVERY_STAGES } from 'pyric/messaging/internal';
import { MAX_CONSUMED_TOKEN_ID_LENGTH } from 'pyric/sandbox/internal';

const LEADER_FILE_NAME = 'pyric-leader.iife.min.js';
const LEADER_MAX_FILE_BYTES = 512 * 1024;
const COMBINED_MAX_TOTAL_BYTES = Math.floor(1.5 * 1024 * 1024);

const PREREQ_FILES = [
  'pyric-rules.iife.min.js',
  'pyric-core.iife.min.js',
  'pyric-auth-rtdb.iife.min.js',
] as const;

const STATIC_NODE_IMPORT_RE = /\b(?:from|import|require)\s*\(?\s*["']node:/;
const IMPORT_META_RE = /\bimport\.meta\b/;
const CLOSING_SCRIPT_RE = /<\/script/i;
const PYRIC_SPECIFIER_RE = /^(?:pyric|@pyric\/rules)(?:\/.*)?$/;

/**
 * Tiny constant shims for two validation-only literals from omitted services
 * (Messaging and App Check), avoiding pulling their modules into the browser
 * bundles. Verified for exact equality against `pyric` at build time below.
 */
export const SHIMMED_DELIVERY_STAGES = [
  'received',
  'handler-completed',
  'handler-rejected',
  'display-requested',
  'display-accepted',
  'display-rejected',
] as const;
export const SHIMMED_MAX_CONSUMED_TOKEN_ID_LENGTH = 16_384;

interface BridgeSource {
  readonly expr: string;
  readonly symbols: readonly string[];
}

const BRIDGE_MAP: Readonly<Record<string, readonly BridgeSource[]>> = {
  'pyric/app': [{ expr: 'globalThis.Pyric.app', symbols: ['FirebaseError'] }],
  'pyric/app/internal': [
    { expr: 'globalThis.__pyricCoreRuntime.__host.appInternal', symbols: ['authStateFromServerIdToken'] },
  ],
  'pyric/ai/internal': [
    { expr: 'globalThis.__pyricCoreRuntime.__host.aiInternal', symbols: ['getAiEvidence', 'setAiEvidence'] },
  ],
  'pyric/auth': [
    {
      expr: 'globalThis.Pyric.auth',
      symbols: [
        'AuthCredential', 'EmailAuthCredential', 'OAuthProvider', 'PhoneAuthCredential',
        'deleteUser', 'getAdditionalUserInfo', 'getAuth', 'linkWithCredential',
        'reauthenticateWithCredential', 'reauthenticateWithPopup', 'reload', 'sandbox',
        'unlink', 'updateEmail', 'updatePassword',
      ],
    },
  ],
  'pyric/auth/internal': [
    {
      expr: 'globalThis.__pyricAuthRtdbRuntime.authInternal',
      symbols: [
        'absoluteProviderPhotoUrls', 'assertMatchingTenant', 'createBlockedAnonymousUser',
        'createBlockedEmailPasswordUser', 'extractBlockingCredentialContext',
        'hasBeforeCreateHook', 'hasBeforeSignInHook', 'isFederatedProviderId',
        'isTrustedGmailGoogleSignIn', 'makeAuthBlockingRejectionError', 'mfaInfoForUser',
        'noMockConfiguredError', 'normalizeTenantScope', 'recordAuthPhotoOrigin',
        'resolveBlockedCustomTokenIdentity', 'resolveBlockedEmailLinkIdentity',
        'resolveBlockedFederatedIdentity', 'resolveBlockedOidcJwtIdentity',
        'resolveCustomTokenIdentity', 'resolveEmailLinkIdentity', 'resolveOidcJwtIdentity',
        'sessionKeyOf', 'setAuthBlockingHooks', 'signInBlockedEmailPasswordUser',
        'verifyPhoneCodeAndResolveUser',
      ],
    },
  ],
  'pyric/database': [
    {
      expr: 'globalThis.Pyric.database',
      symbols: [
        'QUERY_SYMBOL', 'get', 'getAdminDatabase', 'getDatabase', 'onDisconnect',
        'onValue', 'push', 'ref', 'remove', 'runTransaction', 'sandbox',
        'serverTimestamp', 'set', 'setPriority', 'setWithPriority', 'update',
      ],
    },
  ],
  'pyric/database/internal': [
    {
      expr: 'globalThis.__pyricAuthRtdbRuntime.databaseInternal',
      symbols: [
        'DELETED_DATABASE_USE_EMULATOR_ERROR', 'DisconnectOperationQueue', 'assertGettablePath',
        'coerceArrays', 'emitClientDatabaseLog', 'enableLogging', 'evaluateEmulatorConnect',
        'evaluateQueryRead', 'executeDisconnectOperation', 'executeQuery',
        'indexedOrderValueChanged', 'isCustomDatabaseHost', 'isDefaultQuerySpec', 'isInfoPath',
        'jsonEqual', 'listenIndexWarning', 'loadsAllData', 'logDatabaseWarning',
        'normalizeNode', 'parseDatabaseLocationUrl', 'queryIdentifier', 'renderSnapshotVal',
        'resolveSentinels', 'scheduleCallbackErrorRethrow', 'setOwnProperty',
        'validateUpdatePaths', 'validateWritablePath', 'valueChildren', 'writePriority',
      ],
    },
  ],
  'pyric/firestore': [
    {
      expr: 'globalThis.Pyric.firestore',
      symbols: [
        'FieldPath', 'addDoc', 'and', 'arrayRemove', 'arrayUnion', 'collection',
        'collectionGroup', 'deleteDoc', 'deleteField', 'doc', 'endAt', 'endBefore',
        'getAdminFirestore', 'getAggregateFromServer', 'getCountFromServer', 'getDoc',
        'getDocs', 'getFirestore', 'increment', 'limit', 'limitToLast', 'maximum',
        'minimum', 'onSnapshot', 'or', 'orderBy', 'query', 'runTransaction',
        'serverTimestamp', 'setDoc', 'startAfter', 'startAt', 'updateDoc', 'vector',
        'where', 'writeBatch',
      ],
    },
  ],
  'pyric/firestore/internal': [
    {
      expr: 'globalThis.__pyricCoreRuntime.__host.firestoreInternal',
      symbols: [
        'CollectionReference', 'DEFAULT_FIRESTORE_DATABASE', 'DocumentReference', 'Query',
        'activityStructuralIdentity', 'activityValue', 'assertOrderByAllowedAfterCursors',
        'assertValidFirestoreDatabaseDeclaration', 'atomicWriterCreate',
        'encodeDocumentSnapshotJson', 'encodeQuerySnapshotJson', 'executeQuery',
        'findFieldValueSentinelError', 'firestoreRecordSpaceKey', 'firestoreRecordSpacePrefix',
        'firestoreValuesEqual', 'getDatabaseAdmin', 'getDatabaseEnv',
        'isFirestoreDatabaseDeclared', 'listDeclaredFirestoreDatabases',
        'logMissingFirestoreDatabaseNoticeOnce', 'markAllNamedFirestoreDirty',
        'markHandlePersistentCache', 'missingFirestoreDatabaseNotFoundMessage',
        'normalizeFirestoreDatabaseId', 'onNamedFirestorePersistenceChange',
        'parseFirestoreRecordSpaceKey', 'prepareNamedFirestorePersistence',
        'readFirestoreDeclaredFromMeta', 'readWireSnapshotData',
        'restoreNamedFirestorePersistence', 'shouldIgnoreUndefinedForHandle',
        'stampFirestoreDeclaredOnMeta', 'validateConflictingFilterOps',
        'validateExplicitCursorValues', 'validateWebFieldPath', 'validateWhereFilterOperand',
      ],
    },
  ],
  'pyric/firestore/internal/implicit-order': [
    { expr: 'globalThis.__pyricCoreRuntime.__host.firestoreImplicitOrder', symbols: ['normalizeQueryOrders'] },
  ],
  'pyric/firestore/internal/update-fields': [
    {
      expr: 'globalThis.__pyricCoreRuntime.__host.firestoreUpdateFields',
      symbols: [
        'fieldPathKey', 'fieldPathKeySegments', 'parseUpdateArguments',
        'parseWebMergeFields', 'validateSetWriteData',
      ],
    },
  ],
  'pyric/firestore/internal/value-codec': [
    {
      expr: 'globalThis.__pyricCoreRuntime.__host.firestoreValueCodec',
      symbols: [
        'DOC_VALUE_ENCODING', 'assertEncodedDocValueDepth', 'copyUnescapedUserMapTag',
        'createArrayRemoveSentinel', 'createArrayUnionSentinel', 'createDeleteFieldSentinel',
        'createIncrementSentinel', 'createMaximumSentinel', 'createMinimumSentinel',
        'createServerTimestampSentinel', 'decodeAggregateData', 'decodeDocValue',
        'encodeAggregateData', 'encodeDocValue', 'hasCollidingFirestoreMarkerShape',
        'isUnescapedUserMap', 'registerReferenceQueryValue', 'rehydrateEncodedDocValue',
        'requireDocumentData',
      ],
    },
  ],
  'pyric/rules/internal': [
    {
      expr: 'globalThis.__pyricRulesRuntime["@pyric/rules/internal/wrappers"]',
      symbols: ['Bytes', 'Duration', 'LatLng', 'Path', 'Reference', 'Timestamp', 'Vector'],
    },
    {
      expr: 'globalThis.__pyricRulesRuntime["@pyric/rules/internal/firestore-runtime"]',
      symbols: ['rulesSourceRejection'],
    },
  ],
  'pyric/rules/internal/rtdb': [
    {
      expr: 'globalThis.__pyricRulesRuntime["@pyric/rules/internal/rtdb-runtime"]',
      symbols: ['rtdbRulesSourceRejection'],
    },
  ],
  'pyric/sandbox': [
    { expr: 'globalThis.Pyric', symbols: ['SandboxError', 'getClock'] },
    { expr: 'globalThis.__pyricCoreRuntime["sandbox/sandbox-context.js"]', symbols: ['validateAuthState'] },
    {
      expr: 'globalThis.__pyricCoreRuntime.__host.sandbox',
      symbols: ['createIndexedDBBackend', 'createMemoryBackend'],
    },
  ],
  'pyric/sandbox/database': [
    { expr: 'globalThis.Pyric.databaseSandbox', symbols: ['getActiveRules', 'toStrictRulesJson'] },
  ],
  'pyric/sandbox/firestore': [
    { expr: 'globalThis.Pyric.firestoreSandbox', symbols: ['setRules'] },
  ],
  'pyric/sandbox/internal': [
    { expr: 'globalThis.__pyricCoreRuntime["sandbox/persistence/chunk-format.js"]', symbols: ['CHUNK_FORMAT_VERSION'] },
    { expr: 'globalThis.__pyricCoreRuntime["sandbox/clock.js"]', symbols: ['ClockReading', 'getClock'] },
    { expr: 'globalThis.__pyricCoreRuntime["sandbox/internal/auth-accounts.js"]', symbols: ['authAccountsFor'] },
    {
      expr: 'globalThis.__pyricCoreRuntime["sandbox/attribution/listener-owners.js"]',
      symbols: ['callerFrameFromStack', 'tagOwnerFor'],
    },
    { expr: 'globalThis.__pyricCoreRuntime["sandbox/attribution/owner-frames.js"]', symbols: ['captureAttachStack'] },
    { expr: 'globalThis.__pyricCoreRuntime["indexes/query-analysis.js"]', symbols: ['captureIndexQuery'] },
    { expr: 'globalThis.__pyricCoreRuntime["sandbox/internal/sdk-activity.js"]', symbols: ['finishSdkRead', 'sdkActivity'] },
    { expr: 'globalThis.__pyricCoreRuntime["sandbox/internal/usage-evidence.js"]', symbols: ['firestoreReadUsage'] },
    {
      expr: 'globalThis.__pyricCoreRuntime["sandbox/attribution/attribution-mode.js"]',
      symbols: ['listenerAttributionEnabled'],
    },
    { expr: 'globalThis.__pyricCoreRuntime["sandbox/attribution/effect-regions.js"]', symbols: ['recordEffectRegions'] },
    { expr: 'globalThis.__pyricCoreRuntime["sandbox/internal/sdk-write-activity.js"]', symbols: ['runSdkWrite'] },
    {
      expr: 'globalThis.__pyricRulesRuntime["@pyric/rules/internal/auth"]',
      symbols: ['SANDBOX_PROJECT_ID', 'rulesTokenFromIdToken', 'stringifyClaimJson'],
    },
    {
      expr: 'globalThis.__pyricCoreRuntime.__host.sandboxInternal',
      symbols: [
        'OBSERVATION_HISTORY_LIMITS', 'computeDocumentChanges', 'createDocChanges',
        'createSandboxRoot', 'forEachDocument', 'generateAutoId',
      ],
    },
    {
      expr: 'globalThis.__pyricAuthRtdbRuntime.sandboxInternal',
      symbols: [
        'LOCKED_DATABASE_RULES', 'UNNAMED_DEFAULT_DATABASE_INSTANCE', 'absolutePhotoUrl',
        'captureDatabaseIndexQuery', 'createDatabaseInstanceRegistry', 'databaseInstanceNamed',
        'defaultDatabaseInstanceName', 'isDefaultDatabaseInstance', 'isPastIdTokenRefreshPoint',
        'randomUuid', 'realmOrigin', 'undeployedInstanceNotice',
      ],
    },
  ],
};

const CONSTANT_EXPORTS: Readonly<Record<string, readonly string[]>> = {
  'pyric/messaging/internal': [
    `export const DELIVERY_STAGES = Object.freeze(${JSON.stringify(SHIMMED_DELIVERY_STAGES)});`,
  ],
  'pyric/sandbox/internal': [
    `export const MAX_CONSUMED_TOKEN_ID_LENGTH = ${SHIMMED_MAX_CONSUMED_TOKEN_ID_LENGTH};`,
  ],
};

const LOAD_ORDER_GUARD = [
  '(()=>{',
  `var g=globalThis,r=f=>{throw new Error("${LEADER_FILE_NAME} requires "+f+" to be loaded first.")};`,
  'if(!g.__pyricRulesRuntime)r("pyric-rules.iife.min.js");',
  'if(!g.__pyricCoreRuntime||!g.__pyricCoreRuntime.__host||!g.Pyric)r("pyric-core.iife.min.js");',
  'if(!g.__pyricAuthRtdbRuntime||!g.Pyric.auth||!g.Pyric.database)r("pyric-auth-rtdb.iife.min.js");',
  '})();',
].join('');

interface BuildMetafile {
  inputs?: Record<string, unknown>;
  outputs?: Record<string, { imports?: Array<{ path: string }> }>;
}

const jsScanner = new Bun.Transpiler({ loader: 'js' });

function assertConstantShimsMatch(): void {
  if (JSON.stringify(SHIMMED_DELIVERY_STAGES) !== JSON.stringify(DELIVERY_STAGES)) {
    throw new Error(`${LEADER_FILE_NAME}: SHIMMED_DELIVERY_STAGES drifted from pyric/messaging/internal`);
  }
  if (SHIMMED_MAX_CONSUMED_TOKEN_ID_LENGTH !== MAX_CONSUMED_TOKEN_ID_LENGTH) {
    throw new Error(
      `${LEADER_FILE_NAME}: SHIMMED_MAX_CONSUMED_TOKEN_ID_LENGTH drifted from pyric/sandbox/internal`,
    );
  }
}

function renderBridgeModule(specifier: string): string {
  const sources = BRIDGE_MAP[specifier];
  const constants = CONSTANT_EXPORTS[specifier];
  if (sources === undefined && constants === undefined) {
    throw new Error(`${LEADER_FILE_NAME}: unbridged external import '${specifier}'`);
  }
  const lines: string[] = [];
  if (sources !== undefined) {
    const coreCount = sources.filter((s) => s.expr.startsWith('globalThis.__pyricCoreRuntime')).length;
    if (coreCount > 1) {
      lines.push('const _c = globalThis.__pyricCoreRuntime;');
    }
    for (const source of sources) {
      let expr = source.expr;
      if (coreCount > 1) {
        expr = expr.replace('globalThis.__pyricCoreRuntime', '_c');
      }
      lines.push(`export const { ${source.symbols.join(', ')} } = ${expr};`);
    }
  }
  if (constants !== undefined) {
    lines.push(...constants);
  }
  return `${lines.join('\n')}\n`;
}

function makeLeaderBridgePlugin(): Bun.BunPlugin {
  return {
    name: 'pyric-leader-split-bridge',
    setup(build) {
      build.onResolve({ filter: PYRIC_SPECIFIER_RE }, (args) => {
        if (BRIDGE_MAP[args.path] === undefined && CONSTANT_EXPORTS[args.path] === undefined) {
          // Leave unbridged specifiers external so dead barrel re-exports (such
          // as `protocol/storage.js`) can tree-shake away; any surviving import
          // is rejected by `assertLeaderInvariants` below.
          return { path: args.path, external: true };
        }
        return {
          path: args.path,
          namespace: 'pyric-leader-bridge',
        };
      });
      build.onLoad({ filter: /.*/, namespace: 'pyric-leader-bridge' }, (args) => ({
        contents: renderBridgeModule(args.path),
        loader: 'js',
      }));
    },
  };
}

function assertLeaderInvariants(code: string, metafile: BuildMetafile | undefined): number {
  if (IMPORT_META_RE.test(code)) {
    throw new Error(`${LEADER_FILE_NAME} contains an import.meta token`);
  }
  if (STATIC_NODE_IMPORT_RE.test(code)) {
    throw new Error(`${LEADER_FILE_NAME} contains a static node: import`);
  }
  if (CLOSING_SCRIPT_RE.test(code)) {
    throw new Error(`${LEADER_FILE_NAME} contains a literal </script sequence unsafe for inline <script>`);
  }
  const metaImports = Object.values(metafile?.outputs ?? {}).flatMap((o) => o.imports ?? []);
  if (metaImports.length > 0) {
    throw new Error(`${LEADER_FILE_NAME} has external metafile imports: ${metaImports.map((i) => i.path).join(', ')}`);
  }
  const scanned = jsScanner.scanImports(code);
  if (scanned.length > 0) {
    throw new Error(`${LEADER_FILE_NAME} has external imports: ${scanned.map((i) => i.path).join(', ')}`);
  }
  const strayRequire = code.match(/\brequire\s*\(\s*["']((?:pyric|@pyric\/)[^"']*)["']\s*\)/);
  if (strayRequire !== null) {
    throw new Error(`${LEADER_FILE_NAME}: unbridged external import '${strayRequire[1]}'`);
  }
  new vm.Script(code, { filename: LEADER_FILE_NAME });

  for (const input of Object.keys(metafile?.inputs ?? {})) {
    const normalized = input.replaceAll('\\', '/');
    if (normalized.includes('/zod/')) {
      throw new Error(`${LEADER_FILE_NAME}: unexpected zod dependency (${input})`);
    }
    if (normalized.includes('stdlib-modules') || normalized.includes('stdlib-content')) {
      throw new Error(`${LEADER_FILE_NAME}: unexpected rules stdlib (${input})`);
    }
    if (normalized.includes('/rules/dist/linter/')) {
      throw new Error(`${LEADER_FILE_NAME}: unexpected rules linter (${input})`);
    }
    if (normalized.includes('/pyric/dist/') || normalized.includes('/rules/dist/')) {
      throw new Error(`${LEADER_FILE_NAME}: duplicated upstream runtime module (${input})`);
    }
  }

  const bytes = Buffer.byteLength(code, 'utf8');
  if (bytes > LEADER_MAX_FILE_BYTES) {
    throw new Error(
      `${LEADER_FILE_NAME} exceeded per-file size ceiling: ${bytes} bytes > ${LEADER_MAX_FILE_BYTES} bytes`,
    );
  }
  return bytes;
}

function makeVmContext(): vm.Context {
  const ctx: Record<string, unknown> = {
    console,
    crypto: globalThis.crypto,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    URL: globalThis.URL,
    URLSearchParams: globalThis.URLSearchParams,
    Uint8Array: globalThis.Uint8Array,
    ArrayBuffer: globalThis.ArrayBuffer,
    DataView: globalThis.DataView,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    structuredClone: globalThis.structuredClone,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    queueMicrotask: globalThis.queueMicrotask,
    DOMException: globalThis.DOMException,
    EventTarget: globalThis.EventTarget,
    Event: globalThis.Event,
    AbortController: globalThis.AbortController,
    AbortSignal: globalThis.AbortSignal,
    performance: globalThis.performance,
  };
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;
  return vm.createContext(ctx);
}

function expectLoadError(
  scripts: readonly { fileName: string; code: string }[],
  expectedSubstring: string,
): void {
  const ctx = makeVmContext();
  let caught: unknown;
  try {
    for (const script of scripts) {
      new vm.Script(script.code, { filename: script.fileName }).runInContext(ctx);
    }
  } catch (error) {
    caught = error;
  }
  let message = '';
  if (caught !== null && typeof caught === 'object' && 'message' in caught) {
    message = String((caught as { message: unknown }).message);
  }
  if (!message.includes(expectedSubstring)) {
    throw new Error(
      `Expected load error mentioning '${expectedSubstring}', got: ${String(caught)}`,
    );
  }
}

function verifyComposition(
  pkgRoot: string,
  leaderCode: string,
  leaderBytes: number,
): number {
  const prereqs = PREREQ_FILES.map((fileName) => {
    const resolved = Bun.resolveSync(`pyric/dist/browser/${fileName}`, pkgRoot);
    const code = readFileSync(resolved, 'utf8');
    return { fileName, code, bytes: Buffer.byteLength(code, 'utf8') };
  });
  const totalBytes = prereqs.reduce((sum, item) => sum + item.bytes, leaderBytes);
  if (totalBytes > COMBINED_MAX_TOTAL_BYTES) {
    throw new Error(
      `Combined 4-file leader bundle exceeded ceiling: ${totalBytes} bytes > ${COMBINED_MAX_TOTAL_BYTES} bytes`,
    );
  }

  const leaderScript = { fileName: LEADER_FILE_NAME, code: leaderCode };
  expectLoadError([leaderScript], 'pyric-rules.iife.min.js');
  expectLoadError([prereqs[0]!, leaderScript], 'pyric-core.iife.min.js');
  expectLoadError([prereqs[0]!, prereqs[1]!, leaderScript], 'pyric-auth-rtdb.iife.min.js');

  const ctx = makeVmContext();
  for (const script of [...prereqs, leaderScript]) {
    new vm.Script(script.code, { filename: script.fileName }).runInContext(ctx);
  }

  const checks: string[] = [];
  for (const [specifier, sources] of Object.entries(BRIDGE_MAP)) {
    for (const source of sources) {
      for (const symbol of source.symbols) {
        checks.push(
          `if ((${source.expr})[${JSON.stringify(symbol)}] === undefined) throw new Error(${JSON.stringify(`Missing bridged symbol ${specifier}#${symbol}`)});`,
        );
      }
    }
  }
  checks.push(
    'const L = globalThis.Pyric && globalThis.Pyric.leader;',
    "if (!L || typeof L.connect !== 'function' || typeof L.detectCapabilities !== 'function') throw new Error('window.Pyric.leader missing');",
    "if (!L.firestore || !L.auth || !L.database) throw new Error('window.Pyric.leader service namespaces missing');",
  );
  new vm.Script(`(() => {\n${checks.join('\n')}\n})()`, {
    filename: 'leader-bundle-smoke.js',
  }).runInContext(ctx);

  return totalBytes;
}

/** Build and verify `packages/cli/dist/browser/pyric-leader.iife.min.js`. */
export async function buildLeaderBrowserBundle(pkgRoot: string): Promise<void> {
  assertConstantShimsMatch();
  const entry = join(pkgRoot, 'dist', 'serve', 'worker', 'leader', 'browser-entry.js');
  if (!existsSync(entry)) {
    throw new Error(`Expected ${entry} after tsc build`);
  }

  const result = await Bun.build({
    entrypoints: [entry],
    target: 'browser',
    format: 'iife',
    minify: true,
    metafile: true,
    // `client/listener-owners.ts` falls back to `''` when a bundler erases `import.meta.url`.
    define: { 'import.meta.url': 'undefined' },
    plugins: [makeLeaderBridgePlugin()],
  });
  if (!result.success) {
    throw new Error(`Failed building ${LEADER_FILE_NAME}: ${JSON.stringify(result.logs)}`);
  }

  const body = await result.outputs[0]!.text();
  const code = `${LOAD_ORDER_GUARD}${body}`;
  const bytes = assertLeaderInvariants(code, result.metafile as BuildMetafile | undefined);
  const totalBytes = verifyComposition(pkgRoot, code, bytes);
  const gzipBytes = gzipSync(code).byteLength;

  const outDir = join(pkgRoot, 'dist', 'browser');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, LEADER_FILE_NAME), code, 'utf8');
  writeFileSync(
    join(outDir, 'pyric-leader-iife.d.ts'),
    [
      '/** Classic-script IIFE bundle attaching the main-thread leader host onto `globalThis.Pyric.leader`. */',
      "export type { PyricLeaderNamespace } from '../serve/worker/leader/browser-entry.js';",
      'export {};',
      '',
    ].join('\n'),
    'utf8',
  );
  console.log(
    `built dist/browser/${LEADER_FILE_NAME}: ${bytes} B (${(bytes / 1024).toFixed(1)} KiB, gzip ${(gzipBytes / 1024).toFixed(1)} KiB; 4-file total ${totalBytes} B / ${(totalBytes / (1024 * 1024)).toFixed(3)} MiB)`,
  );
}
