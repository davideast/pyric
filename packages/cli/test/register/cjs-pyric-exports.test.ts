/**
 * Regression tests for CJS `require()` / `tsx`-style CJS transpilation under
 * `@pyric/cli/register`:
 *   1. `loadRemoteSandbox()` in `register/index.ts` loads `../remote/lazy.js`
 *      directly instead of the `../remote/index.js` barrel (`local-storage-url.js`).
 *   2. `createFirebaseSpecifierResolver` resolves ESM-only Pyric packages
 *      (`pyric/*`, `pyric-admin/*`, `@pyric/cli/*`, `@pyric/rules/*`) when a
 *      CJS `require()` fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`, while
 *      leaving ESM imports, unexported subpaths, and non-Pyric packages alone.
 *   3. Real Node subprocesses with a CJS-transpiling `Module._extensions['.js']`
 *      hook (matching `tsx/dist/register-*.cjs`) boot `firebase-admin/*` and
 *      `firebase/*` and complete Firestore round-trips against a remote host.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createFirebaseSpecifierResolver,
  isPyricEsmPackageSpecifier,
  type SyncResolve,
} from '../../src/register/mapped-resolve.js';
import { resolveNodeExecutable } from '../serve/require-node-on-path.js';
import { startInMemoryRemoteHost, type InMemoryRemoteHost } from './remote-host-test-support.js';

const cliRoot = resolve(import.meta.dir, '../..');
const repoRoot = resolve(cliRoot, '../..');
const registerDist = join(cliRoot, 'dist/register/index.js');
const registerUrl = pathToFileURL(registerDist).href;
const esbuildEntry = join(cliRoot, 'node_modules/esbuild/lib/main.js');
const cliPackageRootUrl = pathToFileURL(`${cliRoot}/`).href;

describe('isPyricEsmPackageSpecifier and resolveUnmapped CJS fallback', () => {
  it('matches only Pyric ESM runtime packages and their subpaths', () => {
    for (const allowed of [
      'pyric',
      'pyric/storage/internal',
      'pyric/sandbox',
      'pyric/app/internal',
      'pyric-admin',
      'pyric-admin/app',
      '@pyric/cli',
      '@pyric/cli/remote',
      '@pyric/rules',
      '@pyric/rules/internal/auth',
    ]) {
      expect(isPyricEsmPackageSpecifier(allowed), allowed).toBe(true);
    }

    for (const rejected of [
      '',
      './pyric',
      '../pyric/sandbox',
      '/pyric/sandbox',
      '#pyric',
      'file:///tmp/pyric/index.js',
      'node:fs',
      'firebase/app',
      'firebase-admin/app',
      'pyric-other',
      'pyric-other/subpath',
      '@pyric',
      '@pyric/other',
      '@pyric/other/subpath',
      'express',
    ]) {
      expect(isPyricEsmPackageSpecifier(rejected), rejected).toBe(false);
    }
  });

  it('falls back under CJS require conditions in Node for Pyric packages, and rethrows for ESM, unexported, or foreign packages', () => {
    const mappedResolveDist = pathToFileURL(join(cliRoot, 'dist/register/mapped-resolve.js')).href;
    const cliStorageUrl = pathToFileURL(join(cliRoot, 'dist/remote/storage.js')).href;
    const pyricListenerUrl = pathToFileURL(join(repoRoot, 'packages/pyric/dist/firestore/listeners.js')).href;
    const probe = [
      `const { createFirebaseSpecifierResolver } = await import(${JSON.stringify(mappedResolveDist)});`,
      'const resolver = createFirebaseSpecifierResolver({',
      '  getSandbox: () => "remote:http://127.0.0.1:5000",',
      '  getAiMode: () => "sandbox",',
      '  appImporterUrls: [],',
      `  cliPackageRootUrl: ${JSON.stringify(cliPackageRootUrl)},`,
      `  resolveParentUrl: ${JSON.stringify(registerUrl)},`,
      '});',
      'const nextResolve = (specifier) => {',
      '  throw Object.assign(new Error("Package subpath not exported: " + specifier), {',
      '    code: "ERR_PACKAGE_PATH_NOT_EXPORTED",',
      '  });',
      '};',
      'function tryResolve(specifier, parentURL, conditions) {',
      '  try {',
      '    return { ok: true, res: resolver(specifier, { parentURL, conditions }, nextResolve) };',
      '  } catch (err) {',
      '    return { ok: false, code: err?.code ?? String(err) };',
      '  }',
      '}',
      `const cliParent = ${JSON.stringify(cliStorageUrl)};`,
      `const cliParentWithQuery = ${JSON.stringify(`${cliStorageUrl}?namespace=tsx`)};`,
      `const pyricParent = ${JSON.stringify(pyricListenerUrl)};`,
      'const cjs = ["require", "node", "node-addons", "module-sync"];',
      'const esm = ["node", "import"];',
      'console.log(JSON.stringify({',
      '  storageInternal: tryResolve("pyric/storage/internal", cliParent, cjs),',
      '  storageInternalQuery: tryResolve("pyric/storage/internal", cliParentWithQuery, cjs),',
      '  sandbox: tryResolve("pyric/sandbox", cliParent, cjs),',
      '  adminApp: tryResolve("pyric-admin/app", cliParent, cjs),',
      '  cliRemote: tryResolve("@pyric/cli/remote", cliParent, cjs),',
      '  rulesAuth: tryResolve("@pyric/rules/internal/auth", pyricParent, cjs),',
      '  esmStillThrows: tryResolve("pyric/storage/internal", cliParent, esm),',
      '  barePyricThrows: tryResolve("pyric", cliParent, cjs),',
      '  unexportedThrows: tryResolve("pyric/not-a-real-subpath", cliParent, cjs),',
      '  foreignThrows: tryResolve("other-esm-only/subpath", cliParent, cjs),',
      '}));',
    ].join('\n');

    const result = spawnSync(resolveNodeExecutable(), ['--input-type=module', '-e', probe], {
      cwd: cliRoot,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(result.status, result.stderr).toBe(0);
    const out = JSON.parse(result.stdout.trim()) as Record<
      string,
      { ok: boolean; res?: { url: string; shortCircuit?: boolean }; code?: string }
    >;

    expect(out.storageInternal?.ok).toBe(true);
    expect(out.storageInternal?.res?.shortCircuit).toBe(true);
    expect(out.storageInternal?.res?.url).toMatch(/\/pyric\/dist\/storage\/internal\.js$/);

    expect(out.storageInternalQuery?.ok).toBe(true);
    expect(out.storageInternalQuery?.res?.url).toMatch(/\/pyric\/dist\/storage\/internal\.js$/);

    expect(out.sandbox?.ok).toBe(true);
    expect(out.sandbox?.res?.url).toMatch(/\/pyric\/dist\/sandbox\/index\.js$/);

    expect(out.adminApp?.ok).toBe(true);
    expect(out.adminApp?.res?.url).toMatch(/\/pyric-admin\/dist\/app\/index\.js$/);

    expect(out.cliRemote?.ok).toBe(true);
    expect(out.cliRemote?.res?.url).toMatch(/\/cli\/dist\/remote\/index\.js$/);

    expect(out.rulesAuth?.ok).toBe(true);
    expect(out.rulesAuth?.res?.url).toMatch(/\/rules\/dist\/internal\/auth\.js$/);

    expect(out.esmStillThrows).toEqual({ ok: false, code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
    expect(out.barePyricThrows).toEqual({ ok: false, code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
    expect(out.unexportedThrows).toEqual({ ok: false, code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
    expect(out.foreignThrows).toEqual({ ok: false, code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  });

  it('passes through when nextResolve already succeeds', () => {
    const resolver = createFirebaseSpecifierResolver({
      getSandbox: () => 'remote:http://127.0.0.1:5000',
      getAiMode: () => 'sandbox',
      appImporterUrls: [],
      cliPackageRootUrl,
      resolveParentUrl: registerUrl,
    });
    const resolved = { url: 'file:///resolved/pyric/storage/internal.js' };
    const nextResolve: Parameters<SyncResolve>[2] = () => resolved;
    expect(
      resolver('pyric/storage/internal', { parentURL: registerUrl, conditions: ['node', 'require'] }, nextResolve),
    ).toBe(resolved);
  });
});

describe('@pyric/cli/register under tsx-style CJS transpilation (real Node subprocess)', () => {
  let fixtureDir = '';
  let host: InMemoryRemoteHost | undefined;

  beforeAll(async () => {
    if (!existsSync(registerDist)) {
      throw new Error(`Missing built register entry: ${registerDist}`);
    }
    fixtureDir = realpathSync(mkdtempSync(join(tmpdir(), 'pyric-register-tsx-cjs-')));
    const nm = join(fixtureDir, 'node_modules');
    mkdirSync(join(nm, '@pyric'), { recursive: true });
    symlinkSync(join(repoRoot, 'packages/pyric'), join(nm, 'pyric'));
    symlinkSync(join(repoRoot, 'packages/pyric-admin'), join(nm, 'pyric-admin'));
    symlinkSync(join(repoRoot, 'packages/rules'), join(nm, '@pyric/rules'));
    symlinkSync(cliRoot, join(nm, '@pyric/cli'));

    writeFileSync(
      join(fixtureDir, 'package.json'),
      JSON.stringify({ name: 'register-tsx-cjs-fixture', private: true }),
    );

    // Simulates `tsx/dist/register-*.cjs`: transpiles ESM `.js` files loaded
    // through CJS `require()` into CommonJS so every ESM import/re-export
    // (such as `pyric/storage/internal` and `pyric/sandbox`) executes through
    // CJS `require()` without the `import` condition.
    writeFileSync(
      join(fixtureDir, 'tsx-cjs-hook.cjs'),
      [
        "'use strict';",
        "const fs = require('node:fs');",
        "const Module = require('node:module');",
        "const { pathToFileURL } = require('node:url');",
        `const esbuild = require(${JSON.stringify(esbuildEntry)});`,
        'const loadedFiles = [];',
        'globalThis[Symbol.for("pyric.test.cjsLoadedFiles")] = loadedFiles;',
        'const origJs = Module._extensions[".js"];',
        'const pyricDistPattern = /\\/(?:packages\\/(?:cli|pyric|pyric-admin|rules)|node_modules\\/(?:pyric|pyric-admin|@pyric\\/(?:cli|rules)))\\/dist\\//;',
        'Module._extensions[".js"] = function tsxStyleJsLoader(mod, filename) {',
        '  const normalized = filename.replace(/\\\\/g, "/");',
        '  loadedFiles.push(normalized);',
        '  if (!pyricDistPattern.test(normalized)) {',
        '    return origJs(mod, filename);',
        '  }',
        '  const source = fs.readFileSync(filename, "utf8");',
        '  const transformed = esbuild.transformSync(source, {',
        '    loader: "js",',
        '    format: "cjs",',
        '    target: "node22",',
        '    sourcefile: filename,',
        '    define: { "import.meta.url": JSON.stringify(pathToFileURL(filename).href) },',
        '  });',
        '  mod._compile(transformed.code, filename);',
        '};',
      ].join('\n'),
    );

    host = await startInMemoryRemoteHost({
      projectKey: fixtureDir,
      projectId: 'demo-tsx-cjs',
    });
  });

  afterAll(async () => {
    await host?.stop();
    if (fixtureDir !== '') {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  function runNodeAsync(
    args: readonly string[],
    envOverrides: Record<string, string | undefined>,
  ): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolveRun, rejectRun) => {
      const child = spawn(resolveNodeExecutable(), [...args], {
        cwd: fixtureDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          NODE_ENV: undefined,
          NODE_OPTIONS: undefined,
          PYRIC_SANDBOX: undefined,
          PYRIC_SANDBOX_FORCE: undefined,
          ...envOverrides,
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        rejectRun(new Error(`node subprocess timed out:\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
      }, 30_000);
      child.once('error', (err) => {
        clearTimeout(timer);
        rejectRun(err);
      });
      child.once('close', (status) => {
        clearTimeout(timer);
        resolveRun({ status, stdout, stderr });
      });
    });
  }

  it('loads ../remote/lazy.js (not ../remote/index.js) and completes an admin Firestore round-trip under tsx-style CJS require', async () => {
    const scriptPath = join(fixtureDir, 'esm-admin.mjs');
    writeFileSync(
      scriptPath,
      [
        'import { initializeApp } from "firebase-admin/app";',
        'import { getFirestore } from "firebase-admin/firestore";',
        'const app = initializeApp({ projectId: "demo-tsx-cjs" });',
        'const db = getFirestore(app);',
        'await db.doc("items/from-esm").set({ source: "esm-tsx" });',
        'const snap = await db.doc("items/from-esm").get();',
        'const loaded = globalThis[Symbol.for("pyric.test.cjsLoadedFiles")] ?? [];',
        'console.log("OUT " + JSON.stringify({',
        '  data: snap.data(),',
        '  loadedLazy: loaded.some((f) => f.endsWith("/dist/remote/lazy.js")),',
        '  loadedBarrel: loaded.some((f) => f.endsWith("/dist/remote/index.js")),',
        '  loadedLocalStorageUrl: loaded.some((f) => f.endsWith("/dist/remote/local-storage-url.js")),',
        '}));',
        'process.exit(0);',
      ].join('\n'),
    );

    const res = await runNodeAsync(
      ['--import', registerUrl, '--require', join(fixtureDir, 'tsx-cjs-hook.cjs'), scriptPath],
      { PYRIC_SANDBOX: `remote:${host!.origin}`, PYRIC_SANDBOX_INSTANCE: host!.instanceId },
    );
    expect(res.status, res.stderr).toBe(0);
    const line = res.stdout.split('\n').find((entry) => entry.startsWith('OUT '));
    expect(line, res.stdout).toBeDefined();
    expect(JSON.parse(line!.slice('OUT '.length))).toEqual({
      data: { source: 'esm-tsx' },
      loadedLazy: true,
      loadedBarrel: false,
      loadedLocalStorageUrl: false,
    });
  }, 30_000);

  it('completes CJS require() of firebase-admin/* and firebase/* under tsx-style CJS transpilation', async () => {
    const scriptPath = join(fixtureDir, 'cjs-both.cjs');
    writeFileSync(
      scriptPath,
      [
        '"use strict";',
        'const { initializeApp: initAdmin } = require("firebase-admin/app");',
        'const { getFirestore: getAdminDb } = require("firebase-admin/firestore");',
        'const { initializeApp: initClient } = require("firebase/app");',
        'const { doc, getDoc, getFirestore: getClientDb, setDoc } = require("firebase/firestore");',
        '(async () => {',
        '  const adminApp = initAdmin({ projectId: "demo-tsx-cjs" });',
        '  const adminDb = getAdminDb(adminApp);',
        '  await adminDb.doc("items/from-cjs-admin").set({ via: "admin-cjs" });',
        '  const clientApp = initClient({ apiKey: "demo", projectId: "demo-tsx-cjs" });',
        '  const clientDb = getClientDb(clientApp);',
        '  await setDoc(doc(clientDb, "items/from-cjs-client"), { via: "client-cjs" });',
        '  const clientReadAdmin = (await getDoc(doc(clientDb, "items/from-cjs-admin"))).data();',
        '  const adminReadClient = (await adminDb.doc("items/from-cjs-client").get()).data();',
        '  const loaded = globalThis[Symbol.for("pyric.test.cjsLoadedFiles")] ?? [];',
        '  console.log("OUT " + JSON.stringify({',
        '    clientReadAdmin,',
        '    adminReadClient,',
        '    loadedLazy: loaded.some((f) => f.endsWith("/dist/remote/lazy.js")),',
        '    loadedBarrel: loaded.some((f) => f.endsWith("/dist/remote/index.js")),',
        '  }));',
        '  process.exit(0);',
        '})().catch((err) => { console.error(err); process.exit(1); });',
      ].join('\n'),
    );

    const res = await runNodeAsync(
      ['--import', registerUrl, '--require', join(fixtureDir, 'tsx-cjs-hook.cjs'), scriptPath],
      { PYRIC_SANDBOX: `remote:${host!.origin}`, PYRIC_SANDBOX_INSTANCE: host!.instanceId },
    );
    expect(res.status, res.stderr).toBe(0);
    const line = res.stdout.split('\n').find((entry) => entry.startsWith('OUT '));
    expect(line, res.stdout).toBeDefined();
    expect(JSON.parse(line!.slice('OUT '.length))).toEqual({
      clientReadAdmin: { via: 'admin-cjs' },
      adminReadClient: { via: 'client-cjs' },
      loadedLazy: true,
      loadedBarrel: false,
    });
  }, 30_000);

  it('preserves ESM-only ERR_PACKAGE_PATH_NOT_EXPORTED when register is inactive and for unexported subpaths when active', async () => {
    const probePath = join(fixtureDir, 'direct-cjs-probe.cjs');
    writeFileSync(
      probePath,
      [
        '"use strict";',
        'function probe(spec) {',
        '  try {',
        '    const mod = require(spec);',
        '    return { ok: true, keys: Object.keys(mod).length };',
        '  } catch (err) {',
        '    return { ok: false, code: err && err.code };',
        '  }',
        '}',
        'console.log("OUT " + JSON.stringify({',
        '  storageInternal: probe("pyric/storage/internal"),',
        '  barePyric: probe("pyric"),',
        '  missingSubpath: probe("pyric/nonexistent"),',
        '}));',
      ].join('\n'),
    );

    const active = await runNodeAsync(['--import', registerUrl, probePath], { PYRIC_SANDBOX: 'local' });
    expect(active.status, active.stderr).toBe(0);
    const activeLine = active.stdout.split('\n').find((entry) => entry.startsWith('OUT '));
    const activeOut = JSON.parse(activeLine!.slice('OUT '.length)) as {
      storageInternal: { ok: boolean; keys?: number };
      barePyric: { ok: boolean; code?: string };
      missingSubpath: { ok: boolean; code?: string };
    };
    expect(activeOut.storageInternal.ok).toBe(true);
    expect((activeOut.storageInternal.keys ?? 0) > 0).toBe(true);
    expect(activeOut.barePyric).toEqual({ ok: false, code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
    expect(activeOut.missingSubpath).toEqual({ ok: false, code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });

    const inactive = await runNodeAsync(['--import', registerUrl, probePath], {});
    expect(inactive.status, inactive.stderr).toBe(0);
    const inactiveLine = inactive.stdout.split('\n').find((entry) => entry.startsWith('OUT '));
    expect(JSON.parse(inactiveLine!.slice('OUT '.length))).toEqual({
      storageInternal: { ok: false, code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' },
      barePyric: { ok: false, code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' },
      missingSubpath: { ok: false, code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' },
    });
  }, 30_000);
});
