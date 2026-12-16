// Inline classic-<script> 3-file split IIFE browser bundles running under a
// strict CSP (`default-src 'none'; script-src 'unsafe-inline'; worker-src 'none';
// connect-src 'none'`) from the packed `pyric` tarball. Verifies unified
// `window.Pyric` across Firestore + rules, Auth driving live `request.auth` /
// RTDB `auth`, Realtime Database + rules, and real cross-tab `enableTabSync()`
// over `BroadcastChannel` with zero CSP or console errors.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { scenario } from '../driver.ts';

const SPLIT_FILES = [
  'pyric-rules.iife.min.js',
  'pyric-core.iife.min.js',
  'pyric-auth-rtdb.iife.min.js',
] as const;

const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = Math.floor(1.2 * 1024 * 1024);
const STRICT_CSP = "default-src 'none'; script-src 'unsafe-inline'; worker-src 'none'; connect-src 'none'";

function startCspPageServer(html: string): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': STRICT_CSP,
    });
    res.end(html);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ url: `http://127.0.0.1:${port}/`, server });
    });
  });
}

function buildInlineHtml(scripts: readonly string[]): string {
  const tags = scripts.map((code) => `<script>${code}</script>`).join('\n');
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><title>Pyric Split Classic IIFE CSP</title></head>',
    '<body>',
    '<script>',
    'window.__cspViolations = [];',
    'document.addEventListener("securitypolicyviolation", function(ev) {',
    '  window.__cspViolations.push({ directive: ev.effectiveDirective, blockedURI: ev.blockedURI });',
    '});',
    '</script>',
    tags,
    '<script>',
    'window.__pyricBooted = Boolean(window.Pyric && typeof window.Pyric.initializeSandbox === "function");',
    '</script>',
    '</body>',
    '</html>',
  ].join('\n');
}

