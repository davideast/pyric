/**
 * `--bridge` for `pyric dev` — mounts the MCP bridge on the SAME origin
 * the app is served from, so one URL carries the app, the sandbox SDK, AND
 * the agent endpoint (the retrofit story end-to-end: `pyric dev --bridge`,
 * point an MCP client at `http://localhost:3473/__pyric/mcp`, and the agent
 * drives the sandbox living in the served page).
 *
 * REUSES the bridge internals (`createBridge`, `buildMcpServer`,
 * `attachPeer`, `collectBody`) directly — the shared transport helpers live in
 * `../bridge/server/peer.ts`; this module composes the bridge into the serve /
 * Vite-plugin origin, it is not a fork of the bridge.
 *
 * Routes (composed into the `/__pyric/` namespace handler):
 *   POST /__pyric/mcp       MCP over streamable HTTP
 *   POST /__pyric/hosted/method  service CLI calls on the Node-owned sandbox
 *   GET  /__pyric/health    bridge health JSON
 *   WS   /__pyric/sandbox   the in-page sandbox peer (server `upgrade`)
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createBridge, type BridgeToolEvent } from '../bridge/server/bridge.js';
import { buildMcpServer } from '../bridge/server/mcp.js';
import { getBridgeToolSurface } from '../bridge/server/mcp-contract.js';
import { createAuditWriter } from '../bridge/server/audit.js';
import { answerAndClose, attachPeer, collectBody, isBodyTooLarge } from '../bridge/server/peer.js';
import { formatUrlHost as urlHost } from './advertised-host.js';
import { pointerHeldByAnotherHost, pointerHostAnswers, type ServePointer } from './discovery.js';
import { hostTrustFor } from '../remote/loopback-tls.js';
import { registerLocalSessionToken, writeMode600FileSync } from './local-session-token.js';
import { boundedFetch } from '../bounded-request.js';
import { cliVersion } from '../pkg-version.js';
import { opaqueProjectKey } from './project-key.js';
import {
  createGuardPolicy,
  effectiveRequestScheme,
  evaluateGuard,
  isAdmittedPeer,
  isLoopbackHostHeader,
  parseAllowPeersSetting,
  parseTrustProxySetting,
  type RemoteAccessOptions,
} from './guard-policy.js';
import { resolveRequestHostContext } from './forwarded-proxy.js';
import { parseHostHeader } from './host-pattern.js';
import {
  getHeader,
  isAllowedHost,
  isAllowedOriginOnPorts,
  isAllowedSessionToken,
  isForeignFetchSite,
  isLocalPeer,
} from './loopback-guard.js';
import { createAppPorts, type AppPorts } from './app-ports.js';
import { MAX_BRIDGE_FRAME_BYTES, MAX_MOUNTED_MCP_SESSIONS, STORAGE_BYTE_ROUTE_CAPABILITY, WORKER_PORT_CAPABILITY, WORKER_RELAY_CAPABILITY } from '../bridge/protocol.js';
import type { BridgeMessage } from '../bridge/protocol.js';
import type { LiveHostState } from './live-host-state.js';
import { isLiveSessionRoute, serveLiveSessionRoute, withLiveObservedSession } from './live-session-routes.js';
import { STORAGE_ROUTE_PREFIX } from './worker/protocol/storage.js';
import type { InitPayload, RulesDestination } from './init-payload.js';
import type { createHostedRuntime, HostedRuntimeOptions } from './hosted/runtime.js';
import { HOSTED_METHOD_PATH, HOSTED_METHOD_BODY_LIMIT, HOSTED_REPRO_PATH, hostedMethodRequest, hostedReproRequest } from './hosted/method-protocol.js';
import { tabCallRoute, runHostedMethod } from './hosted/live-reads.js';
import type { PyricWrite, PyricWriteRefusal } from './hosted/own-writes.js';
import { MCP_PROJECT_HEADER, MCP_INSTANCE_HEADER, mcpProjectError } from './mcp-project.js';
import { proxyTargetsOf } from './vite-proxy-check.js';

const WS_PATH = '/__pyric/sandbox';
const MCP_PATH = '/__pyric/mcp';
export const HEALTH_PATH = '/__pyric/health';

/** The 503 a closed mount answers its routes with, so a client knows the host is going away. */
export function answerMountClosed(res: ServerResponse): void {
  res.writeHead(503, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'pyric bridge: mount is closed' }));
}

/**
 * Test-only: `PYRIC_TEST_PEER_LIVENESS_MS` shortens the host's peer liveness
 * window so app scenarios (`test/apps/host-closes-silent-page`) need not wait
 * the real 90s. It is read once when the mount is created and is not a user
 * setting. Anything other than a positive integer leaves the default.
 */
function testPeerLivenessMs(): number | undefined {
  const raw = process.env.PYRIC_TEST_PEER_LIVENESS_MS;
  const value = Number(raw);
  const isPositiveInteger = Number.isInteger(value) && value > 0;
  if (isPositiveInteger) return value;
  return undefined;
}

