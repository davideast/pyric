function repeatEntry(
  count: number,
  entry: Record<string, unknown>,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (let i = 0; i < count; i += 1) {
    out.push({ ...entry });
  }
  return out;
}

export function buildSwiftAiUnaryScript(): Array<Record<string, unknown>> {
  return [
    ...repeatEntry(4, {
      match: 'LIVE_UNARY_CONFIG_VARARGS',
      respond: {
        text: 'Unary varargs config ok',
      },
    }),
    ...repeatEntry(4, {
      match: 'LIVE_UNARY_CONFIG_MULTITURN',
      respond: {
        text: 'Unary multi-turn config ok',
      },
    }),
    ...repeatEntry(4, {
      match: 'LIVE_THINKING_MULTI_USAGE',
      respond: {
        responseId: 'resp-unary-thinking-1',
        modelVersion: 'gemini-2.5-flash-001',
        candidates: [
          {
            index: 0,
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
                { text: 'Step 1: inspect inputs. ', thought: true },
                { text: 'Step 2: synthesize answer.', thought: true },
                { text: 'Final ', thoughtSignature: 'sig-final-1' },
                { text: 'verified answer.', thoughtSignature: 'sig-final-2' },
              ],
            },
          },
        ],
        usageMetadata: {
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
          cacheTokensDetails: [
            { modality: 'TEXT', tokenCount: 4 },
          ],
          candidatesTokensDetails: [
            { modality: 'TEXT', tokenCount: 10 },
          ],
          toolUsePromptTokensDetails: [
            { modality: 'DOCUMENT', tokenCount: 3 },
          ],
        },
      },
    }),
    ...repeatEntry(4, {
      match: 'LIVE_THINKING_ONLY',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
                { text: 'Internal reasoning only', thought: true },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 5,
          candidatesTokenCount: 0,
          thoughtsTokenCount: 4,
          totalTokenCount: 9,
          promptTokensDetails: [
            { modality: 'TEXT', tokenCount: 5 },
          ],
        },
      },
    }),
    ...repeatEntry(4, {
      match: 'LIVE_MULTIMODAL_ROUNDTRIP',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
                {
                  inlineData: {
                    mimeType: 'image/png',
                    data: 'AQIDBA==',
                  },
                  thought: true,
                },
                {
                  inlineData: {
                    mimeType: 'image/png',
                    data: 'iVBORw0KGgo=',
                  },
                },
                {
                  fileData: {
                    fileUri: 'gs://demo-bucket/items/output.mp4',
                    mimeType: 'video/mp4',
                  },
                },
                {
                  executableCode: {
                    language: 'PYTHON',
                    code: 'print(6 * 7)',
                  },
                },
                {
                  codeExecutionResult: {
                    outcome: 'OUTCOME_OK',
                    output: '42\n',
                  },
                },
                {
                  text: 'Multimodal summary: 42',
                },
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
                  publicationDate: {
                    year: 2026,
                    month: 6,
                    day: 15,
                  },
                },
                {
                  startIndex: 0,
                  endIndex: 0,
                  uri: '',
                  title: '',
                  license: '',
                },
              ],
            },
            groundingMetadata: {
              webSearchQueries: ['pyric multimodal swift'],
              groundingChunks: [
                {
                  web: {
                    uri: 'https://example.com/items/1',
                    title: 'Item Spec',
                    domain: 'example.com',
                  },
                },
                {
                  maps: {
                    uri: 'https://maps.example.com/place/9',
                    title: 'North Terminal',
                    placeId: 'place-9',
                  },
                },
              ],
              groundingSupports: [
                {
                  segment: {
                    partIndex: 5,
                    startIndex: 0,
                    endIndex: 22,
                    text: 'Multimodal summary: 42',
                  },
                  groundingChunkIndices: [0, 1],
                },
              ],
              searchEntryPoint: {
                renderedContent: '<div>grounding-chip</div>',
              },
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 16,
          candidatesTokenCount: 9,
          totalTokenCount: 25,
          promptTokensDetails: [
            { modality: 'TEXT', tokenCount: 8 },
            { modality: 'IMAGE', tokenCount: 8 },
          ],
        },
      },
    }),
    ...repeatEntry(4, {
      match: 'LIVE_VERTEX_CITATIONS',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
                { text: 'Vertex cited answer' },
              ],
            },
            citationMetadata: {
              citations: [
                {
                  startIndex: 0,
                  endIndex: 19,
                  uri: 'https://example.com/docs/vertex',
                  title: 'Vertex Doc',
                  license: 'MIT',
                  publicationDate: {
                    year: 2026,
                    month: 11,
                    day: 2,
                  },
                },
              ],
            },
          },
        ],
      },
    }),
  ];
}
