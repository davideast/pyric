/**
 * The `pyric sandbox` child runner starts the configured application command
 * after the host is ready:
 * after the host is up, run the user's OWN dev command with the environment
 * activated so their unchanged firebase-admin/firebase imports resolve to the
 * pyric sandbox:
 *
 *   PYRIC_SANDBOX=remote:<serve url>          (the activator, computed at launch)
 *   PYRIC_SANDBOX_INSTANCE=<host identity>    (pins the host at that url)
 *   NODE_OPTIONS += --import @pyric/cli/register   (the substitution seam)
 *
 * Child-command precedence: `--no-run`, an explicit command, `--json`, the
 * `pyric.json` command, then host-only. An explicit command still runs with
 * `--json`.
 *
 * Everything decision-shaped here is pure and exported for the unit suite;
 * only `spawnDevChild` touches the process table.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { withCanonicalRegisterNodeOptions } from '../register/child-process-guard.js';
import { createLauncherShimDir, prependShimToPath } from './launcher-path-shim.js';
import {
  PROTECTED_LAUNCHER_ENV_KEYS,
  formatShellCommand,
  resolveLauncherRegisterUrl,
  sanitizeCommandSegmentTokens,
  sanitizeEnvAssignmentValue,
} from './sandbox-env-sanitizer.js';
import { SHELL_OPERATORS } from './unsupported-runtime.js';
import { startChildLifeline } from './sandbox-child-lifeline.js';
import { writeStreamQuietly } from './sandbox-process-guard.js';

export { formatShellCommand };
import { boundedFetch } from '../bounded-request.js';
import { advertisedUrl } from '../serve/advertised-host.js';
import type { WorkerInitPayload } from '../serve/init-payload.js';

// ─── First-run race guard ───────────────────────────────────────────────────

/**
 * Wait (bounded) for a browser tab to register as the bridge's sandbox peer
 * before the child spawns. `pyric sandbox` opens the tab and spawns the child in
 * the same breath; a child whose first line is a sandbox op otherwise races
 * the tab's boot and dies on the no-tab fail-fast — the exact first-run of
 * the two-command story. Polls `/__pyric/health` (`sandboxConnected`).
 *
 * Returns true when a peer connected, false on timeout (caller warns and
 * spawns anyway — the child may not touch the sandbox at all). Injectable
 * clock/fetch for the unit suite.
 */
export async function waitForSandboxPeer(
  serveUrl: string,
  opts: {
    timeoutMs?: number;
    intervalMs?: number;
    fetchImpl?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const intervalMs = opts.intervalMs ?? 250;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  // The monotonic clock: a wall clock that steps, or reads stale after the
  // process is paused, would move the deadline away from the timers that
  // enforce it (#1705).
  const deadline = performance.now() + timeoutMs;
  // By default each poll is bounded by min(2 s, time left), connect included,
  // so a dropped SYN retries within the wait instead of holding one connect
  // for the whole window or holding the process open after it (#1167).
  const maxPollDeadlineMs = 2_000;
  const fetchHealth = (url: string): Promise<Response> => {
    const injected = opts.fetchImpl;
    if (injected) return injected(url);
    const remainingMs = Math.max(1, deadline - performance.now());
    return boundedFetch(url, { deadlineMs: Math.min(maxPollDeadlineMs, remainingMs) });
  };
  for (;;) {
    try {
      const res = await fetchHealth(`${serveUrl.replace(/\/$/, '')}/__pyric/health`);
      if (res.ok) {
        const health = (await res.json()) as { sandboxConnected?: boolean };
        if (health.sandboxConnected === true) return true;
      }
    } catch {
      // Health not up yet — keep polling until the deadline.
    }
    if (performance.now() >= deadline) return false;
    await sleep(intervalMs);
  }
}

// ─── Child-command resolution (pure) ───────────────────────────────────────

export interface SandboxChildPlan {
  /** argv to spawn — argv[0] is the executable. */
  argv: string[];
  /** Human-readable command for the pre-spawn line. */
  label: string;
}

export type DevChildPlan = SandboxChildPlan;

/**
 * Tokenize a command string into an argv array, preserving quoted strings.
 */
export function parseCommandString(cmd: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inToken = false;
  let i = 0;

  while (i < cmd.length) {
    const ch = cmd[i]!;
    if (/\s/.test(ch)) {
      if (inToken) {
        parts.push(current);
        current = '';
        inToken = false;
      }
      i++;
      continue;
    }
    inToken = true;
    if (ch === "'") {
      i++;
      while (i < cmd.length && cmd[i] !== "'") {
        current += cmd[i]!;
        i++;
      }
      if (i < cmd.length) i++;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < cmd.length && cmd[i] !== '"') {
        if (cmd[i] === '\\' && i + 1 < cmd.length && (cmd[i + 1] === '"' || cmd[i + 1] === '\\')) {
          current += cmd[i + 1]!;
          i += 2;
          continue;
        }
        current += cmd[i]!;
        i++;
      }
      if (i < cmd.length) i++;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length && (/\s/.test(cmd[i + 1]!) || cmd[i + 1] === '"' || cmd[i + 1] === "'")) {
      current += cmd[i + 1]!;
      i += 2;
      continue;
    }
    current += ch;
    i++;
  }

  if (inToken) {
    parts.push(current);
  }
  return parts;
}

