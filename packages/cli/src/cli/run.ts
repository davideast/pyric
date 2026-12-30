/**
 * `pyric run [--sandbox <url>] -- <command...>`: run one command against a
 * sandbox host that is already running, such as a Vite dev server with
 * `pyric({ hosted: true })` or a `pyric sandbox --hosted` in another terminal.
 *
 * The child gets the environment `pyric sandbox` gives its own child
 * (`buildChildEnv`): the activator, the host's identity, and `--import` with
 * the absolute `file:` URL of this install's register module. Nothing in the
 * child resolves `@pyric/cli` by name, so the command works from any working
 * directory, including one outside the tree pyric is installed in.
 */
import type { ParsedArgs } from './parse-args.js';
import { formatPyricCommand } from './command-hint.js';
import {
  buildChildEnv,
  registerModuleUrl,
  spawnSandboxChild,
  type SandboxChildPlan,
} from './sandbox-runner.js';
import { discoverServe, probeHostUrlAnswer, selectProjectHost, servesViteClient } from '../serve/discovery.js';
import {
  detectHttpToHttpsMismatch,
  probeHttpsHostUrlAnswer,
  servesHttpsViteClient,
} from '../serve/https-tls-pointer.js';
import { portSuffix } from '../serve/advertised-host.js';
import {
  discoverHttpsPointer,
  fetchLoopbackTarget,
  resolveSessionTokenForTarget,
} from '../serve/local-session-token.js';
import { viteConfigIn } from './public-dir-hint.js';
import { checkSandboxChildLaunch } from './unsupported-runtime.js';
import { readPyricConfig } from './pyric-config.js';

export interface RunInvocation {
  /** The host URL named by `--sandbox` or `PYRIC_SANDBOX=remote:<url>`; null to discover it. */
  readonly hostUrl: string | null;
  readonly plan: SandboxChildPlan;
  /** How long to wait for the host to answer before giving up; 0 probes once. */
  readonly waitMs: number;
}

const RUN_USAGE = 'usage: pyric run [--sandbox <url>] [--wait[=<seconds>]] -- <command> [args...]\n';

/** `--wait` without a value: the bound `pyric sandbox` gives its first-run race guard. */
export const DEFAULT_WAIT_SECONDS = 30;

/** Strip the optional `remote:` prefix the activator uses. Null when nothing names a URL. */
function hostUrlOf(value: string | undefined): string | null {
  if (value === undefined) return null;
  const url = value.startsWith('remote:') ? value.slice('remote:'.length) : value;
  const namesUrl = /^https?:\/\//.test(url);
  return namesUrl ? url : null;
}

/**
 * Read a `pyric run` invocation. The host comes from `--sandbox`, then from an
 * inherited `PYRIC_SANDBOX=remote:<url>`; with neither, the caller discovers
 * the project's running host. Returns a usage error string when the command or
 * the flag is missing or malformed.
 */
export function parseRunInvocation(
  parsed: ParsedArgs,
  env: NodeJS.ProcessEnv,
  defaultWaitSeconds: number = DEFAULT_WAIT_SECONDS,
): RunInvocation | string {
  const passthrough = parsed.passthrough ?? [];
  const argv = passthrough.length > 0 ? passthrough : parsed.positional;
  if (argv.length === 0) return `pyric run: no command to run.\n${RUN_USAGE}`;
  const flag = parsed.flags.get('sandbox');
  let hostUrl: string | null;
  if (flag === undefined) {
    hostUrl = hostUrlOf(env.PYRIC_SANDBOX);
  } else {
    hostUrl = typeof flag === 'string' ? hostUrlOf(flag) : null;
    if (hostUrl === null) {
      return `pyric run: --sandbox needs a host URL, such as http://localhost:5173.\n${RUN_USAGE}`;
    }
  }
  const wait = parsed.flags.get('wait');
  let waitMs = 0;
  if (wait === true) {
    waitMs = defaultWaitSeconds * 1000;
  } else if (wait !== undefined) {
    const seconds = typeof wait === 'string' ? Number(wait) : Number.NaN;
    const isDuration = Number.isFinite(seconds) && seconds > 0;
    if (!isDuration) return `pyric run: --wait takes a number of seconds, such as --wait=60.\n${RUN_USAGE}`;
    waitMs = seconds * 1000;
  }
  return { hostUrl, plan: { argv: [...argv], label: argv.join(' ') }, waitMs };
}

