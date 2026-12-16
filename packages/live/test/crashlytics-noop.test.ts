/**
 * Live-mode telemetry handling for `firebase/crashlytics` and its four
 * framework adapters: default zero-egress local no-op, `telemetry: 'refuse'`
 * escape hatch, `passThrough` override precedence, exact export parity with
 * `pyric/crashlytics*`, and updated `ADMIN_SERVED` refusal copy.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as realApp from 'firebase/app';
import * as realFirestore from 'firebase/firestore';
import { REGISTER_TELEMETRY_NOOP_URLS } from '@pyric/cli/register/internal/supplied-rows';
import { REGISTER_TELEMETRY_NOOP_URLS as SRC_TELEMETRY_NOOP_URLS } from '../../cli/src/register/live-row.js';
import { registerRows, registerRowsResolution } from '../../cli/src/register/supplied-rows.js';
import {
  FirebaseErrorHandler,
  FirebaseCrashlytics,
  all,
  breadcrumbs,
  crashlyticsNoopModuleSource,
  documentLoads,
  fetchRequests,
  flush,
  getCrashlytics,
  getParameterizedRoute,
  getRawPath,
  getSafeRoutePath,
  lifecycleEvents,
  log,
  navigationTimings,
  nextCrashlyticsRoutes,
  provideCrashlytics,
  reactRouterCrashlyticsRoutes,
  recordError,
  resetCrashlyticsNoopNoticeForTests,
  routeChanges,
  setupCrashlyticsRoutes,
  telemetryNoopModuleId,
  userActions,
  webVitals,
  xhrRequests,
  type CrashlyticsTelemetrySpecifier,
} from '../src/crashlytics-noop.js';
import { parseLiveHostArgs } from '../src/host-args.js';
import { liveModuleFor, type LiveModuleSite } from '../src/index.js';
import { liveRegisterModuleSource } from '../src/node-modules.js';
import { liveModuleSource } from '../src/page-modules.js';
import {
  LIVE_REFUSED,
  TELEMETRY_SPECIFIERS,
  adminRowsNodeProblem,
  liveRefusal,
  telemetryOption,
  telemetrySilencedLine,
} from '../src/refusal.js';
import { pyricLive } from '../src/vite.js';

const liveDir = resolve(import.meta.dir, '..');
const repoRoot = resolve(liveDir, '../..');
const cliDir = join(repoRoot, 'packages/cli');
const liveCliDist = join(liveDir, 'dist/cli.js');
const requireFromRepo = createRequire(join(repoRoot, 'package.json'));
const realFirebaseDir = realpathSync(dirname(requireFromRepo.resolve('firebase/package.json')));

const SPECIFIER_PAIRS: ReadonlyArray<readonly [CrashlyticsTelemetrySpecifier, string]> = [
  ['firebase/crashlytics', 'pyric/crashlytics'],
  ['firebase/crashlytics/react', 'pyric/crashlytics/react'],
  ['firebase/crashlytics/next-navigation', 'pyric/crashlytics/next-navigation'],
  ['firebase/crashlytics/react-router', 'pyric/crashlytics/react-router'],
  ['firebase/crashlytics/angular', 'pyric/crashlytics/angular'],
];

const tempDirs: string[] = [];

afterEach(() => {
  resetCrashlyticsNoopNoticeForTests();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function exportedNamesFromSource(source: string): string[] {
  const match = source.match(/export\s*\{([^}]+)\}\s*from/);
  if (!match?.[1]) return [];
  return match[1]
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const alias = entry.split(/\s+as\s+/);
      return (alias[1] ?? alias[0] ?? '').trim();
    })
    .sort();
}

describe('crashlytics noop export parity', () => {
  test('matches public runtime export names of pyric/crashlytics* across all 5 specifiers', async () => {
    expect([...TELEMETRY_SPECIFIERS].sort()).toEqual(SPECIFIER_PAIRS.map(([spec]) => spec).sort());
    const noopUrl = pathToFileURL(join(liveDir, 'src/crashlytics-noop.ts')).href;

    for (const [firebaseSpec, pyricSpec] of SPECIFIER_PAIRS) {
      const pyricMod = (await import(pyricSpec)) as Record<string, unknown>;
      const expectedExports = Object.keys(pyricMod)
        .filter((key) => key !== 'default' && key !== '__esModule')
        .sort();

      const pageSource = liveModuleSource(telemetryNoopModuleId(firebaseSpec), '');
      expect(pageSource, `page source for ${firebaseSpec}`).not.toBeNull();
      expect(exportedNamesFromSource(pageSource ?? '')).toEqual(expectedExports);

      const regUrl = REGISTER_TELEMETRY_NOOP_URLS.get(firebaseSpec);
      expect(regUrl, `register url for ${firebaseSpec}`).toBeDefined();
      const nodeSource = liveRegisterModuleSource(regUrl ?? '', 'file:///sender.js');
      expect(nodeSource, `node source for ${firebaseSpec}`).not.toBeNull();
      expect(exportedNamesFromSource(nodeSource ?? '')).toEqual(expectedExports);

      // Verify generated module actually imports and exposes every expected binding.
      const dir = mkdtempSync(join(tmpdir(), 'pyric-noop-parity-'));
      tempDirs.push(dir);
      const file = join(dir, 'mod.ts');
      writeFileSync(file, crashlyticsNoopModuleSource(firebaseSpec, noopUrl));
      const loaded = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
      expect(Object.keys(loaded).filter((k) => k !== 'default' && k !== '__esModule').sort()).toEqual(
        expectedExports,
      );
    }
  });
});

describe('crashlytics noop runtime behavior', () => {
  test('caches handle per app, logs notice once, installs no window listeners, makes zero requests, and coexists with live firestore', async () => {
    const infoCalls: unknown[][] = [];
    const origInfo = console.info;
    console.info = (...args: unknown[]) => {
      infoCalls.push(args);
    };
    const origFetch = globalThis.fetch;
    let fetchCount = 0;
    const stubFetch = ((..._args: unknown[]) => {
      fetchCount += 1;
      return Promise.reject(new Error('unexpected network request'));
    }) as unknown as typeof fetch;
    globalThis.fetch = stubFetch;

    const addedListeners: string[] = [];
    const origWindow = (globalThis as Record<string, unknown>).window;
    const origXhr = (globalThis as Record<string, unknown>).XMLHttpRequest;
    const origPerfObs = (globalThis as Record<string, unknown>).PerformanceObserver;
    const stubXhr = function XMLHttpRequest() {
      throw new Error('unexpected xhr');
    };
    const stubPerfObs = function PerformanceObserver() {
      throw new Error('unexpected perf observer');
    };
    (globalThis as Record<string, unknown>).XMLHttpRequest = stubXhr;
    (globalThis as Record<string, unknown>).PerformanceObserver = stubPerfObs;
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string) => {
        addedListeners.push(type);
      },
      removeEventListener: () => {},
      fetch: stubFetch,
      XMLHttpRequest: stubXhr,
      PerformanceObserver: stubPerfObs,
    };

    const site: LiveModuleSite = {
      observer: () => undefined,
      sdkVersion: realApp.SDK_VERSION,
      client: 'page',
    };
    const appMod = liveModuleFor('firebase/app', realApp, site);
    const firestoreMod = liveModuleFor('firebase/firestore', realFirestore, site);
    const app = appMod.initializeApp(
      { apiKey: 'demo', projectId: 'demo-noop-coexist', appId: '1:1:web:1' },
      'noop-coexist',
    );

    try {
      const c1 = getCrashlytics(app, {
        features: [
          breadcrumbs(),
          breadcrumbs({
            capture: [
              ...all(),
              documentLoads(),
              fetchRequests(),
              lifecycleEvents(),
              navigationTimings(),
              routeChanges(),
              userActions(),
              webVitals(),
              xhrRequests(),
            ],
          }),
        ],
      });
      const c2 = getCrashlytics(app);
      expect(c1).toBe(c2);
      expect(c1.app).toBe(app);
      expect(infoCalls.length).toBe(1);
      expect(String(infoCalls[0]?.[0])).toContain(
        'Telemetry silenced locally (no egress): firebase/crashlytics',
      );

      log(c1, 'hello', { step: 1 });
      recordError(c1, new Error('boom'), { fatal: true });
      await flush(c1);

      expect(FirebaseCrashlytics({ firebaseApp: app })).toBeNull();
      expect(nextCrashlyticsRoutes({ firebaseApp: app })).toBeNull();
      const child = { tag: 'div' };
      expect(reactRouterCrashlyticsRoutes({ firebaseApp: app, children: child })).toBe(child);
      expect(getParameterizedRoute('/users/42/posts', { id: '42' })).toBe('/users/:id/posts');
      expect(getRawPath('/items;matrix=1?q=2#top')).toBe('/items');
      expect(
        getSafeRoutePath({
          routerState: {
            snapshot: {
              root: {
                firstChild: {
                  pathFromRoot: [{ routeConfig: { path: '' } }, { routeConfig: { path: 'orders/:id' } }],
                },
              },
            },
          },
        }),
      ).toBe('/orders/:id');
      const handler = new FirebaseErrorHandler(app);
      expect(() => handler.handleError(new Error('ng'))).not.toThrow();
      expect(() => setupCrashlyticsRoutes({ firebaseApp: app })).not.toThrow();
      expect(provideCrashlytics(() => app)['\u0275brand']).toBe('EnvironmentProviders');

      // Coexists with live Firestore row on the same app instance.
      const db = firestoreMod.getFirestore(app);
      expect(db).toBeDefined();
      await realFirestore.terminate(db);

      expect(all().map((item) => item.name).sort()).toEqual([
        'documentLoads',
        'fetchRequests',
        'lifecycleEvents',
        'navigationTimings',
        'routeChanges',
        'userActions',
        'webVitals',
        'xhrRequests',
      ]);
      expect(breadcrumbs({ capture: all() }).name).toBe('breadcrumbs');
      expect(addedListeners).toEqual([]);
      expect(fetchCount).toBe(0);
      expect(globalThis.fetch).toBe(stubFetch);
      expect((globalThis as Record<string, unknown>).XMLHttpRequest).toBe(stubXhr);
    } finally {
      console.info = origInfo;
      globalThis.fetch = origFetch;
      if (origWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = origWindow;
      }
      if (origXhr === undefined) {
        delete (globalThis as Record<string, unknown>).XMLHttpRequest;
      } else {
        (globalThis as Record<string, unknown>).XMLHttpRequest = origXhr;
      }
      if (origPerfObs === undefined) {
        delete (globalThis as Record<string, unknown>).PerformanceObserver;
      } else {
        (globalThis as Record<string, unknown>).PerformanceObserver = origPerfObs;
      }
      await realApp.deleteApp(app);
    }
  });
});

describe('telemetry option validation and precedence', () => {
  test('validates telemetry option and startup line suppression when all specifiers pass through', () => {
    expect(telemetryOption('test', undefined)).toBe('noop');
    expect(telemetryOption('test', '')).toBe('noop');
    expect(telemetryOption('test', 'noop')).toBe('noop');
    expect(telemetryOption('test', 'capture')).toBe('capture');
    expect(telemetryOption('test', 'refuse')).toBe('refuse');
    expect(() => telemetryOption('test', 'allow')).toThrow(
      "telemetry must be 'noop', 'capture', or 'refuse'",
    );
    expect(() => pyricLive({ telemetry: 'invalid' as 'noop' })).toThrow(
      "telemetry must be 'noop', 'capture', or 'refuse'",
    );

    expect(telemetrySilencedLine('noop', [])).toBe(
      'Telemetry silenced locally (no egress): firebase/crashlytics',
    );
    expect(telemetrySilencedLine('refuse', [])).toBeNull();
    expect(telemetrySilencedLine('noop', ['firebase/crashlytics'])).not.toBeNull();
    expect(telemetrySilencedLine('noop', TELEMETRY_SPECIFIERS)).toBeNull();
  });

  test('Vite plugin serves noop by default, refuses with telemetry: "refuse", and honors passThrough override', async () => {
    const ctx = { resolve: async () => null };
    const activate = (plugin: ReturnType<typeof pyricLive>) => {
      const cfg = plugin.config as ((c: object, env: { command: string }) => unknown) | undefined;
      cfg?.call(ctx, {}, { command: 'serve' });
      return {
        resolveId: plugin.resolveId as (
          source: string,
          importer?: string,
          opts?: { ssr?: boolean },
        ) => Promise<unknown>,
        load: plugin.load as (id: string) => Promise<unknown>,
      };
    };

    const def = activate(pyricLive());
    const resolvedId = await def.resolveId.call(ctx, 'firebase/crashlytics', '/app/main.ts', { ssr: false });
    expect(resolvedId).toBe(telemetryNoopModuleId('firebase/crashlytics'));
    const loadedSource = await def.load.call(ctx, String(resolvedId));
    expect(typeof loadedSource).toBe('string');
    expect(String(loadedSource)).toContain('getCrashlytics');

    // SSR requests are not routed to the page noop module; they resolve to a refusal module.
    const ssrId = await def.resolveId.call(ctx, 'firebase/crashlytics', '/app/entry.server.ts', { ssr: true });
    expect(String(ssrId)).toContain('refused:server:firebase/crashlytics');
    const ssrSource = await def.load.call(ctx, String(ssrId));
    expect(String(ssrSource)).toContain(LIVE_REFUSED);

    // Explicit telemetry: 'refuse' restores PYRIC_LIVE_REFUSED refusal modules on the page plane.
    const ref = activate(pyricLive({ telemetry: 'refuse' }));
    const refusedId = await ref.resolveId.call(ctx, 'firebase/crashlytics', '/app/main.ts', { ssr: false });
    expect(String(refusedId)).toContain('refused:page:firebase/crashlytics');
    const refusedSource = await ref.load.call(ctx, String(refusedId));
    expect(String(refusedSource)).toContain(LIVE_REFUSED);

    // Explicit passThrough overrides default telemetry: 'noop' (delegates to opened supplied rows -> null/installed SDK).
    const ptDir = realpathSync(mkdtempSync(join(tmpdir(), 'pyric-live-vite-pt-')));
    tempDirs.push(ptDir);
    mkdirSync(join(ptDir, 'node_modules/@pyric'), { recursive: true });
    symlinkSync(liveDir, join(ptDir, 'node_modules/@pyric/live'));
    symlinkSync(realFirebaseDir, join(ptDir, 'node_modules/firebase'));
    writeFileSync(join(ptDir, '.firebaserc'), JSON.stringify({ projects: { default: 'acme-live' } }));
    const ptPlugin = pyricLive({ passThrough: ['firebase/crashlytics'] });
    const pt = activate(ptPlugin);
    const ptConfigResolved = ptPlugin.configResolved as ((resolved: unknown) => Promise<void>) | undefined;
    await ptConfigResolved?.call(ctx, {
      root: ptDir,
      command: 'serve',
      mode: 'development',
      envDir: ptDir,
      base: '/',
      logger: { error() {}, info() {}, warn() {} },
      resolve: { alias: [] },
      server: {},
    });
    const passed = await pt.resolveId.call(ctx, 'firebase/crashlytics', join(ptDir, 'main.ts'), { ssr: false });
    expect(passed).not.toBe(telemetryNoopModuleId('firebase/crashlytics'));
    expect(String(passed ?? '')).not.toContain('refused:');
    const otherAdapter = await pt.resolveId.call(ctx, 'firebase/crashlytics/react', join(ptDir, 'main.ts'), {
      ssr: false,
    });
    expect(otherAdapter).toBe(telemetryNoopModuleId('firebase/crashlytics/react'));
  });

  test('Node register resolution applies passThrough > telemetryNoop > refused precedence', () => {
    const pkg = {
      projectUrl: 'file:///app/package.json',
      refusal: liveRefusal,
      moduleSource: () => null,
    };

    const noopRows = registerRows(new Set(), false, true);
    noopRows.open(pkg);
    expect(
      registerRowsResolution(noopRows, {
        specifier: 'firebase/crashlytics',
        importer: 'file:///app/index.js',
        conditions: ['import'],
      }),
    ).toEqual({
      kind: 'module',
      url: SRC_TELEMETRY_NOOP_URLS.get('firebase/crashlytics')!,
    });

    const refuseRows = registerRows(new Set(), false, false);
    refuseRows.open(pkg);
    const refused = registerRowsResolution(refuseRows, {
      specifier: 'firebase/crashlytics',
      importer: 'file:///app/index.js',
      conditions: ['import'],
    });
    expect(refused.kind).toBe('refused');
    if (refused.kind === 'refused') {
      expect((refused.error as Error & { code?: string }).code).toBe(LIVE_REFUSED);
    }

    const ptRows = registerRows(new Set(['firebase/crashlytics']), false, true);
    ptRows.open(pkg);
    expect(
      registerRowsResolution(ptRows, {
        specifier: 'firebase/crashlytics',
        importer: 'file:///app/index.js',
        conditions: ['import'],
      }),
    ).toEqual({ kind: 'pass-through' });
  });

  test('parseLiveHostArgs parses --telemetry=noop|refuse and --telemetry <mode>', () => {
    expect(parseLiveHostArgs(['--telemetry=refuse'])).toEqual({
      kind: 'start',
      allowRemotePeers: false,
      deployedRules: false,
      telemetry: 'refuse',
      passThrough: [],
      hostArgv: [],
    });
    expect(parseLiveHostArgs(['--telemetry', 'noop', '--no-open'])).toEqual({
      kind: 'start',
      allowRemotePeers: false,
      deployedRules: false,
      telemetry: 'noop',
      passThrough: [],
      hostArgv: ['--no-open'],
    });
    expect(parseLiveHostArgs(['--telemetry']).kind).toBe('error');
    expect(parseLiveHostArgs(['--telemetry=']).kind).toBe('error');
    expect(parseLiveHostArgs(['--telemetry=bogus']).kind).toBe('error');

    const help = spawnSync('node', [liveCliDist, '--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--telemetry <mode>');
  });

  test('ADMIN_SERVED refusal copy names App Check and Cloud Messaging', () => {
    const onThisNode = adminRowsNodeProblem();
    if (onThisNode === null) {
      const message = liveRefusal('firebase-admin/security-rules', 'node').message;
      expect(message).toContain('App Check and Cloud Messaging');
    }
  });

  test('@pyric/live/register subprocess silences firebase/crashlytics by default and refuses under PYRIC_LIVE_TELEMETRY=refuse', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pyric-live-telemetry-')));
    tempDirs.push(dir);
    mkdirSync(join(dir, 'node_modules/@pyric'), { recursive: true });
    symlinkSync(cliDir, join(dir, 'node_modules/@pyric/cli'));
    symlinkSync(liveDir, join(dir, 'node_modules/@pyric/live'));
    symlinkSync(realFirebaseDir, join(dir, 'node_modules/firebase'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'acme-telemetry', type: 'module' }));
    writeFileSync(join(dir, '.firebaserc'), JSON.stringify({ projects: { default: 'acme-live' } }));
    const probePath = join(dir, 'probe.mjs');
    writeFileSync(
      probePath,
      `import { initializeApp } from 'firebase/app';
import { getFirestore, terminate } from 'firebase/firestore';
const app = initializeApp({ apiKey: 'demo', projectId: 'acme-live', appId: '1:1:web:1' });
const db = getFirestore(app);
try {
  const c = await import('firebase/crashlytics');
  const inst = c.getCrashlytics(app);
  c.log(inst, 'hello');
  c.recordError(inst, new Error('local'));
  await c.flush(inst);
  console.log('OUT ' + JSON.stringify({ ok: true, same: c.getCrashlytics(app) === inst, resolved: import.meta.resolve('firebase/crashlytics') }));
} catch (error) {
  console.log('OUT ' + JSON.stringify({ ok: false, code: error?.code ?? null }));
} finally {
  await terminate(db);
}
process.exit(0);
`,
    );

    const runProbe = (extraEnv: Record<string, string>) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
        const proc = spawn('node', ['--import', '@pyric/live/register', probePath], {
          cwd: dir,
          env: { PATH: process.env.PATH, HOME: dir, ...extraEnv },
        });
        let stdout = '';
        let stderr = '';
        proc.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
        proc.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
        proc.once('exit', (code) => done({ code, stdout, stderr }));
      });

    const noopRes = await runProbe({});
    expect(noopRes.code, noopRes.stderr).toBe(0);
    expect(noopRes.stderr).toContain('Telemetry silenced locally (no egress): firebase/crashlytics');
    const noopOut = JSON.parse(
      (noopRes.stdout.split('\n').find((l) => l.startsWith('OUT ')) ?? '').slice(4),
    ) as { ok: boolean; same: boolean; resolved: string };
    expect(noopOut.ok).toBe(true);
    expect(noopOut.same).toBe(true);
    expect(noopOut.resolved).toEndWith('/live-rows/noop/firebase/crashlytics.js');

    const refuseRes = await runProbe({ PYRIC_LIVE_TELEMETRY: 'refuse' });
    expect(refuseRes.code, refuseRes.stderr).toBe(0);
    expect(refuseRes.stderr).not.toContain('Telemetry silenced locally');
    const refuseOut = JSON.parse(
      (refuseRes.stdout.split('\n').find((l) => l.startsWith('OUT ')) ?? '').slice(4),
    ) as { ok: boolean; code: string | null };
    expect(refuseOut.ok).toBe(false);
    expect(refuseOut.code).toBe(LIVE_REFUSED);
  }, 45_000);
});
