/**
 * The in-process activation the Vite plugin installs for server-rendered
 * modules (#1123).
 *
 * Under `vite dev` the plugin routes `firebase/*` and `firebase-admin/*` in
 * server-rendered modules to the same modules a `node --import
 * @pyric/cli/register` process gets under `PYRIC_SANDBOX=remote` (#1082): the
 * Node client and `pyric-admin`. Those find their host through the process's
 * activation. A dev server process has no `PYRIC_SANDBOX`, so it installs one
 * here: the host is this dev server's own HTTP server, dialed over loopback
 * as any other Node client dials it, so its calls take the host's sessions,
 * rules, ordering and Studio activity.
 *
 * A SharedWorker dev server installs the same activation. Its `init.json`
 * says it is not the Node host, so each client call fails with the refusal
 * below, and `firebase-admin` refuses at its first call without dialing.
 *
 * One activation serves the process. A Vite restart builds the next server
 * before closing the old one, so the newest server is the one in force, and
 * closing a replaced server changes nothing. Closing the server in force
 * removes the activation, and the Node client stops holding the process, so
 * a process that created the server through Vite's API can end on its own.
 *
 * `firebase-admin`'s app lives as long as the process (its registry is
 * process-wide, as firebase-admin's is), so it gets one connection handle for
 * the process, which dials the server in force at each connect. Closing a
 * server leaves the handle open: an idle handle holds nothing, and the next
 * dev server this process creates is reached by the same app.
 *
 * A dev server that serves HTTPS (`server.https`, often a self-signed
 * certificate) is dialed over https and wss. Those dials trust the server's
 * own certificate, read from `server.https.cert`, and only for its origin
 * (`../remote/loopback-tls.ts`); the process's TLS verification is otherwise
 * untouched. A server whose certificate cannot be read that way is refused,
 * naming HTTPS.
 */
import { existsSync, realpathSync } from 'node:fs';
import Module from 'node:module';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ViteDevServer } from 'vite';
import { FirebaseError } from 'pyric/app';
import type { Sandbox } from 'pyric/sandbox';
import {
  clearProcessActivation,
  installProcessActivation,
  type HostTrust,
  type ProcessActivation,
} from 'pyric/sandbox/internal';
import { normalizeAdvertisedMaxFrameBytes } from '../bridge/frame-limits.js';
import { liveAppDirs } from '../register/live-package.js';
import {
  connectRemoteSandbox,
  createLazyRemoteSandbox,
  createRemoteSandboxHandle,
  type LazyRemoteSandbox,
  type RemoteSandboxChannel,
} from '../remote/index.js';
import { honorsCertificatePin, hostTrustFromTlsServer, isTrustedOrigin } from '../remote/loopback-tls.js';
import { resolveAiMode, type AiMode } from './firebase-module-swap.js';
import { inProcessSessionTokenForUrl } from './local-session-token.js';
import { servesHttps } from './vite-https.js';
import { httpOriginOf } from './worker/client/http-origin.js';
import { VITE_SSR_ISSUE_URL } from './vite-ssr-routing.js';
import {
  clearMainViteSsrActivation,
  publishMainViteSsrActivation,
  type WorkerHostSnapshot,
} from './vite-ssr-worker-activation.js';

const LABEL = "the Vite dev server's server-rendered modules";

/** The seam with pyric-admin's App Check mirror: firebase-admin's verifier for tokens from Firebase (#1552, #1561). */
const APP_CHECK_FIREBASE_VERIFIER = Symbol.for('pyric.admin.appCheck.firebaseVerifier');

/** Process-stop state installed by `acquireViteProcessStop` (`vite-process-stop.ts`), read to resolve Vite's active AI mode. */
const VITE_PROCESS_STOP = Symbol.for('pyric.viteProcessStop');

type AppCheckFirebaseVerifier = (token: string, projectId: string) => Promise<unknown>;

interface ActiveProcessStopLease {
  readonly kind?: unknown;
  readonly getAiMode?: unknown;
}

interface ServerInForce {
  readonly generationId: number;
  readonly server: ViteDevServer;
  readonly hosted: boolean;
  /** Its certificate's trust, read once it listens over HTTPS. */
  trust?: HostTrust;
  /** Lazy remote sandbox bound specifically to this server generation. */
  sandbox?: LazyRemoteSandbox;
  /** Whether this runtime checks the certificate pin (Node does, Bun does not). */
  readonly honorsPin: boolean;
  /** Configured maximum bridge frame size (bytes) for this server generation, when set. */
  readonly maxFrameBytes?: number;
}

