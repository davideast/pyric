import { describe, expect, it } from 'bun:test';
import { portWriteOf } from '../../../src/serve/hosted/own-writes.js';
import { workerSurfaceMethodEffect } from '../../../src/serve/worker/host/sandbox-tools.js';

describe('Crashlytics hosted write-guard classification', () => {
  it('classifies mutating crashlytics tools as writes and list/inspect as reads', () => {
    expect(workerSurfaceMethodEffect('crashlytics.clear')).toBe('write');
    expect(workerSurfaceMethodEffect('crashlytics.setCollectionEnabled')).toBe('write');
    expect(workerSurfaceMethodEffect('crashlytics.sendUnsentReports')).toBe('write');
    expect(workerSurfaceMethodEffect('crashlytics.deleteUnsentReports')).toBe('write');
    expect(workerSurfaceMethodEffect('crashlytics.setRetention')).toBe('write');
    expect(workerSurfaceMethodEffect('crashlytics.list')).toBe('read');
    expect(workerSurfaceMethodEffect('crashlytics.inspect')).toBe('read');
    expect(workerSurfaceMethodEffect('crashlytics.export')).toBe('read');
  });

  it('reports mutating crashlytics tool frames as port writes for live-mode refusal', () => {
    expect(
      portWriteOf({ t: 'tool', id: 't-1', name: 'crashlytics.clear', args: { all: true } }),
    ).toBe('crashlytics.clear');
    expect(
      portWriteOf({
        t: 'tool',
        id: 't-1b',
        name: 'crashlytics.setCollectionEnabled',
        args: { appId: 'app-1', enabled: false },
      }),
    ).toBe('crashlytics.setCollectionEnabled');
    expect(
      portWriteOf({
        t: 'tool',
        id: 't-1c',
        name: 'crashlytics.sendUnsentReports',
        args: { appId: 'app-1' },
      }),
    ).toBe('crashlytics.sendUnsentReports');
    expect(
      portWriteOf({
        t: 'tool',
        id: 't-1d',
        name: 'crashlytics.deleteUnsentReports',
        args: { appId: 'app-1' },
      }),
    ).toBe('crashlytics.deleteUnsentReports');
    expect(
      portWriteOf({
        t: 'tool',
        id: 't-1e',
        name: 'crashlytics.setRetention',
        args: { reportsCap: 512 },
      }),
    ).toBe('crashlytics.setRetention');
    expect(
      portWriteOf({ t: 'tool', id: 't-2', name: 'crashlytics.list', args: {} }),
    ).toBeNull();
    expect(
      portWriteOf({ t: 'tool', id: 't-3', name: 'crashlytics.inspect', args: { appId: 'app-1' } }),
    ).toBeNull();
    expect(
      portWriteOf({ t: 'tool', id: 't-4', name: 'crashlytics.export', args: { all: true } }),
    ).toBeNull();
  });
});