export default scenario(async (app) => {
  const scripts = await app.step('read the 3 packed split IIFE bundles and check size ceilings', () => {
    const distBrowser = join(app.dir, 'node_modules', 'pyric', 'dist', 'browser');
    let totalBytes = 0;
    const loaded: string[] = [];
    for (const file of SPLIT_FILES) {
      const code = readFileSync(join(distBrowser, file), 'utf8');
      const bytes = Buffer.byteLength(code, 'utf8');
      assert.ok(bytes <= MAX_FILE_BYTES, `${file} is ${bytes} bytes (> ${MAX_FILE_BYTES})`);
      totalBytes += bytes;
      loaded.push(code);
    }
    assert.ok(totalBytes <= MAX_TOTAL_BYTES, `combined split bundles are ${totalBytes} bytes (> ${MAX_TOTAL_BYTES})`);
    return loaded;
  });

  const { url, server } = await startCspPageServer(buildInlineHtml(scripts));
  try {
    const tabA = await app.step('open Tab A under strict CSP with inline classic scripts', async () => {
      const page = await app.page(url);
      await page.waitForFunction(() => (window as { __pyricBooted?: boolean }).__pyricBooted === true, undefined, {
        timeout: 15_000,
      });
      return page;
    });

    const tabB = await app.step('open Tab B in the same browser context for BroadcastChannel tab sync', async () => {
      const page = await app.page(url);
      await page.waitForFunction(() => (window as { __pyricBooted?: boolean }).__pyricBooted === true, undefined, {
        timeout: 15_000,
      });
      return page;
    });

    await app.step('Tab B attaches enableTabSync and subscribes to a shared Firestore document', async () => {
      await tabB.evaluate(() => {
        const P = (window as unknown as { Pyric: Record<string, any> }).Pyric;
        const sandbox = P.initializeSandbox();
        P.firestoreSandbox.setRules(
          sandbox,
          [
            "rules_version = '2';",
            'service cloud.firestore {',
            '  match /databases/{database}/documents {',
            '    match /shared/{docId} { allow read, write: if true; }',
            '  }',
            '}',
          ].join('\n'),
        );
        const db = P.firestore.getFirestore(sandbox);
        const disableSync = sandbox.enableTabSync();
        const received: string[] = [];
        const unsub = P.firestore.onSnapshot(P.firestore.doc(db, 'shared/announcement'), (snap: any) => {
          if (snap.exists()) received.push(snap.data().text);
        });
        Object.assign(window, {
          __tabBReceived: received,
          __tabBCleanup: () => {
            unsub();
            disableSync();
            sandbox.dispose();
          },
        });
      });
    });

    const summary = await app.step(
      'Tab A runs Firestore + rules, Auth, RTDB + rules, and broadcasts a write via enableTabSync',
      async () => tabA.evaluate(async () => {
        const P = (window as unknown as { Pyric: Record<string, any> }).Pyric;
        const sandbox = P.initializeSandbox();
        const db = P.firestore.getFirestore(sandbox);
        const auth = P.auth.getAuth(sandbox);
        const rtdb = P.database.getDatabase(sandbox);
        const disableSync = sandbox.enableTabSync();

        P.firestoreSandbox.setRules(
          sandbox,
          [
            "rules_version = '2';",
            'service cloud.firestore {',
            '  match /databases/{database}/documents {',
            '    match /notes/{noteId} {',
            '      allow read: if request.auth != null && resource.data.owner == request.auth.uid;',
            '      allow create: if request.auth != null && request.resource.data.owner == request.auth.uid;',
            '      allow update, delete: if request.auth != null && resource.data.owner == request.auth.uid;',
            '    }',
            '    match /shared/{docId} { allow read, write: if true; }',
            '  }',
            '}',
          ].join('\n'),
        );
        P.databaseSandbox.setRules(sandbox, {
          rules: {
            users: {
              $uid: {
                '.read': 'auth != null && auth.uid == $uid',
                '.write': 'auth != null && auth.uid == $uid',
              },
            },
          },
        });

        let anonFsCode: string | null = null;
        let anonFsHasContext = false;
        try {
          await P.firestore.setDoc(P.firestore.doc(db, 'notes/n1'), { owner: 'none', text: 'blocked' });
        } catch (err: any) {
          anonFsCode = err?.code ?? null;
          anonFsHasContext = Boolean(err?.denialContext && err.denialContext.auth === null);
        }

        let anonRtdbCode: string | null = null;
        let anonRtdbPlain = false;
        try {
          await P.database.set(P.database.ref(rtdb, 'users/none/state'), 'blocked');
        } catch (err: any) {
          anonRtdbCode = err?.code ?? null;
          anonRtdbPlain = err?.constructor?.name === 'Error';
        }

        const authUids: Array<string | null> = [];
        const unsubAuth = P.auth.onAuthStateChanged(auth, (user: any) => {
          authUids.push(user ? user.uid : null);
        });
        const created = await P.auth.createUserWithEmailAndPassword(auth, 'alice@example.com', 'secret-pass-123');
        const uid = created.user.uid;

        const fsSnaps: Array<string | null> = [];
        const fsListenerErrors: string[] = [];
        const unsubFs = P.firestore.onSnapshot(
          P.firestore.doc(db, 'notes/n1'),
          (snap: any) => {
            fsSnaps.push(snap.exists() ? snap.data().text : null);
          },
          (err: any) => {
            fsListenerErrors.push(err?.code ?? 'unknown');
          },
        );
        await P.firestore.setDoc(P.firestore.doc(db, 'notes/n1'), { owner: uid, text: 'hello-csp' });
        const fsText = (await P.firestore.getDoc(P.firestore.doc(db, 'notes/n1'))).data().text;

        const rtdbValues: unknown[] = [];
        const statusRef = P.database.ref(rtdb, `users/${uid}/state`);
        const unsubRtdb = P.database.onValue(
          statusRef,
          (snap: any) => {
            rtdbValues.push(snap.val());
          },
          () => {
            // Expected cancellation once signed out
          },
        );
        await P.database.set(statusRef, 'ready');
        const rtdbState = (await P.database.get(statusRef)).val();

        // Broadcast write over real BroadcastChannel to Tab B
        await P.firestore.setDoc(P.firestore.doc(db, 'shared/announcement'), { text: 'hello-from-tab-a' });

        await P.auth.signOut(auth);
        let signedOutDenied = false;
        try {
          await P.firestore.getDoc(P.firestore.doc(db, 'notes/n1'));
        } catch (err: any) {
          signedOutDenied = err?.code === 'permission-denied';
        }
        const signedIn = await P.auth.signInWithEmailAndPassword(auth, 'alice@example.com', 'secret-pass-123');

        await new Promise((r) => setTimeout(r, 20));
        unsubFs();
        unsubRtdb();
        unsubAuth();
        disableSync();
        sandbox.dispose();

        return {
          anonFsCode,
          anonFsHasContext,
          anonRtdbCode,
          anonRtdbPlain,
          authObservedUid: authUids.includes(uid),
          reSignedInSameUid: signedIn.user.uid === uid,
          fsText,
          fsObserved: fsSnaps.includes('hello-csp'),
          fsListenerRevokedOnSignOut: fsListenerErrors.includes('permission-denied'),
          rtdbState,
          rtdbObserved: rtdbValues.includes('ready'),
          signedOutDenied,
        };
      }),
    );

    assert.deepEqual(summary, {
      anonFsCode: 'permission-denied',
      anonFsHasContext: true,
      anonRtdbCode: 'PERMISSION_DENIED',
      anonRtdbPlain: true,
      authObservedUid: true,
      reSignedInSameUid: true,
      fsText: 'hello-csp',
      fsObserved: true,
      fsListenerRevokedOnSignOut: true,
      rtdbState: 'ready',
      rtdbObserved: true,
      signedOutDenied: true,
    });

    await app.step('Tab B received Tab A’s Firestore write over BroadcastChannel', async () => {
      await tabB.waitForFunction(
        () => Array.isArray((window as { __tabBReceived?: string[] }).__tabBReceived)
          && (window as { __tabBReceived: string[] }).__tabBReceived.includes('hello-from-tab-a'),
        undefined,
        { timeout: 10_000 },
      );
      await tabB.evaluate(() => {
        (window as { __tabBCleanup?: () => void }).__tabBCleanup?.();
      });
    });

    await app.step('zero CSP violations, page errors, or console errors occurred', async () => {
      const violationsA = await tabA.evaluate(() => (window as { __cspViolations?: unknown[] }).__cspViolations ?? []);
      const violationsB = await tabB.evaluate(() => (window as { __cspViolations?: unknown[] }).__cspViolations ?? []);
      assert.deepEqual(violationsA, [], `Tab A CSP violations: ${JSON.stringify(violationsA)}`);
      assert.deepEqual(violationsB, [], `Tab B CSP violations: ${JSON.stringify(violationsB)}`);
      const errors = app.browserLog.filter(
        (line) => /\[page \d+ error\]|\[page \d+ console\.error\]/.test(line),
      );
      assert.deepEqual(errors, [], `Browser errors:\n${errors.join('\n')}`);
    });
  } finally {
    server.close();
  }
});