export interface ResolveSandboxChildOptions {
  explicitCommand?: string[] | null;
  passthrough?: string[];
  configCommand?: string | null;
  noRun?: boolean;
  json?: boolean;
}

/**
 * Decide what (if anything) to run after the host is up.
 *
 * Precedence:
 *   --no-run                                → null, always
 *   explicit CLI command (args or `--`)     → that command (wins over everything else)
 *   --json (with no explicit command)       → null (machine mode defaults to host-only)
 *   pyric.json `command`                    → parsed command argv
 *   none of the above                       → null (host-only)
 */
export function resolveSandboxChild(opts: ResolveSandboxChildOptions): SandboxChildPlan | null {
  if (opts.noRun) return null;

  let activeCommand: string[] | null = null;
  if (opts.explicitCommand && opts.explicitCommand.length > 0) {
    activeCommand = opts.explicitCommand;
  } else if (opts.passthrough && opts.passthrough.length > 0) {
    activeCommand = opts.passthrough;
  }

  if (activeCommand !== null) {
    return { argv: [...activeCommand], label: activeCommand.join(' ') };
  }

  if (opts.json) return null;

  if (opts.configCommand && opts.configCommand.trim().length > 0) {
    const trimmed = opts.configCommand.trim();
    const argv = parseCommandString(trimmed);
    return { argv, label: trimmed };
  }

  return null;
}

// ─── Environment for the child (pure) ──────────────────────────────────────

/**
 * The absolute `file:` URL of the register module, resolved from
 * @pyric/cli' OWN installed location — `import.meta.resolve` walks this
 * package's `exports` (self-reference), so it lands on the right file no
 * matter how the user's node_modules are laid out (hoisted, pnpm-isolated,
 * vendored). Fallback: relative to this compiled file (dist/cli/ →
 * dist/register/), for runtimes without a usable import.meta.resolve.
 */
export function registerModuleUrl(): string {
  try {
    const url = import.meta.resolve('@pyric/cli/register');
    if (typeof url === 'string' && url.length > 0) return url;
  } catch {
    // fall through
  }
  return new URL('../register/index.js', import.meta.url).href;
}

/** What the launcher has to put in a child's environment for interception. */
export interface ChildActivation {
  /** The serve host the child's sandbox calls reach. */
  readonly serveUrl: string;
  /** Absolute `file:` URL of the register module. */
  readonly registerUrl: string;
  /** The per-launch secret the child's handshake beacon must present.
   *  Absent when the launcher runs no beacon receiver, as the Vite plugin's
   *  Functions runtime does; the child then reports on stderr only. */
  readonly beaconToken?: string | undefined;
  /** Identity of the host at `serveUrl`. The child's remote client trusts the
   *  injected url when that host answers with this identity, wherever the
   *  child's working directory is. */
  readonly instanceId?: string | undefined;
  /** The page transport selection the host stamps into the HTML it serves.
   *  A child that bundles pages pyric never serves (`withPyric` under
   *  `next dev`) inlines it from `PYRIC_WORKER_INIT`. */
  readonly workerInit?: WorkerInitPayload | undefined;
  /** Per-boot capability token for the spawned child's HTTP/WS sandbox legs. */
  readonly sessionToken?: string | undefined;
}

/**
 * Child env: sets the activator and the beacon secret, and PREPENDS the
 * canonical synchronous `--require` + `--import` register preload ahead of any
 * existing `NODE_OPTIONS` (`--require`, `--import`, `--inspect`,
 * `--max-old-space-size`, and so on) so user preloads never execute before
 * swap-or-stop hooks are installed (#1588, #1619).
 */
