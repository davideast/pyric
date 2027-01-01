// `pyric run --sandbox https://<host>:<port>` keeps local session tokens on
// loopback. Probing a non-loopback HTTPS host on the same port as a workspace
// `.pyric/serve.json` (or with `PYRIC_SESSION_TOKEN` set) sends no
// `x-pyric-session-token` header, while probing `https://127.0.0.1:<port>` on
// that port still presents the workspace token.
//
// In an offline network namespace, add a non-loopback IPv4 address first:
// `ip addr add 10.203.0.1/32 dev lo`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { scenario } from '../driver.ts';
import { nonLoopbackAddress } from '../peer-client.ts';

interface SeenRequest {
  url: string;
  token: string | undefined;
}

function startRecordingHttpsServer(
  host: string,
  tls: { key: string; cert: string },
  seen: SeenRequest[],
): Promise<{ server: Server; port: number }> {
  const server = createHttpsServer(tls, (req, res) => {
    const header = req.headers['x-pyric-session-token'];
    const token = Array.isArray(header) ? header.join(',') : header;
    seen.push({ url: req.url ?? '', token });
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not a host');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      const address = server.address() as AddressInfo;
      resolve({ server, port: address.port });
    });
  });
}

function stopServer(server: Server): Promise<void> {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

export default scenario(async (app) => {
  const remote = nonLoopbackAddress();
  assert.ok(
    remote !== null,
    'this machine has no IPv4 address outside 127.0.0.0/8; add one, for example `ip addr add 10.203.0.1/32 dev lo`',
  );

  const pyricBin = join(app.dir, 'node_modules', '.bin', 'pyric');
  const diskProject = join(app.dir, 'disk-project');
  const envProject = join(app.dir, 'env-project');
  mkdirSync(join(diskProject, '.pyric'), { recursive: true });
  mkdirSync(envProject, { recursive: true });
  writeFileSync(join(diskProject, 'firebase.json'), '{}\n');
  writeFileSync(join(envProject, 'firebase.json'), '{}\n');

  const certPath = join(app.dir, 'probe-cert.pem');
  const keyPath = join(app.dir, 'probe-key.pem');
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', `/CN=${remote}`,
      '-addext', `subjectAltName=IP:127.0.0.1,IP:${remote}`,
      '-addext', 'basicConstraints=critical,CA:TRUE',
      '-keyout', keyPath,
      '-out', certPath,
    ],
    { stdio: 'ignore' },
  );
  const tls = { key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8') };

  await app.step('pyric run withholds disk and env session tokens from a non-loopback HTTPS host', async () => {
    const seen: SeenRequest[] = [];
    const { server, port } = await startRecordingHttpsServer(remote, tls, seen);
    try {
      writeFileSync(
        join(diskProject, '.pyric', 'serve.json'),
        JSON.stringify({
          pid: process.pid,
          port,
          url: `https://127.0.0.1:${port}`,
          token: 'LOCAL_ONLY_POINTER_TOKEN',
        }),
        { mode: 0o600 },
      );

      const targetUrl = `https://${remote}:${port}`;
      const diskRun = await app.command(
        pyricBin,
        ['run', '--sandbox', targetUrl, '--', 'node', '-e', '0'],
        { cwd: 'disk-project', env: { NODE_EXTRA_CA_CERTS: certPath } },
      );
      assert.equal(diskRun.code, 2, diskRun.output);
      const diskHealth = seen.filter((entry) => entry.url === '/__pyric/health');
      assert.equal(diskHealth.length, 1, `expected one /__pyric/health probe: ${diskRun.output}`);
      assert.equal(diskHealth[0]?.token, undefined, 'disk pointer session token leaked to non-loopback HTTPS host');

      seen.length = 0;
      const envRun = await app.command(
        pyricBin,
        ['run', '--sandbox', targetUrl, '--', 'node', '-e', '0'],
        {
          cwd: 'env-project',
          env: {
            NODE_EXTRA_CA_CERTS: certPath,
            PYRIC_SANDBOX: `remote:https://127.0.0.1:${port}`,
            PYRIC_SESSION_TOKEN: 'LOCAL_ONLY_ENV_TOKEN',
          },
        },
      );
      assert.equal(envRun.code, 2, envRun.output);
      const envHealth = seen.filter((entry) => entry.url === '/__pyric/health');
      assert.equal(envHealth.length, 1, `expected one /__pyric/health probe: ${envRun.output}`);
      assert.equal(envHealth[0]?.token, undefined, 'PYRIC_SESSION_TOKEN leaked to non-loopback HTTPS host');
    } finally {
      await stopServer(server);
    }
  });

  await app.step('pyric run still sends the workspace session token to a matching loopback HTTPS host', async () => {
    const seen: SeenRequest[] = [];
    const { server, port } = await startRecordingHttpsServer('127.0.0.1', tls, seen);
    try {
      writeFileSync(
        join(diskProject, '.pyric', 'serve.json'),
        JSON.stringify({
          pid: process.pid,
          port,
          url: `https://127.0.0.1:${port}`,
          token: 'LOCAL_ONLY_POINTER_TOKEN',
        }),
        { mode: 0o600 },
      );

      const localRun = await app.command(
        pyricBin,
        ['run', '--sandbox', `https://127.0.0.1:${port}`, '--', 'node', '-e', '0'],
        { cwd: 'disk-project', env: { NODE_EXTRA_CA_CERTS: certPath } },
      );
      assert.equal(localRun.code, 2, localRun.output);
      const localHealth = seen.filter((entry) => entry.url === '/__pyric/health');
      assert.equal(localHealth.length, 1, `expected one /__pyric/health probe: ${localRun.output}`);
      assert.equal(localHealth[0]?.token, 'LOCAL_ONLY_POINTER_TOKEN');
    } finally {
      await stopServer(server);
    }
  });
});
