import { describe, expect, it } from 'bun:test';
import { valueForSchema } from '../../src/ai/broker/scripted-engine.js';

describe('valueForSchema structured JSON synthesis', () => {
  it('orders synthesized object keys by propertyOrdering before remaining keys', () => {
    const schema = {
      type: 'OBJECT',
      properties: {
        zeta: { type: 'STRING' },
        alpha: { type: 'INTEGER' },
        beta: { type: 'BOOLEAN' },
        extra: { type: 'STRING', enum: ['FIRST', 'SECOND'] },
      },
      required: ['zeta', 'alpha', 'beta'],
      propertyOrdering: ['beta', 'alpha', 'zeta'],
    };

    const sample = valueForSchema(schema) as Record<string, unknown>;
    expect(Object.keys(sample)).toEqual(['beta', 'alpha', 'zeta', 'extra']);
    expect(sample).toEqual({
      beta: true,
      alpha: 1,
      zeta: 'pyric',
      extra: 'FIRST',
    });
  });

  it('synthesizes anyOf unions from the first declared branch', () => {
    const schema = {
      anyOf: [
        { type: 'STRING', enum: ['ACTIVE', 'ARCHIVED'] },
        { type: 'INTEGER' },
      ],
    };

    expect(valueForSchema(schema)).toBe('ACTIVE');
  });
});
