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
  ];
}
