import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { DELIVERY_STAGES } from 'pyric/messaging/internal';
import { createMemoryBackend } from 'pyric/sandbox';
import { MAX_CONSUMED_TOKEN_ID_LENGTH } from 'pyric/sandbox/internal';
import {
  SHIMMED_DELIVERY_STAGES,
  SHIMMED_MAX_CONSUMED_TOKEN_ID_LENGTH,
} from '../../../../scripts/build-leader-browser-bundle.js';
import { createFakeBroadcastBus, createFakeLockManager } from './fake-browser-env.js';

const CLI_ROOT = resolve(import.meta.dir, '../../../..');
const PYRIC_BROWSER_DIR = resolve(CLI_ROOT, '../pyric/dist/browser');
const CLI_BROWSER_DIR = join(CLI_ROOT, 'dist/browser');

const MAX_FILE_BYTES = 512 * 1024;
const MAX_THREE_FILE_BYTES = Math.floor(1.2 * 1024 * 1024);
const MAX_FOUR_FILE_BYTES = Math.floor(1.5 * 1024 * 1024);

interface LoadedBundle {
  readonly name: string;
  readonly code: string;
  readonly bytes: number;
}

function loadBundles(): {
  rules: LoadedBundle;
  core: LoadedBundle;
  authRtdb: LoadedBundle;
  leader: LoadedBundle;
} {
  const read = (dir: string, name: string): LoadedBundle => {
    const code = readFileSync(join(dir, name), 'utf8');
    return { name, code, bytes: Buffer.byteLength(code, 'utf8') };
  };
  return {
    rules: read(PYRIC_BROWSER_DIR, 'pyric-rules.iife.min.js'),
    core: read(PYRIC_BROWSER_DIR, 'pyric-core.iife.min.js'),
    authRtdb: read(PYRIC_BROWSER_DIR, 'pyric-auth-rtdb.iife.min.js'),
    leader: read(CLI_BROWSER_DIR, 'pyric-leader.iife.min.js'),
  };
}

function makeRealm(extra: Record<string, unknown> = {}): vm.Context {
  const ctx: Record<string, unknown> = {
    console,
    crypto: globalThis.crypto,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    URL: globalThis.URL,
    URLSearchParams: globalThis.URLSearchParams,
    Blob: globalThis.Blob,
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
    performance: globalThis.performance,
    ...extra,
  };
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;
  const realm = vm.createContext(ctx);
  // Real browser realms deserialize `structuredClone` and `BroadcastChannel`
  // payloads with the receiving realm's own `Object.prototype` / `Array.prototype`.
  new vm.Script(`
    globalThis.structuredClone = function cloneInRealm(value) {
      if (value === null || typeof value !== 'object') return value;
      if (value instanceof Uint8Array) return new Uint8Array(value);
      if (Array.isArray(value)) return value.map(cloneInRealm);
      if (Object.prototype.toString.call(value) === '[object Date]') return new Date(value.getTime());
      if (Object.prototype.toString.call(value) === '[object Map]') {
        const out = new Map();
        for (const [k, v] of value.entries()) out.set(cloneInRealm(k), cloneInRealm(v));
        return out;
      }
      if (Object.prototype.toString.call(value) === '[object Set]') {
        const out = new Set();
        for (const v of value.values()) out.add(cloneInRealm(v));
        return out;
      }
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        Object.defineProperty(out, k, {
          value: cloneInRealm(v),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    };
  `).runInContext(realm);
  return realm;
}

function runBundles(ctx: vm.Context, bundles: readonly LoadedBundle[]): void {
  for (const bundle of bundles) {
    new vm.Script(bundle.code, { filename: bundle.name }).runInContext(ctx);
  }
}

