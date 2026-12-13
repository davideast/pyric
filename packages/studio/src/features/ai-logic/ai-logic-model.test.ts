import { describe, expect, it } from 'bun:test';
import type { SandboxEvent } from 'pyric/sandbox';
import {
  formatBackendLabel,
  formatDuration,
  formatEngineLabel,
  formatMatchSummary,
  formatRequestPreview,
  formatScriptResponsePreview,
  isModelSubstituted,
  isRequestIssue,
  matchesRequestQuery,
  matchesScriptQuery,
  selectAiRequests,
} from './ai-logic-model.js';

function aiOp(over: Record<string, unknown> = {}): SandboxEvent {
  return {
    kind: 'operation',
    id: over.id ?? 'op-1',
    at: over.at ?? 1000,
    service: 'ai',
    method: over.method ?? 'generateContent',
    path: over.path ?? 'gemini-2.5-flash',
    auth: over.auth ?? null,
    result: over.result ?? 'not-applicable',
    origin: 'user',
    durationMs: over.durationMs,
    observation: over.observation,
  } as unknown as SandboxEvent;
}

function aiMutation(over: Record<string, unknown> = {}): SandboxEvent {
  return {
    kind: 'service_mutation',
    id: over.id ?? 'mut-1',
    at: over.at ?? 1010,
    service: 'ai',
    op: over.op ?? 'generate_content',
    path: over.path ?? 'gemini-2.5-flash',
    auth: null,
    detail: over.detail ?? { engine: 'scripted' },
  } as unknown as SandboxEvent;
}

