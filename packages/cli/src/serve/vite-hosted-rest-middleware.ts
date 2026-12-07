/**
 * Connect middleware for hosted `@pyric/cli/vite` that mounts the Auth
 * Identity Toolkit, Secure Token, and sharded RTDB REST adapter on Vite's
 * dev server origin.
 *
 * Static-asset safety: `GET` and `HEAD` requests to `*.json` paths are
 * deferred to Vite unless an explicit RTDB REST selector is present
 * (`?auth=`, `?ns=`, `?shallow=true`, `Authorization`, or
 * `x-pyric-database-instance`), so Vite static/public/module `.json` assets
 * (`/manifest.json`, `/data.json`, `/package.json`, `/src/foo.json`) keep
 * serving untouched.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ViteDevServer } from 'vite';
import {
  createFunctionsGuardPolicy,
  mergeAllowedHostEntries,
  writeGuardRejectionResponse,
} from '../functions/http/request-guard.js';
import { evaluateGuard, type RemoteAccessOptions } from './guard-policy.js';
import {
  hasExplicitRtdbRestSelector,
  hostedRestHandlerForSession,
  isRtdbRestPathname,
  matchesRestAuthRtdbPathname,
} from './rest-auth-rtdb.js';

export interface ViteHostedRestMiddlewareInput {
  readonly server: Pick<ViteDevServer, 'config' | 'middlewares'>;
  readonly sessionToken: string | undefined;
  readonly requireSessionToken?: boolean;
  readonly allowedHosts?: readonly string[];
  readonly remoteAccess?: RemoteAccessOptions;
}

function parseViteRestUrl(req: IncomingMessage & { originalUrl?: string }): URL | null {
  const rawUrl = req.originalUrl ?? req.url ?? '/';
  let baseHost = 'localhost';
  if (typeof req.headers.host === 'string' && req.headers.host.length > 0) {
    baseHost = req.headers.host;
  }
  try {
    return new URL(rawUrl, `http://${baseHost}`);
  } catch {
    try {
      return new URL(rawUrl, 'http://localhost');
    } catch {
      return null;
    }
  }
}

function shouldDeferViteRestToStatic(req: IncomingMessage, url: URL): boolean {
  if (!isRtdbRestPathname(url.pathname)) return false;
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  return !hasExplicitRtdbRestSelector(req, url);
}

/**
 * Attach one hosted generation's guarded Auth/RTDB REST middleware to Vite's
 * permanent Connect stack and return a disposer that deactivates it on close
 * or restart.
 */
export function attachViteHostedRestMiddleware(
  input: ViteHostedRestMiddlewareInput,
): () => void {
  const serverOptions = input.server.config.server;
  const configuredHost = serverOptions.host;
  let boundHost = 'localhost';
  if (typeof configuredHost === 'string' && configuredHost.length > 0) {
    boundHost = configuredHost;
  }
  let viteAllowedHosts: readonly string[] | undefined;
  if (Array.isArray(serverOptions.allowedHosts)) {
    viteAllowedHosts = serverOptions.allowedHosts;
  }
  const allowedHosts = mergeAllowedHostEntries(
    mergeAllowedHostEntries(viteAllowedHosts, input.allowedHosts),
    input.remoteAccess?.allowedHosts,
  );
  const guardPolicy = createFunctionsGuardPolicy({
    boundHost,
    allowedHosts,
    remoteAccess: input.remoteAccess,
    sessionToken: input.sessionToken,
    requireSessionToken: input.requireSessionToken,
  });

  let active = true;
  input.server.middlewares.use(
    (req: IncomingMessage & { originalUrl?: string }, res: ServerResponse, next: () => void) => {
      if (!active) {
        next();
        return;
      }
      const restHandler = hostedRestHandlerForSession(input.sessionToken);
      if (restHandler === undefined) {
        next();
        return;
      }
      const url = parseViteRestUrl(req);
      if (url === null) {
        next();
        return;
      }
      if (!matchesRestAuthRtdbPathname(url.pathname)) {
        next();
        return;
      }
      if (shouldDeferViteRestToStatic(req, url)) {
        next();
        return;
      }
      const decision = evaluateGuard(req, guardPolicy, 'rest-auth-rtdb', { url });
      if (!decision.ok) {
        writeGuardRejectionResponse(res, decision);
        return;
      }
      Promise.resolve(restHandler(req, res, url))
        .then((handled) => {
          if (!handled) next();
        })
        .catch((error: unknown) => {
          if (!res.headersSent) {
            res.writeHead(500, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            });
            res.end(
              JSON.stringify({
                error: error instanceof Error ? error.message : String(error),
              }),
            );
            return;
          }
          if (!res.writableEnded) res.end();
        });
    },
  );

  return () => {
    active = false;
  };
}
