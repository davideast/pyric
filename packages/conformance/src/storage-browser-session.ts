/**
 * Headless Chromium session for modular `rig: 'storage-browser'` probes.
 *
 * Bundles `storage-browser-client.ts` in memory via a `bun build` child process
 * (`--target=browser --format=iife`), serves it from a loopback HTTP server at
 * `http://localhost:<port>` (default 4173, overridable via
 * `PYRIC_ORACLE_STORAGE_BROWSER_PORT`), runs the read-only CORS preflight in
 * `storage-browser-cors.ts` before launching Chromium, and executes
 * `firebase/storage` reads over Chromium's real `XMLHttpRequest` and `Blob`
 * with zero response rewriting and zero bucket-config mutation.
 */
import { fileURLToPath } from 'node:url';
import type { FirebaseOptions } from 'firebase/app';
import type {
  GetBlobCallOutcome,
  GetBytesCallOutcome,
  StorageBrowserBridge,
  StorageBrowserOpenInput,
  StorageBrowserOpenResult,
} from './storage-browser-client.ts';
import {
  STORAGE_API_ORIGIN,
  formatStorageCorsRemediation,
  redactStorageBrowserSecrets,
  verifyStorageBrowserCors,
} from './storage-browser-cors.ts';

const LOG_LABEL = '[storage-browser]';
const CLIENT_ENTRY_PATH = fileURLToPath(new URL('./storage-browser-client.ts', import.meta.url));
const CONFORMANCE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const BUNDLE_TIMEOUT_MS = 30_000;
const BRIDGE_READY_TIMEOUT_MS = 30_000;
const CORS_PATTERN = /cors|access-control-allow-/i;
const FAILED_REQUEST_PATTERN = /cors|ERR_FAILED/i;
const UNRECORDABLE_STORAGE_CODES: ReadonlySet<string> = new Set([
  'storage/retry-limit-exceeded',
  'storage/canceled',
  'storage/app-deleted',
]);

/**
 * Default loopback port (`http://localhost:4173`) for the local probe page.
 * Override with `PYRIC_ORACLE_STORAGE_BROWSER_PORT` to match the target
 * bucket's CORS allowlist.
 */
export const DEFAULT_STORAGE_BROWSER_PORT = 4173;

/**
 * Bounds per-call `firebase/storage` retry time in Chromium so a network or
 * CORS failure surfaces quickly instead of waiting the SDK's 120-second default.
 */
export const DEFAULT_MAX_OPERATION_RETRY_TIME_MS = 15_000;

interface StorageBrowserConsoleMessage {
  type(): string;
  text(): string;
}

interface StorageBrowserFailedRequest {
  url(): string;
  failure(): { errorText: string } | null;
}

export interface StorageBrowserPage {
  on(event: 'console', listener: (message: StorageBrowserConsoleMessage) => void): unknown;
  on(event: 'pageerror', listener: (error: Error) => void): unknown;
  on(event: 'requestfailed', listener: (request: StorageBrowserFailedRequest) => void): unknown;
  goto(url: string, options?: { waitUntil?: 'domcontentloaded' | 'load' }): Promise<unknown>;
  waitForFunction(fn: () => boolean, arg?: unknown, options?: { timeout?: number }): Promise<unknown>;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
}

interface StorageBrowserContext {
  newPage(): Promise<StorageBrowserPage>;
  close(): Promise<void>;
}

export interface StorageBrowserInstance {
  newContext(): Promise<StorageBrowserContext>;
  close(): Promise<void>;
}

interface LoopbackProbeServer {
  readonly port: number;
  stop(): void;
}

interface StorageCorsCanary {
  readonly objectPath: string;
  readonly idToken: string;
}

interface StorageBrowserSessionOptions {
  readonly appOptions: FirebaseOptions;
  readonly customToken: string;
  readonly storageBucket: string;
  readonly port?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly maxOperationRetryTimeMs?: number;
  readonly corsCanary?: StorageCorsCanary;
  readonly fetchImpl?: (input: string, init: RequestInit) => Promise<Response>;
  readonly bundleScript?: () => Promise<string>;
  readonly startServer?: (port: number, script: string) => LoopbackProbeServer;
  readonly launchBrowser?: () => Promise<StorageBrowserInstance>;
  readonly warn?: (line: string) => void;
}

