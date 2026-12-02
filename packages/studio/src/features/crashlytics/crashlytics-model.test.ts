import { describe, expect, it } from 'bun:test';
import type { CrashlyticsReport } from './crashlytics-client.js';
import {
  FILTER_BAR_THRESHOLD,
  customKeysEqual,
  formatAppShortLabel,
  formatClearSummary,
  groupReportsBySignature,
  hasRealStack,
  keyLogEntries,
  matchesLogQuery,
  matchesReportQuery,
} from './crashlytics-model.js';

function makeReport(overrides: Partial<CrashlyticsReport> = {}): CrashlyticsReport {
  return {
    reportId: 'crash-1',
    appId: '1:100000:web:app-a',
    name: 'TypeError',
    message: 'Cannot read properties of undefined',
    stack: 'TypeError: boom\n    at app.ts:10:2',
    code: null,
    cause: null,
    fatal: true,
    attributes: {},
    customKeys: {},
    userId: null,
    breadcrumbs: [],
    timestampMs: 1_700_000_000_000,
    appVersion: '1.0.0',
    region: 'us-central1',
    sdkPlatform: 'web',
    flushed: true,
    ...overrides,
  };
}

describe('crashlytics-model', () => {
  it('treats null, blank, and upstream placeholder stacks as absent', () => {
    expect(hasRealStack(null)).toBe(false);
    expect(hasRealStack(undefined)).toBe(false);
    expect(hasRealStack('   ')).toBe(false);
    expect(hasRealStack('No stack trace available')).toBe(false);
    expect(hasRealStack('  no stack trace available  ')).toBe(false);
    expect(hasRealStack('Error: fail\n    at main.ts:1:1')).toBe(true);
  });

  it('shortens four-segment Firebase app IDs while keeping custom IDs intact', () => {
    expect(formatAppShortLabel('1:100000000000:ios:spaces-ios-4c1b')).toBe('ios · spaces-ios-4c1b');
    expect(formatAppShortLabel('custom-app-id')).toBe('custom-app-id');
  });

  it('groups duplicate reports under a stable signature key and preserves occurrence list', () => {
    const older = makeReport({ reportId: 'crash-1', timestampMs: 1000 });
    const middle = makeReport({ reportId: 'crash-2', timestampMs: 2000 });
    const newer = makeReport({ reportId: 'crash-3', timestampMs: 3000 });
    const other = makeReport({ reportId: 'crash-4', name: 'RangeError', timestampMs: 2500 });

    const before = groupReportsBySignature([middle, older]);
    const after = groupReportsBySignature([newer, other, middle, older]);

    expect(before).toHaveLength(1);
    expect(before[0]!.count).toBe(2);
    expect(before[0]!.occurrences.map((o) => o.reportId)).toEqual(['crash-2', 'crash-1']);
    expect(before[0]!.firstTimestampMs).toBe(1000);
    expect(after).toHaveLength(2);
    expect(after[0]!.count).toBe(3);
    expect(after[0]!.occurrences.map((o) => o.reportId)).toEqual(['crash-3', 'crash-2', 'crash-1']);
    expect(after[0]!.key).toBe(before[0]!.key);
    expect(after[0]!.firstTimestampMs).toBe(1000);
    expect(after[0]!.latestTimestampMs).toBe(3000);
  });

  it('matches nested attribute values via JSON without matching [object Object]', () => {
    const report = makeReport({
      attributes: {
        gateway: { provider: 'stripe', status: 503 } as unknown as string,
      },
    });
    expect(matchesReportQuery(report, 'stripe')).toBe(true);
    expect(matchesReportQuery(report, '503')).toBe(true);
    expect(matchesReportQuery(report, 'object')).toBe(false);

    const logEntry = {
      message: 'request failed',
      timestampMs: 1000,
      attributes: { meta: { region: 'eu-west' } as unknown as string },
    };
    expect(matchesLogQuery(logEntry, 'eu-west')).toBe(true);
    expect(matchesLogQuery(logEntry, 'object')).toBe(false);
  });

  it('compares custom key snapshots, deduplicates log keys, exposes filter threshold, and formats clear summaries', () => {
    expect(FILTER_BAR_THRESHOLD).toBe(8);
    expect(customKeysEqual({ a: 1, b: 'x' }, { b: 'x', a: 1 })).toBe(true);
    expect(customKeysEqual({ a: 1 }, { a: 2 })).toBe(false);

    const keyed = keyLogEntries([
      { message: 'dup', timestampMs: 10 },
      { message: 'dup', timestampMs: 10 },
    ]);
    expect(keyed[0]!.key).not.toBe(keyed[1]!.key);

    expect(
      formatClearSummary(
        { appIds: ['1:100000:web:app-a'], clearedReports: 1, clearedUnsentReports: 2, clearedLogs: 0 },
        'all',
      ),
    ).toBe('Removed 1 report, 2 unsent reports, 0 logs.');
    expect(
      formatClearSummary(
        { appIds: ['1:100000:web:app-a'], clearedReports: 0, clearedUnsentReports: 0, clearedLogs: 3 },
        'logs',
      ),
    ).toBe('Removed 3 logs.');
  });
});
