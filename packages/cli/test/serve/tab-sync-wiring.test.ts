import { describe, expect, it } from 'bun:test';
import {
  authTabSyncChannelName,
  wireAuthTabSync,
  type AuthChannel,
  type AuthOps,
} from '../../src/serve/entries/tab-sync-wiring.js';
import { initializeApp, deleteApp } from 'pyric/app';
import {
  createUserWithEmailAndPassword,
  getAuth,
  onAuthStateChanged,
  sandbox as ipAuthSandbox,
  signOut,
  type Auth,
  type SeedUser,
} from 'pyric/auth';
import { sessionKeyOf } from 'pyric/auth/internal';
import { initializeSandbox } from 'pyric/sandbox';

// ─── Test channel: synchronous, delivers to all registered listeners ──────────

function makeChannel(): AuthChannel & {
  posted: unknown[];
  listeners: Array<(ev: { data: unknown }) => void>;
} {
  const listeners: Array<(ev: { data: unknown }) => void> = [];
  const posted: unknown[] = [];

  return {
    postMessage(msg: unknown): void {
      posted.push(msg);
      // Deliver to ALL listeners — unlike the real BroadcastChannel, injected
      // test channels typically deliver to the sender too, so the echo guard
      // is exercised here.
      for (const l of [...listeners]) l({ data: msg });
    },
    addEventListener(_type: 'message', l: (ev: { data: unknown }) => void): void {
      listeners.push(l);
    },
    removeEventListener(_type: 'message', l: (ev: { data: unknown }) => void): void {
      const i = listeners.indexOf(l);
      if (i !== -1) listeners.splice(i, 1);
    },
    close(): void { listeners.length = 0; },
    posted,
    listeners,
  };
}

class SharedBus {
  private readonly channels = new Map<string, Set<MockBroadcastChannel>>();

  connect(name: string): MockBroadcastChannel {
    return new MockBroadcastChannel(this, name);
  }

  listeners(name: string): Set<MockBroadcastChannel> {
    let set = this.channels.get(name);
    if (!set) {
      set = new Set();
      this.channels.set(name, set);
    }
    return set;
  }
}

class MockBroadcastChannel implements AuthChannel {
  private readonly handlers = new Set<(event: { data: unknown }) => void>();
  private closed = false;

  constructor(private readonly bus: SharedBus, private readonly name: string) {
    this.bus.listeners(name).add(this);
  }

  postMessage(message: unknown): void {
    if (this.closed) return;
    const cloned = structuredClone(message);
    for (const peer of [...this.bus.listeners(this.name)]) {
      if (peer === this || peer.closed) continue;
      for (const handler of [...peer.handlers]) handler({ data: cloned });
    }
  }

  addEventListener(_type: 'message', listener: (event: { data: unknown }) => void): void {
    this.handlers.add(listener);
  }

  removeEventListener(_type: 'message', listener: (event: { data: unknown }) => void): void {
    this.handlers.delete(listener);
  }

  close(): void {
    this.closed = true;
    this.handlers.clear();
    this.bus.listeners(this.name).delete(this);
  }
}

// ─── Stub Auth ────────────────────────────────────────────────────────────────

function makeAuth(currentUid: string | null = null): Auth {
  return {
    currentUser: currentUid ? ({ uid: currentUid } as Auth['currentUser']) : null,
  } as Auth;
}

// ─── Stub authOps ─────────────────────────────────────────────────────────────

function makeAuthOps(currentUsers: SeedUser[] = []): AuthOps & {
  seedCalls: Array<SeedUser[]>;
  userChangeListeners: Array<() => void>;
} {
  const seedCalls: Array<SeedUser[]> = [];
  const userChangeListeners: Array<() => void> = [];

  const authOps: AuthOps & {
    seedCalls: Array<SeedUser[]>;
      userChangeListeners: Array<() => void>;
  } = {
    seedCalls,
    userChangeListeners,
    exportUsers: (_auth) => currentUsers,
    seedUsers: (_auth, users) => { seedCalls.push([...users]); for (const listener of userChangeListeners) listener(); },
    subscribeUsers: (_auth, cb) => {
      userChangeListeners.push(cb);
      return () => {
        const i = userChangeListeners.indexOf(cb);
        const hasListener = i !== -1;
        if (hasListener) userChangeListeners.splice(i, 1);
      };
    },
  };
  return authOps;
}

type PostedMsg = Record<string, unknown>;

