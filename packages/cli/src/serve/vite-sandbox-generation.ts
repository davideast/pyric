import type { FlowConfig } from './flow-config.js';
import { existsSync } from 'node:fs';
import type { ViteDevServer } from 'vite';
import { readFirebaseJson, readFirebaseRc, type FirebaseJson } from '../cli/firebase-json.js';
import { resolveFirebaseProject } from '../cli/firebase-project.js';
import { requireLiveProject } from './live-project.js';
import { createLiveHostState, type ObservedImportsSource } from './live-host-state.js';
import { rulesFilesOf } from './live-terminal-lines.js';
import { registerModuleUrl } from '../cli/sandbox-runner.js';
import {
  discoverFunctionsProject,
  type FunctionsProject,
} from '../functions/project.js';
import { formatActivityWarning } from './activity-warning.js';
import { advertisedHost, advertisedUrl } from './advertised-host.js';
import { formatAiStatusNote } from './ai-status.js';
import {
  createBridgeMount,
  type BridgeHostAttachment,
  type BridgeMount,
  type BridgeMountOptions,
} from './bridge-mount.js';
import { resolveSiteUiDir } from './bundler.js';
import {
  createSandboxSession,
  SandboxSeedError,
  type SandboxSession,
  type SandboxSessionOptions,
} from './sandbox-session.js';
import {
  attachViteFunctionsDevelopment,
  type ViteFunctionsDevelopmentAttachment,
  type ViteFunctionsDevelopmentOptions,
} from './vite-functions-development.js';
import {
  browserAiEngineWire,
  viteWorkerEpochSalt,
  type ResolvedViteAiConfig,
} from './vite-ai-config.js';
import { resolveAvatarsConfig, type PyricAvatarsOptions } from './avatars-config.js';
import { resolveViteRulesConfig } from './vite-rules-source.js';
import type { ViteWorkerRuntime, ViteWorkerRuntimeStatus } from './vite-worker-runtime.js';
import { geminiProxyConfig } from './gemini-proxy.js';
import {
  attachViteGenerationBridge,
  createViteGenerationBridge,
} from './vite-generation-bridge.js';
import {
  attachViteGenerationFunctions,
  resolveViteGenerationFunctions,
} from './vite-generation-functions.js';
import { attachViteGenerationMiddleware } from './vite-generation-middleware.js';
import {
  attachViteHostedRestMiddleware,
  type ViteHostedRestMiddlewareInput,
} from './vite-hosted-rest-middleware.js';
import { projectSessionToken } from './vite-generation-registry.js';
import { registerLocalSessionToken, writeOwnedSessionFile } from './local-session-token.js';
import { watchViteGenerationRules } from './vite-generation-rules-watch.js';
import { claimProjectState, type ProjectStateScope } from './hosted/project-ownership.js';
import { refuseOwnWrite, type PyricWriteRefusal } from './hosted/own-writes.js';
import { attachViteTlsPointer, servesHttps } from './vite-https.js';
import {
  formatViteProjectStatusNote,
  resolveViteEnvProject,
  type ViteEnvProjectMatch,
} from './vite-env-project.js';
import type { RemoteAccessOptions } from './guard-policy.js';
import { formatRemoteAccessStartupLines } from './remote-access-config.js';

