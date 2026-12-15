import { describe, expect, it } from 'bun:test';
import { createMemoryBackend, initializeSandbox, type SandboxEvent } from 'pyric/sandbox';
import { getFirestore } from 'pyric/firestore';
import { getAuth } from 'pyric/auth';
import {
  handleMessage,
  type HostCtx,
  type PortLike,
} from '../../../src/serve/worker/host.js';
import { restoreFirestoreSubscriptions } from '../../../src/serve/worker/host/subscriptions.js';
import type { InboundMessage, OutboundMessage } from '../../../src/serve/worker/protocol.js';

const RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{db}/documents {
    match /notes/{id} {
      allow read, write: if request.auth != null;
    }
  }
}`;

function fakePort(): PortLike & { messages: OutboundMessage[] } {
  const messages: OutboundMessage[] = [];
  return {
    messages,
    postMessage(msg: OutboundMessage) {
      messages.push(msg);
    },
  };
}

async function makeCtx(): Promise<{ ctx: HostCtx; events: SandboxEvent[] }> {
  const sandbox = initializeSandbox();
  const { getFirestore: getAdminFirestore } = await import('pyric/sandbox/admin-firestore');
  getAdminFirestore(sandbox.withAuth(null)).setRules(RULES);
  sandbox.admin.setDocument('notes/n1', { text: 'initial' });
  await sandbox.enablePersistence({
    key: `sub-prov-${Math.random()}`,
    injectedBackend: createMemoryBackend(),
  });
  getAuth(sandbox);
  const db = getFirestore(sandbox);
  const events: SandboxEvent[] = [];
  sandbox.onEvent((e) => events.push(e));
  return { ctx: { db, sandbox, subs: new Map(), sessionMode: 'LOCAL' }, events };
}

function tick(ms = 0): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe('worker host: deferred listener re-eval provenance (#84)', () => {
  it('propagates issuer and actAs lens across initial fire, write re-evals, restore, and unsub', async () => {
    const { ctx, events } = await makeCtx();
    const studioPort = fakePort();
    const appPort = fakePort();

    await handleMessage(ctx, studioPort, {
      t: 'sub',
      subId: 'studio-watch',
      target: { __ref: 'collection', path: 'notes' },
      issuer: 'studio',
      actAs: { mode: 'as', uid: 'alice' },
    } as InboundMessage);

    await handleMessage(ctx, appPort, {
      t: 'sub',
      subId: 'app-watch',
      target: { __ref: 'collection', path: 'notes' },
      actAs: { mode: 'as', uid: 'bob' },
    } as InboundMessage);
    await tick();

    // App write wakes both listeners on the microtask drain.
    await handleMessage(ctx, appPort, {
      t: 'op',
      id: 'write-1',
      method: 'setDoc',
      path: 'notes/n2',
      data: { text: 'from-app' },
      actAs: { mode: 'as', uid: 'bob' },
    } as InboundMessage);
    await tick();

    const studioListReevals = events.filter(
      (e) =>
        e.kind === 'request' &&
        e.origin === 'listener' &&
        e.triggeredBy?.path === 'notes/n2' &&
        e.actor?.kind === 'studio',
    );
    const appListReevals = events.filter(
      (e) =>
        e.kind === 'request' &&
        e.origin === 'listener' &&
        e.triggeredBy?.path === 'notes/n2' &&
        e.actor?.kind === 'app',
    );

    expect(studioListReevals).toHaveLength(1);
    expect(studioListReevals[0]!.authLens).toEqual({ mode: 'as', uid: 'alice' });
    expect(studioListReevals[0]!.caller).toEqual({ kind: 'studio' });
    expect(studioListReevals[0]!.returnedCount).toBe(2);

    expect(appListReevals).toHaveLength(1);
    expect(appListReevals[0]!.authLens).toEqual({ mode: 'as', uid: 'bob' });

    // Restore re-registers subscriptions; subsequent write re-evals keep provenance without reauthorize tag.
    events.length = 0;
    restoreFirestoreSubscriptions(ctx);
    await tick();

    await handleMessage(ctx, appPort, {
      t: 'op',
      id: 'write-2',
      method: 'setDoc',
      path: 'notes/n3',
      data: { text: 'after-restore' },
      actAs: { mode: 'as', uid: 'bob' },
    } as InboundMessage);
    await tick();

    const postRestoreStudioReeval = events.find(
      (e) =>
        e.kind === 'request' &&
        e.origin === 'listener' &&
        e.triggeredBy?.path === 'notes/n3' &&
        e.actor?.kind === 'studio',
    );
    expect(postRestoreStudioReeval).toBeDefined();
    expect(postRestoreStudioReeval!.authLens).toEqual({ mode: 'as', uid: 'alice' });
    expect(postRestoreStudioReeval!.activity?.listenerLifecycle).toBeUndefined();

    // Unsub preserves studio attribution on listener_detach.
    events.length = 0;
    await handleMessage(ctx, studioPort, { t: 'unsub', subId: 'studio-watch' });
    const detach = events.find((e) => e.kind === 'listener_detach');
    expect(detach?.actor).toEqual({ kind: 'studio' });
    expect(detach?.authLens).toEqual({ mode: 'as', uid: 'alice' });
  });

  it('preserves admin-bypass lens on Studio admin listener re-evals', async () => {
    const { ctx, events } = await makeCtx();
    const studioPort = fakePort();
    const appPort = fakePort();

    await handleMessage(ctx, studioPort, {
      t: 'sub',
      subId: 'studio-admin-watch',
      target: { __ref: 'doc', path: 'notes/n1' },
      issuer: 'studio',
      actAs: { mode: 'admin' },
    } as InboundMessage);
    await tick();

    events.length = 0;
    await handleMessage(ctx, appPort, {
      t: 'op',
      id: 'write-admin-wake',
      method: 'setDoc',
      path: 'notes/n1',
      data: { text: 'updated' },
      actAs: { mode: 'as', uid: 'bob' },
    } as InboundMessage);
    await tick();

    const adminReeval = events.find(
      (e) => e.kind === 'request' && e.origin === 'listener',
    );
    expect(adminReeval).toBeDefined();
    expect(adminReeval!.actor).toEqual({ kind: 'studio' });
    expect(adminReeval!.authLens).toEqual({ mode: 'admin' });
    expect(adminReeval!.caller).toEqual({ kind: 'studio' });
  });
});
