function safetyBlockedEnvelope(finishMessage: string): Record<string, unknown> {
  return {
    candidates: [
      { index: 0, finishReason: 'SAFETY', finishMessage, content: { role: 'model', parts: [] } },
    ],
  };
}

function rawModelEnvelope(
  parts: Array<Record<string, unknown>>,
  usageMetadata?: Record<string, unknown>,
): Record<string, unknown> {
  const envelope: Record<string, unknown> = {
    candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts } }],
  };
  if (usageMetadata !== undefined) {
    envelope.usageMetadata = usageMetadata;
  }
  return envelope;
}

function errorInfoDetail(reason: string): Record<string, unknown> {
  return {
    '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
    reason,
    domain: 'googleapis.com',
  };
}

function errorEntry(
  match: string,
  code: number,
  message: string,
  status: string,
  reason?: string,
): Record<string, unknown> {
  const error: Record<string, unknown> = { code, message, status };
  if (reason !== undefined) {
    error.details = [errorInfoDetail(reason)];
  }
  return { match, respond: { error } };
}

function repeatEntry(
  count: number,
  build: () => Record<string, unknown>,
): Array<Record<string, unknown>> {
  return Array.from({ length: count }, build);
}

const thoughtText = (text: string, thoughtSignature: string) => ({
  text,
  thought: true,
  thoughtSignature,
});
const publicText = (text: string, thoughtSignature: string) => ({ text, thoughtSignature });
const INVERTED_SPECTRUM_B64 = Buffer.from(
  Uint8Array.from({ length: 256 }, (_v, idx) => 255 - idx),
).toString('base64');
const SCRATCH_PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');

export type RawReqShape = {
  contents?: Array<{
    parts?: Array<{
      text?: string;
      inlineData?: { mimeType?: string; data?: string; displayName?: string };
    }>;
  }>;
};

