import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'bun:test';
import { createMemoryBackend, initializeSandbox } from 'pyric/sandbox';
import { getAdminFirestore } from 'pyric/sandbox/admin-firestore';
import { getFirestore } from 'pyric/firestore';
import { connectBridge, type ConnectedBridge } from '../../src/bridge/client/bridge.js';
import { encodeBridgeMessage, failBridgeResponse, refuseBridgeRequest } from '../../src/bridge/frame-output.js';
import {
  isBridgeMessage,
  MAX_BRIDGE_FRAME_BYTES,
  NO_SANDBOX_ERROR_MESSAGE,
  WORKER_RELAY_CAPABILITY,
  type BridgeMessage,
  type IdentityInput,
  type MethodCallRequest,
} from '../../src/bridge/protocol.js';
import { createBridge } from '../../src/bridge/server/bridge.js';
import { requestEnvelopeError } from '../../src/bridge/server/request-envelope.js';
import { portWriteOf } from '../../src/serve/hosted/own-writes.js';
import { handleMessage, type HostCtx, type PortLike } from '../../src/serve/worker/host.js';
import { refuseInvalidInboundMessage } from '../../src/serve/worker/inbound-validation.js';
import type { OutboundMessage } from '../../src/serve/worker/protocol.js';

const PERMISSIVE_RULES = `
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} { allow read, write: if true; }
  }
}
`;

const UID_ONLY_RULES = `
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /private/{uid}/{document=**} {
      allow read, write: if request.auth != null && request.auth.uid == uid
        && request.auth.token.firebase.tenant == 't1'
        && request.auth.token.role == 'editor';
    }
  }
}
`;

type WsEvent = { data?: string; code?: number; reason?: string };

