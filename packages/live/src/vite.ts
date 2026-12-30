/**
 * `@pyric/live/vite`: live mode for a Vite page. The page's `firebase/app`,
 * `firebase/auth`, `firebase/firestore`, `firebase/app-check`,
 * `firebase/database`, `firebase/ai` and `firebase/storage` are the app's
 * own installed SDK, wrapped by the live rows, so the app talks to its real
 * project. Each wrapped Firestore, Auth, Realtime Database, AI Logic and
 * Cloud Storage call's outcome reaches the Node host as an observed call,
 * and the chip shows it as production's row. Every other served
 * Firebase import is refused (`refusal.ts`), unless the app lists it in
 * `passThrough`: then it is the app's installed SDK, unwrapped and
 * unobserved, and the start line, the chip and Studio say so. A list that
 * names an import live mode serves stops the dev server at start.
 *
 *   pyricLive({ passThrough: ['firebase/functions', 'firebase/remote-config'] })
 *
 * The first time a page asks for an unserved import that is not listed, the
 * dev server names every one asked for so far and the `passThrough` option
 * that would let each load. It does so at the first transform that resolves
 * the import, not by scanning the app at start: Vite's own scan of the
 * import graph is skipped when its dependency cache is current.
 *
 *   import { pyricLive } from '@pyric/live/vite';
 *   export default defineConfig({ plugins: [pyricLive()] });
 *
 * It is `@pyric/cli`'s plugin on the Node host (`hosted: true`) with the live
 * rows, through the one internal seam. The seam loads the row modules'
 * source from this package (`page-modules.ts`): the copy this file is part
 * of, which may be installed beside the app rather than in it, or else the
 * one the Vite root resolves. So nothing in `pyric` or `@pyric/cli` opens the
 * rows without it. The dev server is the Node host: a Node process under
 * `@pyric/live/register` finds it through the project's `.pyric/serve.json`,
 * as it finds the host `pyric-live` starts.
 *
 * The dev server refuses to start when a start check fails
 * (`start-checks.ts`) or no project is set, and prints the start line once
 * it serves. The rows it serves refuse a call whose app names another
 * project than the one it resolved (`serveHostProject`).
 */
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OBSERVER_MODULE_ID,
  OBSERVER_SPECIFIER,
  livePassThroughLine,
  liveProjectFor,
  pyricWithSuppliedRows,
  type PyricOptions,
  type SuppliedRowsPlane,
} from '@pyric/cli/vite/internal/supplied-rows';
import { liveModuleSource, serveHostProject, withObserverProject } from './page-modules.js';
import {
  canPassThrough,
  isTelemetrySpecifier,
  liveRefusal,
  passThroughOption,
  refusedImportsLine,
  telemetryCapturedLine,
  telemetryOption,
  telemetrySilencedLine,
  withPassThroughHint,
  type LiveTelemetryMode,
} from './refusal.js';
import { telemetryNoopModuleId, telemetrySpecifierOfModuleId } from './crashlytics-noop.js';
import {
  telemetryCaptureModuleId,
  telemetryCaptureSpecifierOfModuleId,
} from './crashlytics-capture.js';
import { liveStartLine, passThroughLines } from './start-line.js';
import { liveStartRefusal } from './start-checks.js';

type PyricPlugin = ReturnType<typeof pyricWithSuppliedRows>;
type ConfigResolvedHook = Extract<PyricPlugin['configResolved'], (...args: never[]) => unknown>;
type ConfigureServerHook = Extract<PyricPlugin['configureServer'], (...args: never[]) => unknown>;
type ResolveIdHook = Extract<PyricPlugin['resolveId'], (...args: never[]) => unknown>;
type LoadHook = Extract<PyricPlugin['load'], (...args: never[]) => unknown>;
type ResolvedConfig = Parameters<ConfigResolvedHook>[0];
type DevServer = Parameters<ConfigureServerHook>[0];

