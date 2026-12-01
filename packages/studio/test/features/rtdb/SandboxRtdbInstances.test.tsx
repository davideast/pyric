// Install JSDOM globals before importing React or RTL.
import { JSDOM } from 'jsdom';
const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
  pretendToBeVisual: true,
  url: 'http://localhost/rtdb',
});
const g = globalThis as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
g.HTMLElement = dom.window.HTMLElement;
g.Element = dom.window.Element;
g.Node = dom.window.Node;
g.Event = dom.window.Event;
g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
g.IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { normalizeRtdbPath } from '@pyric/ui/rtdb';
import type { SandboxEvent, SandboxSnapshot } from 'pyric/sandbox';
import { UNNAMED_DEFAULT_DATABASE_INSTANCE } from 'pyric/sandbox/internal';

import type { PresenceSnapshot, WorkerLivePlane } from '../../../src/clients/worker-live.js';
import { LiveRtdbViewer } from '../../../src/features/rtdb/RtdbSurface.js';
import { routeForRtdbPath } from '../../../src/features/rtdb/routed-path.js';
import { EnvironmentProvider } from '../../../src/shell/environment.js';
import { resetLiveStatusPollerForTesting } from '../../../src/shell/live-status.js';
import {
  isDefaultRtdbInstanceName,
  mergeStudioRtdbInstances,
  parseWorkerRtdbInstances,
  type WorkerRtdbInstancesMeta,
} from '../../../src/shell/rtdb-instances.js';
import { resetServeInitForTests } from '../../../src/shell/serve-init.js';

function renderViewer(live: WorkerLivePlane) {
  return render(
    <EnvironmentProvider>
      <LiveRtdbViewer live={live} />
    </EnvironmentProvider>,
  );
}

afterEach(() => {
  cleanup();
  resetLiveStatusPollerForTesting();
  resetServeInitForTests({ status: 'absent', payload: null });
  window.history.replaceState(null, '', '/rtdb');
});

interface FakeLiveController {
  live: WorkerLivePlane;
  calls: {
    getSnapshot: number;
    subscribes: Array<{ path: string; instance: string | undefined }>;
    unsubscribes: Array<{ path: string; instance: string | undefined }>;
    sets: Array<{ path: string; value: unknown; instance: string | undefined }>;
    deletes: Array<{ path: string; instance: string | undefined }>;
  };
  setWorkerRtdbMeta(meta: WorkerRtdbInstancesMeta | undefined): void;
  emitFeedEvent(): void;
  emitPresence(clientIds: string[]): void;
}

function valueAtPath(root: unknown, path: string): unknown {
  let node: unknown = root;
  for (const seg of normalizeRtdbPath(path).split('/').filter(Boolean)) {
    if (node === null || typeof node !== 'object') return null;
    node = (node as Record<string, unknown>)[seg] ?? null;
  }
  return node;
}

