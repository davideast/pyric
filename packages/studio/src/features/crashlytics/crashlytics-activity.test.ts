import { describe, expect, it } from 'bun:test';
import type { SandboxEvent } from 'pyric/sandbox';
import { toActivityRow } from '../home/activity.js';
import { digestFromEvents, phraseDigest } from '../action-center/reducer.js';
import {
  crashlyticsExportFilename,
  prependUniqueReports,
  type CrashlyticsReport,
} from './crashlytics-client.js';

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

  it('formats collection toggle, unsent controls, and retention update events', () => {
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

    expect(
      toActivityRow({
        kind: 'service_mutation',
        id: 'ev-retention',
        at: 2300,
        service: 'crashlytics',
        op: 'retention_updated',
        path: '*',
        auth: null,
        detail: { reportsCap: 512, logsCap: 512 },
      }),
    ).toMatchObject({
      summary: 'crashlytics retention cap updated (512 reports, 512 logs)',
      target: { tab: 'crashlytics' },
    });
  });

  it('deduplicates prepended older report pages and sanitizes export filenames', () => {
    const makeReport = (id: string): CrashlyticsReport => ({
      reportId: id,
      appId: 'app-1',
      name: 'Error',
      message: id,
      stack: null,
      code: null,
      cause: null,
      fatal: false,
      attributes: {},
      customKeys: {},
      userId: null,
      breadcrumbs: [],
      timestampMs: 1000,
      appVersion: null,
      region: null,
      sdkPlatform: 'web',
      flushed: true,
    });
    const merged = prependUniqueReports(
      [makeReport('crash-1'), makeReport('crash-2'), makeReport('crash-3')],
      [makeReport('crash-3'), makeReport('crash-4')],
    );
    expect(merged.map((r) => r.reportId)).toEqual(['crash-1', 'crash-2', 'crash-3', 'crash-4']);
    expect(crashlyticsExportFilename('1:100:web:abc/def')).toBe(
      'crashlytics-1-100-web-abc-def.json',
    );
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