/** The plugin options live mode takes: `@pyric/cli`'s, always on the Node host, and the imports that pass through. */
export type PyricLiveOptions = Omit<PyricOptions, 'hosted' | 'swapInBuild' | 'sessionToken' | 'serviceWorker'> & {
  /**
   * Firebase imports live mode does not serve, such as `firebase/functions`
   * or `firebase/remote-config`, that load the app's installed SDK unwrapped. Their
   * calls go to production unobserved and still bill. Listing an import live
   * mode serves, `firebase-admin` or an `@firebase/*` package stops the dev
   * server at start.
   */
  passThrough?: readonly string[];
  /**
   * Explicit opt-in to read active deployed Security Rules read-only via the
   * developer's own Firebase CLI or ADC login, explaining production denials
   * against deployed rules and flagging drift from local rules files. Strictly
   * off (`false`) by default; zero credentials are stored.
   */
  deployedRules?: boolean;
  /**
   * How live mode handles telemetry modules (`firebase/crashlytics` and its
   * framework adapters) not listed in `passThrough`. Defaults to `'noop'`
   * (safe local zero-egress no-op). Set `'refuse'` to throw `PYRIC_LIVE_REFUSED`.
   */
  telemetry?: LiveTelemetryMode;
};

/** Writes one line to the dev server's terminal. */
type LogLine = (line: string) => void;

/**
 * Live mode's page refusal, which for an unserved import the app could list
 * also names the `passThrough` option, and tells the dev server's terminal
 * once per new import, with every one asked for so far.
 */
function pageRefusal(log: () => LogLine | undefined): (specifier: string, plane: SuppliedRowsPlane) => Error {
  const asked = new Set<string>();
  return (specifier, plane) => {
    const error = liveRefusal(specifier, plane);
    const isPassable = plane === 'page' && canPassThrough(specifier);
    if (!isPassable) return error;
    const isNew = !asked.has(specifier);
    asked.add(specifier);
    if (isNew) log()?.(refusedImportsLine(ENTRY, [...asked]));
    return withPassThroughHint(error, specifier);
  };
}

/** The start line, then one line for each import that passes through, and the deployed-rules note when opted in. */
function startLines(
  projectId: string,
  passThrough: readonly string[],
  deployedRules: boolean,
  telemetry: LiveTelemetryMode,
): string {
  const passing = passThroughLines(ENTRY, passThrough, livePassThroughLine);
  const lines = [liveStartLine(ENTRY, projectId), ...passing];
  const silenced = telemetrySilencedLine(telemetry, passThrough);
  if (silenced !== null) {
    lines.push(`${ENTRY}: ${silenced}`);
  }
  const captured = telemetryCapturedLine(telemetry, passThrough);
  if (captured !== null) {
    lines.push(`${ENTRY}: ${captured}`);
  }
  if (deployedRules) {
    lines.push(
      `${ENTRY}: deployed Security Rules inspection enabled (read-only via local CLI/ADC login; no credentials stored).`,
    );
  }
  return lines.join('\n');
}

const ENTRY = '@pyric/live/vite';

/** This package's folder: the one above `dist/` in the installed files, or above `src/` in the workspace. */
const LIVE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** Whether Vite runs the dev server: live mode never applies to a build or a preview. */
function isDevServer(_config: unknown, env: { command: string; isPreview?: boolean }): boolean {
  return env.command === 'serve' && env.isPreview !== true;
}

