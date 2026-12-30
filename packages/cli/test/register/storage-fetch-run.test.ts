/**
 * End-to-end `pyric run` integration tests for server-side Storage `fetch()`
 * interception under `@pyric/cli/register`:
 *   1. Real `pyric sandbox --hosted --no-run --session-token` (Node process) +
 *      `pyric run` saving an object via `firebase-admin/storage` and fetching it
 *      back through standard production Firebase Storage / Cloud Storage URLs
 *      (`GET`, `HEAD`, `Range`, GCS form, missing-object `404`), plus verifying
 *      `PYRIC_REGISTER_FETCH_STORAGE=0` opt-out.
 *   2. Real Node self-signed HTTPS hosted sandbox with `.pyric/tls.json` +
 *      `pyric run` verifying pinned loopback TLS reuse without disabling global
 *      TLS verification.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { useTempDirs } from '../use-temp-dirs.js';

const CLI_ROOT = resolve(import.meta.dir, '../..');
const WORKSPACE_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const CLI_BIN = join(CLI_ROOT, 'dist/cli/index.js');
const NODE_BIN = process.env.PYRIC_TEST_NODE ?? 'node';
const makeTempDir = useTempDirs('pyric-storage-fetch-run-');

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createNetServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
    srv.on('error', reject);
  });
}

function createSelfSignedCert(dir: string): { keyPath: string; certPath: string } {
  const keyPath = join(dir, 'server.key');
  const certPath = join(dir, 'server.pem');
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
  return { keyPath, certPath };
}

function setupFixtureDir(projectId: string): string {
  const dir = makeTempDir('app-');
  symlinkSync(join(WORKSPACE_ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'storage-fetch-e2e', private: true, type: 'module' }));
  writeFileSync(join(dir, '.firebaserc'), JSON.stringify({ projects: { default: projectId } }));
  writeFileSync(join(dir, 'firebase.json'), JSON.stringify({ storage: { rules: 'storage.rules' } }));
  writeFileSync(
    join(dir, 'storage.rules'),
    [
      "rules_version = '2';",
      'service firebase.storage {',
      '  match /b/{bucket}/o {',
      '    match /{allPaths=**} { allow read, write: if true; }',
      '  }',
      '}',
      '',
    ].join('\n'),
  );
  return dir;
}

const E2E_WORKLOAD_SCRIPT = [
  "import { initializeApp } from 'firebase-admin/app';",
  "import { getStorage } from 'firebase-admin/storage';",
  'const projectId = process.argv[2];',
  'const bucketName = `${projectId}.appspot.com`;',
  'initializeApp({ projectId, storageBucket: bucketName });',
  "await getStorage().bucket(bucketName).file('items/hello.txt').save(Buffer.from('hello'), {",
  '  resumable: false,',
  "  metadata: { contentType: 'text/plain' },",
  '});',
  'const downloadUrl = `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/items%2Fhello.txt?alt=media`;',
  'const getRes = await fetch(downloadUrl);',
  'const getText = await getRes.text();',
  'const headRes = await fetch(new Request(downloadUrl, { method: "HEAD" }));',
  'const headText = await headRes.text();',
  'const rangeRes = await fetch(new URL(downloadUrl), { headers: { Range: "bytes=0-1" } });',
  'const rangeText = await rangeRes.text();',
  'const gcsRes = await fetch(`https://storage.googleapis.com/${bucketName}/items/hello.txt`);',
  'const gcsText = await gcsRes.text();',
  'const missingRes = await fetch(`https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/items%2Fmissing.txt?alt=media`);',
  'console.log(JSON.stringify({',
  '  getStatus: getRes.status,',
  '  getText,',
  "  getContentType: getRes.headers.get('content-type'),",
  '  headStatus: headRes.status,',
  "  headContentLength: headRes.headers.get('content-length'),",
  '  headText,',
  '  rangeStatus: rangeRes.status,',
  "  contentRange: rangeRes.headers.get('content-range'),",
  '  rangeText,',
  '  gcsStatus: gcsRes.status,',
  '  gcsText,',
  '  missingStatus: missingRes.status,',
  '}));',
].join('\n');

function extractJsonLine<T>(output: string): T {
  const lines = output
    .split('\n')
    .map((line) => line.replace(/^\[dev\]\s+/, '').trim())
    .filter((line) => line.startsWith('{') && line.endsWith('}'));
  const last = lines[lines.length - 1];
  if (last === undefined) {
    throw new Error(`No JSON line found in output:\n${output}`);
  }
  return JSON.parse(last) as T;
}

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.NODE_OPTIONS;
  delete env.PYRIC_SANDBOX;
  delete env.PYRIC_SANDBOX_INSTANCE;
  delete env.PYRIC_SESSION_TOKEN;
  return env;
}

function waitForJsonReady<T>(child: ChildProcess, timeoutMs = 20_000): Promise<T> {
  return new Promise<T>((resolveReady, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ready JSON.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off('data', onStdout);
      child.stderr?.off('data', onStderr);
      child.off('exit', onExit);
    };
    const onStdout = (chunk: string) => {
      stdout += chunk;
      for (const rawLine of stdout.split('\n')) {
        const trimmed = rawLine.trim();
        if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
        try {
          const parsed = JSON.parse(trimmed) as T;
          cleanup();
          resolveReady(parsed);
          return;
        } catch {
          // Keep buffering until full JSON line arrives.
        }
      }
    };
    const onStderr = (chunk: string) => {
      stderr += chunk;
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`Host process exited (${code}) before ready.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.once('exit', onExit);
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((done) => {
    child.once('exit', () => done());
  });
  child.kill('SIGTERM');
  await Promise.race([
    exited,
    new Promise<void>((done) =>
      setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
        done();
      }, 3_000),
    ),
  ]);
}

function buildHttpsHostScript(): string {
  const cliDist = (rel: string) => pathToFileURL(join(CLI_ROOT, 'dist', rel)).href;
  const cliPkgUrl = pathToFileURL(join(CLI_ROOT, 'package.json')).href;
  return [
    "import { mkdirSync, readFileSync } from 'node:fs';",
    "import { createServer as createHttpsServer } from 'node:https';",
    "import { createRequire } from 'node:module';",
    "import { join } from 'node:path';",
    `const { WebSocketServer } = createRequire(${JSON.stringify(cliPkgUrl)})('ws');`,
    `import { STORAGE_BYTE_ROUTE_CAPABILITY, WORKER_PORT_CAPABILITY, WORKER_RELAY_CAPABILITY } from ${JSON.stringify(cliDist('bridge/protocol.js'))};`,
    `import { createBridge } from ${JSON.stringify(cliDist('bridge/server/bridge.js'))};`,
    `import { attachPeer } from ${JSON.stringify(cliDist('bridge/server/peer.js'))};`,
    `import { hostTrustFor } from ${JSON.stringify(cliDist('remote/loopback-tls.js'))};`,
    `import { createHostedRuntime } from ${JSON.stringify(cliDist('serve/hosted/runtime.js'))};`,
    `import { writeOwnedTlsPointerFile } from ${JSON.stringify(cliDist('serve/https-tls-pointer.js'))};`,
    `import { writeMode600FileSync } from ${JSON.stringify(cliDist('serve/mode600-file.js'))};`,
    '',
    'const [dir, keyPath, certPath, projectId, sessionToken] = process.argv.slice(2);',
    'const key = readFileSync(keyPath, "utf8");',
    'const cert = readFileSync(certPath, "utf8");',
    'const bridge = createBridge({ mode: "sandbox", project: projectId, projectKey: dir, version: "0.0.0-test" });',
    'let baseOrigin = "https://127.0.0.1:0";',
    'const runtime = await createHostedRuntime(',
    '  {',
    '    rules: null, rulesHash: null, databaseRules: null, databaseRulesHash: null,',
    '    databaseInstances: { defaultInstance: `${projectId}-default-rtdb`, projectId, rules: {} },',
    '    storageRules: null, storageRulesHash: null, bridgeUrl: null, seed: null,',
    '    capture: false, hosted: true, projectKey: dir, permissive: true, sessionToken,',
    '  },',
    '  () => baseOrigin,',
    '  (message) => bridge.handleSandboxMessage(message),',
    '  dir,',
    '  { record: false, requireSessionToken: true },',
    ');',
    'const unregisterPeer = bridge.registerSandboxPeer(',
    '  (inbound) => runtime.receive(inbound),',
    '  [...runtime.toolNames],',
    '  runtime.instanceId,',
    '  [WORKER_PORT_CAPABILITY, WORKER_RELAY_CAPABILITY, STORAGE_BYTE_ROUTE_CAPABILITY],',
    ');',
    'const wss = new WebSocketServer({ noServer: true });',
    'const sockets = new Set();',
    'const server = createHttpsServer({ key, cert }, (req, res) => {',
    '  const url = new URL(req.url ?? "/", baseOrigin);',
    '  if (url.pathname === "/__pyric/health") {',
    '    res.writeHead(200, { "content-type": "application/json" });',
    '    res.end(JSON.stringify({ status: "ok", mode: "sandbox", project: projectId, instanceId: runtime.instanceId, sandboxConnected: true }));',
    '    return;',
    '  }',
    '  if (url.pathname === "/__pyric/init.json") {',
    '    res.writeHead(200, { "content-type": "application/json" });',
    '    res.end(JSON.stringify({ hosted: true, instanceId: runtime.instanceId, projectKey: dir, sessionToken, databaseInstances: { defaultInstance: `${projectId}-default-rtdb`, projectId, rules: {} } }));',
    '    return;',
    '  }',
    '  void runtime.storageHttp(req, res, url).then((handled) => {',
    '    if (!handled && !res.headersSent) res.writeHead(404).end();',
    '  });',
    '});',
    'server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });',
    'server.on("upgrade", (req, socket, head) => {',
    '  if (req.url !== "/__pyric/sandbox") { socket.destroy(); return; }',
    '  wss.handleUpgrade(req, socket, head, (ws) => attachPeer(bridge, ws, false));',
    '});',
    'await new Promise((r) => server.listen(0, "127.0.0.1", r));',
    'const port = server.address().port;',
    'baseOrigin = `https://127.0.0.1:${port}`;',
    'const trust = hostTrustFor(baseOrigin, { cert });',
    'mkdirSync(join(dir, ".pyric"), { recursive: true });',
    'writeMode600FileSync(join(dir, ".pyric", "serve.json"), JSON.stringify({ pid: process.pid, port, url: baseOrigin, mcpUrl: `${baseOrigin}/__pyric/mcp`, instanceId: runtime.instanceId, token: sessionToken }));',
    'const disposeTls = writeOwnedTlsPointerFile(dir, { port, url: baseOrigin, instanceId: runtime.instanceId, tls: { ca: trust.ca, fingerprint256: trust.fingerprint256 } });',
    'const shutdown = async () => {',
    '  disposeTls(); unregisterPeer(); await runtime.close();',
    '  await new Promise((r) => wss.close(() => r()));',
    '  for (const s of sockets) s.destroy();',
    '  await new Promise((r) => server.close(() => r()));',
    '  process.exit(0);',
    '};',
    'process.once("SIGTERM", () => void shutdown());',
    'process.once("SIGINT", () => void shutdown());',
    'console.log(JSON.stringify({ origin: baseOrigin }));',
  ].join('\n');
}

describe('pyric run server-side Storage fetch() interception', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('intercepts GET, HEAD, Range, GCS form, and 404 via pyric run against a hosted sandbox and honors PYRIC_REGISTER_FETCH_STORAGE=0', async () => {
    const dir = setupFixtureDir('demo-project');
    const scriptPath = join(dir, 'workload.mjs');
    writeFileSync(scriptPath, `${E2E_WORKLOAD_SCRIPT}\n`);

    const port = await freePort();
    const hostChild = spawn(
      NODE_BIN,
      [
        CLI_BIN,
        'sandbox',
        '--hosted',
        '--no-run',
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--session-token',
        '--json',
      ],
      { cwd: dir, env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    cleanups.push(() => stopChild(hostChild));
    const ready = await waitForJsonReady<{ url?: string }>(hostChild);
    expect(ready.url).toContain(String(port));

    const runResult = spawnSync(
      NODE_BIN,
      [CLI_BIN, 'run', '--', NODE_BIN, scriptPath, 'demo-project'],
      {
        cwd: dir,
        env: cleanEnv(),
        encoding: 'utf8',
        timeout: 45_000,
      },
    );
    expect(runResult.status, `stderr:\n${runResult.stderr}\nstdout:\n${runResult.stdout}`).toBe(0);

    const report = extractJsonLine<{
      getStatus: number;
      getText: string;
      getContentType: string | null;
      headStatus: number;
      headContentLength: string | null;
      headText: string;
      rangeStatus: number;
      contentRange: string | null;
      rangeText: string;
      gcsStatus: number;
      gcsText: string;
      missingStatus: number;
    }>(runResult.stdout);

    expect(report).toEqual({
      getStatus: 200,
      getText: 'hello',
      getContentType: 'text/plain',
      headStatus: 200,
      headContentLength: '5',
      headText: '',
      rangeStatus: 206,
      contentRange: 'bytes 0-1/5',
      rangeText: 'he',
      gcsStatus: 200,
      gcsText: 'hello',
      missingStatus: 404,
    });

    // Verify PYRIC_REGISTER_FETCH_STORAGE=0 leaves globalThis.fetch unwrapped
    const optOutScript = join(dir, 'opt-out.mjs');
    writeFileSync(
      optOutScript,
      "console.log(JSON.stringify({ wrapped: Boolean(globalThis.fetch[Symbol.for('pyric.register.storageFetchWrapped')]) }));\n",
    );
    const optOutResult = spawnSync(
      NODE_BIN,
      [CLI_BIN, 'run', '--', NODE_BIN, optOutScript],
      {
        cwd: dir,
        encoding: 'utf8',
        env: cleanEnv({ PYRIC_REGISTER_FETCH_STORAGE: '0' }),
        timeout: 30_000,
      },
    );
    expect(optOutResult.status, optOutResult.stderr).toBe(0);
    expect(extractJsonLine<{ wrapped: boolean }>(optOutResult.stdout)).toEqual({ wrapped: false });
  }, 60_000);

  it('reuses pinned loopback TLS from .pyric/tls.json under pyric run against a self-signed HTTPS hosted sandbox', async () => {
    const dir = setupFixtureDir('demo-https');
    const scriptPath = join(dir, 'workload.mjs');
    writeFileSync(scriptPath, `${E2E_WORKLOAD_SCRIPT}\n`);
    const hostScript = join(dir, 'https-host.mjs');
    writeFileSync(hostScript, `${buildHttpsHostScript()}\n`);

    const certDir = makeTempDir('certs-');
    const { keyPath, certPath } = createSelfSignedCert(certDir);

    const hostChild = spawn(
      NODE_BIN,
      [hostScript, dir, keyPath, certPath, 'demo-https', 'https-e2e-session-token'],
      { cwd: dir, env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    cleanups.push(() => stopChild(hostChild));
    const { origin } = await waitForJsonReady<{ origin: string }>(hostChild);

    const runResult = spawnSync(
      NODE_BIN,
      [CLI_BIN, 'run', '--sandbox', origin, '--', NODE_BIN, scriptPath, 'demo-https'],
      {
        cwd: dir,
        env: cleanEnv(),
        encoding: 'utf8',
        timeout: 45_000,
      },
    );
    expect(runResult.status, `stderr:\n${runResult.stderr}\nstdout:\n${runResult.stdout}`).toBe(0);

    const report = extractJsonLine<{
      getStatus: number;
      getText: string;
      headStatus: number;
      headContentLength: string | null;
      rangeStatus: number;
      rangeText: string;
      gcsStatus: number;
      gcsText: string;
      missingStatus: number;
    }>(runResult.stdout);

    expect(report).toMatchObject({
      getStatus: 200,
      getText: 'hello',
      headStatus: 200,
      headContentLength: '5',
      rangeStatus: 206,
      rangeText: 'he',
      gcsStatus: 200,
      gcsText: 'hello',
      missingStatus: 404,
    });
  }, 60_000);
});