describe('pyric-leader.iife.min.js classic-script bundle', () => {
  test('stays within 512 KiB per file and 1.5 MiB combined and satisfies standalone invariants', () => {
    const { rules, core, authRtdb, leader } = loadBundles();
    for (const bundle of [rules, core, authRtdb, leader]) {
      expect(bundle.bytes).toBeLessThanOrEqual(MAX_FILE_BYTES);
    }
    expect(rules.bytes + core.bytes + authRtdb.bytes).toBeLessThanOrEqual(MAX_THREE_FILE_BYTES);
    expect(rules.bytes + core.bytes + authRtdb.bytes + leader.bytes).toBeLessThanOrEqual(MAX_FOUR_FILE_BYTES);

    expect(/\bimport\.meta\b/.test(leader.code)).toBe(false);
    expect(/\b(?:from|import|require)\s*\(?\s*["']node:/.test(leader.code)).toBe(false);
    expect(/<\/script/i.test(leader.code)).toBe(false);
    const scanner = new Bun.Transpiler({ loader: 'js' });
    expect(scanner.scanImports(leader.code)).toEqual([]);
    expect(() => new vm.Script(leader.code, { filename: leader.name })).not.toThrow();

    expect([...SHIMMED_DELIVERY_STAGES]).toEqual([...DELIVERY_STAGES]);
    expect(SHIMMED_MAX_CONSUMED_TOKEN_ID_LENGTH).toBe(MAX_CONSUMED_TOKEN_ID_LENGTH);
  });

  test('throws clear load-order errors naming the missing prerequisite bundle', () => {
    const { rules, core, leader } = loadBundles();
    const cases: Array<{ scripts: LoadedBundle[]; missing: string }> = [
      { scripts: [leader], missing: 'pyric-rules.iife.min.js' },
      { scripts: [rules, leader], missing: 'pyric-core.iife.min.js' },
      { scripts: [rules, core, leader], missing: 'pyric-auth-rtdb.iife.min.js' },
    ];
    for (const entry of cases) {
      let message = '';
      try {
        runBundles(makeRealm(), entry.scripts);
      } catch (err) {
        if (err !== null && typeof err === 'object' && 'message' in err) {
          message = String((err as { message: unknown }).message);
        }
      }
      expect(message).toContain(entry.missing);
    }
  });

  test('loads cleanly in a locked opaque-origin realm and falls back to in-page mode', async () => {
    const { rules, core, authRtdb, leader } = loadBundles();
    const ctx = makeRealm({ navigator: {} });
    const blocked = ['sessionStorage', 'localStorage', 'indexedDB', 'BroadcastChannel', 'Worker', 'SharedWorker'];
    for (const prop of blocked) {
      Object.defineProperty(ctx, prop, {
        configurable: true,
        get() {
          throw new DOMException(`Access to ${prop} is denied.`, 'SecurityError');
        },
      });
    }

    runBundles(ctx, [rules, core, authRtdb, leader]);
    const result = await new vm.Script(`(async () => {
      const L = globalThis.Pyric.leader;
      const caps = L.detectCapabilities();
      const errors = [];
      const session = L.connect({
        name: 'opaque',
        pageLifecycle: null,
        onError: (err) => errors.push(String(err)),
      });
      try {
        await session.ready;
      } catch (err) {
        throw new Error(String(err) + (errors.length ? ' (' + errors.join('; ') + ')' : ''));
      }
      await L.firestore.setDoc(L.firestore.doc(session.db, 'items/a'), { value: 42 });
      const snap = await L.firestore.getDoc(L.firestore.doc(session.db, 'items/a'));
      const out = {
        canElectLeader: caps.canElectLeader,
        mode: session.mode,
        role: session.role,
        fallbackReason: session.fallbackReason,
        hasLocalSandbox: session.localSandbox !== null,
        value: snap.data().value,
      };
      await session.dispose();
      return out;
    })()`).runInContext(ctx);

    expect(result).toEqual({
      canElectLeader: false,
      mode: 'in-page',
      role: 'in-page',
      fallbackReason: 'missing-broadcast-channel',
      hasLocalSandbox: true,
      value: 42,
    });
  });

  test('connects two classic-script realms over Firestore, rules, Auth, and RTDB with zero fetch on denial', async () => {
    const { rules, core, authRtdb, leader } = loadBundles();
    const bus = createFakeBroadcastBus();
    const locks = createFakeLockManager();
    const backend = createMemoryBackend();
    const fetchCalls: unknown[] = [];
    const makePeer = (id: string) => {
      const ctx = makeRealm({
        fetch: (...args: unknown[]) => {
          fetchCalls.push(args);
          return Promise.reject(new Error('unexpected fetch'));
        },
        __env: {
          id,
          createChannel: (name: string) => bus.open(name),
          locks,
          backend,
        },
      });
      runBundles(ctx, [rules, core, authRtdb, leader]);
      return ctx;
    };

    const peerA = makePeer('peer-a');
    const peerB = makePeer('peer-b');
    const bootCode = `(async () => {
      const L = globalThis.Pyric.leader;
      const session = L.connect({
        name: 'bundle-smoke',
        clientId: __env.id,
        createChannel: (name) => {
          const raw = __env.createChannel(name);
          const wrapped = new Map();
          return {
            postMessage: (msg) => raw.postMessage(msg),
            addEventListener: (type, fn) => {
              const adapter = (ev) => fn({ data: structuredClone(ev.data) });
              wrapped.set(fn, adapter);
              raw.addEventListener(type, adapter);
            },
            removeEventListener: (type, fn) => {
              const adapter = wrapped.get(fn);
              if (adapter) {
                wrapped.delete(fn);
                raw.removeEventListener(type, adapter);
              }
            },
            close: () => raw.close(),
          };
        },
        locks: __env.locks,
        persistenceBackend: __env.backend,
        pageLifecycle: null,
      });
      await session.ready;
      globalThis.__session = session;
      return { mode: session.mode, role: session.role, term: session.term };
    })()`;

    const [stateA, stateB] = await Promise.all([
      new vm.Script(bootCode).runInContext(peerA),
      new vm.Script(bootCode).runInContext(peerB),
    ]);
    try {
      expect([stateA.role, stateB.role].sort()).toEqual(['follower', 'leader']);
      expect(stateA.mode).toBe('leader-host');
      expect(stateB.mode).toBe('leader-host');
      expect(stateA.term).toBe(1);
      expect(stateB.term).toBe(1);

      await new vm.Script(`(async () => {
        const L = globalThis.Pyric.leader;
        const s = globalThis.__session;
        const deployed = await L.firestore.setFirestoreRules(s.db, [
          "rules_version = '2';",
          "service cloud.firestore {",
          "  match /databases/{database}/documents {",
          "    match /items/{id} { allow read, write: if true; }",
          "    match /docs/{docId} { allow read, write: if request.auth != null; }",
          "  }",
          "}",
        ].join("\\n"));
        if (!deployed.ok) throw new Error('rules failed: ' + JSON.stringify(deployed.messages));
        await L.firestore.setDoc(L.firestore.doc(s.db, 'items/shared'), { count: 7 });
        const rtdbRules = await L.database.setRules(s.db, {
          rules: { items: { '.read': true, '.write': true } },
        });
        if (!rtdbRules.ok) throw new Error('rtdb rules failed: ' + JSON.stringify(rtdbRules.messages));
        const rtdb = L.database.getDatabase(s.db);
        await L.database.set(L.database.ref(rtdb, 'items/status'), 'ready');
      })()`).runInContext(peerA);

      const summary = await new vm.Script(`(async () => {
        const L = globalThis.Pyric.leader;
        const s = globalThis.__session;
        const count = (await L.firestore.getDoc(L.firestore.doc(s.db, 'items/shared'))).data().count;
        let deniedCode = null;
        try {
          await L.firestore.setDoc(L.firestore.doc(s.db, 'docs/secret'), { ok: false });
        } catch (err) {
          deniedCode = err && err.code;
        }
        const auth = L.auth.getAuth(s.db);
        const cred = await L.auth.createUserWithEmailAndPassword(auth, 'user@example.com', 'secret-pass-123');
        await L.firestore.setDoc(L.firestore.doc(s.db, 'docs/secret'), { owner: cred.user.uid });
        const owner = (await L.firestore.getDoc(L.firestore.doc(s.db, 'docs/secret'))).data().owner;
        const rtdb = L.database.getDatabase(s.db);
        const status = (await L.database.get(L.database.ref(rtdb, 'items/status'))).val();
        return { count, deniedCode, ownerMatches: owner === cred.user.uid, status };
      })()`).runInContext(peerB);

      expect(summary).toEqual({
        count: 7,
        deniedCode: 'permission-denied',
        ownerMatches: true,
        status: 'ready',
      });
      expect(fetchCalls).toEqual([]);
    } finally {
      await new vm.Script('globalThis.__session.dispose()').runInContext(peerB);
      await new vm.Script('globalThis.__session.dispose()').runInContext(peerA);
    }
  });
});
