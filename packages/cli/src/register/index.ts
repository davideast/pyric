/**
 * `@pyric/cli/register` -- the Node substitution seam (adoption layer 2).
 *
 * Loaded via `node --import @pyric/cli/register` (which `pyric sandbox`
 * injects through NODE_OPTIONS), it makes the user's UNCHANGED `firebase-admin`
 * and served `firebase/*` imports resolve to `pyric-admin` and `pyric`,
 * and installs the sandbox-factory global that `pyric-admin`'s ambient
 * `initializeApp()` consumes.
 *
 * ACTIVATOR, NOT LOCATOR (adoption-experience design): activation is purely
 * the `PYRIC_SANDBOX` env var injected at invocation -- never file presence,
 * never app code. Without it this module is INERT (import it freely; nothing
 * happens). Under `NODE_ENV=production` it REFUSES with one stderr line
 * unless `PYRIC_SANDBOX_FORCE=1`. On activation it logs one stderr line.
 *
 * Hooks API: `module.registerHooks` (sync, Node >= 22.15) intercepts BOTH
 * `require()` and `import`. Non-Node runtimes (`bun --preload`, `deno`) throw
 * `PYRIC_UNSUPPORTED_RUNTIME`, and older Node versions without
 * `module.registerHooks` throw `PYRIC_UNSUPPORTED_NODE_VERSION` rather than
 * running with unswapped imports (ADR 0023, #1624).
 *
 * Swap or stop (ADR 0022, ADR 0023, `./swap-or-stop.js`): an import that
 * resolves into the real `firebase-admin`, or into the real client SDK where
 * the swap table didn't choose it (including unserved `firebase/*` subpaths),
 * throws `PYRIC_REAL_SDK_STOPPED` before the file loads.
 *
 * On activation it wraps `worker_threads.Worker` (`./worker-guard.js`) so
 * every worker thread loads this module as well, including those Node starts
 * without preloads, and gets the swap and the stop. It also wraps
 * `child_process` (`./child-process-guard.js`), so every child process starts
 * with this module in its `NODE_OPTIONS` and in this process's sandbox.
 *
 * Its HTTP servers answer a loopback process-health request on
 * `/__pyric/health` as a sandbox process (`./process-health.js`), unless
 * `PYRIC_PROCESS_HEALTH=off`.
 *
 * Finally it emits the HANDSHAKE BEACON (`./beacon.js`): a fire-and-forget
 * `POST /__pyric/beacon` when the activator carries a bridge URL, plus a
 * stderr line when the developer asked for detail. That is how `pyric sandbox`
 * learns that interception actually reached this child rather than assuming
 * it did.
 */
import Module from 'node:module';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonicalFirebaseSpecifier } from './mapping.js';
import { isLiveRegisterActive, isRegisterActive, markRegisterActive } from './activation.js';
import {
  createFirebaseSpecifierResolver,
  errorCodeOf,
  isMissingResolutionCode,
  type SyncResolve,
  type SyncResolveContext,
  type SyncResolveResult,
} from './mapped-resolve.js';
import {
  createStopReporter,
  isImportCondition,
  isUnservedFirebaseImport,
  stopFor,
  unservedFirebaseSubpathStop,
} from './swap-or-stop.js';
import { warnDeprecatedGuardEnvOnce } from './deprecated-guard-env.js';
import { requireNodeRuntime, requireRegisterHooks } from './node-version-stop.js';
import { emitBeacon } from './beacon.js';
import { installWorkerGuard } from './worker-guard.js';
import { installChildProcessGuard, pinInheritedVariables } from './child-process-guard.js';
import { installRemotePeerMark } from './remote-peer-mark.js';
import { installProcessHealth, sandboxHost } from './process-health.js';
import { installStorageFetchIntercept } from './storage-fetch.js';
import { liveAppDirs } from './live-package.js';
import type { remoteSandbox as remoteSandboxFn } from '../remote/lazy.js';
import { resolveAiMode, type AiMode } from '../serve/firebase-module-swap.js';