let inForce: ServerInForce | undefined;
let adminSandbox: LazyRemoteSandbox | undefined;
let installedAppCheckVerifier: AppCheckFirebaseVerifier | undefined;

function activeViteProcessStopAiMode(): AiMode | undefined {
  const state = (globalThis as Record<symbol, unknown>)[VITE_PROCESS_STOP];
  if (state === null || typeof state !== 'object') return undefined;
  const leases = (state as { leases?: unknown }).leases;
  if (!Array.isArray(leases) || leases.length === 0) return undefined;
  const active = leases[leases.length - 1] as ActiveProcessStopLease | undefined;
  if (active === null || typeof active !== 'object') return undefined;
  if (active.kind === 'live') return 'sandbox';
  if (active.kind === 'sandbox' && typeof active.getAiMode === 'function') {
    const mode = (active.getAiMode as () => unknown)();
    if (mode === 'production' || mode === 'sandbox') {
      return mode;
    }
  }
  return undefined;
}

function resolveSsrAiMode(
  env: Record<string, string | undefined>,
  explicitAiMode: AiMode | undefined,
): AiMode {
  if (explicitAiMode !== undefined) return explicitAiMode;
  if (env === process.env) {
    const leaseMode = activeViteProcessStopAiMode();
    if (leaseMode !== undefined) return leaseMode;
  }
  return resolveAiMode(undefined, env);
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

function findAdminJoseUrl(projectRoot: string | undefined): string | null {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const addDir = (dir: string | undefined): void => {
    if (dir === undefined || dir.length === 0 || seen.has(dir)) return;
    seen.add(dir);
    dirs.push(dir);
  };
  addDir(projectRoot);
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
      if (err instanceof Error) continue;
      throw err;
    }
  }
  return null;
}

function clearAppCheckVerifier(): void {
  const activeVerifier = installedAppCheckVerifier;
  if (activeVerifier === undefined) return;
  const holder = globalThis as Record<symbol, unknown>;
  if (holder[APP_CHECK_FIREBASE_VERIFIER] === activeVerifier) {
    delete holder[APP_CHECK_FIREBASE_VERIFIER];
  }
  installedAppCheckVerifier = undefined;
}

/**
 * Production AI mode only: install firebase-admin's App Check verifier behind
 * `pyric.admin.appCheck.firebaseVerifier` for standalone `vite dev` SSR and
 * server routes, matching `@pyric/cli/register` (#1552, #1561). Sandbox AI mode
 * installs nothing and clears any verifier left by a replaced production server.
 */
function syncAppCheckVerifier(aiMode: AiMode, projectRoot: string | undefined): void {
  if (aiMode !== 'production') {
    clearAppCheckVerifier();
    return;
  }
  let joseWarmed = false;
  const verifier: AppCheckFirebaseVerifier = async (token: string, projectId: string) => {
    if (!joseWarmed) {
      const joseUrl = findAdminJoseUrl(projectRoot);
      if (joseUrl !== null) {
        try {
          await import(joseUrl);
          joseWarmed = true;
        } catch (err) {
          if (!(err instanceof Error)) throw err;
        }
      }
    }
    const bridge = await import('../register/app-bridge-admin-app-check.js');
    return bridge.verifyFirebaseAppCheckToken(token, projectId);
  };
  (globalThis as Record<symbol, unknown>)[APP_CHECK_FIREBASE_VERIFIER] = verifier;
  installedAppCheckVerifier = verifier;
}

/** The refusal server-rendered calls get from a dev server that does not host the sandbox. */
export function viteSsrRefusal(detail?: string): FirebaseError {
  const reason = detail === undefined ? '' : ` (${detail})`;
  return new FirebaseError(
    'failed-precondition',
    'pyric: firebase/* and firebase-admin/* in server-rendered modules reach the sandbox only when the ' +
      'Vite dev server hosts it: use pyric({ hosted: true }). This dev server runs the sandbox in the ' +
      `browser (SharedWorker), which server code cannot reach${reason}. See ${VITE_SSR_ISSUE_URL}.`,
  );
}

