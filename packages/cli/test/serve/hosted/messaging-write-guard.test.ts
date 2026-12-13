import { describe, expect, it } from 'bun:test';
import { portWriteOf } from '../../../src/serve/hosted/own-writes.js';
import { workerSurfaceMethodEffect } from '../../../src/serve/worker/host/sandbox-tools.js';

describe('Messaging hosted write-guard classification', () => {
  it('classifies messaging.tokens and messaging.deliveries as reads', () => {
    expect(workerSurfaceMethodEffect('messaging.tokens')).toBe('read');
    expect(workerSurfaceMethodEffect('messaging.deliveries')).toBe('read');
  });

  it('does not flag messaging read tool frames as port writes for live-mode refusal', () => {
    expect(portWriteOf({ t: 'tool', id: 't-1', name: 'messaging.tokens', args: {} })).toBeNull();
    expect(
      portWriteOf({ t: 'tool', id: 't-2', name: 'messaging.deliveries', args: {} }),
    ).toBeNull();
  });
});
