/**
 * The handshake beacon: register's proof that interception is live in this
 * process.
 *
 * `pyric sandbox` sets `PYRIC_SANDBOX` and appends `--import
 * @pyric/cli/register` to the child's `NODE_OPTIONS`, and then assumes the
 * rest. Every link in that chain is silently breakable by the user's own
 * command: a `bun`/`deno` runner that never evaluates Node loader hooks, a
 * script that overwrites `NODE_OPTIONS` wholesale, a `NODE_ENV=production`
 * that trips the activation refusal, an intermediate process that strips the
 * env. In every one of those cases the child comes up looking perfectly
 * healthy while its `firebase-admin` and `firebase` imports resolve to the
 * real SDKs and reach live Firebase.
 *
 * The beacon closes that gap the only honest way: the child says so itself,
 * after the module hooks are actually installed.
 *
 * Two channels, on purpose
 * ------------------------
 * 1. A fire-and-forget `POST <bridge>/__pyric/beacon`, whenever a bridge URL
 *    is knowable from the child's own env. That is the machine channel: it
 *    reaches the dev server across an arbitrary depth of intermediate
 *    processes (npm, then next, then its worker), where stderr scraping stops
 *    being attributable. It carries the per-launch secret from
 *    `PYRIC_BEACON_TOKEN`, which is what the route authorizes on.
 * 2. One structured stderr line, printed when the developer asked for detail
 *    or when the report is bad news (see {@link beaconLineIsPrinted}). It is
 *    the fallback for a process with no reachable server, no port, no network.
 *
 * Where the bridge URL comes from
 * -------------------------------
 * `cli/sandbox-runner.ts:buildChildEnv` sets
 * `PYRIC_SANDBOX=remote:<serveUrl>`, so the activator is the address. Nothing
 * else needs to be plumbed, and the beacon works for any descendant that
 * inherited the env, not just the direct child. When the activator carries no
 * URL (`PYRIC_SANDBOX=local`, or a hand-set value), there is no endpoint and
 * the line says `bridge=none` rather than guessing.
 *
 * The POST must never be able to hurt the child
 * ---------------------------------------------
 * It is diagnostics. A refused connection, a 500, an unreachable host: every
 * one of those is swallowed. `emitBeacon` is `void`, never awaited.
 *
 * It is sent through `boundedRequest` (`../bounded-request.ts`): a raw
 * `node:http` request over an unref'd socket under a hard one-second bound
 * (see {@link BEACON_TIMEOUT_MS}), rather than `fetch`, whose pending promise
 * has neither knob. The bound is an unref'd timer that destroys the request,
 * not a request timeout: against a blackholed loopback address a 300 ms
 * `req.setTimeout()` was measured firing at 5006 ms, because it does not arm
 * until the `connect` event. A short `node seed.js` child must not sit
 * around after finishing its work just to deliver a diagnostic. A child that
 * exits before the beacon lands simply loses the machine channel, which is
 * exactly why the watchdog on the other end is warn-only.
 */
import { boundedRequest } from '../bounded-request.js';
import { honorsCertificatePin, isTrustedOrigin, tlsOptionsFor } from '../remote/loopback-tls.js';
import { resolveLoopbackTlsTrustForTarget } from '../serve/local-session-token.js';
import { parsePyricSandbox, type PyricSandboxActivation } from 'pyric/sandbox/internal/activation';

/** The dev server route that receives beacons (`serve/beacon-route.ts`). */
export const BEACON_PATH = '/__pyric/beacon';

/** Header carrying the per-launch secret from `PYRIC_BEACON_TOKEN`. The route
 *  rejects a beacon that does not present it. */
export const BEACON_TOKEN_HEADER = 'x-pyric-beacon-token';

const LOG_PREFIX = '@pyric/cli/register: beacon';

/** What one activated child asserts about itself. Wire shape of the POST body
 *  and the fields of the stderr line, kept identical on purpose. */
export interface BeaconReport {
  /** The child's own pid, the only durable handle a parent has on it. */
  readonly pid: number;
  /** Whether module resolution hooks were installed. `false` means imports
   *  are NOT being rewritten, which is the whole thing worth knowing. */
  readonly hooks: boolean;
  /** The activator verbatim, so the parent can attribute the beacon. */
  readonly sandbox: string;
}

export interface BeaconHooks {
  readonly write?: (line: string) => void;
  /** Delivery seam for the machine channel. Defaults to
   *  {@link sendBeaconRequest}. */
  readonly send?: (endpoint: string, body: string, token: string) => void;
  /** Environment read for the beacon secret and the stderr gate. Defaults to
   *  `process.env`. */
  readonly env?: Record<string, string | undefined>;
}

