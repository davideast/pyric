/** AI handle initialization and per-owner identity. */
import {
  defaultClientApp,
  resolveClientAppIncludingDeleted,
} from '../sandbox/internal/client-app.js';
import type { FirebaseApp } from '../app/types.js';
import type { Sandbox } from '../sandbox/types/service.js';
import { Backend, BackendType, GoogleAIBackend } from './backend.js';
import { AIError, AIErrorCode } from './errors.js';
import { AiBroker } from './broker/broker.js';
import { ScriptedEngine } from './broker/scripted-engine.js';
import { appCheckAttachmentFor } from './app-check-gate.js';
import type { AnswerEngine, EngineConfig } from './broker/types.js';
import { TARGET_SYMBOL, isSandbox } from './target.js';
import type { AI, AIOptions, AppAI, SandboxTarget } from './types.js';

const handlesByOwner = new WeakMap<Sandbox | FirebaseApp, Map<string, AI>>();
const brokersBySandbox = new WeakMap<Sandbox, AiBroker>();
/** The `engine` option the sandbox's broker was actually built with (for the ignored-options warning). */
const brokerEngineBySandbox = new WeakMap<Sandbox, EngineConfig | AnswerEngine | undefined>();
const warnedIgnoredEngineFor = new WeakSet<Sandbox>();

function isCustomEngine(value: EngineConfig | AnswerEngine): value is AnswerEngine {
  return typeof (value as AnswerEngine).generateContent === 'function';
}

/**
 * Structural difference, not identity: a fresh `{ kind: 'scripted' }` object
 * literal on every call must NOT warn just because it is a new reference. A
 * custom {@link AnswerEngine} (has functions) only ever compares by identity.
 */
function engineOptionsDiffer(
  a: EngineConfig | AnswerEngine,
  b: EngineConfig | AnswerEngine | undefined,
): boolean {
  if (a === b) return false;
  if (b === undefined) return true;
  if (isCustomEngine(a) || isCustomEngine(b)) return true;
  try {
    return JSON.stringify(a) !== JSON.stringify(b);
  } catch (_err) {
    return true;
  }
}

function warnIgnoredEngineOnce(sandbox: Sandbox): void {
  if (warnedIgnoredEngineFor.has(sandbox)) return;
  warnedIgnoredEngineFor.add(sandbox);
  console.warn(
    "[pyric/ai] getAI() already resolved this sandbox's engine on an earlier call; this call's engine option is ignored.\n" +
      "Configure the engine on the sandbox's first getAI() call instead.",
  );
}

function describeBackend(backend: Backend): { key: string } {
  if (backend.backendType === BackendType.GOOGLE_AI) {
    return { key: 'googleai' };
  }
  if (backend.backendType === BackendType.AGENT_PLATFORM) {
    const rawLocation = (backend as { readonly location?: string }).location;
    const location = rawLocation ? rawLocation : 'global';
    return { key: `agentplatform/${location}` };
  }
  throw new AIError(AIErrorCode.ERROR, `Invalid backend: ${JSON.stringify(backend.backendType)}`);
}

function cachedHandles(owner: Sandbox | FirebaseApp): Map<string, AI> {
  let handles = handlesByOwner.get(owner);
  if (!handles) {
    handles = new Map();
    handlesByOwner.set(owner, handles);
  }
  return handles;
}

/**
 * Construct a sandbox-backed {@link AI} handle:
 *   - `getAI()` uses the default app initialized through package resolution.
 *   - `getAI(sandbox, options?)` answers through the sandbox engine.
 *   - `getAI(app, options?)` preserves `ai.app === app`.
 *
 * Repeat calls for the same owner and backend return a stable handle; each call
 * updates `handle.options` (`useLimitedUseAppCheckTokens`) as `@firebase/ai`
 * does, while the sandbox's `engine` stays first-call-wins (`console.warn`s
 * once per sandbox when a later call passes a structurally different engine).
 */
export function getAI(sandbox: Sandbox, options?: AIOptions): AI;
export function getAI(app?: FirebaseApp, options?: AIOptions): AppAI;
export function getAI(target?: Sandbox | FirebaseApp, options?: AIOptions): AI {
  if (target === undefined) {
    return getAI(defaultClientApp() as FirebaseApp, options);
  }
  const appRuntime = resolveClientAppIncludingDeleted(target);
  if (appRuntime) {
    return sandboxAI(appRuntime.sandbox, options, target as FirebaseApp);
  }
  if (isSandbox(target)) {
    return sandboxAI(target, options);
  }
  throw new TypeError(
    'pyric/ai is a sandbox-only mirror. Package resolution must leave firebase/ai unchanged for production; activate pyric sandbox or @pyric/cli/register before importing to select the sandbox.',
  );
}

function resolveInstanceOptions(options: AIOptions | undefined): AIOptions {
  const useLimitedUse = options?.useLimitedUseAppCheckTokens === true;
  return { useLimitedUseAppCheckTokens: useLimitedUse };
}

function registerScriptedPersistence(sandbox: Sandbox, broker: AiBroker): void {
  const engine = broker.engine;
  if (!(engine instanceof ScriptedEngine)) return;
  if (typeof sandbox.registerPersistableService !== 'function') return;
  sandbox.registerPersistableService('ai', {
    snapshot: () => engine.snapshot(),
    restore: (data) => engine.restore(data),
    reset: () => engine.reset(),
    subscribe: (listener) => engine.onChange(listener),
  });
}

