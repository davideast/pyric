import { AsyncLocalStorage } from 'node:async_hooks';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname } from 'node:path';
import type { ViteDevServer } from 'vite';
import { answerMountClosed, HEALTH_PATH, type BridgeMount } from './bridge-mount.js';
import { DIAGNOSTICS_PATH } from './runtime/diagnostics-report.js';
import type { SandboxSession } from './sandbox-session.js';
import type { RemoteAccessOptions } from './guard-policy.js';
import {
  isAuthenticatedRemoteHtmlRequest,
  isForwardedRemoteHostRequest,
  resolveHtmlCookieScheme,
} from './remote-access-config.js';
import {
  appendSetCookieHeader,
  canBootstrapHtmlSession,
  formatSessionCookie,
  getHeader,
  isAllowedHost,
} from './server.js';
import { isRemoteClientRequest } from './project-key.js';

const viteHtmlPeerStorage = new AsyncLocalStorage<{ localPeer: boolean; remoteClient: boolean }>();

/** Current Vite dev request peer context while `transformIndexHtml` runs, if inside a request. */
export function currentViteHtmlPeerContext(): { localPeer: boolean; remoteClient: boolean } | undefined {
  return viteHtmlPeerStorage.getStore();
}

/**
 * Wraps Vite dev page navigations in `viteHtmlPeerStorage` and sets the
 * `HttpOnly; SameSite=Strict; Path=/__pyric` session cookie on eligible local HTML navigations.
 */
export function attachViteHtmlSessionBootstrap(
  server: Pick<ViteDevServer, 'middlewares'> & {
    config?: { server?: { host?: string | boolean; allowedHosts?: true | string[] } };
  },
  getSessionToken: () => string | undefined,
  getRemoteAccess?: () => { allowedHosts: readonly string[]; remoteAccess?: RemoteAccessOptions },
): void {
  server.middlewares.use((req: IncomingMessage & { originalUrl?: string }, res: ServerResponse, next: () => void) => {
    const boundHost = typeof server.config?.server?.host === 'string' ? server.config.server.host : 'localhost';
    const token = getSessionToken();
    const remoteState = getRemoteAccess?.();
    let fallbackHosts: string[] = [];
    if (Array.isArray(server.config?.server?.allowedHosts)) {
      fallbackHosts = server.config.server.allowedHosts;
    }
    const effectiveAllowedHosts = remoteState?.allowedHosts ?? fallbackHosts;
    const forwardedRemote = isForwardedRemoteHostRequest(req, {
      boundHost,
      allowedHosts: effectiveAllowedHosts,
      remoteAccess: remoteState?.remoteAccess,
    });
    const canBootstrap = !forwardedRemote && canBootstrapHtmlSession(req, boundHost);
    const authenticatedRemote =
      !canBootstrap &&
      isAuthenticatedRemoteHtmlRequest(req, {
        boundHost,
        allowedHosts: effectiveAllowedHosts,
        remoteAccess: remoteState?.remoteAccess,
        sessionToken: token,
      });
    const isBootstrapped = canBootstrap || authenticatedRemote;
    const method = req.method ?? 'GET';
    if (isBootstrapped && token && (method === 'GET' || method === 'HEAD')) {
      const path = viteRequestPath(req);
      const ext = extname(path).toLowerCase();
      const accept = typeof req.headers.accept === 'string' ? req.headers.accept : '';
      const secFetchDest = getHeader(req, 'sec-fetch-dest')?.trim().toLowerCase();
      const isDocumentDest = secFetchDest === undefined || secFetchDest === 'document' || secFetchDest === 'iframe';
      const isHtmlNavigation =
        !path.startsWith('/__pyric/') &&
        isDocumentDest &&
        (accept.includes('text/html') || ext === '' || ext === '.html' || ext === '.htm');
      if (isHtmlNavigation) {
        const effectiveScheme = resolveHtmlCookieScheme(req, remoteState?.remoteAccess);
        appendSetCookieHeader(res, formatSessionCookie(token), { effectiveScheme });
      }
    }
    const remoteClient = forwardedRemote || isRemoteClientRequest(req);
    viteHtmlPeerStorage.run({ localPeer: isBootstrapped, remoteClient }, next);
  });
}