interface StorageBrowserSession {
  readonly origin: string;
  readBlob(fullPath: string, maxDownloadSizeBytes?: number): Promise<GetBlobCallOutcome>;
  readBytes(fullPath: string, maxDownloadSizeBytes?: number): Promise<GetBytesCallOutcome>;
}

interface StorageBrowserGlobal {
  __pyricStorageBrowserProbe?: StorageBrowserBridge;
}

interface ReadCallArgs {
  fullPath: string;
  maxDownloadSizeBytes: number | null;
}

interface RecordedDiagnostic {
  readonly explicitCors: boolean;
  readonly text: string;
}

export function resolveStorageBrowserPort(
  env: Readonly<Record<string, string | undefined>> = process.env,
  explicitPort?: number,
): number {
  if (explicitPort !== undefined) {
    if (!Number.isInteger(explicitPort) || explicitPort < 0 || explicitPort > 65535) {
      throw new Error(
        `Invalid storage browser port ${String(explicitPort)}: expected an integer in 0..65535.`,
      );
    }
    return explicitPort;
  }
  const raw = env.PYRIC_ORACLE_STORAGE_BROWSER_PORT;
  if (raw === undefined) {
    return DEFAULT_STORAGE_BROWSER_PORT;
  }
  const trimmed = raw.trim();
  if (trimmed === '') {
    return DEFAULT_STORAGE_BROWSER_PORT;
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid PYRIC_ORACLE_STORAGE_BROWSER_PORT '${raw}': expected an integer in 1..65535.`,
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(
      `Invalid PYRIC_ORACLE_STORAGE_BROWSER_PORT '${raw}': expected an integer in 1..65535.`,
    );
  }
  return parsed;
}

/**
 * Bundles `storage-browser-client.ts` into an in-memory browser IIFE using the
 * upstream `firebase/*` browser export conditions (no files written to disk).
 *
 * Runs `bun build` in its own process and reads stdout because multiple
 * in-process `Bun.build` calls against `@firebase/*` in one `bun test` process
 * fail with `EISDIR` or `Unexpected reading file` on `node_modules/.bun` ESM
 * files (same workaround as `test/apps/replay/messaging-browser.test.ts`).
 */
export async function bundleStorageBrowserClient(): Promise<string> {
  const proc = Bun.spawn(
    [process.execPath, 'build', CLIENT_ENTRY_PATH, '--target=browser', '--format=iife'],
    {
      cwd: CONFORMANCE_ROOT,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, BUNDLE_TIMEOUT_MS);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      throw new Error(
        `${LOG_LABEL} browser client bundle timed out after ${BUNDLE_TIMEOUT_MS}ms.`,
      );
    }
    if (exitCode !== 0) {
      const detail = stderr.trim() || stdout.trim();
      throw new Error(
        `${LOG_LABEL} browser client bundle failed (exit ${String(exitCode)})${detail ? `: ${detail}` : '.'}`,
      );
    }
    if (stdout.trim().length === 0) {
      throw new Error(`${LOG_LABEL} browser client bundle emitted no output.`);
    }
    return stdout;
  } finally {
    clearTimeout(timer);
  }
}

function defaultStartLoopbackServer(port: number, script: string): LoopbackProbeServer {
  try {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port,
      fetch(request) {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/') {
          return new Response(
            '<!doctype html><meta charset="utf-8"><script src="/probe.js"></script>',
            { headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        }
        if (pathname === '/probe.js') {
          return new Response(script, {
            headers: { 'content-type': 'text/javascript; charset=utf-8' },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    const boundPort = server.port;
    if (boundPort === undefined) {
      server.stop(true);
      throw new Error(`${LOG_LABEL} loopback server did not report a bound port.`);
    }
    return {
      port: boundPort,
      stop: () => {
        server.stop(true);
      },
    };
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'EADDRINUSE') {
      throw new Error(
        `${LOG_LABEL} loopback port ${port} is already in use on 127.0.0.1; ` +
          'set PYRIC_ORACLE_STORAGE_BROWSER_PORT to another free localhost port permitted by the bucket CORS policy.',
        { cause: err },
      );
    }
    throw err;
  }
}

async function defaultLaunchBrowser(): Promise<StorageBrowserInstance> {
  const { chromium } = await import('@playwright/test');
  return chromium.launch({
    headless: true,
    args: ['--disable-dev-shm-usage'],
  });
}

function toBrowserOpenError(
  result: Extract<StorageBrowserOpenResult, { ok: false }>,
  secrets: readonly (string | undefined)[],
): Error {
  const err = new Error(redactStorageBrowserSecrets(result.message, secrets));
  if (result.name !== null && result.name !== '') {
    err.name = result.name;
  }
  if (result.code !== null && result.code !== '') {
    Object.assign(err, { code: result.code });
  }
  return err;
}

function assertRecordableOutcome(options: {
  operation: 'getBlob' | 'getBytes';
  fullPath: string;
  threw: boolean;
  code: string | null;
  message: string | null;
  diagnostics: readonly RecordedDiagnostic[];
  storageBucket: string;
  origin: string;
  secrets: readonly (string | undefined)[];
}): void {
  if (!options.threw) {
    return;
  }
  const unrecordableCode =
    options.code !== null && UNRECORDABLE_STORAGE_CODES.has(options.code);
  const hasExplicitCors = options.diagnostics.some((entry) => entry.explicitCors);
  if (!unrecordableCode && !hasExplicitCors) {
    return;
  }
  const codeLabel = options.code ?? 'unknown';
  const parts = [
    `${LOG_LABEL} ${options.operation}('${options.fullPath}') failed with non-recordable browser/network error [${codeLabel}].`,
  ];
  if (options.message !== null && options.message !== '') {
    parts.push(`SDK message: ${options.message}`);
  }
  if (options.diagnostics.length > 0) {
    const joined = options.diagnostics.map((entry) => entry.text).join(' | ');
    parts.push(`Browser diagnostics: ${joined}`);
  }
  if (hasExplicitCors || options.code === 'storage/retry-limit-exceeded') {
    parts.push(formatStorageCorsRemediation(options.storageBucket, options.origin));
  }
  const err = new Error(redactStorageBrowserSecrets(parts.join(' '), options.secrets));
  if (options.code !== null) {
    Object.assign(err, { code: options.code });
  }
  throw err;
}

async function launchWithInstallHint(
  launchBrowser: () => Promise<StorageBrowserInstance>,
): Promise<StorageBrowserInstance> {
  try {
    return await launchBrowser();
  } catch (err) {
    if (err instanceof Error && err.message.includes("Executable doesn't exist")) {
      throw new Error(
        `${LOG_LABEL} Playwright Chromium is not installed; run 'bunx playwright install chromium' ` +
          `(or dispatch oracle-capture.yml with rig=storage-browser). ${err.message}`,
        { cause: err },
      );
    }
    throw err;
  }
}

export async function withStorageBrowserSession<T>(
  options: StorageBrowserSessionOptions,
  run: (session: StorageBrowserSession) => Promise<T>,
): Promise<T> {
  const port = resolveStorageBrowserPort(options.env, options.port);
  const maxOperationRetryTimeMs =
    options.maxOperationRetryTimeMs ?? DEFAULT_MAX_OPERATION_RETRY_TIME_MS;
  const bundleScript = options.bundleScript ?? bundleStorageBrowserClient;
  const startServer = options.startServer ?? defaultStartLoopbackServer;
  const launchBrowser = options.launchBrowser ?? defaultLaunchBrowser;
  const warn = options.warn ?? ((line: string) => console.error(line));
  const secrets = [options.customToken, options.appOptions.apiKey, options.corsCanary?.idToken];

  const script = await bundleScript();
  const server = startServer(port, script);
  const origin = `http://localhost:${server.port}`;

  try {
    if (options.corsCanary !== undefined) {
      const appId = options.appOptions.appId;
      const includeGmpId = typeof appId === 'string' && appId.length > 0;
      await verifyStorageBrowserCors({
        storageBucket: options.storageBucket,
        objectPath: options.corsCanary.objectPath,
        origin,
        idToken: options.corsCanary.idToken,
        includeGmpId,
        fetchImpl: options.fetchImpl,
      });
    }

    const browser = await launchWithInstallHint(launchBrowser);
    let context: StorageBrowserContext | null = null;
    let page: StorageBrowserPage | null = null;
    let bridgeOpened = false;
    const diagnostics: RecordedDiagnostic[] = [];

    try {
      context = await browser.newContext();
      page = await context.newPage();
      page.on('console', (message) => {
        if (message.type() !== 'error') {
          return;
        }
        const text = redactStorageBrowserSecrets(message.text(), secrets);
        if (CORS_PATTERN.test(text)) {
          diagnostics.push({ explicitCors: true, text });
        }
      });
      page.on('pageerror', (error) => {
        warn(`${LOG_LABEL} pageerror: ${redactStorageBrowserSecrets(error.message, secrets)}`);
      });
      page.on('requestfailed', (request) => {
        const url = request.url();
        if (!url.startsWith(`${STORAGE_API_ORIGIN}/`)) {
          return;
        }
        const errorText = request.failure()?.errorText ?? '';
        if (FAILED_REQUEST_PATTERN.test(errorText)) {
          const text = redactStorageBrowserSecrets(`${errorText} (${url})`, secrets);
          diagnostics.push({ explicitCors: CORS_PATTERN.test(errorText), text });
        }
      });

      await page.goto(origin, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(
        () =>
          typeof (globalThis as StorageBrowserGlobal).__pyricStorageBrowserProbe === 'object',
        undefined,
        { timeout: BRIDGE_READY_TIMEOUT_MS },
      );

      const openInput: StorageBrowserOpenInput = {
        appOptions: options.appOptions,
        customToken: options.customToken,
        maxOperationRetryTimeMs,
      };
      const openResult = await page.evaluate(async (input) => {
        const bridge = (globalThis as StorageBrowserGlobal).__pyricStorageBrowserProbe;
        if (!bridge) {
          throw new Error('Storage browser probe bridge was not installed');
        }
        return bridge.open(input);
      }, openInput);
      if (!openResult.ok) {
        throw toBrowserOpenError(openResult, secrets);
      }
      bridgeOpened = true;

      const activePage = page;
      const runRead = async <O extends GetBlobCallOutcome | GetBytesCallOutcome>(
        operation: 'getBlob' | 'getBytes',
        fullPath: string,
        invoke: () => Promise<O>,
      ): Promise<O> => {
        const startIndex = diagnostics.length;
        const outcome = await invoke();
        assertRecordableOutcome({
          operation,
          fullPath,
          threw: outcome.threw,
          code: outcome.code,
          message: outcome.message,
          diagnostics: diagnostics.slice(startIndex),
          storageBucket: options.storageBucket,
          origin,
          secrets,
        });
        return outcome;
      };

      const session: StorageBrowserSession = {
        origin,
        readBlob(fullPath, maxDownloadSizeBytes) {
          const args: ReadCallArgs = {
            fullPath,
            maxDownloadSizeBytes: maxDownloadSizeBytes ?? null,
          };
          return runRead('getBlob', fullPath, () =>
            activePage.evaluate(async (call) => {
              const bridge = (globalThis as StorageBrowserGlobal).__pyricStorageBrowserProbe;
              if (!bridge) {
                throw new Error('Storage browser probe bridge was not installed');
              }
              return bridge.readBlob(call.fullPath, call.maxDownloadSizeBytes);
            }, args),
          );
        },
        readBytes(fullPath, maxDownloadSizeBytes) {
          const args: ReadCallArgs = {
            fullPath,
            maxDownloadSizeBytes: maxDownloadSizeBytes ?? null,
          };
          return runRead('getBytes', fullPath, () =>
            activePage.evaluate(async (call) => {
              const bridge = (globalThis as StorageBrowserGlobal).__pyricStorageBrowserProbe;
              if (!bridge) {
                throw new Error('Storage browser probe bridge was not installed');
              }
              return bridge.readBytes(call.fullPath, call.maxDownloadSizeBytes);
            }, args),
          );
        },
      };

      return await run(session);
    } finally {
      if (bridgeOpened && page !== null) {
        await page
          .evaluate(async () => {
            const bridge = (globalThis as StorageBrowserGlobal).__pyricStorageBrowserProbe;
            if (bridge) {
              await bridge.close();
            }
          }, null)
          .catch(() => undefined);
      }
      if (context !== null) {
        await context.close().catch(() => undefined);
      }
      await browser.close().catch(() => undefined);
    }
  } finally {
    server.stop();
  }
}
