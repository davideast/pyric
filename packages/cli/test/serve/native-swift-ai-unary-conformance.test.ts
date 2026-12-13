import { describe, expect, test } from 'bun:test';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  connectLiveSwiftAiClient,
  readHttpJsonBody,
  startLiveSwiftAiBridgeHost,
} from './native-swift-ai-live-host-fixture.ts';

const PNG_HEADER_BASE64 = 'iVBORw0KGgo=';

async function startLoopbackServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>) => void,
) {
  const server = createServer(async (req, res) => {
    const body = await readHttpJsonBody(req);
    handler(req, res, body);
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

describe('native Swift AI unary generation, thinking, countTokens, and multimodal attribution over live HostedRuntime', () => {
  test('preserves full GenerationConfig, SafetySetting, roleless systemInstruction, and multi-turn ModelContent over live host', async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const receivedPaths: string[] = [];
    const geminiStub = await startLoopbackServer((req, res, body) => {
      receivedPaths.push(req.url ?? '');
      receivedBodies.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [
            {
              index: 0,
              finishReason: 'STOP',
              content: { role: 'model', parts: [{ text: 'Upstream unary config ok' }] },
            },
          ],
          usageMetadata: {
            promptTokenCount: 12,
            candidatesTokenCount: 4,
            totalTokenCount: 16,
            promptTokensDetails: [{ modality: 'TEXT', tokenCount: 12 }],
          },
        }),
      );
    });

    const geminiHost = await startLiveSwiftAiBridgeHost({ includeDefaultScript: false });
    const geminiClient = await connectLiveSwiftAiClient(geminiHost.bridgeUrl, 'swift-ai-unary-config-gemini');
    const scriptedHost = await startLiveSwiftAiBridgeHost();
    const scriptedClient = await connectLiveSwiftAiClient(scriptedHost.bridgeUrl, 'swift-ai-unary-config-scripted');

    try {
      const geminiJwt = await geminiClient.mintStandardAppCheckToken();
      const unaryRequest = {
        contents: [
          { role: 'user', parts: [{ text: 'First turn: ' }, { text: 'items/1' }] },
          { role: 'model', parts: [{ text: 'Acknowledged items/1.' }] },
          { role: 'user', parts: [{ text: 'LIVE_UNARY_CONFIG_MULTITURN' }] },
        ],
        generationConfig: {
          temperature: 0.25,
          topP: 0.9,
          topK: 20,
          candidateCount: 1,
          maxOutputTokens: 256,
          presencePenalty: 0.1,
          frequencyPenalty: 0.2,
          stopSequences: ['END_TOKEN'],
          responseModalities: ['TEXT'],
        },
        safetySettings: [
          { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE', method: 'SEVERITY' },
          { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH', method: 'PROBABILITY' },
        ],
        systemInstruction: {
          parts: [{ text: 'Respond in one short sentence.' }],
        },
      };

      const geminiRes = await geminiClient.sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: unaryRequest,
        engine: { kind: 'gemini', baseUrl: geminiStub.baseUrl, apiKey: 'swift-unary-gemini-key' },
        appCheck: { token: geminiJwt },
        appCheckToken: geminiJwt,
      });
      expect(geminiRes.ok).toBe(true);
      expect(receivedPaths).toEqual([
        '/v1beta/models/gemini-2.5-flash:generateContent?key=swift-unary-gemini-key',
      ]);
      const forwarded = receivedBodies[0];
      expect(forwarded?.generationConfig).toEqual(unaryRequest.generationConfig);
      expect(forwarded?.safetySettings).toEqual(unaryRequest.safetySettings);
      expect(forwarded?.systemInstruction).toEqual(unaryRequest.systemInstruction);
      expect('role' in ((forwarded?.systemInstruction as Record<string, unknown>) ?? {})).toBe(false);
      expect(forwarded?.contents).toEqual(unaryRequest.contents);

      const scriptedJwt = await scriptedClient.mintStandardAppCheckToken();
      const scriptedRes = await scriptedClient.sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: unaryRequest,
        appCheck: { token: scriptedJwt },
        appCheckToken: scriptedJwt,
      });
      expect(scriptedRes.ok).toBe(true);
      if (scriptedRes.ok) {
        const val = scriptedRes.value as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        expect(val.candidates?.[0]?.content?.parts?.[0]?.text).toBe('Unary multi-turn config ok');
      }

      const invalidRoleRes = await scriptedClient.sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: { contents: [{ role: 'system', parts: [{ text: 'Should fail' }] }] },
        appCheck: { token: scriptedJwt },
        appCheckToken: scriptedJwt,
      });
      expect(invalidRoleRes.ok).toBe(false);
      if (!invalidRoleRes.ok) {
        expect(invalidRoleRes.error.code).toBe('ai/INVALID_ARGUMENT');
      }
    } finally {
      await geminiClient.close();
      await scriptedClient.close();
      await geminiHost.close();
      await scriptedHost.close();
      await geminiStub.close();
    }
  });

  test('delivers thought parts separated from text, ThinkingConfig variants, and full UsageMetadata with ModalityTokenCount details', async () => {
    const receivedOpenAiBodies: Array<Record<string, unknown>> = [];
    const openAiStub = await startLoopbackServer((_req, res, body) => {
      receivedOpenAiBodies.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-thinking-1',
          model: 'local-reasoning-model',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                reasoning_content: 'OpenAI upstream reasoning trace',
                content: 'OpenAI final answer',
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
        }),
      );
    });

    const scriptedHost = await startLiveSwiftAiBridgeHost();
    const scriptedClient = await connectLiveSwiftAiClient(scriptedHost.bridgeUrl, 'swift-ai-thinking-scripted');
    const openAiHost = await startLiveSwiftAiBridgeHost({ includeDefaultScript: false });
    const openAiClient = await connectLiveSwiftAiClient(openAiHost.bridgeUrl, 'swift-ai-thinking-openai');

    try {
      const jwt = await scriptedClient.mintStandardAppCheckToken();

      const budgetRes = await scriptedClient.sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: {
          contents: [{ role: 'user', parts: [{ text: 'LIVE_THINKING_MULTI_USAGE' }] }],
          generationConfig: { thinkingConfig: { thinkingBudget: 128, includeThoughts: true } },
        },
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(budgetRes.ok).toBe(true);
      if (budgetRes.ok) {
        const val = budgetRes.value as {
          responseId?: string;
          modelVersion?: string;
          candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
          usageMetadata?: Record<string, unknown>;
        };
        const parts = val.candidates?.[0]?.content?.parts ?? [];
        const thoughts = parts.filter((p) => p.thought === true).map((p) => p.text ?? '').join('');
        const answer = parts.filter((p) => p.thought !== true).map((p) => p.text ?? '').join('');
        expect(thoughts).toBe('Step 1: inspect inputs. Step 2: synthesize answer.');
        expect(answer).toBe('Final verified answer.');
        expect(val.responseId).toBe('resp-unary-thinking-1');
        expect(val.modelVersion).toBe('gemini-2.5-flash-001');
        expect(val.usageMetadata).toEqual({
          promptTokenCount: 24,
          cachedContentTokenCount: 4,
          candidatesTokenCount: 10,
          toolUsePromptTokenCount: 3,
          thoughtsTokenCount: 12,
          totalTokenCount: 53,
          promptTokensDetails: [
            { modality: 'TEXT', tokenCount: 14 },
            { modality: 'IMAGE', tokenCount: 10 },
          ],
          cacheTokensDetails: [{ modality: 'TEXT', tokenCount: 4 }],
          candidatesTokensDetails: [{ modality: 'TEXT', tokenCount: 10 }],
          toolUsePromptTokensDetails: [{ modality: 'DOCUMENT', tokenCount: 3 }],
        });
      }

      const levelRes = await scriptedClient.sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: {
          contents: [{ role: 'user', parts: [{ text: 'LIVE_THINKING_ONLY' }] }],
          generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: true } },
        },
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(levelRes.ok).toBe(true);
      if (levelRes.ok) {
        const val = levelRes.value as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
        };
        const parts = val.candidates?.[0]?.content?.parts ?? [];
        expect(parts.filter((p) => p.thought === true).map((p) => p.text)).toEqual([
          'Internal reasoning only',
        ]);
        expect(parts.filter((p) => p.thought !== true)).toEqual([]);
      }

      const openAiJwt = await openAiClient.mintStandardAppCheckToken();
      const openAiRes = await openAiClient.sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: {
          contents: [{ role: 'user', parts: [{ text: 'Reason over items/1' }] }],
          generationConfig: { thinkingConfig: { thinkingBudget: 64, includeThoughts: true } },
        },
        engine: {
          kind: 'openai',
          baseUrl: `${openAiStub.baseUrl}/v1`,
          model: 'local-reasoning-model',
        },
        appCheck: { token: openAiJwt },
        appCheckToken: openAiJwt,
      });
      expect(openAiRes.ok).toBe(true);
      if (openAiRes.ok) {
        const val = openAiRes.value as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean; thoughtSignature?: string }> } }>;
          usageMetadata?: { totalTokenCount?: number };
        };
        const parts = val.candidates?.[0]?.content?.parts ?? [];
        expect(parts[0]?.thought).toBe(true);
        expect(parts[0]?.text).toBe('OpenAI upstream reasoning trace');
        expect(parts[0]?.thoughtSignature).toBeUndefined();
        expect(parts[1]?.thought).toBeUndefined();
        expect(parts[1]?.text).toBe('OpenAI final answer');
        expect(typeof parts[1]?.thoughtSignature).toBe('string');
        expect(val.usageMetadata?.totalTokenCount).toBe(18);
      }
      expect(receivedOpenAiBodies.length).toBe(1);
    } finally {
      await scriptedClient.close();
      await openAiClient.close();
      await scriptedHost.close();
      await openAiHost.close();
      await openAiStub.close();
    }
  });

  test('counts prompt tokens deterministically across text and multimodal parts via ai.countTokens', async () => {
    const receivedCountPaths: string[] = [];
    const geminiStub = await startLoopbackServer((req, res) => {
      receivedCountPaths.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          totalTokens: 29,
          totalBillableCharacters: 42,
          promptTokensDetails: [
            { modality: 'TEXT', tokenCount: 9 },
            { modality: 'IMAGE', tokenCount: 20 },
          ],
        }),
      );
    });

    const scriptedHost = await startLiveSwiftAiBridgeHost();
    const scriptedClient = await connectLiveSwiftAiClient(scriptedHost.bridgeUrl, 'swift-ai-count-scripted');
    const geminiHost = await startLiveSwiftAiBridgeHost({ includeDefaultScript: false });
    const geminiClient = await connectLiveSwiftAiClient(geminiHost.bridgeUrl, 'swift-ai-count-gemini');

    try {
      const jwt = await scriptedClient.mintStandardAppCheckToken();

      const textReq = {
        systemInstruction: { parts: [{ text: 'Be concise.' }] },
        contents: [{ role: 'user', parts: [{ text: 'Count deterministic swift tokens.' }] }],
      };
      const firstText = await scriptedClient.sendOp({
        method: 'ai.countTokens',
        model: 'models/gemini-2.5-flash',
        request: textReq,
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      const secondText = await scriptedClient.sendOp({
        method: 'ai.countTokens',
        model: 'models/gemini-2.5-flash',
        request: textReq,
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(firstText.ok).toBe(true);
      expect(secondText.ok).toBe(true);
      if (firstText.ok && secondText.ok) {
        const a = firstText.value as { totalTokens: number; promptTokensDetails: Array<{ modality: string; tokenCount: number }> };
        const b = secondText.value as { totalTokens: number; promptTokensDetails: Array<{ modality: string; tokenCount: number }> };
        expect(a.totalTokens).toBe(b.totalTokens);
        expect(a.promptTokensDetails).toEqual([{ modality: 'TEXT', tokenCount: a.totalTokens }]);
      }

      const multimodalReq = {
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'Inspect media' },
              { inlineData: { mimeType: 'image/png', data: PNG_HEADER_BASE64 } },
              { fileData: { mimeType: 'video/mp4', fileUri: 'gs://demo-bucket/items/clip.mp4' } },
              { inlineData: { mimeType: 'audio/mpeg', data: 'SUQzBAAA' } },
              { inlineData: { mimeType: 'application/pdf', data: 'JVBERi0xLjQK' } },
            ],
          },
        ],
      };
      const firstMulti = await scriptedClient.sendOp({
        method: 'ai.countTokens',
        model: 'publishers/google/models/gemini-2.5-flash',
        request: multimodalReq,
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      const secondMulti = await scriptedClient.sendOp({
        method: 'ai.countTokens',
        model: 'publishers/google/models/gemini-2.5-flash',
        request: multimodalReq,
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(firstMulti.ok).toBe(true);
      expect(secondMulti.ok).toBe(true);
      if (firstMulti.ok && secondMulti.ok) {
        const a = firstMulti.value as { totalTokens: number; promptTokensDetails: Array<{ modality: string; tokenCount: number }> };
        const b = secondMulti.value as { totalTokens: number; promptTokensDetails: Array<{ modality: string; tokenCount: number }> };
        expect(a.totalTokens).toBe(b.totalTokens);
        expect(a.promptTokensDetails).toEqual(b.promptTokensDetails);
        expect(a.promptTokensDetails.map((d) => d.modality)).toEqual([
          'TEXT',
          'IMAGE',
          'VIDEO',
          'AUDIO',
          'DOCUMENT',
        ]);
        expect(a.totalTokens).toBe(a.promptTokensDetails.reduce((acc, d) => acc + d.tokenCount, 0));
      }

      const geminiJwt = await geminiClient.mintStandardAppCheckToken();
      const geminiCount = await geminiClient.sendOp({
        method: 'ai.countTokens',
        model: 'models/gemini-2.5-flash',
        request: multimodalReq,
        engine: { kind: 'gemini', baseUrl: geminiStub.baseUrl, apiKey: 'swift-count-gemini-key' },
        appCheck: { token: geminiJwt },
        appCheckToken: geminiJwt,
      });
      expect(geminiCount.ok).toBe(true);
      if (geminiCount.ok) {
        const val = geminiCount.value as {
          totalTokens: number;
          totalBillableCharacters?: number;
          promptTokensDetails: Array<{ modality: string; tokenCount: number }>;
        };
        expect(val.totalTokens).toBe(29);
        expect(val.totalBillableCharacters).toBe(42);
        expect(val.promptTokensDetails).toEqual([
          { modality: 'TEXT', tokenCount: 9 },
          { modality: 'IMAGE', tokenCount: 20 },
        ]);
      }
      expect(receivedCountPaths).toEqual([
        '/v1beta/models/gemini-2.5-flash:countTokens?key=swift-count-gemini-key',
      ]);
    } finally {
      await scriptedClient.close();
      await geminiClient.close();
      await scriptedHost.close();
      await geminiHost.close();
      await geminiStub.close();
    }
  });

  test('round-trips InlineDataPart, FileDataPart, ExecutableCodePart, CodeExecutionResultPart and decodes CitationMetadata and GroundingMetadata', async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const geminiStub = await startLoopbackServer((_req, res, body) => {
      receivedBodies.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [
            {
              index: 0,
              finishReason: 'STOP',
              content: {
                role: 'model',
                parts: [
                  { inlineData: { mimeType: 'image/png', data: PNG_HEADER_BASE64 } },
                  { fileData: { fileUri: 'gs://demo-bucket/items/output.mp4', mimeType: 'video/mp4' } },
                  { executableCode: { language: 'PYTHON', code: 'print(6 * 7)' } },
                  { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '42\n' } },
                  { text: 'Upstream multimodal summary: 42' },
                ],
              },
              citationMetadata: {
                citationSources: [
                  {
                    startIndex: 0,
                    endIndex: 18,
                    uri: 'https://example.com/items/1',
                    title: 'Item Spec',
                    license: 'Apache-2.0',
                    publicationDate: { year: 2026, month: 6, day: 15 },
                  },
                ],
              },
              groundingMetadata: {
                webSearchQueries: ['pyric multimodal swift'],
                groundingChunks: [
                  { web: { uri: 'https://example.com/items/1', title: 'Item Spec', domain: 'example.com' } },
                  { maps: { uri: 'https://maps.example.com/place/9', title: 'North Terminal', placeId: 'place-9' } },
                ],
                groundingSupports: [
                  {
                    segment: { partIndex: 4, startIndex: 0, endIndex: 31, text: 'Upstream multimodal summary: 42' },
                    groundingChunkIndices: [0, 1],
                  },
                ],
                searchEntryPoint: { renderedContent: '<div>grounding-chip</div>' },
              },
            },
          ],
        }),
      );
    });

    const scriptedHost = await startLiveSwiftAiBridgeHost();
    const scriptedClient = await connectLiveSwiftAiClient(scriptedHost.bridgeUrl, 'swift-ai-multimodal-scripted');
    const geminiHost = await startLiveSwiftAiBridgeHost({ includeDefaultScript: false });
    const geminiClient = await connectLiveSwiftAiClient(geminiHost.bridgeUrl, 'swift-ai-multimodal-gemini');

    try {
      const outboundTurns = [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType: 'image/png', data: PNG_HEADER_BASE64 } },
            { fileData: { fileUri: 'gs://demo-bucket/items/1.mp4', mimeType: 'video/mp4' } },
            { text: 'Analyze media and run code' },
          ],
        },
        {
          role: 'model',
          parts: [
            { executableCode: { language: 'PYTHON', code: 'print(2 + 3)' } },
            { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '5\n' } },
          ],
        },
        {
          role: 'user',
          parts: [{ text: 'LIVE_MULTIMODAL_ROUNDTRIP' }],
        },
      ];

      const scriptedJwt = await scriptedClient.mintStandardAppCheckToken();
      const scriptedRes = await scriptedClient.sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: { contents: outboundTurns },
        appCheck: { token: scriptedJwt },
        appCheckToken: scriptedJwt,
      });
      expect(scriptedRes.ok).toBe(true);
      if (scriptedRes.ok) {
        const val = scriptedRes.value as {
          candidates?: Array<{
            content?: { parts?: Array<Record<string, unknown>> };
            citationMetadata?: { citationSources?: Array<Record<string, unknown>> };
            groundingMetadata?: {
              webSearchQueries?: string[];
              groundingChunks?: Array<Record<string, unknown>>;
              searchEntryPoint?: { renderedContent?: string };
            };
          }>;
        };
        const candidate = val.candidates?.[0];
        const parts = candidate?.content?.parts ?? [];
        expect(parts[0]?.thought).toBe(true);
        expect(parts[1]?.inlineData).toEqual({ mimeType: 'image/png', data: PNG_HEADER_BASE64 });
        expect(parts[2]?.fileData).toEqual({
          fileUri: 'gs://demo-bucket/items/output.mp4',
          mimeType: 'video/mp4',
        });
        expect(parts[3]?.executableCode).toEqual({ language: 'PYTHON', code: 'print(6 * 7)' });
        expect(parts[4]?.codeExecutionResult).toEqual({ outcome: 'OUTCOME_OK', output: '42\n' });
        expect(candidate?.citationMetadata?.citationSources?.[0]?.uri).toBe('https://example.com/items/1');
        expect(candidate?.groundingMetadata?.webSearchQueries).toEqual(['pyric multimodal swift']);
        expect(candidate?.groundingMetadata?.groundingChunks?.length).toBe(2);
        expect(candidate?.groundingMetadata?.searchEntryPoint?.renderedContent).toBe('<div>grounding-chip</div>');
      }
      expect(scriptedHost.traffic.unaryRequests[0]?.contents).toEqual(outboundTurns);

      const vertexCitRes = await scriptedClient.sendOp({
        method: 'ai.generateContent',
        model: 'publishers/google/models/gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'LIVE_VERTEX_CITATIONS' }] }] },
        appCheck: { token: scriptedJwt },
        appCheckToken: scriptedJwt,
      });
      expect(vertexCitRes.ok).toBe(true);
      if (vertexCitRes.ok) {
        const val = vertexCitRes.value as {
          candidates?: Array<{ citationMetadata?: { citations?: Array<{ uri?: string; license?: string }> } }>;
        };
        expect(val.candidates?.[0]?.citationMetadata?.citations?.[0]).toMatchObject({
          uri: 'https://example.com/docs/vertex',
          license: 'MIT',
        });
      }

      const geminiJwt = await geminiClient.mintStandardAppCheckToken();
      const geminiRes = await geminiClient.sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: { contents: outboundTurns },
        engine: { kind: 'gemini', baseUrl: geminiStub.baseUrl, apiKey: 'swift-multimodal-gemini-key' },
        appCheck: { token: geminiJwt },
        appCheckToken: geminiJwt,
      });
      expect(geminiRes.ok).toBe(true);
      expect(receivedBodies[0]?.contents).toEqual(outboundTurns);
    } finally {
      await scriptedClient.close();
      await geminiClient.close();
      await scriptedHost.close();
      await geminiHost.close();
      await geminiStub.close();
    }
  });
});
