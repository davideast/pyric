import { describe, expect, test } from 'bun:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  connectLiveSwiftAiClient,
  readHttpJsonBody,
  startLiveSwiftAiBridgeHost,
} from './native-swift-ai-live-host-fixture.ts';

describe('native Swift AI built-in tools, Schema DSL structured output, and function calling over live HostedRuntime', () => {
  test('preserves googleSearch, codeExecution, RetrievalConfig, and ImageConfig on unary and streaming wire frames', async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const receivedPaths: string[] = [];
    const geminiStub = createServer(async (req, res) => {
      const path = req.url ?? '';
      receivedPaths.push(path);
      receivedBodies.push(await readHttpJsonBody(req));
      const envelope = {
        candidates: [
          {
            index: 0,
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
                { executableCode: { language: 'PYTHON', code: 'print(6 * 7)' } },
                { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '42\n' } },
                { inlineData: { mimeType: 'image/png', data: 'iVBORw0K' } },
                { text: 'Upstream grounded answer: 42' },
              ],
            },
            groundingMetadata: {
              webSearchQueries: ['pyric swift tools'],
              groundingChunks: [
                { web: { uri: 'https://example.com/items/1', title: 'Item Reference' } },
                { maps: { uri: 'https://maps.example.com/place/1', title: 'Central Station', placeId: 'place-1' } },
              ],
            },
            urlContextMetadata: {
              urlMetadata: [
                { retrievedUrl: 'https://example.com/items/1', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS' },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 6, totalTokenCount: 16 },
      };
      if (path.includes(':streamGenerateContent')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify(envelope)}\n\n`);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(envelope));
    });
    await new Promise<void>((resolveListen) => geminiStub.listen(0, '127.0.0.1', () => resolveListen()));
    const stubPort = (geminiStub.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${stubPort}`;

    const geminiHost = await startLiveSwiftAiBridgeHost({ includeDefaultScript: false });
    const geminiClient = await connectLiveSwiftAiClient(geminiHost.bridgeUrl, 'swift-ai-builtin-tools-gemini');
    const scriptedHost = await startLiveSwiftAiBridgeHost();
    const scriptedClient = await connectLiveSwiftAiClient(scriptedHost.bridgeUrl, 'swift-ai-builtin-tools-scripted');

    try {
      const geminiJwt = await geminiClient.mintStandardAppCheckToken();
      const toolsRequest = {
        contents: [{ role: 'user', parts: [{ text: 'LIVE_BUILTIN_TOOLS_UNARY' }] }],
        tools: [
          { googleSearch: {} },
          { codeExecution: {} },
          { googleMaps: { enableWidget: true } },
          { urlContext: {} },
        ],
        toolConfig: {
          retrievalConfig: {
            latLng: { latitude: 35.6762, longitude: 139.6503 },
            languageCode: 'en-US',
          },
        },
        generationConfig: {
          responseModalities: ['TEXT', 'IMAGE'],
          imageConfig: { aspectRatio: '16:9', imageSize: '1K' },
        },
      };
      const geminiEngine = { kind: 'gemini', baseUrl, apiKey: 'swift-tools-gemini-key' };

      const unaryRes = await geminiClient.sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: toolsRequest,
        engine: geminiEngine,
        appCheck: { token: geminiJwt },
        appCheckToken: geminiJwt,
      });
      expect(unaryRes.ok).toBe(true);
      if (unaryRes.ok) {
        const val = unaryRes.value as {
          candidates?: Array<{
            content?: { parts?: Array<Record<string, unknown>> };
            groundingMetadata?: { webSearchQueries?: string[] };
          }>;
        };
        const parts = val.candidates?.[0]?.content?.parts ?? [];
        expect(parts[0]?.executableCode).toEqual({ language: 'PYTHON', code: 'print(6 * 7)' });
        expect(parts[1]?.codeExecutionResult).toEqual({ outcome: 'OUTCOME_OK', output: '42\n' });
        expect(parts[2]?.inlineData).toEqual({ mimeType: 'image/png', data: 'iVBORw0K' });
        expect(val.candidates?.[0]?.groundingMetadata?.webSearchQueries).toEqual(['pyric swift tools']);
      }

      const streamSnaps = await geminiClient.runStream('swift-ai-sub-builtin-tools', {
        target: { service: 'ai', op: 'streamGenerateContent' },
        model: 'models/gemini-2.5-flash',
        request: {
          ...toolsRequest,
          contents: [{ role: 'user', parts: [{ text: 'LIVE_BUILTIN_TOOLS_STREAM' }] }],
        },
        engine: geminiEngine,
        appCheck: { token: geminiJwt },
        appCheckToken: geminiJwt,
      });
      expect(streamSnaps.length).toBe(2);
      expect(streamSnaps[1]?.done).toBe(true);

      // Both unary and streaming Gemini upstream requests preserved all built-in tools & config fields verbatim
      expect(receivedPaths).toEqual([
        '/v1beta/models/gemini-2.5-flash:generateContent?key=swift-tools-gemini-key',
        '/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse&key=swift-tools-gemini-key',
      ]);
      for (const body of receivedBodies) {
        expect(body.tools).toEqual(toolsRequest.tools);
        expect(body.toolConfig).toEqual(toolsRequest.toolConfig);
        expect(body.generationConfig).toEqual(toolsRequest.generationConfig);
      }

      // Scripted live host also accepts the exact same wire fields and delivers grounding + code execution + inlineData
      const scriptedJwt = await scriptedClient.mintStandardAppCheckToken();
      const scriptedUnary = await scriptedClient.sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: toolsRequest,
        appCheck: { token: scriptedJwt },
        appCheckToken: scriptedJwt,
      });
      expect(scriptedUnary.ok).toBe(true);
      expect(scriptedHost.traffic.unaryRequests[0]?.tools).toEqual(toolsRequest.tools);
      expect(scriptedHost.traffic.unaryRequests[0]?.toolConfig).toEqual(toolsRequest.toolConfig);
      expect(scriptedHost.traffic.unaryRequests[0]?.generationConfig).toEqual(toolsRequest.generationConfig);
    } finally {
      await geminiClient.close();
      await scriptedClient.close();
      await geminiHost.close();
      await scriptedHost.close();
      await new Promise<void>((resolveClose) => geminiStub.close(() => resolveClose()));
    }
  });

  test('synthesizes structured JSON across all Schema DSL types, propertyOrdering, anyOf, and toJSONSchema over live host', async () => {
    const host = await startLiveSwiftAiBridgeHost({ includeDefaultScript: false });
    const client = await connectLiveSwiftAiClient(host.bridgeUrl, 'swift-ai-schema-dsl');

    try {
      const jwt = await client.mintStandardAppCheckToken();
      const openApiSchema = {
        type: 'OBJECT',
        nullable: false,
        properties: {
          title: { type: 'STRING', title: 'Title', nullable: false },
          status: { type: 'STRING', format: 'enum', enum: ['ready', 'pending'], nullable: false },
          zip: { type: 'INTEGER', format: 'int32', minimum: 10000, maximum: 99999, nullable: true },
          score: { type: 'NUMBER', format: 'float', minimum: 0.25, maximum: 0.75, nullable: false },
          precise: { type: 'NUMBER', minimum: -10.5, maximum: -2.5, nullable: false },
          active: { type: 'BOOLEAN', nullable: false },
          tags: { type: 'ARRAY', items: { type: 'STRING', nullable: false }, minItems: 2, maxItems: 5, nullable: false },
          address: {
            type: 'OBJECT',
            nullable: false,
            properties: {
              city: { type: 'STRING', nullable: false },
              code: { type: 'INTEGER', minimum: 100, maximum: 999, nullable: false },
            },
            required: ['city', 'code'],
            propertyOrdering: ['code', 'city'],
          },
          flexibleId: {
            anyOf: [
              { type: 'INTEGER', format: 'int64', minimum: 42, maximum: 99, nullable: false },
              { type: 'STRING', nullable: false },
            ],
          },
        },
        required: ['active', 'address', 'flexibleId', 'precise', 'score', 'status', 'tags', 'title'],
        propertyOrdering: ['status', 'title', 'zip', 'score', 'precise', 'active', 'tags', 'address', 'flexibleId'],
      };

      const unaryRes = await client.sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: {
          contents: [{ role: 'user', parts: [{ text: 'Synthesize item schema' }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema: openApiSchema,
          },
        },
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(unaryRes.ok).toBe(true);
      if (unaryRes.ok) {
        const val = unaryRes.value as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const rawText = val.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
        const parsed = JSON.parse(rawText) as Record<string, unknown>;
        expect(Object.keys(parsed)).toEqual([
          'status',
          'title',
          'zip',
          'score',
          'precise',
          'active',
          'tags',
          'address',
          'flexibleId',
        ]);
        expect(parsed).toEqual({
          status: 'ready',
          title: 'pyric',
          zip: 10000,
          score: 0.75,
          precise: -2.5,
          active: true,
          tags: ['pyric', 'pyric'],
          address: { code: 100, city: 'pyric' },
          flexibleId: 42,
        });
        expect(Object.keys(parsed.address as Record<string, unknown>)).toEqual(['code', 'city']);
      }

      // Streaming structured JSON returns the same schema-conforming JSON payload
      const streamSnaps = await client.runStream('swift-ai-sub-schema-json', {
        target: { service: 'ai', op: 'streamGenerateContent' },
        model: 'models/gemini-2.5-flash',
        request: {
          contents: [{ role: 'user', parts: [{ text: 'Stream item schema' }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema: openApiSchema,
          },
        },
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(streamSnaps.length).toBe(2);
      const streamChunk = streamSnaps[0]?.chunk as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const streamedJson = JSON.parse(streamChunk?.candidates?.[0]?.content?.parts?.[0]?.text ?? '{}');
      expect(streamedJson.status).toBe('ready');
      expect(streamedJson.flexibleId).toBe(42);
      expect(streamedJson.tags).toEqual(['pyric', 'pyric']);

      // JSON Schema wire form produced by Schema.toJSONSchema() (nullable type arrays + additionalProperties)
      const jsonSchemaRes = await client.sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: {
          contents: [{ role: 'user', parts: [{ text: 'Synthesize toJSONSchema output' }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            responseJsonSchema: {
              type: 'object',
              properties: {
                direction: { type: ['string', 'null'], enum: ['north', 'south', null] },
                zip: { type: ['integer', 'null'], minimum: 10000, maximum: 99999 },
                label: { type: ['string', 'null'] },
              },
              required: ['label'],
              additionalProperties: false,
            },
          },
        },
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(jsonSchemaRes.ok).toBe(true);
      if (jsonSchemaRes.ok) {
        const val = jsonSchemaRes.value as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const parsed = JSON.parse(val.candidates?.[0]?.content?.parts?.[0]?.text ?? '{}');
        expect(parsed).toEqual({
          direction: 'north',
          zip: 10000,
          label: 'pyric',
        });
      }
    } finally {
      await client.close();
      await host.close();
    }
  });

  test('executes ToolConfig modes (ANY/NONE/AUTO), parallel and streaming function calling, and rejects unsigned replays', async () => {
    const host = await startLiveSwiftAiBridgeHost();
    const client = await connectLiveSwiftAiClient(host.bridgeUrl, 'swift-ai-fncall');

    try {
      const jwt = await client.mintStandardAppCheckToken();
      const tools = [
        {
          functionDeclarations: [
            {
              name: 'checkStock',
              description: 'Checks available inventory for an item',
              parameters: {
                type: 'OBJECT',
                nullable: false,
                properties: {
                  itemId: { type: 'STRING', nullable: false },
                },
                required: ['itemId'],
              },
            },
            {
              name: 'lookupItem',
              description: 'Fetches metadata for an item',
              parameters: {
                type: 'OBJECT',
                nullable: false,
                properties: {
                  itemId: { type: 'STRING', nullable: false },
                  includeArchived: { type: 'BOOLEAN', nullable: false },
                },
                required: ['itemId'],
              },
            },
          ],
        },
      ];

      // 1. FunctionCallingConfig mode ANY with allowedFunctionNames forces lookupItem with minted id + thoughtSignature
      const forcedRes = await client.sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: {
          contents: [{ role: 'user', parts: [{ text: 'UNSCRIPTED_FORCED_ANY_CALL' }] }],
          tools,
          toolConfig: {
            functionCallingConfig: {
              mode: 'ANY',
              allowedFunctionNames: ['lookupItem'],
            },
          },
        },
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(forcedRes.ok).toBe(true);
      if (forcedRes.ok) {
        const val = forcedRes.value as {
          candidates?: Array<{
            content?: {
              parts?: Array<{
                functionCall?: { name?: string; args?: Record<string, unknown>; id?: string };
                thoughtSignature?: string;
              }>;
            };
          }>;
        };
        const part = val.candidates?.[0]?.content?.parts?.[0];
        expect(part?.functionCall?.name).toBe('lookupItem');
        expect(part?.functionCall?.args).toEqual({ itemId: 'pyric', includeArchived: true });
        expect(typeof part?.functionCall?.id).toBe('string');
        expect((part?.functionCall?.id ?? '').length).toBeGreaterThan(0);
        expect(typeof part?.thoughtSignature).toBe('string');
        expect((part?.thoughtSignature ?? '').length).toBeGreaterThan(0);
      }

      // 2. FunctionCallingConfig mode NONE suppresses forced function calls
      const noneRes = await client.sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: {
          contents: [{ role: 'user', parts: [{ text: 'UNSCRIPTED_NONE_MODE_CALL' }] }],
          tools,
          toolConfig: {
            functionCallingConfig: { mode: 'NONE' },
          },
        },
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(noneRes.ok).toBe(true);
      if (noneRes.ok) {
        const val = noneRes.value as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string; functionCall?: unknown }> } }>;
        };
        const parts = val.candidates?.[0]?.content?.parts ?? [];
        expect(parts.some((p) => p.functionCall !== undefined)).toBe(false);
        expect(typeof parts[0]?.text).toBe('string');
      }

      // 3. Multi-turn parallel function calling preserves functionId + thoughtSignature and replays FunctionResponsePart
      const parallelTurn1 = await client.sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: {
          contents: [{ role: 'user', parts: [{ text: 'LIVE_PARALLEL_FNCALL_PROMPT' }] }],
          tools,
          toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
        },
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(parallelTurn1.ok).toBe(true);
      if (!parallelTurn1.ok) {
        throw new Error('Expected parallel function call turn 1 to succeed');
      }
      const turn1Parts = (
        parallelTurn1.value as {
          candidates: Array<{
            content: {
              parts: Array<{
                functionCall?: { name: string; args: Record<string, unknown>; id?: string };
                thoughtSignature?: string;
              }>;
            };
          }>;
        }
      ).candidates[0]!.content.parts;
      expect(turn1Parts.length).toBe(2);
      expect(turn1Parts[0]?.functionCall?.id).toBe('call-item-1');
      expect(turn1Parts[0]?.thoughtSignature).toBe('sig-parallel-item-1');
      expect(turn1Parts[1]?.functionCall?.id).toBe('call-stock-2');
      expect(turn1Parts[1]?.thoughtSignature).toBe('sig-parallel-stock-2');

      const parallelTurn2 = await client.sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: {
          contents: [
            { role: 'user', parts: [{ text: 'LIVE_PARALLEL_FNCALL_PROMPT' }] },
            { role: 'model', parts: turn1Parts },
            {
              role: 'user',
              parts: [
                { functionResponse: { name: 'lookupItem', id: 'call-item-1', response: { status: 'ready' } } },
                { functionResponse: { name: 'checkStock', id: 'call-stock-2', response: { units: 7 } } },
              ],
            },
          ],
          tools,
          toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
        },
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(parallelTurn2.ok).toBe(true);
      if (parallelTurn2.ok) {
        const val = parallelTurn2.value as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        expect(val.candidates?.[0]?.content?.parts?.[0]?.text).toBe('Item item-1 is ready with 7 units.');
      }

      // 4. Streaming multi-turn function call delivers id + thoughtSignature and accepts replay
      const streamTurn1 = await client.runStream('swift-ai-sub-fncall-1', {
        target: { service: 'ai', op: 'streamGenerateContent' },
        model: 'models/gemini-2.5-flash',
        request: {
          contents: [{ role: 'user', parts: [{ text: 'LIVE_STREAM_FNCALL_PROMPT' }] }],
          tools,
          toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
        },
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      const streamFnChunk = streamTurn1[0]?.chunk as {
        candidates: Array<{
          content: {
            parts: Array<{
              functionCall?: { name: string; args: Record<string, unknown>; id?: string };
              thoughtSignature?: string;
            }>;
          };
        }>;
      };
      const streamedPart = streamFnChunk.candidates[0]!.content.parts[0]!;
      expect(streamedPart.functionCall?.name).toBe('lookupItem');
      expect(typeof streamedPart.functionCall?.id).toBe('string');
      expect(typeof streamedPart.thoughtSignature).toBe('string');

      const streamTurn2 = await client.runStream('swift-ai-sub-fncall-2', {
        target: { service: 'ai', op: 'streamGenerateContent' },
        model: 'models/gemini-2.5-flash',
        request: {
          contents: [
            { role: 'user', parts: [{ text: 'LIVE_STREAM_FNCALL_PROMPT' }] },
            { role: 'model', parts: [streamedPart] },
            {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    name: 'lookupItem',
                    id: streamedPart.functionCall?.id,
                    response: { status: 'resolved' },
                  },
                },
              ],
            },
          ],
          tools,
          toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
        },
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      const streamedTexts = streamTurn2
        .map((snap) => {
          const chunk = snap.chunk as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> } | undefined;
          return chunk?.candidates?.[0]?.content?.parts?.[0]?.text;
        })
        .filter((piece): piece is string => typeof piece === 'string');
      expect(streamedTexts).toEqual(['Streamed ', 'item-stream-1 ', 'resolved.']);

      // 5. Replaying a model functionCall turn without thoughtSignature is rejected 400 INVALID_ARGUMENT
      const unsignedReplay = await client.sendOp({
        method: 'ai.generateContent',
        model: 'models/gemini-2.5-flash',
        request: {
          contents: [
            { role: 'user', parts: [{ text: 'Replay without signature' }] },
            { role: 'model', parts: [{ functionCall: { name: 'lookupItem', args: { itemId: 'item-1' } } }] },
            { role: 'user', parts: [{ functionResponse: { name: 'lookupItem', response: { ok: true } } }] },
          ],
          tools,
        },
        appCheck: { token: jwt },
        appCheckToken: jwt,
      });
      expect(unsignedReplay.ok).toBe(false);
      if (!unsignedReplay.ok) {
        expect(unsignedReplay.error.code).toBe('ai/INVALID_ARGUMENT');
        expect(unsignedReplay.error.message).toContain('thought_signature');
      }
    } finally {
      await client.close();
      await host.close();
    }
  });
});
