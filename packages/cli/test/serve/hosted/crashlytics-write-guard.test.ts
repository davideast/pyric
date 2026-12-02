import { describe, expect, it } from 'bun:test';
import { portWriteOf } from '../../../src/serve/hosted/own-writes.js';
import { workerSurfaceMethodEffect } from '../../../src/serve/worker/host/sandbox-tools.js';

describe('Crashlytics hosted write-guard classification', () => {
  it('classifies crashlytics.clear as a write and list/inspect as reads', () => {
    expect(workerSurfaceMethodEffect('crashlytics.clear')).toBe('write');
    expect(workerSurfaceMethodEffect('crashlytics.list')).toBe('read');
    expect(workerSurfaceMethodEffect('crashlytics.inspect')).toBe('read');
  });

  it('reports crashlytics.clear tool frames as port writes for live-mode refusal', () => {
    expect(
      portWriteOf({ t: 'tool', id: 't-1', name: 'crashlytics.clear', args: { all: true } }),
    ).toBe('crashlytics.clear');
    expect(
      portWriteOf({ t: 'tool', id: 't-2', name: 'crashlytics.list', args: {} }),
    ).toBeNull();
    expect(
      portWriteOf({ t: 'tool', id: 't-3', name: 'crashlytics.inspect', args: { appId: 'app-1' } }),
    ).toBeNull();
  });
});
