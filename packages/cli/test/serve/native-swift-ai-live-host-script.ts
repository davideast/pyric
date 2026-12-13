import { buildSwiftAiUnaryScript } from './native-swift-ai-unary-script.ts';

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

export function buildSwiftAiScript(): Array<Record<string, unknown>> {
  return [
    {
      match: 'LIVE_THOUGHT_PROMPT',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
                { text: 'Reasoning on live host', thought: true },
                { text: 'Verified live Swift answer' },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 9,
          candidatesTokenCount: 6,
          totalTokenCount: 15,
          promptTokensDetails: [{ modality: 'TEXT', tokenCount: 9 }],
        },
      },
    },
    {
      match: 'LIVE_FNCALL_PROMPT',
      respond: {
        functionCall: {
          name: 'getForecast',
          args: { city: 'Kyoto' },
        },
      },
    },
    {
      match: 'LIVE_FNCALL_PROMPT',
      respond: {
        text: 'Kyoto is Sunny 23C today.',
      },
    },
    {
      match: 'LIVE_STREAM_CHUNKS',
      respond: {
        chunks: ['Swift ', 'streaming ', 'works!'],
      },
    },
    {
      match: 'LIVE_SAFETY_BLOCK',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'SAFETY',
            finishMessage: 'Blocked by safety filter',
            content: {
              role: 'model',
              parts: [],
            },
          },
        ],
      },
    },
    {
      match: 'LIVE_LIMITED_TOKEN_PROMPT',
      respond: {
        text: 'Limited-use token accepted',
      },
    },
    {
      match: 'LIVE_PROMPT_BLOCKED_UNARY',
      respond: {
        promptFeedback: {
          blockReason: 'PROHIBITED_CONTENT',
          blockReasonMessage: 'Prompt violates safety policy.',
          safetyRatings: [
            {
              category: 'HARM_CATEGORY_DANGEROUS_CONTENT',
              probability: 'HIGH',
              blocked: true,
            },
          ],
        },
      },
    },
    {
      match: 'LIVE_PROMPT_BLOCKED_STREAM',
      respond: {
        promptFeedback: {
          blockReason: 'SAFETY',
          blockReasonMessage: 'Stream prompt blocked by safety.',
          safetyRatings: [
            {
              category: 'HARM_CATEGORY_HARASSMENT',
              probability: 'HIGH',
              blocked: true,
            },
          ],
        },
      },
    },
    {
      match: 'LIVE_PROMPT_BLOCKED_CHAT',
      respond: {
        promptFeedback: {
          blockReason: 'BLOCKLIST',
          blockReasonMessage: 'Prompt matched blocklist.',
        },
      },
    },
    {
      match: 'LIVE_EMPTY_CANDIDATES_UNARY',
      respond: {
        candidates: [],
      },
    },
    {
      match: 'LIVE_EMPTY_PARTS_UNARY',
      respond: {
        candidates: [
          {
            index: 0,
            content: {
              role: 'model',
              parts: [],
            },
          },
        ],
      },
    },
    {
      match: 'LIVE_EMPTY_CANDIDATES_STREAM',
      respond: {
        promptFeedback: {
          safetyRatings: [],
        },
      },
    },
    {
      match: 'LIVE_CHAT_SEED_OK',
      respond: {
        text: 'Seed reply preserved.',
      },
    },
    {
      match: 'LIVE_EMPTY_STOP_CHAT',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [],
            },
          },
        ],
      },
    },
    {
      match: 'LIVE_STREAM_SAFETY_FILTER',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'SAFETY',
            finishMessage: 'Stream candidate filtered',
            content: {
              role: 'model',
              parts: [],
            },
          },
        ],
      },
    },
    {
      match: 'LIVE_RECITATION_BLOCK_UNARY',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'RECITATION',
            finishMessage: 'Candidate stopped for recitation',
            content: {
              role: 'model',
              parts: [],
            },
          },
        ],
      },
    },
    {
      match: 'LIVE_ERR_QUOTA_UNARY',
      respond: {
        error: {
          code: 429,
          message: 'Resource has been exhausted.',
          status: 'RESOURCE_EXHAUSTED',
        },
      },
    },
    {
      match: 'LIVE_ERR_QUOTA_STREAM',
      respond: {
        error: {
          code: 429,
          message: 'Stream quota exceeded.',
          status: 'RESOURCE_EXHAUSTED',
        },
      },
    },
    {
      match: 'LIVE_ERR_ERROR_INFO_UNARY',
      respond: {
        error: {
          code: 400,
          message: 'API key not valid.',
          status: 'INVALID_ARGUMENT',
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
              reason: 'API_KEY_INVALID',
              domain: 'googleapis.com',
            },
          ],
        },
      },
    },
    {
      match: 'LIVE_ERR_ERROR_INFO_STREAM',
      respond: {
        error: {
          code: 403,
          message: 'Project service disabled.',
          status: 'PERMISSION_DENIED',
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
              reason: 'SERVICE_DISABLED',
              domain: 'googleapis.com',
            },
          ],
        },
      },
    },
    {
      match: 'LIVE_LIMITED_STREAM_1',
      respond: {
        chunks: ['Limited ', 'stream 1!'],
      },
    },
    {
      match: 'LIVE_LIMITED_STREAM_2',
      respond: {
        chunks: ['Limited ', 'stream 2!'],
      },
    },
    {
      match: 'LIVE_TIMEOUT_RECOVERY',
      respond: {
        text: 'Recovered after timeout!',
      },
    },
    ...repeatEntry(10, {
      match: 'LIVE_BACKEND_NORM_PING',
      respond: {
        text: 'Backend normalization ok',
      },
    }),
    ...repeatEntry(4, {
      match: 'LIVE_BACKEND_NORM_STREAM',
      respond: {
        chunks: ['Normalized ', 'stream ok'],
      },
    }),
    ...repeatEntry(6, {
      match: 'LIVE_ENGINE_WIRE_PING',
      respond: {
        text: 'Engine wire ok',
      },
    }),
    ...repeatEntry(6, {
      match: 'LIVE_ENGINE_WIRE_STREAM',
      respond: {
        chunks: ['Engine ', 'stream ok'],
      },
    }),
    ...repeatEntry(8, {
      match: 'LIVE_SCOPING_PING',
      respond: {
        text: 'Scoping ping ok',
      },
    }),
    ...repeatEntry(4, {
      match: 'LIVE_BUILTIN_TOOLS_UNARY',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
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
                  inlineData: {
                    mimeType: 'image/png',
                    data: 'iVBORw0K',
                  },
                },
                {
                  text: 'Grounded answer: 42',
                },
              ],
            },
            groundingMetadata: {
              webSearchQueries: ['pyric swift tools'],
              groundingChunks: [
                {
                  web: {
                    uri: 'https://example.com/items/1',
                    title: 'Item Reference',
                    domain: 'example.com',
                  },
                },
                {
                  maps: {
                    uri: 'https://maps.example.com/place/1',
                    title: 'Central Station',
                    placeId: 'place-1',
                  },
                },
              ],
              groundingSupports: [
                {
                  segment: {
                    partIndex: 3,
                    startIndex: 0,
                    endIndex: 19,
                    text: 'Grounded answer: 42',
                  },
                  groundingChunkIndices: [0, 1],
                },
              ],
              searchEntryPoint: {
                renderedContent: '<div>search-chip</div>',
              },
            },
            urlContextMetadata: {
              urlMetadata: [
                {
                  retrievedUrl: 'https://example.com/items/1',
                  urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS',
                },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 11,
          candidatesTokenCount: 7,
          totalTokenCount: 18,
          promptTokensDetails: [{ modality: 'TEXT', tokenCount: 11 }],
        },
      },
    }),
    ...repeatEntry(4, {
      match: 'LIVE_BUILTIN_TOOLS_STREAM',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
                {
                  executableCode: {
                    language: 'PYTHON',
                    code: 'print(2 + 2)',
                  },
                },
                {
                  codeExecutionResult: {
                    outcome: 'OUTCOME_OK',
                    output: '4\n',
                  },
                },
                {
                  text: 'Streamed grounded answer: 4',
                },
              ],
            },
            groundingMetadata: {
              webSearchQueries: ['pyric stream tools'],
              groundingChunks: [
                {
                  web: {
                    uri: 'https://example.com/items/2',
                    title: 'Stream Reference',
                  },
                },
              ],
            },
          },
        ],
      },
    }),
    {
      match: 'LIVE_PARALLEL_FNCALL_PROMPT',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'STOP',
            finishMessage: 'Model generated function call(s).',
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    name: 'lookupItem',
                    args: { itemId: 'item-1', includeArchived: false },
                    id: 'call-item-1',
                  },
                  thoughtSignature: 'sig-parallel-item-1',
                },
                {
                  functionCall: {
                    name: 'checkStock',
                    args: { itemId: 'item-1' },
                    id: 'call-stock-2',
                  },
                  thoughtSignature: 'sig-parallel-stock-2',
                },
              ],
            },
          },
        ],
      },
    },
    {
      match: 'LIVE_PARALLEL_FNCALL_PROMPT',
      respond: {
        text: 'Item item-1 is ready with 7 units.',
      },
    },
    {
      match: 'LIVE_STREAM_FNCALL_PROMPT',
      respond: {
        functionCall: {
          name: 'lookupItem',
          args: { itemId: 'item-stream-1', includeArchived: true },
        },
      },
    },
    {
      match: 'LIVE_STREAM_FNCALL_PROMPT',
      respond: {
        chunks: ['Streamed ', 'item-stream-1 ', 'resolved.'],
      },
    },
    ...buildSwiftAiUnaryScript(),
  ];
}
