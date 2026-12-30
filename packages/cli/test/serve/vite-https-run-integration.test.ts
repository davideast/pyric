/**
 * End-to-end Node integration tests for self-signed HTTPS Vite dev servers
 * (including plugin-generated certificates installed via `setSecureContext`,
 * matching `@vitejs/plugin-basic-ssl`) with `pyric run` and `@pyric/cli/register`.
 */
import { describe, expect, it } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useTempDirs } from '../use-temp-dirs.js';

const WORKSPACE_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const NODE_BIN = process.env.PYRIC_TEST_NODE ?? 'node';
const makeTempDir = useTempDirs('pyric-vite-https-run-');

function createSelfSignedCert(dir: string, prefix: string): { certPath: string; keyPath: string } {
  const certPath = join(dir, `${prefix}.pem`);
  const keyPath = join(dir, `${prefix}.key`);
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost,IP:127.0.0.1',
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ],
    { stdio: 'ignore' },
  );
  return { certPath, keyPath };
}

function writeViteAppFixture(appDir: string): void {
  mkdirSync(join(appDir, 'src'), { recursive: true });
  symlinkSync(join(WORKSPACE_ROOT, 'node_modules'), join(appDir, 'node_modules'), 'dir');
  writeFileSync(
    join(appDir, 'package.json'),
    JSON.stringify({ name: 'https-vite-run-fixture', private: true, type: 'module' }),
  );
  writeFileSync(join(appDir, '.firebaserc'), JSON.stringify({ projects: { default: 'demo-https' } }));
  writeFileSync(
    join(appDir, 'firebase.json'),
    JSON.stringify({
      database: { rules: 'database.rules.json' },
      firestore: { rules: 'firestore.rules' },
      storage: { rules: 'storage.rules' },
    }),
  );
  writeFileSync(
    join(appDir, 'database.rules.json'),
    JSON.stringify({
      rules: {
        items: { $id: { '.read': 'auth != null', '.write': 'auth != null' } },
      },
    }),
  );
  writeFileSync(
    join(appDir, 'firestore.rules'),
    [
      "rules_version = '2';",
      'service cloud.firestore {',
      '  match /databases/{database}/documents {',
      '    match /items/{id} { allow read, write: if request.auth != null; }',
      '    match /clientItems/{id} { allow read, write: if request.auth != null; }',
      '  }',
      '}',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(appDir, 'storage.rules'),
    [
      "rules_version = '2';",
      'service firebase.storage {',
      '  match /b/{bucket}/o {',
      '    match /uploads/{file} { allow read, write: if request.auth != null; }',
      '  }',
      '}',
      '',
    ].join('\n'),
  );
  writeFileSync(join(appDir, 'index.html'), '<!doctype html><html><body></body></html>\n');
}

const CHILD_WORKLOAD_SOURCE = [
  "import { initializeApp } from 'firebase-admin/app';",
  "import { getFirestore } from 'firebase-admin/firestore';",
  "import { getDatabase } from 'firebase-admin/database';",
  "import { getStorage } from 'firebase-admin/storage';",
  "import { initializeApp as initClientApp } from 'firebase/app';",
  "import { getAuth as getClientAuth, signInAnonymously } from 'firebase/auth';",
  "import { doc, getDoc, getFirestore as getClientFirestore, setDoc } from 'firebase/firestore';",
  '',
  'const [tag, hostOrigin, otherHttpsOrigin] = process.argv.slice(2);',
  "const adminApp = initializeApp({ projectId: 'demo-https', databaseURL: 'https://demo-https-default-rtdb.firebaseio.com', storageBucket: 'demo-https.appspot.com' });",
  '',
  'const db = getFirestore(adminApp);',
  "await db.doc('items/' + tag).set({ from: 'admin', tag });",
  "const fsSnap = await db.doc('items/' + tag).get();",
  '',
  'const rtdb = getDatabase(adminApp);',
  "await rtdb.ref('items/' + tag).set({ from: 'admin-rtdb', tag });",
  "const rtdbSnap = await rtdb.ref('items/' + tag).get();",
  '',
  'const bucket = getStorage(adminApp).bucket();',
  "const file = bucket.file('uploads/' + tag + '.txt');",
  "const payload = Buffer.from('https-byte-route-' + tag, 'utf8');",
  "await file.save(payload, { contentType: 'text/plain' });",
  'const [downloaded] = await file.download();',
  '',
  "const clientApp = initClientApp({ apiKey: 'demo', projectId: 'demo-https', databaseURL: 'https://demo-https-default-rtdb.firebaseio.com', storageBucket: 'demo-https.appspot.com' });",
  'await signInAnonymously(getClientAuth(clientApp));',
  'const clientFs = getClientFirestore(clientApp);',
  "await setDoc(doc(clientFs, 'clientItems', tag), { from: 'client', tag });",
  "const clientSnap = await getDoc(doc(clientFs, 'clientItems', tag));",
  '',
  'async function probeGlobalFetch(url) {',
  '  try {',
  '    const res = await fetch(url);',
  '    return { ok: true, status: res.status };',
  '  } catch (err) {',
  "    return { ok: false, code: err?.cause?.code ?? err?.code ?? '', message: String(err?.message ?? err) };",
  '  }',
  '}',
  'const globalHostFetch = await probeGlobalFetch(hostOrigin + "/__pyric/health");',
  'const globalOtherFetch = await probeGlobalFetch(otherHttpsOrigin + "/");',
  '',
  'console.log(JSON.stringify({',
  '  fsData: fsSnap.data(),',
  '  rtdbVal: rtdbSnap.val(),',
  "  storageText: downloaded.toString('utf8'),",
  '  clientFsData: clientSnap.data(),',
  '  globalHostFetch,',
  '  globalOtherFetch,',
  '}));',
].join('\n');

const DRIVER_SOURCE = [
  "import { spawn } from 'node:child_process';",
  "import { X509Certificate } from 'node:crypto';",
  "import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';",
  "import { createServer as createHttpsServer } from 'node:https';",
  "import { createServer as createNetServer } from 'node:net';",
  "import { join } from 'node:path';",
  "import { pathToFileURL } from 'node:url';",
  "import Module from 'node:module';",
  '',
  'const [wsRoot, appDir, childScript, ownCertPath, ownKeyPath, otherCertPath, otherKeyPath, unpinnedDir, mismatchedDir] = process.argv.slice(2);',
  'const cliBin = join(wsRoot, "packages/cli/dist/cli/index.js");',
  'const bases = [',
  "  pathToFileURL(join(wsRoot, 'packages/cli/package.json')).href,",
  "  pathToFileURL(join(wsRoot, 'packages/pyric/package.json')).href,",
  "  pathToFileURL(join(wsRoot, 'packages/pyric-admin/package.json')).href,",
  "  pathToFileURL(join(wsRoot, 'package.json')).href,",
  '];',
  'Module.registerHooks({',
  '  resolve(specifier, context, nextResolve) {',
  '    try { return nextResolve(specifier, context); } catch (err) {',
  "      const code = err && typeof err === 'object' ? err.code : undefined;",
  "      if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {",
  '        for (const parentURL of bases) {',
  '          try { return nextResolve(specifier, { ...context, parentURL }); } catch (inner) { if (!(inner instanceof Error)) throw inner; }',
  '        }',
  '      }',
  '      throw err;',
  '    }',
  '  },',
  '});',
  '',
  "const { createServer } = await import('vite');",
  "const { pyric } = await import('@pyric/cli/vite');",
  "const { connectRemoteSandbox } = await import(pathToFileURL(join(wsRoot, 'packages/cli/dist/remote/index.js')).href);",
  "const { processActivation } = await import('pyric/sandbox/internal');",
  '',
  'const ownCert = readFileSync(ownCertPath, "utf8");',
  'const ownKey = readFileSync(ownKeyPath, "utf8");',
  'const otherCert = readFileSync(otherCertPath, "utf8");',
  'const otherKey = readFileSync(otherKeyPath, "utf8");',
  'const ownFingerprint = new X509Certificate(ownCert).fingerprint256;',
  '',
  'function freePort() {',
  '  return new Promise((resolve, reject) => {',
  '    const srv = createNetServer();',
  "    srv.listen(0, '127.0.0.1', () => {",
  '      const port = srv.address().port;',
  '      srv.close((err) => (err ? reject(err) : resolve(port)));',
  '    });',
  '  });',
  '}',
  '',
  'function runCli(args, cwd) {',
  '  return new Promise((resolve) => {',
  '    const started = Date.now();',
  '    const env = { ...process.env };',
  '    delete env.NODE_OPTIONS;',
  '    delete env.PYRIC_SANDBOX;',
  '    delete env.PYRIC_SANDBOX_INSTANCE;',
  '    delete env.PYRIC_SESSION_TOKEN;',
  '    const child = spawn(process.execPath, [cliBin, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });',
  '    let stdout = "";',
  '    let stderr = "";',
  '    child.stdout.setEncoding("utf8");',
  '    child.stderr.setEncoding("utf8");',
  '    child.stdout.on("data", (d) => { stdout += d; });',
  '    child.stderr.on("data", (d) => { stderr += d; });',
  '    child.on("close", (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }));',
  '  });',
  '}',
  '',
  'function parseLastJsonLine(stdout) {',
  '  const lines = stdout.trim().split("\\n").map((l) => l.replace(/^\\[dev\\] /, "").trim()).filter(Boolean);',
  '  return JSON.parse(lines.at(-1) ?? "{}");',
  '}',
  '',
  '// Unpinned/impostor HTTPS server presenting a different self-signed cert.',
  'const otherServer = createHttpsServer({ key: otherKey, cert: otherCert }, (req, res) => {',
  '  res.writeHead(200, { "content-type": "application/json" });',
  '  res.end(JSON.stringify({ status: "ok", mode: "sandbox", instanceId: "impostor-1", sandboxConnected: true }));',
  '});',
  'await new Promise((r) => otherServer.listen(0, "127.0.0.1", r));',
  'const otherPort = otherServer.address().port;',
  'const otherOrigin = "https://127.0.0.1:" + otherPort;',
  '',
  '// Simulates @vitejs/plugin-basic-ssl: sets empty server.https in configResolved,',
  '// then attaches a generated self-signed cert via setSecureContext AFTER listening.',
  'const basicSslLikePlugin = {',
  '  name: "basic-ssl-like",',
  '  configResolved(config) {',
  '    config.server.https = Object.assign({}, config.server.https);',
  '  },',
  '  configureServer(server) {',
  '    server.httpServer?.once("listening", () => {',
  '      server.httpServer.setSecureContext({ key: ownKey, cert: ownCert });',
  '    });',
  '  },',
  '};',
  '',
  'const vitePort = await freePort();',
  'const viteServer = await createServer({',
  '  root: appDir,',
  '  configFile: false,',
  '  logLevel: "silent",',
  '  server: { port: vitePort, strictPort: true, host: "127.0.0.1" },',
  '  plugins: [pyric({ hosted: true, ui: false }), basicSslLikePlugin],',
  '});',
  'await viteServer.listen();',
  'const hostOrigin = "https://127.0.0.1:" + vitePort;',
  '',
  'const tlsPointerPath = join(appDir, ".pyric", "tls.json");',
  'const tlsPointerExists = existsSync(tlsPointerPath);',
  'const tlsPointerMode = tlsPointerExists ? (statSync(tlsPointerPath).mode & 0o777) : 0;',
  'const tlsPointerJson = tlsPointerExists ? JSON.parse(readFileSync(tlsPointerPath, "utf8")) : null;',
  '',
  '// Check Vite SSR in-process activation also captured the plugin-generated cert.',
  'const ssrHost = await processActivation().host();',
  'const ssrTrust = processActivation().hostTrust(hostOrigin + "/__pyric/init.json");',
  '',
  '// 1. Auto-discovery: `pyric run --wait=15 -- node child.mjs`',
  'const autoRun = await runCli(["run", "--wait=15", "--", process.execPath, childScript, "auto", hostOrigin, otherOrigin], appDir);',
  '',
  '// 2. Explicit `--sandbox https://localhost:<port>`',
  'const explicitHttpsRun = await runCli(["run", "--sandbox", "https://localhost:" + vitePort, "--wait=10", "--", process.execPath, childScript, "explicit", hostOrigin, otherOrigin], appDir);',
  '',
  '// 3. Scheme mismatch: `--sandbox http://localhost:<port>` must fail fast with actionable error',
  'const schemeMismatchRun = await runCli(["run", "--sandbox", "http://localhost:" + vitePort, "--wait=10", "--", process.execPath, "-e", "process.exit(0)"], appDir);',
  '',
  '// 4. Fail-closed: unpinned self-signed HTTPS server',
  'const unpinnedRun = await runCli(["run", "--sandbox", otherOrigin, "--", process.execPath, "-e", "process.exit(0)"], unpinnedDir);',
  '',
  '// 5. Fail-closed: workspace pointer pins ownCert while server presents otherCert',
  'mkdirSync(join(mismatchedDir, ".pyric"), { recursive: true });',
  'writeFileSync(join(mismatchedDir, ".pyric", "serve.json"), JSON.stringify({',
  '  url: otherOrigin,',
  '  mcpUrl: otherOrigin + "/__pyric/mcp",',
  '  port: otherPort,',
  '  pid: process.pid,',
  '  instanceId: "impostor-1",',
  '  token: "tok-impostor",',
  '}));',
  'writeFileSync(join(mismatchedDir, ".pyric", "tls.json"), JSON.stringify({',
  '  pid: process.pid,',
  '  port: otherPort,',
  '  url: otherOrigin,',
  '  instanceId: "impostor-1",',
  '  tls: { ca: [ownCert.trim()], fingerprint256: ownFingerprint },',
  '}));',
  'const mismatchedExplicitRun = await runCli(["run", "--sandbox", otherOrigin, "--", process.execPath, "-e", "process.exit(0)"], mismatchedDir);',
  'const mismatchedAutoRun = await runCli(["run", "--", process.execPath, "-e", "process.exit(0)"], mismatchedDir);',
  'let mismatchedDirectConnect = { ok: true };',
  'try {',
  '  const h = await connectRemoteSandbox({ url: otherOrigin, cwd: mismatchedDir });',
  '  h.close();',
  '} catch (err) {',
  '  mismatchedDirectConnect = { ok: false, message: String(err?.message ?? err) };',
  '}',
  '',
  'await viteServer.close();',
  'const tlsPointerRemovedAfterClose = !existsSync(tlsPointerPath);',
  'otherServer.closeAllConnections?.();',
  'await new Promise((r) => otherServer.close(r));',
  '',
  'console.log(JSON.stringify({',
  '  ownFingerprint,',
  '  tlsPointerExists,',
  '  tlsPointerMode,',
  '  tlsPointerFingerprint: tlsPointerJson?.tls?.fingerprint256 ?? null,',
  '  tlsPointerRemovedAfterClose,',
  '  ssrHost,',
  '  ssrTrustFingerprint: ssrTrust?.fingerprint256 ?? null,',
  '  autoRun: { code: autoRun.code, stderr: autoRun.stderr, data: autoRun.code === 0 ? parseLastJsonLine(autoRun.stdout) : null },',
  '  explicitHttpsRun: { code: explicitHttpsRun.code, stderr: explicitHttpsRun.stderr, data: explicitHttpsRun.code === 0 ? parseLastJsonLine(explicitHttpsRun.stdout) : null },',
  '  schemeMismatchRun: { code: schemeMismatchRun.code, stderr: schemeMismatchRun.stderr, ms: schemeMismatchRun.ms },',
  '  unpinnedRun: { code: unpinnedRun.code, stderr: unpinnedRun.stderr },',
  '  mismatchedExplicitRun: { code: mismatchedExplicitRun.code, stderr: mismatchedExplicitRun.stderr },',
  '  mismatchedAutoRun: { code: mismatchedAutoRun.code, stderr: mismatchedAutoRun.stderr },',
  '  mismatchedDirectConnect,',
  '}));',
].join('\n');

interface WorkloadData {
  fsData: { from: string; tag: string };
  rtdbVal: { from: string; tag: string };
  storageText: string;
  clientFsData: { from: string; tag: string };
  globalHostFetch: { ok: boolean; code?: string; message?: string };
  globalOtherFetch: { ok: boolean; code?: string; message?: string };
}

interface IntegrationReport {
  ownFingerprint: string;
  tlsPointerExists: boolean;
  tlsPointerMode: number;
  tlsPointerFingerprint: string | null;
  tlsPointerRemovedAfterClose: boolean;
  ssrHost: string;
  ssrTrustFingerprint: string | null;
  autoRun: { code: number; stderr: string; data: WorkloadData | null };
  explicitHttpsRun: { code: number; stderr: string; data: WorkloadData | null };
  schemeMismatchRun: { code: number; stderr: string; ms: number };
  unpinnedRun: { code: number; stderr: string };
  mismatchedExplicitRun: { code: number; stderr: string };
  mismatchedAutoRun: { code: number; stderr: string };
  mismatchedDirectConnect: { ok: boolean; message?: string };
}

describe('HTTPS Vite dev server with plugin-generated self-signed cert in pyric run and @pyric/cli/register', () => {
  it('captures plugin-generated cert to mode-600 .pyric/tls.json, runs Admin/Client ops over pinned TLS, detects scheme mismatch, and rejects unpinned/mismatched certs fail-closed', () => {
    const baseDir = makeTempDir('pyric-vite-https-e2e-');
    const appDir = join(baseDir, 'app');
    const unpinnedDir = join(baseDir, 'unpinned');
    const mismatchedDir = join(baseDir, 'mismatched');
    mkdirSync(appDir, { recursive: true });
    mkdirSync(unpinnedDir, { recursive: true });
    mkdirSync(mismatchedDir, { recursive: true });
    writeViteAppFixture(appDir);

    const own = createSelfSignedCert(baseDir, 'own');
    const other = createSelfSignedCert(baseDir, 'other');
    const childScript = join(appDir, 'child-workload.mjs');
    const driverScript = join(baseDir, 'driver.mjs');
    writeFileSync(childScript, CHILD_WORKLOAD_SOURCE, 'utf8');
    writeFileSync(driverScript, DRIVER_SOURCE, 'utf8');

    const result = spawnSync(
      NODE_BIN,
      [
        driverScript,
        WORKSPACE_ROOT,
        appDir,
        childScript,
        own.certPath,
        own.keyPath,
        other.certPath,
        other.keyPath,
        unpinnedDir,
        mismatchedDir,
      ],
      {
        cwd: baseDir,
        env: { ...process.env, NODE_OPTIONS: undefined, PYRIC_SANDBOX: undefined },
        encoding: 'utf8',
        timeout: 90_000,
      },
    );

    expect(result.status, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`).toBe(0);
    const report = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}') as IntegrationReport;

    // 1. Mode-600 workspace TLS pointer captured plugin-generated cert and cleaned up on close.
    expect(report.tlsPointerExists).toBe(true);
    expect(report.tlsPointerMode).toBe(0o600);
    expect(report.tlsPointerFingerprint).toBe(report.ownFingerprint);
    expect(report.tlsPointerRemovedAfterClose).toBe(true);
    expect(report.ssrHost).toStartWith('https://');
    expect(report.ssrTrustFingerprint).toBe(report.ownFingerprint);

    // 2. Auto-discovery `pyric run --wait -- ...` succeeded across Firestore, RTDB, Storage byte route, and client SDK,
    //    while leaving global Node TLS verification untouched.
    expect(report.autoRun.code, report.autoRun.stderr).toBe(0);
    expect(report.autoRun.data?.fsData).toEqual({ from: 'admin', tag: 'auto' });
    expect(report.autoRun.data?.rtdbVal).toEqual({ from: 'admin-rtdb', tag: 'auto' });
    expect(report.autoRun.data?.storageText).toBe('https-byte-route-auto');
    expect(report.autoRun.data?.clientFsData).toEqual({ from: 'client', tag: 'auto' });
    expect(report.autoRun.data?.globalHostFetch.ok).toBe(false);
    expect(report.autoRun.data?.globalOtherFetch.ok).toBe(false);

    // 3. Explicit `pyric run --sandbox https://localhost:<port>` succeeded end-to-end.
    expect(report.explicitHttpsRun.code, report.explicitHttpsRun.stderr).toBe(0);
    expect(report.explicitHttpsRun.data?.fsData).toEqual({ from: 'admin', tag: 'explicit' });
    expect(report.explicitHttpsRun.data?.rtdbVal).toEqual({ from: 'admin-rtdb', tag: 'explicit' });
    expect(report.explicitHttpsRun.data?.storageText).toBe('https-byte-route-explicit');
    expect(report.explicitHttpsRun.data?.clientFsData).toEqual({ from: 'client', tag: 'explicit' });
    expect(report.explicitHttpsRun.data?.globalHostFetch.ok).toBe(false);

    // 4. Scheme mismatch `pyric run --sandbox http://localhost:<port>` failed fast with actionable guidance.
    expect(report.schemeMismatchRun.code).toBe(2);
    expect(report.schemeMismatchRun.ms).toBeLessThan(6_000);
    expect(report.schemeMismatchRun.stderr).toContain('scheme mismatch');
    expect(report.schemeMismatchRun.stderr).toContain('--sandbox https://localhost:');
    expect(report.schemeMismatchRun.stderr).toContain('.pyric/serve.json');

    // 5. Unpinned and mismatched-pin loopback HTTPS servers are rejected fail-closed.
    expect(report.unpinnedRun.code).toBe(2);
    expect(report.unpinnedRun.stderr).toContain('TLS verification failed');
    expect(report.mismatchedExplicitRun.code).toBe(2);
    expect(report.mismatchedExplicitRun.stderr).toContain('TLS verification failed');
    expect(report.mismatchedAutoRun.code).toBe(2);
    expect(report.mismatchedDirectConnect.ok).toBe(false);
  }, 90_000);
});
