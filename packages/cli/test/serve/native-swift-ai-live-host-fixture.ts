import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import { createMemoryBackend } from 'pyric/sandbox';
import {
  WORKER_PORT_CAPABILITY,
  WORKER_RELAY_CAPABILITY,
} from '../../src/bridge/protocol.js';
import { createBridge } from '../../src/bridge/server/bridge.js';
import { attachPeer } from '../../src/bridge/server/peer.js';
import { createHostedRuntime } from '../../src/serve/hosted/runtime.js';

export const REPO_ROOT = resolve(import.meta.dir, '../../../..');
export const SWIFT_CLIENT_DIR = resolve(REPO_ROOT, 'packages/swift-client');
export const PROJECT_ID = 'demo-swift-ai';
export const IOS_APP_ID = '1:424242424242:ios:swiftaiclient';
export const FORGED_APP_CHECK_TOKEN = 'forged.invalid.jwt';

const TIMEOUT_HOLD_MARKER = 'LIVE_TIMEOUT_HOLD_';
const TIMEOUT_HOLD_DELAY_MS = 1_500;

interface RawRequestShape {
  contents?: Array<{
    parts?: Array<{
      text?: string;
    }>;
  }>;
}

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
  const contents = (rawRequest as RawRequestShape).contents;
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

function extractClaimToken(record: Record<string, unknown>): string | null | undefined {
  const appCheckObj = record.appCheck;
  if (appCheckObj !== undefined && appCheckObj !== null && typeof appCheckObj === 'object') {
    const token = (appCheckObj as { token?: unknown }).token;
    if (typeof token === 'string' || token === null) {
      return token;
    }
  }
  if (typeof record.appCheckToken === 'string') {
    return record.appCheckToken;
  }
  return undefined;
}

function buildSwiftAiScript(): Array<Record<string, unknown>> {
  return [
    {
      match: 'LIVE_THOUGHT_PROMPT',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
                { text: 'Reasoning on live host', thought: true },
                { text: 'Verified live Swift answer' },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 9,
          candidatesTokenCount: 6,
          totalTokenCount: 15,
          promptTokensDetails: [{ modality: 'TEXT', tokenCount: 9 }],
        },
      },
    },
    {
      match: 'LIVE_FNCALL_PROMPT',
      respond: {
        functionCall: {
          name: 'getForecast',
          args: { city: 'Kyoto' },
        },
      },
    },
    {
      match: 'LIVE_FNCALL_PROMPT',
      respond: {
        text: 'Kyoto is Sunny 23C today.',
      },
    },
    {
      match: 'LIVE_STREAM_CHUNKS',
      respond: {
        chunks: ['Swift ', 'streaming ', 'works!'],
      },
    },
    {
      match: 'LIVE_SAFETY_BLOCK',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'SAFETY',
            finishMessage: 'Blocked by safety filter',
            content: {
              role: 'model',
              parts: [],
            },
          },
        ],
      },
    },
    {
      match: 'LIVE_LIMITED_TOKEN_PROMPT',
      respond: {
        text: 'Limited-use token accepted',
      },
    },
    {
      match: 'LIVE_PROMPT_BLOCKED_UNARY',
      respond: {
        promptFeedback: {
          blockReason: 'PROHIBITED_CONTENT',
          blockReasonMessage: 'Prompt violates safety policy.',
          safetyRatings: [
            {
              category: 'HARM_CATEGORY_DANGEROUS_CONTENT',
              probability: 'HIGH',
              blocked: true,
            },
          ],
        },
      },
    },
    {
      match: 'LIVE_PROMPT_BLOCKED_STREAM',
      respond: {
        promptFeedback: {
          blockReason: 'SAFETY',
          blockReasonMessage: 'Stream prompt blocked by safety.',
          safetyRatings: [
            {
              category: 'HARM_CATEGORY_HARASSMENT',
              probability: 'HIGH',
              blocked: true,
            },
          ],
        },
      },
    },
    {
      match: 'LIVE_PROMPT_BLOCKED_CHAT',
      respond: {
        promptFeedback: {
          blockReason: 'BLOCKLIST',
          blockReasonMessage: 'Prompt matched blocklist.',
        },
      },
    },
    {
      match: 'LIVE_EMPTY_CANDIDATES_UNARY',
      respond: {
        candidates: [],
      },
    },
    {
      match: 'LIVE_EMPTY_PARTS_UNARY',
      respond: {
        candidates: [
          {
            index: 0,
            content: {
              role: 'model',
              parts: [],
            },
          },
        ],
      },
    },
    {
      match: 'LIVE_EMPTY_CANDIDATES_STREAM',
      respond: {
        promptFeedback: {
          safetyRatings: [],
        },
      },
    },
    {
      match: 'LIVE_CHAT_SEED_OK',
      respond: {
        text: 'Seed reply preserved.',
      },
    },
    {
      match: 'LIVE_EMPTY_STOP_CHAT',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [],
            },
          },
        ],
      },
    },
    {
      match: 'LIVE_STREAM_SAFETY_FILTER',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'SAFETY',
            finishMessage: 'Stream candidate filtered',
            content: {
              role: 'model',
              parts: [],
            },
          },
        ],
      },
    },
    {
      match: 'LIVE_RECITATION_BLOCK_UNARY',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'RECITATION',
            finishMessage: 'Candidate stopped for recitation',
            content: {
              role: 'model',
              parts: [],
            },
          },
        ],
      },
    },
    {
      match: 'LIVE_ERR_QUOTA_UNARY',
      respond: {
        error: {
          code: 429,
          message: 'Resource has been exhausted.',
          status: 'RESOURCE_EXHAUSTED',
        },
      },
    },
    {
      match: 'LIVE_ERR_QUOTA_STREAM',
      respond: {
        error: {
          code: 429,
          message: 'Stream quota exceeded.',
          status: 'RESOURCE_EXHAUSTED',
        },
      },
    },
    {
      match: 'LIVE_ERR_ERROR_INFO_UNARY',
      respond: {
        error: {
          code: 400,
          message: 'API key not valid.',
          status: 'INVALID_ARGUMENT',
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
              reason: 'API_KEY_INVALID',
              domain: 'googleapis.com',
            },
          ],
        },
      },
    },
    {
      match: 'LIVE_ERR_ERROR_INFO_STREAM',
      respond: {
        error: {
          code: 403,
          message: 'Project service disabled.',
          status: 'PERMISSION_DENIED',
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
              reason: 'SERVICE_DISABLED',
              domain: 'googleapis.com',
            },
          ],
        },
      },
    },
    {
      match: 'LIVE_LIMITED_STREAM_1',
      respond: {
        chunks: ['Limited ', 'stream 1!'],
      },
    },
    {
      match: 'LIVE_LIMITED_STREAM_2',
      respond: {
        chunks: ['Limited ', 'stream 2!'],
      },
    },
    {
      match: 'LIVE_TIMEOUT_RECOVERY',
      respond: {
        text: 'Recovered after timeout!',
      },
    },
  ];
}