let cachedRemoteSandbox: typeof remoteSandboxFn | undefined;
function loadRemoteSandbox(): typeof remoteSandboxFn {
  if (cachedRemoteSandbox === undefined) {
    const mod = Module.createRequire(import.meta.url)('../remote/lazy.js') as {
      remoteSandbox: typeof remoteSandboxFn;
    };
    cachedRemoteSandbox = mod.remoteSandbox;
  }
  return cachedRemoteSandbox;
}

/** The shared seam with pyric-admin's ambient init: a synchronous factory
 *  returning the lazy branded handle. `Symbol.for` so both packages agree
 *  without importing each other's types. */
const SANDBOX_FACTORY = Symbol.for('pyric.remote.sandboxFactory');

/** The seam with pyric-admin's App Check mirror: firebase-admin's verifier for tokens from Firebase (#1552). */
const APP_CHECK_FIREBASE_VERIFIER = Symbol.for('pyric.admin.appCheck.firebaseVerifier');

/** `module.registerHooks` landed in Node 22.15 / 23.5 -- feature-detect
 *  (typed locally: the repo's ambient node types predate it). */
const moduleApi = Module as unknown as {
  registerHooks?: (hooks: { resolve: SyncResolve }) => void;
};

/**
 * Host-binding and launcher variables pinned alongside `PYRIC_SANDBOX` when
 * `@pyric/cli/register` activates, matching `PROTECTED_LAUNCHER_ENV_KEYS`.
 */
const PINNED_SANDBOX_OPTIONAL_KEYS = [
  'PYRIC_SANDBOX_INSTANCE',
  'PYRIC_BEACON_TOKEN',
  'PYRIC_SESSION_TOKEN',
  'PYRIC_WORKER_INIT',
  'PYRIC_WORKER_INIT_HOST',
] as const;

function buildPinnedSandboxEnv(
  activatedSandbox: string,
  activatedAiMode: AiMode,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const passThrough = activatedAiMode === 'production' && env.PYRIC_AI_PASSTHROUGH === '1';
  const pinned: Record<string, string> = {
    PYRIC_SANDBOX: activatedSandbox,
    PYRIC_AI_MODE: activatedAiMode,
    PYRIC_AI_PASSTHROUGH: passThrough ? '1' : '',
  };
  for (const key of PINNED_SANDBOX_OPTIONAL_KEYS) {
    const value = env[key];
    if (value !== undefined && value !== '') {
      pinned[key] = value;
    }
  }
  return pinned;
}

const CLI_PACKAGE_ROOT_URL = new URL('../../', import.meta.url).href;

/**
 * Swap or stop (ADR 0022): a resolve that lands in the real `firebase-admin`,
 * or in the real client SDK where the swap table didn't choose it, throws
 * before the file loads, and the stop is written to stderr once per file.
 */
function withSwapOrStop(resolve: SyncResolve, activatedAiMode: AiMode): SyncResolve {
  const report = createStopReporter((line) => void process.stderr.write(line));
  const allowedUrls = new Set<string>();
  return (specifier, context, nextResolve) => {
    // Capture caller context before resolve(): Node's customization_hooks
    // mutates context in place when nextResolve receives a replacement parentURL.
    const importer = context.parentURL;
    const isEsmImport = isImportCondition(context.conditions);
    const canonical = canonicalFirebaseSpecifier(specifier);
    const effectiveSpecifier = canonical ?? specifier;
    let result: SyncResolveResult;
    try {
      result = resolve(specifier, context, nextResolve);
    } catch (err) {
      if (isMissingResolutionCode(errorCodeOf(err)) && isUnservedFirebaseImport(effectiveSpecifier)) {
        const unservedStop = unservedFirebaseSubpathStop(specifier, importer, effectiveSpecifier);
        report(unservedStop);
        throw unservedStop;
      }
      throw err;
    }
    const stop = stopFor({
      specifier,
      canonical,
      importer,
      url: result.url,
      aiMode: activatedAiMode,
      isEsmImport,
    }, allowedUrls);
    if (stop === null) return result;
    report(stop);
    throw stop;
  };
}

