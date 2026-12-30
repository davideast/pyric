// Drives a real hosted Vite dev server on Node without manual loadEnv() in
// vite.config.mjs, returning /__pyric/health, /__pyric/init.json, and startup
// info/warn logs as a single JSON line.
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { createLogger, createServer } from 'vite';

const [root, modeArg] = process.argv.slice(2);
const mode = modeArg && modeArg.length > 0 ? modeArg : 'development';

async function freePort() {
  const probe = createNetServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return address.port;
}

function httpGet(port, path, headers) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, method: 'GET', headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const infoLogs = [];
const warnLogs = [];
const baseLogger = createLogger('silent');
const customLogger = {
  ...baseLogger,
  info(msg) {
    infoLogs.push(String(msg));
  },
  warn(msg) {
    warnLogs.push(String(msg));
  },
};

const report = { infoLogs, warnLogs };
let server = null;
try {
  const port = await freePort();
  server = await createServer({
    root,
    mode,
    configFile: join(root, 'vite.config.mjs'),
    customLogger,
    server: {
      host: '127.0.0.1',
      port,
      strictPort: true,
    },
    optimizeDeps: { noDiscovery: true },
  });
  await server.listen();

  const html = await httpGet(port, '/', {
    host: `127.0.0.1:${port}`,
    accept: 'text/html',
  });
  const tokenMatch = /"sessionToken":"([^"]+)"/.exec(html.body);
  const headers = { host: `127.0.0.1:${port}` };
  if (tokenMatch && tokenMatch[1]) {
    headers['x-pyric-session-token'] = tokenMatch[1];
  }
  const health = await httpGet(port, '/__pyric/health', headers);
  const init = await httpGet(port, '/__pyric/init.json', headers);
  report.healthStatus = health.status;
  report.health = health.status === 200 ? JSON.parse(health.body) : health.body;
  report.initStatus = init.status;
  report.init = init.status === 200 ? JSON.parse(init.body) : init.body;
} catch (error) {
  report.failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
} finally {
  if (server !== null) {
    try {
      await server.close();
    } catch (error) {
      report.closeFailure = error instanceof Error ? error.message : String(error);
    }
  }
}
console.log(JSON.stringify(report));