function createFakeWorkerLive(
  treesByKey: Record<string, unknown>,
  initialMeta?: WorkerRtdbInstancesMeta,
): FakeLiveController {
  let workerMeta = initialMeta;
  const feedSubscribers = new Set<(event: SandboxEvent) => void>();
  const presenceSubscribers = new Set<(snapshot: PresenceSnapshot) => void>();
  const calls: FakeLiveController['calls'] = {
    getSnapshot: 0,
    subscribes: [],
    unsubscribes: [],
    sets: [],
    deletes: [],
  };

  const live = {
    feed: {
      history: () => [],
      subscribe: (cb: (event: SandboxEvent) => void) => {
        feedSubscribers.add(cb);
        return () => feedSubscribers.delete(cb);
      },
    },
    subscribePresence: (cb: (snapshot: PresenceSnapshot) => void) => {
      presenceSubscribers.add(cb);
      cb({
        clients: [
          {
            clientId: 'studio-1',
            kind: 'studio',
            route: '/rtdb',
            visibility: 'visible',
            lastSeenAt: 0,
          } as PresenceSnapshot['clients'][number],
        ],
      });
      return () => presenceSubscribers.delete(cb);
    },
    instanceId: async () => 'abcd1234',
    getSnapshot: async () => {
      calls.getSnapshot += 1;
      const snap: SandboxSnapshot & { rtdbInstances?: WorkerRtdbInstancesMeta } = {
        firestore: {},
        services: {},
      };
      if (workerMeta !== undefined) {
        snap.rtdbInstances = workerMeta;
      }
      return snap;
    },
    readRtdbState: async (instance?: string) => treesByKey[instance ?? 'default'] ?? null,
    setRtdbValue: async (path: string, value: unknown, instance?: string) => {
      calls.sets.push({ path, value, instance });
    },
    updateRtdbValue: async () => {},
    deleteRtdbValue: async (path: string, instance?: string) => {
      calls.deletes.push({ path, instance });
    },
    subscribeRtdbValue: (
      path: string,
      next: (value: unknown) => void,
      _error?: (err: unknown) => void,
      instance?: string,
    ) => {
      calls.subscribes.push({ path, instance });
      next(valueAtPath(treesByKey[instance ?? 'default'] ?? null, path));
      return () => {
        calls.unsubscribes.push({ path, instance });
      };
    },
  } as unknown as WorkerLivePlane;

  return {
    live,
    calls,
    setWorkerRtdbMeta(meta) {
      workerMeta = meta;
    },
    emitFeedEvent() {
      const ev = { kind: 'session_boundary' } as unknown as SandboxEvent;
      for (const cb of [...feedSubscribers]) cb(ev);
    },
    emitPresence(clientIds) {
      const snapshot: PresenceSnapshot = {
        clients: clientIds.map(
          (clientId) =>
            ({
              clientId,
              kind: 'app',
              route: '/',
              visibility: 'visible',
              lastSeenAt: Date.now(),
            }) as PresenceSnapshot['clients'][number],
        ),
      };
      for (const cb of [...presenceSubscribers]) cb(snapshot);
    },
  };
}

function pillLabels(container: HTMLElement): string[] {
  return [...container.querySelectorAll('[data-rtdb-instance]')].map(
    (el) => el.getAttribute('data-rtdb-instance') ?? '',
  );
}

describe('mergeStudioRtdbInstances and helpers', () => {
  it('merges init.json and worker catalogs, filters unnamed/default/legacy aliases, and sorts numerically', () => {
    const merged = mergeStudioRtdbInstances(
      {
        defaultInstance: UNNAMED_DEFAULT_DATABASE_INSTANCE,
        rules: {
          [UNNAMED_DEFAULT_DATABASE_INSTANCE]: { rules: {} },
          'demo-app': { rules: {} },
          'demo-app-default-rtdb': { rules: {} },
          'demo-app-shard-10': { rules: {} },
          'demo-app-shard-2': { rules: {} },
        },
      },
      {
        defaultInstance: 'demo-app-default-rtdb',
        projectId: 'demo-app',
        named: ['demo-app-shard-1', 'demo-app-shard-2'],
      },
      'sandbox',
    );

    expect(merged.defaultInstance).toBe('demo-app-default-rtdb');
    expect(merged.hasNamedInstances).toBe(true);
    expect(merged.instances).toEqual([
      {
        id: 'demo-app-default-rtdb',
        label: 'demo-app-default-rtdb',
        selector: undefined,
        isDefault: true,
      },
      { id: 'demo-app-shard-1', label: 'demo-app-shard-1', selector: 'demo-app-shard-1', isDefault: false },
      { id: 'demo-app-shard-2', label: 'demo-app-shard-2', selector: 'demo-app-shard-2', isDefault: false },
      { id: 'demo-app-shard-10', label: 'demo-app-shard-10', selector: 'demo-app-shard-10', isDefault: false },
    ]);
    expect(isDefaultRtdbInstanceName('demo-app', 'demo-app-default-rtdb', 'demo-app')).toBe(true);
    expect(isDefaultRtdbInstanceName('demo-app-default-rtdb', 'demo-app-default-rtdb', 'demo-app')).toBe(true);
    expect(isDefaultRtdbInstanceName('demo-app-shard-1', 'demo-app-default-rtdb', 'demo-app')).toBe(false);
    expect(parseWorkerRtdbInstances({ rtdbInstances: { defaultInstance: UNNAMED_DEFAULT_DATABASE_INSTANCE, named: [] } })).toEqual({ named: [] });
    expect(routeForRtdbPath('/items')).toEqual({ tab: 'rtdb', rest: ['items'] });
    expect(routeForRtdbPath('/items', 'demo-app-shard-00')).toEqual({
      tab: 'rtdb',
      rest: ['items'],
      query: { instance: 'demo-app-shard-00' },
    });
  });
});