/**
 * The hard bound on how long a beacon may delay a child's exit.
 *
 * One second, because this is loopback: the bridge is the dev server that
 * launched us. If it has not accepted a connection in a second it is not
 * going to, and no diagnostic is worth more of the child's life than that.
 */
const BEACON_TIMEOUT_MS = 1_000;

/**
 * POST one beacon body, fire and forget, over an unref'd socket. See the
 * module header for why this is `node:http` and not `fetch`.
 *
 * `token` is the per-launch secret from `PYRIC_BEACON_TOKEN`; the route
 * rejects a beacon without it.
 */
export function sendBeaconRequest(endpoint: string, body: string, token: string): void {
  // A refused, reset or dropped connection is an expected outcome, not an
  // error the child should ever hear about, so the result is ignored.
  let tls: ReturnType<typeof tlsOptionsFor> | undefined;
  if (endpoint.startsWith('https://') && honorsCertificatePin()) {
    const trust = resolveLoopbackTlsTrustForTarget({
      cwd: process.env.PYRIC_LIVE_PROJECT_ROOT || process.cwd(),
      url: endpoint,
    });
    if (trust !== undefined && isTrustedOrigin(trust, endpoint)) {
      tls = tlsOptionsFor(trust);
    }
  }
  void boundedRequest(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      [BEACON_TOKEN_HEADER]: token,
    },
    body,
    deadlineMs: BEACON_TIMEOUT_MS,
    unref: true,
    ...(tls !== undefined ? { tls } : {}),
  });
}

/** The url an activator names: `remote:<url>`'s, or a bare value read as one. */
function beaconUrlOf(activation: PyricSandboxActivation): string | null {
  if (activation.mode === 'remote') return activation.url ?? null;
  const isUnrecognized = activation.mode === 'invalid' && activation.reason === 'unrecognized';
  if (isUnrecognized) return activation.value;
  return null;
}

/**
 * The beacon endpoint implied by an activator value, or `null` when none is.
 * Accepts `remote:<url>` (what `buildChildEnv` writes) and a bare URL; any
 * non-http(s) scheme, and anything unparseable, is `null`: an unfetchable
 * guess is worse than an honest absence.
 */
export function beaconEndpoint(sandbox: string | undefined): string | null {
  const value = beaconUrlOf(parsePyricSandbox(sandbox));
  if (value === null) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return `${url.origin}${BEACON_PATH}`;
}

/**
 * One stderr line: fixed leading fields first so it is greppable (`beacon
 * ACTIVE pid= hooks= bridge=`), then the explanation.
 */
export function formatBeaconLine(report: BeaconReport, endpoint: string | null): string {
  const head =
    `${LOG_PREFIX} ACTIVE pid=${report.pid} ` +
    `hooks=${report.hooks ? 1 : 0} bridge=${endpoint ?? 'none'}`;
  let hooksNote: string;
  if (report.hooks) {
    hooksNote = 'firebase-admin/firebase imports in this process are rewritten to the pyric sandbox';
  } else {
    hooksNote =
      'module hooks did NOT install, so firebase-admin/firebase imports in this process are NOT rewritten';
  }
  return `${head}: ${hooksNote}.\n`;
}

/**
 * Whether the stderr channel prints.
 *
 * Quiet by default: a healthy first run should not carry a line per launched
 * process, and the POST already tells the dev server what happened. The line
 * prints when the developer asked for detail (`PYRIC_DEBUG` or
 * `PYRIC_VERBOSE`), and always when the report itself is bad news, since a
 * child whose hooks did not install may have no other way to say so.
 */
export function beaconLineIsPrinted(
  report: BeaconReport,
  env: Record<string, string | undefined>,
): boolean {
  if (!report.hooks) return true;
  if (env.PYRIC_DEBUG) return true;
  return Boolean(env.PYRIC_VERBOSE);
}

/**
 * Emit the beacon. Never throws, never returns a promise: the caller is the
 * `--import` hot path of every pyric-launched process.
 *
 * The POST always goes out. The stderr line is conditional, see
 * {@link beaconLineIsPrinted}.
 */
export function emitBeacon(report: BeaconReport, hooks: BeaconHooks = {}): void {
  const env = hooks.env ?? process.env;
  const write = hooks.write ?? ((line: string) => void process.stderr.write(line));
  const endpoint = beaconEndpoint(report.sandbox);
  if (beaconLineIsPrinted(report, env)) write(formatBeaconLine(report, endpoint));
  if (endpoint === null) return;
  const token = env.PYRIC_BEACON_TOKEN ?? '';
  try {
    (hooks.send ?? sendBeaconRequest)(endpoint, JSON.stringify(report), token);
  } catch {
    // A runtime with no usable http module, or an endpoint that slipped the
    // URL parse, loses the machine channel only.
  }
}