export interface BridgeMountOptions {
  hosted?: boolean;
  project?: string;
  projectKey?: string;
  disableAuditLog?: boolean;
  /** WS-upgrade rebinding/origin guard config. The upgrade path bypasses the
   *  static server's request-time `isAllowedHost`, so the mount guards it here
   *  with the SAME allow rule (bound host + loopback + `--allowed-host`).
   *  `allowedHosts: true` = the caller (vite `server.allowedHosts: true`) opted
   *  into all hosts. Omit ⇒ loopback-only. */
  upgradeGuard?: { boundHost: string; allowedHosts?: string[] | true };
  /** Accept a page on the port of a dev server that proxies `/__pyric/*` to
   *  this one (`pyric sandbox -- next dev`). Only the standalone server sets
   *  it. A mount inside a dev server, such as the Vite plugin's, serves the
   *  page on its own port, which the connection's port already covers. */
  learnsProxyPorts?: boolean;
  /** The app's ports, shared with the namespace's guarded routes. The caller
   *  that passes them teaches them from each request, so the mount does not.
   *  Absent, the mount keeps its own and learns when `learnsProxyPorts`. */
  appPorts?: AppPorts;
  /** Held only by a host a live seam started (`live-host-state.ts`): its status joins the health report. */
  liveHost?: LiveHostState;
  /** Live mode's refusal of pyric's own writes (`hosted/own-writes.ts`), applied to MCP in-process mutators too. */
  ownWriteRefusal?: PyricWriteRefusal;
  /** Per-boot capability token shared with the host's namespace; minted per mount when omitted. */
  sessionToken?: string;
  /** Require `sessionToken` on MCP, hosted, health-detail, and WS routes even outside live mode. */
  requireSessionToken?: boolean;
  /** Optional remote-access policy for peer CIDRs, trusted proxy headers, and browser unlock. */
  remoteAccess?: RemoteAccessOptions;
  /** Optional diagnostic sink receiving throttled WebSocket upgrade refusal lines. */
  upgradeRejectionLogger?: (line: string) => void;
}

