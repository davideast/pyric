/**
 * Canonical completeness manifest for every Firebase Web and Admin service
 * served or explicitly deferred by Pyric.
 *
 * Enforced in CI by `src/service-catalog-gate.ts` so no new service can ship
 * as a write-only black hole without events, read surfaces, retention-cap
 * clearing, docs, runtime chip labeling, live-mode handling, and entry-path
 * coverage.
 */

export type ServiceTier =
  | 'deferred'
  | 'experimental-capture'
  | 'cli-observable'
  | 'complete';

export type UpstreamStability = 'ga' | 'preview';

export type ServiceEventsPolicy = 'required' | 'none';

export type LiveModePolicy = 'observed-row' | 'noop-local' | 'pass-through-only' | 'refused';

export interface ServiceReadSurfaces {
  /** Canonical `<tool>.<method>` entries exposed via CLI and MCP. */
  readonly cliMcp: readonly string[];
  /** Canonical `<tool>.<method>` clearing bounded buffers or retained IDs. */
  readonly clearMethod?: string;
  /** Top-level Studio rail route id (`packages/studio/src/shell/routes.ts`). */
  readonly studioRoute?: string;
  /** Explicit rationale when a `complete` service relies on Traffic without a dedicated rail tab. */
  readonly studioExemption?: string;
  /** Whether `SERVICE_LABELS` in `service-presentation.ts` provides a Runtime Chip label. */
  readonly runtimeChip: boolean;
  /** Key(s) expected in `SERVICE_LABELS` when `runtimeChip` is true. */
  readonly runtimeChipKeys?: readonly string[];
  /** Authored guide filename stem under `packages/site-docs/src/content/build/<slug>.md`. */
  readonly docsSlug?: string;
}

export interface ServiceCatalogEntry {
  readonly id: string;
  readonly displayName: string;
  /** Web `firebase/*` specifiers owned by this service (must partition `SDK_MODULES`). */
  readonly webSpecifiers: readonly string[];
  /** Admin `firebase-admin/*` specifiers owned by this service, if any. */
  readonly adminSpecifiers: readonly string[];
  /** Key in `SERVICE_EVENT_RECORDS` when `events === 'required'`. */
  readonly eventServiceKey?: string;
  /** Service id in `packages/cli/scripts/generate-served-availability.ts` (`servedServices`). */
  readonly servedAvailabilityId?: string;
  /** Filename stem under `packages/conformance/entry-path/<name>.ts` (when required). */
  readonly entryPathId?: string;
  /** Rationale when a non-deferred Web service has no standalone `entry-path/<id>.ts`. */
  readonly entryPathExemption?: string;
  readonly tier: ServiceTier;
  readonly upstreamStability: UpstreamStability;
  /** Upstream preview package identifier surfaced in `can-i-use` caveats. */
  readonly previewVersion?: string;
  /** Strictest upstream Node version required (or `null` when <= workspace floor). */
  readonly minNodeVersion: string | null;
  readonly storesState: boolean;
  readonly hasRetentionCap: boolean;
  readonly events: ServiceEventsPolicy;
  readonly readSurfaces: ServiceReadSurfaces;
  readonly liveMode: LiveModePolicy;
  /** Specifiers under this service that live mode refuses even as `passThrough` (e.g. `firebase/firestore/lite`). */
  readonly liveRefusedSpecifiers?: readonly string[];
  readonly branchDiff: boolean;
  readonly reproCapture: boolean;
  /** Extra summary note used for `deferred` `can-i-use` entries. */
  readonly deferredReason?: string;
}

export const SERVICE_TIER_RANK: Readonly<Record<ServiceTier, number>> = {
  deferred: 0,
  'experimental-capture': 1,
  'cli-observable': 2,
  complete: 3,
};

