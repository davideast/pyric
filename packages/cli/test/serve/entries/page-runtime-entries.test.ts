/**
 * Served `firebase/firestore`, `firebase/storage`, `firebase/database`, and
 * `firebase/functions` entries must NOT pull `entries/runtime.ts` (top-level
 * await) into their static module graphs, so module Service Workers can
 * evaluate them (#1070). At the same time, in-page apps without SharedWorker
 * must wait for `./in-page-runtime.ts` to deploy project rules and seed state
 * before any Firestore, Storage, or Database operation completes ("first write
 * raced ruleset" invariant).
 */
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';

const ENTRIES = join(import.meta.dir, '../../../src/serve/entries');

async function moduleGraph(entry: string): Promise<string[]> {
  const esbuild = await import('esbuild');
  const result = await esbuild.build({
    entryPoints: [join(ENTRIES, entry)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    external: ['pyric', 'pyric/*'],
    supported: { 'top-level-await': false },
    metafile: true,
  });
  return Object.keys(result.metafile.inputs);
}

describe('served entries exclude top-level await and load non-TLA in-page runtime (#1070)', () => {
  for (const entry of ['firestore.ts', 'storage.ts', 'database.ts', 'functions.ts']) {
    it(`${entry} bundles with top-level-await disabled and excludes runtime.ts`, async () => {
      const graph = await moduleGraph(entry);
      const hasRuntimeTla = graph.some((path) => path.endsWith('entries/runtime.ts') || path.endsWith('entries/runtime.js'));
      const hasInPageRuntime = graph.some((path) => path.endsWith('entries/in-page-runtime.ts'));
      expect(hasRuntimeTla).toBe(false);
      expect(hasInPageRuntime).toBe(true);
    });
  }

  it('evaluates app, firestore, storage, and database cleanly in a Service Worker realm', async () => {
    const { createContext, SourceTextModule } = await import('node:vm');
    const esbuild = await import('esbuild');
    const bundle = await esbuild.build({
      stdin: {
        contents: `
          export * as app from './app.ts';
          export * as firestore from './firestore.ts';
          export * as storage from './storage.ts';
          export * as database from './database.ts';
        `,
        resolveDir: ENTRIES,
      },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      supported: { 'top-level-await': false },
    });

    const context = createContext({
      console,
      TextEncoder,
      TextDecoder,
      URL,
      Response,
      Headers,
      AbortController,
      MessageEvent,
      crypto,
      performance,
      queueMicrotask,
      structuredClone,
      location: new URL('https://app.example/sw.js'),
      ServiceWorkerGlobalScope: class {},
      registration: { scope: '/' },
      clients: {},
      BroadcastChannel: class { postMessage() {} close() {} },
      fetch: () => new Promise(() => {}),
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    });
    const mod = new SourceTextModule(bundle.outputFiles[0]!.text, { context });
    await mod.link(() => { throw new Error('Module linking failed'); });
    await mod.evaluate();

    const sdk = mod.namespace as {
      app: typeof import('../../../src/serve/entries/app.js');
      firestore: typeof import('../../../src/serve/entries/firestore.js');
      storage: typeof import('../../../src/serve/entries/storage.js');
      database: typeof import('../../../src/serve/entries/database.js');
    };
    const instance = sdk.app.initializeApp({ projectId: 'sw-realm-test', storageBucket: 'sw-realm-test.appspot.com' });
    expect(sdk.firestore.getFirestore(instance).app).toBe(instance);
    expect(sdk.storage.getStorage(instance).app).toBe(instance);
    expect(sdk.database.getDatabase(instance).app).toBe(instance);
  });

  it('in-page apps without SharedWorker deploy rules and seed state before the first Firestore, Storage, or Database op settles', async () => {
    const { createContext, runInContext, SourceTextModule } = await import('node:vm');
    const esbuild = await import('esbuild');
    const bundle = await esbuild.build({
      stdin: {
        contents: `
          export * as app from './app.ts';
          export * as firestore from './firestore.ts';
          export * as storage from './storage.ts';
          export * as database from './database.ts';
        `,
        resolveDir: ENTRIES,
      },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      supported: { 'top-level-await': false },
    });

    let resolveInit!: (res: Response) => void;
    const initResponse = new Promise<Response>((resolve) => { resolveInit = resolve; });
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const context = createContext({
      console: { ...console, info: () => {}, warn: () => {} },
      TextEncoder,
      TextDecoder,
      URL,
      Response,
      Headers,
      Blob,
      AbortController,
      atob,
      btoa,
      MessageEvent,
      crypto,
      performance,
      queueMicrotask,
      structuredClone,
      indexedDB: globalThis.indexedDB,
      IDBKeyRange: globalThis.IDBKeyRange,
      location: new URL('https://app.example/'),
      window: { location: new URL('https://app.example/'), addEventListener: () => {} },
      __PYRIC_FORCE_INPAGE__: true,
      fetch: (input: string | URL) => {
        if (String(input).endsWith('/__pyric/init.json')) return initResponse;
        return Promise.resolve(new Response(null, { status: 404 }));
      },
      setTimeout: (cb: () => void, ms: number) => {
        const t = setTimeout(cb, ms);
        timers.add(t);
        return t;
      },
      clearTimeout: (t: ReturnType<typeof setTimeout>) => {
        timers.delete(t);
        clearTimeout(t);
      },
      setInterval,
      clearInterval,
    });

    try {
      const mod = new SourceTextModule(bundle.outputFiles[0]!.text, { context });
      await mod.link(() => { throw new Error('Module linking failed'); });
      await mod.evaluate();

      const sdk = mod.namespace as {
        app: typeof import('../../../src/serve/entries/app.js');
        firestore: typeof import('../../../src/serve/entries/firestore.js');
        storage: typeof import('../../../src/serve/entries/storage.js');
        database: typeof import('../../../src/serve/entries/database.js');
      };
      const plain = <T extends object>(v: T): T => runInContext(`(${JSON.stringify(v)})`, context) as T;
      const appInstance = sdk.app.initializeApp(plain({
        projectId: 'lazy-rules-inpage',
        storageBucket: 'lazy-rules-inpage.appspot.com',
        databaseURL: 'https://lazy-rules-inpage-default-rtdb.firebaseio.com',
      }));
      const fsDb = sdk.firestore.getFirestore(appInstance);
      const storage = sdk.storage.getStorage(appInstance);
      const rtdb = sdk.database.getDatabase(appInstance);

      const settleOutcome = <T>(p: Promise<T>) =>
        p.then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );

      let fsWriteSettled = false;
      const fsWrite = settleOutcome(
        sdk.firestore.setDoc(sdk.firestore.doc(fsDb, 'locked/doc'), plain({ ok: true })),
      ).finally(() => { fsWriteSettled = true; });
      const batch = sdk.firestore.writeBatch(fsDb);
      batch.set(sdk.firestore.doc(fsDb, 'locked/batch'), plain({ ok: true }));
      const fsBatchCommit = settleOutcome(batch.commit());
      const fsSeedRead = sdk.firestore.getDoc(sdk.firestore.doc(fsDb, 'notes/seeded'));
      const seenSnapshots: Array<unknown> = [];
      const stopSnap = sdk.firestore.onSnapshot(sdk.firestore.doc(fsDb, 'notes/seeded'), (snap) => {
        seenSnapshots.push(snap.exists() ? snap.data() : null);
      });

      let storageWriteSettled = false;
      const storageWrite = settleOutcome(
        sdk.storage.uploadBytes(
          sdk.storage.ref(storage, 'locked/file.txt'),
          new Uint8Array([1, 2, 3]),
        ),
      ).finally(() => { storageWriteSettled = true; });

      let rtdbWriteSettled = false;
      const rtdbWrite = settleOutcome(
        sdk.database.set(sdk.database.ref(rtdb, 'locked/item'), 'denied'),
      ).finally(() => { rtdbWriteSettled = true; });

      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(fsWriteSettled).toBe(false);
      expect(storageWriteSettled).toBe(false);
      expect(rtdbWriteSettled).toBe(false);
      expect(seenSnapshots).toEqual([]);

      resolveInit(Response.json({
        rules: `rules_version = '2'; service cloud.firestore { match /databases/{d}/documents {
          match /locked/{id} { allow read, write: if false; }
          match /notes/{id} { allow read: if true; }
        } }`,
        rulesHash: 'fs-deny-locked',
        storageRules: `rules_version = '2'; service firebase.storage { match /b/{bucket}/o {
          match /{allPaths=**} { allow read, write: if false; }
        } }`,
        storageRulesHash: 'st-deny-all',
        databaseInstances: {
          defaultInstance: 'lazy-rules-inpage-default-rtdb',
          rules: { 'lazy-rules-inpage-default-rtdb': { rules: { '.read': false, '.write': false } } },
        },
        databaseRules: { rules: { '.read': false, '.write': false } },
        databaseRulesHash: 'rtdb-deny-all',
        seed: { 'notes/seeded': { text: 'from-seed' } },
        bridgeUrl: null,
        persist: false,
      }));

      const [fsRes, batchRes, stRes, rtdbRes] = await Promise.all([
        fsWrite,
        fsBatchCommit,
        storageWrite,
        rtdbWrite,
      ]);
      expect(fsRes.ok).toBe(false);
      if (!fsRes.ok) expect(fsRes.error).toMatchObject({ code: 'permission-denied' });
      expect(batchRes.ok).toBe(false);
      if (!batchRes.ok) expect(batchRes.error).toMatchObject({ code: 'permission-denied' });
      expect(stRes.ok).toBe(false);
      if (!stRes.ok) expect(stRes.error).toMatchObject({ code: 'storage/unauthorized' });
      expect(rtdbRes.ok).toBe(false);
      if (!rtdbRes.ok) expect(String(rtdbRes.error)).toContain('PERMISSION_DENIED');

      const seedSnap = await fsSeedRead;
      expect(seedSnap.exists()).toBe(true);
      expect(seedSnap.data()).toEqual({ text: 'from-seed' });

      await new Promise((resolve) => setTimeout(resolve, 20));
      stopSnap();
      expect(seenSnapshots).toEqual([{ text: 'from-seed' }]);
    } finally {
      for (const t of timers) clearTimeout(t);
    }
  });
});