function postedOfKind(channel: ReturnType<typeof makeChannel>, kind: string): PostedMsg[] {
  return (channel.posted as PostedMsg[]).filter((m) => m.kind === kind);
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('wireAuthTabSync', () => {
  it('posts a hello on init so peers know a new tab joined', () => {
    const channel = makeChannel();
    const auth = makeAuth();
    const authOps = makeAuthOps();

    wireAuthTabSync(auth, authOps, channel, 'tab-A');

    const hellos = postedOfKind(channel, 'hello');
    expect(hellos).toHaveLength(1);
    expect(hellos[0]?.origin).toBe('tab-A');
  });

  it('broadcasts a state message when subscribeUsers fires', async () => {
    const channel = makeChannel();
    const auth = makeAuth('u1');
    const authOps = makeAuthOps([{ uid: 'u1', email: 'u1@test.com' } as SeedUser]);

    wireAuthTabSync(auth, authOps, channel, 'tab-A');

    // Simulate a user-DB change
    for (const l of authOps.userChangeListeners) l();

    // Wait for 100ms debounce
    await new Promise((r) => setTimeout(r, 150));

    const states = postedOfKind(channel, 'state');
    expect(states.length).toBeGreaterThanOrEqual(1);
    const last = states.at(-1);
    expect(last?.origin).toBe('tab-A');
    expect(last?.currentUid).toBeUndefined();
    expect(last?.users).toEqual([{ uid: 'u1', email: 'u1@test.com' }]);
  });

  it('shares accounts without adopting a remote signed-in UID', async () => {
    const channel = makeChannel();
    const auth = makeAuth();
    const authOps = makeAuthOps();

    wireAuthTabSync(auth, authOps, channel, 'tab-B');

    // Simulate an inbound state from Tab A
    const inbound = {
      kind: 'state',
      origin: 'tab-A',             // different origin — not echoed
      users: [{ uid: 'u1' }],
      currentUid: 'u1',
    };
    channel.postMessage(inbound);

    // Account application is independent of the legacy session field.
    await new Promise((r) => setTimeout(r, 10));

    expect(authOps.seedCalls).toHaveLength(1);
  });

  it('does not sign out when a legacy peer broadcasts currentUid: null', async () => {
    const channel = makeChannel();
    const auth = makeAuth('u1');
    const authOps = makeAuthOps();

    wireAuthTabSync(auth, authOps, channel, 'tab-B');

    channel.postMessage({ kind: 'state', origin: 'tab-A', users: [], currentUid: null });
    await new Promise((r) => setTimeout(r, 10));
    expect(auth.currentUser?.uid).toBe('u1');
    expect(authOps.seedCalls).toEqual([[]]);
  });

  it('ignores state messages from own origin (echo suppression)', async () => {
    const channel = makeChannel();
    const auth = makeAuth();
    const authOps = makeAuthOps();

    wireAuthTabSync(auth, authOps, channel, 'tab-A');

    // Deliver a state with the SAME origin — must be dropped
    channel.postMessage({ kind: 'state', origin: 'tab-A', users: [{ uid: 'u1' }], currentUid: 'u1' });
    await new Promise((r) => setTimeout(r, 10));

    expect(authOps.seedCalls).toHaveLength(0);
  });

  it('replies with current state when a hello arrives (late-join responder)', async () => {
    const channel = makeChannel();
    const auth = makeAuth('u2');
    const authOps = makeAuthOps([{ uid: 'u2' } as SeedUser]);

    wireAuthTabSync(auth, authOps, channel, 'tab-A');

    // Clear init messages so we only count the reply
    channel.posted.length = 0;

    // Another tab says hello
    channel.postMessage({ kind: 'hello', origin: 'tab-B' });

    // Reply is synchronous (no debounce on hello response)
    const states = postedOfKind(channel, 'state');
    expect(states).toHaveLength(1);
    expect(states[0]?.origin).toBe('tab-A');
    expect(states[0]?.currentUid).toBeUndefined();
    expect(states[0]?.users).toEqual([{ uid: 'u2' }]);
  });

  it('applying remote accounts does not echo synchronously or after debounce', async () => {
    const channel = makeChannel();
    const authOps = makeAuthOps();
    const disable = wireAuthTabSync(makeAuth(), authOps, channel, 'tab-B');
    channel.posted.length = 0;
    channel.postMessage({ kind: 'state', origin: 'tab-A', users: [{ uid: 'u1' }] });
    expect(authOps.seedCalls).toEqual([[{ uid: 'u1' }]]);
    expect(postedOfKind(channel, 'state')).toHaveLength(1);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(postedOfKind(channel, 'state')).toHaveLength(1);
    disable();
  });

  it('disable() removes listeners and stops broadcasts', async () => {
    const channel = makeChannel();
    const auth = makeAuth();
    const authOps = makeAuthOps();

    const disable = wireAuthTabSync(auth, authOps, channel, 'tab-A');
    disable();

    channel.posted.length = 0;

    // After disable, subscribeUsers callbacks are removed
    expect(authOps.userChangeListeners).toHaveLength(0);

    // Posting a remote state should not apply anything
    channel.postMessage({ kind: 'state', origin: 'tab-B', users: [{ uid: 'u1' }], currentUid: 'u1' });
    await new Promise((r) => setTimeout(r, 10));

    expect(authOps.seedCalls).toHaveLength(0);
  });
});

async function waitForCondition(predicate: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function wireTabAppSession(
  tabSandbox: ReturnType<typeof initializeSandbox>,
  bus: SharedBus,
  originId: string,
  scope: { apiKey?: string; appName?: string },
  persistenceMode: () => 'LOCAL' | 'SESSION' | 'NONE' = () => 'LOCAL',
  channel?: AuthChannel,
) {
  const auth = getAuth(tabSandbox);
  const chan = channel ?? bus.connect(authTabSyncChannelName(scope));
  const disable = wireAuthTabSync(auth, ipAuthSandbox, {
    channel: chan,
    originId,
    session: {
      scope,
      onAuthStateChanged,
      restoreSession: (target, uid, sessionKey) => {
        ipAuthSandbox.restoreSession(target, uid, sessionKey);
      },
      getSessionKey: (user) => sessionKeyOf(user as Parameters<typeof sessionKeyOf>[0]),
      signOut,
      getPersistenceMode: persistenceMode,
    },
  });
  return {
    auth,
    disable: () => {
      disable();
      if (!channel) chan.close();
    },
  };
}

describe('wireAuthTabSync C11 #1715 per-app two-tab session sync', () => {
  it('syncs sign-in and sign-out across two tabs for matching apiKey + appName while keeping other apps isolated', async () => {
    const bus = new SharedBus();
    const tabASandbox = initializeSandbox();
    const tabBSandbox = initializeSandbox();

    // App 1 ([DEFAULT], key-a), App 2 (secondary, key-a), App 3 ([DEFAULT], key-b) across Tab A and Tab B.
    const tabAApp1 = wireTabAppSession(tabASandbox, bus, 'tab-A-1', { apiKey: 'key-a', appName: '[DEFAULT]' });
    const tabBApp1 = wireTabAppSession(tabBSandbox, bus, 'tab-B-1', { apiKey: 'key-a', appName: '[DEFAULT]' });

    const secondSandboxA = initializeSandbox();
    const secondSandboxB = initializeSandbox();
    const tabAApp2 = wireTabAppSession(secondSandboxA, bus, 'tab-A-2', { apiKey: 'key-a', appName: 'secondary' });
    const tabBApp2 = wireTabAppSession(secondSandboxB, bus, 'tab-B-2', { apiKey: 'key-a', appName: 'secondary' });

    const otherKeySandboxB = initializeSandbox();
    const tabBApp3 = wireTabAppSession(otherKeySandboxB, bus, 'tab-B-3', { apiKey: 'key-b', appName: '[DEFAULT]' });

    const tabBApp1Events: Array<string | null> = [];
    const unsubEvents = onAuthStateChanged(tabBApp1.auth, (u) => tabBApp1Events.push(u?.uid ?? null));

    try {
      // Sign in on Tab A App 1 -> Tab B App 1 sees sign-in; App 2 and App 3 remain signed out.
      const cred1 = await createUserWithEmailAndPassword(tabAApp1.auth, 'alice@example.com', 'password123');
      await waitForCondition(() => tabBApp1.auth.currentUser?.uid === cred1.user.uid, 'Tab B App 1 sign-in');
      expect(tabBApp1.auth.currentUser?.email).toBe('alice@example.com');
      expect(tabBApp1Events).toContain(cred1.user.uid);
      expect(tabAApp2.auth.currentUser).toBeNull();
      expect(tabBApp2.auth.currentUser).toBeNull();
      expect(tabBApp3.auth.currentUser).toBeNull();

      // Sign in on App 2 with a distinct user; verify it stays scoped to App 2.
      const cred2 = await createUserWithEmailAndPassword(tabAApp2.auth, 'bob@example.com', 'password123');
      await waitForCondition(() => tabBApp2.auth.currentUser?.uid === cred2.user.uid, 'Tab B App 2 sign-in');
      expect(tabBApp1.auth.currentUser?.uid).toBe(cred1.user.uid);
      expect(tabBApp3.auth.currentUser).toBeNull();

      // Sign out on Tab A App 1 -> Tab B App 1 signs out, while App 2 remains signed in.
      await signOut(tabAApp1.auth);
      await waitForCondition(() => tabBApp1.auth.currentUser === null, 'Tab B App 1 sign-out');
      expect(tabBApp1Events.at(-1)).toBeNull();
      expect(tabBApp2.auth.currentUser?.uid).toBe(cred2.user.uid);
    } finally {
      unsubEvents();
      tabAApp1.disable();
      tabBApp1.disable();
      tabAApp2.disable();
      tabBApp2.disable();
      tabBApp3.disable();
    }
  });

  it('isolates different apiKey or appName scopes even on a shared BroadcastChannel and syncs late-join hello', async () => {
    const shared = makeChannel();
    const bus = new SharedBus();
    const sandboxA = initializeSandbox();
    const sandboxB = initializeSandbox();
    const sandboxOther = initializeSandbox();

    const tabA = wireTabAppSession(sandboxA, bus, 'tab-A', { apiKey: 'key-1', appName: '[DEFAULT]' }, () => 'LOCAL', shared);
    const cred = await createUserWithEmailAndPassword(tabA.auth, 'late@example.com', 'password123');

    // Tab B joins AFTER Tab A signed in, while Tab Other shares the same raw channel with a different apiKey.
    const tabB = wireTabAppSession(sandboxB, bus, 'tab-B', { apiKey: 'key-1', appName: '[DEFAULT]' }, () => 'LOCAL', shared);
    const tabOther = wireTabAppSession(sandboxOther, bus, 'tab-other', { apiKey: 'key-2', appName: '[DEFAULT]' }, () => 'LOCAL', shared);

    try {
      await waitForCondition(() => tabB.auth.currentUser?.uid === cred.user.uid, 'late-join Tab B session sync');
      expect(tabOther.auth.currentUser).toBeNull();
    } finally {
      tabA.disable();
      tabB.disable();
      tabOther.disable();
    }
  });

  it('does not sync currentUser when persistence is SESSION or NONE', async () => {
    const bus = new SharedBus();
    const sandboxA = initializeSandbox();
    const sandboxB = initializeSandbox();
    let modeA: 'LOCAL' | 'SESSION' | 'NONE' = 'SESSION';
    let modeB: 'LOCAL' | 'SESSION' | 'NONE' = 'LOCAL';

    const tabA = wireTabAppSession(sandboxA, bus, 'tab-A', { apiKey: 'key-1', appName: '[DEFAULT]' }, () => modeA);
    const tabB = wireTabAppSession(sandboxB, bus, 'tab-B', { apiKey: 'key-1', appName: '[DEFAULT]' }, () => modeB);

    try {
      await createUserWithEmailAndPassword(tabA.auth, 'session-only@example.com', 'password123');
      await new Promise((r) => setTimeout(r, 150));
      expect(tabB.auth.currentUser).toBeNull();

      modeA = 'LOCAL';
      modeB = 'NONE';
      await createUserWithEmailAndPassword(tabA.auth, 'local-to-none@example.com', 'password123');
      await new Promise((r) => setTimeout(r, 150));
      expect(tabB.auth.currentUser).toBeNull();
    } finally {
      tabA.disable();
      tabB.disable();
    }
  });

  it('registering real FirebaseApps works cleanly alongside deleteApp', async () => {
    const app = initializeApp({ apiKey: 'real-app-key', projectId: 'demo-project' }, 'tab-sync-app-scope-test');
    const auth = getAuth(app);
    const channelName = authTabSyncChannelName({ apiKey: app.options.apiKey, appName: app.name });
    expect(channelName).toBe('pyric:serve:auth-sync:real-app-key:tab-sync-app-scope-test');
    expect(auth.app.name).toBe('tab-sync-app-scope-test');
    await deleteApp(app);
  });
});
