import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  acquireViteLiveProcessStop,
  acquireViteProcessStop,
  viteProcessStopHook,
  type SyncResolve,
} from '../../src/serve/vite-process-stop.js';
import { suppliedRows } from '../../src/serve/vite-supplied-rows.js';
import { resolveNodeExecutable } from './require-node-on-path.js';

const vitePluginEntry = fileURLToPath(new URL('../../src/serve/vite-plugin.ts', import.meta.url));

const require = createRequire(import.meta.url);
const realAdminApp = pathToFileURL(require.resolve('firebase-admin/app')).href;
const realFirebaseAi = pathToFileURL(require.resolve('firebase/ai')).href;
const realFirebaseDatabase = pathToFileURL(require.resolve('firebase/database')).href;
const appFile = pathToFileURL('/app/node_modules/local-admin-lib/index.js').href;
const clientLibFile = pathToFileURL('/app/node_modules/local-client-lib/index.js').href;
/** Where Node resolves `specifier` from the file at `url`. */
const resolvedFrom = (url: string, specifier: string): string =>
  pathToFileURL(createRequire(url).resolve(specifier)).href;
const realAiPackage = resolvedFrom(realFirebaseAi, '@firebase/ai');
const realAppPackage = resolvedFrom(realAiPackage, '@firebase/app');
const realComponentPackage = resolvedFrom(realAiPackage, '@firebase/component');
const realFirestorePackage = resolvedFrom(pathToFileURL(require.resolve('firebase/firestore')).href, '@firebase/firestore');
/** The file Vite's module runner imports an externalized dependency from (Vite 6 and later; any `vite` file names the package). */
const viteModuleRunner = new URL('./module-runner.js', import.meta.resolve('vite')).href;

/** A next resolve that lands on `url`, whatever was asked. */
const landsOn = (url: string): Parameters<SyncResolve>[2] => () => ({ url });

const mappedUrlFor = (specifier: string): string | null => {
  if (specifier === 'pyric-admin/app') return pathToFileURL('/repo/packages/pyric-admin/dist/app/index.js').href;
  if (specifier === '@pyric/cli/register/client/database') {
    return pathToFileURL('/repo/packages/cli/dist/register/client/database.js').href;
  }
  if (specifier === '@pyric/cli/register/client/app') {
    return pathToFileURL('/repo/packages/cli/dist/register/client/app.js').href;
  }
  return null;
};

/** A next resolve that returns mapped pyric targets by specifier and otherwise falls back to `fallbackUrl`. */
const resolveWithMapped = (
  fallbackUrl: string,
  seen: Array<{ specifier: string; parentURL?: string }> = [],
): Parameters<SyncResolve>[2] => (specifier, context) => {
  seen.push({ specifier, parentURL: context?.parentURL });
  const mapped = mappedUrlFor(specifier);
  return { url: mapped ?? fallbackUrl };
};

function stopOf(run: () => unknown): Error & { code?: string } {
  try {
    run();
  } catch (error) {
    return error as Error & { code?: string };
  }
  throw new Error('the resolve did not stop');
}