export interface ViteSandboxGenerationOptions {
  hosted?: boolean;
  flow?: FlowConfig;
  rules: string | undefined;
  seed: string | undefined;
  persist: boolean | undefined;
  fresh: boolean | undefined;
  capture: boolean | undefined;
  bridge: Omit<BridgeMountOptions, 'upgradeGuard'> | null;
  bridgeMaxFrameMiB?: number;
  ui: boolean;
  functions: false | { region?: string; instance?: string; watch?: boolean };
  avatars: PyricAvatarsOptions | undefined;
  /** The plugin's `project` option: the first source `resolveFirebaseProject` tries. */
  project?: string;
  /**
   * Fallback project discovered from Vite `.env` in `configResolved` (`null`
   * when already resolved with no match; `undefined` falls back to inspecting
   * `server.config`).
   */
  viteEnvProject?: ViteEnvProjectMatch | null;
  /** Require `sessionToken` across every `/__pyric/*`, MCP, and WS route. */
  requireSessionToken?: boolean;
  /** Additional validated Host entries merged with Vite's array `server.allowedHosts`. */
  allowedHosts?: readonly string[];
  /** Explicit remote workstation / reverse-proxy access configuration. */
  remoteAccess?: RemoteAccessOptions;
  /** Set only through `@pyric/live`'s seam: the host reports its status as live (`live-host-state.ts`). */
  liveHost?: boolean;
  /** The live host's pass-through list: the `firebase/*` imports its health report lists (`live-host-state.ts`). */
  livePassThrough?: readonly string[];
  /** The imports the page resolved to live rows, read at each report (`live-host-state.ts`). */
  liveObserved?: ObservedImportsSource;
  /** How `@pyric/live` handles telemetry (`'noop'` | `'capture'` | `'refuse'`). */
  liveTelemetry?: 'noop' | 'capture' | 'refuse';
  /**
   * Live mode's refusal of pyric's own writes, from the installed
   * `@pyric/live` when the live rows are open (`hosted/own-writes.ts`). With
   * it, the seed file is refused and the host refuses every write it is
   * asked for. Absent outside live mode.
   */
  ownWriteRefusal?: PyricWriteRefusal;
}

export interface ViteSandboxGenerationInput {
  server: ViteDevServer;
  projectDir: string;
  cliRoot: string;
  workerRuntime: ViteWorkerRuntime;
  options: ViteSandboxGenerationOptions;
  ai: ResolvedViteAiConfig;
  ignoredGeminiKey?: boolean;
  sessionToken?: string;
}

export interface ViteSandboxGeneration {
  readonly instanceId?: string;
  /** The Firebase project this host runs as; a live host always has one. */
  readonly projectId?: string;
  /** Configured bridge maximum frame size in bytes for this generation, when a bridge is mounted. */
  readonly maxFrameBytes?: number;
  close(): Promise<void>;
}

/**
 * The project state a generation with these options claims, or null when it
 * keeps no state on disk. A hosted generation keeps its state in
 * `.pyric/state/hosted`; a persisting browser generation writes `state.json`.
 */
export function generationStateScope(
  options: { hosted?: boolean; persist?: boolean },
): ProjectStateScope | null {
  const usesHostedSandbox = options.hosted === true;
  if (usesHostedSandbox) return 'host';
  const persistsBrowserState = options.persist === true;
  if (persistsBrowserState) return 'browser-state';
  return null;
}

/** Internal adapters used to force lifecycle failures through the module interface. */
export interface ViteSandboxGenerationDependencies {
  readFirebaseJson: typeof readFirebaseJson;
  readFirebaseRc: typeof readFirebaseRc;
  /** Environment for project resolution. */
  env: NodeJS.ProcessEnv;
  resolveRulesConfig: typeof resolveViteRulesConfig;
  resolveAvatarsConfig: typeof resolveAvatarsConfig;
  prepareWorker(runtime: ViteWorkerRuntime, epochSalt: string): Promise<void>;
  workerStatus(runtime: ViteWorkerRuntime): ViteWorkerRuntimeStatus;
  discoverFunctionsProject(cwd: string): FunctionsProject | null;
  resolveSiteUiDir: typeof resolveSiteUiDir;
  createBridge(options: BridgeMountOptions): BridgeMount;
  createSession(options: SandboxSessionOptions): Promise<SandboxSession>;
  attachFunctions(options: ViteFunctionsDevelopmentOptions): ViteFunctionsDevelopmentAttachment;
  registerModuleUrl: typeof registerModuleUrl;
  fileExists(path: string): boolean;
}