/** The request's path, from the URL before Connect stripped the `/__pyric` mount. */
export function viteRequestPath(req: IncomingMessage & { originalUrl?: string }): string {
  const raw = req.originalUrl ?? req.url ?? '/';
  const queryAt = raw.indexOf('?');
  return queryAt === -1 ? raw : raw.slice(0, queryAt);
}

/**
 * Live generations per Connect stack. A restarted Vite server gets a new
 * stack, so the old server's stack has none while its replacement starts. A
 * plugin configured twice on one server stacks both generations, and the
 * live one answers.
 */
const liveGenerations = new WeakMap<object, number>();

function adjustLive(stack: object, by: number): void {
  liveGenerations.set(stack, (liveGenerations.get(stack) ?? 0) + by);
}

/** Whether `stack` currently has at least one active Pyric generation attached. */
export function hasLiveViteGeneration(stack: object): boolean {
  return (liveGenerations.get(stack) ?? 0) > 0;
}

/** Attach one generation's guarded namespace handler to Vite's permanent Connect stack. */
export function attachViteGenerationMiddleware(input: {
  server: ViteDevServer;
  bridge: BridgeMount | null;
  session: SandboxSession;
  allowedHosts?: readonly string[];
}): () => void {
  const { server, bridge, session } = input;
  const serverOptions = server.config.server;
  const extraAllowedHosts: string[] = [];
  if (Array.isArray(serverOptions.allowedHosts)) {
    for (const entry of serverOptions.allowedHosts) {
      if (!extraAllowedHosts.includes(entry)) extraAllowedHosts.push(entry);
    }
  }
  for (const entry of input.allowedHosts ?? []) {
    if (!extraAllowedHosts.includes(entry)) extraAllowedHosts.push(entry);
  }
  const stack = server.middlewares;
  let active = true;
  adjustLive(stack, 1);

  const guardAllowedHost = (req: IncomingMessage, res: ServerResponse): boolean => {
    const boundHost = typeof serverOptions.host === 'string' ? serverOptions.host : 'localhost';
    const allowed = isAllowedHost(req.headers.host, boundHost, extraAllowedHosts);
    if (!allowed) {
      res.statusCode = 403;
      res.end(`pyric: refused request for Host '${req.headers.host ?? ''}' (DNS-rebinding guard).`);
      return false;
    }
    return true;
  };

  const toRequestUrl = (req: IncomingMessage & { originalUrl?: string }): URL =>
    new URL(
      req.originalUrl ?? req.url ?? '/',
      `http://${req.headers.host ?? 'localhost'}`,
    );

  server.middlewares.use(
    '/__pyric',
    (req: IncomingMessage & { originalUrl?: string }, res: ServerResponse, next: () => void) => {
      if (!active) {
        const path = viteRequestPath(req);
        const hasLiveGeneration = hasLiveViteGeneration(stack);
        if (!hasLiveGeneration) {
          if (bridge !== null && path === HEALTH_PATH) {
            answerMountClosed(res);
            return;
          }
          // Keep answering `/__pyric/diagnostics` with full namespace guards
          // while the replacement generation boots so a browser connection
          // report across a restart never falls through to Vite's 404 (#2098).
          if (path === DIAGNOSTICS_PATH) {
            if (!guardAllowedHost(req, res)) return;
            const url = toRequestUrl(req);
            Promise.resolve(session.handle(req, res, url))
              .then((handled) => {
                if (!handled) next();
              })
              .catch((error: unknown) => {
                if (!res.headersSent) res.statusCode = 500;
                res.end(error instanceof Error ? error.message : String(error));
              });
            return;
          }
        }
        next();
        return;
      }
      if (!guardAllowedHost(req, res)) return;
      const url = toRequestUrl(req);
      let bridgeResult: boolean | Promise<boolean> = false;
      if (bridge) bridgeResult = bridge.handler(req, res, url);
      Promise.resolve(bridgeResult)
        .then((bridged) => {
          if (bridged) return true;
          return session.handle(req, res, url);
        })
        .then((handled) => {
          if (!handled) next();
        })
        .catch((error: unknown) => {
          if (!res.headersSent) res.statusCode = 500;
          res.end(error instanceof Error ? error.message : String(error));
        });
    },
  );

  return () => {
    if (!active) return;
    active = false;
    adjustLive(stack, -1);
  };
}