describe('the stop hook in the Vite dev server process (ADR 0022)', () => {
  it('routes externalized firebase-admin/app to pyric-admin/app and stops direct/aliased real firebase-admin once', () => {
    const lines: string[] = [];
    const seen: Array<{ specifier: string; parentURL?: string }> = [];
    const hook = viteProcessStopHook({ getAiMode: () => 'sandbox', write: (line) => lines.push(line) });

    expect(hook('firebase-admin/app', { parentURL: appFile }, resolveWithMapped(realAdminApp, seen))).toEqual({
      url: mappedUrlFor('pyric-admin/app')!,
    });
    expect(seen[0]?.specifier).toBe('pyric-admin/app');

    const stopAlias = () => hook('admin-alias/app', { parentURL: appFile }, landsOn(realAdminApp));
    const error = stopOf(stopAlias);
    expect(error.code).toBe('PYRIC_REAL_SDK_STOPPED');
    expect(error.message).toContain('stopped loading the real firebase-admin');
    expect(error.message).toContain("import 'admin-alias/app'");
    expect(error.message).toContain(`from   ${appFile}`);
    expect(error.message).toContain(`found  ${realAdminApp}`);
    stopOf(stopAlias);
    expect(lines).toEqual([`${error.message}\n`]);
  });

  it('routes externalized third-party firebase/database and firebase/app (ESM and CJS) to the Node client, while stopping unserved subpaths and direct SDK loads (#1143)', () => {
    const lines: string[] = [];
    const hook = viteProcessStopHook({ getAiMode: () => 'sandbox', write: (line) => lines.push(line) });

    expect(
      hook('firebase/database', { parentURL: clientLibFile, conditions: ['node', 'import'] }, resolveWithMapped(realFirebaseDatabase)),
    ).toEqual({ url: mappedUrlFor('@pyric/cli/register/client/database')! });
    expect(
      hook('firebase/app', { parentURL: clientLibFile, conditions: ['node', 'import'] }, resolveWithMapped(realFirebaseDatabase)),
    ).toEqual({ url: mappedUrlFor('@pyric/cli/register/client/app')! });

    // CJS require() hits ERR_PACKAGE_PATH_NOT_EXPORTED on ESM-only pyric mirrors and resolves via resolveEsmOnlyForRequire in Node.
    const cjsArgs = [
      '--input-type=module',
      '-e',
      [
        `const { viteProcessStopHook } = await import(${JSON.stringify(new URL('../../dist/serve/vite-process-stop.js', import.meta.url).href)});`,
        'const hook = viteProcessStopHook({ getAiMode: () => "sandbox", write: () => undefined });',
        'const nextResolve = (specifier) => {',
        '  if (specifier === "@pyric/cli/register/client/database" || specifier === "pyric-admin/app") {',
        '    throw Object.assign(new Error("Package subpath not exported: " + specifier), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });',
        '  }',
        '  return { url: "file:///unused" };',
        '};',
        `const cjsDb = hook("firebase/database", { parentURL: ${JSON.stringify(clientLibFile)}, conditions: ["node", "require"] }, nextResolve);`,
        `const cjsAdmin = hook("firebase-admin/app", { parentURL: ${JSON.stringify(appFile)}, conditions: ["node", "require"] }, nextResolve);`,
        'console.log(JSON.stringify({ cjsDb, cjsAdmin }));',
      ].join('\n'),
    ];
    const cjsProbe = spawnSync(resolveNodeExecutable(), cjsArgs, {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(cjsProbe.status, cjsProbe.stderr).toBe(0);
    const { cjsDb, cjsAdmin } = JSON.parse(cjsProbe.stdout.trim()) as {
      cjsDb: { url: string; shortCircuit?: boolean };
      cjsAdmin: { url: string; shortCircuit?: boolean };
    };
    expect(cjsDb.shortCircuit).toBe(true);
    expect(cjsDb.url).toMatch(/\/packages\/cli\/dist\/register\/client\/database\.js$/);
    expect(cjsAdmin.shortCircuit).toBe(true);
    expect(cjsAdmin.url).toMatch(/\/pyric-admin\/dist\/app\/index\.js$/);

    const directDbError = stopOf(() =>
      hook(realFirebaseDatabase, { parentURL: clientLibFile }, landsOn(realFirebaseDatabase)),
    );
    expect(directDbError.code).toBe('PYRIC_REAL_SDK_STOPPED');
    expect(directDbError.message).toContain('stopped loading the real firebase');

    const missingNextResolve: Parameters<SyncResolve>[2] = () => {
      throw Object.assign(new Error('Cannot find package firebase'), { code: 'ERR_MODULE_NOT_FOUND' });
    };
    const unservedError = stopOf(() =>
      hook('firebase/nonexistent-subpath', { parentURL: clientLibFile }, missingNextResolve),
    );
    expect(unservedError.code).toBe('PYRIC_REAL_SDK_STOPPED');
    expect(unservedError.message).toContain("stopped unserved Firebase import 'firebase/nonexistent-subpath'");
    expect(lines).toHaveLength(2);
  });

  it('lets every other resolve through unchanged', () => {
    const hook = viteProcessStopHook({ getAiMode: () => 'sandbox', write: () => undefined });
    const other = { url: pathToFileURL('/app/node_modules/react/index.js').href, format: 'commonjs' };
    expect(hook('react', { parentURL: appFile }, () => other)).toBe(other);
    expect(hook('node:fs', { parentURL: appFile }, landsOn('node:fs'))).toEqual({ url: 'node:fs' });
  });

  it('reads the AI mode on each resolve, so production AI mode loads the real firebase/ai', () => {
    let mode: 'sandbox' | 'production' = 'sandbox';
    const hook = viteProcessStopHook({ getAiMode: () => mode, write: () => undefined });
    const load = () => hook('firebase/ai', { parentURL: appFile }, landsOn(realFirebaseAi));
    expect(stopOf(load).code).toBe('PYRIC_REAL_SDK_STOPPED');
    mode = 'production';
    expect(load()).toEqual({ url: realFirebaseAi });
  });

  it('lets production AI mode load firebase/ai from Vite\'s module runner and @firebase/* from firebase/ai, while stopping direct @firebase/ai loads (#1907)', () => {
    const hook = viteProcessStopHook({ getAiMode: () => 'production', write: () => undefined });
    const fromRunner = { parentURL: viteModuleRunner };
    expect(stopOf(() => hook('@firebase/ai', fromRunner, landsOn(realAiPackage))).code).toBe('PYRIC_REAL_SDK_STOPPED');
    expect(stopOf(() => hook(realAiPackage, fromRunner, landsOn(realAiPackage))).code).toBe('PYRIC_REAL_SDK_STOPPED');
    expect(hook(realFirebaseAi, fromRunner, landsOn(realFirebaseAi))).toEqual({ url: realFirebaseAi });
    const fromFirebaseAi = { parentURL: realFirebaseAi };
    expect(hook('@firebase/ai', fromFirebaseAi, landsOn(realAiPackage))).toEqual({ url: realAiPackage });
    const fromAi = { parentURL: realAiPackage };
    expect(hook('@firebase/app', fromAi, landsOn(realAppPackage))).toEqual({ url: realAppPackage });
    expect(hook('@firebase/component', fromAi, landsOn(realComponentPackage))).toEqual({ url: realComponentPackage });
    // Even after firebase/ai loaded @firebase/ai, Vite's runner importing @firebase/ai for an SSR app module still stops.
    expect(stopOf(() => hook('@firebase/ai', fromRunner, landsOn(realAiPackage))).code).toBe('PYRIC_REAL_SDK_STOPPED');
  });

  it('still stops the module runner\'s other real SDK loads', () => {
    const fromRunner = { parentURL: viteModuleRunner };
    const sandbox = viteProcessStopHook({ getAiMode: () => 'sandbox', write: () => undefined });
    expect(stopOf(() => sandbox(realAiPackage, fromRunner, landsOn(realAiPackage))).code).toBe('PYRIC_REAL_SDK_STOPPED');
    const production = viteProcessStopHook({ getAiMode: () => 'production', write: () => undefined });
    const firestore = () => production(realFirestorePackage, fromRunner, landsOn(realFirestorePackage));
    expect(stopOf(firestore).code).toBe('PYRIC_REAL_SDK_STOPPED');
    const app = () => production(realAppPackage, fromRunner, landsOn(realAppPackage));
    expect(stopOf(app).code).toBe('PYRIC_REAL_SDK_STOPPED');
    const fromApp = () => production('@firebase/ai', { parentURL: appFile }, landsOn(realAiPackage));
    expect(stopOf(fromApp).code).toBe('PYRIC_REAL_SDK_STOPPED');
  });
});

describe('acquiring the stop hook', () => {
  type Hooks = { resolve: SyncResolve };

  it('installs once per slot and updates active lease on subsequent acquisitions', () => {
    const installed: Hooks[] = [];
    const slot: Record<symbol, unknown> = {};
    const registerHooks = (hooks: Hooks) => void installed.push(hooks);
    const releaseFirst = acquireViteProcessStop({
      slot,
      registerHooks,
      registerActive: () => false,
      getAiMode: () => 'sandbox',
      write: () => undefined,
    });
    const releaseSecond = acquireViteProcessStop({
      slot,
      registerHooks,
      registerActive: () => false,
      getAiMode: () => 'production',
      write: () => undefined,
    });
    expect(installed).toHaveLength(1);
    const resolve = installed[0]!.resolve;
    expect(resolve('firebase/ai', { parentURL: appFile }, landsOn(realFirebaseAi))).toEqual({ url: realFirebaseAi });
    releaseSecond();
    releaseFirst();
  });

  it('leaves the stop to the register when the register is active', () => {
    const installed: Hooks[] = [];
    acquireViteProcessStop({
      slot: {},
      registerHooks: (hooks) => void installed.push(hooks),
      registerActive: () => true,
    });
    expect(installed).toEqual([]);
  });

  it('throws PYRIC_UNSUPPORTED_NODE_VERSION on a Node without module.registerHooks', () => {
    const lines: string[] = [];
    const error = stopOf(() =>
      acquireViteProcessStop({
        slot: {},
        registerHooks: undefined,
        registerActive: () => false,
        nodeVersion: '22.14.0',
        write: (line) => lines.push(line),
      }),
    );
    expect(error.code).toBe('PYRIC_UNSUPPORTED_NODE_VERSION');
    expect(error.message).toContain('22.14.0');
    expect(error.message).toContain('>= 22.15');
    expect(lines).toEqual([`${error.message}\n`]);
  });

  it('stops standalone pyric() Vite dev server startup under Bun with PYRIC_UNSUPPORTED_RUNTIME', () => {
    const script = `
      import { pyric } from ${JSON.stringify(vitePluginEntry)};
      const plugin = pyric();
      const configHook = typeof plugin.config === 'function' ? plugin.config : plugin.config.handler;
      try {
        configHook({}, { command: 'serve', mode: 'development' });
        console.log('ALLOWED');
        process.exit(0);
      } catch (err) {
        console.log('CODE:' + err.code);
        process.exit(2);
      }
    `;
    const result = spawnSync('bun', ['-e', script], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toContain('CODE:PYRIC_UNSUPPORTED_RUNTIME');
    expect(result.stderr).toContain('PYRIC_UNSUPPORTED_RUNTIME');
    expect(result.stderr).toContain('Bun');
    expect(result.stderr).toContain('module.registerHooks');
  });

  it('switches cleanly from pyric() to pyricLive() and releases completely on close', () => {
    const installed: Hooks[] = [];
    const slot: Record<symbol, unknown> = {};
    const registerHooks = (hooks: Hooks) => void installed.push(hooks);
    const releaseSandbox = acquireViteProcessStop({
      slot,
      registerHooks,
      registerActive: () => false,
      getAiMode: () => 'sandbox',
      write: () => undefined,
    });
    expect(installed).toHaveLength(1);
    const resolve = installed[0]!.resolve;
    expect(resolve('firebase-admin/app', { parentURL: appFile }, resolveWithMapped(realAdminApp))).toEqual({
      url: mappedUrlFor('pyric-admin/app')!,
    });
    expect(stopOf(() => resolve('@firebase/app', { parentURL: clientLibFile }, landsOn(realAppPackage))).code)
      .toBe('PYRIC_REAL_SDK_STOPPED');

    const supplied = suppliedRows((specifier, plane) =>
      Object.assign(new Error(`live refused ${specifier} on ${plane}`), { code: 'PYRIC_LIVE_REFUSED' }),
    );
    const releaseLive = acquireViteLiveProcessStop(supplied, {
      slot,
      registerHooks,
      registerActive: () => false,
      write: () => undefined,
    });
    expect(installed).toHaveLength(1);
    // Even if the replacement server acquires before the old server closes, the top lease governs.
    expect(stopOf(() => resolve('firebase-admin/app', { parentURL: appFile }, landsOn(realAdminApp))).code)
      .toBe('PYRIC_LIVE_REFUSED');

    releaseSandbox();
    expect(stopOf(() => resolve('firebase-admin/app', { parentURL: appFile }, landsOn(realAdminApp))).code)
      .toBe('PYRIC_LIVE_REFUSED');

    releaseLive();
    expect(resolve('firebase-admin/app', { parentURL: appFile }, landsOn(realAdminApp))).toEqual({
      url: realAdminApp,
    });
  });

  it('leaves zero leaked process-stop leases in Node when createServer() fails in pyricLive() configResolved or pyric() configureServer', () => {
    const emptyDir = mkdtempSync(path.join(tmpdir(), 'pyric-vite-fail-live-'));
    const badPyricDir = mkdtempSync(path.join(tmpdir(), 'pyric-vite-fail-cfg-'));
    const wsRoot = fileURLToPath(new URL('../../../../', import.meta.url));
    try {
      writeFileSync(path.join(badPyricDir, 'pyric.json'), '{ malformed json\n');
      const probe = [
        "import path from 'node:path';",
        "import { pathToFileURL } from 'node:url';",
        "import { registerHooks } from 'node:module';",
        `const wsRoot = ${JSON.stringify(wsRoot)};`,
        'const bases = [',
        "  pathToFileURL(path.join(wsRoot, 'packages/cli/package.json')).href,",
        "  pathToFileURL(path.join(wsRoot, 'packages/pyric/package.json')).href,",
        "  pathToFileURL(path.join(wsRoot, 'packages/live/package.json')).href,",
        '];',
        'registerHooks({',
        '  resolve(specifier, context, nextResolve) {',
        '    try { return nextResolve(specifier, context); } catch {}',
        '    for (const parentURL of bases) {',
        '      try { return nextResolve(specifier, { ...context, parentURL }); } catch {}',
        '    }',
        '    return nextResolve(specifier, context);',
        '  },',
        '});',
        "const { createServer } = await import('vite');",
        "const { pyric } = await import('@pyric/cli/vite');",
        "const { pyricLive } = await import('@pyric/live/vite');",
        `try { await createServer({ root: ${JSON.stringify(emptyDir)}, logLevel: 'silent', plugins: [pyricLive()] }); } catch {}`,
        `try { await createServer({ root: ${JSON.stringify(badPyricDir)}, logLevel: 'silent', plugins: [pyric()] }); } catch {}`,
        "let afterCode = 'ok';",
        "try { await import('firebase-admin/app'); await import('firebase/installations'); } catch (e) { afterCode = e?.code ?? 'err'; }",
        "const leases = globalThis[Symbol.for('pyric.viteProcessStop')]?.leases ?? [];",
        "console.log(JSON.stringify({ afterCode, leaseCount: leases.length }));",
        'process.exit(0);',
      ].join('\n');
      const nodeBin = resolveNodeExecutable();
      const result = spawnSync(nodeBin, ['--input-type=module', '-e', probe], {
        cwd: wsRoot,
        env: { ...process.env, NODE_OPTIONS: undefined, PYRIC_SANDBOX: undefined },
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toEqual({ afterCode: 'ok', leaseCount: 0 });
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
      rmSync(badPyricDir, { recursive: true, force: true });
    }
  }, 30_000);
});