describe('LiveRtdbViewer sandbox instance switcher', () => {
  it('hides the instance bar for single-instance sandboxes', async () => {
    resetServeInitForTests({ status: 'absent', payload: null });
    const fake = createFakeWorkerLive({
      default: { items: { 'item-0': { source: 'default' } } },
    });

    const view = renderViewer(fake.live);
    await waitFor(() => expect(view.container.textContent).toContain('items'));
    expect(view.container.querySelector('[data-rtdb-instance-bar]')).toBeNull();
    expect(fake.calls.subscribes).toEqual([{ path: '/', instance: undefined }]);
  });

  it('lists configured instances, switches subscriptions, preserves ?instance= on navigation, and routes edits', async () => {
    resetServeInitForTests({
      status: 'ready',
      payload: {
        databaseInstances: {
          defaultInstance: 'demo-app-default-rtdb',
          projectId: 'demo-app',
          rules: {
            'demo-app-default-rtdb': { rules: { '.read': true, '.write': true } },
            'demo-app-shard-00': { rules: { '.read': true, '.write': true } },
            'demo-app-shard-01': { rules: { '.read': true, '.write': true } },
          },
        },
      },
    });
    const fake = createFakeWorkerLive({
      default: { items: { 'item-0': { source: 'default' } } },
      'demo-app-shard-00': { items: { 'item-1': { source: 'shard-00' } } },
      'demo-app-shard-01': { flags: { enabled: true } },
    });

    const view = renderViewer(fake.live);
    await waitFor(() => expect(view.container.querySelector('[data-rtdb-instance-bar]')).not.toBeNull());
    expect(pillLabels(view.container)).toEqual([
      'demo-app-default-rtdb',
      'demo-app-shard-00',
      'demo-app-shard-01',
    ]);
    const defaultPill = view.container.querySelector('[data-rtdb-instance="demo-app-default-rtdb"]')!;
    expect(defaultPill.getAttribute('aria-selected')).toBe('true');
    expect(defaultPill.textContent).toContain('default');
    expect(window.location.search).toBe('');

    // Switch to demo-app-shard-00.
    fireEvent.click(view.container.querySelector('[data-rtdb-instance="demo-app-shard-00"]')!);
    expect(window.location.pathname + window.location.search).toBe('/rtdb?instance=demo-app-shard-00');
    await waitFor(() =>
      expect(
        view.container.querySelector('[data-rtdb-instance="demo-app-shard-00"]')?.getAttribute('aria-selected'),
      ).toBe('true'),
    );
    expect(fake.calls.unsubscribes).toContainEqual({ path: '/', instance: undefined });
    expect(fake.calls.subscribes).toContainEqual({ path: '/', instance: 'demo-app-shard-00' });

    // Navigating into `items` keeps `?instance=demo-app-shard-00` in the URL and shows `item-1`.
    const itemsKey = [...view.container.querySelectorAll('[data-rtdb-key]')].find(
      (el) => el.textContent === 'items',
    )!;
    fireEvent.click(itemsKey);
    expect(window.location.pathname + window.location.search).toBe(
      '/rtdb/items?instance=demo-app-shard-00',
    );
    await waitFor(() => expect(view.container.textContent).toContain('item-1'));
    expect(view.container.textContent).not.toContain('item-0');

    // Trigger inline delete on `item-1` and verify `instance` forwards to deleteRtdbValue.
    const item1Row = [...view.container.querySelectorAll('[data-rtdb-row]')].find((el) =>
      el.textContent?.includes('item-1'),
    )!;
    fireEvent.click(item1Row.querySelector('[data-rtdb-action-delete]')!);
    fireEvent.click(item1Row.querySelector('[data-rtdb-confirm-yes]')!);
    await waitFor(() =>
      expect(fake.calls.deletes).toContainEqual({
        path: '/items/item-1',
        instance: 'demo-app-shard-00',
      }),
    );

    // Trigger inline edit via add child on focused `/items` and verify `instance` forwards to setRtdbValue.
    const rootRow = view.container.querySelector('[data-rtdb-view-root] > [data-rtdb-row]')!;
    fireEvent.click(rootRow.querySelector('[data-rtdb-action-add]')!);
    fireEvent.change(view.container.querySelector('[data-rtdb-editor-key]')!, {
      target: { value: 'item-2' },
    });
    fireEvent.change(view.container.querySelector('[data-rtdb-editor-value]')!, {
      target: { value: 'hello' },
    });
    fireEvent.click(view.container.querySelector('[data-rtdb-editor-save]')!);
    await waitFor(() =>
      expect(fake.calls.sets).toContainEqual({
        path: '/items/item-2',
        value: 'hello',
        instance: 'demo-app-shard-00',
      }),
    );

    // Switching back to the default instance resets path to `/` and omits `?instance=`.
    fireEvent.click(view.container.querySelector('[data-rtdb-instance="demo-app-default-rtdb"]')!);
    expect(window.location.pathname + window.location.search).toBe('/rtdb');
    await waitFor(() =>
      expect(
        view.container.querySelector('[data-rtdb-instance="demo-app-default-rtdb"]')?.getAttribute('aria-selected'),
      ).toBe('true'),
    );
  });

  it('discovers lazily resolved instances from worker snapshot updates without polling on unchanged presence heartbeats', async () => {
    resetServeInitForTests({
      status: 'ready',
      payload: {
        databaseInstances: {
          defaultInstance: UNNAMED_DEFAULT_DATABASE_INSTANCE,
          rules: {},
        },
      },
    });
    const fake = createFakeWorkerLive({
      default: { items: { 'item-0': true } },
      'demo-app-shard-00': { items: { 'item-1': true } },
    });

    const view = renderViewer(fake.live);
    await waitFor(() => expect(fake.calls.getSnapshot).toBe(1));
    expect(view.container.querySelector('[data-rtdb-instance-bar]')).toBeNull();

    // Unchanged presence heartbeat must not trigger another getSnapshot call.
    act(() => fake.emitPresence(['studio-1']));
    expect(fake.calls.getSnapshot).toBe(1);

    // An app connects and resolves pending targets lazily.
    fake.setWorkerRtdbMeta({
      defaultInstance: 'demo-app-default-rtdb',
      projectId: 'demo-app',
      named: ['demo-app-shard-00'],
    });
    act(() => fake.emitPresence(['studio-1', 'app-1']));

    await waitFor(() =>
      expect(pillLabels(view.container)).toEqual(['demo-app-default-rtdb', 'demo-app-shard-00']),
    );
    expect(fake.calls.getSnapshot).toBe(2);

    // Runtime shard written later appears on feed update.
    fake.setWorkerRtdbMeta({
      defaultInstance: 'demo-app-default-rtdb',
      projectId: 'demo-app',
      named: ['demo-app-shard-00', 'demo-app-runtime'],
    });
    act(() => fake.emitFeedEvent());

    await waitFor(() =>
      expect(pillLabels(view.container)).toEqual([
        'demo-app-default-rtdb',
        'demo-app-runtime',
        'demo-app-shard-00',
      ]),
    );
  });

  it('honors deep links for named, undeclared, and default-alias instances plus browser popstate', async () => {
    resetServeInitForTests({
      status: 'ready',
      payload: {
        databaseInstances: {
          defaultInstance: 'demo-app-default-rtdb',
          projectId: 'demo-app',
          rules: {
            'demo-app-default-rtdb': null,
            'demo-app-shard-00': null,
          },
        },
      },
    });
    window.history.replaceState(null, '', '/rtdb/items?instance=custom-shard');
    const fake = createFakeWorkerLive({
      default: { items: { 'item-0': 'main' } },
      'custom-shard': { items: { custom: 'yes' } },
      'demo-app-shard-00': { items: { 'item-1': 'shard' } },
    });

    const view = renderViewer(fake.live);
    await waitFor(() => expect(view.container.textContent).toContain('custom'));
    expect(pillLabels(view.container)).toEqual([
      'demo-app-default-rtdb',
      'demo-app-shard-00',
      'custom-shard',
    ]);
    expect(
      view.container.querySelector('[data-rtdb-instance="custom-shard"]')?.getAttribute('aria-selected'),
    ).toBe('true');

    // Deep link naming the default instance explicitly resolves to the default selection.
    act(() => {
      window.history.replaceState(null, '', '/rtdb/items?instance=demo-app-default-rtdb');
      window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
    });
    await waitFor(() => expect(view.container.textContent).toContain('item-0'));
    expect(
      view.container.querySelector('[data-rtdb-instance="demo-app-default-rtdb"]')?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(fake.calls.subscribes.at(-1)).toEqual({ path: '/items', instance: undefined });
  });
});
