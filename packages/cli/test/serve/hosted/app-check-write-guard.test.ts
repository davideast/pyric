import { describe, expect, it } from 'bun:test';
import { portWriteOf } from '../../../src/serve/hosted/own-writes.js';
import { workerSurfaceMethodEffect } from '../../../src/serve/worker/host/sandbox-tools.js';

describe('App Check hosted write-guard classification', () => {
  it('classifies app_check.clearConsumed as a write and status/tokens/consumed as reads', () => {
    expect(workerSurfaceMethodEffect('app_check.clearConsumed')).toBe('write');
    expect(workerSurfaceMethodEffect('app_check.status')).toBe('read');
    expect(workerSurfaceMethodEffect('app_check.tokens')).toBe('read');
    expect(workerSurfaceMethodEffect('app_check.consumed')).toBe('read');
  });

  it('reports app_check.clearConsumed tool frames as port writes for live-mode refusal', () => {
    expect(
      portWriteOf({ t: 'tool', id: 't-1', name: 'app_check.clearConsumed', args: { all: true } }),
    ).toBe('app_check.clearConsumed');
    expect(portWriteOf({ t: 'tool', id: 't-2', name: 'app_check.status', args: {} })).toBeNull();
    expect(portWriteOf({ t: 'tool', id: 't-3', name: 'app_check.tokens', args: {} })).toBeNull();
    expect(portWriteOf({ t: 'tool', id: 't-4', name: 'app_check.consumed', args: {} })).toBeNull();
  });
});
