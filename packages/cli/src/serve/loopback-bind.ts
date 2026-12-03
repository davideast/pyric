/**
 * Atomic dual-stack loopback listener helpers shared by `startStaticServer`
 * (`pyric sandbox`) and the standalone MCP bridge (`pyric bridge`).
 *
 * When a host binds `localhost` (`127.0.0.1` + `::1`), scanning forward past a
 * port where `127.0.0.1` is free but `::1` is already occupied avoids leaving
 * the server IPv4-only (which causes IPv6-preferring local reverse proxies to
 * hit `connection refused` or reach the wrong process).
 */

interface BindableServerLike {
  listening?: boolean;
  listen(port: number, host: string, cb: () => void): unknown;
  once(event: 'error', cb: (err: NodeJS.ErrnoException) => void): unknown;
  removeListener(event: 'error', cb: (err: NodeJS.ErrnoException) => void): unknown;
  address(): { port: number } | string | null;
  close(cb?: (err?: Error) => void): unknown;
  closeAllConnections?: () => void;
}

interface BindServerLogger {
  note(message: string): void;
}

const MAX_EPHEMERAL_DUAL_STACK_RETRIES = 5;

function isPortConflictError(err: unknown): err is NodeJS.ErrnoException {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EADDRINUSE' || code === 'EACCES';
}

function isAddressFamilyUnavailableError(err: unknown): err is NodeJS.ErrnoException {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EAFNOSUPPORT' || code === 'EADDRNOTAVAIL' || code === 'ENETUNREACH';
}

function listenOnce(server: BindableServerLike, host: string, port: number): Promise<number> {
  return new Promise<number>((resolvePort, reject) => {
    const onError = (err: NodeJS.ErrnoException): void => {
      server.removeListener('error', onError);
      reject(err);
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      const addr = server.address();
      if (typeof addr === 'object' && addr !== null) {
        resolvePort(addr.port);
      } else {
        resolvePort(port);
      }
    });
  });
}

async function closeServersQuietly(servers: readonly BindableServerLike[]): Promise<void> {
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          if (server.listening === false) {
            resolve();
            return;
          }
          try {
            server.close(() => resolve());
            server.closeAllConnections?.();
          } catch {
            resolve();
          }
        }),
    ),
  );
}

/**
 * Bind every host in `hosts` on the same port. For multi-family `localhost`
 * binds (`['127.0.0.1', '::1']`), retries on a later port when a secondary
 * family hits `EADDRINUSE`/`EACCES` within `portScanLimit`, falls back to the
 * next family when the primary address family is unavailable on the OS, and
 * degrades cleanly with a warning if a secondary family is unsupported.
 */
export async function bindServerGroup<T extends BindableServerLike>(input: {
  createServer: () => T;
  hosts: readonly string[];
  port: number;
  portScanLimit: number;
  logger: BindServerLogger;
  scanSingleHost: (
    server: T,
    host: string,
    port: number,
    limit: number,
    logger: BindServerLogger,
  ) => Promise<number>;
}): Promise<{ port: number; primary: T; servers: T[] }> {
  const { createServer, hosts, port: requestedPort, portScanLimit, logger, scanSingleHost } = input;
  const primaryHost = hosts[0]!;
  if (hosts.length === 1) {
    const primary = createServer();
    const port = await scanSingleHost(primary, primaryHost, requestedPort, portScanLimit, logger);
    return { port, primary, servers: [primary] };
  }

  let nextPort = requestedPort;
  let ephemeralRetries = 0;

  while (true) {
    const primary = createServer();
    const remainingLimit =
      requestedPort === 0 ? 0 : Math.max(0, portScanLimit - (nextPort - requestedPort));
    let boundPort: number;
    try {
      boundPort = await scanSingleHost(primary, primaryHost, nextPort, remainingLimit, logger);
    } catch (error) {
      await closeServersQuietly([primary]);
      if (isAddressFamilyUnavailableError(error)) {
        const fallbackHost = hosts[1]!;
        logger.note(
          `  \u26a0 could not bind ${primaryHost} (${error.message}) \u2014 falling back to ${fallbackHost}`,
        );
        return bindServerGroup({
          createServer,
          hosts: hosts.slice(1),
          port: nextPort,
          portScanLimit: remainingLimit,
          logger,
          scanSingleHost,
        });
      }
      throw error;
    }

    const servers: T[] = [primary];
    let shouldRetryPort = false;
    for (const secondaryHost of hosts.slice(1)) {
      const extra = createServer();
      try {
        await listenOnce(extra, secondaryHost, boundPort);
        servers.push(extra);
      } catch (error) {
        await closeServersQuietly([extra]);
        const conflict = isPortConflictError(error);
        const canScanExplicit =
          conflict && requestedPort !== 0 && boundPort - requestedPort < portScanLimit;
        const canRetryEphemeral =
          conflict && requestedPort === 0 && ephemeralRetries < MAX_EPHEMERAL_DUAL_STACK_RETRIES;
        if (canScanExplicit) {
          await closeServersQuietly(servers);
          logger.note(
            `  \u26a0 port ${boundPort} is in use on ${secondaryHost} \u2014 trying ${boundPort + 1}`,
          );
          nextPort = boundPort + 1;
          shouldRetryPort = true;
          break;
        }
        if (canRetryEphemeral) {
          await closeServersQuietly(servers);
          ephemeralRetries += 1;
          shouldRetryPort = true;
          break;
        }
        const message = error instanceof Error ? error.message : String(error);
        logger.note(
          `  \u26a0 could not also bind ${secondaryHost}:${boundPort} (${message}) \u2014 ${primaryHost} still serves`,
        );
      }
    }
    if (!shouldRetryPort) {
      return { port: boundPort, primary, servers };
    }
  }
}

/**
 * Best-effort companion loopback listener on `host:port` (for example `::1`
 * alongside `127.0.0.1`). Returns `null` when the host cannot be bound without
 * failing the already-bound primary listener.
 */
export async function attachCompanionLoopbackServer<T extends BindableServerLike>(input: {
  createServer: () => T;
  host: string;
  port: number;
  onWarning?: (message: string) => void;
}): Promise<T | null> {
  const companion = input.createServer();
  try {
    await listenOnce(companion, input.host, input.port);
    return companion;
  } catch (error) {
    await closeServersQuietly([companion]);
    if (!isAddressFamilyUnavailableError(error)) {
      const message = error instanceof Error ? error.message : String(error);
      input.onWarning?.(
        `could not also bind ${input.host}:${input.port} (${message}) \u2014 127.0.0.1 still serves`,
      );
    }
    return null;
  }
}
