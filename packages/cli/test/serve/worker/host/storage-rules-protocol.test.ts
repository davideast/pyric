/**
 * Worker protocol `getActiveRules` and `getRulesStatus` for `service: 'storage'`
 * with optional `bucket` across SharedWorker host dispatch and Hosted Node
 * runtime (#1313).
 */
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryBackend, initializeSandbox } from 'pyric/sandbox';
import { getFirestore } from 'pyric/firestore';
import { openStorageBackend } from '../../../../../pyric/src/storage/persistence.js';
import type { BridgeMessage } from '../../../../src/bridge/protocol.js';
import { createHostedRuntime } from '../../../../src/serve/hosted/runtime.js';
import { installServedStorageRules } from '../../../../src/serve/storage-rules-install.js';
import {
  getActiveRules as clientGetActiveRules,
  getRulesStatus as clientGetRulesStatus,
} from '../../../../src/serve/worker/client/rules.js';
import { wirePort } from '../../../../src/serve/worker/client/core.js';
import type { ClientDb, ClientPort } from '../../../../src/serve/worker/client/handles.js';
import { handleMessage, type HostCtx, type PortLike } from '../../../../src/serve/worker/host.js';
import { applyHostStorageRulesUpdate } from '../../../../src/serve/worker/host/storage-rules-status.js';
import type { InboundMessage, OutboundMessage, ResMessage } from '../../../../src/serve/worker/protocol.js';

const DEFAULT_BUCKET = 'demo-app.appspot.com';
const MEDIA_BUCKET = 'media-bucket';

const OPEN_RULES = `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /{path=**} {
      allow read, write: if true;
    }
  }
}`;

const SIGNED_IN_RULES = `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /{path=**} {
      allow read, write: if request.auth != null;
    }
  }
}`;

const INVALID_RULES = 'rules_version = "2"; service firebase.storage { match /b/{bucket}/o {';

function makeHostCtx(): HostCtx {
  const sandbox = initializeSandbox();
  return {
    db: getFirestore(sandbox),
    sandbox,
    instanceId: `storage-rules-proto-${Math.random()}`,
    subs: new Map(),
  };
}

function makePort(): PortLike & { pending: Map<string, (reply: ResMessage) => void> } {
  const pending = new Map<string, (reply: ResMessage) => void>();
  return {
    pending,
    postMessage(reply: OutboundMessage) {
      if (reply.t === 'res') pending.get(reply.id)?.(reply);
    },
  };
}

let seq = 0;
function sendOp(
  ctx: HostCtx,
  message: Record<string, unknown>,
  port = makePort(),
): Promise<ResMessage> {
  return new Promise((resolve) => {
    const id = `sr-${++seq}`;
    port.pending.set(id, resolve);
    void handleMessage(ctx, port, { t: 'op', id, ...message } as InboundMessage);
  });
}

function makeClientPort(ctx: HostCtx): ClientPort {
  const clientPort: ClientPort = {
    onmessage: null,
    postMessage(msg: InboundMessage) {
      const hostPort: PortLike = {
        postMessage(reply: OutboundMessage) {
          queueMicrotask(() => {
            clientPort.onmessage?.({ data: reply } as MessageEvent<OutboundMessage>);
          });
        },
      };
      void handleMessage(ctx, hostPort, msg);
    },
    start() {},
    close() {},
  };
  wirePort(clientPort);
  return clientPort;
}

