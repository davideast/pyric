/**
 * The client SDK bootstrap for a Node process `@pyric/cli/register` activated
 * against a remote host (#1082).
 *
 * Under `PYRIC_SANDBOX=remote`, `remote:<url>`, `1` or `true`, the register
 * mapping resolves `firebase/app`, `firebase/database`, `firebase/firestore`,
 * `firebase/auth` and `firebase/storage` to the modules beside this one. Each
 * imports this module first, so before any served entry evaluates:
 *
 * - the host is resolved as `remoteSandbox()` resolves it for `pyric-admin`
 *   (`PYRIC_SANDBOX_INSTANCE`, the stale-url check, `.pyric/serve.json`), at
 *   the first call that needs it, and again after the connection is lost;
 * - the served entries get a Node runtime origin: `init.json` and the socket
 *   on that host, the `ws` realm (`./node-realm.ts`), and the refusal every
 *   call gets when the host is not the Node host;
 * - the app registry is bound to a refusal instead of a sandbox, so a service
 *   with no path to the host (`firebase/ai`, `firebase/messaging`) fails at its
 *   first call and nothing falls back to an in-process sandbox.
 *
 * A host running in this process (the Vite plugin's dev server, #1123)
 * installs an in-process activation instead of `PYRIC_SANDBOX`; when the
 * variable is unset, the host, the off-host error and the refusal come from
 * that activation, read at each use so a restarted dev server's replaces the old.
 *
 * Nothing here sets or reads `location`, `window` or `document`.
 */
import { bindAppRegistryRefusal, clientSdkRefusal, clientSdkRefusalFor } from 'pyric/app/internal';
import {
  onProcessActivationEnd,
  parsePyricSandbox,
  processActivation,
  type ProcessActivation,
} from 'pyric/sandbox/internal';
import { installNodeRuntimeOrigin } from '../../serve/entries/runtime-origin.js';
import {
  discoverHttpsPointer,
  probeHttpsHostUrl,
  resolveLoopbackTlsTrustForTarget,
  resolveSessionTokenForTarget,
} from '../../serve/local-session-token.js';
import { normalizeAdvertisedMaxFrameBytes } from '../../bridge/frame-limits.js';
import { honorsCertificatePin } from '../../remote/loopback-tls.js';
import { discoverProjectPointer, resolveRemoteHost } from '../../remote/resolve-host.js';
import { versionSkewGuidance } from '../../remote/version-skew.js';
import { createNodeSocketRealm } from './node-realm.js';
import { offHostRefusal } from './off-host-refusal.js';

/** The in-process activation, when `PYRIC_SANDBOX` does not activate this process. */
function inProcessActivation(): ProcessActivation | undefined {
  const setting = process.env.PYRIC_SANDBOX ?? '';
  const isEnvUnset = setting.trim().length === 0;
  return isEnvUnset ? processActivation() : undefined;
}

const hostMaxFrameBytes = new Map<string, number>();

function hostKeyOf(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).host;
  } catch {
    return null;
  }
}

function rememberMaxFrameBytes(rawUrl: string, value: unknown): void {
  const key = hostKeyOf(rawUrl);
  const limit = normalizeAdvertisedMaxFrameBytes(value);
  if (key !== null && limit !== undefined) hostMaxFrameBytes.set(key, limit);
}

function resolveHost(): Promise<string> {
  const activation = parsePyricSandbox(process.env.PYRIC_SANDBOX);
  const configuredUrl = activation.mode === 'remote' ? activation.url : undefined;
  const cwd = process.env.PYRIC_LIVE_PROJECT_ROOT || process.cwd();
  return resolveRemoteHost({
    cwd,
    configuredUrl,
    instanceId: process.env.PYRIC_SANDBOX_INSTANCE,
    discover: async (dir) => (await discoverHttpsPointer(dir)) ?? (await discoverProjectPointer(dir)),
    probe: configuredUrl?.startsWith('https://')
      ? (url) => probeHttpsHostUrl(url, cwd)
      : undefined,
  }).then(({ wsBase, maxFrameBytes }) => {
    rememberMaxFrameBytes(wsBase, maxFrameBytes);
    return wsBase;
  });
}

let skewReported = false;

function reportVersionSkew(serveVersion: unknown): void {
  if (skewReported) return;
  const guidance = versionSkewGuidance(serveVersion, 'Restart pyric sandbox and rerun this process.');
  if (guidance === null) return;
  skewReported = true;
  process.stderr.write(`pyric: ${guidance}\n`);
}

let host: Promise<string> | undefined;

/**
 * Resolves the host at the first call that needs it, and keeps the answer
 * once one is found. A failed discovery is not kept: a process started before
 * its host finds it at a later call, as firebase-admin does. An in-process
 * activation is asked each time: it answers from the dev server in force.
 */
function hostOnce(): Promise<string> {
  const inProcess = inProcessActivation();
  if (inProcess !== undefined) return inProcess.host();
  if (host === undefined) {
    const discovery = resolveHost();
    host = discovery;
    // Each call hears a discovery failure through init.json; this is not one more.
    discovery.catch(() => {
      const isLatest = host === discovery;
      if (isLatest) host = undefined;
    });
  }
  return host;
}

/** A lost connection resolves the host again at the next call; a host that moved is found where it now runs. */
function forgetHost(): void {
  host = undefined;
  hostMaxFrameBytes.clear();
}

const socketRealm = createNodeSocketRealm({
  onAttached: ack => reportVersionSkew(ack.serveVersion),
  trust: url =>
    inProcessActivation()?.hostTrust?.(url) ??
    (honorsCertificatePin()
      ? resolveLoopbackTlsTrustForTarget({
          url,
          cwd: process.env.PYRIC_LIVE_PROJECT_ROOT || process.cwd(),
        })
      : undefined),
  sessionToken: url => resolveSessionTokenForTarget({
    url,
    cwd: process.env.PYRIC_LIVE_PROJECT_ROOT || process.cwd(),
    env: process.env,
  }),
  maxFrameBytes: url => {
    const inProcessLimit = normalizeAdvertisedMaxFrameBytes(inProcessActivation()?.maxFrameBytes?.(url));
    if (inProcessLimit !== undefined) return inProcessLimit;
    const key = hostKeyOf(url);
    return key === null ? undefined : hostMaxFrameBytes.get(key);
  },
});
// The in-process host ended for good (its dev server closed): let the process go.
onProcessActivationEnd(() => socketRealm.releaseAll());

installNodeRuntimeOrigin({
  realm: 'node',
  host: hostOnce,
  forgetHost,
  socketRealm,
  offHostError: (detail) => inProcessActivation()?.offHostError(detail) ?? offHostRefusal(detail),
});

const setting = process.env.PYRIC_SANDBOX ?? '';
bindAppRegistryRefusal(() => {
  const inProcess = inProcessActivation();
  return inProcess === undefined ? clientSdkRefusal(setting) : clientSdkRefusalFor(inProcess.label);
});