/** The refusal for an HTTPS dev server whose certificate the loopback dial cannot trust. */
export function httpsCertificateRefusal(): FirebaseError {
  return new FirebaseError(
    'failed-precondition',
    'pyric: this Vite dev server serves HTTPS, and server-rendered modules reach it over loopback trusting only ' +
      'its own certificate, which pyric reads from server.https.cert: PEM text, or the path of a PEM file. ' +
      'pyric found no certificate it could read there (a pfx bundle, a file that cannot be read, a malformed ' +
      `certificate): set server.https.cert to a PEM certificate, or serve HTTP. See ${VITE_SSR_ISSUE_URL}.`,
  );
}

/** The refusal for an HTTPS dev server under a runtime that does not check the certificate pin. */
export function httpsUnderBunRefusal(): FirebaseError {
  return new FirebaseError(
    'failed-precondition',
    'pyric: this Vite dev server serves HTTPS under Bun, and server-rendered modules reach it over loopback ' +
      "pinned to its own certificate, a check Bun's TLS does not run. Run the dev server under Node, or serve HTTP. " +
      `See ${VITE_SSR_ISSUE_URL}.`,
  );
}

/** The url a Node client on this machine dials for a server bound to `address`. */
export function loopbackBase(address: AddressInfo, secure = false): string {
  const scheme = secure ? 'https' : 'http';
  const isWildcard = address.address === '0.0.0.0' || address.address === '::';
  const isIpv6 = address.family === 'IPv6' || (address.family as unknown) === 6;
  if (isWildcard) return `${scheme}://127.0.0.1:${address.port}`;
  const host = isIpv6 ? `[${address.address}]` : address.address;
  return `${scheme}://${host}:${address.port}`;
}

function listeningBase(server: ViteDevServer): Promise<string> {
  const http = server.httpServer;
  if (!http) return Promise.reject(new Error('pyric: the Vite dev server has no HTTP server (middleware mode).'));
  const base = (): string => loopbackBase(http.address() as AddressInfo, servesHttps(server));
  if (http.listening) return Promise.resolve(base());
  return new Promise((resolve) => http.once('listening', () => resolve(base())));
}

/** The trust for the server in force once it listens: null for HTTP, a refusal for HTTPS it cannot trust. */
async function trustFor(current: ServerInForce): Promise<HostTrust | null> {
  const base = await listeningBase(current.server);
  const isPlainHttp = !servesHttps(current.server);
  if (isPlainHttp) return null;
  const skipsPin = !current.honorsPin;
  if (skipsPin) throw httpsUnderBunRefusal();
  current.trust ??=
    hostTrustFromTlsServer(base, current.server.httpServer, current.server.config?.server?.https) ?? undefined;
  const trust = current.trust;
  if (trust === undefined) throw httpsCertificateRefusal();
  return trust;
}

async function currentHost(): Promise<string> {
  const current = inForce;
  if (current === undefined) throw new Error('pyric: the Vite dev server has closed.');
  await trustFor(current);
  return listeningBase(current.server);
}

function hostTrust(url: string): HostTrust | undefined {
  const trust = inForce?.trust;
  const isCovered = trust !== undefined && isTrustedOrigin(trust, url);
  return isCovered ? trust : undefined;
}

function hostMaxFrameBytes(url: string): number | undefined {
  const current = inForce;
  if (current?.maxFrameBytes === undefined) return undefined;
  const http = current.server.httpServer;
  if (!http || !http.listening) return undefined;
  const address = http.address();
  if (address === null || typeof address !== 'object') return undefined;
  try {
    return httpOriginOf(url) === loopbackBase(address, servesHttps(current.server))
      ? current.maxFrameBytes
      : undefined;
  } catch {
    return undefined;
  }
}

function serverSandbox(current: ServerInForce | undefined): LazyRemoteSandbox {
  if (current === undefined) {
    return createLazyRemoteSandbox(() => Promise.reject(new Error('pyric: the Vite dev server has closed.')));
  }
  if (!current.hosted) {
    current.sandbox ??= createLazyRemoteSandbox(() => Promise.reject(viteSsrRefusal()));
    return current.sandbox;
  }
  current.sandbox ??= createLazyRemoteSandbox((onConnectionLost) =>
    trustFor(current)
      .then(() => listeningBase(current.server))
      .then((url) =>
        connectRemoteSandbox({
          url,
          trust: current.trust !== undefined && isTrustedOrigin(current.trust, url) ? current.trust : undefined,
          onConnectionLost,
        }),
      ),
  );
  return current.sandbox;
}

