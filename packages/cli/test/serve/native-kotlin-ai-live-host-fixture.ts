import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import { createMemoryBackend } from 'pyric/sandbox';
import {
  WORKER_PORT_CAPABILITY,
  WORKER_RELAY_CAPABILITY,
  type WorkerResFrame,
} from '../../src/bridge/protocol.js';
import { createBridge } from '../../src/bridge/server/bridge.js';
import { attachPeer } from '../../src/bridge/server/peer.js';
import { createHostedRuntime } from '../../src/serve/hosted/runtime.js';
import type { RtdbRulesJson } from '../../src/serve/init-payload.js';
import { buildKotlinAiScript, type RawReqShape } from './native-kotlin-ai-script.js';

export const REPO_ROOT = resolve(import.meta.dir, '../../../..');
export const KT_CLIENT_DIR = resolve(REPO_ROOT, 'packages/kt-client');
export const PROJECT_ID = 'demo-kotlin-ai';
export const STANDARD_APP_ID = '1:424242424242:android:aistandardcheck';
export const LIMITED_APP_ID = '1:424242424242:android:ailimitedcheck';

const LOCKED_FIRESTORE_RULES =
  "rules_version = '2';\nservice cloud.firestore { match /databases/{database}/documents { match /{document=**} { allow read, write: if false; } } }";
const LOCKED_RTDB_RULES: RtdbRulesJson = { rules: { '.read': false, '.write': false } };
const TIMEOUT_HOLD_MARKER = 'SCRIPT_TIMEOUT_HOLD_';
const TIMEOUT_HOLD_DELAY_MS = 1_500;
const RESET_HOLD_STREAM_MARKER = 'SCRIPT_RESET_HOLD_STREAM';
const RESET_HOLD_AWAIT_MARKER = 'SCRIPT_RESET_HOLD_AWAIT';
const RESET_HOLD_DELAY_MS = 10_000;
const SHOULD_NOT_REACH_HOST_MARKER = 'SCRIPT_SHOULD_NOT_REACH_HOST';
const BACKEND_NORM_MARKER = 'SCRIPT_BACKEND_NORM_';
const CHAT_GUARD_HOLD_MARKER = 'SCRIPT_CHAT_GUARD_HOLD_';
const CHAT_GUARD_RELEASE_MARKER = 'SCRIPT_CHAT_GUARD_RELEASE';
const CHAT_GUARD_SAFETY_TIMEOUT_MS = 5_000;

function makeInMemoryHostedPersistence() {
  const storageStub = {
    scoped: () => storageStub,
    reset: async () => {},
    close: async () => {},
    objectFile: async () => undefined,
    uploadProgress: async () => undefined,
    appendUpload: async () => ({ received: 0, size: 0 }),
  };
  return {
    backend: createMemoryBackend(),
    storage: storageStub,
    checkpoints: {},
    state: { seed: async () => false },
    repairedObjects: [],
    sweep: Promise.resolve({ removed: 0, bytesRemoved: 0 }),
    close: () => {},
    status: () => ({ state: 'healthy' as const }),
    onFailure: () => () => {},
    markUnhealthy: () => {},
  };
}

function requestContainsMarker(rawRequest: unknown, marker: string): boolean {
  if (rawRequest === null || typeof rawRequest !== 'object') {
    return false;
  }
  const contents = (rawRequest as RawReqShape).contents;
  if (!Array.isArray(contents)) {
    return false;
  }
  for (const turn of contents) {
    const parts = turn?.parts;
    if (!Array.isArray(parts)) {
      continue;
    }
    for (const part of parts) {
      if (typeof part?.text === 'string' && part.text.includes(marker)) {
        return true;
      }
    }
  }
  return false;
}

function lastTurnContainsMarker(rawRequest: unknown, marker: string): boolean {
  if (rawRequest === null || typeof rawRequest !== 'object') {
    return false;
  }
  const contents = (rawRequest as RawReqShape).contents;
  if (!Array.isArray(contents) || contents.length === 0) {
    return false;
  }
  const lastTurn = contents[contents.length - 1];
  const parts = lastTurn?.parts;
  if (!Array.isArray(parts)) {
    return false;
  }
  for (const part of parts) {
    if (typeof part?.text === 'string' && part.text.includes(marker)) {
      return true;
    }
  }
  return false;
}