function activate(activatedSandbox: string): void {
  const writeStderr = (line: string): void => {
    process.stderr.write(line);
  };
  warnDeprecatedGuardEnvOnce(process.env);
  requireNodeRuntime(
    '@pyric/cli/register',
    process.versions,
    (globalThis as { Deno?: unknown }).Deno,
    writeStderr,
  );
  const registerHooks = requireRegisterHooks(
    moduleApi.registerHooks?.bind(Module),
    '@pyric/cli/register',
    process.versions.node,
    writeStderr,
  );
  const activatedInstance = process.env.PYRIC_SANDBOX_INSTANCE;
  const activatedSessionToken = process.env.PYRIC_SESSION_TOKEN;
  const activatedAiMode = resolveAiMode(undefined, process.env);
  // Pin the sandbox activator, AI mode, and host-binding variables so mutating
  // or deleting `process.env` in the parent cannot drop sandbox enforcement or
  // switch AI mode in-process or in child processes and worker threads.
  pinInheritedVariables(buildPinnedSandboxEnv(activatedSandbox, activatedAiMode, process.env));
  // Built-ins and resolve hooks are per thread: every worker this process
  // starts loads this module too, including the kinds Node starts without
  // running preloads, so the worker gets the swap and the stop.
  installWorkerGuard(import.meta.url);
  // Child processes too (#1618): every child starts with this module in its
  // NODE_OPTIONS and with this process's PYRIC_* variables it lacks, so a
  // child of a registered process is registered whatever env it is given.
  installChildProcessGuard(import.meta.url);
  // A server in this process may forward to the host; keep its clients' peer visible.
  installRemotePeerMark();
  // Its servers say this is a sandbox process, so a proxy check can catch a live page in front of it.
  installProcessHealth(() => ({
    mode: 'sandbox',
    instanceId: activatedInstance,
    host: sandboxHost(activatedSandbox),
  }));
  // Intercept server-side GET/HEAD fetch() calls for active-project Firebase Storage URLs
  // and route them to the connected hosted sandbox byte route (opt-out via PYRIC_REGISTER_FETCH_STORAGE=0).
  installStorageFetchIntercept({
    activatedSandbox,
    activatedInstance,
    activatedSessionToken,
  });

  const appImporterUrls: string[] = [];
  registerHooks({
    resolve: withSwapOrStop(
      createFirebaseSpecifierResolver({
        getSandbox: () => activatedSandbox,
        getAiMode: () => activatedAiMode,
        appImporterUrls,
        cliPackageRootUrl: CLI_PACKAGE_ROOT_URL,
        resolveParentUrl: import.meta.url,
      }),
      activatedAiMode,
    ),
  });

  // The factory global -- exact contract shared with pyric-admin's ambient
  // init: synchronous, returns the lazy branded handle. The url comes from
  // PYRIC_SANDBOX=remote:<url> and may be stale, so it is checked against
  // this project's host. A launcher that sets the url also pins the identity
  // of the host it started, so that url holds from any working directory.
  (globalThis as Record<symbol, unknown>)[SANDBOX_FACTORY] = (opts?: { url?: string }) =>
    loadRemoteSandbox()({
      cwd: process.env.PYRIC_LIVE_PROJECT_ROOT || process.cwd(),
      configuredUrl: opts?.url,
      instanceId: activatedInstance,
    });

  installAppCheckVerifier(activatedAiMode, appImporterUrls);

  process.stderr.write(
    `@pyric/cli/register: active. firebase-admin/firebase imports now resolve to the ` +
      `pyric sandbox (PYRIC_SANDBOX=${activatedSandbox}).\n`,
  );

  // LAST: the handshake beacon, after the hooks and the factory global are all
  // in place. Its whole claim is "interception is live in this process", so it
  // must not be able to run before that is true. See `./beacon.js` for the two
  // channels and why the POST is fire-and-forget.
  emitBeacon({
    pid: process.pid,
    hooks: true,
    sandbox: activatedSandbox,
  });
}