export function buildChildEnv(
  base: NodeJS.ProcessEnv,
  opts: ChildActivation,
): NodeJS.ProcessEnv {
  const existingNodeOptions = base.NODE_OPTIONS ?? '';
  const env: NodeJS.ProcessEnv = {
    ...base,
    PYRIC_SANDBOX: `remote:${opts.serveUrl}`,
    NODE_OPTIONS: withCanonicalRegisterNodeOptions(existingNodeOptions, opts.registerUrl),
  };
  if (opts.beaconToken !== undefined) env.PYRIC_BEACON_TOKEN = opts.beaconToken;
  delete env.PYRIC_SESSION_TOKEN;
  if (opts.sessionToken !== undefined) env.PYRIC_SESSION_TOKEN = opts.sessionToken;
  // An inherited identity names an outer launcher's host, not this one.
  delete env.PYRIC_SANDBOX_INSTANCE;
  if (opts.instanceId !== undefined) env.PYRIC_SANDBOX_INSTANCE = opts.instanceId;
  // The selection names the host at `serveUrl`; `withPyric` inlines it only
  // when its rewrites target that same host.
  delete env.PYRIC_WORKER_INIT;
  delete env.PYRIC_WORKER_INIT_HOST;
  if (opts.workerInit !== undefined) {
    env.PYRIC_WORKER_INIT = JSON.stringify(opts.workerInit);
    env.PYRIC_WORKER_INIT_HOST = opts.serveUrl;
  }
  return env;
}

/**
 * Format copy-pasteable POSIX export statements for host-only startup.
 * Grouped in a cleanly formatted console block for easy selection and copying
 * into a separate terminal (for example, when running Next.js independently).
 *
 * The activator printed for copying is bare `remote`: the client finds the
 * running host through the project's `.pyric/serve.json`, so the line keeps
 * working when the host takes another port or the project moves to another
 * machine. From another directory without `.pyric/serve.json`, `pyric run
 * --sandbox <url> -- <command>` probes the host and injects its instance
 * identity alongside the activator.
 *
 * Only the spawned-child environment receives the beacon secret. Printed
 * output is safe to share; independently started commands still intercept.
 */
export function formatStartupEnvExport(opts: ChildActivation): string {
  const serveUrl = advertisedUrl(opts.serveUrl);
  const canonicalNodeOptions = withCanonicalRegisterNodeOptions('', opts.registerUrl)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
  const lines = ['export PYRIC_SANDBOX=remote'];
  lines.push(`export NODE_OPTIONS="${canonicalNodeOptions}"`);
  const width = Math.max(...lines.map((line) => line.length));
  const divider = '─'.repeat(width + 4);
  const body = lines.map((line) => `  ${line}\n`).join('');
  return (
    '\n' +
    '  To run external commands against this sandbox, paste in another terminal:\n' +
    `  ${divider}\n` +
    body +
    `  ${divider}\n` +
    '  PYRIC_SANDBOX=remote finds this host through .pyric/serve.json from this project directory.\n' +
    `  From another directory on this machine, run \`pyric run --sandbox ${serveUrl} -- <command>\` instead.\n` +
    '  Automatic interception confirmation requires launching the command through pyric.\n'
  );
}

// ─── Line prefixing (pure core) ────────────────────────────────────────────

/**
 * Incremental line prefixer: every child output line gets `[dev] `, partial
 * lines are buffered until their newline (or flush at stream end).
 */
export function createLinePrefixer(
  prefix: string,
  write: (line: string) => void,
): { push(chunk: string): void; flush(): void } {
  let buffer = '';
  return {
    push(chunk: string): void {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        write(`${prefix}${buffer.slice(0, nl)}\n`);
        buffer = buffer.slice(nl + 1);
      }
    },
    flush(): void {
      if (buffer.length > 0) {
        write(`${prefix}${buffer}\n`);
        buffer = '';
      }
    },
  };
}

// ─── Spawn + lifecycle ─────────────────────────────────────────────────────

/** How long a signalled child may linger before SIGKILL. */
const FORCE_KILL_AFTER_MS = 2_000;
/** How long to let child stdout/stderr pipes drain after child exit and group reap. */
const OUTPUT_DRAIN_AFTER_EXIT_MS = 250;

