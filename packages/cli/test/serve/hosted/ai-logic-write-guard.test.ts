import { describe, expect, it } from 'bun:test';
import { portWriteOf } from '../../../src/serve/hosted/own-writes.js';
import { workerSurfaceMethodEffect } from '../../../src/serve/worker/host/sandbox-tools.js';

describe('AI Logic hosted write-guard classification', () => {
  it('classifies ai_logic.status and scripts as reads and script/clearScripts as writes', () => {
    expect(workerSurfaceMethodEffect('ai_logic.status')).toBe('read');
    expect(workerSurfaceMethodEffect('ai_logic.scripts')).toBe('read');
    expect(workerSurfaceMethodEffect('ai_logic.script')).toBe('write');
    expect(workerSurfaceMethodEffect('ai_logic.clearScripts')).toBe('write');
  });

  it('reports ai_logic write tool frames as port writes for live-mode refusal', () => {
    expect(
      portWriteOf({ t: 'tool', id: 't-1', name: 'ai_logic.status', args: {} }),
    ).toBeNull();
    expect(
      portWriteOf({ t: 'tool', id: 't-2', name: 'ai_logic.scripts', args: {} }),
    ).toBeNull();
    expect(
      portWriteOf({
        t: 'tool',
        id: 't-3',
        name: 'ai_logic.script',
        args: { match: {}, response: { type: 'text', payload: 'ok' } },
      }),
    ).toBe('ai_logic.script');
    expect(
      portWriteOf({ t: 'tool', id: 't-4', name: 'ai_logic.clearScripts', args: {} }),
    ).toBe('ai_logic.clearScripts');
  });
});
