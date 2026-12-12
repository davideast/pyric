import { describe, expect, it } from 'bun:test';
import { geminiToOpenAIRequest, normalizeSchema } from '../../src/ai/broker/openai-wire-translation.js';
import { ScriptedEngine, valueForSchema } from '../../src/ai/broker/scripted-engine.js';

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

  it('handles JSON Schema nullable type arrays, numeric bounds, and array minItems/maxItems', () => {
    const jsonSchema = {
      type: 'object',
      properties: {
        label: { type: ['string', 'null'] },
        status: { type: ['string', 'null'], enum: ['ready', 'pending', null] },
        zip: { type: ['integer', 'null'], minimum: 10000, maximum: 99999 },
        ratio: { type: 'number', minimum: 0.2, maximum: 0.5 },
        tags: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 4 },
        emptyList: { type: 'array', items: { type: 'string' }, maxItems: 0 },
      },
      required: ['ratio', 'tags', 'emptyList'],
      additionalProperties: false,
    };

    expect(valueForSchema(jsonSchema)).toEqual({
      label: 'pyric',
      status: 'ready',
      zip: 10000,
      ratio: 0.5,
      tags: ['pyric', 'pyric'],
      emptyList: [],
    });
  });

  it('synthesizes structured JSON from responseJsonSchema when responseSchema is absent', async () => {
    const engine = new ScriptedEngine();
    const res = await engine.generateContent(
      {
        contents: [{ role: 'user', parts: [{ text: 'Emit item summary' }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          responseJsonSchema: {
            type: 'object',
            properties: {
              itemId: { type: 'string' },
              rank: { type: 'integer', minimum: 5, maximum: 10 },
            },
            required: ['itemId', 'rank'],
          },
        },
      },
      'models/gemini-2.5-flash',
    );
    const rawText = res.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    expect(JSON.parse(rawText)).toEqual({ itemId: 'pyric', rank: 5 });
  });

  it('normalizes nested anyOf sub-schemas and responseJsonSchema for OpenAI wire translation', () => {
    const normalized = normalizeSchema({
      type: 'OBJECT',
      nullable: false,
      properties: {
        flexibleId: {
          anyOf: [
            { type: 'INTEGER', nullable: false },
            { type: 'STRING', nullable: true },
          ],
        },
      },
    });
    expect(normalized).toEqual({
      type: 'object',
      properties: {
        flexibleId: {
          anyOf: [{ type: 'integer' }, { type: 'string' }],
        },
      },
    });

    const openAiReq = geminiToOpenAIRequest(
      'local-model',
      {
        contents: [{ role: 'user', parts: [{ text: 'Return JSON' }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          responseJsonSchema: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
          },
        },
      },
      false,
    );
    expect(openAiReq.response_format).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'response',
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
        },
        strict: true,
      },
    });
  });
});
