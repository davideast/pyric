/**
 * End-to-end Vite dev SSR regression test for externalized third-party packages
 * importing `firebase/*` and `firebase-admin/*` (#1143).
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  createPrivateJobTmpDir,
  removePrivateJobTmpDir,
} from '../../../../scripts/lib/private-job-tmpdir.ts';
import { resolveNodeExecutable } from './require-node-on-path.js';

const CLI_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const VITE_PLUGIN_URL = new URL('../../dist/serve/vite-plugin.js', import.meta.url).href;
const LIVE_VITE_URL = new URL('../../../live/dist/vite.js', import.meta.url).href;

const activeTmpDirs: string[] = [];

afterEach(() => {
  while (activeTmpDirs.length > 0) {
    const dir = activeTmpDirs.pop();
    if (dir !== undefined) removePrivateJobTmpDir(dir);
  }
});

function writeExternalPackages(appRoot: string): void {
  const esmDir = path.join(appRoot, 'node_modules', 'ext-esm-helper');
  mkdirSync(esmDir, { recursive: true });
  writeFileSync(
    path.join(esmDir, 'package.json'),
    JSON.stringify({ name: 'ext-esm-helper', version: '1.0.0', type: 'module', main: './index.js' }),
  );
  writeFileSync(
    path.join(esmDir, 'index.js'),
    [
      "import { getApps, initializeApp } from 'firebase/app';",
      "import { getAuth, signInAnonymously } from 'firebase/auth';",
      "import { getDatabase, ref, set, get } from 'firebase/database';",
      "import { doc, getFirestore, setDoc, getDoc } from 'firebase/firestore';",
      "import { getApps as getAdminApps, initializeApp as initAdminApp } from 'firebase-admin/app';",
      "import { getAuth as getAdminAuth } from 'firebase-admin/auth';",
      "import { getDatabase as getAdminDatabase } from 'firebase-admin/database';",
      "import { getFirestore as getAdminFirestore } from 'firebase-admin/firestore';",
      '',
      'const cfg = {',
      "  apiKey: 'demo-key',",
      "  appId: '1:1:web:1',",
      "  projectId: 'demo-ext-ssr',",
      "  databaseURL: 'https://demo-ext-ssr-default-rtdb.firebaseio.com',",
      '};',
      '',
      'export async function exerciseClientAndAdmin(tag) {',
      '  const app = getApps()[0] ?? initializeApp(cfg);',
      '  const auth = getAuth(app);',
      '  const uid = auth.currentUser?.uid ?? (await signInAnonymously(auth)).user.uid;',
      '  const db = getDatabase(app);',
      '  await set(ref(db, `users/${uid}/${tag}`), { from: `esm-${tag}` });',
      '  const rtdbClient = (await get(ref(db, `users/${uid}/${tag}`))).val();',
      '  const fs = getFirestore(app);',
      '  await setDoc(doc(fs, "users", uid, "items", tag), { from: `esm-${tag}` });',
      '  const fsClient = (await getDoc(doc(fs, "users", uid, "items", tag))).data() ?? null;',
      "  const adminApp = getAdminApps().find((a) => a.name === 'ext-esm-admin') ?? initAdminApp(cfg, 'ext-esm-admin');",
      '  const adminUser = await getAdminAuth(adminApp).getUser(uid);',
      '  const rtdbAdmin = (await getAdminDatabase(adminApp).ref(`users/${uid}/${tag}`).get()).val();',
      '  const fsAdmin = (await getAdminFirestore(adminApp).doc(`users/${uid}/items/${tag}`).get()).data() ?? null;',
      '  return { uid, matchedAdminUid: adminUser.uid === uid, rtdbClient, fsClient, rtdbAdmin, fsAdmin };',
      '}',
    ].join('\n'),
  );

  const cjsDir = path.join(appRoot, 'node_modules', 'ext-cjs-helper');
  mkdirSync(cjsDir, { recursive: true });
  writeFileSync(
    path.join(cjsDir, 'package.json'),
    JSON.stringify({ name: 'ext-cjs-helper', version: '1.0.0', type: 'commonjs', main: './index.cjs' }),
  );
  writeFileSync(
    path.join(cjsDir, 'index.cjs'),
    [
      "const { getApps, initializeApp } = require('firebase/app');",
      "const { getAuth, signInAnonymously } = require('firebase/auth');",
      "const { getDatabase, ref, set, get } = require('firebase/database');",
      "const { getApps: getAdminApps, initializeApp: initAdminApp } = require('firebase-admin/app');",
      "const { getDatabase: getAdminDatabase } = require('firebase-admin/database');",
      '',
      'const cfg = {',
      "  apiKey: 'demo-key',",
      "  appId: '1:1:web:1',",
      "  projectId: 'demo-ext-ssr',",
      "  databaseURL: 'https://demo-ext-ssr-default-rtdb.firebaseio.com',",
      '};',
      '',
      'exports.exerciseCjs = async function exerciseCjs(tag) {',
      '  const app = getApps()[0] ?? initializeApp(cfg);',
      '  const auth = getAuth(app);',
      '  const uid = auth.currentUser?.uid ?? (await signInAnonymously(auth)).user.uid;',
      '  await set(ref(getDatabase(app), `users/${uid}/${tag}`), { from: `cjs-${tag}` });',
      '  const clientVal = (await get(ref(getDatabase(app), `users/${uid}/${tag}`))).val();',
      "  const adminApp = getAdminApps().find((a) => a.name === 'ext-cjs-admin') ?? initAdminApp(cfg, 'ext-cjs-admin');",
      '  const adminVal = (await getAdminDatabase(adminApp).ref(`users/${uid}/${tag}`).get()).val();',
      '  return { uid, clientVal, adminVal };',
      '};',
    ].join('\n'),
  );

  const stopDir = path.join(appRoot, 'node_modules', 'ext-stop-helper');
  mkdirSync(stopDir, { recursive: true });
  writeFileSync(
    path.join(stopDir, 'package.json'),
    JSON.stringify({ name: 'ext-stop-helper', version: '1.0.0', type: 'module', main: './index.js' }),
  );
  writeFileSync(
    path.join(stopDir, 'index.js'),
    [
      'export async function probeStops() {',
      '  const out = {};',
      "  for (const [label, loader] of [['installations', () => import('firebase/installations')], ['atFirebaseApp', () => import('@firebase/app')], ['adminAlias', () => import('admin-alias/app')]]) {",
      '    try { await loader(); out[label] = "loaded"; }',
      '    catch (err) { out[label] = err?.code ?? String(err); }',
      '  }',
      '  return out;',
      '}',
    ].join('\n'),
  );
}

function createFixture(): string {
  const scratchRoot = createPrivateJobTmpDir('vite-ssr-ext-firebase');
  activeTmpDirs.push(scratchRoot);

  const requireFromCli = createRequire(path.join(CLI_ROOT, 'package.json'));
  const realFirebaseRoot = path.dirname(requireFromCli.resolve('firebase/package.json'));
  const realAdminRoot = path.dirname(requireFromCli.resolve('firebase-admin/package.json'));
  const requireFromFb = createRequire(path.join(realFirebaseRoot, 'package.json'));
  const atFirebaseApp = path.dirname(requireFromFb.resolve('@firebase/app').replace(/\/dist\/.*$/, '/package.json'));
  const viteRoot = path.dirname(requireFromCli.resolve('vite/package.json'));

  const appRoot = path.join(scratchRoot, 'app');
  mkdirSync(path.join(appRoot, 'src'), { recursive: true });
  mkdirSync(path.join(appRoot, 'node_modules', '@pyric'), { recursive: true });
  mkdirSync(path.join(appRoot, 'node_modules', '@firebase'), { recursive: true });

  symlinkSync(CLI_ROOT, path.join(appRoot, 'node_modules', '@pyric', 'cli'));
  symlinkSync(fileURLToPath(new URL('../../../live', import.meta.url)), path.join(appRoot, 'node_modules', '@pyric', 'live'));
  symlinkSync(fileURLToPath(new URL('../../../pyric', import.meta.url)), path.join(appRoot, 'node_modules', 'pyric'));
  symlinkSync(fileURLToPath(new URL('../../../pyric-admin', import.meta.url)), path.join(appRoot, 'node_modules', 'pyric-admin'));
  symlinkSync(realFirebaseRoot, path.join(appRoot, 'node_modules', 'firebase'));
  symlinkSync(realAdminRoot, path.join(appRoot, 'node_modules', 'firebase-admin'));
  symlinkSync(realAdminRoot, path.join(appRoot, 'node_modules', 'admin-alias'));
  symlinkSync(atFirebaseApp, path.join(appRoot, 'node_modules', '@firebase', 'app'));
  symlinkSync(viteRoot, path.join(appRoot, 'node_modules', 'vite'));

  writeExternalPackages(appRoot);

  writeFileSync(path.join(appRoot, 'package.json'), JSON.stringify({ name: 'ext-ssr-app', private: true, type: 'module' }));
  writeFileSync(path.join(appRoot, '.firebaserc'), JSON.stringify({ projects: { default: 'demo-ext-ssr' } }));
  writeFileSync(
    path.join(appRoot, 'firebase.json'),
    JSON.stringify({ database: { rules: 'database.rules.json' }, firestore: { rules: 'firestore.rules' } }),
  );
  writeFileSync(
    path.join(appRoot, 'database.rules.json'),
    JSON.stringify({
      rules: { users: { $uid: { '.read': 'auth != null && auth.uid === $uid', '.write': 'auth != null && auth.uid === $uid' } } },
    }),
  );
  writeFileSync(
    path.join(appRoot, 'firestore.rules'),
    [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    match /users/{uid}/items/{id} { allow read, write: if request.auth != null && request.auth.uid == uid; }',
      '  }',
      '}',
    ].join('\n'),
  );
  writeFileSync(path.join(appRoot, 'index.html'), '<!doctype html><html><body></body></html>\n');

  writeFileSync(
    path.join(appRoot, 'src', 'ssr-entry.js'),
    [
      "import { exerciseClientAndAdmin } from 'ext-esm-helper';",
      "import { exerciseCjs } from 'ext-cjs-helper';",
      "import { probeStops } from 'ext-stop-helper';",
      "import { Worker } from 'node:worker_threads';",
      "export async function runEsm(tag) { return exerciseClientAndAdmin(tag); }",
      "export async function runCjs(tag) { return exerciseCjs(tag); }",
      "export async function runStops() { return probeStops(); }",
      'export function runWorker(tag) {',
      '  return new Promise((resolve, reject) => {',
      "    const w = new Worker(new URL('./worker.mjs', import.meta.url), { workerData: { tag } });",
      "    w.once('message', resolve); w.once('error', reject);",
      '  });',
      '}',
    ].join('\n'),
  );

  writeFileSync(
    path.join(appRoot, 'src', 'worker.mjs'),
    [
      "import { parentPort, workerData } from 'node:worker_threads';",
      "import { exerciseClientAndAdmin } from 'ext-esm-helper';",
      'const result = await exerciseClientAndAdmin(workerData.tag);',
      'parentPort.postMessage(result);',
    ].join('\n'),
  );

  return appRoot;
}

const NODE_E2E_RUNNER = String.raw`
import net from 'node:net';
import { createServer } from 'vite';

const [pluginUrl, liveViteUrl, appRoot, mode] = process.argv.slice(2);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const nonLoopbackHosts = [];
const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const list = Array.isArray(args[0]) ? args[0] : args;
  const first = list[0];
  const isIpc = typeof first === 'object' && first !== null && first.path !== undefined && first.port === undefined;
  const host = typeof first === 'object' && first !== null && !isIpc
    ? (first.host ?? 'localhost')
    : (typeof list[1] === 'string' ? list[1] : '127.0.0.1');
  if (!isIpc && !LOOPBACK.has(host)) {
    nonLoopbackHosts.push(host);
    throw new Error('Blocked outbound connection to ' + host);
  }
  return origConnect.apply(this, args);
};

const { pyric } = await import(pluginUrl);
const { pyricLive } = await import(liveViteUrl);

async function start(plugins) {
  const server = await createServer({
    root: appRoot,
    configFile: false,
    envFile: false,
    logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0, strictPort: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins,
  });
  await new Promise((resolve, reject) => {
    server.httpServer.once('error', reject);
    server.httpServer.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

if (mode === 'hosted') {
  const hosted = await start([pyric({ ui: false, hosted: true, persist: false, functions: false, project: 'demo-ext-ssr' })]);
  let hostedReport;
  try {
    const mod = await hosted.ssrLoadModule('/src/ssr-entry.js');
    const esm = await mod.runEsm('main-esm');
    const cjs = await mod.runCjs('main-cjs');
    const worker = await mod.runWorker('worker-esm');
    const stops = await mod.runStops();
    hostedReport = { esm, cjs, worker, stops };
  } finally {
    await hosted.close();
  }
  process.stdout.write('EXT_SSR_REPORT ' + JSON.stringify({ hostedReport, nonLoopbackHosts }) + '\n');
} else if (mode === 'shared-worker') {
  const sharedWorker = await start([pyric({ ui: false, hosted: false, persist: false, functions: false, project: 'demo-ext-ssr' })]);
  let swReport;
  try {
    const captureRefusal = async (fn) => {
      try { await fn(); return { ok: true }; }
      catch (err) { return { ok: false, code: err?.code ?? null, message: String(err?.message ?? err) }; }
    };
    const { exerciseClientAndAdmin } = await import('ext-esm-helper');
    const swClient = await captureRefusal(() => exerciseClientAndAdmin('sw'));
    const { getApps, initializeApp } = await import('firebase-admin/app');
    const { getDatabase } = await import('firebase-admin/database');
    const swAdmin = await captureRefusal(async () => {
      const app = getApps().find((a) => a.name === 'sw-admin') ?? initializeApp({ projectId: 'demo-ext-ssr' }, 'sw-admin');
      return getDatabase(app).ref('x').get();
    });
    swReport = { swClient, swAdmin };
  } finally {
    await sharedWorker.close();
  }
  process.stdout.write('EXT_SSR_REPORT ' + JSON.stringify({ swReport, nonLoopbackHosts }) + '\n');
} else if (mode === 'live') {
  const live = await start([pyricLive({ ui: false, persist: false, functions: false, project: 'demo-ext-ssr' })]);
  let liveReport;
  try {
    const captureCode = async (spec) => {
      try { await import(spec); return 'loaded'; }
      catch (err) { return err?.code ?? String(err); }
    };
    liveReport = {
      db: await captureCode('firebase/database'),
      admin: await captureCode('firebase-admin/app'),
    };
  } finally {
    await live.close();
  }
  process.stdout.write('EXT_SSR_REPORT ' + JSON.stringify({ liveReport, nonLoopbackHosts }) + '\n');
}
`;

function runMode<T>(runnerPath: string, appRoot: string, mode: 'hosted' | 'shared-worker' | 'live'): T {
  const nodeBin = resolveNodeExecutable();
  const result = spawnSync(
    nodeBin,
    [runnerPath, VITE_PLUGIN_URL, LIVE_VITE_URL, appRoot, mode],
    {
      cwd: appRoot,
      env: { ...process.env, NODE_OPTIONS: undefined, PYRIC_SANDBOX: undefined },
      encoding: 'utf8',
      timeout: 60_000,
    },
  );
  expect(result.status, result.stderr).toBe(0);
  const line = result.stdout.split('\n').find((entry) => entry.startsWith('EXT_SSR_REPORT '));
  expect(line, result.stdout).toBeDefined();
  return JSON.parse((line ?? 'EXT_SSR_REPORT {}').slice('EXT_SSR_REPORT '.length)) as T;
}

describe('Vite dev SSR externalized third-party Firebase packages (#1143)', () => {
  it('routes ESM, CJS, and Worker externalized packages to the hosted sandbox while keeping stops, SharedWorker refusals, and @pyric/live intact', () => {
    const appRoot = createFixture();
    const runnerPath = path.join(appRoot, 'runner.mjs');
    writeFileSync(runnerPath, NODE_E2E_RUNNER);

    const hosted = runMode<{
      hostedReport: {
        esm: { uid: string; matchedAdminUid: boolean; rtdbClient: unknown; fsClient: unknown; rtdbAdmin: unknown; fsAdmin: unknown };
        cjs: { uid: string; clientVal: unknown; adminVal: unknown };
        worker: { uid: string; matchedAdminUid: boolean; rtdbClient: unknown; fsClient: unknown; rtdbAdmin: unknown; fsAdmin: unknown };
        stops: Record<string, string>;
      };
      nonLoopbackHosts: string[];
    }>(runnerPath, appRoot, 'hosted');

    const sw = runMode<{
      swReport: {
        swClient: { ok: boolean; code: string | null; message: string };
        swAdmin: { ok: boolean; code: string | null; message: string };
      };
      nonLoopbackHosts: string[];
    }>(runnerPath, appRoot, 'shared-worker');

    const live = runMode<{
      liveReport: { db: string; admin: string };
      nonLoopbackHosts: string[];
    }>(runnerPath, appRoot, 'live');

    expect(hosted.nonLoopbackHosts).toEqual([]);
    expect(sw.nonLoopbackHosts).toEqual([]);
    expect(live.nonLoopbackHosts).toEqual([]);
    expect(hosted.hostedReport.esm.matchedAdminUid).toBe(true);
    expect(hosted.hostedReport.esm.rtdbClient).toEqual({ from: 'esm-main-esm' });
    expect(hosted.hostedReport.esm.fsClient).toEqual({ from: 'esm-main-esm' });
    expect(hosted.hostedReport.esm.rtdbAdmin).toEqual({ from: 'esm-main-esm' });
    expect(hosted.hostedReport.esm.fsAdmin).toEqual({ from: 'esm-main-esm' });

    expect(hosted.hostedReport.cjs.clientVal).toEqual({ from: 'cjs-main-cjs' });
    expect(hosted.hostedReport.cjs.adminVal).toEqual({ from: 'cjs-main-cjs' });

    expect(hosted.hostedReport.worker.matchedAdminUid).toBe(true);
    expect(hosted.hostedReport.worker.rtdbClient).toEqual({ from: 'esm-worker-esm' });
    expect(hosted.hostedReport.worker.fsAdmin).toEqual({ from: 'esm-worker-esm' });

    expect(hosted.hostedReport.stops).toEqual({
      installations: 'PYRIC_REAL_SDK_STOPPED',
      atFirebaseApp: 'PYRIC_REAL_SDK_STOPPED',
      adminAlias: 'PYRIC_REAL_SDK_STOPPED',
    });

    expect(sw.swReport.swClient.ok).toBe(false);
    expect(sw.swReport.swClient.code).toBe('failed-precondition');
    expect(sw.swReport.swClient.message).toContain('hosted: true');
    expect(sw.swReport.swAdmin.ok).toBe(false);
    expect(sw.swReport.swAdmin.code).toBe('failed-precondition');
    expect(sw.swReport.swAdmin.message).toContain('hosted: true');

    expect(live.liveReport).toEqual({
      db: 'PYRIC_LIVE_REFUSED',
      admin: 'PYRIC_LIVE_REFUSED',
    });
  }, 90_000);
});
