import { describe, expect, it } from 'bun:test';
import { getFirestore } from 'pyric/firestore';
import { createMemoryBackend, initializeSandbox } from 'pyric/sandbox';
import type { InitPayload } from '../../../src/serve/namespace.js';
import type { HostCtx } from '../../../src/serve/worker/host.js';
import { applyServeInit } from '../../../src/serve/worker/serve-init.js';

const basePayload: InitPayload = {
  activityToken: 'activity-test-token',
  rules: null,
  rulesHash: null,
  storageRules: null,
  storageRulesHash: null,
  bridgeUrl: null,
  seed: null,
  capture: true,
};

const tick = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function makeCtx(): Promise<HostCtx> {
  const sandbox = initializeSandbox();
  await sandbox.enablePersistence({
    key: `capture-backoff-${Math.random()}`,
    injectedBackend: createMemoryBackend(),
  });
  return { db: getFirestore(sandbox), sandbox, subs: new Map(), instanceId: 'capture-backoff-test' };
}

describe('applyServeInit capture backoff under large fixtures', () => {
  it('backs off after a 413 and resumes prompt auto-capture after reset', async () => {
    const ctx = await makeCtx();
    let rejectNext = true;
    const bodies: string[] = [];
    const fetchStub = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ''));
      if (rejectNext) {
        rejectNext = false;
        return new Response('Payload Too Large', { status: 413 });
      }
      return new Response(null, { status: 204 });
    }, { preconnect() {} }) as typeof fetch;

    const result = applyServeInit(ctx, basePayload, { fetch: fetchStub, captureDebounceMs: 5 });
    try {
      ctx.sandbox.admin.setDocument('items/a', { value: 1 });
      await ctx.captureFlush!();
      expect(bodies).toHaveLength(1);

      // Oversized backoff suppresses the fast 5ms auto-flush.
      ctx.sandbox.admin.setDocument('items/b', { value: 2 });
      await tick(60);
      expect(bodies).toHaveLength(1);

      // A session boundary clears backoff and reschedules promptly (well under the 2s max delay).
      ctx.sandbox.reset();
      const deadline = Date.now() + 1_000;
      while (bodies.length < 2 && Date.now() < deadline) {
        await tick(10);
      }
      expect(bodies.length).toBeGreaterThanOrEqual(2);
      const last = JSON.parse(bodies.at(-1)!) as {
        services: { firestore?: { state: { documents: Record<string, unknown> } } };
      };
      expect(last.services.firestore?.state.documents ?? {}).toEqual({});
    } finally {
      result.dispose();
      ctx.sandbox.dispose();
    }
  });

  it('skips POST /__pyric/capture when the fixture exceeds the body limit', async () => {
    const ctx = await makeCtx();
    let calls = 0;
    const fetchStub = Object.assign(async () => {
      calls += 1;
      return new Response(null, { status: 204 });
    }, { preconnect() {} }) as typeof fetch;

    const result = applyServeInit(ctx, basePayload, { fetch: fetchStub, captureDebounceMs: 2_000 });
    try {
      // Each write also records request/write event bodies in unbounded history,
      // so 10 x 900 KiB documents yields a fixture well above the 32 MiB cap.
      const large = 'x'.repeat(900 * 1024);
      for (let i = 0; i < 10; i += 1) {
        ctx.sandbox.admin.setDocument(`items/doc-${i}`, { body: large });
      }
      await ctx.captureFlush!();
      expect(calls).toBe(0);

      ctx.sandbox.reset();
      await ctx.captureFlush!();
      expect(calls).toBe(1);
    } finally {
      result.dispose();
      ctx.sandbox.dispose();
    }
  }, 30_000);
});