function waitForReadableEnd(stream: ChildProcess['stdout']): Promise<void> {
  if (stream === null || stream.readableEnded || stream.destroyed) return Promise.resolve();
  return new Promise<void>((resolveEnd) => {
    const done = (): void => {
      stream.off('end', done);
      stream.off('close', done);
      stream.off('error', done);
      resolveEnd();
    };
    stream.once('end', done);
    stream.once('close', done);
    stream.once('error', done);
  });
}

/** Wait for streams to end, yielding one I/O poll turn after maxWaitMs so overdue timers still drain ready pipes. */
async function drainStreamsBounded(streams: readonly Promise<void>[], maxWaitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let immediate: ReturnType<typeof setImmediate> | null = null;
  const timeout = new Promise<void>((resolveTimeout) => {
    timer = setTimeout(() => { immediate = setImmediate(resolveTimeout); }, maxWaitMs);
    timer.unref();
  });
  try {
    await Promise.race([Promise.all(streams), timeout]);
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (immediate !== null) clearImmediate(immediate);
  }
}

export interface SandboxChildHandle {
  exited: Promise<number>;
  signal(sig: NodeJS.Signals): void;
  child: ChildProcess;
}

export type DevChildHandle = SandboxChildHandle;

/**
 * The line `pyric sandbox <word>` prints when <word> was run as a command and
 * no such command exists: it lists the `pyric sandbox` methods, since the
 * likely cause is a mistyped method. Null for a path (`./bin/dev`), which
 * names a file rather than a method. The registry loads only on this path,
 * so a normal start does not pay for it.
 */
export async function sandboxMethodHint(command: string): Promise<string | null> {
  const isPath = command.length === 0 || command.includes('/') || command.includes('\\');
  if (isPath) return null;
  const { SERVICE_COMMANDS } = await import('./service-commands.generated.js');
  const methods = SERVICE_COMMANDS
    .filter(({ path }) => path[0] === 'sandbox' && path.length === 2)
    .map(({ path }) => path[1]);
  const isMethod = (methods as readonly string[]).includes(command);
  if (isMethod || methods.length === 0) return null;
  return (
    `pyric sandbox: '${command}' is neither a command on PATH nor a \`pyric sandbox\` method. ` +
    `Methods: ${methods.join(', ')}.\n`
  );
}

/**
 * Spawn the child with inherited stdin and `[dev]`-prefixed stdout/stderr.
 * In `--json` mode ALL child output goes to stderr — stdout carries exactly
 * the one machine line (the serve --json contract).
 */