const DEFAULT_DEPENDENCIES: ViteSandboxGenerationDependencies = {
  readFirebaseJson,
  readFirebaseRc,
  env: process.env,
  resolveRulesConfig: resolveViteRulesConfig,
  resolveAvatarsConfig,
  prepareWorker: (runtime, epochSalt) => runtime.prepare(epochSalt),
  workerStatus: (runtime) => runtime.status(),
  discoverFunctionsProject: discoverFunctionsProject,
  resolveSiteUiDir,
  createBridge: createBridgeMount,
  createSession: createSandboxSession,
  attachFunctions: attachViteFunctionsDevelopment,
  registerModuleUrl,
  fileExists: existsSync,
};

/**
 * Construct and own one configured generation of the Vite development sandbox.
 * The caller owns replacement; this module owns attachment, rollback, and close.
 */
export async function createViteSandboxGeneration(
  input: ViteSandboxGenerationInput,
  dependencyOverrides: Partial<ViteSandboxGenerationDependencies> = {},
): Promise<ViteSandboxGeneration> {
  const dependencies = { ...DEFAULT_DEPENDENCIES, ...dependencyOverrides };
  const { server, projectDir: cwd, cliRoot, workerRuntime, options, ai } = input;
  const sessionToken = input.sessionToken ?? projectSessionToken(cwd);
  const listenerDisposers: Array<() => void> = [];
  let session: SandboxSession | null = null;
  let bridge: BridgeMount | null = null;
  let bridgeAttachment: BridgeHostAttachment | null = null;
  let functionsAttachment: ViteFunctionsDevelopmentAttachment | null = null;
  let closePromise: Promise<void> | null = null;
  let stateOwner: Awaited<ReturnType<typeof claimProjectState>> | undefined;

  const close = (): Promise<void> => {
    const pendingClose = closePromise;
    const hasStartedClosing = pendingClose !== null;
    if (hasStartedClosing) return pendingClose;
    closePromise = (async () => {
      for (const dispose of listenerDisposers.splice(0).reverse()) dispose();
      await functionsAttachment?.close();
      await bridgeAttachment?.close();
      await bridge?.close();
      await session?.close();
      stateOwner?.close();
      workerRuntime.dispose?.();
    })();
    return closePromise;
  };

  try {
    // In live mode a seed is one of pyric's own writes, refused before anything starts.
    const seed = options.seed;
    if (seed !== undefined) refuseOwnWrite(options.ownWriteRefusal, { action: `seed ${seed}`, writer: 'seed' });
    const usesHostedSandbox = options.hosted === true;
    const lacksHttpServer = usesHostedSandbox && !server.httpServer;
    if (lacksHttpServer) {
      throw new Error('@pyric/cli/vite: hosted requires Vite’s HTTP server; middleware mode is unsupported.');
    }
    // Each generation holds only the state files of its own scope.
    const stateScope = generationStateScope(options);
    const persistsState = stateScope !== null;
    if (persistsState) stateOwner = await claimProjectState(cwd, stateScope);
    let firebaseConfig: FirebaseJson | null = null;
    try {
      firebaseConfig = await dependencies.readFirebaseJson(cwd);
    } catch {
      // firebase.json is optional for Vite development.
    }
    const rulesConfig = dependencies.resolveRulesConfig(cwd, options.rules, firebaseConfig);
    // Config-time validation (an unresolvable set directory) must fail
    // startup here, not the first `/__pyric/assets/avatar/*` request — see
    // avatars-config.ts.
    const avatarsConfig = dependencies.resolveAvatarsConfig(options.avatars, process.env, cwd);

    const browserEngine = browserAiEngineWire(ai.engineWire);
    const usesBrowserSandbox = !usesHostedSandbox;
    if (usesBrowserSandbox) {
      try {
        const epochSalt = viteWorkerEpochSalt(cwd, browserEngine, ai.mode);
        await dependencies.prepareWorker(workerRuntime, epochSalt);
      } catch (error) {
        const isError = error instanceof Error;
        const message = isError ? error.message : String(error);
        server.config.logger.warn(
          `  ⚠ [pyric] SharedWorker bundle failed — using the in-page sandbox (single-tab, ephemeral): ${message}`,
        );
      }
    }

    const viteEnvMatch =
      options.viteEnvProject === undefined
        ? resolveViteEnvProject(server.config)
        : (options.viteEnvProject ?? undefined);
    // One project for the database rules, deploy targets and functions child.
    const firebaseProject = resolveFirebaseProject({
      projectDir: cwd,
      option: options.project,
      env: dependencies.env,
      rc: await dependencies.readFirebaseRc(cwd),
      viteEnvProject: viteEnvMatch?.project,
    });
    const functions = resolveViteGenerationFunctions({
      projectDir: cwd,
      options: options.functions,
      discover: dependencies.discoverFunctionsProject,
      firebaseProject,
    });
    const isLive = options.liveHost === true;
    const requireSessionToken = isLive || options.requireSessionToken === true;
    const liveProjectId = isLive ? requireLiveProject(firebaseProject, cwd) : undefined;
    const projectId = liveProjectId ?? firebaseProject.projectId;
    const liveHost = liveProjectId !== undefined
      ? createLiveHostState({
        configProjectId: liveProjectId,
        configSource: firebaseProject.source,
        optionName: 'the `project` option of pyricLive()',
        warn: (line) => server.config.logger.warn(line, { timestamp: true }),
        print: (block) => server.config.logger.warn(block),
        passThrough: options.livePassThrough,
        observed: options.liveObserved,
        telemetry: options.liveTelemetry,
      })
      : undefined;
    let bridgeProjectId: string | null = functions.projectId;
    if (projectId !== undefined) {
      bridgeProjectId = projectId;
    }
    const bridgeInput = {
      server,
      projectDir: cwd,
      hosted: usesHostedSandbox,
      liveHost,
      options: options.bridge,
      defaultMaxFrameMiB: options.bridgeMaxFrameMiB,
      functionsProject: functions.project,
      functionsProjectId: bridgeProjectId,
      sessionToken,
      requireSessionToken,
      allowedHosts: options.allowedHosts,
      remoteAccess: options.remoteAccess,
      upgradeRejectionLogger: (line: string) => server.config.logger.warn(line),
      createBridge: dependencies.createBridge,
    };
    bridge = createViteGenerationBridge(bridgeInput);
    const serverOptions = server.config.server;

    let siteUiDir: string | undefined;
    const mountsStudio = options.ui;
    if (mountsStudio) {
      siteUiDir = dependencies.resolveSiteUiDir() ?? undefined;
      const hasNoSiteUi = !siteUiDir;
      if (hasNoSiteUi) {
        server.config.logger.warn(
          '[pyric] ui: built Astro site not found; /__pyric/ui/ will return 503 ' +
            '(run the full build, or reinstall @pyric/cli).',
        );
      }
    }
    const { sdkDir, epoch: workerVersion } = dependencies.workerStatus(workerRuntime);
    const sdk = { dir: sdkDir, workerVersion: workerVersion ?? undefined };
    const persistence = persistsState ? { fresh: options.fresh } : undefined;
    const studio = mountsStudio ? { siteUiDir } : false;
    const hasBrowserAiEngine = browserEngine !== undefined;
    const aiOptions = hasBrowserAiEngine ? { engine: browserEngine } : null;
    const bridgeUrl = (): string | null => {
      const activeBridge = bridge;
      const hasNoBridge = activeBridge === null;
      if (hasNoBridge) return null;
      const address = server.httpServer?.address();
      const hasAddress = address !== undefined && address !== null;
      const hasTcpAddress = hasAddress && typeof address === 'object';
      const port = hasTcpAddress ? address.port : 0;
      const configuredHost = serverOptions.host;
      const hasHostname = typeof configuredHost === 'string' && configuredHost.length > 0;
      const rawHost = hasHostname ? configuredHost : 'localhost';
      const host = advertisedHost(rawHost);
      const hasNoListeningPort = port <= 0;
      if (hasNoListeningPort) return null;
      return activeBridge.wsUrl({ host, port, secure: servesHttps(server) });
    };
    const configuredHost = server.config.server.host;
    const hasBoundHost = typeof configuredHost === 'string';
    const boundHost = hasBoundHost ? configuredHost : 'localhost';
    const configuredAllowedHosts = server.config.server.allowedHosts;
    const allowedHosts: string[] = [];
    if (Array.isArray(configuredAllowedHosts)) {
      for (const entry of configuredAllowedHosts) {
        if (!allowedHosts.includes(entry)) allowedHosts.push(entry);
      }
    }
    for (const entry of options.allowedHosts ?? []) {
      if (!allowedHosts.includes(entry)) allowedHosts.push(entry);
    }
    const sessionOptions: SandboxSessionOptions = {
      boundHost,
      allowedHosts,
      projectDir: cwd,
      hosted: usesHostedSandbox,
      deployHostedRules: usesHostedSandbox ? bridge?.deployHostedRules : undefined,
      flow: options.flow,
      firebaseConfig: rulesConfig,
      project: firebaseProject,
      sdk,
      seedFile: options.seed,
      persistence,
      capture: options.capture,
      studio,
      bridgeUrl,
      hostInstanceId: () => bridge?.instanceId,
      maxFrameBytes: bridge?.maxFrameBytes,
      sessionToken,
      requireSessionToken,
      remoteAccess: options.remoteAccess,
      ai: aiOptions,
      avatars: avatarsConfig,
      aiProxyUpstream: ai.proxyUpstream,
      aiGemini: geminiProxyConfig(ai.engineWire),
      activity: (incident) => server.config.logger.warn(formatActivityWarning(incident)),
      logger: {
        info: (message) => server.config.logger.info(message),
        note: (message) => server.config.logger.warn(message),
      },
    };
    try {
      session = await dependencies.createSession(sessionOptions);
    } catch (error) {
      await close();
      const isSeedError = error instanceof SandboxSeedError;
      if (isSeedError) {
        const failedSeedRead = error.kind === 'read';
        if (failedSeedRead) {
          throw new Error(`@pyric/cli/vite: failed to read seed ${error.path}: ${error.detail}`);
        }
        throw new Error('@pyric/cli/vite: seed must be a JSON object of "collection/doc" → fields');
      }
      throw error;
    }

    const resetsPersistedState = persistsState && options.fresh === true;
    if (resetsPersistedState) {
      server.config.logger.info(usesHostedSandbox
        ? '  ⓘ [pyric] fresh: archived hosted state; starting a new store'
        : '  ⓘ [pyric] fresh: discarded the existing state file; re-seeding');
    }

    const projectStatusNote = formatViteProjectStatusNote(firebaseProject, viteEnvMatch);
    if (projectStatusNote !== null) {
      server.config.logger.info(projectStatusNote);
    }

    // Say what AI resolved to. This is the one front door where the engine and
    // its model binding ARE known at boot (`ai.engine` / `ai.model` reduced to
    // the wire shape above); the broker itself is still built lazily, in the
    // page or the worker, on the first `ai.*` op. Every generation prints it,
    // so a Vite restart on an `.env`/config edit re-announces the new binding
    // through the same formatter instead of swapping engines in silence.
    server.config.logger.info(
      formatAiStatusNote({
        hosted: usesHostedSandbox,
        engine: ai.engineWire,
        mode: ai.mode,
        proxyUpstream: ai.proxyUpstream,
        ignoredGeminiKey: input.ignoredGeminiKey,
      }),
    );

    if (usesHostedSandbox) {
      const baseUrl = (): string => {
        const urls = server.resolvedUrls;
        const url = urls?.local[0] ?? urls?.network[0];
        const isNotListening = url === undefined;
        if (isNotListening) throw new Error('The Vite sandbox server is not listening.');
        return advertisedUrl(url);
      };
      const hostedPayload = ai.engineWire === undefined
        ? session.payload()
        : { ...session.payload(), ai: { engine: ai.engineWire } };
      await bridge?.startHostedSandbox(hostedPayload, baseUrl, {
        proxyUpstream: ai.proxyUpstream, logger: sessionOptions.logger,
        persistence: session.hostedPersistence,
        ownWriteRefusal: options.ownWriteRefusal,
      });
      server.config.logger.info('  ⓘ [pyric] sandbox runs in this server process (hosted)');
    }

    const middlewareInput = { server, bridge, session, allowedHosts };
    const disposeMiddleware = attachViteGenerationMiddleware(middlewareInput);
    listenerDisposers.push(disposeMiddleware);

    const bridgeAttachmentInput = { server, projectDir: cwd, bridge };
    bridgeAttachment = attachViteGenerationBridge(bridgeAttachmentInput);

    const functionsAttachmentInput = {
      server,
      projectDir: cwd,
      cliRoot,
      bridge,
      resolved: functions,
      registerModuleUrl: dependencies.registerModuleUrl,
      fileExists: dependencies.fileExists,
      allowedHosts,
      remoteAccess: options.remoteAccess,
      attach: dependencies.attachFunctions,
    };
    functionsAttachment = attachViteGenerationFunctions(functionsAttachmentInput);
    if (usesHostedSandbox) {
      const hostedRestInput: ViteHostedRestMiddlewareInput = {
        server,
        sessionToken,
        requireSessionToken,
        allowedHosts,
        remoteAccess: options.remoteAccess,
      };
      listenerDisposers.push(attachViteHostedRestMiddleware(hostedRestInput));
    }
    if (options.remoteAccess !== undefined) {
      const startupLines = formatRemoteAccessStartupLines({
        remoteAccess: options.remoteAccess,
        sessionToken,
        https: servesHttps(server),
        prefix: '  [pyric] ',
      });
      for (const line of startupLines) {
        if (line.includes('warning')) server.config.logger.warn(line);
        else server.config.logger.info(line);
      }
    }

    const runningSession = session;
    liveHost?.readRulesFiles(() => rulesFilesOf(runningSession, cwd));
    const rulesWatchInput = { server, session, live: liveHost !== undefined };
    listenerDisposers.push(watchViteGenerationRules(rulesWatchInput));

    const httpServer = server.httpServer;
    const hasHttpServer = httpServer !== undefined && httpServer !== null;
    if (hasHttpServer) {
      if (bridge === null) {
        let unregisterPortToken: (() => void) | undefined;
        let removeSessionFile: (() => void) | undefined;
        const announceSession = (): void => {
          const address = httpServer.address();
          const port = address && typeof address === 'object' ? address.port : 0;
          if (port <= 0) return;
          unregisterPortToken?.();
          unregisterPortToken = registerLocalSessionToken(port, sessionToken);
          if (!isLive && (persistsState || options.capture !== false)) {
            removeSessionFile?.();
            removeSessionFile = writeOwnedSessionFile(cwd, { port, token: sessionToken });
          }
        };
        if (httpServer.listening) announceSession();
        else httpServer.once('listening', announceSession);
        const disposeTlsPointer =
          !isLive && (persistsState || options.capture !== false) && servesHttps(server)
            ? attachViteTlsPointer({ server, projectDir: cwd })
            : undefined;
        listenerDisposers.push(() => {
          httpServer.removeListener('listening', announceSession);
          unregisterPortToken?.();
          removeSessionFile?.();
          disposeTlsPointer?.();
        });
      }
      const onServerClose = (): void => { void close(); };
      httpServer.once('close', onServerClose);
      listenerDisposers.push(() => httpServer.removeListener('close', onServerClose));
    }

    return { instanceId: bridge?.instanceId, projectId, maxFrameBytes: bridge?.maxFrameBytes, close };
  } catch (error) {
    await close();
    throw error;
  }
}