function processAdminSandbox(): Sandbox {
  if (adminSandbox !== undefined) return adminSandbox;
  const channel: RemoteSandboxChannel = {
    op(payload) {
      return serverSandbox(inForce).channel.op(payload);
    },
    byteRoute() {
      return serverSandbox(inForce).channel.byteRoute?.() ?? Promise.resolve(undefined);
    },
    subscribe(sub, onSnap, onError) {
      return serverSandbox(inForce).channel.subscribe(sub, onSnap, onError);
    },
  };
  const handle = createRemoteSandboxHandle({
    channel,
    serveUrl: '<pyric sandbox url (pending discovery)>',
    close() {
      inForce?.sandbox?.close();
      if (inForce !== undefined) {
        inForce.sandbox = undefined;
      }
    },
  }) as LazyRemoteSandbox;
  Object.defineProperty(handle, 'ready', {
    get: (): Promise<void> => serverSandbox(inForce).ready,
    enumerable: true,
    configurable: true,
  });
  adminSandbox = handle;
  return handle;
}

const activation: ProcessActivation = {
  label: LABEL,
  host: currentHost,
  offHostError: (detail) => viteSsrRefusal(detail),
  adminSandbox: () => processAdminSandbox(),
  hostTrust,
  maxFrameBytes: hostMaxFrameBytes,
};

export interface ViteSsrActivation {
  close(): void;
}

/**
 * Activates this process for `server`'s server-rendered modules, unless
 * `PYRIC_SANDBOX` already activates it (`pyric sandbox -- vite`), whose host
 * those modules then reach as any registered process's do.
 */
async function currentWorkerSnapshot(): Promise<WorkerHostSnapshot> {
  const current = inForce;
  if (current === undefined) {
    return { status: 'closed' };
  }
  const trust = await trustFor(current);
  const url = await listeningBase(current.server);
  if (inForce !== current && inForce !== undefined) {
    return currentWorkerSnapshot();
  }
  if (inForce === undefined) {
    return { status: 'closed' };
  }
  const sessionToken = inProcessSessionTokenForUrl(url);
  return {
    status: 'ready',
    generationId: current.generationId,
    hosted: current.hosted,
    url,
    trust: trust ?? undefined,
    sessionToken,
    ...(current.maxFrameBytes !== undefined ? { maxFrameBytes: current.maxFrameBytes } : {}),
  };
}

export function attachViteSsrActivation(
  server: ViteDevServer,
  hosted: boolean,
  env: Record<string, string | undefined> = process.env,
  runtime: { honorsCertificatePin?: () => boolean; aiMode?: AiMode; maxFrameBytes?: number } = {},
): ViteSsrActivation {
  const isActivatedFromOutside = (env.PYRIC_SANDBOX ?? '').trim().length > 0;
  if (isActivatedFromOutside) return { close: () => {} };
  const aiMode = resolveSsrAiMode(env, runtime.aiMode);
  const projectRoot = server.config?.root;
  const generationId = publishMainViteSsrActivation(hosted, currentWorkerSnapshot);
  const attached: ServerInForce = {
    generationId,
    server,
    hosted,
    honorsPin: (runtime.honorsCertificatePin ?? honorsCertificatePin)(),
    maxFrameBytes: normalizeAdvertisedMaxFrameBytes(runtime.maxFrameBytes),
  };
  const previous = inForce;
  inForce = attached;
  if (previous !== undefined && previous !== attached) {
    previous.sandbox?.close();
    previous.sandbox = undefined;
  }
  syncAppCheckVerifier(aiMode, projectRoot);
  installProcessActivation(activation);
  return {
    close() {
      attached.sandbox?.close();
      attached.sandbox = undefined;
      const isReplaced = inForce !== attached;
      if (isReplaced) return;
      inForce = undefined;
      clearAppCheckVerifier();
      clearMainViteSsrActivation(attached.generationId);
      clearProcessActivation(activation);
    },
  };
}