export interface ObservedSwiftAiTraffic {
  mintedStandardTokens: string[];
  mintedLimitedUseTokens: string[];
  unaryModels: string[];
  streamModels: string[];
  unaryAppCheckClaims: Array<string | null>;
  streamAppCheckClaims: Array<string | null>;
  unsubIds: string[];
  delayedTimeoutOpCount: number;
  delayedTimeoutStreamSubIds: string[];
}

export async function startLiveSwiftAiBridgeHost() {
  const bridge = createBridge({ serverLabel: 'swift-ai-live-host' });
  const sockets = new Set<Socket>();
  const wss = new WebSocketServer({ noServer: true });
  let baseOrigin = 'http://127.0.0.1:0';

  const traffic: ObservedSwiftAiTraffic = {
    mintedStandardTokens: [],
    mintedLimitedUseTokens: [],
    unaryModels: [],
    streamModels: [],
    unaryAppCheckClaims: [],
    streamAppCheckClaims: [],
    unsubIds: [],
    delayedTimeoutOpCount: 0,
    delayedTimeoutStreamSubIds: [],
  };
  const pendingMintKindById = new Map<string, 'standard' | 'limited'>();
  const pendingDelayTimers = new Set<ReturnType<typeof setTimeout>>();
  const pendingStreamTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const hostedRuntime = await createHostedRuntime(
    {
      rules: null,
      rulesHash: null,
      databaseRules: null,
      databaseRulesHash: null,
      storageRules: null,
      storageRulesHash: null,
      bridgeUrl: null,
      seed: null,
      capture: false,
      hosted: true,
      projectKey: 'swift-ai-live-host',
      permissive: true,
      appOptions: {
        projectId: PROJECT_ID,
        appId: IOS_APP_ID,
      },
      ai: {
        engine: {
          kind: 'scripted',
          script: buildSwiftAiScript(),
        },
      },
    },
    () => baseOrigin,
    (message) => {
      if (message.type === 'worker-res' && message.ok) {
        const mintKind = pendingMintKindById.get(message.id);
        if (mintKind !== undefined) {
          pendingMintKindById.delete(message.id);
          const payload = message.value as { token?: unknown } | null;
          if (payload !== null && typeof payload === 'object' && typeof payload.token === 'string') {
            if (mintKind === 'standard') {
              traffic.mintedStandardTokens.push(payload.token);
            } else {
              traffic.mintedLimitedUseTokens.push(payload.token);
            }
          }
        }
      }
      bridge.handleSandboxMessage(message);
    },
    REPO_ROOT,
    {
      persistence: makeInMemoryHostedPersistence(),
      record: false,
    },
  );

  const unregisterPeer = bridge.registerSandboxPeer(
    (inbound) => {
      if (inbound.type === 'worker-op') {
        const opRecord = inbound.op as Record<string, unknown>;
        const method = opRecord.method;
        if (method === 'appCheck.getToken') {
          pendingMintKindById.set(inbound.id, 'standard');
        } else if (method === 'appCheck.getLimitedUseToken') {
          pendingMintKindById.set(inbound.id, 'limited');
        } else if (method === 'ai.generateContent' || method === 'ai.countTokens') {
          if (typeof opRecord.model === 'string') {
            traffic.unaryModels.push(opRecord.model);
          }
          const claim = extractClaimToken(opRecord);
          if (claim !== undefined) {
            traffic.unaryAppCheckClaims.push(claim);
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
        }
      } else if (inbound.type === 'worker-sub') {
        const subRecord = inbound.sub as Record<string, unknown>;
        const target = subRecord.target as { service?: unknown; op?: unknown } | undefined;
        if (target !== undefined && target.service === 'ai') {
          if (typeof subRecord.model === 'string') {
            traffic.streamModels.push(subRecord.model);
          }
          const claim = extractClaimToken(subRecord);
          if (claim !== undefined) {
            traffic.streamAppCheckClaims.push(claim);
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
      } else if (inbound.type === 'worker-unsub') {
        traffic.unsubIds.push(inbound.subId);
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
    'swift-ai-sandbox-peer',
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
      wss.handleUpgrade(req, socket, head, (ws) => {
        attachPeer(bridge, ws, false);
      });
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