/**
 * Call `attempt` until it returns a value or `timeoutMs` passes, `intervalMs`
 * apart. A zero timeout makes one attempt. Injectable sleep for the unit suite.
 */
export async function pollUntil<T>(
  attempt: () => Promise<T | null>,
  opts: { timeoutMs: number; intervalMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number },
): Promise<T | null> {
  const intervalMs = opts.intervalMs ?? 250;
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const deadline = now() + opts.timeoutMs;
  for (;;) {
    const value = await attempt();
    if (value !== null) return value;
    if (now() >= deadline) return null;
    await sleep(intervalMs);
  }
}

/**
 * The refusal for a URL that answers but is not a sandbox host (#1568). A Vite
 * dev server whose plugin is in-page, `pyric()` with no `hosted`, is the
 * common one: it has no sandbox host, and `hosted: true` gives it one.
 */
export function notAHostMessage(hostUrl: string, isVite: boolean, viteConfig: string): string {
  if (isVite) {
    return (
      `pyric run: reached a Vite server without a hosted pyric sandbox at ${hostUrl}, so it can't run this command.\n` +
      `  Set pyric({ hosted: true }) in ${viteConfig}, restart Vite, then run this command again.\n`
    );
  }
  const hostedCmd = formatPyricCommand('sandbox --hosted');
  return (
    `pyric run: ${hostUrl} answers, but it is not a sandbox host: /__pyric/health did not return a health reply.\n` +
    `  Start a host with ${hostedCmd}, or for a Vite dev server set pyric({ hosted: true }) in ${viteConfig}.\n`
  );
}

function isLoopbackHostname(hostname: string): boolean {
  const clean = hostname.replace(/\.+$/, '').toLowerCase();
  if (clean === 'localhost' || clean.endsWith('.localhost')) return true;
  if (clean === '[::1]' || clean === '::1') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(clean);
}

/**
 * The refusal for a URL whose host answered HTTP 403 to `/__pyric/health`
 * (for example, a wildcard or non-loopback `Host` header blocked by the
 * DNS-rebinding guard).
 */
export function hostRefusedMessage(hostUrl: string, detail: string): string {
  let suggested: string | null = 'http://localhost:<port>';
  try {
    const parsed = new URL(hostUrl);
    if (isLoopbackHostname(parsed.hostname)) {
      suggested = null;
    } else {
      suggested = `${parsed.protocol}//localhost${portSuffix(parsed.port)}`;
    }
  } catch {
    // Keep the placeholder when hostUrl cannot be parsed.
  }
  const detailLine = detail.length > 0 ? `  Server reply: ${detail}\n` : '';
  let guidanceLine = '  Verify that a pyric sandbox host is running on this port and allows this request.\n';
  if (suggested !== null) {
    guidanceLine = `  Use a loopback URL such as ${suggested} on the host machine (or forward the port over SSH).\n`;
  }
  return (
    `pyric run: ${hostUrl} refused the request (HTTP 403): the host rejected the Host header or client address.\n` +
    detailLine +
    guidanceLine
  );
}

function liveHostRefusalMessage(hostUrl: string): string {
  const hostedCmd = formatPyricCommand('sandbox --hosted');
  return (
    `pyric run: the host at ${hostUrl} is a live host, not a sandbox host, so it cannot run this command in sandbox mode.\n` +
    `  Run the command with \`npx pyric-live run -- ...\` instead, or start a sandbox host with \`${hostedCmd}\`.\n`
  );
}