export function buildKotlinAiScript(
  onMultimodalSpectrumSeen: () => void,
): Array<Record<string, unknown>> {
  return [
    { match: 'SMOKE_UNARY', respond: { text: 'smoke-unary-ok' } },
    { match: 'SMOKE_SAFETY_BLOCK', respond: safetyBlockedEnvelope('Smoke safety block.') },
    errorEntry(
      'SMOKE_ERR_LOCATION_DETAIL',
      400,
      'Precondition check failed.',
      'FAILED_PRECONDITION',
      'USER_LOCATION_NOT_SUPPORTED',
    ),
    errorEntry(
      'SMOKE_ERR_DISABLED_DETAIL',
      403,
      'Project service check failed.',
      'PERMISSION_DENIED',
      'SERVICE_DISABLED',
    ),
    errorEntry(
      'SMOKE_ERR_DEADLINE_WIRE',
      504,
      'Deadline expired before operation could complete.',
      'DEADLINE_EXCEEDED',
    ),
    { match: 'SCRIPT_GREET', respond: { text: 'Kotlin AI Logic unary greeting verified!' } },
    {
      match: 'SCRIPT_FNCALL',
      respond: { functionCall: { name: 'lookupWeather', args: { city: 'Kyoto' } } },
    },
    { match: 'SCRIPT_FNRESULT', respond: { text: 'Kyoto is 19C and clear.' } },
    {
      match: 'SCRIPT_BLOCK_SAFETY',
      respond: safetyBlockedEnvelope('Candidate withheld by safety filter.'),
    },
    {
      match: 'SCRIPT_BLOCK_PROMPT',
      respond: { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } },
    },
    errorEntry(
      'SCRIPT_ERR_QUOTA',
      429,
      'Resource has been exhausted (e.g. check quota).',
      'RESOURCE_EXHAUSTED',
    ),
    errorEntry(
      'SCRIPT_ERR_APIKEY_DETAIL',
      400,
      'Request credential rejected.',
      'INVALID_ARGUMENT',
      'API_KEY_INVALID',
    ),
    errorEntry(
      'SCRIPT_ERR_APIKEY',
      400,
      'API key not valid. Please pass a valid API key.',
      'INVALID_ARGUMENT',
    ),
    errorEntry(
      'SCRIPT_ERR_LOCATION_MSG',
      400,
      'User location is not supported for the API use.',
      'FAILED_PRECONDITION',
    ),
    errorEntry(
      'SCRIPT_ERR_LOCATION_DETAIL',
      400,
      'Precondition check failed.',
      'FAILED_PRECONDITION',
      'USER_LOCATION_NOT_SUPPORTED',
    ),
    errorEntry(
      'SCRIPT_STREAM_ERR_LOCATION_DETAIL',
      400,
      'Precondition check failed.',
      'FAILED_PRECONDITION',
      'USER_LOCATION_NOT_SUPPORTED',
    ),
    errorEntry(
      'SCRIPT_ERR_API_NOT_CONFIGURED',
      404,
      'genai config not found for project demo-kotlin-ai',
      'NOT_FOUND',
    ),
    errorEntry(
      'SCRIPT_STREAM_ERR_API_NOT_CONFIGURED',
      404,
      'genai config not found for project demo-kotlin-ai',
      'NOT_FOUND',
    ),
    errorEntry(
      'SCRIPT_ERR_SERVICE_DISABLED_DETAIL',
      403,
      'Project service check failed.',
      'PERMISSION_DENIED',
      'SERVICE_DISABLED',
    ),
    errorEntry(
      'SCRIPT_ERR_SERVICE_DISABLED_MSG',
      403,
      'Firebase AI Logic API has not been used in project demo-kotlin-ai before or it is disabled.',
      'PERMISSION_DENIED',
    ),
    errorEntry(
      'SCRIPT_STREAM_ERR_SERVICE_DISABLED_DETAIL',
      403,
      'Project service check failed.',
      'PERMISSION_DENIED',
      'SERVICE_DISABLED',
    ),
    errorEntry(
      'SCRIPT_ERR_DEADLINE_UNARY',
      504,
      'Deadline expired before unary response completed.',
      'DEADLINE_EXCEEDED',
    ),
    errorEntry(
      'SCRIPT_ERR_DEADLINE_STREAM',
      504,
      'Deadline expired before stream response completed.',
      'DEADLINE_EXCEEDED',
    ),
    { match: 'SCRIPT_TIMEOUT_RECOVERY', respond: { text: 'Recovered after deadline timeout!' } },
    { match: 'SCRIPT_APPCHECK_STD', respond: { text: 'Standard App Check claim admitted!' } },
    { match: 'SCRIPT_APPCHECK_LIM_1', respond: { text: 'Limited-use App Check call 1 admitted!' } },
    { match: 'SCRIPT_APPCHECK_LIM_2', respond: { text: 'Limited-use App Check call 2 admitted!' } },
    { match: 'SCRIPT_APPCHECK_STREAM_LIM_1', respond: { chunks: ['Limited ', 'stream 1!'] } },
    { match: 'SCRIPT_APPCHECK_STREAM_LIM_2', respond: { chunks: ['Limited ', 'stream 2!'] } },
    { match: 'SCRIPT_STREAM_MULTI', respond: { chunks: ['Kotlin ', 'Flow ', 'stream!'] } },
    {
      match: 'SCRIPT_STREAM_CANCEL',
      respond: { chunks: ['first-cancel-chunk', 'second-never-seen', 'third-never-seen'] },
    },
    errorEntry('SCRIPT_STREAM_ERR', 429, 'Stream quota exceeded.', 'RESOURCE_EXHAUSTED'),
    {
      match: 'SCRIPT_CHAT_TURN_1',
      respond: { text: 'Nice to meet you, Ada! Your favorite language is Kotlin.' },
    },
    { match: 'SCRIPT_CHAT_BLOCKED', respond: safetyBlockedEnvelope('Blocked in chat.') },
    {
      match: 'SCRIPT_CHAT_TURN_2',
      respond: { chunks: ['Your name is Ada ', 'and you love Kotlin!'] },
    },
    {
      match: 'SCRIPT_CHAT_STREAM_CANCEL',
      respond: { chunks: ['partial-chat-chunk-1', 'partial-chat-chunk-2'] },
    },
    {
      match: 'SCRIPT_CHAT_FN',
      respond: { functionCall: { name: 'lookupWeather', args: { city: 'Reykjavik' } } },
    },
    { match: 'SCRIPT_CHAT_FN', respond: { text: 'Reykjavik is 4C and brisk!' } },
    {
      match: (req: RawReqShape) => {
        const parts = req.contents?.[0]?.parts ?? [];
        if (
          !parts.some((p) => typeof p.text === 'string' && p.text.includes('SCRIPT_HARDEN_MULTIMODAL'))
        ) {
          return false;
        }
        const inline = parts.find((p) => p.inlineData !== undefined)?.inlineData;
        if (
          inline !== undefined &&
          typeof inline.data === 'string' &&
          inline.displayName === 'spectrum-256.png'
        ) {
          const decoded = Buffer.from(inline.data, 'base64');
          if (decoded.length === 256 && decoded.every((byte, idx) => byte === idx)) {
            onMultimodalSpectrumSeen();
          }
        }
        return true;
      },
      respond: rawModelEnvelope([
        { text: 'Inverted 256-byte spectrum attached.' },
        {
          inlineData: {
            mimeType: 'image/png',
            data: INVERTED_SPECTRUM_B64,
            displayName: 'inverted-256.png',
          },
        },
      ]),
    },
    {
      match: 'SCRIPT_HARDEN_THOUGHTS:',
      respond: rawModelEnvelope([
        thoughtText('Step 1: check divisibility. ', 'sig-live-t1'),
        {
          inlineData: { mimeType: 'image/png', data: SCRATCH_PNG_B64 },
          thought: true,
          thoughtSignature: 'sig-live-timg',
        },
        thoughtText('Step 2: confirm 97 is prime.', 'sig-live-t2'),
        publicText('Prime factor is 97.', 'sig-live-ans'),
      ]),
    },
    {
      match: 'SCRIPT_HARDEN_THOUGHT_ONLY',
      respond: rawModelEnvelope([
        thoughtText('Internal deliberation with zero public text.', 'sig-live-silent'),
      ]),
    },
    { match: 'SCRIPT_HARDEN_THOUGHTS_TURN2', respond: { text: 'Verified product is 291.' } },
    {
      match: 'SCRIPT_HARDEN_USAGE',
      respond: rawModelEnvelope(
        [
          thoughtText('Deliberated across 27 reasoning tokens.', 'sig-live-usage-t'),
          publicText('Token breakdown verified.', 'sig-live-usage-a'),
        ],
        {
          promptTokenCount: 42,
          candidatesTokenCount: 19,
          thoughtsTokenCount: 27,
          cachedContentTokenCount: 8,
          toolUsePromptTokenCount: 5,
          totalTokenCount: 88,
          promptTokensDetails: [
            { modality: 'TEXT', tokenCount: 14 },
            { modality: 'IMAGE', tokenCount: 28 },
          ],
          candidatesTokensDetails: [{ modality: 'TEXT', tokenCount: 19 }],
        },
      ),
    },
    {
      match: 'SCRIPT_HARDEN_STREAM_THOUGHT',
      respond: rawModelEnvelope(
        [
          thoughtText('Streamed hidden thought.', 'sig-stream-t'),
          publicText('Streamed public answer.', 'sig-stream-a'),
        ],
        { promptTokenCount: 10, candidatesTokenCount: 8, thoughtsTokenCount: 21, totalTokenCount: 39 },
      ),
    },
    {
      match: 'SCRIPT_HARDEN_CHAT_THOUGHT',
      respond: rawModelEnvelope(
        [
          thoughtText('Chat hidden reasoning.', 'sig-chat-t'),
          publicText('Chat public reply.', 'sig-chat-a'),
        ],
        { promptTokenCount: 9, candidatesTokenCount: 7, thoughtsTokenCount: 13, totalTokenCount: 29 },
      ),
    },
    { match: 'SCRIPT_CONC_FULL_1', respond: { chunks: ['full-1-a|', 'full-1-b|', 'full-1-c'] } },
    { match: 'SCRIPT_CONC_FULL_2', respond: { chunks: ['full-2-a|', 'full-2-b|', 'full-2-c'] } },
    { match: 'SCRIPT_CONC_FULL_3', respond: { chunks: ['full-3-a|', 'full-3-b|', 'full-3-c'] } },
    { match: 'SCRIPT_CONC_TAKE_1', respond: { chunks: ['take-1-first', 'take-1-never'] } },
    { match: 'SCRIPT_CONC_TAKE_2', respond: { chunks: ['take-2-first', 'take-2-never'] } },
    { match: 'SCRIPT_CONC_JOB_CANCEL', respond: { chunks: ['job-cancel-first', 'job-cancel-never'] } },
    { match: 'SCRIPT_CONC_EMPTY_CANDIDATES', respond: { promptFeedback: { safetyRatings: [] } } },
    {
      match: 'SCRIPT_CONC_CHAT_THOUGHT',
      respond: rawModelEnvelope([
        thoughtText('Internal chain of thought.', 'sig-conc-t'),
        publicText('Verified public answer.', 'sig-conc-a'),
      ]),
    },
    { match: 'SCRIPT_CHAT_GUARD_HOLD_OK', respond: { text: 'held-unary-ok' } },
    errorEntry(
      'SCRIPT_CHAT_GUARD_HOLD_ERR',
      429,
      'Held unary quota exceeded.',
      'RESOURCE_EXHAUSTED',
    ),
    {
      match: 'SCRIPT_CHAT_GUARD_HOLD_BLOCKED',
      respond: safetyBlockedEnvelope('Held unary safety block.'),
    },
    { match: 'SCRIPT_CHAT_GUARD_HOLD_CANCEL', respond: { text: 'held-unary-cancelled' } },
    { match: 'SCRIPT_CHAT_GUARD_RELEASE_SIBLING_1', respond: { text: 'sibling-chat-ok-1' } },
    { match: 'SCRIPT_CHAT_GUARD_RELEASE_SIBLING_2', respond: { text: 'sibling-chat-ok-2' } },
    { match: 'SCRIPT_CHAT_GUARD_RELEASE_SIBLING_3', respond: { text: 'sibling-chat-ok-3' } },
    {
      match: 'SCRIPT_CHAT_GUARD_RELEASE_AFTER_CANCEL',
      respond: { text: 'recovered-after-unary-cancel' },
    },
    {
      match: 'SCRIPT_CHAT_GUARD_STREAM_HOLD',
      respond: { chunks: ['guard-stream-1|', 'guard-stream-2'] },
    },
    {
      match: 'SCRIPT_CHAT_GUARD_STREAM_TAKE_ONE',
      respond: { chunks: ['guard-take-1', 'guard-take-2'] },
    },
    {
      match: 'SCRIPT_CHAT_GUARD_STREAM_CANCEL_JOB',
      respond: { chunks: ['guard-cancel-1', 'guard-cancel-2'] },
    },
    {
      match: 'SCRIPT_CHAT_GUARD_EMPTY_STREAM',
      respond: { promptFeedback: { safetyRatings: [] } },
    },
    errorEntry(
      'SCRIPT_CHAT_GUARD_STREAM_ERR',
      429,
      'Guard stream quota exceeded.',
      'RESOURCE_EXHAUSTED',
    ),
    { match: 'SCRIPT_CHAT_GUARD_RECOVER_TIMEOUT', respond: { text: 'guard-lock-released-timeout' } },
    { match: 'SCRIPT_CHAT_GUARD_RECOVER_SIBLING', respond: { text: 'guard-lock-released-sibling' } },
    { match: 'SCRIPT_CHAT_GUARD_RECOVER_STREAM', respond: { text: 'guard-lock-released-stream' } },
    {
      match: 'SCRIPT_WIRE_FORWARD_COMPAT',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
                { futureExperimentalPart: { foo: 'bar' } },
                { text: 'Hello ' },
                { executableCode: { language: 'PYTHON', code: 'print(1)' } },
                { text: 'world!' },
              ],
            },
            safetyRatings: [
              {
                category: 'HARM_CATEGORY_FUTURE_NEW',
                probability: 'FUTURE_PROBABILITY',
                severity: 'HARM_SEVERITY_FUTURE',
              },
              {
                category: 'HARM_CATEGORY_HARASSMENT',
                probability: 'LOW',
                probabilityScore: 0.72,
                blocked: false,
                severity: 'HARM_SEVERITY_HIGH',
                severityScore: 0.85,
              },
              { incompleteWithoutProbability: 'HARM_CATEGORY_HATE_SPEECH' },
            ],
            citationMetadata: {
              citationSources: [
                {
                  title: 'Reference Item',
                  startIndex: 0,
                  endIndex: 12,
                  uri: 'https://example.org/items/1',
                  license: 'Apache-2.0',
                  publicationDate: { year: 2024, month: 11, day: 15 },
                },
                {
                  startIndex: 6,
                  endIndex: 12,
                  uri: 'https://example.org/items/2',
                  publicationDate: { year: 2025, month: 0, day: 0 },
                },
              ],
            },
          },
          {
            index: 1,
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [{ text: 'Second candidate' }],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 20,
          candidatesTokenCount: 10,
          totalTokenCount: 45,
          cachedContentTokenCount: 5,
          thoughtsTokenCount: 6,
          toolUsePromptTokenCount: 4,
          promptTokensDetails: [{ modality: 'FUTURE_MODALITY', tokenCount: 20 }],
          candidatesTokensDetails: [{ modality: 'AUDIO', tokenCount: 10 }],
          cacheTokensDetails: [{ modality: 'DOCUMENT', tokenCount: 5 }],
          toolUsePromptTokensDetails: [{ modality: 'VIDEO', tokenCount: 4 }],
        },
      },
    },
    {
      match: 'SCRIPT_WIRE_VERTEX_CITATIONS',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [{ text: 'Vertex citation reply.' }],
            },
            citationMetadata: {
              citations: [
                {
                  title: 'Vertex Doc',
                  startIndex: 0,
                  endIndex: 22,
                  uri: 'https://example.org/docs/vertex',
                  publicationDate: { year: 2026, month: 3, day: 7 },
                },
              ],
            },
          },
        ],
      },
    },
    {
      match: 'SCRIPT_WIRE_STREAM_FORWARD_COMPAT',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
                { futureStreamWidget: { version: 2 } },
                { text: 'Streamed future-safe text.' },
              ],
            },
            citationMetadata: {
              citationSources: [
                {
                  startIndex: 0,
                  endIndex: 26,
                  uri: 'https://example.org/items/stream',
                  publicationDate: { year: 2025, month: 6, day: 1 },
                },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 8,
          candidatesTokenCount: 5,
          totalTokenCount: 13,
          promptTokensDetails: [{ modality: 'FUTURE_STREAM_MODALITY', tokenCount: 8 }],
        },
      },
    },
    {
      match: 'SCRIPT_WIRE_UNKNOWN_FINISH',
      respond: {
        candidates: [
          {
            index: 0,
            finishReason: 'FUTURE_FINISH_REASON',
            content: { role: 'model', parts: [] },
          },
        ],
      },
    },
    {
      match: 'SCRIPT_WIRE_UNKNOWN_BLOCK',
      respond: {
        promptFeedback: { blockReason: 'FUTURE_BLOCK_REASON' },
      },
    },
    { match: 'SCRIPT_FN_LOOP_SUMMARY', respond: { text: 'Item item-42 is OPEN.' } },
    ...repeatEntry(10, () => ({
      match: 'SCRIPT_BACKEND_NORM_UNARY',
      respond: { text: 'Backend normalization unary ok.' },
    })),
    ...repeatEntry(5, () => ({
      match: 'SCRIPT_BACKEND_NORM_STREAM',
      respond: { chunks: ['Backend ', 'stream ok.'] },
    })),
    ...repeatEntry(3, () => ({
      match: 'SCRIPT_AGENT_PLATFORM_PING',
      respond: { text: 'Agent Platform ping ok.' },
    })),
    { match: 'SCRIPT_BACKENDS_AFTER_REJECT', respond: { text: 'Valid request after local rejection ok.' } },
    ...repeatEntry(15, () => ({
      match: 'SCRIPT_SCOPE_PING',
      respond: { text: 'Instance scope ping ok.' },
    })),
    ...repeatEntry(2, () => ({
      match: 'SCRIPT_SCOPE_STREAM',
      respond: { chunks: ['Scoped ', 'stream ok.'] },
    })),
    { match: 'SCRIPT_RESET_HOLD_AWAIT', respond: { text: 'Reset hold observed.' } },
    { match: 'SCRIPT_RESET_HOLD_STREAM', respond: { chunks: ['held-reset-chunk'] } },
  ];
}