function readClaimToken(rawClaim: unknown): string | null | undefined {
  if (rawClaim === undefined || rawClaim === null || typeof rawClaim !== 'object') {
    return undefined;
  }
  const tokenVal = (rawClaim as { token?: unknown }).token;
  if (typeof tokenVal === 'string' || tokenVal === null) {
    return tokenVal;
  }
  return undefined;
}

function isVerifiedRichSchemaRequest(rawRequest: unknown): boolean {
  if (rawRequest === null || typeof rawRequest !== 'object') {
    return false;
  }
  const genCfg = (rawRequest as { generationConfig?: Record<string, unknown> }).generationConfig;
  if (genCfg?.responseMimeType !== 'application/json') {
    return false;
  }
  const schema = genCfg.responseSchema as Record<string, unknown> | undefined;
  if (schema === undefined || schema.type !== 'OBJECT') {
    return false;
  }
  const required = schema.required;
  const ordering = schema.propertyOrdering;
  const props = schema.properties as Record<string, Record<string, unknown>> | undefined;
  if (!Array.isArray(required) || !Array.isArray(ordering) || props === undefined) {
    return false;
  }
  const optionalExcluded = !required.includes('seq') && !required.includes('ratio');
  const requiredPresent = required.includes('label') && required.includes('selector');
  const orderingStartsExpected = ordering[0] === 'state' && ordering[1] === 'selector';
  const selector = props.selector;
  const anyOfValid =
    selector !== undefined &&
    selector.type === undefined &&
    Array.isArray(selector.anyOf) &&
    selector.anyOf.length === 2;
  const formatsValid =
    props.count?.format === 'int32' &&
    props.ratio?.format === 'float' &&
    props.tags?.minItems === 1 &&
    props.tags?.maxItems === 4;
  return optionalExcluded && requiredPresent && orderingStartsExpected && anyOfValid && formatsValid;
}

function isVerifiedForcedSecondToolRequest(rawRequest: unknown): boolean {
  if (rawRequest === null || typeof rawRequest !== 'object') {
    return false;
  }
  const req = rawRequest as {
    tools?: Array<{ functionDeclarations?: Array<{ name?: string; parameters?: Record<string, unknown> }> }>;
    toolConfig?: { functionCallingConfig?: { mode?: string; allowedFunctionNames?: string[] } };
  };
  const fnCfg = req.toolConfig?.functionCallingConfig;
  if (fnCfg?.mode !== 'ANY' || fnCfg.allowedFunctionNames?.[0] !== 'lookupItem') {
    return false;
  }
  const decls = req.tools?.[0]?.functionDeclarations;
  if (!Array.isArray(decls) || decls.length !== 2) {
    return false;
  }
  const secondRequired = decls[1]?.parameters?.required;
  return Array.isArray(secondRequired) && secondRequired.length === 1 && secondRequired[0] === 'itemId';
}

function hasSeveritySafetyMethod(rawRequest: unknown): boolean {
  if (rawRequest === null || typeof rawRequest !== 'object') {
    return false;
  }
  const settings = (rawRequest as { safetySettings?: Array<{ method?: unknown }> }).safetySettings;
  if (!Array.isArray(settings)) {
    return false;
  }
  return settings.some((entry) => entry?.method === 'SEVERITY');
}

export interface ObservedAiBridgeTraffic {
  aiOpModels: string[];
  aiStreamModels: string[];
  aiStreamSubIds: string[];
  aiStreamUnsubIds: string[];
  aiAppCheckClaims: Array<string | null>;
  aiStreamAppCheckClaims: Array<string | null>;
  mintedLimitedUseTokens: string[];
  verifiedInboundSpectrumCount: number;
  verifiedRichSchemaRequestCount: number;
  verifiedToolConfigRequestCount: number;
  delayedTimeoutOpCount: number;
  delayedTimeoutStreamSubIds: string[];
  heldChatGuardOpCount: number;
  backendNormOpModels: string[];
  backendNormStreamModels: string[];
  agentPlatformSeverityCount: number;
  noBleedOpCount: number;
  noBleedWithAttachedTokenCount: number;
  leakedRejectedRequestCount: number;
  resetHeldStreamSubIds: string[];
}