/**
 * The refusal when `--sandbox http://localhost:<port>` hits a local HTTPS
 * server (TLS handshake / non-HTTP mismatch on the same loopback port).
 */
export function httpsSchemeMismatchMessage(
  hostUrl: string,
  httpsUrl: string,
  confirmedSandbox: boolean,
): string {
  const subject = confirmedSandbox
    ? `${hostUrl} is serving an HTTPS pyric sandbox host, not HTTP`
    : `${hostUrl} appears to be serving HTTPS, not HTTP`;
  return (
    `pyric run: ${subject} (scheme mismatch).\n` +
    `  Use --sandbox ${httpsUrl}, or omit --sandbox to auto-discover the host from .pyric/serve.json.\n`
  );
}

function tlsVerificationRefusalMessage(hostUrl: string, detail: string, waited: string): string {
  const detailLine = detail.length > 0 ? `  TLS error: ${detail}\n` : '';
  return (
    `pyric run: TLS verification failed for ${hostUrl}${waited}: the server certificate is not trusted or does not match the pinned workspace certificate.\n` +
    detailLine +
    '  Ensure the HTTPS dev server wrote .pyric/tls.json (or .pyric/serve.json) in this workspace, or run from the project directory.\n'
  );
}

async function isLiveHostAt(base: string, sessionToken: string | undefined, cwd: string): Promise<boolean> {
  try {
    const res = await fetchLoopbackTarget(
      `${base.replace(/\/$/, '')}/__pyric/health`,
      {
        headers: {
          accept: 'application/json',
          ...(sessionToken !== undefined ? { 'x-pyric-session-token': sessionToken } : {}),
        },
        signal: AbortSignal.timeout(1_500),
      },
      cwd,
    );
    if (!res.ok) return false;
    const body: unknown = await res.json();
    if (typeof body !== 'object' || body === null || !('live' in body) || body.live === null) {
      return false;
    }
    const { readLiveHostStatus } = await import('pyric/sandbox/internal');
    return readLiveHostStatus(body) !== null;
  } catch {
    return false;
  }
}

