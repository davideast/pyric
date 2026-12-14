import { describe, expect, it } from 'bun:test';
import type { SandboxEvent } from 'pyric/sandbox';
import { toActivityRow } from '../home/activity.js';
import { digestFromEvents, phraseDigest } from '../action-center/reducer.js';

describe('Crashlytics Studio activity and digest formatting', () => {
  it('formats error_recorded (fatal and non-fatal) with app deep-link query', () => {
    const fatalEvent: SandboxEvent = {
      kind: 'service_mutation',
      id: 'ev-1',
      at: 1000,
      service: 'crashlytics',
      op: 'error_recorded',
      path: '1:100:web:abc',
      auth: null,
      detail: {
        name: 'TypeError',
        message: 'cannot read x',
        fatal: true,
      },
    };
    const row = toActivityRow(fatalEvent);
    expect(row?.summary).toBe('fatal TypeError: cannot read x');
    expect(row?.target).toEqual({
      tab: 'crashlytics',
      query: { app: '1:100:web:abc' },
    });

    const nonFatal: SandboxEvent = {
      ...fatalEvent,
      id: 'ev-2',
      detail: { name: 'RangeError', message: 'bad index', fatal: false },
    };
    expect(toActivityRow(nonFatal)?.summary).toBe('error RangeError: bad index');
  });

  it('formats collection toggle and unsent queue control events with app deep-links', () => {
    expect(
      toActivityRow({
        kind: 'service_mutation',
        id: 'ev-toggle',
        at: 2000,
        service: 'crashlytics',
        op: 'collection_enabled_changed',
        path: 'app-1',
        auth: null,
        detail: { enabled: false },
      }),
    ).toMatchObject({
      summary: 'crashlytics collection disabled (app-1)',
      target: { tab: 'crashlytics', query: { app: 'app-1' } },
    });

    expect(
      toActivityRow({
        kind: 'service_mutation',
        id: 'ev-send',
        at: 2100,
        service: 'crashlytics',
        op: 'unsent_reports_sent',
        path: 'app-1',
        auth: null,
        detail: { sentCount: 3 },
      }),
    ).toMatchObject({
      summary: 'crashlytics sent 3 unsent report(s) (app-1)',
      target: { tab: 'crashlytics', query: { app: 'app-1' } },
    });

    expect(
      toActivityRow({
        kind: 'service_mutation',
        id: 'ev-drop',
        at: 2200,
        service: 'crashlytics',
        op: 'unsent_reports_deleted',
        path: 'app-1',
        auth: null,
        detail: { deletedCount: 2 },
      }),
    ).toMatchObject({
      summary: 'crashlytics deleted 2 unsent report(s) (app-1)',
      target: { tab: 'crashlytics', query: { app: 'app-1' } },
    });
  });

  it('folds crashlytics mutations into Action Center digest rows', () => {
    const events: SandboxEvent[] = [
      {
        kind: 'service_mutation',
        id: 'ev-1',
        at: 1000,
        service: 'crashlytics',
        op: 'error_recorded',
        path: 'app-1',
        auth: null,
      },
      {
        kind: 'service_mutation',
        id: 'ev-2',
        at: 1100,
        service: 'crashlytics',
        op: 'app_cleared',
        path: 'app-1',
        auth: null,
        actor: { kind: 'studio' },
      },
    ];
    const items = digestFromEvents(events);
    expect(items).toHaveLength(2);
    expect(phraseDigest(items[0]!)).toBe('crashlytics cleared for app-1');
    expect(phraseDigest(items[1]!)).toBe('crashlytics event added for app-1');
  });
});
