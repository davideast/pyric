/**
 * Two-tab integration test for the served `firebase/auth` + `firebase/app`
 * in-page fallback (`__PYRIC_FORCE_INPAGE__: true`), proving per-app
 * cross-tab sign-in / sign-out sync over BroadcastChannel (#1715 C11 item 2).
 */
import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { createContext, SourceTextModule } from 'node:vm';

function createChannelClass() {
  const peersByName = new Map<string, Set<TabChannel>>();
  class TabChannel {
    private readonly handlers = new Set<(event: { data: unknown }) => void>();
    private closed = false;

    constructor(private readonly name: string) {
      let set = peersByName.get(name);
      if (!set) {
        set = new Set();
        peersByName.set(name, set);
      }
      set.add(this);
    }

    postMessage(message: unknown): void {
      if (this.closed) return;
      const payload = structuredClone(message);
      for (const peer of [...(peersByName.get(this.name) ?? [])]) {
        if (peer === this || peer.closed) continue;
        for (const handler of [...peer.handlers]) handler({ data: payload });
      }
    }

    addEventListener(_type: 'message', handler: (event: { data: unknown }) => void): void {
      this.handlers.add(handler);
    }

    removeEventListener(_type: 'message', handler: (event: { data: unknown }) => void): void {
      this.handlers.delete(handler);
    }

    close(): void {
      this.closed = true;
      this.handlers.clear();
      peersByName.get(this.name)?.delete(this);
    }
  }
  return TabChannel;
}

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value); },
    removeItem: (key: string) => { items.delete(key); },
  };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('served firebase/auth in-page two-tab fallback (#1715 C11)', () => {
  it('propagates sign-in and sign-out across two browser tabs scoped per apiKey and appName', async () => {
    const esbuild = await import('esbuild');
    const entriesDir = join(import.meta.dir, '../../../src/serve/entries');
    const bundle = await esbuild.build({
      stdin: {
        contents: `export * as app from './app.ts'; export * as auth from './auth.ts';`,
        resolveDir: entriesDir,
      },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      supported: { 'top-level-await': false },
    });
    const code = bundle.outputFiles[0]!.text;
    const SharedChannel = createChannelClass();
    const timers = new Set<ReturnType<typeof setTimeout>>();

    const openTab = async () => {
      const context = createContext({
        console,
        TextEncoder,
        TextDecoder,
        URL,
        AbortController,
        MessageEvent,
        crypto,
        performance,
        queueMicrotask,
        structuredClone,
        BroadcastChannel: SharedChannel,
        localStorage: memoryStorage(),
        sessionStorage: memoryStorage(),
        location: new URL('https://app.example/'),
        __PYRIC_FORCE_INPAGE__: true,
        setTimeout: (cb: () => void, ms: number) => {
          const timer = setTimeout(cb, ms);
          timers.add(timer);
          return timer;
        },
        clearTimeout: (timer: ReturnType<typeof setTimeout>) => {
          timers.delete(timer);
          clearTimeout(timer);
        },
        setInterval,
        clearInterval,
      });
      const mod = new SourceTextModule(code, { context });
      await mod.link(() => { throw new Error('Module linking failed'); });
      await mod.evaluate();
      return mod.namespace as {
        app: typeof import('../../../src/serve/entries/app.js');
        auth: typeof import('../../../src/serve/entries/auth.js');
      };
    };

    try {
      const tabA = await openTab();
      const tabB = await openTab();
      const tabC = await openTab();

      const primaryA = tabA.app.initializeApp({ apiKey: 'key-alpha', projectId: 'demo' });
      const primaryB = tabB.app.initializeApp({ apiKey: 'key-alpha', projectId: 'demo' });
      const secondaryA = tabA.app.initializeApp({ apiKey: 'key-alpha', projectId: 'demo' }, 'second');
      const secondaryB = tabB.app.initializeApp({ apiKey: 'key-alpha', projectId: 'demo' }, 'second');
      const otherKeyC = tabC.app.initializeApp({ apiKey: 'key-beta', projectId: 'demo' });

      const authPrimaryA = tabA.auth.getAuth(primaryA);
      const authPrimaryB = tabB.auth.getAuth(primaryB);
      const authSecondaryA = tabA.auth.getAuth(secondaryA);
      const authSecondaryB = tabB.auth.getAuth(secondaryB);
      const authOtherKeyC = tabC.auth.getAuth(otherKeyC);

      const seenB: Array<string | null> = [];
      const unsub = tabB.auth.onAuthStateChanged(authPrimaryB, (user) => {
        seenB.push(user?.uid ?? null);
      });

      const cred1 = await tabA.auth.createUserWithEmailAndPassword(authPrimaryA, 'alice@example.com', 'password123');
      await waitFor(() => authPrimaryB.currentUser?.uid === cred1.user.uid, 'Tab B primary sign-in');
      expect(seenB).toContain(cred1.user.uid);
      expect(authSecondaryB.currentUser).toBeNull();
      expect(authOtherKeyC.currentUser).toBeNull();

      // Secondary app signs in independently and stays signed in when primary signs out.
      const cred2 = await tabA.auth.createUserWithEmailAndPassword(authSecondaryA, 'bob@example.com', 'password123');
      await waitFor(() => authSecondaryB.currentUser?.uid === cred2.user.uid, 'Tab B secondary sign-in');
      expect(authOtherKeyC.currentUser).toBeNull();

      await tabA.auth.signOut(authPrimaryA);
      await waitFor(() => authPrimaryB.currentUser === null, 'Tab B primary sign-out');
      expect(seenB.at(-1)).toBeNull();
      expect(authSecondaryB.currentUser?.uid).toBe(cred2.user.uid);

      unsub();
      await Promise.all([
        tabA.app.deleteApp(primaryA),
        tabB.app.deleteApp(primaryB),
        tabA.app.deleteApp(secondaryA),
        tabB.app.deleteApp(secondaryB),
        tabC.app.deleteApp(otherKeyC),
      ]);
    } finally {
      for (const timer of timers) clearTimeout(timer);
    }
  }, 30_000);
});