/** Live mode for `vite dev`. */
export function pyricLive(options: PyricLiveOptions = {}): PyricPlugin {
  const {
    passThrough: listed,
    deployedRules: rawDeployedRules,
    telemetry: rawTelemetry,
    serviceWorker: _ignoredServiceWorker,
    ...pyricOptions
  } = options as PyricLiveOptions & { serviceWorker?: unknown };
  void _ignoredServiceWorker;
  if (rawDeployedRules !== undefined && typeof rawDeployedRules !== 'boolean') {
    throw new Error(`${ENTRY}: deployedRules must be a boolean.`);
  }
  const deployedRules = rawDeployedRules === true;
  const telemetry = telemetryOption(ENTRY, rawTelemetry);
  const passThrough = passThroughOption(ENTRY, listed);
  const passThroughLookup = new Set(passThrough);
  let logError: LogLine | undefined;
  const refusal = pageRefusal(() => logError);
  const hosted = pyricWithSuppliedRows(
    { ...pyricOptions, hosted: true },
    { refusal, liveRoot: LIVE_ROOT, passThrough, telemetry },
  );
  const configResolved = hosted.configResolved as ConfigResolvedHook | undefined;
  const configureServer = hosted.configureServer as ConfigureServerHook | undefined;
  const resolveId = hosted.resolveId as ResolveIdHook | undefined;
  const load = hosted.load as LoadHook | undefined;
  let projectId = '';
  return {
    ...hosted,
    apply: isDevServer,
    async configResolved(this: unknown, resolved: ResolvedConfig) {
      const refusal = liveStartRefusal(resolved.root);
      if (refusal !== null) throw new Error(`${ENTRY}: ${refusal}`);
      projectId = liveProjectFor(resolved.root, options, resolved);
      serveHostProject(projectId);
      logError = (line) => resolved.logger.error(line, { timestamp: true });
      await configResolved?.call(this as never, resolved);
    },
    async resolveId(this: unknown, source: string, importer?: string, resolveOptions?: { ssr?: boolean }) {
      const env =
        typeof this === 'object' && this !== null && 'environment' in this
          ? (this as { environment?: { name?: string; config?: { consumer?: string } } }).environment
          : undefined;
      const isServer =
        resolveOptions?.ssr === true ||
        env?.config?.consumer === 'server' ||
        (env?.config?.consumer === undefined && env?.name === 'ssr');
      if (
        !isServer &&
        telemetry === 'noop' &&
        isTelemetrySpecifier(source) &&
        !passThroughLookup.has(source)
      ) {
        return telemetryNoopModuleId(source);
      }
      if (
        !isServer &&
        telemetry === 'capture' &&
        isTelemetrySpecifier(source) &&
        !passThroughLookup.has(source)
      ) {
        return telemetryCaptureModuleId(source);
      }
      if (
        !isServer &&
        telemetry === 'capture' &&
        source === OBSERVER_SPECIFIER &&
        importer !== undefined &&
        telemetryCaptureSpecifierOfModuleId(importer) !== undefined
      ) {
        return OBSERVER_MODULE_ID;
      }
      return (
        resolveId as ((this: unknown, source: string, importer?: string, opts?: unknown) => unknown) | undefined
      )?.call(this, source, importer, resolveOptions);
    },
    async load(this: unknown, id: string, ...rest: unknown[]) {
      if (telemetry === 'noop' && telemetrySpecifierOfModuleId(id) !== undefined) {
        return liveModuleSource(id, '', projectId || undefined);
      }
      if (telemetry === 'capture' && telemetryCaptureSpecifierOfModuleId(id) !== undefined) {
        return liveModuleSource(id, '', projectId || undefined);
      }
      const source = await (load as ((this: unknown, id: string, ...args: unknown[]) => unknown) | undefined)?.call(
        this,
        id,
        ...rest,
      );
      if (id === OBSERVER_MODULE_ID && typeof source === 'string' && projectId !== '') {
        return withObserverProject(source, projectId);
      }
      return source;
    },
    async configureServer(this: unknown, server: DevServer) {
      if (deployedRules) {
        const { withDeployedRulesOptIn } = await import('@pyric/cli/serve/internal/live-host');
        await withDeployedRulesOptIn(true, () => Promise.resolve(configureServer?.call(this as never, server)));
      } else {
        await configureServer?.call(this as never, server);
      }
      server.config.logger.info(startLines(projectId, passThrough, deployedRules, telemetry));
    },
  } as PyricPlugin;
}
