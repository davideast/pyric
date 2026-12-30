/** Whether a Vite dev server serves HTTPS, and workspace TLS pointer capture (#1220). */
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { Server as TlsServer } from 'node:tls';
import type { ViteDevServer } from 'vite';
import { hostTrustFromTlsServer, type ReadCertificateFile } from '../remote/loopback-tls.js';
import { advertisedHost } from './advertised-host.js';
import { writeOwnedTlsPointerFile } from './https-tls-pointer.js';

/** Its server is a TLS server (`https` or `http2` secure), or its config asks for HTTPS. */
export function servesHttps(server: Pick<ViteDevServer, 'httpServer' | 'config'>): boolean {
  const isTlsServer = server.httpServer instanceof TlsServer;
  const configuresHttps = Boolean(server.config?.server?.https);
  return isTlsServer || configuresHttps;
}

function certificateReaderFor(root: string | undefined): ReadCertificateFile {
  return (filePath) => {
    try {
      return readFileSync(resolve(filePath), 'utf8');
    } catch {
      if (root === undefined || root.length === 0) return undefined;
      try {
        return readFileSync(resolve(root, filePath), 'utf8');
      } catch {
        return undefined;
      }
    }
  };
}

/**
 * Observes `setSecureContext` calls on a Node `tls.Server` so certificates
 * installed by plugins (such as `@vitejs/plugin-basic-ssl`) after `configureServer`
 * or after `listening` trigger a pointer refresh.
 */
function observeTlsServerContext(
  httpServer: unknown,
  onContextChanged: () => void,
): () => void {
  if (typeof httpServer !== 'object' || httpServer === null) return () => {};
  const tlsServer = httpServer as { setSecureContext?: (...args: unknown[]) => unknown };
  if (typeof tlsServer.setSecureContext !== 'function') return () => {};
  const original = tlsServer.setSecureContext;
  const wrapped = function (this: unknown, ...args: unknown[]): unknown {
    const result = original.apply(this, args);
    onContextChanged();
    return result;
  };
  tlsServer.setSecureContext = wrapped;
  return () => {
    if (tlsServer.setSecureContext === wrapped) {
      tlsServer.setSecureContext = original;
    }
  };
}

/**
 * Captures the active leaf TLS certificate from an HTTPS Vite dev server
 * (`server.httpServer` secure context or `server.config.server.https`) once
 * listening and on subsequent `setSecureContext` updates, writing its pinned
 * SHA-256 fingerprint and PEM certificate chain to `.pyric/tls.json` (`0o600`)
 * alongside `.pyric/serve.json`.
 */
export function attachViteTlsPointer(input: {
  server: Pick<ViteDevServer, 'httpServer' | 'config'>;
  projectDir: string;
  instanceId?: string;
}): () => void {
  const { server, projectDir, instanceId } = input;
  const httpServer = server.httpServer;
  if (!httpServer || !servesHttps(server)) return () => {};

  const readFile = certificateReaderFor(server.config?.root);
  let removePointer: (() => void) | undefined;
  let lastFingerprint: string | undefined;
  let lastPort: number | undefined;
  let disposed = false;

  const publish = (): void => {
    if (disposed) return;
    const address = httpServer.address();
    const port = address && typeof address === 'object' ? address.port : 0;
    if (port <= 0) return;
    const configuredHost = server.config?.server?.host;
    const rawHost =
      typeof configuredHost === 'string' && configuredHost.length > 0 ? configuredHost : 'localhost';
    const url = `https://${advertisedHost(rawHost)}:${port}`;
    const trust = hostTrustFromTlsServer(url, httpServer, server.config?.server?.https, readFile);
    if (trust === null) return;
    if (trust.fingerprint256 === lastFingerprint && port === lastPort) return;
    lastFingerprint = trust.fingerprint256;
    lastPort = port;
    removePointer = writeOwnedTlsPointerFile(projectDir, {
      port,
      url,
      instanceId,
      tls: {
        ca: trust.ca,
        fingerprint256: trust.fingerprint256,
      },
    });
  };

  const stopObservingContext = observeTlsServerContext(httpServer, publish);
  if (httpServer.listening) publish();
  else httpServer.once('listening', publish);

  return () => {
    if (disposed) return;
    disposed = true;
    httpServer.removeListener('listening', publish);
    stopObservingContext();
    removePointer?.();
    removePointer = undefined;
  };
}
