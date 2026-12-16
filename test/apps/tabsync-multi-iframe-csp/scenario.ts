// Multi-iframe browser scenario proving `sandbox.enableTabSync()` replicates
// Realtime Database (default + named instance), atomic Firestore batches, and
// the Auth user pool (with independent per-iframe signed-in sessions) across
// same-origin iframes plus a late-joining third iframe under `worker-src 'none'`
// CSP (zero Web Workers / SharedWorkers).
import assert from 'node:assert/strict';
import type { Frame } from '@playwright/test';
import { scenario } from '../driver.ts';

interface FrameApi {
  probeWorkerBlocked(): Promise<{ blocked: boolean; directive: string | null }>;
  setRtdb(path: string, value: unknown): Promise<void>;
  getRtdb(path: string): Promise<unknown>;
  setAnalyticsRtdb(path: string, value: unknown): Promise<void>;
  getAnalyticsRtdb(path: string): Promise<unknown>;
  commitFirestoreBatch(entries: Array<{ path: string; data: Record<string, unknown> }>): Promise<void>;
  getFirestoreDoc(path: string): Promise<Record<string, unknown> | null>;
  signUpEmail(email: string, password: string): Promise<{ uid: string; email: string | null }>;
  createPoolUser(uid: string, email: string, password: string): { uid: string; email: string | null };
  signInEmail(email: string, password: string): Promise<{ uid: string; email: string | null }>;
  currentUser(): { uid: string; email: string | null } | null;
  listUsers(): Array<{ uid: string; email: string | null }>;
  getRtdbUpdates(): unknown[];
  getAnalyticsUpdates(): unknown[];
  getFirestoreBatchSnapshots(): Array<Record<string, unknown>>;
  clearFirestoreBatchSnapshots(): void;
}

declare global {
  interface Window {
    __frameApi?: FrameApi;
    mountLateFrame?: (id: string) => Promise<string>;
  }
}

