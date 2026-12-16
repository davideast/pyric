import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_BROWSER = join(PKG_ROOT, 'dist', 'browser');

const SPLIT_FILES = [
  'pyric-rules.iife.min.js',
  'pyric-core.iife.min.js',
  'pyric-auth-rtdb.iife.min.js',
] as const;

const SPLIT_DTS_FILES = [
  'pyric-rules-iife.d.ts',
  'pyric-core-iife.d.ts',
  'pyric-auth-rtdb-iife.d.ts',
] as const;

const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = Math.floor(1.2 * 1024 * 1024);

const IMPORT_META_RE = /\bimport\.meta\b/;
const STATIC_NODE_IMPORT_RE = /\b(?:from|import|require)\s*\(?\s*["']node:/;
const CLOSING_SCRIPT_RE = /<\/script/i;
const jsScanner = new Bun.Transpiler({ loader: 'js' });

function makeSecurityError(name: string): DOMException {
  return new DOMException(
    `Failed to read the '${name}' property from 'Window': The operation is insecure.`,
    'SecurityError',
  );
}

function createLockedBrowserContext(): vm.Context {
  const ctx: Record<string, unknown> = {
    origin: 'null',
    location: {
      href: 'about:srcdoc',
      origin: 'null',
      protocol: 'about:',
      host: '',
      hostname: '',
      port: '',
      pathname: 'srcdoc',
      search: '',
      hash: '',
    },
    SharedWorker: undefined,
    fetch: () => Promise.reject(new TypeError('Failed to fetch')),
    console,
    crypto: globalThis.crypto,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    URL: globalThis.URL,
    URLSearchParams: globalThis.URLSearchParams,
    Blob: globalThis.Blob,
    File: globalThis.File,
    Uint8Array: globalThis.Uint8Array,
    ArrayBuffer: globalThis.ArrayBuffer,
    DataView: globalThis.DataView,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    structuredClone: globalThis.structuredClone,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    queueMicrotask: globalThis.queueMicrotask,
    DOMException: globalThis.DOMException,
    EventTarget: globalThis.EventTarget,
    Event: globalThis.Event,
    AbortController: globalThis.AbortController,
    AbortSignal: globalThis.AbortSignal,
    ReadableStream: globalThis.ReadableStream,
    performance: globalThis.performance,
    navigator: { userAgent: 'SplitClassicBundleTest/1.0', onLine: true },
    document: { visibilityState: 'visible' },
  };
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;

  for (const blocked of [
    'indexedDB',
    'localStorage',
    'sessionStorage',
    'caches',
    'Worker',
    'BroadcastChannel',
  ]) {
    Object.defineProperty(ctx, blocked, {
      configurable: true,
      enumerable: true,
      get() {
        throw makeSecurityError(blocked);
      },
    });
  }

  return vm.createContext(ctx);
}

function loadSplitBundles(context: vm.Context, files: readonly string[] = SPLIT_FILES): void {
  for (const file of files) {
    const code = readFileSync(join(DIST_BROWSER, file), 'utf8');
    new vm.Script(code, { filename: file }).runInContext(context);
  }
}

describe('3-file split classic-script browser bundles', () => {
  test('all 3 split IIFE files exist, stay strictly under size ceilings, and satisfy standalone invariants', () => {
    let totalBytes = 0;
    for (const dts of SPLIT_DTS_FILES) {
      expect(existsSync(join(DIST_BROWSER, dts))).toBe(true);
    }
    for (const file of SPLIT_FILES) {
      const fullPath = join(DIST_BROWSER, file);
      expect(existsSync(fullPath)).toBe(true);
      const code = readFileSync(fullPath, 'utf8');
      const bytes = Buffer.byteLength(code, 'utf8');
      totalBytes += bytes;
      expect(bytes).toBeGreaterThan(50_000);
      expect(bytes).toBeLessThanOrEqual(MAX_FILE_BYTES);
      expect(IMPORT_META_RE.test(code)).toBe(false);
      expect(STATIC_NODE_IMPORT_RE.test(code)).toBe(false);
      expect(CLOSING_SCRIPT_RE.test(code)).toBe(false);
      expect(jsScanner.scanImports(code)).toEqual([]);
      expect(() => new vm.Script(code, { filename: file })).not.toThrow();
    }
    expect(totalBytes).toBeLessThanOrEqual(MAX_TOTAL_BYTES);
  });

  test('out-of-order loads throw clear actionable errors', () => {
    expect(() => loadSplitBundles(createLockedBrowserContext(), ['pyric-core.iife.min.js']))
      .toThrow(/pyric-rules\.iife\.min\.js/);
    expect(() => loadSplitBundles(createLockedBrowserContext(), ['pyric-auth-rtdb.iife.min.js']))
      .toThrow(/pyric-core\.iife\.min\.js/);
    expect(() =>
      loadSplitBundles(createLockedBrowserContext(), [
        'pyric-rules.iife.min.js',
        'pyric-auth-rtdb.iife.min.js',
      ]),
    ).toThrow(/pyric-core\.iife\.min\.js/);
  });

  test('sequential load exposes one coherent window.Pyric with Firestore, Auth, RTDB, rules, and enableTabSync', async () => {
    const context = createLockedBrowserContext();
    loadSplitBundles(context);

    const script = new vm.Script(
      `(async () => {
        const P = window.Pyric;
        if (!P || typeof P.initializeSandbox !== 'function') {
          throw new Error('window.Pyric missing');
        }
        const sandbox = P.initializeSandbox();
        const db = P.firestore.getFirestore(sandbox);
        const auth = P.auth.getAuth(sandbox);
        const rtdb = P.database.getDatabase(sandbox);

        // Firestore rules enforce request.auth.uid == owner
        P.firestoreSandbox.setRules(sandbox, [
          "rules_version = '2';",
          'service cloud.firestore {',
          '  match /databases/{database}/documents {',
          '    match /notes/{noteId} {',
          '      allow read: if request.auth != null && resource.data.owner == request.auth.uid;',
          '      allow create: if request.auth != null && request.resource.data.owner == request.auth.uid;',
          '      allow update, delete: if request.auth != null && resource.data.owner == request.auth.uid;',
          '    }',
          '  }',
          '}',
        ].join('\\n'));

        // RTDB rules enforce auth.uid == $uid
        P.databaseSandbox.setRules(sandbox, {
          rules: {
            users: {
              '$uid': {
                '.read': 'auth != null && auth.uid == $uid',
                '.write': 'auth != null && auth.uid == $uid',
              },
            },
          },
        });

        // Unauthenticated writes denied by both engines
        let anonFsCode = null;
        let anonFsHasDenialContext = false;
        try {
          await P.firestore.setDoc(P.firestore.doc(db, 'notes/n1'), { owner: 'nobody', text: 'nope' });
        } catch (err) {
          anonFsCode = err && err.code;
          anonFsHasDenialContext = Boolean(err && err.denialContext && err.denialContext.auth === null);
        }

        let anonRtdbCode = null;
        let anonRtdbIsPlainError = false;
        try {
          await P.database.set(P.database.ref(rtdb, 'users/nobody/status'), 'nope');
        } catch (err) {
          anonRtdbCode = err && err.code;
          anonRtdbIsPlainError = Boolean(err && err.constructor && err.constructor.name === 'Error');
        }

        // Auth sign-up drives live request.auth for both Firestore and RTDB
        const authEvents = [];
        const unsubAuth = P.auth.onAuthStateChanged(auth, (user) => {
          authEvents.push(user ? user.uid : null);
        });
        const created = await P.auth.createUserWithEmailAndPassword(
          auth,
          'alice@example.com',
          'secret-pass-123',
        );
        const aliceUid = created.user.uid;

        // Shared clock moves coherently
        P.getClock(sandbox).set(Date.UTC(2026, 5, 1, 12, 0, 0));

        // Firestore CRUD + onSnapshot allowed for signed-in Alice
        const fsObserved = [];
        const unsubFs = P.firestore.onSnapshot(P.firestore.doc(db, 'notes/n1'), (snap) => {
          fsObserved.push(snap.exists() ? snap.data().text : null);
        });
        await P.firestore.setDoc(P.firestore.doc(db, 'notes/n1'), { owner: aliceUid, text: 'v1' });
        await P.firestore.updateDoc(P.firestore.doc(db, 'notes/n1'), { text: 'v2' });
        const fsRead = (await P.firestore.getDoc(P.firestore.doc(db, 'notes/n1'))).data().text;
        await new Promise((r) => setTimeout(r, 10));
        unsubFs();

        // RTDB ref/set/get/onValue allowed for signed-in Alice
        const rtdbObserved = [];
        const aliceStatusRef = P.database.ref(rtdb, 'users/' + aliceUid + '/status');
        const unsubRtdb = P.database.onValue(aliceStatusRef, (snap) => {
          rtdbObserved.push(snap.val());
        });
        await P.database.set(aliceStatusRef, 'online');
        const rtdbVal = (await P.database.get(aliceStatusRef)).val();
        await new Promise((r) => setTimeout(r, 10));
        unsubRtdb();

        // Cross-bundle SandboxContextImpl works with getDatabase(sandbox.withAuth(...))
        const bobRtdb = P.database.getDatabase(sandbox.withAuth({ uid: 'bob' }));
        let bobDeniedAliceRtdb = false;
        try {
          await P.database.set(P.database.ref(bobRtdb, 'users/' + aliceUid + '/status'), 'hacked');
        } catch (err) {
          bobDeniedAliceRtdb = Boolean(err && err.code === 'PERMISSION_DENIED');
        }

        // Sign-out revokes access; sign-in restores it; Auth errors preserve shared FirebaseError identity
        await P.auth.signOut(auth);
        let signedOutFsDenied = false;
        try {
          await P.firestore.getDoc(P.firestore.doc(db, 'notes/n1'));
        } catch (err) {
          signedOutFsDenied = Boolean(err && err.code === 'permission-denied');
        }
        let wrongPasswordIsFirebaseError = false;
        try {
          await P.auth.signInWithEmailAndPassword(auth, 'alice@example.com', 'wrong-pass');
        } catch (err) {
          wrongPasswordIsFirebaseError = err instanceof P.app.FirebaseError;
        }
        const signedIn = await P.auth.signInWithEmailAndPassword(
          auth,
          'alice@example.com',
          'secret-pass-123',
        );
        unsubAuth();

        // enableTabSync: graceful no-op in opaque realm + live sync over injectable BroadcastChannel
        const opaqueDisable = sandbox.enableTabSync();
        opaqueDisable();

        const peers = [];
        function makePeerChannel() {
          const listeners = new Set();
          const ep = {
            postMessage(data) {
              for (const other of peers) {
                if (other === ep) continue;
                for (const fn of [...other._listeners]) fn({ data: structuredClone(data) });
              }
            },
            addEventListener(_type, fn) { listeners.add(fn); },
            removeEventListener(_type, fn) { listeners.delete(fn); },
            close() { listeners.clear(); },
            _listeners: listeners,
          };
          peers.push(ep);
          return ep;
        }
        const sbA = P.initializeSandbox();
        const sbB = P.initializeSandbox();
        const allowAll = [
          "rules_version = '2';",
          'service cloud.firestore {',
          '  match /databases/{database}/documents { match /{doc=**} { allow read, write: if true; } }',
          '}',
        ].join('\\n');
        P.firestoreSandbox.setRules(sbA, allowAll);
        P.firestoreSandbox.setRules(sbB, allowAll);
        const disableA = sbA.enableTabSync({ channel: makePeerChannel(), originId: 'tab-a' });
        const disableB = sbB.enableTabSync({ channel: makePeerChannel(), originId: 'tab-b' });
        const dbA = P.firestore.getFirestore(sbA);
        const dbB = P.firestore.getFirestore(sbB);
        const tabBSeen = [];
        const unsubTabB = P.firestore.onSnapshot(P.firestore.doc(dbB, 'shared/msg'), (snap) => {
          if (snap.exists()) tabBSeen.push(snap.data().body);
        });
        await P.firestore.setDoc(P.firestore.doc(dbA, 'shared/msg'), { body: 'synced-across-tabs' });
        await new Promise((r) => setTimeout(r, 10));
        unsubTabB();
        disableA();
        disableB();
        sbA.dispose();
        sbB.dispose();
        sandbox.dispose();

        return {
          hasStorage: 'storage' in P,
          hasMessaging: 'messaging' in P,
          hasAi: 'ai' in P,
          anonFsCode,
          anonFsHasDenialContext,
          anonRtdbCode,
          anonRtdbIsPlainError,
          authObservedAlice: authEvents.includes(aliceUid),
          reSignedInSameUid: signedIn.user.uid === aliceUid,
          wrongPasswordIsFirebaseError,
          fsRead,
          fsObservedV1: fsObserved.includes('v1'),
          fsObservedV2: fsObserved.includes('v2'),
          rtdbVal,
          rtdbObservedOnline: rtdbObserved.includes('online'),
          bobDeniedAliceRtdb,
          signedOutFsDenied,
          tabBSeen,
        };
      })()`,
      { filename: 'split-bundles-e2e.js' },
    );

    const result = await (script.runInContext(context) as Promise<Record<string, unknown>>);
    expect(result).toEqual({
      hasStorage: false,
      hasMessaging: false,
      hasAi: false,
      anonFsCode: 'permission-denied',
      anonFsHasDenialContext: true,
      anonRtdbCode: 'PERMISSION_DENIED',
      anonRtdbIsPlainError: true,
      authObservedAlice: true,
      reSignedInSameUid: true,
      wrongPasswordIsFirebaseError: true,
      fsRead: 'v2',
      fsObservedV1: true,
      fsObservedV2: true,
      rtdbVal: 'online',
      rtdbObservedOnline: true,
      bobDeniedAliceRtdb: true,
      signedOutFsDenied: true,
      tabBSeen: ['synced-across-tabs'],
    });
  });

  test('Pyric.app.initializeApp shares one app registry and sandbox across core and auth-rtdb bundles', async () => {
    const context = createLockedBrowserContext();
    loadSplitBundles(context);

    const script = new vm.Script(
      `(async () => {
        const P = window.Pyric;
        const app = P.app.initializeApp({
          projectId: 'demo-split-app',
          apiKey: 'demo-api-key',
          databaseURL: 'https://demo-split-app-default-rtdb.firebaseio.com',
        });
        const db = P.firestore.getFirestore(app);
        const auth = P.auth.getAuth(app);
        const rtdb = P.database.getDatabase(app);
        const sameDefaultAuth = P.auth.getAuth() === auth;
        const sameDefaultDb = P.firestore.getFirestore() === db;
        const sameDefaultRtdb = P.database.getDatabase() === rtdb;

        P.databaseSandbox.setRules(rtdb, {
          rules: {
            hello: {
              '.read': 'auth != null',
              '.write': 'auth != null',
            },
          },
        });
        let anonDenied = false;
        try {
          await P.database.set(P.database.ref(rtdb, 'hello'), 'blocked');
        } catch (err) {
          anonDenied = Boolean(err && err.code === 'PERMISSION_DENIED');
        }

        const cred = await P.auth.createUserWithEmailAndPassword(
          auth,
          'app-user@example.com',
          'app-secret-123',
        );
        await P.database.set(P.database.ref(rtdb, 'hello'), 'from-app');
        const rtdbVal = (await P.database.get(P.database.ref(rtdb, 'hello'))).val();
        await P.app.deleteApp(app);
        return {
          sameDefaultAuth,
          sameDefaultDb,
          sameDefaultRtdb,
          anonDenied,
          uidPresent: typeof cred.user.uid === 'string' && cred.user.uid.length > 0,
          rtdbVal,
        };
      })()`,
      { filename: 'split-bundles-app-registry.js' },
    );

    const result = await (script.runInContext(context) as Promise<Record<string, unknown>>);
    expect(result).toEqual({
      sameDefaultAuth: true,
      sameDefaultDb: true,
      sameDefaultRtdb: true,
      anonDenied: true,
      uidPresent: true,
      rtdbVal: 'from-app',
    });
  });
});