describe('worker protocol getActiveRules/getRulesStatus for Storage (#1313)', () => {
  it('returns per-bucket and default Storage rules, and null for undeployed buckets', async () => {
    const ctx = makeHostCtx();
    installServedStorageRules(ctx.sandbox, {
      storageRules: null,
      projectKey: `/proto-${Math.random()}`,
      storageBucketRules: {
        [MEDIA_BUCKET]: { rules: OPEN_RULES, rulesHash: 'm' },
        [DEFAULT_BUCKET]: { rules: SIGNED_IN_RULES, rulesHash: 'd' },
      },
    });

    // Before appConfig names the default bucket, omitted bucket returns null.
    expect(await sendOp(ctx, { method: 'getActiveRules', service: 'storage' }))
      .toMatchObject({ ok: true, value: null });

    // Named buckets resolve directly (bare name and gs:// URL).
    expect(await sendOp(ctx, { method: 'getActiveRules', service: 'storage', bucket: MEDIA_BUCKET }))
      .toMatchObject({ ok: true, value: { status: 'active', source: OPEN_RULES } });
    expect(await sendOp(ctx, { method: 'getRulesStatus', service: 'storage', bucket: `gs://${MEDIA_BUCKET}` }))
      .toMatchObject({ ok: true, value: { status: 'active', source: OPEN_RULES } });
    expect(await sendOp(ctx, { method: 'getRulesStatus', service: 'storage', bucket: 'undeployed-bucket' }))
      .toMatchObject({ ok: true, value: null });

    // Once appConfig names storageBucket, omitted bucket and 'default' resolve to the default bucket's rules.
    const port = makePort();
    await handleMessage(ctx, port, {
      t: 'appConfig',
      options: { projectId: 'demo-app', storageBucket: DEFAULT_BUCKET },
    });
    expect(await sendOp(ctx, { method: 'getActiveRules', service: 'storage' }, port))
      .toMatchObject({ ok: true, value: { status: 'active', source: SIGNED_IN_RULES } });
    expect(await sendOp(ctx, { method: 'getRulesStatus', service: 'storage', bucket: 'default' }, port))
      .toMatchObject({ ok: true, value: { status: 'active', source: SIGNED_IN_RULES } });

    // Combined view includes storage when deployed and honors bucket.
    expect(await sendOp(ctx, { method: 'getActiveRules' }, port))
      .toMatchObject({ ok: true, value: { storage: { status: 'active', source: SIGNED_IN_RULES } } });
    expect(await sendOp(ctx, { method: 'getActiveRules', bucket: MEDIA_BUCKET }, port))
      .toMatchObject({ ok: true, value: { storage: { status: 'active', source: OPEN_RULES } } });
  });

  it('tracks hot-reload updates, refused reloads, and removals per bucket', async () => {
    const ctx = makeHostCtx();
    installServedStorageRules(ctx.sandbox, {
      storageRules: SIGNED_IN_RULES,
      projectKey: `/reload-${Math.random()}`,
      storageBucketRules: {
        [MEDIA_BUCKET]: { rules: OPEN_RULES, rulesHash: 'm' },
      },
    });

    await expect(
      applyHostStorageRulesUpdate(ctx, { bucket: MEDIA_BUCKET, rules: INVALID_RULES }),
    ).rejects.toThrow();

    // Failed reload records status: 'error' while keeping active rules in force on that bucket only.
    expect(await sendOp(ctx, { method: 'getRulesStatus', service: 'storage', bucket: MEDIA_BUCKET }))
      .toMatchObject({ ok: true, value: { status: 'error', source: OPEN_RULES } });
    expect(await sendOp(ctx, { method: 'getRulesStatus', service: 'storage' }))
      .toMatchObject({ ok: true, value: { status: 'active', source: SIGNED_IN_RULES } });

    // Successful reload restores active status; removal clears the bucket to null.
    await applyHostStorageRulesUpdate(ctx, { bucket: MEDIA_BUCKET, rules: SIGNED_IN_RULES });
    expect(await sendOp(ctx, { method: 'getRulesStatus', service: 'storage', bucket: MEDIA_BUCKET }))
      .toMatchObject({ ok: true, value: { status: 'active', source: SIGNED_IN_RULES } });

    await applyHostStorageRulesUpdate(ctx, { bucket: MEDIA_BUCKET, rules: null });
    expect(await sendOp(ctx, { method: 'getRulesStatus', service: 'storage', bucket: MEDIA_BUCKET }))
      .toMatchObject({ ok: true, value: null });
    expect(await sendOp(ctx, { method: 'getRulesStatus', service: 'storage' }))
      .toMatchObject({ ok: true, value: { status: 'active', source: SIGNED_IN_RULES } });
  });

  it('worker client helpers pass service storage and optional bucket without attaching Firestore databaseId', async () => {
    const ctx = makeHostCtx();
    installServedStorageRules(ctx.sandbox, {
      storageRules: SIGNED_IN_RULES,
      projectKey: `/client-${Math.random()}`,
      storageBucketRules: {
        [MEDIA_BUCKET]: { rules: OPEN_RULES, rulesHash: 'm' },
      },
    });
    const namedDb: ClientDb = {
      __kind: 'client-db',
      type: 'firestore',
      port: makeClientPort(ctx),
      databaseId: 'analytics',
    };
    expect(await clientGetActiveRules(namedDb, 'storage')).toMatchObject({
      status: 'active',
      source: SIGNED_IN_RULES,
    });
    expect(await clientGetRulesStatus(namedDb, 'storage', { bucket: MEDIA_BUCKET })).toMatchObject({
      status: 'active',
      source: OPEN_RULES,
    });
  });

  it('works identically over the Hosted Node runtime worker-port and deployRules', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pyric-hosted-storage-rules-'));
    const frames: BridgeMessage[] = [];
    const persistence = {
      backend: createMemoryBackend(),
      storage: await openStorageBackend(`mem-hosted-sr-${Math.random()}`),
      checkpoints: {},
      state: { seed: async () => false },
      repairedObjects: [],
      sweep: Promise.resolve({ removed: 0, bytesRemoved: 0 }),
      close() {},
      status: () => ({ state: 'healthy' as const }),
      onFailure: () => () => {},
      markUnhealthy() {},
    };
    const runtime = await createHostedRuntime(
      {
        rules: null,
        rulesHash: null,
        storageRules: null,
        storageRulesHash: null,
        storageBucketRules: {
          [MEDIA_BUCKET]: { rules: OPEN_RULES, rulesHash: 'm' },
          [DEFAULT_BUCKET]: { rules: SIGNED_IN_RULES, rulesHash: 'd' },
        },
        bridgeUrl: null,
        seed: null,
        capture: false,
        hosted: true,
        permissive: false,
        projectKey: `hosted-sr-${Math.random()}`,
        sessionToken: 'tok-hosted-sr',
      },
      'http://127.0.0.1:4411',
      (msg) => frames.push(msg),
      dir,
      { persistence: persistence as never, record: false },
    );

    const request = async (
      clientSessionId: string,
      message: Record<string, unknown>,
    ): Promise<ResMessage> => {
      const id = `h-${++seq}`;
      const startIndex = frames.length;
      runtime.receive({
        type: 'worker-message',
        clientSessionId,
        message: { t: 'op', id, ...message } as InboundMessage,
      });
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        for (let i = startIndex; i < frames.length; i++) {
          const frame = frames[i];
          if (
            frame?.type === 'worker-message-result' &&
            frame.message.t === 'res' &&
            frame.message.id === id
          ) {
            return frame.message;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`Timed out waiting for hosted response ${id}`);
    };

    try {
      runtime.receive({
        type: 'worker-message',
        clientSessionId: 'page-1',
        message: {
          t: 'appConfig',
          options: { projectId: 'demo-app', storageBucket: DEFAULT_BUCKET },
        },
      });
      expect(await request('page-1', { method: 'getActiveRules', service: 'storage' }))
        .toMatchObject({ ok: true, value: { status: 'active', source: SIGNED_IN_RULES } });
      expect(await request('page-1', { method: 'getRulesStatus', service: 'storage', bucket: MEDIA_BUCKET }))
        .toMatchObject({ ok: true, value: { status: 'active', source: OPEN_RULES } });
      expect(await request('page-1', { method: 'getRulesStatus', service: 'storage', bucket: 'other-bucket' }))
        .toMatchObject({ ok: true, value: null });

      await runtime.deployRules('storage', SIGNED_IN_RULES, { bucket: MEDIA_BUCKET });
      expect(await request('page-1', { method: 'getActiveRules', service: 'storage', bucket: MEDIA_BUCKET }))
        .toMatchObject({ ok: true, value: { status: 'active', source: SIGNED_IN_RULES } });

      await expect(
        runtime.deployRules('storage', INVALID_RULES, { bucket: MEDIA_BUCKET }),
      ).rejects.toThrow();
      expect(await request('page-1', { method: 'getRulesStatus', service: 'storage', bucket: MEDIA_BUCKET }))
        .toMatchObject({ ok: true, value: { status: 'error', source: SIGNED_IN_RULES } });
    } finally {
      await runtime.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