export interface BridgeMount {
  /** Per-boot capability token required on control, admin, live, MCP, and WS routes. */
  readonly sessionToken: string;
  /** A null database or Storage source clears the rules, so the default policy applies. */
  /** `instance` names the RTDB instance a database ruleset deploys to, absent
   *  for the default instance, or an unresolved deploy target. */
  deployHostedRules(service: 'firestore' | 'firestore-indexes' | 'database' | 'storage', source: string | null, instance?: RulesDestination): Promise<void>;
  startHostedSandbox(payload: InitPayload, baseUrl: string | (() => string), ai?: HostedRuntimeOptions): Promise<void>;
  /** Stable per-process identity (mirrors `/__pyric/health`'s instanceId).
   *  The pointer writer records this so the proxy can verify it reached this
   *  exact server across a cross-family port collision. */
  readonly instanceId: string;
  /** Canonical project identity used by health, audit, URLs, and discovery. */
  readonly project: string;
  /** Namespace-handler tier: returns true when the request was handled. */
  handler(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
  /** Attach all bridge-owned host resources and return their explicit owner. */
  attachHost(options: BridgeHostOptions): BridgeHostAttachment;
  /** Close every attachment, peer, and MCP session. Idempotent. */
  close(): Promise<void>;
  /** Whether a sandbox peer (a browser tab / SharedWorker relay) is currently
   *  connected. In-process callers (the Vite plugin's Functions start) poll
   *  this instead of self-fetching `/__pyric/health`, which avoids a loopback
   *  fetch on the same event loop. Mirrors `health().sandboxConnected`. */
  sandboxConnected(): boolean;
  onSandboxPeerConnected(listener: () => void): () => void;
  /** The browser-side WS URL for the init payload (`bridgeUrl`). */
  wsUrl(origin: BridgeOrigin): string;
  /** The MCP endpoint for the banner. */
  mcpUrl(origin: BridgeOrigin): string;
}

/** Where a host serves: its host and port, and whether it serves HTTPS. */
export interface BridgeOrigin {
  host: string;
  port: number;
  /** The server serves TLS, so its urls are https and wss. */
  secure?: boolean;
}

function schemes(origin: BridgeOrigin): { http: string; ws: string } {
  return origin.secure === true ? { http: 'https', ws: 'wss' } : { http: 'http', ws: 'ws' };
}

/** The base url a host at `origin` is opened at. */
export function originUrl(origin: BridgeOrigin): string {
  return `${schemes(origin).http}://${urlHost(origin.host)}:${origin.port}`;
}

/** A host as a URL writes it: wildcard binds map to `localhost`, bare IPv6 literals are bracketed. */
export { urlHost };

export interface BridgeHostOptions {
  /** Every server accepting upgrades (static serve may bind both IP families). */
  servers: Server[];
  /** Server whose listen/close lifecycle owns discovery publication. */
  lifecycleServer?: Server;
  projectDir: string;
  /** Returns null until a stable, externally reachable origin is known. */
  origin(): BridgeOrigin | null;
  /** Defaults true. A host with a broader ordered shutdown can opt out and
   *  explicitly close the returned attachment from its own close listener. */
  closeOnServerClose?: boolean;
  /** Vite cannot dual-bind, so its adapter enables the cross-family probe. */
  collision?: {
    warn(message: string, options?: { timestamp?: boolean }): void;
    /** Internal deterministic test seam. */
    fetchImpl?: typeof fetch;
  };
}

export interface BridgeHostAttachment {
  close(): Promise<void>;
}

function fallbackLiveWriteRefusal(write: PyricWrite): Error {
  return Object.assign(
    new Error(
      `[pyric] ${write.action} refused in Live mode: pyric never mutates live projects or local capture/identity state from MCP (${write.writer}).`,
    ),
    { code: 'PYRIC_LIVE_REFUSED' },
  );
}

export function createBridgeMount(opts: BridgeMountOptions = {}): BridgeMount {
  const sessionToken = opts.sessionToken ?? randomBytes(24).toString('base64url');
  const peerOptions = { livenessTimeoutMs: testPeerLivenessMs() };
  // The ports a page of this app may name in its Origin (see app-ports.ts).
  const sharesPorts = opts.appPorts !== undefined;
  const defaultAllowedHosts: string[] = [];
  if (Array.isArray(opts.upgradeGuard?.allowedHosts)) {
    for (const host of opts.upgradeGuard.allowedHosts) {
      if (!defaultAllowedHosts.includes(host)) defaultAllowedHosts.push(host);
    }
  }
  for (const host of opts.remoteAccess?.allowedHosts ?? []) {
    if (!defaultAllowedHosts.includes(host)) defaultAllowedHosts.push(host);
  }
  const appPorts =
    opts.appPorts ??
    createAppPorts(opts.upgradeGuard?.boundHost ?? 'localhost', {
      allowedHosts: defaultAllowedHosts,
      trustProxy: opts.remoteAccess?.trustProxy,
    });
  const learnsHere = opts.learnsProxyPorts === true && !sharesPorts;
  let hostedRuntime: Awaited<ReturnType<typeof createHostedRuntime>> | undefined;
  let hostedStartup: Promise<void> | undefined;
  let disconnectHosted: (() => void) | undefined;
  let captureProjectDir = opts.projectKey ?? process.cwd();
  const isLiveMode = opts.liveHost !== undefined;
  const requiresSessionToken = isLiveMode || opts.requireSessionToken === true;
  let activeWriteRefusal: PyricWriteRefusal | undefined =
    opts.ownWriteRefusal ?? (isLiveMode ? fallbackLiveWriteRefusal : undefined);
  const project = opts.project ?? 'sandbox';
  const disablesAuditLog = Boolean(opts.disableAuditLog);
  const auditWriter = disablesAuditLog ? null : createAuditWriter(project);
  const recordsAudit = auditWriter !== null;

  const bridgeVersion = cliVersion();
  const bridge = createBridge({
    mode: isLiveMode ? 'live' : 'sandbox',
    project,
    projectKey: opts.projectKey,
    version: bridgeVersion,
    onToolEvent: recordsAudit ? (event: BridgeToolEvent) => auditWriter.write(event) : undefined,
    tabRoute: opts.liveHost === undefined ? undefined : tabCallRoute,
  });

  // STATEFUL MCP: a per-session transport+server map, mirroring the standalone
  // bridge (`bridge/server/standalone.ts`). Each Streamable-HTTP client gets an
  // `Mcp-Session-Id` on initialize and resumes the SAME session on every later
  // request. The old per-request, `sessionIdGenerator: undefined` build returned
  // no session id, so clients (Claude Code, Cursor) dropped and 404'd on every
  // reconnect/dev-server restart. The long-lived `bridge` (peer + dispatch +
  // audit) is shared; each session owns its transport+server.
  const SESSION_IDLE_MS = 10 * 60_000;
  type Session = {
    transport: StreamableHTTPServerTransport;
    close: () => Promise<void>;
    idle: ReturnType<typeof setTimeout> | null;
    sessionId: string | null;
    closing: Promise<void> | null;
  };
  const sessions = new Map<string, Session>();
  const pendingSessions = new Set<Session>();
  const attachments = new Set<BridgeHostAttachment>();
  let closed = false;
  let closePromise: Promise<void> | null = null;

  const bumpIdle = (s: Session): void => {
    const idle = s.idle;
    const hasIdleTimer = idle !== null;
    if (hasIdleTimer) clearTimeout(idle);
    s.idle = setTimeout(() => {
      const sessionId = s.sessionId;
      const isRegistered = !!sessionId;
      if (isRegistered) sessions.delete(sessionId);
      pendingSessions.delete(s);
      void s.close();
    }, SESSION_IDLE_MS);
  };

  const newSession = async (): Promise<Session> => {
    if (closed) {
      throw Object.assign(new Error('pyric bridge: mount is closed'), { statusCode: 503 });
    }
    const isAtSessionCapacity = sessions.size + pendingSessions.size >= MAX_MOUNTED_MCP_SESSIONS;
    if (isAtSessionCapacity) {
      throw Object.assign(new Error(`pyric bridge: at session cap (${MAX_MOUNTED_MCP_SESSIONS})`), { statusCode: 503 });
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        if (closed) {
          pendingSessions.delete(session);
          void session.close();
          return;
        }
        session.sessionId = id;
        sessions.set(id, session);
        pendingSessions.delete(session);
        bumpIdle(session);
      },
    });
    const session: Session = {
      transport,
      close: async () => {},
      idle: null,
      sessionId: null,
      closing: null,
    };
    session.transport.onclose = () => {
      const sessionId = session.sessionId;
      const isRegistered = !!sessionId;
      if (isRegistered) sessions.delete(sessionId);
      pendingSessions.delete(session);
    };
    const surface = getBridgeToolSurface({
      projectDir: captureProjectDir,
      consumers: bridge.consumers,
      callerIdentity: bridge.callerIdentity,
    });
    const server = buildMcpServer(bridge, {
      forwarded: surface.forwarded, inProcess: surface.inProcess,
      mode: isLiveMode ? 'live' : 'sandbox', projectDir: captureProjectDir,
      writeRefusal: activeWriteRefusal,
    });
    session.close = () => {
      session.closing ??= (async () => {
        const idle = session.idle;
        const hasIdleTimer = idle !== null;
        if (hasIdleTimer) clearTimeout(idle);
        session.idle = null;
        await server.close().catch(() => {});
        await session.transport.close().catch(() => {});
      })();
      return session.closing;
    };
    pendingSessions.add(session);
    try {
      await server.connect(session.transport);
    } catch (error) {
      pendingSessions.delete(session);
      await session.close();
      throw error;
    }
    return session;
  };

  const closeSession = async (session: Session): Promise<void> => {
    const sessionId = session.sessionId;
    const isRegistered = !!sessionId;
    if (isRegistered) sessions.delete(sessionId);
    pendingSessions.delete(session);
    await session.close();
  };

  const removeOwnedPointer = (pointer: string): void => {
    try {
      const isMissing = !existsSync(pointer);
      if (isMissing) return;
      const current = JSON.parse(readFileSync(pointer, 'utf8')) as { instanceId?: string };
      const ownsPointer = current.instanceId === bridge.instanceId;
      if (ownsPointer) rmSync(pointer);
    } catch {
      // Best effort. A malformed or concurrently replaced pointer is not ours.
    }
  };

  /** The pointer's contents when it names another live host; null when this mount may write it. */
  const livePointerHolder = (pointer: string): ServePointer | null => {
    try {
      const isMissing = !existsSync(pointer);
      if (isMissing) return null;
      const current = JSON.parse(readFileSync(pointer, 'utf8')) as ServePointer;
      return pointerHeldByAnotherHost(current, bridge.instanceId) ? current : null;
    } catch {
      // A malformed pointer names no host.
      return null;
    }
  };

  const mount: BridgeMount = {
    sessionToken,
    async deployHostedRules(service, source, instance) {
      const runtime = hostedRuntime;
      const isMissing = runtime === undefined;
      if (isMissing) throw new Error('The hosted sandbox is not running.');
      await runtime.deployRules(service, source, instance);
    },
    async startHostedSandbox(payload, baseUrl, ai) {
      if (closed) throw new Error('pyric bridge: cannot start a closed mount');
      const alreadyStarted = hostedRuntime !== undefined || hostedStartup !== undefined;
      if (alreadyStarted) throw new Error('The Node sandbox is already running.');
      const starting = (async () => {
        const { createHostedRuntime } = await import('./hosted/runtime.js');
        const liveHost = opts.liveHost;
        if (ai?.ownWriteRefusal !== undefined) {
          activeWriteRefusal = ai.ownWriteRefusal;
        }
        const fromSandbox = (message: BridgeMessage): void => {
          liveHost?.outbound(message);
          bridge.handleSandboxMessage(message);
        };
        const hostOptions = {
          ...withLiveObservedSession(ai, liveHost?.sessionData),
          ownWriteRefusal: activeWriteRefusal,
          requireSessionToken: requiresSessionToken,
        };
        hostedRuntime = await createHostedRuntime(payload, baseUrl, fromSandbox, opts.projectKey ?? process.cwd(), hostOptions);
        if (closed) throw new Error('The hosted sandbox closed during startup.');
        liveHost?.readClientIds(hostedRuntime.clientIdOf);
        const receive = hostedRuntime.receive;
        const toSandbox = liveHost === undefined ? receive : (message: BridgeMessage): void => {
          liveHost.inbound(message);
          receive(message);
        };
        disconnectHosted = bridge.registerSandboxPeer(
          toSandbox,
          [...hostedRuntime.toolNames],
          hostedRuntime.instanceId,
          [WORKER_PORT_CAPABILITY, WORKER_RELAY_CAPABILITY, STORAGE_BYTE_ROUTE_CAPABILITY],
        );
      })();
      hostedStartup = starting;
      try {
        await starting;
      } finally {
        hostedStartup = undefined;
      }
    },
    project,
    instanceId: bridge.instanceId,

    async handler(req, res, url) {
      if (learnsHere) appPorts.learn(req);
      const isHealthRequest = url.pathname === HEALTH_PATH;
      const isMcpRequest = url.pathname === MCP_PATH;
      const isHostedRepro = url.pathname === HOSTED_REPRO_PATH;
      // The repro route takes the same guards as a direct command.
      const isHostedMethod = url.pathname === HOSTED_METHOD_PATH || isHostedRepro;
      const isLiveRoute = isLiveSessionRoute(url.pathname);
      const isStorageBytes = url.pathname.startsWith(STORAGE_ROUTE_PREFIX);
      const isMountRoute = isHealthRequest || isMcpRequest || isHostedMethod || isLiveRoute || isStorageBytes;
      const guard = opts.upgradeGuard;
      const boundHost = guard?.boundHost ?? 'localhost';
      const extraAllowedHosts: string[] = [];
      if (Array.isArray(guard?.allowedHosts)) {
        for (const host of guard.allowedHosts) {
          if (!extraAllowedHosts.includes(host)) extraAllowedHosts.push(host);
        }
      }
      for (const host of opts.remoteAccess?.allowedHosts ?? []) {
        if (!extraAllowedHosts.includes(host)) extraAllowedHosts.push(host);
      }
      const remoteAccessEnabled = opts.remoteAccess !== undefined;
      const allowPeers = parseAllowPeersSetting(opts.remoteAccess?.allowPeers);
      const trustProxy = parseTrustProxySetting(opts.remoteAccess?.trustProxy);
      const allowLiveRemotePeers = opts.remoteAccess?.allowLiveRemotePeers === true;
      const isRemotePeer = !isLocalPeer(req);
      if (isMountRoute && isRemotePeer) {
        if (isLiveRoute && !allowLiveRemotePeers) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: 'Forbidden: live routes refuse non-loopback peers unless allowLiveRemotePeers is enabled',
            }),
          );
          return true;
        }
        if (!isAdmittedPeer(req, { allowPeers })) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Forbidden: this route answers clients on this machine only' }));
          return true;
        }
      }
      const rejectsClosedRequest = closed && isMountRoute;
      if (rejectsClosedRequest) {
        answerMountClosed(res);
        return true;
      }
      const policyFor = (surface: 'bridge-http' | 'bridge-live' | 'bridge-storage', requireToken: boolean) =>
        createGuardPolicy({
          boundHost,
          allowedHosts: extraAllowedHosts,
          allowPeers: opts.remoteAccess?.allowPeers,
          trustProxy: opts.remoteAccess?.trustProxy,
          browserUnlock: opts.remoteAccess?.browserUnlock,
          allowLiveRemotePeers,
          remoteAccessEnabled,
          sessionToken,
          requireSessionToken: requireToken,
        });
      const requestPorts = appPorts.forRequest(req);
      if (isHealthRequest) {
        const authenticated = isAllowedSessionToken(req, url, sessionToken);
        const isRemoteRequest = isRemotePeer || !isLoopbackHostHeader(getHeader(req, 'host'));
        const healthPolicy = policyFor('bridge-http', isRemoteRequest && requiresSessionToken);
        if (!isRemoteRequest || (requiresSessionToken && authenticated) || remoteAccessEnabled) {
          const decision = evaluateGuard(req, healthPolicy, 'bridge-http', {
            url,
            extraAppPorts: requestPorts,
          });
          if (!decision.ok) {
            if (decision.status === 401 && decision.unlockRequired) {
              res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
              res.end(
                JSON.stringify({
                  error: 'unlock_required',
                  reason: decision.reason,
                  unlockPath: '/__pyric/unlock',
                  message: decision.message,
                }),
              );
              return true;
            }
            res.writeHead(decision.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
            res.end(JSON.stringify({ error: decision.message, reason: decision.reason }));
            return true;
          }
        } else {
          res.writeHead(403).end();
          return true;
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' }).end();
          return true;
        }
        const fullHealth = bridge.health();
        let body: Record<string, unknown>;
        if (!requiresSessionToken || authenticated) {
          const live = opts.liveHost === undefined ? {} : { live: opts.liveHost.report() };
          // The Vite plugin's verdict on each `server.proxy` target (`vite-proxy-check.ts`).
          const proxyTargets = proxyTargetsOf(bridge.instanceId);
          const proxied = proxyTargets === undefined ? {} : { proxyTargets };
          body = { ...fullHealth, ...live, ...proxied };
        } else {
          body = {
            status: fullHealth.status,
            mode: fullHealth.mode,
            instanceId: fullHealth.instanceId,
            sandboxConnected: fullHealth.sandboxConnected,
          };
        }
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body));
        return true;
      }
      const requiresControlGuard = isMcpRequest || isHostedMethod || isLiveRoute;
      if (requiresControlGuard) {
        const routeRequiresToken = requiresSessionToken || isLiveRoute;
        const surface = isLiveRoute ? 'bridge-live' : 'bridge-http';
        const authenticated = isAllowedSessionToken(req, url, sessionToken);
        const hostHeader = getHeader(req, 'host');
        const isLocalHost = isAllowedHost(hostHeader, boundHost, []);
        const isExtraHost = !isLocalHost && isAllowedHost(hostHeader, boundHost, extraAllowedHosts);
        if (routeRequiresToken && isExtraHost && !remoteAccessEnabled && !authenticated) {
          // Preserve 401 when route always requires session token on explicit allowedHost.
          const scheme = effectiveRequestScheme(req, trustProxy);
          const originHeader = getHeader(req, 'origin');
          if (
            !isAllowedOriginOnPorts(originHeader, boundHost, extraAllowedHosts, requestPorts, scheme) ||
            isForeignFetchSite(req, boundHost, requestPorts, scheme, extraAllowedHosts)
          ) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'Forbidden: invalid host or origin' }));
            return true;
          }
          res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid session capability token' }));
          return true;
        }
        const controlPolicy = policyFor(surface, routeRequiresToken);
        const decision = evaluateGuard(req, controlPolicy, surface, {
          url,
          extraAppPorts: requestPorts,
        });
        if (!decision.ok) {
          res.writeHead(decision.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          if (decision.unlockRequired) {
            res.end(
              JSON.stringify({
                error: 'unlock_required',
                reason: decision.reason,
                unlockPath: '/__pyric/unlock',
                message: decision.message,
              }),
            );
          } else {
            res.end(JSON.stringify({ error: decision.message, reason: decision.reason }));
          }
          return true;
        }
      }
      if (isStorageBytes) {
        // Only a page this server serves, or a process with no Origin, reaches
        // object bytes. An upload session also takes its bytes from the origin
        // its creator named. `allowedHosts: true` never bypasses this guard, and
        // `--allowed-host` / `?token=` never reaches unauthenticated remote byte routes.
        const authenticatedSession = isAllowedSessionToken(req, url, sessionToken);
        const originHeader = getHeader(req, 'origin');
        const hostCtx = resolveRequestHostContext(req, {
          boundHost,
          allowedHosts: extraAllowedHosts,
          allowPeers,
          trustProxy,
          remoteAccessEnabled,
        });
        if (!hostCtx.ok) {
          res.writeHead(403, { 'content-type': 'text/plain' }).end('Forbidden: invalid host or origin');
          return true;
        }
        const effectiveScheme = hostCtx.effectiveScheme;
        const isExtraHost = hostCtx.isExtraHost;
        const isRemoteRequest = isRemotePeer || hostCtx.isRemoteHost;
        if (isExtraHost && !remoteAccessEnabled && !(requiresSessionToken && authenticatedSession)) {
          res.writeHead(403, { 'content-type': 'text/plain' }).end('Forbidden: invalid host or origin');
          return true;
        }
        const ports = [...requestPorts];
        if (hostCtx.trustedProxy) {
          for (const candidate of [hostCtx.hostHeader, hostCtx.forwardedHost]) {
            if (candidate === undefined) continue;
            const parsedHost = parseHostHeader(candidate);
            if (parsedHost?.port !== undefined && !ports.includes(parsedHost.port)) {
              ports.push(parsedHost.port);
            }
          }
        }
        const byteAllowedHosts = isExtraHost ? extraAllowedHosts : [];
        const allowsSessionOrigin = hostedRuntime?.storageAllowsOrigin(url, originHeader) === true;
        const allowedOrigin =
          isAllowedOriginOnPorts(originHeader, boundHost, byteAllowedHosts, ports, effectiveScheme) ||
          allowsSessionOrigin;
        if (!allowedOrigin || (!allowsSessionOrigin && isForeignFetchSite(req, boundHost, ports, effectiveScheme, byteAllowedHosts))) {
          res.writeHead(403, { 'content-type': 'text/plain' }).end('Forbidden: invalid host or origin');
          return true;
        }
        if (isRemoteRequest && !authenticatedSession) {
          res.writeHead(401, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end(
            'pyric: session unlock required. Open /__pyric/unlock to pair this browser.',
          );
          return true;
        }
        const runtime = hostedRuntime;
        const hasNoHostedRuntime = runtime === undefined;
        if (hasNoHostedRuntime) {
          res.writeHead(404).end();
          return true;
        }
        return runtime.storageHttp(req, res, url);
      }
      if (isLiveRoute) {
        const context = { sessionData: opts.liveHost?.sessionData, runtime: hostedRuntime, instanceId: bridge.instanceId };
        return serveLiveSessionRoute(url.pathname, req, res, context);
      }
      if (isHostedRepro) {
        const runtime = hostedRuntime;
        const hasNoHostedRuntime = runtime === undefined;
        if (hasNoHostedRuntime) {
          res.writeHead(404).end();
          return true;
        }
        const rejectsHttpMethod = req.method !== 'POST';
        if (rejectsHttpMethod) {
          res.writeHead(405, { allow: 'POST' }).end();
          return true;
        }
        try {
          const call = hostedReproRequest.parse(await collectBody(req, HOSTED_METHOD_BODY_LIMIT));
          const targetsAnotherInstance = call.instanceId !== bridge.instanceId;
          if (targetsAnotherInstance) {
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'The discovered host instance has changed.' }));
            return true;
          }
          const repro = await runtime.captureRepro(call.projectDir);
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(repro));
        } catch (error) {
          const body = JSON.stringify({ error: error instanceof Error ? error.message : String(error) });
          if (isBodyTooLarge(error)) {
            answerAndClose(req, res, 413, { 'content-type': 'application/json' }, body);
            return true;
          }
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(body);
        }
        return true;
      }
      if (isHostedMethod) {
        const runtime = hostedRuntime;
        const hasNoHostedRuntime = runtime === undefined;
        if (hasNoHostedRuntime) {
          res.writeHead(404).end();
          return true;
        }
        const rejectsHttpMethod = req.method !== 'POST';
        if (rejectsHttpMethod) {
          res.writeHead(405, { allow: 'POST' }).end();
          return true;
        }
        try {
          const call = hostedMethodRequest.parse(await collectBody(req, HOSTED_METHOD_BODY_LIMIT));
          const targetsAnotherInstance = call.instanceId !== bridge.instanceId;
          if (targetsAnotherInstance) {
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, summary: 'The discovered host instance has changed.' }));
            return true;
          }
          const liveTabs = opts.liveHost === undefined ? undefined : bridge.tabTools;
          const result = await runHostedMethod(liveTabs, call, () => runtime.runMethod(call, req.socket));
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
        } catch (error) {
          const summary = error instanceof Error ? error.message : String(error);
          const body = JSON.stringify({ ok: false, summary });
          if (isBodyTooLarge(error)) {
            answerAndClose(req, res, 413, { 'content-type': 'application/json' }, body);
            return true;
          }
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(body);
        }
        return true;
      }
      if (isMcpRequest) {
        const selectedInstance = req.headers[MCP_INSTANCE_HEADER];
        const targetsAnotherInstance = selectedInstance !== undefined && selectedInstance !== bridge.instanceId;
        if (targetsAnotherInstance) {
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'The discovered host instance has changed.' }));
          return true;
        }
        const projectError = mcpProjectError(req.headers[MCP_PROJECT_HEADER], opts.projectKey ?? process.cwd());
        const targetsWrongProject = projectError !== null;
        if (targetsWrongProject) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: projectError }));
          return true;
        }
        try {
          const sessionId = (req.headers['mcp-session-id'] ?? req.headers['Mcp-Session-Id']) as string | undefined;
          let session: Session;
          let created = false;
          const resumesSession = !!sessionId;
          if (resumesSession) {
            const existing = sessions.get(sessionId);
            const isUnknownSession = existing === undefined;
            if (isUnknownSession) {
              res.writeHead(404, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'pyric bridge: MCP session not found' }));
              return true;
            }
            session = existing;
            bumpIdle(session);
          } else {
            session = await newSession();
            created = true;
          }

          const deletesSession = req.method === 'DELETE' && resumesSession;
          if (deletesSession) {
            await closeSession(session);
            res.writeHead(204).end();
            return true;
          }
          // The transport reads the raw request stream itself. Do NOT pre-parse
          // the body (the old `collectBody` path); a double read hangs the
          // initialize POST.
          try {
            await session.transport.handleRequest(req, res);
          } finally {
            // A request without a session id is allowed to allocate only while
            // it attempts initialization. Invalid/non-initialize traffic must
            // not strand an uninitialized transport against the session cap.
            const failedToInitialize = created && session.sessionId === null;
            if (failedToInitialize) await closeSession(session);
          }
        } catch (err) {
          const statusCode = (err as { statusCode?: number })?.statusCode ?? 500;
          const canSendError = !res.headersSent;
          if (canSendError) {
            res.writeHead(statusCode, { 'content-type': 'application/json' });
            const isError = err instanceof Error;
            const message = isError ? err.message : String(err);
            res.end(JSON.stringify({ error: message }));
          }
        }
        return true;
      }
      return false;
    },
    attachHost({
      servers,
      lifecycleServer = servers[0],
      projectDir,
      origin,
      collision,
      closeOnServerClose = true,
    }) {
      if (closed) throw new Error('pyric bridge: cannot attach a closed mount');
      captureProjectDir = projectDir;
      const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BRIDGE_FRAME_BYTES });
      const guard = opts.upgradeGuard;
      const pointer = join(projectDir, '.pyric', 'serve.json');
      const upgradedSockets = new Set<Duplex>();
      const collisionAbort = new AbortController();
      let collisionProbe: Promise<void> | null = null;
      let pointerSettle: Promise<void> | null = null;
      let unregisterPortToken: (() => void) | undefined;
      let attachmentClosed = false;
      let attachmentClosePromise: Promise<void> | null = null;

      const rejectionLogTimestamps = new Map<string, number>();
      const WS_LOG_COOLDOWN_MS = 30_000;
      const MAX_WS_LOG_KEYS = 64;
      const logUpgradeRejection = (reason: string, host: string | undefined, message: string): void => {
        if (opts.upgradeRejectionLogger === undefined) return;
        const cleanHost = (host ?? '<none>').replace(/[\r\n\t\x00-\x1f\x7f]/g, '').slice(0, 64);
        const key = `${reason}:${cleanHost}`;
        const now = Date.now();
        const previous = rejectionLogTimestamps.get(key);
        if (previous !== undefined && now - previous < WS_LOG_COOLDOWN_MS) return;
        rejectionLogTimestamps.delete(key);
        rejectionLogTimestamps.set(key, now);
        if (rejectionLogTimestamps.size > MAX_WS_LOG_KEYS) {
          const oldest = rejectionLogTimestamps.keys().next().value;
          if (typeof oldest === 'string') rejectionLogTimestamps.delete(oldest);
        }
        opts.upgradeRejectionLogger(`WS /__pyric/sandbox rejected (${reason}): ${message}`);
      };

      const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
        let upgradeUrl: URL;
        try {
          upgradeUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
        } catch {
          return;
        }
        const isUnrelatedPath = upgradeUrl.pathname !== WS_PATH;
        if (isUnrelatedPath) return;
        const boundHost = guard?.boundHost ?? 'localhost';
        const allowedHostsList: string[] = [];
        if (Array.isArray(guard?.allowedHosts)) {
          for (const host of guard.allowedHosts) {
            if (!allowedHostsList.includes(host)) allowedHostsList.push(host);
          }
        }
        for (const host of opts.remoteAccess?.allowedHosts ?? []) {
          if (!allowedHostsList.includes(host)) allowedHostsList.push(host);
        }
        const acceptsProxiedPage = opts.learnsProxyPorts === true;
        const ports = acceptsProxiedPage ? appPorts.forUpgrade(req) : appPorts.forRequest(req);
        const upgradePolicy = createGuardPolicy({
          boundHost,
          allowedHosts: allowedHostsList,
          allowPeers: opts.remoteAccess?.allowPeers,
          trustProxy: opts.remoteAccess?.trustProxy,
          browserUnlock: opts.remoteAccess?.browserUnlock,
          allowLiveRemotePeers: opts.remoteAccess?.allowLiveRemotePeers,
          remoteAccessEnabled: opts.remoteAccess !== undefined,
          sessionToken,
          requireSessionToken: requiresSessionToken,
        });
        const surface = isLiveMode ? 'bridge-live' : 'bridge-ws';
        const decision = evaluateGuard(req, upgradePolicy, surface, {
          url: upgradeUrl,
          extraAppPorts: ports,
        });
        if (!decision.ok) {
          logUpgradeRejection(decision.reason, getHeader(req, 'host'), decision.message);
          socket.destroy();
          return;
        }
        upgradedSockets.add(socket);
        socket.once('close', () => upgradedSockets.delete(socket));
        wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
          const allowSandboxPeer = opts.hosted !== true;
          let peerBridge = bridge;
          if (
            decision.isRemoteRequest &&
            typeof bridge.projectKey === 'string' &&
            bridge.projectKey.length > 0
          ) {
            peerBridge = Object.create(bridge, {
              projectKey: {
                value: opaqueProjectKey(bridge.projectKey),
                enumerable: true,
              },
            }) as typeof bridge;
          }
          attachPeer(peerBridge, ws, allowSandboxPeer, peerOptions);
        });
      };

      const writePointer = (currentOrigin: BridgeOrigin): void => {
        try {
          const url = originUrl(currentOrigin);
          const tlsCarrier = (lifecycleServer ?? servers[0]) as
            | { cert?: unknown; ca?: unknown }
            | undefined;
          const tlsTrust =
            currentOrigin.secure === true && tlsCarrier !== undefined
              ? hostTrustFor(url, { cert: tlsCarrier.cert, ca: tlsCarrier.ca })
              : null;
          writeMode600FileSync(
            pointer,
            JSON.stringify({
              url,
              mcpUrl: mount.mcpUrl(currentOrigin),
              port: currentOrigin.port,
              pid: process.pid,
              instanceId: bridge.instanceId,
              project,
              token: sessionToken,
              ...(tlsTrust !== null
                ? { tls: { ca: tlsTrust.ca, fingerprint256: tlsTrust.fingerprint256 } }
                : {}),
            }, null, 2) + '\n',
          );
        } catch {
          // Discovery falls back to a port scan.
        }
      };

      const warnPointer = (message: string): void => {
        const warn = collision?.warn ?? ((text: string) => { process.stderr.write(text); });
        warn(message);
      };

      /**
       * A live holder keeps the pointer only while its host answers. Its
       * process can outlive its listener (an orphan whose terminal closed),
       * and a pointer to it would send every client to a dead host (#1641).
       */
      const settleHeldPointer = async (holder: ServePointer, currentOrigin: BridgeOrigin): Promise<void> => {
        const holderAnswers = await pointerHostAnswers(holder);
        if (attachmentClosed) return;
        const here = originUrl(currentOrigin);
        const named = `${holder.url ?? 'unknown url'}, pid ${String(holder.pid)}`;
        if (holderAnswers) {
          warnPointer(
            `\n⚠  pyric: ${pointer} names another running sandbox (${named}). ` +
              `This server at ${here} leaves it in place, so ` +
              '`pyric <tool> <method>`, `pyric mcp`, and PYRIC_SANDBOX=remote keep finding that one.\n',
          );
          return;
        }
        const current = livePointerHolder(pointer);
        const holderChanged = current !== null && current.instanceId !== holder.instanceId;
        if (holderChanged) return;
        writePointer(currentOrigin);
        warnPointer(
          `\n⚠  pyric: ${pointer} named a sandbox whose process runs but does not answer (${named}). ` +
            `This server at ${here} replaces it, so ` +
            '`pyric <tool> <method>`, `pyric mcp`, and PYRIC_SANDBOX=remote find this one.\n',
        );
      };

      const publish = (): void => {
        const currentOrigin = origin();
        const cannotPublish = !currentOrigin?.port || attachmentClosed;
        if (cannotPublish) return;
        unregisterPortToken?.();
        unregisterPortToken = registerLocalSessionToken(currentOrigin.port, sessionToken);
        const holder = livePointerHolder(pointer);
        if (holder === null) {
          writePointer(currentOrigin);
          return;
        }
        const isSettling = pointerSettle !== null;
        if (isSettling) return;
        const current = settleHeldPointer(holder, currentOrigin);
        pointerSettle = current;
        void current.finally(() => {
          const isCurrentSettle = pointerSettle === current;
          if (isCurrentSettle) pointerSettle = null;
        });
      };

      const probeCollision = async (): Promise<void> => {
        const currentOrigin = origin();
        const hasNoCollisionProbe = collision === undefined;
        if (hasNoCollisionProbe) return;
        const cannotProbe = !currentOrigin?.port || attachmentClosed;
        if (cannotProbe) return;
        // By default a bounded request, connect included, so a family whose
        // connect never completes leaves no socket pending past 1 s (#1167).
        const probeHealth = (url: string): Promise<Response> => {
          const injected = collision.fetchImpl;
          if (injected) return injected(url, { signal: AbortSignal.any([collisionAbort.signal, AbortSignal.timeout(1000)]) });
          return boundedFetch(url, { deadlineMs: 1000, signal: collisionAbort.signal });
        };
        for (const probe of [`http://127.0.0.1:${currentOrigin.port}`, `http://[::1]:${currentOrigin.port}`]) {
          try {
            const response = await probeHealth(`${probe}${HEALTH_PATH}`);
            if (attachmentClosed) return;
            const isUnavailable = response.status !== 200;
            if (isUnavailable) continue;
            const body = (await response.json()) as { mode?: string; instanceId?: string };
            if (attachmentClosed) return;
            const isSandbox = body.mode === 'sandbox';
            const isOtherInstance = !!body.instanceId && body.instanceId !== bridge.instanceId;
            const hasCollision = isSandbox && isOtherInstance;
            if (hasCollision) {
              collision.warn(
                `\n⚠  pyric: another sandbox already serves port ${currentOrigin.port} on a different loopback ` +
                  `family (${probe}). Two dev servers are colliding across IPv4/IPv6 — your MCP ` +
                  `agent and browser can land on DIFFERENT sandboxes (writes seem to vanish). ` +
                  `Stop the other server, or give this app a unique \`server.port\` so the two ` +
                  `don't share one (pinning server.host to a family the squatter holds would ` +
                  `just EADDRINUSE).\n`,
                { timestamp: true },
              );
              return;
            }
          } catch {
            if (attachmentClosed) return;
            // The other loopback family is silent.
          }
        }
      };

      const announce = (): void => {
        publish();
        const needsProbe = collisionProbe === null;
        if (needsProbe) {
          const current = probeCollision();
          collisionProbe = current;
          void current.finally(() => {
            const isCurrentProbe = collisionProbe === current;
            if (isCurrentProbe) collisionProbe = null;
          });
        }
      };
      const attachment: BridgeHostAttachment = {
        close(): Promise<void> {
          const closing = attachmentClosePromise;
          const isClosing = closing !== null;
          if (isClosing) return closing;
          attachmentClosePromise = (async () => {
            attachmentClosed = true;
            collisionAbort.abort();
            for (const server of servers) server.removeListener('upgrade', onUpgrade);
            lifecycleServer?.removeListener('listening', announce);
            lifecycleServer?.removeListener('close', onClose);
            await collisionProbe;
            await pointerSettle;
            unregisterPortToken?.();
            removeOwnedPointer(pointer);
            for (const client of wss.clients) client.terminate();
            for (const socket of upgradedSockets) socket.destroy();
            upgradedSockets.clear();
            await new Promise<void>((resolve) => {
              let settled = false;
              const done = (): void => {
                if (settled) return;
                settled = true;
                clearTimeout(fallback);
                resolve();
              };
              // `noServer` owns no listener socket. Once upgrades are detached
              // and clients are terminated, a missing ws `close` callback must
              // not deadlock the host's ordered shutdown.
              const fallback = setTimeout(done, 500);
              fallback.unref();
              try {
                wss.close(done);
              } catch {
                done();
              }
            });
            attachments.delete(attachment);
          })();
          return attachmentClosePromise;
        },
      };
      const onClose = (): void => { void attachment.close(); };

      for (const server of servers) server.on('upgrade', onUpgrade);
      if (closeOnServerClose) lifecycleServer?.once('close', onClose);
      const isListening = Boolean(lifecycleServer?.listening);
      if (isListening) announce();
      else lifecycleServer?.once('listening', announce);
      attachments.add(attachment);
      return attachment;
    },
    sandboxConnected: () => bridge.health().sandboxConnected === true,
    onSandboxPeerConnected: bridge.onSandboxPeerConnected,
    wsUrl: (origin) => `${schemes(origin).ws}://${urlHost(origin.host)}:${origin.port}${WS_PATH}`,
    mcpUrl: (origin) => `${originUrl(origin)}${MCP_PATH}`,
    close(): Promise<void> {
      const closing = closePromise;
      const isClosing = closing !== null;
      if (isClosing) return closing;
      closePromise = (async () => {
        closed = true;
        await Promise.all([...attachments].map((attachment) => attachment.close()));
        // Startup reports its own failure; shutdown still owns any runtime it creates.
        await hostedStartup?.catch(() => {});
        bridge.workerSessions.close();
        disconnectHosted?.();
        await hostedRuntime?.close();
        await Promise.all([...new Set([...sessions.values(), ...pendingSessions])].map(closeSession));
      })();
      return closePromise;
    },
  };
  return mount;
}