export async function startLiveAiBridgeHost() {
  const bridge = createBridge({ serverLabel: 'kotlin-ai-live-host' });
  const sockets = new Set<Socket>();
  const wss = new WebSocketServer({ noServer: true });
  let baseOrigin = 'http://127.0.0.1:0';
  const traffic: ObservedAiBridgeTraffic = {
    aiOpModels: [],
    aiStreamModels: [],
    aiStreamSubIds: [],
    aiStreamUnsubIds: [],
    aiAppCheckClaims: [],
    aiStreamAppCheckClaims: [],
    mintedLimitedUseTokens: [],
    verifiedInboundSpectrumCount: 0,
    verifiedRichSchemaRequestCount: 0,
    verifiedToolConfigRequestCount: 0,
    delayedTimeoutOpCount: 0,
    delayedTimeoutStreamSubIds: [],
    heldChatGuardOpCount: 0,
    backendNormOpModels: [],
    backendNormStreamModels: [],
    agentPlatformSeverityCount: 0,
    noBleedOpCount: 0,
    noBleedWithAttachedTokenCount: 0,
    leakedRejectedRequestCount: 0,
    resetHeldStreamSubIds: [],
  };
  const pendingLimitedMintIds = new Set<string>();
  const pendingDelayTimers = new Set<ReturnType<typeof setTimeout>>();
  const pendingStreamTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const heldChatOps: Array<{
    inbound: Parameters<typeof hostedRuntime.receive>[0];
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  const heldResetAwaitOps: Array<{
    inbound: Parameters<typeof hostedRuntime.receive>[0];
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  const hostedRuntime = await createHostedRuntime(
    {
      rules: LOCKED_FIRESTORE_RULES,
      rulesHash: null,
      databaseRules: LOCKED_RTDB_RULES,
      databaseRulesHash: null,
      storageRules: null,
      storageRulesHash: null,
      bridgeUrl: null,
      seed: null,
      capture: false,
      hosted: true,
      projectKey: 'kotlin-ai-live-host',
      permissive: false,
      appOptions: { projectId: PROJECT_ID, appId: STANDARD_APP_ID },
      ai: {
        engine: {
          kind: 'scripted',
          script: buildKotlinAiScript(() => {
            traffic.verifiedInboundSpectrumCount += 1;
          }),
        },
      },
    },
    () => baseOrigin,
    (message) => {
      if (message.type === 'worker-res' && message.ok && pendingLimitedMintIds.has(message.id)) {
        pendingLimitedMintIds.delete(message.id);
        const payload = message.value as { token?: unknown } | null;
        if (payload !== null && typeof payload === 'object' && typeof payload.token === 'string') {
          traffic.mintedLimitedUseTokens.push(payload.token);
        }
      }
      bridge.handleSandboxMessage(message);
    },
    REPO_ROOT,
    { persistence: makeInMemoryHostedPersistence(), record: false },
  );

  const releaseHeldChatOps = (): void => {
    const queued = heldChatOps.splice(0, heldChatOps.length);
    for (const entry of queued) {
      clearTimeout(entry.timer);
      pendingDelayTimers.delete(entry.timer);
      hostedRuntime.receive(entry.inbound);
    }
  };

  const releaseHeldResetAwaitOps = (): void => {
    const queued = heldResetAwaitOps.splice(0, heldResetAwaitOps.length);
    for (const entry of queued) {
      clearTimeout(entry.timer);
      pendingDelayTimers.delete(entry.timer);
      hostedRuntime.receive(entry.inbound);
    }
  };

  const unregisterPeer = bridge.registerSandboxPeer(
    (inbound) => {
      if (inbound.type === 'worker-op') {
        const opRecord = inbound.op as Record<string, unknown>;
        const method = opRecord.method;
        if (method === 'appCheck.getLimitedUseToken') {
          pendingLimitedMintIds.add(inbound.id);
        }
        if (method === 'ai.generateContent' || method === 'ai.countTokens') {
          if (typeof opRecord.model === 'string') {
            traffic.aiOpModels.push(opRecord.model);
          }
          const opClaim = readClaimToken(opRecord.appCheck);
          if (opClaim !== undefined) {
            traffic.aiAppCheckClaims.push(opClaim);
          }
          if (
            requestContainsMarker(opRecord.request, 'UNSCRIPTED_RICH_SCHEMA_') &&
            isVerifiedRichSchemaRequest(opRecord.request)
          ) {
            traffic.verifiedRichSchemaRequestCount += 1;
          }
          if (
            requestContainsMarker(opRecord.request, 'UNSCRIPTED_ANY_SECOND') &&
            isVerifiedForcedSecondToolRequest(opRecord.request)
          ) {
            traffic.verifiedToolConfigRequestCount += 1;
          }
          if (requestContainsMarker(opRecord.request, SHOULD_NOT_REACH_HOST_MARKER)) {
            traffic.leakedRejectedRequestCount += 1;
          }
          if (
            typeof opRecord.model === 'string' &&
            requestContainsMarker(opRecord.request, BACKEND_NORM_MARKER)
          ) {
            traffic.backendNormOpModels.push(`${method}:${opRecord.model}`);
          }
          if (
            requestContainsMarker(opRecord.request, 'SCRIPT_AGENT_PLATFORM_PING') &&
            hasSeveritySafetyMethod(opRecord.request)
          ) {
            traffic.agentPlatformSeverityCount += 1;
          }
          if (requestContainsMarker(opRecord.request, 'SCOPE_NO_BLEED')) {
            traffic.noBleedOpCount += 1;
            if (opRecord.appCheck !== undefined || opRecord.appCheckToken !== undefined) {
              traffic.noBleedWithAttachedTokenCount += 1;
            }
          }
          if (
            requestContainsMarker(opRecord.request, RESET_HOLD_AWAIT_MARKER) &&
            traffic.resetHeldStreamSubIds.length === 0
          ) {
            const entry = {
              inbound,
              timer: setTimeout(() => {
                pendingDelayTimers.delete(entry.timer);
                const idx = heldResetAwaitOps.indexOf(entry);
                if (idx !== -1) {
                  heldResetAwaitOps.splice(idx, 1);
                  hostedRuntime.receive(inbound);
                }
              }, CHAT_GUARD_SAFETY_TIMEOUT_MS),
            };
            pendingDelayTimers.add(entry.timer);
            heldResetAwaitOps.push(entry);
            return;
          }
          if (requestContainsMarker(opRecord.request, TIMEOUT_HOLD_MARKER)) {
            traffic.delayedTimeoutOpCount += 1;
            const timer = setTimeout(() => {
              pendingDelayTimers.delete(timer);
              hostedRuntime.receive(inbound);
            }, TIMEOUT_HOLD_DELAY_MS);
            pendingDelayTimers.add(timer);
            return;
          }
          if (lastTurnContainsMarker(opRecord.request, CHAT_GUARD_HOLD_MARKER)) {
            traffic.heldChatGuardOpCount += 1;
            const entry = {
              inbound,
              timer: setTimeout(() => {
                pendingDelayTimers.delete(entry.timer);
                const idx = heldChatOps.indexOf(entry);
                if (idx !== -1) {
                  heldChatOps.splice(idx, 1);
                  hostedRuntime.receive(inbound);
                }
              }, CHAT_GUARD_SAFETY_TIMEOUT_MS),
            };
            pendingDelayTimers.add(entry.timer);
            heldChatOps.push(entry);
            return;
          }
          if (lastTurnContainsMarker(opRecord.request, CHAT_GUARD_RELEASE_MARKER)) {
            hostedRuntime.receive(inbound);
            releaseHeldChatOps();
            return;
          }
        }
      } else if (inbound.type === 'worker-sub') {
        const subRecord = inbound.sub as Record<string, unknown>;
        const target = subRecord.target;
        const isAiSub =
          target !== undefined &&
          target !== null &&
          typeof target === 'object' &&
          (target as { service?: unknown }).service === 'ai';
        if (isAiSub) {
          traffic.aiStreamSubIds.push(inbound.subId);
          if (typeof subRecord.model === 'string') {
            traffic.aiStreamModels.push(subRecord.model);
          }
          const subClaim = readClaimToken(subRecord.appCheck);
          if (subClaim !== undefined) {
            traffic.aiStreamAppCheckClaims.push(subClaim);
          }
          if (
            requestContainsMarker(subRecord.request, 'UNSCRIPTED_RICH_SCHEMA_') &&
            isVerifiedRichSchemaRequest(subRecord.request)
          ) {
            traffic.verifiedRichSchemaRequestCount += 1;
          }
          if (requestContainsMarker(subRecord.request, SHOULD_NOT_REACH_HOST_MARKER)) {
            traffic.leakedRejectedRequestCount += 1;
          }
          if (
            typeof subRecord.model === 'string' &&
            requestContainsMarker(subRecord.request, BACKEND_NORM_MARKER)
          ) {
            traffic.backendNormStreamModels.push(subRecord.model);
          }
          if (requestContainsMarker(subRecord.request, RESET_HOLD_STREAM_MARKER)) {
            traffic.resetHeldStreamSubIds.push(inbound.subId);
            const timer = setTimeout(() => {
              pendingDelayTimers.delete(timer);
              pendingStreamTimers.delete(inbound.subId);
              hostedRuntime.receive(inbound);
            }, RESET_HOLD_DELAY_MS);
            pendingDelayTimers.add(timer);
            pendingStreamTimers.set(inbound.subId, timer);
            releaseHeldResetAwaitOps();
            return;
          }
          if (requestContainsMarker(subRecord.request, TIMEOUT_HOLD_MARKER)) {
            traffic.delayedTimeoutStreamSubIds.push(inbound.subId);
            const timer = setTimeout(() => {
              pendingDelayTimers.delete(timer);
              pendingStreamTimers.delete(inbound.subId);
              hostedRuntime.receive(inbound);
            }, TIMEOUT_HOLD_DELAY_MS);
            pendingDelayTimers.add(timer);
            pendingStreamTimers.set(inbound.subId, timer);
            return;
          }
        }
      } else if (inbound.type === 'worker-unsub' && traffic.aiStreamSubIds.includes(inbound.subId)) {
        traffic.aiStreamUnsubIds.push(inbound.subId);
        const heldTimer = pendingStreamTimers.get(inbound.subId);
        if (heldTimer !== undefined) {
          clearTimeout(heldTimer);
          pendingStreamTimers.delete(inbound.subId);
          pendingDelayTimers.delete(heldTimer);
          return;
        }
      }
      hostedRuntime.receive(inbound);
    },
    [],
    'kotlin-ai-sandbox-peer',
    [WORKER_RELAY_CAPABILITY, WORKER_PORT_CAPABILITY],
    undefined,
    hostedRuntime.instanceId,
  );

  const server = createServer((_req, res) => {
    res.writeHead(404).end();
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (req, socket, head) => {
    if (req.url === '/__pyric/sandbox') {
      wss.handleUpgrade(req, socket, head, (ws) => attachPeer(bridge, ws, false));
      return;
    }
    socket.destroy();
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const port = (server.address() as AddressInfo).port;
  baseOrigin = `http://127.0.0.1:${port}`;
  const bridgeUrl = `ws://127.0.0.1:${port}/__pyric/sandbox`;

  return {
    bridgeUrl,
    traffic,
    async close() {
      for (const timer of pendingDelayTimers) {
        clearTimeout(timer);
      }
      pendingDelayTimers.clear();
      pendingStreamTimers.clear();
      heldChatOps.length = 0;
      heldResetAwaitOps.length = 0;
      for (const client of wss.clients) {
        client.terminate();
      }
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolveWss) => wss.close(() => resolveWss()));
      server.close();
      unregisterPeer();
      await hostedRuntime.close();
    },
  };
}

export function detectCompatibleJavaMajor(): number | null {
  let javaBin = 'java';
  const javaHome = process.env.JAVA_HOME;
  if (typeof javaHome === 'string' && javaHome.length > 0) {
    const candidate = resolve(javaHome, 'bin/java');
    if (existsSync(candidate)) {
      javaBin = candidate;
    }
  }
  const probe = spawnSync(javaBin, ['-version'], { encoding: 'utf8' });
  if (probe.error !== undefined) {
    return null;
  }
  const combined = `${probe.stderr ?? ''}\n${probe.stdout ?? ''}`;
  const match = /version "(\d+)(?:[."]|$)/.exec(combined);
  if (match === null || match[1] === undefined) {
    return null;
  }
  const major = Number.parseInt(match[1], 10);
  if (Number.isNaN(major)) {
    return null;
  }
  return major;
}

export function shouldSkipKotlinLiveGradleRun(
  env: Record<string, string | undefined>,
  javaMajor: number | null,
): boolean {
  if (env.PYRIC_REQUIRE_KOTLIN_LIVE === '1') {
    return false;
  }
  const isGenericCi = env.CI === 'true';
  const compatibleJdk = javaMajor !== null && javaMajor >= 21;
  return isGenericCi || !compatibleJdk;
}

export function readJUnitReportXml(reportFileName: string): string {
  const xmlPath = resolve(KT_CLIENT_DIR, 'build/test-results/test', reportFileName);
  if (!existsSync(xmlPath)) {
    throw new Error(`Missing JUnit XML report: ${xmlPath}`);
  }
  return readFileSync(xmlPath, 'utf8');
}

export function unwrapOkFrame(frame: WorkerResFrame, context: string): unknown {
  if (!frame.ok) {
    throw new Error(`Expected ${context} to succeed`);
  }
  return frame.value;
}