export function spawnSandboxChild(
  plan: SandboxChildPlan,
  opts: { cwd: string; env: NodeJS.ProcessEnv; json: boolean },
): SandboxChildHandle {
  const parts = [...plan.argv];
  const env: NodeJS.ProcessEnv = { ...opts.env };
  const registerUrl = resolveLauncherRegisterUrl(opts.env.NODE_OPTIONS, registerModuleUrl());

  // 1. Extract leading KEY=VAL assignments (e.g. PORT=8080 node server.js)
  // NODE_ENV=production passes through as given: the register refuses it unless
  // the developer sets PYRIC_SANDBOX_FORCE=1 (#1625), so nothing here adds a force.
  while (parts.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(parts[0]!)) {
    const token = parts.shift()!;
    const eq = token.indexOf('=');
    const key = token.slice(0, eq);
    const val = token.slice(eq + 1);
    const rewritten = sanitizeEnvAssignmentValue(key, val, opts.env, registerUrl);
    if (rewritten !== null && !PROTECTED_LAUNCHER_ENV_KEYS.has(key)) {
      env[key] = rewritten;
    }
  }

  // 2. Install execution-time POSIX PATH shim (stop stubs for installed bun/bunx/deno)
  const preShimPath = env.PATH ?? process.env.PATH;
  const shim = createLauncherShimDir({
    preShimPath,
    label: plan.label,
  });
  if (shim.shimDir !== null) {
    env.PATH = prependShimToPath(preShimPath, shim.shimDir);
  }

  // 3. Sanitize `env` invocations, flat `sh -c` scripts, and post-operator KEY=VAL overrides
  const sanitizedParts = sanitizeCommandSegmentTokens(parts, env, registerUrl, shim.shimDir);
  const hasShellOperators = sanitizedParts.some((token) => SHELL_OPERATORS.has(token));

  const [command, ...args] = sanitizedParts;
  let child: ChildProcess;
  try {
    if (hasShellOperators) {
      child = spawn(formatShellCommand(sanitizedParts), [], {
        cwd: opts.cwd,
        env,
        stdio: ['inherit', 'pipe', 'pipe'],
        shell: true,
        detached: process.platform !== 'win32',
      });
    } else {
      const execFile = command ?? '';
      child = spawn(execFile, args, {
        cwd: opts.cwd,
        env,
        stdio: ['inherit', 'pipe', 'pipe'],
        shell: process.platform === 'win32',
        detached: process.platform !== 'win32',
      });
    }
  } catch (err) {
    shim.cleanup();
    throw err;
  }

  const lifeline = startChildLifeline(child.pid);
  const outTarget = opts.json ? process.stderr : process.stdout;
  const out = createLinePrefixer('[dev] ', (line) => writeStreamQuietly(outTarget, line));
  const err = createLinePrefixer('[dev] ', (line) => writeStreamQuietly(process.stderr, line));
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => out.push(chunk));
  child.stderr?.on('data', (chunk: string) => err.push(chunk));
  const outputDrained = [waitForReadableEnd(child.stdout), waitForReadableEnd(child.stderr)];

  let signalled = false;
  let forceTimer: ReturnType<typeof setTimeout> | null = null;
  const isExpectedKillErrno = (error: unknown): boolean => {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === 'ESRCH' || code === 'EPERM';
  };
  const killTree = (signal: NodeJS.Signals): boolean => {
    try {
      if (process.platform !== 'win32' && child.pid !== undefined) {
        process.kill(-child.pid, signal);
      } else {
        child.kill(signal);
      }
      return true;
    } catch (error) {
      if (isExpectedKillErrno(error)) return false;
      throw error;
    }
  };
  const isGroupAlive = (): boolean => {
    if (process.platform === 'win32' || child.pid === undefined) return false;
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch (error) {
      if (isExpectedKillErrno(error)) return false;
      throw error;
    }
  };
  const reapSurvivingGroup = async (): Promise<void> => {
    if (!isGroupAlive()) return;
    killTree('SIGTERM');
    const deadline = performance.now() + FORCE_KILL_AFTER_MS;
    while (performance.now() < deadline) {
      if (!isGroupAlive()) return;
      await new Promise<void>((resolveTick) => {
        const tick = setTimeout(resolveTick, 50);
        tick.unref();
      });
    }
    killTree('SIGKILL');
  };

  const exited = new Promise<number>((resolve) => {
    child.once('error', (e) => {
      lifeline.disarm();
      shim.cleanup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      writeStreamQuietly(process.stderr, `pyric sandbox: failed to run \`${plan.label}\`: ${e.message}\n`);
      const notFound = (e as NodeJS.ErrnoException).code === 'ENOENT';
      if (!notFound) {
        resolve(1);
        return;
      }
      // `pyric sandbox <word>` runs <word> as a command when it is not a
      // sandbox method, so a mistyped method lands here. Name the methods
      // instead of guessing one: several of them replace or wipe state.
      void sandboxMethodHint(command ?? '').then((hint) => {
        if (hint !== null) writeStreamQuietly(process.stderr, hint);
        resolve(1);
      });
    });
    child.once('exit', (code, signal) => {
      lifeline.disarm();
      shim.cleanup();
      if (forceTimer !== null) clearTimeout(forceTimer);
      let exitStatus = 0;
      // User-initiated stop (Ctrl-C forwarded) is a clean shutdown -> 0.
      if (signalled) {
        exitStatus = 0;
      } else if (typeof code === 'number') {
        exitStatus = code;
      } else if (signal) {
        exitStatus = 1;
      }
      // Wait for surviving group members to exit and let buffered stdout/stderr
      // chunks drain before flushing and destroying pipes (#2140).
      void reapSurvivingGroup()
        .then(() => drainStreamsBounded(outputDrained, OUTPUT_DRAIN_AFTER_EXIT_MS))
        .finally(() => {
          out.flush();
          err.flush();
          child.stdout?.destroy();
          child.stderr?.destroy();
          resolve(exitStatus);
        });
    });
  });

  return {
    exited,
    child,
    signal(sig: NodeJS.Signals): void {
      const alreadyExited = child.exitCode !== null || child.signalCode !== null;
      if (alreadyExited || signalled) return;
      signalled = true;
      if (!killTree(sig)) return;
      forceTimer = setTimeout(() => {
        killTree('SIGKILL');
      }, FORCE_KILL_AFTER_MS);
      forceTimer.unref();
    },
  };
}

export const spawnDevChild = spawnSandboxChild;