function sandboxAI(sandbox: Sandbox, options?: AIOptions, app?: FirebaseApp): AI {
  const backend = options?.backend ?? new GoogleAIBackend();
  const { key } = describeBackend(backend);
  const handles = cachedHandles(app ?? sandbox);
  const existing = handles.get(key);
  if (existing) {
    if (options?.engine !== undefined && engineOptionsDiffer(options.engine, brokerEngineBySandbox.get(sandbox))) {
      warnIgnoredEngineOnce(sandbox);
    }
    existing.options = resolveInstanceOptions(options);
    return existing;
  }

  let broker = brokersBySandbox.get(sandbox);
  if (!broker) {
    broker = new AiBroker({ engine: options?.engine, sandbox, validateModels: true });
    brokersBySandbox.set(sandbox, broker);
    brokerEngineBySandbox.set(sandbox, options?.engine);
    registerScriptedPersistence(sandbox, broker);
  }
  const handle = sandboxHandle(sandbox, broker, options, app);
  handles.set(key, handle);
  return handle;
}

/**
 * Return the sandbox's AI handle only when a broker has already been resolved
 * for `sandbox`, without creating or caching a default `scripted` broker.
 */
export function getExistingSandboxAI(sandbox: Sandbox): AI | undefined {
  if (!brokersBySandbox.has(sandbox)) return undefined;
  return getAI(sandbox);
}

/**
 * Return an existing `ScriptedEngine` for `sandbox`, or `undefined` when no
 * broker exists yet or the sandbox runs a non-scripted engine.
 */
export function getExistingScriptedAiEngine(sandbox: Sandbox): ScriptedEngine | undefined {
  const broker = brokersBySandbox.get(sandbox);
  if (broker === undefined || !(broker.engine instanceof ScriptedEngine)) return undefined;
  return broker.engine;
}

/**
 * Ensure `sandbox` has a `ScriptedEngine` broker (quietly suppressing the
 * construction info line when hydrating from a snapshot/branch). Throws if
 * `sandbox` is already bound to a non-scripted engine (`gemini` / `openai` / custom).
 */
export function getOrCreateScriptedAiEngine(sandbox: Sandbox): ScriptedEngine {
  const existing = brokersBySandbox.get(sandbox);
  if (existing !== undefined) {
    if (existing.engine instanceof ScriptedEngine) return existing.engine;
    throw new AIError(
      AIErrorCode.UNSUPPORTED,
      `Cannot apply scripted AI state onto a sandbox configured with the '${existing.describeStatus().engine}' engine.`,
    );
  }
  const originalInfo = console.info;
  console.info = () => {};
  try {
    getAI(sandbox);
  } finally {
    console.info = originalInfo;
  }
  const created = brokersBySandbox.get(sandbox);
  if (created === undefined || !(created.engine instanceof ScriptedEngine)) {
    throw new AIError(AIErrorCode.UNSUPPORTED, 'Failed to initialize scripted AI engine on sandbox.');
  }
  return created.engine;
}

/**
 * Host-only configuration lifecycle: a new handle binds a new broker to the
 * SAME sandbox. Existing handles and in-flight requests keep their broker.
 * Does not alter getAI's per-owner cache or first-configuration-wins contract.
 */
export function createConfiguredSandboxAI(sandbox: Sandbox, options: AIOptions): AI {
  const supplied = options.engine;
  let engine = supplied;
  const isOpenAiConfig = supplied !== undefined && !isCustomEngine(supplied) && supplied.kind === 'openai';
  if (isOpenAiConfig) {
    engine = { ...supplied, modelMap: { ...supplied.modelMap } };
  }
  return sandboxHandle(sandbox, new AiBroker({ sandbox, engine, validateModels: true }), { ...options, engine });
}

function sandboxHandle(sandbox: Sandbox, broker: AiBroker, options?: AIOptions, app?: FirebaseApp): AI {
  const backend = options?.backend ?? new GoogleAIBackend();
  const resolvedOptions = resolveInstanceOptions(options);
  const handle: AI = {
    backend,
    options: resolvedOptions,
  };
  if (app !== undefined) {
    handle.app = app;
  }
  let appRuntime: ReturnType<typeof resolveClientAppIncludingDeleted>;
  if (app !== undefined) {
    appRuntime = resolveClientAppIncludingDeleted(app);
  }
  const target: SandboxTarget = {
    kind: 'sandbox',
    backend,
    sandbox,
    broker,
    resolveLimitedUse: () => handle.options?.useLimitedUseAppCheckTokens === true,
  };
  if (appRuntime !== undefined) {
    target.assertAlive = () => appRuntime.assertAlive();
  }
  if (app !== undefined) {
    target.app = app;
    // Resolve App Check lazily at request time, matching @firebase/ai@3.2.0 (firebase@13.5.0).
    target.appCheck = appCheckAttachmentFor(app, resolvedOptions.useLimitedUseAppCheckTokens === true);
  }
  Object.defineProperty(handle, TARGET_SYMBOL, { value: target, enumerable: false });
  return handle;
}
