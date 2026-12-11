/**
 * The aliases `withPyric` gives Webpack and Turbopack for client `firebase/*`
 * imports. Turbopack reads an absolute alias path as relative to the project
 * root, so every alias names a package specifier that `@pyric/cli` exports,
 * which both bundlers resolve from the application's own dependencies.
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  clientStopTurbopackTarget,
  getClientAliases,
  getClientStopSpecifiers,
} from '../../../src/next/client-aliases.js';
import { bridgeImportOptions } from '../../../src/next/bridge-imports.js';
import bridgeImportLoader from '../../../src/next/bridge-import-loader.js';
import { isBypassedBridgeImport, swappedFirebaseEntries } from '../../../src/serve/firebase-module-swap.js';

const SPECIFIER = /^@pyric\/cli\/next\/internal\/[a-z-]+$/;

describe('client aliases', () => {
  it('names a package specifier for every client module', () => {
    const aliases = getClientAliases();
    for (const [source, target] of Object.entries(aliases)) {
      expect(target, source).toMatch(SPECIFIER);
    }
  });

  it('resolves every alias through the @pyric/cli exports map', () => {
    for (const [source, target] of Object.entries(getClientAliases())) {
      const file = fileURLToPath(import.meta.resolve(target));
      expect(existsSync(file), `${source} -> ${target}`).toBe(true);
    }
  });

  it('sends all deferred client subpaths to their deferred entries instead of the real Firebase SDK', async () => {
    const aliases = getClientAliases();
    const cases: ReadonlyArray<readonly [specifier: string, entry: string, exportName: string]> = [
      ['firebase/analytics', 'analytics', 'getAnalytics'],
      ['firebase/firestore/lite', 'firestore-lite', 'getFirestore'],
      ['firebase/performance', 'performance', 'getPerformance'],
      ['firebase/remote-config', 'remote-config', 'getRemoteConfig'],
    ];
    for (const [specifier, entry, exportName] of cases) {
      expect(aliases[specifier]).toBe(`@pyric/cli/next/internal/${entry}`);
      const mod = (await import(aliases[specifier]!)) as Record<string, () => unknown>;
      expect(() => mod[exportName]!()).toThrow(
        `pyric: '${specifier}' is not yet mirrored by the local sandbox.`,
      );
    }
  });

  it('sends firebase/functions to the Functions mirror', async () => {
    const aliases = getClientAliases();
    expect(aliases['firebase/functions']).toBe('@pyric/cli/next/internal/functions');
    const mod = (await import(aliases['firebase/functions'] ?? '')) as Record<string, unknown>;
    expect(Object.keys(mod).sort()).toEqual([
      'FunctionsError',
      'connectFunctionsEmulator',
      'getFunctions',
      'httpsCallable',
      'httpsCallableFromURL',
    ]);
  });

  it('sends firebase/app-check to the App Check mirror', async () => {
    const aliases = getClientAliases();
    expect(aliases['firebase/app-check']).toBe('@pyric/cli/next/internal/app-check');
    const mod = (await import(aliases['firebase/app-check']!)) as Record<string, unknown>;
    expect(Object.keys(mod).sort()).toEqual([
      'CustomProvider', 'ReCaptchaEnterpriseProvider', 'ReCaptchaV3Provider', 'getLimitedUseToken',
      'getToken', 'initializeAppCheck', 'onTokenChanged', 'setTokenAutoRefreshEnabled',
    ]);
  });

  it('sends firebase/crashlytics and its framework subpaths to the Crashlytics mirrors', async () => {
    const aliases = getClientAliases();
    expect(aliases['firebase/crashlytics']).toBe('@pyric/cli/next/internal/crashlytics');
    const target = aliases['firebase/crashlytics'];
    expect(typeof target).toBe('string');
    const mod = (await import(target as string)) as Record<string, unknown>;
    expect(Object.keys(mod).sort()).toEqual([
      'all', 'breadcrumbs', 'documentLoads', 'fetchRequests', 'flush', 'getCrashlytics',
      'lifecycleEvents', 'log', 'navigationTimings', 'recordError', 'routeChanges',
      'userActions', 'webVitals', 'xhrRequests',
    ]);

    const frameworkCases: ReadonlyArray<readonly [specifier: string, internalTarget: string, expectedExports: readonly string[]]> = [
      ['firebase/crashlytics/react', '@pyric/cli/next/internal/crashlytics-react', ['FirebaseCrashlytics']],
      ['firebase/crashlytics/next-navigation', '@pyric/cli/next/internal/crashlytics-next-navigation', ['CrashlyticsRoutes', 'getParameterizedRoute']],
      ['firebase/crashlytics/react-router', '@pyric/cli/next/internal/crashlytics-react-router', ['CrashlyticsRoutes']],
      ['firebase/crashlytics/angular', '@pyric/cli/next/internal/crashlytics-angular', ['FirebaseErrorHandler', 'getRawPath', 'getSafeRoutePath', 'provideCrashlytics', 'setupCrashlyticsRoutes']],
    ];
    for (const [specifier, internalTarget, expectedExports] of frameworkCases) {
      expect(aliases[specifier]).toBe(internalTarget);
      const subMod = (await import(internalTarget)) as Record<string, unknown>;
      expect(Object.keys(subMod).sort()).toEqual([...expectedExports]);
    }
  });

  it('aliases no @firebase/* package', () => {
    const scoped = Object.keys(getClientAliases()).filter((source) => source.startsWith('@firebase/'));
    expect(scoped).toEqual([]);
  });

  it('stops @firebase/* subpath exports, npm-aliased SDK subpaths, and direct @firebase/app in production AI mode, while keeping Turbopack stop target non-leading-slash in hoisted monorepos', () => {
    const monoRoot = mkdtempSync(join(tmpdir(), 'pyric-next-mono-'));
    try {
      const webDir = join(monoRoot, 'apps/web');
      mkdirSync(webDir, { recursive: true });
      const aliasDir = join(monoRoot, 'node_modules/aliased-firebase');
      mkdirSync(aliasDir, { recursive: true });
      writeFileSync(
        join(aliasDir, 'package.json'),
        JSON.stringify({
          name: 'firebase',
          version: '12.19.0',
          exports: {
            '.': './index.js',
            './app': './app.js',
            './firestore': './firestore.js',
          },
        }),
      );

      const sandboxStops = new Set(getClientStopSpecifiers('sandbox', webDir));
      expect(sandboxStops.has('@firebase/firestore/lite')).toBe(true);
      expect(sandboxStops.has('@firebase/firestore/pipelines')).toBe(true);
      expect(sandboxStops.has('firebase/firestore/pipelines')).toBe(true);
      expect(sandboxStops.has('@firebase/auth/web-extension')).toBe(true);
      expect(sandboxStops.has('@firebase/messaging/sw')).toBe(true);
      expect(sandboxStops.has('@firebase/crashlytics/react')).toBe(true);
      expect(sandboxStops.has('@firebase/crashlytics/next-navigation')).toBe(true);
      expect(sandboxStops.has('@firebase/crashlytics/react-router')).toBe(true);
      expect(sandboxStops.has('@firebase/crashlytics/angular')).toBe(true);
      expect(sandboxStops.has('aliased-firebase')).toBe(true);
      expect(sandboxStops.has('aliased-firebase/firestore')).toBe(true);

      const prodStops = new Set(getClientStopSpecifiers('production', webDir));
      expect(prodStops.has('firebase/ai')).toBe(false);
      expect(prodStops.has('@firebase/app')).toBe(true);
      expect(prodStops.has('@firebase/ai')).toBe(true);

      expect(clientStopTurbopackTarget.length).toBe(0);
      const turboTarget = clientStopTurbopackTarget();
      expect(turboTarget.startsWith('/')).toBe(false);
      expect(import.meta.resolve(turboTarget)).toStartWith('file://');
    } finally {
      rmSync(monoRoot, { recursive: true, force: true });
    }
  });
});

describe('client aliases in production AI mode (#1637)', () => {
  it('reads the swap table every plane reads, so firebase/ai is left to the Firebase SDK', () => {
    for (const mode of ['sandbox', 'production'] as const) {
      const expected = Object.fromEntries(
        [...swappedFirebaseEntries(mode)].map(([source, entry]) => [source, `@pyric/cli/next/internal/${entry}`]),
      );
      expect(getClientAliases(mode)).toEqual(expected);
    }
    const production = getClientAliases('production');
    expect(production['firebase/ai']).toBeUndefined();
    expect(production['firebase/app']).toBe('@pyric/cli/next/internal/app-ai-passthrough');
    expect(production['firebase/app-check']).toBe('@pyric/cli/next/internal/app-ai-passthrough-app-check');
  });

  it('resolves every production alias through the @pyric/cli exports map', () => {
    for (const [source, target] of Object.entries(getClientAliases('production'))) {
      const file = fileURLToPath(import.meta.resolve(target));
      expect(existsSync(file), `${source} -> ${target}`).toBe(true);
    }
  });

  it('defaults to the mode PYRIC_AI_MODE names', () => {
    const previous = process.env.PYRIC_AI_MODE;
    process.env.PYRIC_AI_MODE = 'production';
    try {
      expect(getClientAliases()['firebase/ai']).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.PYRIC_AI_MODE;
      else process.env.PYRIC_AI_MODE = previous;
    }
  });
});

describe('the bridge import loader (#1637)', () => {
  const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const options = bridgeImportOptions();

  it('rewrites only the bypassed import of each shadow-app wrapper, to the Firebase SDK browser file', () => {
    const entries = Object.entries(options.wrappers);
    expect(entries.map(([, specifier]) => specifier).sort()).toEqual(['firebase/app', 'firebase/app-check']);
    for (const [wrapper, specifier] of entries) {
      expect(isBypassedBridgeImport(specifier, wrapper)).toBe(true);
      const loaded = bridgeImportLoader.call(
        { resourcePath: wrapper, rootContext: projectRoot, getOptions: () => options },
        readFileSync(wrapper, 'utf8'),
      );
      expect(loaded).not.toContain(`from '${specifier}'`);
      const target = loaded.match(/from '(\.[^']*\/firebase\/[^']+)'/)?.[1];
      expect(target).toBeDefined();
      const file = fileURLToPath(new URL(target!, pathToFileURL(wrapper)));
      expect(file).toMatch(new RegExp(`/firebase/${specifier.slice('firebase/'.length)}/dist/esm/index\\.esm\\.js$`));
      expect(existsSync(file), file).toBe(true);
    }
  });
});

describe('the flow-treatment loader', () => {
  it('keeps its runtime URL import out of Webpack and Turbopack', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../../src/serve/runtime/flow-treatments/controller.ts', import.meta.url)),
      'utf8',
    );
    expect(source).toContain('import(/* @vite-ignore */ /* webpackIgnore: true */ /* turbopackIgnore: true */ url)');
  });
});
