import { describe, expect, test } from 'bun:test';
import { AiBroker } from '../../src/ai/broker/broker.js';
import { OpenAiEngine } from '../../src/ai/broker/openai-engine.js';

describe('AiBroker multimodal countTokens per-modality accounting', () => {
  test('counts text-only requests deterministically with a single TEXT modality entry', async () => {
    const broker = new AiBroker();
    const request = {
      systemInstruction: { parts: [{ text: 'Stay terse.' }] },
      contents: [{ role: 'user', parts: [{ text: 'Count these prompt tokens.' }] }],
    };

    const first = await broker.countTokens(request, 'models/gemini-2.5-flash');
    const second = await broker.countTokens(request, 'models/gemini-2.5-flash');
    expect(second).toEqual(first);
    expect(Object.keys(first).sort()).toEqual(['promptTokensDetails', 'totalTokens']);
    expect(first.promptTokensDetails).toEqual([
      { modality: 'TEXT', tokenCount: first.totalTokens },
    ]);
    expect(first.totalTokens).toBeGreaterThan(0);
  });

  test('attributes inlineData and fileData parts to IMAGE, VIDEO, AUDIO, and DOCUMENT modalities', async () => {
    const broker = new AiBroker();
    const request = {
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'Inspect all attachments.' },
            { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUg==' } },
            { fileData: { mimeType: 'video/mp4', fileUri: 'gs://demo-bucket/items/1.mp4' } },
            { inlineData: { mimeType: 'audio/mpeg', data: 'SUQzBAAAAAAAI1RTU0U=' } },
            { inlineData: { mimeType: 'application/pdf', data: 'JVBERi0xLjQKJcOkw7zDtsOf' } },
          ],
        },
      ],
    };

    const first = await broker.countTokens(request, 'models/gemini-2.5-flash');
    const second = await broker.countTokens(request, 'models/gemini-2.5-flash');
    expect(second).toEqual(first);

    const modalities = first.promptTokensDetails.map((entry) => entry.modality);
    expect(modalities).toEqual(['TEXT', 'IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT']);
    const summed = first.promptTokensDetails.reduce((acc, entry) => acc + entry.tokenCount, 0);
    expect(first.totalTokens).toBe(summed);
    for (const entry of first.promptTokensDetails) {
      expect(entry.tokenCount).toBeGreaterThan(0);
    }
  });

  test('reports only IMAGE modality for an image-only inlineData prompt', async () => {
    const broker = new AiBroker();
    const res = await broker.countTokens(
      {
        contents: [
          {
            role: 'user',
            parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }],
          },
        ],
      },
      'models/gemini-2.5-flash',
    );
    expect(res.promptTokensDetails).toEqual([
      { modality: 'IMAGE', tokenCount: res.totalTokens },
    ]);
    expect(res.totalTokens).toBeGreaterThan(0);
  });

  test('OpenAiEngine local countTokens uses the same per-modality accounting and rejects non-object systemInstruction', async () => {
    const engine = new OpenAiEngine({ baseUrl: 'http://127.0.0.1:11434/v1' });
    const broker = new AiBroker({ engine });
    const res = await broker.countTokens(
      {
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'Check document' },
              { fileData: { mimeType: 'application/pdf', fileUri: 'gs://demo-bucket/docs/1.pdf' } },
            ],
          },
        ],
      },
      'models/gemini-2.5-flash',
    );
    expect(res.promptTokensDetails.map((entry) => entry.modality)).toEqual(['TEXT', 'DOCUMENT']);
    expect(res.totalTokens).toBe(
      res.promptTokensDetails.reduce((acc, entry) => acc + entry.tokenCount, 0),
    );

    await expect(
      broker.countTokens(
        {
          systemInstruction: 'plain string' as unknown as { parts: Array<{ text: string }> },
          contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        },
        'models/gemini-2.5-flash',
      ),
    ).rejects.toThrow(/system_instruction/);
  });
});
