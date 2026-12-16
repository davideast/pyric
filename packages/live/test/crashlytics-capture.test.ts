/**
 * Tests for opt-in `@pyric/live` Crashlytics local capture (`telemetry: 'capture'`),
 * verifying precedence (`passThrough > telemetry`), Vite/Node virtual module routing,
 * export parity with `crashlytics-noop`, CLI flag parsing, and banner notices.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  OBSERVER_MODULE_ID,
  OBSERVER_SPECIFIER,
} from '@pyric/cli/vite/internal/supplied-rows';
import { REGISTER_TELEMETRY_CAPTURE_URLS as DIST_TELEMETRY_CAPTURE_URLS } from '@pyric/cli/register/internal/supplied-rows';
import { REGISTER_TELEMETRY_CAPTURE_URLS as SRC_TELEMETRY_CAPTURE_URLS } from '../../cli/src/register/live-row.js';
import { registerRows, registerRowsResolution } from '../../cli/src/register/supplied-rows.js';
import { parseLiveHostArgs } from '../src/host-args.js';
import {
  LIVE_REFUSED,
  TELEMETRY_SPECIFIERS,
  telemetryCapturedLine,
  telemetryOption,
} from '../src/index.js';
import {
  crashlyticsCaptureModuleSource,
  telemetryCaptureModuleId,
  telemetryCaptureSpecifierOfModuleId,
} from '../src/crashlytics-capture.js';
import {
  crashlyticsNoopModuleSource,
  telemetryNoopModuleId,
  type CrashlyticsTelemetrySpecifier,
} from '../src/crashlytics-noop.js';
import { liveRegisterModuleSource } from '../src/node-modules.js';
import { liveModuleSource } from '../src/page-modules.js';
import { pyricLive } from '../src/vite.js';

const liveDir = resolve(import.meta.dir, '..');
const repoRoot = resolve(liveDir, '../..');
const requireFromRepo = createRequire(join(repoRoot, 'package.json'));
const realFirebaseDir = realpathSync(dirname(requireFromRepo.resolve('firebase/package.json')));

const tempDirs: string[] = [];

function makeTempProject(name: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `pyric-live-capture-${name}-`)));
  mkdirSync(join(dir, 'node_modules/@pyric'), { recursive: true });
  symlinkSync(liveDir, join(dir, 'node_modules/@pyric/live'));
  symlinkSync(realFirebaseDir, join(dir, 'node_modules/firebase'));
  writeFileSync(join(dir, '.firebaserc'), JSON.stringify({ projects: { default: 'demo-live-capture' } }));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('@pyric/live telemetry: capture opt-in', () => {
  test('validates telemetry option and startup banner notice', () => {
    expect(telemetryOption('test', 'capture')).toBe('capture');
    expect(telemetryCapturedLine('capture', [])).toBe(
      'Telemetry captured locally in memory (zero Google egress): firebase/crashlytics',
    );
    expect(telemetryCapturedLine('noop', [])).toBeNull();
    expect(telemetryCapturedLine('refuse', [])).toBeNull();
    expect(telemetryCapturedLine('capture', ['firebase/crashlytics'])).not.toBeNull();
    expect(telemetryCapturedLine('capture', TELEMETRY_SPECIFIERS)).toBeNull();
  });

  test('capture virtual modules mirror every noop export and mark client frameworks with use client', () => {
    for (const specifier of TELEMETRY_SPECIFIERS as readonly CrashlyticsTelemetrySpecifier[]) {
      const id = telemetryCaptureModuleId(specifier);
      expect(telemetryCaptureSpecifierOfModuleId(id)).toBe(specifier);

      const noopSrc = crashlyticsNoopModuleSource(specifier, './noop.js');
      const captureSrc = crashlyticsCaptureModuleSource(specifier, './sender.js');

      expect(captureSrc).toContain("import { getApp } from 'firebase/app';");
      expect(captureSrc).toContain('liveCrashlyticsModule(getApp)');
      if (
        specifier === 'firebase/crashlytics/react' ||
        specifier === 'firebase/crashlytics/next-navigation' ||
        specifier === 'firebase/crashlytics/react-router'
      ) {
        expect(captureSrc.startsWith("'use client';\n")).toBe(true);
      }

      const noopExportsMatch = noopSrc.match(/export\s+\{([^}]+)\}/);
      const captureExportsMatch = captureSrc.match(/export\s+const\s+\{([^}]+)\}/);
      expect(noopExportsMatch).not.toBeNull();
      expect(captureExportsMatch).not.toBeNull();
      const normalize = (list: string) =>
        list
          .split(',')
          .map((item) => item.split(' as ').pop()!.trim())
          .filter(Boolean)
          .sort();
      expect(normalize(captureExportsMatch![1]!)).toEqual(normalize(noopExportsMatch![1]!));
    }

    expect(telemetryCaptureSpecifierOfModuleId('\0other:firebase/crashlytics')).toBeUndefined();
  });

  test('Vite plugin resolves Crashlytics to capture virtual modules on page plane while keeping SSR and passThrough precedence', async () => {
    const dir = makeTempProject('vite');
    const ctx = {
      resolve: async () => null,
      environment: { name: 'client', config: { consumer: 'client' } },
    };
    const activate = async (plugin: ReturnType<typeof pyricLive>) => {
      const cfg = plugin.config as ((c: object, env: { command: string }) => unknown) | undefined;
      cfg?.call(ctx, {}, { command: 'serve' });
      const configResolved = plugin.configResolved as
        | ((this: unknown, resolved: Record<string, unknown>) => Promise<void> | void)
        | undefined;
      await configResolved?.call(ctx, {
        root: dir,
        command: 'serve',
        mode: 'development',
        base: '/',
        logger: { error() {}, info() {}, warn() {} },
        resolve: { alias: [] },
        server: {},
      });
      return {
        resolveId: plugin.resolveId as (
          this: unknown,
          source: string,
          importer?: string,
          opts?: { ssr?: boolean },
        ) => Promise<unknown>,
        load: plugin.load as (this: unknown, id: string) => Promise<unknown>,
      };
    };

    const captured = await activate(pyricLive({ telemetry: 'capture' }));
    const id = await captured.resolveId.call(ctx, 'firebase/crashlytics', '/app/main.ts', {
      ssr: false,
    });
    expect(id).toBe(telemetryCaptureModuleId('firebase/crashlytics'));
    expect(id).not.toBe(telemetryNoopModuleId('firebase/crashlytics'));

    const source = await captured.load.call(ctx, String(id));
    expect(String(source)).toContain(OBSERVER_SPECIFIER);

    // Resolving the observer specifier from inside a capture module maps cleanly to OBSERVER_MODULE_ID.
    const observerResolved = await captured.resolveId.call(ctx, OBSERVER_SPECIFIER, String(id), {
      ssr: false,
    });
    expect(observerResolved).toBe(OBSERVER_MODULE_ID);

    // SSR requests keep refusing client Crashlytics imports in live mode.
    const ssrCtx = { resolve: async () => null };
    const ssrId = await captured.resolveId.call(
      ssrCtx,
      'firebase/crashlytics',
      '/app/entry.server.ts',
      { ssr: true },
    );
    expect(String(ssrId)).toContain('refused:server:firebase/crashlytics');
    const ssrSource = await captured.load.call(ssrCtx, String(ssrId));
    expect(String(ssrSource)).toContain(LIVE_REFUSED);

    // Explicit passThrough overrides telemetry: 'capture' on that specifier while leaving adapters in capture mode.
    const ptDir = makeTempProject('vite-pt');
    const pt = await activate(
      pyricLive({ telemetry: 'capture', passThrough: ['firebase/crashlytics'] }),
    );
    const passed = await pt.resolveId.call(ctx, 'firebase/crashlytics', join(ptDir, 'main.ts'), {
      ssr: false,
    });
    expect(passed).not.toBe(telemetryCaptureModuleId('firebase/crashlytics'));
    expect(passed).not.toBe(telemetryNoopModuleId('firebase/crashlytics'));
    const reactCapture = await pt.resolveId.call(
      ctx,
      'firebase/crashlytics/react',
      join(ptDir, 'main.ts'),
      { ssr: false },
    );
    expect(reactCapture).toBe(telemetryCaptureModuleId('firebase/crashlytics/react'));
  });

  test('Node register resolution routes capture mode to capture URLs with passThrough > capture > refuse', () => {
    const captureRows = registerRows(new Set(), false, 'capture');
    captureRows.open({
      projectUrl: 'file:///app/package.json',
      refusal: ((specifier: string) => new Error(`refused:${specifier}`)) as never,
      moduleSource: (url) => liveRegisterModuleSource(url, 'file:///app/sender.mjs'),
    });

    for (const specifier of TELEMETRY_SPECIFIERS as readonly CrashlyticsTelemetrySpecifier[]) {
      const resolution = registerRowsResolution(captureRows, {
        specifier,
        importer: 'file:///app/server.mjs',
        conditions: ['node', 'import'],
      });
      expect(resolution).toEqual({
        kind: 'module',
        url: SRC_TELEMETRY_CAPTURE_URLS.get(specifier)!,
      });
      const source = liveRegisterModuleSource(
        DIST_TELEMETRY_CAPTURE_URLS.get(specifier)!,
        'file:///app/sender.mjs',
      );
      expect(source).toContain('liveCrashlyticsModule(getApp)');
      expect(source).toContain('file:///app/sender.mjs');
    }

    // liveModuleSource renders the same capture wrapper on the page plane too.
    expect(
      liveModuleSource(telemetryCaptureModuleId('firebase/crashlytics/angular'), '/tmp/s.js'),
    ).toContain('provideCrashlytics');

    // passThrough beats telemetry: 'capture'.
    const ptCaptureRows = registerRows(new Set(['firebase/crashlytics']), false, 'capture');
    ptCaptureRows.open({
      projectUrl: 'file:///app/package.json',
      refusal: ((specifier: string) => new Error(`refused:${specifier}`)) as never,
      moduleSource: () => null,
    });
    expect(
      registerRowsResolution(ptCaptureRows, {
        specifier: 'firebase/crashlytics',
        importer: 'file:///app/server.mjs',
        conditions: ['node', 'import'],
      }),
    ).toEqual({ kind: 'pass-through' });
  });

  test('parseLiveHostArgs accepts --telemetry=capture and --telemetry capture', () => {
    expect(parseLiveHostArgs(['--telemetry=capture', '--no-open'])).toEqual({
      kind: 'start',
      allowRemotePeers: false,
      deployedRules: false,
      telemetry: 'capture',
      passThrough: [],
      hostArgv: ['--no-open'],
    });
    expect(parseLiveHostArgs(['--telemetry', 'capture', '--port', '3499'])).toEqual({
      kind: 'start',
      allowRemotePeers: false,
      deployedRules: false,
      telemetry: 'capture',
      passThrough: [],
      hostArgv: ['--port', '3499'],
    });
  });
});
