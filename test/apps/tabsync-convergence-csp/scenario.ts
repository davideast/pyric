// 3-iframe Playwright scenario under `Content-Security-Policy: worker-src 'none'`
// where every iframe seeds the same startup fixture at load, proving:
//   1. A third iframe created after 10 live writes (and running its own startup
//      seed) cleanly replaces its seed with all 10 writes without re-broadcasting.
//   2. Simultaneous writes to one Firestore document and one RTDB path from two
//      iframes leave all three iframes holding the exact same converged value.
//   3. Destroying and recreating an iframe converges cleanly without losing
//      state, duplicating broadcasts, or duplicating listener deliveries.
import assert from 'node:assert/strict';
import type { Frame } from '@playwright/test';
import { scenario } from '../driver.ts';

interface ConvergenceFrameApi {
  frameId: string;
  waitReady(): Promise<boolean>;
  probeWorkerBlocked(): Promise<{ blocked: boolean; directive: string | null }>;
  setFirestoreDoc(path: string, data: Record<string, unknown>): Promise<void>;
  deleteFirestoreDoc(path: string): Promise<void>;
  getFirestoreDoc(path: string): Promise<Record<string, unknown> | null>;
  snapshotFirestore(): Record<string, Record<string, unknown>>;
  setRtdb(path: string, value: unknown): Promise<void>;
  removeRtdb(path: string): Promise<void>;
  getRtdb(path: string): Promise<unknown>;
  updateSeedUserName(displayName: string): void;
  getSeedUserName(): string | null;
  getCompletedRaces(): number;
  getPostedMessages(): Array<{ kind?: string; origin?: string; stamp?: { lamport: number; origin: string } }>;
  getSharedDocSnapshots(): Array<Record<string, unknown> | null>;
  clearSharedDocSnapshots(): void;
  getSharedRtdbSnapshots(): unknown[];
  getLogDocSnapshots(): Array<Record<string, unknown>>;
}

interface ObservedMsg {
  kind?: string;
  origin?: string;
  event?: { path?: string };
  mutation?: { path?: string };
}