export async function runRun(parsed: ParsedArgs): Promise<number> {
  const cwd = process.cwd();
  let defaultWaitSeconds = DEFAULT_WAIT_SECONDS;
  try {
    const pyricConfig = await readPyricConfig(cwd);
    if (pyricConfig.waitSeconds !== undefined) defaultWaitSeconds = pyricConfig.waitSeconds;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const invocation = parseRunInvocation(parsed, process.env, defaultWaitSeconds);
  if (typeof invocation === 'string') {
    checkSandboxChildLaunch(null, 'pyric run');
    process.stderr.write(invocation);
    return 1;
  }
  if (checkSandboxChildLaunch(invocation.plan, 'pyric run')) return 1;
  let serveUrl: string;
  let instanceId: string | null;
  let discoveredToken: string | undefined;
  if (invocation.hostUrl !== null) {
    const hostUrl = invocation.hostUrl;
    const isHttps = hostUrl.startsWith('https://');
    const tlsState: { lastError: { code: string; message: string } | null } = { lastError: null };
    type RunProbeOutcome =
      | { readonly kind: 'host'; readonly host: { readonly base: string; readonly instanceId: string | null } }
      | { readonly kind: 'host-refused'; readonly base: string; readonly detail: string }
      | { readonly kind: 'not-a-host'; readonly base: string }
      | { readonly kind: 'scheme-mismatch'; readonly httpsUrl: string; readonly confirmedSandbox: boolean };
    // A server that answers (or hits a confirmed scheme mismatch) will not become a host, so only silence/startup is waited out.
    const answer = await pollUntil<RunProbeOutcome>(async () => {
      if (isHttps) {
        const probed = await probeHttpsHostUrlAnswer(hostUrl, cwd);
        if (probed.kind === 'no-answer') return null;
        if (probed.kind === 'tls-error') {
          tlsState.lastError = { code: probed.code, message: probed.message };
          return null;
        }
        return probed;
      }
      const probed = await probeHostUrlAnswer(hostUrl);
      if (probed.kind !== 'no-answer') return probed;
      const mismatch = await detectHttpToHttpsMismatch(hostUrl, cwd);
      if (mismatch !== null) {
        return {
          kind: 'scheme-mismatch',
          httpsUrl: mismatch.httpsUrl,
          confirmedSandbox: mismatch.confirmedSandbox,
        };
      }
      return null;
    }, { timeoutMs: invocation.waitMs });
    if (answer === null) {
      const waited = invocation.waitMs > 0 ? ` after waiting ${invocation.waitMs / 1000}s` : '';
      if (tlsState.lastError !== null) {
        process.stderr.write(tlsVerificationRefusalMessage(hostUrl, tlsState.lastError.message, waited));
        return 2;
      }
      process.stderr.write(
        `pyric run: no sandbox host answers at ${hostUrl}/__pyric/health${waited}. ` +
          'Pass --wait=<seconds> or set waitSeconds in pyric.json to wait longer.\n',
      );
      return 2;
    }
    if (answer.kind === 'scheme-mismatch') {
      process.stderr.write(httpsSchemeMismatchMessage(hostUrl, answer.httpsUrl, answer.confirmedSandbox));
      return 2;
    }
    if (answer.kind === 'host-refused') {
      process.stderr.write(hostRefusedMessage(hostUrl, answer.detail));
      return 2;
    }
    if (answer.kind === 'not-a-host') {
      const viteConfig = viteConfigIn(cwd) ?? 'vite.config.ts';
      const isVite = isHttps
        ? await servesHttpsViteClient(answer.base, cwd)
        : await servesViteClient(answer.base);
      process.stderr.write(notAHostMessage(hostUrl, isVite, viteConfig));
      return 2;
    }
    serveUrl = answer.host.base;
    instanceId = answer.host.instanceId;
  } else {
    const log = (line: string): void => void process.stderr.write(`pyric run: ${line}\n`);
    const host = await pollUntil(
      async () => {
        const httpsHost = await discoverHttpsPointer(cwd);
        if (httpsHost !== null) return selectProjectHost(httpsHost, log);
        return selectProjectHost(await discoverServe(cwd, log), log);
      },
      { timeoutMs: invocation.waitMs },
    );
    if (host === null) {
      const waited = invocation.waitMs > 0 ? ` after waiting ${invocation.waitMs / 1000}s` : '';
      process.stderr.write(
        `pyric run: no running sandbox host found${waited}; pass --sandbox <url>, pass --wait=<seconds>, or set waitSeconds in pyric.json.\n`,
      );
      return 2;
    }
    serveUrl = host.base;
    instanceId = host.instanceId;
    discoveredToken = host.token;
  }
  const sessionToken = resolveSessionTokenForTarget({
    explicitToken: discoveredToken,
    url: serveUrl,
    cwd,
    env: process.env,
  });
  if (await isLiveHostAt(serveUrl, sessionToken, cwd)) {
    process.stderr.write(liveHostRefusalMessage(invocation.hostUrl ?? serveUrl));
    return 2;
  }
  const env = buildChildEnv(process.env, {
    serveUrl,
    registerUrl: registerModuleUrl(),
    instanceId: instanceId ?? undefined,
    sessionToken,
  });
  const child = spawnSandboxChild(invocation.plan, { cwd, env, json: false });
  const forward = (signal: NodeJS.Signals): void => child.signal(signal);
  process.on('SIGINT', forward);
  process.on('SIGTERM', forward);
  try {
    return await child.exited;
  } finally {
    process.off('SIGINT', forward);
    process.off('SIGTERM', forward);
  }
}