async function waitForFrame(page: { frame: (name: string) => Frame | null }, name: string): Promise<Frame> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const frame = page.frame(name);
    if (frame !== null) {
      const ready = await frame.evaluate(() => Boolean(window.__frameApi)).catch(() => false);
      if (ready) return frame;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for iframe '${name}' to initialize`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

export default scenario(async (app) => {
  const port = await app.freePort();
  const url = `http://127.0.0.1:${port}`;

  await app.step('start worker-src none HTTP server serving pyric browser bundle', async () => {
    const server = app.commandProcess('node', ['server.mjs', String(port)]);
    await server.waitForLog(/READY http:\/\/127\.0\.0\.1:/, { timeoutMs: 15_000 });
  });

  const page = await app.step('open multi-iframe page under Content-Security-Policy: worker-src none', async () => {
    const opened = await app.page(url);
    const resp = await fetch(`${url}/frame.html?id=probe`);
    assert.equal(resp.headers.get('content-security-policy'), "worker-src 'none'");
    return opened;
  });

  const frame1 = await waitForFrame(page, 'frame-1');
  const frame2 = await waitForFrame(page, 'frame-2');

  await app.step('verify worker-src none blocks Worker construction inside iframes', async () => {
    const probe = await frame1.evaluate(() => window.__frameApi!.probeWorkerBlocked());
    assert.equal(probe.blocked, true, `expected Worker construction to be blocked by CSP, got ${JSON.stringify(probe)}`);
  });

  await app.step('RTDB set in iframe 1 fires onValue in iframe 2 (default and named instance)', async () => {
    await frame1.evaluate(() => window.__frameApi!.setRtdb('rooms/lobby', { topic: 'tabsync', open: true }));
    await frame1.evaluate(() => window.__frameApi!.setAnalyticsRtdb('stats/views', 7));

    await frame2.waitForFunction(
      () => {
        const updates = window.__frameApi!.getRtdbUpdates();
        const latest = updates[updates.length - 1] as { topic?: string; open?: boolean } | null;
        return latest?.topic === 'tabsync' && latest?.open === true;
      },
      undefined,
      { timeout: 10_000 },
    );
    await frame2.waitForFunction(
      () => {
        const updates = window.__frameApi!.getAnalyticsUpdates();
        return updates[updates.length - 1] === 7;
      },
      undefined,
      { timeout: 10_000 },
    );

    const f2Lobby = await frame2.evaluate(() => window.__frameApi!.getRtdb('rooms/lobby'));
    const f2Views = await frame2.evaluate(() => window.__frameApi!.getAnalyticsRtdb('stats/views'));
    assert.deepEqual(f2Lobby, { topic: 'tabsync', open: true });
    assert.equal(f2Views, 7);
  });

  await app.step('atomic Firestore writeBatch in iframe 1 delivers once in iframe 2 without half-applied state', async () => {
    await frame2.evaluate(() => window.__frameApi!.clearFirestoreBatchSnapshots());
    await frame1.evaluate(() =>
      window.__frameApi!.commitFirestoreBatch([
        { path: 'cards/c1', data: { title: 'One', order: 1 } },
        { path: 'cards/c2', data: { title: 'Two', order: 2 } },
      ]),
    );

    await frame2.waitForFunction(
      () => window.__frameApi!.getFirestoreBatchSnapshots().length >= 1,
      undefined,
      { timeout: 10_000 },
    );
    const deliveries = await frame2.evaluate(() => window.__frameApi!.getFirestoreBatchSnapshots());
    assert.deepEqual(deliveries, [
      {
        c1: { title: 'One', order: 1 },
        c2: { title: 'Two', order: 2 },
      },
    ]);
  });

  await app.step('user created in iframe 1 signs in independently in iframe 2 while iframe 1 keeps its own session', async () => {
    const alice = await frame1.evaluate(() => window.__frameApi!.signUpEmail('alice@example.com', 'alice-secret'));
    const bob = await frame1.evaluate(() => window.__frameApi!.createPoolUser('bob-uid', 'bob@example.com', 'bob-secret'));
    assert.equal(alice.email, 'alice@example.com');
    assert.equal(bob.uid, 'bob-uid');

    // Wait for both users to replicate into iframe 2's Auth user pool.
    await frame2.waitForFunction(
      () => window.__frameApi!.listUsers().some((u) => u.email === 'bob@example.com'),
      undefined,
      { timeout: 10_000 },
    );

    // Iframe 2 is still signed out before signing in independently.
    assert.equal(await frame2.evaluate(() => window.__frameApi!.currentUser()), null);

    // Iframe 2 signs in as Bob while iframe 1 remains signed in as Alice.
    const signedIn2 = await frame2.evaluate(() => window.__frameApi!.signInEmail('bob@example.com', 'bob-secret'));
    assert.equal(signedIn2.uid, 'bob-uid');
    assert.equal(signedIn2.email, 'bob@example.com');

    const user1 = await frame1.evaluate(() => window.__frameApi!.currentUser());
    const user2 = await frame2.evaluate(() => window.__frameApi!.currentUser());
    assert.equal(user1?.email, 'alice@example.com');
    assert.equal(user2?.email, 'bob@example.com');
  });

  await app.step('late-joining iframe 3 hydrates existing RTDB trees, Firestore docs, and Auth pool without inheriting a session', async () => {
    await page.evaluate(() => window.mountLateFrame!('frame-3'));
    const frame3 = await waitForFrame(page, 'frame-3');

    await frame3.waitForFunction(
      async () => {
        const lobby = (await window.__frameApi!.getRtdb('rooms/lobby')) as { topic?: string } | null;
        const c2 = await window.__frameApi!.getFirestoreDoc('cards/c2');
        const users = window.__frameApi!.listUsers();
        return lobby?.topic === 'tabsync' && c2 !== null && users.length >= 2;
      },
      undefined,
      { timeout: 10_000 },
    );

    const lobby3 = await frame3.evaluate(() => window.__frameApi!.getRtdb('rooms/lobby'));
    const views3 = await frame3.evaluate(() => window.__frameApi!.getAnalyticsRtdb('stats/views'));
    const card1 = await frame3.evaluate(() => window.__frameApi!.getFirestoreDoc('cards/c1'));
    const card2 = await frame3.evaluate(() => window.__frameApi!.getFirestoreDoc('cards/c2'));
    const session3 = await frame3.evaluate(() => window.__frameApi!.currentUser());

    assert.deepEqual(lobby3, { topic: 'tabsync', open: true });
    assert.equal(views3, 7);
    assert.deepEqual(card1, { title: 'One', order: 1 });
    assert.deepEqual(card2, { title: 'Two', order: 2 });
    assert.equal(session3, null);

    // Late-joining iframe 3 can also sign in using the replicated Auth user pool independently.
    const signedIn3 = await frame3.evaluate(() => window.__frameApi!.signInEmail('alice@example.com', 'alice-secret'));
    assert.equal(signedIn3.email, 'alice@example.com');
    assert.equal((await frame2.evaluate(() => window.__frameApi!.currentUser()))?.email, 'bob@example.com');
  });
});