declare global {
  interface Window {
    __frameApi?: ConvergenceFrameApi;
    mountFrame?: (id: string) => Promise<string>;
    unmountFrame?: (id: string) => void;
    triggerRace?: (round: number) => void;
    getObservedMessages?: () => ObservedMsg[];
    clearObservedMessages?: () => void;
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

  const page = await app.step('open 2 initial seeded iframes under worker-src none CSP', async () => {
    const opened = await app.page(url);
    const resp = await fetch(`${url}/frame.html?id=probe`);
    assert.equal(resp.headers.get('content-security-policy'), "worker-src 'none'");
    return opened;
  });

  const frame1 = await waitForFrame(page, 'frame-1');
  const frame2 = await waitForFrame(page, 'frame-2');

  await app.step('verify worker-src none blocks Worker construction inside iframes', async () => {
    const probe = await frame1.evaluate(() => window.__frameApi!.probeWorkerBlocked());
    assert.equal(probe.blocked, true, `expected Worker blocked by CSP, got ${JSON.stringify(probe)}`);
  });

  await app.step('perform 10 live writes, then mount seeded iframe 3 and verify it adopts all 10 writes cleanly', async () => {
    // Delete seeded sentinel docs/keys and perform 10 live writes across frames 1 and 2.
    await frame1.evaluate(() => window.__frameApi!.deleteFirestoreDoc('log/seed-only'));
    await frame1.evaluate(() => window.__frameApi!.removeRtdb('log/seedOnly'));
    await frame1.evaluate(() => window.__frameApi!.updateSeedUserName('LiveSeedUser'));

    for (let i = 1; i <= 10; i += 1) {
      const writer = i % 2 === 1 ? frame1 : frame2;
      const by = i % 2 === 1 ? 'frame-1' : 'frame-2';
      await writer.evaluate(
        ({ step, actor }) => window.__frameApi!.setFirestoreDoc(`log/w${step}`, { step, by: actor }),
        { step: i, actor: by },
      );
      await writer.evaluate(
        ({ step, actor }) => window.__frameApi!.setRtdb(`log/w${step}`, { step, by: actor }),
        { step: i, actor: by },
      );
    }

    // Wait for both existing iframes to observe all 10 writes before mounting frame-3.
    for (const f of [frame1, frame2]) {
      await f.waitForFunction(
        async () => {
          const fsDocs = window.__frameApi!.snapshotFirestore();
          const rtdbLog = (await window.__frameApi!.getRtdb('log')) as Record<string, unknown> | null;
          return (
            Object.keys(fsDocs).filter((k) => k.startsWith('log/w')).length === 10 &&
            fsDocs['log/seed-only'] === undefined &&
            rtdbLog !== null &&
            Object.keys(rtdbLog).filter((k) => k.startsWith('w')).length === 10 &&
            rtdbLog.seedOnly === undefined
          );
        },
        undefined,
        { timeout: 10_000 },
      );
    }

    // Mount late-joining iframe 3, which runs the same startup seed before enableTabSync().
    await page.evaluate(() => window.mountFrame!('frame-3'));
    const frame3 = await waitForFrame(page, 'frame-3');
    const adopted = await frame3.evaluate(() => window.__frameApi!.waitReady());
    assert.equal(adopted, true, 'expected late-joining seeded frame-3 to adopt peer live state');

    await frame3.waitForFunction(
      async () => {
        const fsDocs = window.__frameApi!.snapshotFirestore();
        const rtdbLog = (await window.__frameApi!.getRtdb('log')) as Record<string, unknown> | null;
        return (
          Object.keys(fsDocs).filter((k) => k.startsWith('log/w')).length === 10 &&
          fsDocs['log/seed-only'] === undefined &&
          rtdbLog !== null &&
          Object.keys(rtdbLog).filter((k) => k.startsWith('w')).length === 10 &&
          rtdbLog.seedOnly === undefined
        );
      },
      undefined,
      { timeout: 10_000 },
    );

    // Assert every single one of the 10 writes + Auth update landed on frame-3 and seed sentinel was removed.
    const fs3 = await frame3.evaluate(() => window.__frameApi!.snapshotFirestore());
    const rtdb3 = (await frame3.evaluate(() => window.__frameApi!.getRtdb('log'))) as Record<string, unknown>;
    assert.equal(fs3['log/seed-only'], undefined);
    assert.equal(rtdb3.seedOnly, undefined);
    for (let i = 1; i <= 10; i += 1) {
      const by = i % 2 === 1 ? 'frame-1' : 'frame-2';
      assert.deepEqual(fs3[`log/w${i}`], { step: i, by });
      assert.deepEqual(rtdb3[`w${i}`], { step: i, by });
    }
    assert.equal(await frame3.evaluate(() => window.__frameApi!.getSeedUserName()), 'LiveSeedUser');

    // Frame-3 posted ONLY its initial `hello` (never re-broadcast its startup seed or adopted state).
    const posted3 = await frame3.evaluate(() => window.__frameApi!.getPostedMessages());
    assert.deepEqual(
      posted3.map((m) => m.kind),
      ['hello'],
      `expected frame-3 to post only hello on late join, got ${JSON.stringify(posted3)}`,
    );
  });

  const frame3 = await waitForFrame(page, 'frame-3');

  await app.step('simultaneous conflicting writes from frame-1 and frame-2 converge identically across all 3 iframes', async () => {
    for (let round = 1; round <= 4; round += 1) {
      await page.evaluate((r) => window.triggerRace!(r), round);

      // Wait until both competing writers finish posting their writes for this round.
      for (const writer of [frame1, frame2]) {
        await writer.waitForFunction(
          (expected) => window.__frameApi!.getCompletedRaces() >= expected,
          round,
          { timeout: 10_000 },
        );
      }

      // Wait for all 3 iframes to observe this round's converged Firestore doc & RTDB value.
      for (const f of [frame1, frame2, frame3]) {
        await f.waitForFunction(
          async (expectedRound) => {
            const d = await window.__frameApi!.getFirestoreDoc('shared/doc');
            const r = (await window.__frameApi!.getRtdb('shared/state')) as { round?: number } | null;
            return d?.round === expectedRound && r?.round === expectedRound;
          },
          round,
          { timeout: 10_000 },
        );
      }
      // Allow any in-flight peer message from the losing writer to settle.
      await new Promise((r) => setTimeout(r, 120));

      const [d1, d2, d3] = await Promise.all([
        frame1.evaluate(() => window.__frameApi!.getFirestoreDoc('shared/doc')),
        frame2.evaluate(() => window.__frameApi!.getFirestoreDoc('shared/doc')),
        frame3.evaluate(() => window.__frameApi!.getFirestoreDoc('shared/doc')),
      ]);
      const [r1, r2, r3] = await Promise.all([
        frame1.evaluate(() => window.__frameApi!.getRtdb('shared/state')),
        frame2.evaluate(() => window.__frameApi!.getRtdb('shared/state')),
        frame3.evaluate(() => window.__frameApi!.getRtdb('shared/state')),
      ]);

      assert.deepEqual(d2, d1, `round ${round}: frame-2 Firestore diverged from frame-1`);
      assert.deepEqual(d3, d1, `round ${round}: frame-3 Firestore diverged from frame-1`);
      assert.deepEqual(r2, r1, `round ${round}: frame-2 RTDB diverged from frame-1`);
      assert.deepEqual(r3, r1, `round ${round}: frame-3 RTDB diverged from frame-1`);
    }

    // Verify re-stamp on receipt: frame-1 (lexicographically smaller originId) writes next and wins everywhere.
    await frame1.evaluate(() =>
      window.__frameApi!.setFirestoreDoc('shared/doc', { value: 'after-race-f1', writer: 'frame-1', round: 99 }),
    );
    await frame1.evaluate(() =>
      window.__frameApi!.setRtdb('shared/state', { value: 'after-race-f1', writer: 'frame-1', round: 99 }),
    );
    for (const f of [frame2, frame3]) {
      await f.waitForFunction(
        async () => {
          const d = await window.__frameApi!.getFirestoreDoc('shared/doc');
          const r = (await window.__frameApi!.getRtdb('shared/state')) as { round?: number } | null;
          return d?.round === 99 && r?.round === 99;
        },
        undefined,
        { timeout: 10_000 },
      );
    }
  });

  await app.step('destroying and recreating frame-2 converges cleanly without losing state or duplicating broadcasts', async () => {
    // Unmount frame-2 (triggers pagehide auto-detach + channel.close()).
    await page.evaluate(() => window.unmountFrame!('frame-2'));
    await new Promise((r) => setTimeout(r, 100));

    // Write w11 while frame-2 is unmounted.
    await frame1.evaluate(() => window.__frameApi!.setFirestoreDoc('log/w11', { step: 11, by: 'frame-1' }));
    await frame1.evaluate(() => window.__frameApi!.setRtdb('log/w11', { step: 11, by: 'frame-1' }));
    await frame3.waitForFunction(
      async () =>
        (await window.__frameApi!.getFirestoreDoc('log/w11')) !== null &&
        (await window.__frameApi!.getRtdb('log/w11')) !== null,
      undefined,
      { timeout: 10_000 },
    );

    // Recreate frame-2 (runs startup seed again before enableTabSync).
    await page.evaluate(() => window.clearObservedMessages!());
    await page.evaluate(() => window.mountFrame!('frame-2'));
    const remounted2 = await waitForFrame(page, 'frame-2');
    assert.equal(await remounted2.evaluate(() => window.__frameApi!.waitReady()), true);

    await remounted2.waitForFunction(
      async () => {
        const w11 = await window.__frameApi!.getFirestoreDoc('log/w11');
        const r11 = await window.__frameApi!.getRtdb('log/w11');
        const shared = await window.__frameApi!.getFirestoreDoc('shared/doc');
        return w11 !== null && r11 !== null && shared?.round === 99;
      },
      undefined,
      { timeout: 10_000 },
    );

    // Verify remounted frame-2 holds all 11 writes, shared doc/RTDB, and updated Auth user, and only posted `hello`.
    const fs2 = await remounted2.evaluate(() => window.__frameApi!.snapshotFirestore());
    assert.equal(Object.keys(fs2).filter((k) => k.startsWith('log/w')).length, 11);
    assert.equal(fs2['log/seed-only'], undefined);
    assert.equal(await remounted2.evaluate(() => window.__frameApi!.getSeedUserName()), 'LiveSeedUser');
    assert.deepEqual(
      (await remounted2.evaluate(() => window.__frameApi!.getPostedMessages())).map((m) => m.kind),
      ['hello'],
    );

    // Clear observer log and perform one write from frame-1 and one write from remounted frame-2.
    await page.evaluate(() => window.clearObservedMessages!());
    await remounted2.evaluate(() => window.__frameApi!.clearSharedDocSnapshots());

    await frame1.evaluate(() =>
      window.__frameApi!.setFirestoreDoc('shared/doc', { value: 'post-remount-f1', writer: 'frame-1', round: 100 }),
    );
    await remounted2.waitForFunction(
      async () => (await window.__frameApi!.getFirestoreDoc('shared/doc'))?.round === 100,
      undefined,
      { timeout: 10_000 },
    );
    await remounted2.evaluate(() =>
      window.__frameApi!.setFirestoreDoc('shared/doc', { value: 'post-remount-f2', writer: 'frame-2', round: 101 }),
    );
    await remounted2.evaluate(() =>
      window.__frameApi!.setRtdb('shared/state', { value: 'post-remount-f2', writer: 'frame-2', round: 101 }),
    );

    for (const f of [frame1, frame3]) {
      await f.waitForFunction(
        async () => {
          const d = await window.__frameApi!.getFirestoreDoc('shared/doc');
          const r = (await window.__frameApi!.getRtdb('shared/state')) as { round?: number } | null;
          return d?.round === 101 && r?.round === 101;
        },
        undefined,
        { timeout: 10_000 },
      );
    }

    // Exactly 2 Firestore `write` frames (100 from frame-1, 101 from remounted frame-2) and 1 RTDB commit — zero duplicates.
    const observed = await page.evaluate(() => window.getObservedMessages!());
    const fsWrites = observed.filter((m) => m.kind === 'write' && m.event?.path === 'shared/doc');
    const rtdbWrites = observed.filter((m) => m.kind === 'rtdb-commit' && m.mutation?.path === '/shared/state');
    assert.equal(fsWrites.length, 2, `expected 2 Firestore write frames, got ${JSON.stringify(fsWrites)}`);
    assert.equal(rtdbWrites.length, 1, `expected 1 RTDB commit frame, got ${JSON.stringify(rtdbWrites)}`);
  });
});
