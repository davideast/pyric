import { createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { createLogger, createServer } from 'vite';

const root = process.argv[2];
if (!root) throw new Error('Usage: vite-hosted-rest-host.mjs <root>');

async function freePort() {
  const probe = createNetServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const address = probe.address();
  if (!address || typeof address === 'string') throw new Error('Expected numeric TCP port');
  await new Promise((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
  return address.port;
}

const port = await freePort();
const server = await createServer({
  root,
  configFile: join(root, 'vite.config.mjs'),
  customLogger: createLogger('silent'),
  server: { port, host: '127.0.0.1', strictPort: true },
  optimizeDeps: { noDiscovery: true },
});
const openSockets = new Set();
server.httpServer?.on('connection', (socket) => {
  openSockets.add(socket);
  socket.once('close', () => openSockets.delete(socket));
});
await server.listen();
const address = server.httpServer?.address();
if (!address || typeof address === 'string') throw new Error('Vite did not bind a TCP port');
process.send?.({ port: address.port });

process.once('message', async (message) => {
  if (message !== 'close') throw new Error('Unknown Vite hosted REST fixture command');
  const destroyOpenSockets = () => {
    server.httpServer?.closeIdleConnections?.();
    server.httpServer?.closeAllConnections?.();
    for (const socket of openSockets) socket.destroy();
  };
  // `pyric`'s `server.close()` awaits hosted generation shutdown before Vite's
  // `httpServer.close()`, so keep tearing down pooled keep-alive sockets until
  // `server.close()` finishes.
  destroyOpenSockets();
  const reaper = setInterval(destroyOpenSockets, 50);
  reaper.unref();
  try {
    await server.close();
  } finally {
    clearInterval(reaper);
    destroyOpenSockets();
  }
  process.disconnect();
  process.exit(0);
});
