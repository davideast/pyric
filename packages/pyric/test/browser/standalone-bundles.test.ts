import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { callerFrameFromStack as callerFrameFromSource } from '../../src/sandbox/attribution/listener-owners.js';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_BROWSER = join(PKG_ROOT, 'dist', 'browser');
const DIST_LISTENER_OWNERS = join(PKG_ROOT, 'dist', 'sandbox', 'attribution', 'listener-owners.js');

const IMPORT_META_RE = /\bimport\.meta\b/;
const STATIC_NODE_IMPORT_RE = /\b(?:from|import|require)\s*\(?\s*["']node:/;
const jsScanner = new Bun.Transpiler({ loader: 'js' });

function makeSecurityError(name: string): DOMException {
  return new DOMException(`Failed to read the '${name}' property from 'Window': The operation is insecure.`, 'SecurityError');
}

function createOpaqueSrcdocContext(): vm.Context {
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
    navigator: { userAgent: 'OpaqueSrcdocTest/1.0', onLine: true },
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

describe('standalone browser bundles', () => {
  test('listener-owners bundles as a browser IIFE without import.meta and parses via vm.Script', async () => {
    const built = await Bun.build({
      entrypoints: [join(PKG_ROOT, 'src', 'sandbox', 'attribution', 'listener-owners.ts')],
      target: 'browser',
      format: 'iife',
      minify: false,
    });
    expect(built.success).toBe(true);
    const code = await built.outputs[0]!.text();
    expect(IMPORT_META_RE.test(code)).toBe(false);
    expect(STATIC_NODE_IMPORT_RE.test(code)).toBe(false);
    expect(() => new vm.Script(code, { filename: 'listener-owners.iife.js' })).not.toThrow();
  });

  test('listener-owners still filters internal pyric frames in ESM source and compiled dist', async () => {
    const srcRoot = join(PKG_ROOT, 'src');
    const distRoot = join(PKG_ROOT, 'dist');
    const sourceStack = [
      'Error',
      `    at capture (${srcRoot}/firestore/reads.ts:12:4)`,
      '    at loadTodos (file:///app/src/todos.ts:44:7)',
    ].join('\n');
    expect(callerFrameFromSource(sourceStack)?.file).toBe('/app/src/todos.ts');

    if (existsSync(DIST_LISTENER_OWNERS)) {
      const distMod = await import(DIST_LISTENER_OWNERS) as {
        callerFrameFromStack: typeof callerFrameFromSource;
      };
      const distStack = [
        'Error',
        `    at capture (${distRoot}/firestore/reads.js:12:4)`,
        '    at loadTodos (file:///app/src/todos.js:44:7)',
      ].join('\n');
      expect(distMod.callerFrameFromStack(distStack)?.file).toBe('/app/src/todos.js');
    }
  });

  test('prebuilt browser artifacts contain zero import.meta, zero static node: imports, and zero external specifiers', async () => {
    const files = [
      'pyric.iife.min.js',
      'pyric.esm.min.js',
      'pyric-rtdb.iife.min.js',
      'pyric-rtdb.esm.min.js',
    ];
    for (const file of files) {
      const fullPath = join(DIST_BROWSER, file);
      expect(existsSync(fullPath)).toBe(true);
      const code = readFileSync(fullPath, 'utf8');
      expect(code.length).toBeGreaterThan(50_000);
      expect(IMPORT_META_RE.test(code)).toBe(false);
      expect(STATIC_NODE_IMPORT_RE.test(code)).toBe(false);
      expect(jsScanner.scanImports(code)).toEqual([]);
      if (file.endsWith('.iife.min.js')) {
        expect(() => new vm.Script(code, { filename: file })).not.toThrow();
      }
    }
    // Verify ESM bundles in isolated child processes so minified Symbol.for
    // registries never bleed into sibling unit test files in this runner.
    const checkEsm = (file: string, expectFirestore: boolean): void => {
      const targetUrl = new URL(`file://${join(DIST_BROWSER, file)}`).href;
      const script = [
        `const mod = await import(${JSON.stringify(targetUrl)});`,
        `if (typeof mod.initializeSandbox !== 'function') process.exit(2);`,
        expectFirestore
          ? `if (typeof mod.firestore?.getFirestore !== 'function') process.exit(3);`
          : `if ('firestore' in mod) process.exit(4);`,
      ].join(' ');
      const proc = Bun.spawnSync([process.execPath, '--eval', script], {
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(proc.exitCode).toBe(0);
    };
    checkEsm('pyric.esm.min.js', true);
    checkEsm('pyric-rtdb.esm.min.js', false);
  });

  test('pyric.iife.min.js runs all six services inside a locked-down opaque-origin about:srcdoc realm', async () => {
    const iifeCode = readFileSync(join(DIST_BROWSER, 'pyric.iife.min.js'), 'utf8');
    const context = createOpaqueSrcdocContext();
    new vm.Script(iifeCode, { filename: 'pyric.iife.min.js' }).runInContext(context);

    const runScenario = new vm.Script(`
      (async () => {
        const P = globalThis.Pyric;
        if (!P || typeof P.initializeSandbox !== 'function') {
          throw new Error('globalThis.Pyric was not attached');
        }
        const sandbox = P.initializeSandbox();

        // 1. Auth
        const auth = P.auth.getAuth(sandbox);
        const created = await P.auth.createUserWithEmailAndPassword(
          auth,
          'alice@example.com',
          'secret-pass-123',
        );
        await P.auth.signOut(auth);
        const signedIn = await P.auth.signInWithEmailAndPassword(
          auth,
          'alice@example.com',
          'secret-pass-123',
        );
        const authUid = signedIn.user.uid;
        if (authUid !== created.user.uid) {
          throw new Error('Auth UID mismatch across sign-out/sign-in');
        }

        // 2. Firestore: rules denial with denialContext + allowed write/read
        P.firestoreSandbox.setRules(sandbox, [
          "rules_version = '2';",
          'service cloud.firestore {',
          '  match /databases/{database}/documents {',
          '    match /notes/{noteId} {',
          '      allow read, write: if request.auth != null && request.auth.uid == "alice";',
          '    }',
          '  }',
          '}',
        ].join('\\n'));
        const fsAlice = P.firestore.getFirestore(sandbox.withAuth({ uid: 'alice' }));
        const fsBob = P.firestore.getFirestore(sandbox.withAuth({ uid: 'bob' }));
        await P.firestore.setDoc(P.firestore.doc(fsAlice, 'notes/n1'), { body: 'hello' });
        const aliceSnap = await P.firestore.getDoc(P.firestore.doc(fsAlice, 'notes/n1'));
        let fsDenialCode = null;
        let hasDenialContext = false;
        try {
          await P.firestore.getDoc(P.firestore.doc(fsBob, 'notes/n1'));
        } catch (err) {
          fsDenialCode = err && err.code;
          hasDenialContext = Boolean(
            err
              && err.denialContext
              && err.denialContext.auth
              && err.denialContext.auth.uid === 'bob'
              && err.denialContext.rule,
          );
        }

        // 3. RTDB: multi-seat withAuth live sync + PERMISSION_DENIED denial
        P.databaseSandbox.setRules(sandbox, {
          rules: {
            chat: {
              '.read': 'auth != null',
              '.write': 'auth != null',
            },
            secret: {
              '.read': false,
              '.write': false,
            },
          },
        });
        const rtdbAlice = P.database.getDatabase(sandbox.withAuth({ uid: 'alice' }));
        const rtdbBob = P.database.getDatabase(sandbox.withAuth({ uid: 'bob' }));
        const seenByBob = [];
        const unsub = P.database.onValue(P.database.ref(rtdbBob, 'chat/msg'), (snap) => {
          seenByBob.push(snap.val());
        });
        await P.database.set(P.database.ref(rtdbAlice, 'chat/msg'), 'hi bob');
        await new Promise((r) => setTimeout(r, 10));
        unsub();
        let rtdbDenied = false;
        try {
          await P.database.set(P.database.ref(rtdbBob, 'secret/flag'), true);
        } catch (err) {
          rtdbDenied = String(err && err.message || err).includes('PERMISSION_DENIED')
            || (err && err.code === 'PERMISSION_DENIED');
        }

        // 4. Storage: in-memory fallback when indexedDB throws SecurityError
        const storage = P.storage.getStorageSandbox(sandbox.withAuth({ uid: 'alice' }), {
          rules: [
            "rules_version = '2';",
            'service firebase.storage {',
            '  match /b/{bucket}/o {',
            '    match /docs/{allPaths=**} {',
            '      allow read, write: if request.auth != null && request.auth.uid == "alice";',
            '    }',
            '  }',
            '}',
          ].join('\\n'),
        });
        const fileRef = P.storage.ref(storage, 'docs/hello.txt');
        await P.storage.uploadString(fileRef, 'srcdoc-storage-ok');
        const downloaded = new TextDecoder().decode(new Uint8Array(await P.storage.getBytes(fileRef)));

        // 5. Messaging: token + foreground delivery
        const messaging = P.messaging.getMessaging(sandbox);
        const token = await P.messaging.getToken(messaging);
        const delivered = [];
        const unsubMsg = P.messaging.onMessage(messaging, (payload) => {
          delivered.push(payload);
        });
        await P.messaging.sandbox.deliver(messaging, {
          visibilityState: 'visible',
          data: { kind: 'ping' },
          notification: { title: 'Hi', body: 'World' },
        });
        unsubMsg();

        // 6. Scripted AI
        const ai = P.ai.getAI(sandbox);
        P.aiScripting.script(ai, [{ respond: { text: 'hello from srcdoc' } }]);
        const model = P.ai.getGenerativeModel(ai, { model: 'gemini-2.5-flash' });
        const aiResult = await model.generateContent('say hello');
        const aiText = aiResult.response.text();

        sandbox.dispose();
        return {
          origin: globalThis.origin,
          authOk: typeof authUid === 'string' && authUid.length > 0,
          fsRead: aliceSnap.data()?.body,
          fsDenialCode,
          hasDenialContext,
          rtdbSynced: seenByBob.includes('hi bob'),
          rtdbDenied,
          storageText: downloaded,
          messagingToken: typeof token === 'string' && token.length > 0,
          messagingDelivered: delivered.length === 1 && delivered[0]?.data?.kind === 'ping',
          aiText,
        };
      })()
    `, { filename: 'opaque-srcdoc-full-check.js' });

    const summary = await (runScenario.runInContext(context) as Promise<Record<string, unknown>>);
    expect(summary).toEqual({
      origin: 'null',
      authOk: true,
      fsRead: 'hello',
      fsDenialCode: 'permission-denied',
      hasDenialContext: true,
      rtdbSynced: true,
      rtdbDenied: true,
      storageText: 'srcdoc-storage-ok',
      messagingToken: true,
      messagingDelivered: true,
      aiText: 'hello from srcdoc',
    });
  });

  test('pyric-rtdb.iife.min.js runs multi-seat sync and PERMISSION_DENIED in opaque-origin realm without Firestore', async () => {
    const iifeCode = readFileSync(join(DIST_BROWSER, 'pyric-rtdb.iife.min.js'), 'utf8');
    const context = createOpaqueSrcdocContext();
    new vm.Script(iifeCode, { filename: 'pyric-rtdb.iife.min.js' }).runInContext(context);

    const runScenario = new vm.Script(`
      (async () => {
        const P = globalThis.PyricRtdb;
        const sandbox = P.initializeSandbox();
        P.databaseSandbox.setRules(sandbox, {
          rules: {
            room: {
              '.read': 'auth != null',
              '.write': 'auth.uid == "alice"',
            },
          },
        });
        const aliceDb = P.database.getDatabase(sandbox.withAuth({ uid: 'alice' }));
        const bobDb = P.database.getDatabase(sandbox.withAuth({ uid: 'bob' }));
        const values = [];
        const off = P.database.onValue(P.database.ref(bobDb, 'room/score'), (snap) => {
          values.push(snap.val());
        });
        await P.database.set(P.database.ref(aliceDb, 'room/score'), 42);
        await new Promise((r) => setTimeout(r, 10));
        off();
        let bobDenied = false;
        try {
          await P.database.set(P.database.ref(bobDb, 'room/score'), 99);
        } catch (err) {
          bobDenied = String(err && err.message || err).includes('PERMISSION_DENIED')
            || (err && err.code === 'PERMISSION_DENIED');
        }
        sandbox.dispose();
        return {
          hasFirestore: 'firestore' in P,
          synced: values.includes(42),
          bobDenied,
        };
      })()
    `, { filename: 'opaque-srcdoc-rtdb-check.js' });

    const summary = await (runScenario.runInContext(context) as Promise<Record<string, unknown>>);
    expect(summary).toEqual({
      hasFirestore: false,
      synced: true,
      bobDenied: true,
    });
  });
});