function findRealAdminManifestFromDir(startDir: string): string | null {
  let dir = startDir;
  for (;;) {
    const candidate = join(dir, 'node_modules', 'firebase-admin', 'package.json');
    if (existsSync(candidate)) {
      try {
        return realpathSync(candidate);
      } catch (err) {
        if (err instanceof Error) return candidate;
        throw err;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function findAdminJoseUrl(appImporterUrls: readonly string[]): string | null {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const addDir = (dir: string): void => {
    if (seen.has(dir)) return;
    seen.add(dir);
    dirs.push(dir);
  };
  for (let index = appImporterUrls.length - 1; index >= 0; index -= 1) {
    const importerUrl = appImporterUrls[index];
    if (importerUrl !== undefined && importerUrl.startsWith('file:')) {
      addDir(dirname(fileURLToPath(importerUrl)));
    }
  }
  for (const appDir of liveAppDirs(process.argv[1], process.cwd())) {
    addDir(appDir);
  }
  addDir(dirname(fileURLToPath(import.meta.url)));
  for (const dir of dirs) {
    const adminManifest = findRealAdminManifestFromDir(dir);
    if (adminManifest === null) continue;
    try {
      const jwksEntry = Module.createRequire(adminManifest).resolve('jwks-rsa');
      const joseEntry = Module.createRequire(jwksEntry).resolve('jose');
      return pathToFileURL(joseEntry).href;
    } catch (err) {
      if (err instanceof Error) return null;
      throw err;
    }
  }
  return null;
}

/**
 * Production AI mode only: the page's App Check tokens come from Firebase, so
 * pyric-admin's mirror hands them to firebase-admin's own verifier (#1552).
 * The bridge, and firebase-admin with it, loads on the first such token, so a
 * server that never verifies one never loads firebase-admin. In sandbox AI
 * mode nothing is installed, and the mirror refuses such a token with a
 * message that says why.
 *
 * Pre-warms `jose` asynchronously before `firebase-admin/app-check` loads
 * `jwks-rsa` via `require()`, avoiding Node 22.15's `ERR_VM_MODULE_LINK_FAILURE`
 * when a `registerHooks({ load })` observer is also active in the process.
 */
function installAppCheckVerifier(activatedAiMode: AiMode, appImporterUrls: readonly string[]): void {
  if (activatedAiMode !== 'production') return;
  let joseWarmed = false;
  (globalThis as Record<symbol, unknown>)[APP_CHECK_FIREBASE_VERIFIER] = async (token: string, projectId: string) => {
    if (!joseWarmed) {
      const joseUrl = findAdminJoseUrl(appImporterUrls);
      if (joseUrl !== null) {
        try {
          await import(joseUrl);
          joseWarmed = true;
        } catch (err) {
          if (!(err instanceof Error)) throw err;
        }
      }
    }
    const bridge = await import('./app-bridge-admin-app-check.js');
    return bridge.verifyFirebaseAppCheckToken(token, projectId);
  };
}

/** Whether this process's firebase-admin/firebase imports are being rewritten
 *  to the pyric sandbox -- true only when `PYRIC_SANDBOX` was set (and not
 *  refused by the production guard) at the moment this module loaded. */
export let active = false;

const activatedSandbox = process.env.PYRIC_SANDBOX;
if (activatedSandbox) {
  if (isRegisterActive()) {
    active = true;
  } else if (isLiveRegisterActive()) {
    // Live mode already resolves Firebase to the installed SDK in this
    // process; a second set of hooks would send it to the sandbox instead.
    process.stderr.write(
      '@pyric/cli/register: not activating, because @pyric/live/register is active in this process. ' +
        'Start it with one of the two.\n',
    );
  } else if (process.env.NODE_ENV === 'production' && process.env.PYRIC_SANDBOX_FORCE !== '1') {
    process.stderr.write(
      '@pyric/cli/register: refusing to activate under NODE_ENV=production -- ' +
        'firebase-admin/firebase imports are NOT rewritten. ' +
        'Set PYRIC_SANDBOX_FORCE=1 to override (dev/CI only).\n',
    );
  } else {
    activate(activatedSandbox);
    active = true;
    markRegisterActive();
  }
}
// No PYRIC_SANDBOX -> inert by design: importing this module rewrites nothing.