class EventDrivenFakeWebSocket {
  static OPEN = 1;
  static instances: EventDrivenFakeWebSocket[] = [];
  readyState = 0;
  sent: BridgeMessage[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: WsEvent) => void) | null = null;
  onclose: ((ev: WsEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  private onSendListeners = new Set<(msg: BridgeMessage) => void>();

  constructor(public url: string) {
    EventDrivenFakeWebSocket.instances.push(this);
  }

  send(raw: string): void {
    const parsed = JSON.parse(raw) as BridgeMessage;
    this.sent.push(parsed);
    for (const listener of this.onSendListeners) listener(parsed);
  }

  onSent(listener: (msg: BridgeMessage) => void): () => void {
    this.onSendListeners.add(listener);
    return () => {
      this.onSendListeners.delete(listener);
    };
  }

  waitForSent(predicate: (msg: BridgeMessage) => boolean): Promise<BridgeMessage> {
    const existing = this.sent.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve) => {
      const off = this.onSent((msg) => {
        if (predicate(msg)) {
          off();
          resolve(msg);
        }
      });
    });
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  emit(msg: BridgeMessage): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  close(code = 1000, reason = 'closed by client'): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

async function makeWorkerCtx(rules = PERMISSIVE_RULES): Promise<HostCtx> {
  const sandbox = initializeSandbox();
  getAdminFirestore(sandbox.withAuth(null)).setRules(rules);
  await sandbox.enablePersistence({
    key: `sw-method-test-${Math.random()}`,
    injectedBackend: createMemoryBackend(),
  });
  return {
    db: getFirestore(sandbox),
    sandbox,
    instanceId: 'sw-method-test',
    subs: new Map(),
    activeRules: { firestore: { source: rules, updatedAt: 1, status: 'active', messages: [] } },
  };
}

function workerPortCallMethod(
  ctx: HostCtx,
  port: PortLike,
  pendingReplies: Map<string, (msg: OutboundMessage) => void>,
  key: string,
  args: Record<string, unknown>,
  allowProduction: boolean,
  identity?: IdentityInput,
  clientSessionId?: string,
) {
  const id = `m-${Math.random().toString(36).slice(2)}`;
  const msg = {
    t: 'method' as const,
    id,
    key,
    args,
    allowProduction,
    ...(identity === undefined ? {} : { identity }),
    ...(clientSessionId === undefined ? {} : { clientSessionId }),
  };
  if (refuseInvalidInboundMessage(port, msg)) {
    return Promise.reject(new Error('Invalid method message'));
  }
  return new Promise<{ ok: boolean; summary: string; data?: unknown }>((resolve, reject) => {
    pendingReplies.set(id, (reply) => {
      if (reply.t === 'res' && reply.ok) {
        resolve(reply.value as { ok: boolean; summary: string; data?: unknown });
      } else if (reply.t === 'res') {
        reject(new Error(reply.error.message));
      }
    });
    handleMessage(ctx, port, msg).catch(reject);
  });
}

let restoreWs: (() => void) | null = null;
let connection: ConnectedBridge | null = null;

afterEach(() => {
  connection?.disconnect();
  connection = null;
  restoreWs?.();
  restoreWs = null;
});

function installFakeWs() {
  const prev = (globalThis as { WebSocket?: unknown }).WebSocket;
  EventDrivenFakeWebSocket.instances = [];
  (globalThis as { WebSocket?: unknown }).WebSocket = EventDrivenFakeWebSocket;
  restoreWs = () => {
    (globalThis as { WebSocket?: unknown }).WebSocket = prev;
  };
}

describe('SharedWorker method wire protocol & validation', () => {
  it('validates method-call, method-result, and { t: "method" } envelopes and error frames', () => {
    expect(requestEnvelopeError({ type: 'method-call', id: 'm1', key: 'firestore.getDoc', args: {}, allowProduction: false })).toBeUndefined();
    expect(requestEnvelopeError({ type: 'method-call', id: 'm1', key: '', args: {}, allowProduction: false })).toBeDefined();
    expect(requestEnvelopeError({ type: 'method-call', id: 'm1', key: 'firestore.getDoc', args: {}, allowProduction: 'yes' } as unknown as BridgeMessage)).toBeDefined();
    expect(requestEnvelopeError({ type: 'method-call', id: 'm1', key: 'firestore.getDoc', args: {}, allowProduction: false, identity: { mode: 'bogus' } } as unknown as BridgeMessage)).toBeDefined();

    expect(isBridgeMessage({ type: 'method-call', id: 'm1', key: 'firestore.getDoc', args: {}, allowProduction: false })).toBe(true);
    expect(isBridgeMessage({ type: 'method-result', id: 'm1', ok: true, result: { ok: true, summary: 'ok' } })).toBe(true);

    const errors: Array<{ error?: { code?: string; message?: string } }> = [];
    const checkPort: PortLike = {
      postMessage(raw) {
        errors.push(raw as { error?: { code?: string; message?: string } });
      },
    };
    expect(refuseInvalidInboundMessage(checkPort, { t: 'method', id: 'w1', key: 'firestore.getDoc', args: {}, allowProduction: false })).toBe(false);
    expect(refuseInvalidInboundMessage(checkPort, { t: 'method', id: 'w1', key: '', args: {}, allowProduction: false })).toBe(true);
    expect(errors[0]?.error?.code).toBe('invalid-argument');
    expect(refuseInvalidInboundMessage(checkPort, { t: 'method', id: 'w2', key: 'firestore.getDoc', args: {}, allowProduction: false, identity: { mode: 'user' } })).toBe(true);
    expect(errors[1]?.error?.code).toBe('invalid-argument');

    expect(
      refuseBridgeRequest(
        { type: 'method-call', id: 'm1', key: 'x', args: {}, allowProduction: false },
        { code: 'resource-exhausted', message: 'busy' },
      )?.type,
    ).toBe('method-result');
    expect(
      failBridgeResponse(
        { type: 'method-result', id: 'm1', ok: true, result: { ok: true, summary: 'ok' } },
        { code: 'bad', message: 'denied' },
      ),
    ).toEqual({
      type: 'method-result',
      id: 'm1',
      ok: false,
      error: { code: 'bad', message: 'denied' },
    });
    const encodedOversized = encodeBridgeMessage({
      type: 'method-result',
      id: 'm1',
      ok: true,
      result: { ok: true, summary: 'big', data: { raw: 'x'.repeat(MAX_BRIDGE_FRAME_BYTES) } },
    });
    expect(encodedOversized).toBeDefined();
    const parsedOversized = JSON.parse(encodedOversized!) as { type: string; ok: boolean; error?: { code: string } };
    expect(parsedOversized.type).toBe('method-result');
    expect(parsedOversized.ok).toBe(false);
    expect(parsedOversized.error?.code).toBe('resource-exhausted');
    expect(portWriteOf({ t: 'method', id: 'w1', key: 'firestore.setDoc', args: {}, allowProduction: false })).toBe('firestore.setDoc');
    expect(portWriteOf({ t: 'method', id: 'w2', key: 'firestore.getDoc', args: {}, allowProduction: false })).toBeNull();
    expect(portWriteOf({ t: 'method', id: 'w3', key: 'auth.impersonate', args: { uid: 'u1' }, allowProduction: false })).toBe('auth.impersonate');
  });
});

describe('Bridge -> connectBridge -> SharedWorker { t: "method" } relay', () => {
  it('routes runsIn: sandbox calls through worker host sandbox, forwards identity, and isolates fallback page sandbox', async () => {
    installFakeWs();
    const ctx = await makeWorkerCtx(UID_ONLY_RULES);
    const pendingReplies = new Map<string, (msg: OutboundMessage) => void>();
    const port: PortLike = {
      postMessage(raw) {
        const msg = raw as OutboundMessage;
        if (msg.t !== 'res') return;
        const resolve = pendingReplies.get(msg.id);
        pendingReplies.delete(msg.id);
        resolve?.(msg);
      },
    };
    const bridge = createBridge({ version: '1.0.0-test', callTimeoutMs: 500 });
    const pageFallbackSandbox = initializeSandbox();

    const seenCallerIds: Array<string | undefined> = [];
    connection = connectBridge(pageFallbackSandbox, {
      url: 'ws://localhost:0/__pyric/sandbox',
      noReconnect: true,
      methodDispatcher: (_sb, key, args, allowProduction, identity, callerId) => {
        seenCallerIds.push(callerId);
        return workerPortCallMethod(ctx, port, pendingReplies, key, args, allowProduction, identity, callerId);
      },
      workerRelay: {
        op: async () => null,
        subscribe: () => () => {},
      },
    });

    const ws = EventDrivenFakeWebSocket.instances[0]!;
    const helloP = ws.waitForSent((m) => m.type === 'hello');
    ws.open();
    const hello = await helloP;
    expect(hello.type === 'hello' && hello.capabilities).toEqual([WORKER_RELAY_CAPABILITY]);

    let detachPeer!: () => void;
    ws.onSent((msg) => {
      if (msg.type === 'method-result' || msg.type === 'tool-result' || msg.type === 'worker-res') {
        bridge.handleSandboxMessage(msg);
      }
    });
    detachPeer = bridge.registerSandboxPeer(
      (msg) => ws.emit(msg),
      hello.type === 'hello' ? hello.tools : [],
      'worker-tab',
      hello.type === 'hello' ? hello.capabilities : [],
    );

    // Write under matching user identity + claims + tenant directly into SharedWorker sandbox.
    const write = await bridge.dispatchMethod({
      key: 'firestore.setDoc',
      args: { path: 'private/u1/notes/n1', data: { title: 'worker-only' } },
      allowProduction: false,
      identity: { mode: 'uid', uid: 'u1', tenant: 't1', claims: { role: 'editor' } },
      callerId: 'caller-a',
    });
    expect(write.ok).toBe(true);
    expect(seenCallerIds[0]).toBe('caller-a');

    // Verify page fallback sandbox was untouched, while worker sandbox holds the document.
    const pageDocs = await getAdminFirestore(pageFallbackSandbox.withAuth(null)).collection('private/u1/notes').get();
    expect(pageDocs.size).toBe(0);

    // Wrong identity is denied by SharedWorker rules.
    const denied = await bridge.dispatchMethod({
      key: 'firestore.getDoc',
      args: { path: 'private/u1/notes/n1' },
      allowProduction: false,
      identity: { mode: 'uid', uid: 'u2', tenant: 't1', claims: { role: 'editor' } },
    });
    expect(denied.ok).toBe(false);

    // Admin identity reads the written doc from SharedWorker sandbox.
    const read = await bridge.dispatchMethod({
      key: 'firestore.getDoc',
      args: { path: 'private/u1/notes/n1' },
      allowProduction: false,
      identity: { mode: 'admin' },
    });
    expect(read.ok).toBe(true);
    expect(JSON.stringify(read.data)).toContain('worker-only');

    // Unknown method propagates error cleanly.
    const unknown = await bridge.dispatchMethod({
      key: 'nonexistent.method',
      args: {},
      allowProduction: false,
    });
    expect(unknown.ok).toBe(false);
    expect(unknown.summary).toContain('Unknown sandbox method');

    // Held identity persists across calls when identity is omitted, without colliding with scoped calls.
    const imp = await bridge.dispatchMethod({
      key: 'auth.impersonate',
      args: { uid: 'u1', tenantId: 't1', customClaims: { role: 'editor' } },
      allowProduction: false,
    });
    expect(imp.ok).toBe(true);
    const heldRead = await bridge.dispatchMethod({
      key: 'firestore.getDoc',
      args: { path: 'private/u1/notes/n1' },
      allowProduction: false,
    });
    expect(heldRead.ok).toBe(true);
    expect(JSON.stringify(heldRead.data)).toContain('worker-only');

    // sandbox.seed syncs active rules via applyMethodAfterCall while keeping existing signed-in users.
    const stalePort: PortLike = { postMessage() {} };
    await handleMessage(ctx, stalePort, {
      t: 'op',
      id: 'signin-ghost',
      method: 'auth.createUser',
      email: 'ghost@example.com',
      password: 'pw-ghost-123',
    });
    expect(ctx.portSessions?.get(stalePort)?.user.email).toBe('ghost@example.com');
    const seeded = await bridge.dispatchMethod({
      key: 'sandbox.seed',
      args: {
        firestoreRules: PERMISSIVE_RULES,
        firestore: { 'seeded/s1': { v: 1 } },
      },
      allowProduction: false,
    });
    expect(seeded.ok).toBe(true);
    expect(ctx.activeRules?.firestore?.source).toBe(PERMISSIVE_RULES);

    // sandbox.reset runs runWorkerResetMethod: clears worker sandbox docs, reconciles deleted port sessions, and preserves active rules.
    const reset = await bridge.dispatchMethod({
      key: 'sandbox.reset',
      args: { confirm: true },
      allowProduction: false,
    });
    expect(reset.ok).toBe(true);
    expect(ctx.portSessions?.has(stalePort)).toBe(false);
    expect(ctx.activeRules?.firestore?.source).toBe(PERMISSIVE_RULES);
    const afterReset = await bridge.dispatchMethod({
      key: 'firestore.getDoc',
      args: { path: 'private/u1/notes/n1' },
      allowProduction: false,
      identity: { mode: 'admin' },
    });
    expect(afterReset.ok).toBe(true);
    expect(JSON.stringify(afterReset.data)).not.toContain('worker-only');

    detachPeer();
  });

  it('executes method-call against the local sandbox in in-page fallback mode (no methodDispatcher)', async () => {
    installFakeWs();
    const localSandbox = initializeSandbox();
    getAdminFirestore(localSandbox.withAuth(null)).setRules(PERMISSIVE_RULES);
    const bridge = createBridge({ version: '1.0.0-test', callTimeoutMs: 500 });

    connection = connectBridge(localSandbox, {
      url: 'ws://localhost:0/__pyric/sandbox',
      noReconnect: true,
    });
    const ws = EventDrivenFakeWebSocket.instances[0]!;
    const helloP = ws.waitForSent((m) => m.type === 'hello');
    ws.open();
    const hello = await helloP;
    ws.onSent((msg) => {
      if (msg.type === 'method-result') bridge.handleSandboxMessage(msg);
    });
    const detach = bridge.registerSandboxPeer((msg) => ws.emit(msg), hello.type === 'hello' ? hello.tools : [], 'fallback-tab');

    const res = await bridge.dispatchMethod({
      key: 'firestore.setDoc',
      args: { path: 'items/a', data: { ok: true } },
      allowProduction: false,
    });
    expect(res.ok).toBe(true);
    const read = await getAdminFirestore(localSandbox.withAuth(null)).doc('items/a').get();
    expect(read.exists).toBe(true);
    const imp = await bridge.dispatchMethod({
      key: 'auth.impersonate',
      args: { uid: 'fallback-u1' },
      allowProduction: false,
    });
    expect(imp.ok).toBe(true);
    const who = await bridge.dispatchMethod({
      key: 'auth.whoami',
      args: {},
      allowProduction: false,
    });
    expect(who.ok).toBe(true);
    expect(JSON.stringify(who.data)).toContain('fallback-u1');
    detach();
  });

  it('fails fast when disconnected, rejects in-flight call on peer loss, and times out stalled peers', async () => {
    const bridgeNoPeer = createBridge({ version: '1.0.0-test' });
    const noPeer = await bridgeNoPeer.dispatchMethod({
      key: 'firestore.getDoc',
      args: { path: 'items/a' },
      allowProduction: false,
    });
    expect(noPeer.ok).toBe(false);
    expect(noPeer.summary).toBe(NO_SANDBOX_ERROR_MESSAGE);

    let sentReq: MethodCallRequest | null = null;
    let onDispatched!: () => void;
    const dispatched = new Promise<void>((r) => {
      onDispatched = r;
    });
    const detach = bridgeNoPeer.registerSandboxPeer((msg) => {
      if (msg.type === 'method-call') {
        sentReq = msg;
        onDispatched();
      }
    }, [], 'stall-tab');
    const inFlight = bridgeNoPeer.dispatchMethod({
      key: 'firestore.getDoc',
      args: { path: 'items/a' },
      allowProduction: false,
    });
    await dispatched;
    expect(sentReq?.type).toBe('method-call');
    detach();
    const disconnected = await inFlight;
    expect(disconnected.ok).toBe(false);
    expect(disconnected.summary).toBe(NO_SANDBOX_ERROR_MESSAGE);

    const shortTimeoutBridge = createBridge({ version: '1.0.0-test', callTimeoutMs: 25 });
    const detachTimeout = shortTimeoutBridge.registerSandboxPeer(() => {}, [], 'timeout-tab');
    const timedOut = await shortTimeoutBridge.dispatchMethod({
      key: 'firestore.getDoc',
      args: { path: 'items/a' },
      allowProduction: false,
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.summary).toContain('timed out');
    detachTimeout();
  });
});
