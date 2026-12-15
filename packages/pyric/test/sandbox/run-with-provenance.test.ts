/**
 * Tests for `Sandbox.runWithProvenance` — the ambient provenance window
 * the serve worker uses to tag Studio-issued ops (`actor: { kind:
 * 'studio' }`) and stamp the auth lens an op ran under, at the ONE
 * emit choke-point ({@link SandboxImpl.emitEvent}).
 *
 * The contract under test (types.ts):
 *   - events emitted synchronously inside the window get the ambient
 *     fields as defaults;
 *   - fields the event or an explicit per-emit override carries win;
 *   - the window restores on exit (including on throw) and nests
 *     (innermost wins per field);
 *   - DEFERRED emissions (microtask listener deliveries) are outside
 *     the window — a listener re-eval must not inherit the actor of
 *     whoever's write happened to trigger it.
 */
import { describe, it, expect } from 'bun:test';
import { initializeSandbox } from 'pyric/sandbox';
import { bindOperationContext, getInternalEnv } from 'pyric/sandbox/internal';
import type { SandboxEvent } from 'pyric/sandbox';
import { getFirestore, collection, doc, onSnapshot, setDoc } from 'pyric/firestore';

const RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{db}/documents {
    match /notes/{id} {
      allow read, write: if true;
    }
  }
}`;

function makeSandbox() {
  const sandbox = initializeSandbox();
  const env = getInternalEnv(sandbox);
  env.seed({ rules: RULES });
  return { sandbox, env };
}

describe('sandbox.runWithProvenance', () => {
  it('stamps ambient actor on events emitted synchronously in the window', () => {
    const { sandbox, env } = makeSandbox();
    const events: SandboxEvent[] = [];
    sandbox.onEvent((e) => events.push(e));

    sandbox.runWithProvenance!({ actor: { kind: 'studio' } }, () => {
      env.execute({ method: 'set', path: 'notes/n1', auth: null, data: { body: 'hi' } });
    });

    expect(events.length).toBeGreaterThan(0);
    for (const e of events) {
      expect(e.actor).toEqual({ kind: 'studio' });
      // Unnamed fields still get the global defaults.
      expect(e.authLens).toEqual({ mode: 'app-session' });
    }
  });

  it('stamps ambient authLens alongside actor', () => {
    const { sandbox, env } = makeSandbox();
    const events: SandboxEvent[] = [];
    sandbox.onEvent((e) => events.push(e));

    sandbox.runWithProvenance!(
      { actor: { kind: 'studio' }, authLens: { mode: 'admin' } },
      () => {
        env.execute({ method: 'get', path: 'notes/n1', auth: null });
      },
    );

    for (const e of events) {
      expect(e.actor).toEqual({ kind: 'studio' });
      expect(e.authLens).toEqual({ mode: 'admin' });
    }
  });

  it('restores the previous window on exit, including on throw', () => {
    const { sandbox, env } = makeSandbox();
    const events: SandboxEvent[] = [];
    sandbox.onEvent((e) => events.push(e));

    expect(() =>
      sandbox.runWithProvenance!({ actor: { kind: 'studio' } }, () => {
        throw new Error('boom');
      }),
    ).toThrow('boom');

    env.execute({ method: 'set', path: 'notes/n2', auth: null, data: { body: 'after' } });
    for (const e of events) {
      expect(e.actor).toEqual({ kind: 'unattributed' });
    }
  });

  it('nests: the innermost window wins per field, outer restores after', () => {
    const { sandbox, env } = makeSandbox();
    const events: SandboxEvent[] = [];
    sandbox.onEvent((e) => events.push(e));

    sandbox.runWithProvenance!(
      { actor: { kind: 'studio' }, authLens: { mode: 'admin' } },
      () => {
        sandbox.runWithProvenance!({ actor: { kind: 'agent', name: 'a1' } }, () => {
          env.execute({ method: 'set', path: 'notes/inner', auth: null, data: { v: 1 } });
        });
        env.execute({ method: 'set', path: 'notes/outer', auth: null, data: { v: 2 } });
      },
    );

    const inner = events.filter((e) => 'path' in e && (e as { path?: string }).path === 'notes/inner');
    const outer = events.filter((e) => 'path' in e && (e as { path?: string }).path === 'notes/outer');
    expect(inner.length).toBeGreaterThan(0);
    expect(outer.length).toBeGreaterThan(0);
    for (const e of inner) {
      expect(e.actor).toEqual({ kind: 'agent', name: 'a1' });
      // Inner window didn't name authLens — the outer window's value holds.
      expect(e.authLens).toEqual({ mode: 'admin' });
    }
    for (const e of outer) expect(e.actor).toEqual({ kind: 'studio' });
  });

  it('does not leak into deferred listener deliveries (microtask drains)', async () => {
    const { sandbox, env } = makeSandbox();
    const events: SandboxEvent[] = [];
    sandbox.onEvent((e) => events.push(e));

    // An app listener on the collection: its re-eval fires off-stack after
    // a write. A Studio-tagged write must not stamp the listener's events.
    const db = getFirestore(sandbox.withAuth(null));
    const unsub = onSnapshot(collection(db, 'notes'), () => {});
    await Promise.resolve(); // drain the initial delivery

    events.length = 0;
    sandbox.runWithProvenance!({ actor: { kind: 'studio' } }, () => {
      env.execute({ method: 'set', path: 'notes/n3', auth: null, data: { body: 'wake' } });
    });
    // Let the deferred delivery drain.
    await Promise.resolve();
    await Promise.resolve();

    // The write's OWN events (synchronous, user-origin) carry the tag; the
    // listener's deferred re-eval request + delivery events do not — they
    // belong to the listener's owner, not the write that woke it.
    const writeEvents = events.filter(
      (e) => (e.kind === 'request' || e.kind === 'write') &&
        (e as { origin?: string }).origin !== 'listener',
    );
    const deferred = events.filter(
      (e) =>
        e.kind === 'snapshot_delivery' ||
        (e.kind === 'request' && (e as { origin?: string }).origin === 'listener'),
    );
    expect(writeEvents.length).toBeGreaterThan(0);
    for (const e of writeEvents) expect(e.actor).toEqual({ kind: 'studio' });
    expect(deferred.length).toBeGreaterThan(0);
    for (const e of deferred) expect(e.actor).toEqual({ kind: 'unattributed' });
    unsub();
  });

  it('preserves a listener’s own provenance across initial fire, write-driven re-evals, suppressions, and detach', async () => {
    const { sandbox, env } = makeSandbox();
    const events: SandboxEvent[] = [];
    sandbox.onEvent((e) => events.push(e));

    const studioDb = getFirestore(sandbox.withAuth({ uid: 'alice' }));
    const unsub = sandbox.runWithProvenance!(
      { actor: { kind: 'studio' }, authLens: { mode: 'as', uid: 'alice' }, caller: { kind: 'studio' } },
      () => onSnapshot(collection(studioDb, 'notes'), () => {}),
    );
    await Promise.resolve();
    await Promise.resolve();

    // App write wakes the Studio listener off-stack.
    sandbox.runWithProvenance!(
      { actor: { kind: 'app' }, caller: { kind: 'page', pageId: 'tab-1' } },
      () => {
        env.execute({ method: 'set', path: 'notes/n4', auth: { uid: 'bob' }, data: { body: 'from-app' } });
      },
    );
    await Promise.resolve();
    await Promise.resolve();

    // No-op write triggers snapshot_suppressed on the Studio listener.
    env.execute({ method: 'set', path: 'notes/n4', auth: { uid: 'bob' }, data: { body: 'from-app' } });
    await Promise.resolve();
    await Promise.resolve();

    unsub();

    const listenerEvents = events.filter(
      (e) =>
        e.kind === 'listener_attach' ||
        e.kind === 'listener_detach' ||
        e.kind === 'snapshot_delivery' ||
        e.kind === 'snapshot_suppressed' ||
        (e.kind === 'request' && e.origin === 'listener'),
    );
    expect(listenerEvents.some((e) => e.kind === 'listener_attach')).toBe(true);
    expect(listenerEvents.some((e) => e.kind === 'listener_detach')).toBe(true);
    expect(listenerEvents.some((e) => e.kind === 'snapshot_delivery')).toBe(true);
    expect(listenerEvents.some((e) => e.kind === 'snapshot_suppressed')).toBe(true);
    expect(listenerEvents.some((e) => e.kind === 'request' && e.origin === 'listener')).toBe(true);

    for (const e of listenerEvents) {
      expect(e.actor).toEqual({ kind: 'studio' });
      expect(e.authLens).toEqual({ mode: 'as', uid: 'alice' });
      expect(e.caller).toEqual({ kind: 'studio' });
    }
  });

  it('stamps the caller a host names on the events of its window, and an event keeps its own', () => {
    const { sandbox, env } = makeSandbox();
    const events: SandboxEvent[] = [];
    sandbox.onEvent((e) => events.push(e));

    sandbox.runWithProvenance!({ caller: { kind: 'page', pageId: 'page-1' } }, () => {
      env.execute({ method: 'set', path: 'notes/c1', auth: null, data: { body: 'hi' } });
      (sandbox as unknown as { emitEvent(event: SandboxEvent): void }).emitEvent({
        kind: 'request', id: 'own', at: 1, evalMs: 0, method: 'get', path: 'notes/c1',
        auth: null, result: 'allow', reasons: [], caller: { kind: 'admin' },
      } as unknown as SandboxEvent);
    });

    const own = events.find((e) => e.id === 'own');
    const stamped = events.filter((e) => e.id !== 'own');
    expect(stamped.length).toBeGreaterThan(0);
    for (const e of stamped) expect(e.caller).toEqual({ kind: 'page', pageId: 'page-1' });
    expect(own?.caller).toEqual({ kind: 'admin' });
  });

  it("names an agent's operation an MCP call after an await, outside any window", async () => {
    const { sandbox } = makeSandbox();
    const events: SandboxEvent[] = [];
    sandbox.onEvent((e) => events.push(e));
    const anonymous = sandbox.withAuth(null);
    const agent = bindOperationContext(anonymous, { ...anonymous.operationContext, source: { kind: 'agent', name: 'mcp' } });

    await Promise.resolve();
    await setDoc(doc(getFirestore(agent), 'notes/agent'), { body: 'from an agent' });

    const writes = events.filter((e) => e.kind === 'request');
    expect(writes.length).toBeGreaterThan(0);
    for (const e of writes) expect(e.caller).toEqual({ kind: 'mcp' });
  });
});