describe('AI Logic Studio model', () => {
  it('collapses pending and completed observation frames and merges broker metadata into one row', () => {
    const events: SandboxEvent[] = [
      aiOp({
        id: 'e-1',
        at: 1000,
        observation: {
          id: 'obs-1',
          startedAt: 1000,
          status: 'pending',
          ai: { requestedModel: 'gemini-2.5-flash', engine: 'scripted', usageSource: 'scripted' },
        },
      }),
      aiMutation({
        id: 'e-2',
        at: 1020,
        op: 'generate_content',
        detail: {
          engine: 'scripted',
          finishReason: 'STOP',
          responseId: 'resp-1',
          contentCount: 2,
          totalTokenCount: 18,
        },
      }),
      aiOp({
        id: 'e-3',
        at: 1025,
        durationMs: 25,
        observation: {
          id: 'obs-1',
          startedAt: 1000,
          endedAt: 1025,
          status: 'completed',
          ai: {
            requestedModel: 'gemini-2.5-flash',
            engine: 'scripted',
            usageSource: 'scripted',
            inputTokens: 10,
            outputTokens: 8,
            totalTokens: 18,
            durationMs: 25,
          },
          response: { text: 'Release build is green.', truncated: false },
        },
      }),
    ];

    const rows = selectAiRequests(events);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'obs-1',
      method: 'generateContent',
      requestedModel: 'gemini-2.5-flash',
      engine: 'scripted',
      status: 'completed',
      responseText: 'Release build is green.',
      finishReason: 'STOP',
      responseId: 'resp-1',
      contentCount: 2,
      inputTokens: 10,
      outputTokens: 8,
      totalTokens: 18,
      durationMs: 25,
    });
    expect(isRequestIssue(rows[0])).toBe(false);
    expect(formatRequestPreview(rows[0])).toBe('Release build is green.');
  });

  it('merges request_rejected App Check hint into failed operation rows', () => {
    const events: SandboxEvent[] = [
      aiOp({
        id: 'e-1',
        at: 2000,
        observation: {
          id: 'obs-fail',
          startedAt: 2000,
          status: 'pending',
          ai: { requestedModel: 'gemini-2.5-flash', engine: 'scripted', usageSource: 'scripted' },
        },
      }),
      aiMutation({
        id: 'e-2',
        at: 2005,
        op: 'request_rejected',
        detail: {
          engine: 'scripted',
          code: 401,
          status: 'UNAUTHENTICATED',
          message: 'Firebase App Check token is invalid.',
          hint: 'Call initializeAppCheck(app, ...) before getAI(app).',
        },
      }),
      aiOp({
        id: 'e-3',
        at: 2008,
        result: 'error',
        observation: {
          id: 'obs-fail',
          startedAt: 2000,
          endedAt: 2008,
          status: 'failed',
          ai: { requestedModel: 'gemini-2.5-flash', engine: 'scripted', usageSource: 'scripted' },
          error: { code: 'ai/error' },
        },
      }),
    ];

    const rows = selectAiRequests(events);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'obs-fail',
      status: 'failed',
      errorCode: 401,
      errorStatus: 'UNAUTHENTICATED',
      errorMessage: 'Firebase App Check token is invalid.',
      errorHint: 'Call initializeAppCheck(app, ...) before getAI(app).',
    });
    expect(isRequestIssue(rows[0])).toBe(true);
    expect(formatRequestPreview(rows[0])).toBe(
      '401 UNAUTHENTICATED: Firebase App Check token is invalid.',
    );
  });

  it('merges response_blocked and model_substituted onto standalone broker mutations', () => {
    const events: SandboxEvent[] = [
      aiMutation({
        id: 'm-sub',
        at: 3000,
        op: 'model_substituted',
        path: 'gemini-2.5-flash',
        detail: {
          engine: 'openai',
          requestedModel: 'gemini-2.5-flash',
          effectiveModel: 'qwen3:4b',
          reason: 'catch-all model',
        },
      }),
      aiMutation({
        id: 'm-gen',
        at: 3015,
        op: 'generate_content',
        path: 'gemini-2.5-flash',
        detail: { engine: 'openai', finishReason: 'SAFETY' },
      }),
      aiMutation({
        id: 'm-blk',
        at: 3016,
        op: 'response_blocked',
        path: 'gemini-2.5-flash',
        detail: { engine: 'openai', finishReason: 'SAFETY', finishMessage: 'Blocked by policy.' },
      }),
    ];

    const rows = selectAiRequests(events);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'blocked',
      requestedModel: 'gemini-2.5-flash',
      routedModel: 'qwen3:4b',
      mappingReason: 'catch-all model',
      blockReason: 'SAFETY',
      blockMessage: 'Blocked by policy.',
    });
    expect(isModelSubstituted(rows[0])).toBe(true);
    expect(isRequestIssue(rows[0])).toBe(true);
    expect(formatRequestPreview(rows[0])).toBe('Blocked (SAFETY): Blocked by policy.');
  });

  it('orders requests newest first and filters by query text', () => {
    const events: SandboxEvent[] = [
      aiMutation({ id: 'm-old', at: 1000, op: 'count_tokens', path: 'gemini-2.5-flash', detail: { engine: 'scripted', totalTokens: 12 } }),
      aiMutation({ id: 'm-new', at: 5000, op: 'generate_content', path: 'gemini-2.5-pro', detail: { engine: 'gemini', finishReason: 'STOP' } }),
    ];
    const rows = selectAiRequests(events);
    expect(rows.map((r) => r.id)).toEqual(['m-new', 'm-old']);
    expect(matchesRequestQuery(rows[0], '2.5-pro')).toBe(true);
    expect(matchesRequestQuery(rows[1], '2.5-pro')).toBe(false);
    expect(formatRequestPreview(rows[1])).toBe('12 tokens');
  });

  it('formats engine labels, durations, script matchers, and script query filters', () => {
    expect(formatEngineLabel('scripted')).toBe('Scripted (local)');
    expect(formatEngineLabel('openai')).toBe('OpenAI-compatible loopback');
    expect(formatEngineLabel('gemini')).toBe('Gemini API');
    expect(formatBackendLabel({ engine: 'gemini', keyPresent: true })).toBe(
      'Google AI Gemini API backend',
    );
    expect(formatDuration(0.4)).toBe('< 1 ms');
    expect(formatDuration(85)).toBe('85 ms');
    expect(formatDuration(1450)).toBe('1.45 s');
    expect(formatMatchSummary(null)).toBe('Unconditional (next in queue)');
    expect(formatMatchSummary({ model: 'gemini-2.5-flash', substring: 'ping' })).toBe(
      'model=gemini-2.5-flash + substring="ping"',
    );
    expect(formatMatchSummary({ pattern: '^hello' })).toBe('pattern /^hello/');

    const entry = {
      match: { substring: 'archive status' },
      response: { type: 'text' as const, payload: 'Offline for maintenance.' },
      consumed: false,
    };
    expect(formatScriptResponsePreview(entry.response)).toBe('Offline for maintenance.');
    expect(matchesScriptQuery(entry, 'archive')).toBe(true);
    expect(matchesScriptQuery(entry, 'queued')).toBe(true);
    expect(matchesScriptQuery(entry, 'consumed')).toBe(false);
  });
});
