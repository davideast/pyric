import { describe, expect, it } from 'bun:test';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getDatabaseWithUrl } from 'firebase-admin/database';

describe('firebase-admin RTDB unspecified-index listen warning', () => {
  it('still emits the unspecified-index warning after once("value") resolves when the follow-up listen-ack frame arrives', async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return;
        return new Response('ok');
      },
      websocket: {
        open(ws) {
          ws.send(
            JSON.stringify({
              t: 'c',
              d: { t: 'h', d: { ts: Date.now(), v: '5', h: '127.0.0.1', s: 'sess-index-warn' } },
            }),
          );
        },
        message(ws, message) {
          const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
          const frame = JSON.parse(text) as { t?: string; d?: { r?: number; a?: string; b?: { p?: string } } };
          if (frame.t !== 'd' || !frame.d) return;
          const { r, a, b } = frame.d;
          if (a === 's' || a === 'auth' || a === 'gauth') {
            ws.send(JSON.stringify({ t: 'd', d: { r, b: { s: 'ok', d: {} } } }));
          } else if (a === 'p' || a === 'n') {
            ws.send(JSON.stringify({ t: 'd', d: { r, b: { s: 'ok', d: '' } } }));
          } else if (a === 'q') {
            ws.send(
              JSON.stringify({
                t: 'd',
                d: { a: 'd', b: { p: b?.p ?? '/items', d: { a: { pos: 3 }, b: { pos: 1 }, c: { pos: 2 } } } },
              }),
            );
            ws.send(
              JSON.stringify({
                t: 'd',
                d: { r, b: { s: 'ok', d: { w: ['no_index'] } } },
              }),
            );
          }
        },
      },
    });

    const url = `http://127.0.0.1:${server.port}?ns=test-ns`;
    const app = initializeApp(
      {
        credential: {
          getAccessToken: async () => ({ access_token: 'loopback-token', expires_in: 3600 }),
        },
        databaseURL: url,
      },
      `admin-index-warn-loopback-${Date.now()}`,
    );

    const capturedWarns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      const text = args.map(String).join(' ');
      if (text.includes('@firebase/database')) {
        capturedWarns.push(text);
      } else {
        origWarn(...args);
      }
    };

    try {
      const db = getDatabaseWithUrl(url, app);
      await db.ref('items').set({ a: { pos: 3 }, b: { pos: 1 }, c: { pos: 2 } });
      const snap = await db.ref('items').orderByChild('pos').limitToFirst(2).once('value');
      const keys: Array<string | null> = [];
      snap.forEach((child) => {
        keys.push(child.key);
      });
      expect(keys).toEqual(['b', 'c']);

      // Wait briefly for the follow-up listen-ack frame (`w: ['no_index']`) to be processed.
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(capturedWarns.length).toBe(1);
      expect(capturedWarns[0]).toContain('FIREBASE WARNING: Using an unspecified index.');
      expect(capturedWarns[0]).toContain('".indexOn": "pos" at /items');
    } finally {
      console.warn = origWarn;
      await deleteApp(app);
      server.stop(true);
    }
  });
});