export const SERVICE_CATALOG: readonly ServiceCatalogEntry[] = [
  {
    id: 'app',
    displayName: 'Firebase App',
    webSpecifiers: ['firebase/app'],
    adminSpecifiers: ['firebase-admin', 'firebase-admin/app'],
    servedAvailabilityId: 'app',
    entryPathExemption: 'Exercised by every entry-path program as the root FirebaseApp container.',
    tier: 'complete',
    upstreamStability: 'ga',
    minNodeVersion: '24.12.0',
    storesState: false,
    hasRetentionCap: false,
    events: 'none',
    readSurfaces: {
      cliMcp: [],
      studioExemption: 'App container lifecycle is not a standalone data browser surface.',
      runtimeChip: false,
    },
    liveMode: 'observed-row',
    branchDiff: false,
    reproCapture: false,
  },
  {
    id: 'firestore',
    displayName: 'Cloud Firestore',
    webSpecifiers: ['firebase/firestore', 'firebase/firestore/lite'],
    adminSpecifiers: ['firebase-admin/firestore'],
    servedAvailabilityId: 'firestore',
    entryPathId: 'firestore',
    tier: 'complete',
    upstreamStability: 'ga',
    minNodeVersion: '24.12.0',
    storesState: true,
    hasRetentionCap: false,
    events: 'none',
    readSurfaces: {
      cliMcp: ['firestore.getDoc', 'firestore.getDocs', 'firestore.discoverPaths'],
      studioRoute: 'firestore',
      runtimeChip: true,
      runtimeChipKeys: ['firestore'],
      docsSlug: 'cloud-firestore',
    },
    liveMode: 'observed-row',
    liveRefusedSpecifiers: ['firebase/firestore/lite'],
    branchDiff: true,
    reproCapture: true,
  },
  {
    id: 'auth',
    displayName: 'Authentication',
    webSpecifiers: ['firebase/auth'],
    adminSpecifiers: ['firebase-admin/auth'],
    eventServiceKey: 'auth',
    servedAvailabilityId: 'auth',
    entryPathId: 'auth',
    tier: 'complete',
    upstreamStability: 'ga',
    minNodeVersion: '24.12.0',
    storesState: true,
    hasRetentionCap: false,
    events: 'required',
    readSurfaces: {
      cliMcp: ['auth.getUser', 'auth.listUsers', 'auth.sessions', 'auth.whoami'],
      studioRoute: 'auth',
      runtimeChip: true,
      runtimeChipKeys: ['auth'],
      docsSlug: 'authentication',
    },
    liveMode: 'observed-row',
    branchDiff: true,
    reproCapture: true,
  },
  {
    id: 'database',
    displayName: 'Realtime Database',
    webSpecifiers: ['firebase/database'],
    adminSpecifiers: ['firebase-admin/database'],
    eventServiceKey: 'rtdb',
    servedAvailabilityId: 'database',
    entryPathId: 'database',
    tier: 'complete',
    upstreamStability: 'ga',
    minNodeVersion: '24.12.0',
    storesState: true,
    hasRetentionCap: false,
    events: 'required',
    readSurfaces: {
      cliMcp: ['database.get', 'database.query', 'database.crawl'],
      studioRoute: 'rtdb',
      runtimeChip: true,
      runtimeChipKeys: ['database', 'rtdb'],
      docsSlug: 'realtime-database',
    },
    liveMode: 'observed-row',
    branchDiff: true,
    reproCapture: true,
  },
  {
    id: 'storage',
    displayName: 'Cloud Storage',
    webSpecifiers: ['firebase/storage'],
    adminSpecifiers: ['firebase-admin/storage'],
    eventServiceKey: 'storage',
    servedAvailabilityId: 'storage',
    entryPathId: 'storage',
    tier: 'complete',
    upstreamStability: 'ga',
    minNodeVersion: '24.12.0',
    storesState: true,
    hasRetentionCap: false,
    events: 'required',
    readSurfaces: {
      cliMcp: ['storage.listAll', 'storage.getMetadata', 'storage.getBytes'],
      studioRoute: 'storage',
      runtimeChip: true,
      runtimeChipKeys: ['storage'],
      docsSlug: 'cloud-storage',
    },
    liveMode: 'observed-row',
    branchDiff: true,
    reproCapture: true,
  },
  {
    id: 'messaging',
    displayName: 'Cloud Messaging',
    webSpecifiers: ['firebase/messaging', 'firebase/messaging/sw'],
    adminSpecifiers: ['firebase-admin/messaging'],
    eventServiceKey: 'messaging',
    servedAvailabilityId: 'messaging',
    entryPathId: 'messaging',
    tier: 'complete',
    upstreamStability: 'ga',
    minNodeVersion: '24.12.0',
    storesState: true,
    hasRetentionCap: false,
    events: 'required',
    readSurfaces: {
      cliMcp: ['messaging.tokens', 'messaging.deliveries'],
      studioExemption: 'Traffic-only activity viewer plus CLI/MCP token and delivery queries.',
      runtimeChip: true,
      runtimeChipKeys: ['messaging'],
      docsSlug: 'cloud-messaging',
    },
    liveMode: 'observed-row',
    branchDiff: false,
    reproCapture: false,
  },
  {
    id: 'ai',
    displayName: 'Firebase AI Logic',
    webSpecifiers: ['firebase/ai'],
    adminSpecifiers: [],
    eventServiceKey: 'ai',
    servedAvailabilityId: 'ai',
    entryPathId: 'ai',
    tier: 'complete',
    upstreamStability: 'ga',
    minNodeVersion: '24.12.0',
    storesState: true,
    hasRetentionCap: false,
    events: 'required',
    readSurfaces: {
      cliMcp: ['ai_logic.status', 'ai_logic.scripts'],
      clearMethod: 'ai_logic.clearScripts',
      studioExemption: 'Traffic-only request viewer plus CLI/MCP scripted-engine inspection.',
      runtimeChip: true,
      runtimeChipKeys: ['ai'],
      docsSlug: 'ai-logic',
    },
    liveMode: 'observed-row',
    branchDiff: false,
    reproCapture: false,
  },
  {
    id: 'functions',
    displayName: 'Cloud Functions',
    webSpecifiers: ['firebase/functions'],
    adminSpecifiers: [],
    eventServiceKey: 'functions',
    servedAvailabilityId: 'functions',
    entryPathExemption:
      'Callable client requires an active trigger runtime; exercised by functions trigger runtime suites.',
    tier: 'cli-observable',
    upstreamStability: 'ga',
    minNodeVersion: '20.0.0',
    storesState: true,
    hasRetentionCap: false,
    events: 'required',
    readSurfaces: {
      cliMcp: ['functions.listTriggers', 'functions.executions'],
      studioRoute: 'functions',
      runtimeChip: true,
      runtimeChipKeys: ['functions'],
      docsSlug: 'cloud-functions',
    },
    liveMode: 'pass-through-only',
    branchDiff: false,
    reproCapture: false,
  },
  {
    id: 'app-check',
    displayName: 'App Check',
    webSpecifiers: ['firebase/app-check'],
    adminSpecifiers: ['firebase-admin/app-check'],
    eventServiceKey: 'app_check',
    servedAvailabilityId: 'app-check',
    entryPathId: 'app-check',
    tier: 'complete',
    upstreamStability: 'ga',
    minNodeVersion: '24.12.0',
    storesState: true,
    hasRetentionCap: true,
    events: 'required',
    readSurfaces: {
      cliMcp: ['app_check.status', 'app_check.tokens', 'app_check.consumed'],
      clearMethod: 'app_check.clearConsumed',
      studioExemption:
        'Traffic-only event stream plus metadata-only CLI/MCP tools (raw JWTs are never exposed).',
      runtimeChip: true,
      runtimeChipKeys: ['app_check', 'app-check'],
      docsSlug: 'app-check',
    },
    liveMode: 'observed-row',
    branchDiff: false,
    reproCapture: false,
  },
  {
    id: 'crashlytics',
    displayName: 'Crashlytics',
    webSpecifiers: [
      'firebase/crashlytics',
      'firebase/crashlytics/angular',
      'firebase/crashlytics/next-navigation',
      'firebase/crashlytics/react',
      'firebase/crashlytics/react-router',
    ],
    adminSpecifiers: [],
    eventServiceKey: 'crashlytics',
    servedAvailabilityId: 'crashlytics',
    entryPathId: 'crashlytics',
    tier: 'cli-observable',
    upstreamStability: 'preview',
    previewVersion: '@firebase/crashlytics@0.2.0 (firebase@13.4.0)',
    minNodeVersion: '24.12.0',
    storesState: true,
    hasRetentionCap: true,
    events: 'required',
    readSurfaces: {
      cliMcp: ['crashlytics.list', 'crashlytics.inspect'],
      clearMethod: 'crashlytics.clear',
      studioRoute: 'crashlytics',
      runtimeChip: true,
      runtimeChipKeys: ['crashlytics'],
      docsSlug: 'crashlytics',
    },
    liveMode: 'noop-local',
    branchDiff: false,
    reproCapture: false,
  },
  {
    id: 'analytics',
    displayName: 'Analytics',
    webSpecifiers: ['firebase/analytics'],
    adminSpecifiers: [],
    tier: 'deferred',
    upstreamStability: 'ga',
    minNodeVersion: '24.12.0',
    storesState: false,
    hasRetentionCap: false,
    events: 'none',
    readSurfaces: {
      cliMcp: [],
      runtimeChip: false,
    },
    liveMode: 'pass-through-only',
    branchDiff: false,
    reproCapture: false,
    deferredReason:
      'Fire-and-forget Google Analytics telemetry pipe; pyric/analytics resolves every export and throws PyricDeferredApiError on call.',
  },
  {
    id: 'performance',
    displayName: 'Performance Monitoring',
    webSpecifiers: ['firebase/performance'],
    adminSpecifiers: [],
    tier: 'deferred',
    upstreamStability: 'ga',
    minNodeVersion: '24.12.0',
    storesState: false,
    hasRetentionCap: false,
    events: 'none',
    readSurfaces: {
      cliMcp: [],
      runtimeChip: false,
    },
    liveMode: 'pass-through-only',
    branchDiff: false,
    reproCapture: false,
    deferredReason:
      'Network/render timing telemetry pipe; pyric/performance resolves every export and throws PyricDeferredApiError on call.',
  },
  {
    id: 'remote-config',
    displayName: 'Remote Config',
    webSpecifiers: ['firebase/remote-config'],
    adminSpecifiers: [],
    tier: 'deferred',
    upstreamStability: 'ga',
    minNodeVersion: '24.12.0',
    storesState: false,
    hasRetentionCap: false,
    events: 'none',
    readSurfaces: {
      cliMcp: [],
      runtimeChip: false,
    },
    liveMode: 'pass-through-only',
    branchDiff: false,
    reproCapture: false,
    deferredReason:
      'Server-side parameter fetch/activate store is not yet modeled; pyric/remote-config resolves every export and throws PyricDeferredApiError on call.',
  },
];

export const SERVICE_CATALOG_BY_ID: ReadonlyMap<string, ServiceCatalogEntry> = new Map(
  SERVICE_CATALOG.map((entry) => [entry.id, entry]),
);
