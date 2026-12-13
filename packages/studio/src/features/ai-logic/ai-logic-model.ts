/**
 * Pure projection, correlation, filtering, and formatting helpers for the
 * Pyric Studio AI Logic inspector.
 */
import { defaultFormatTime } from '@pyric/ui/traffic';
import type {
  SandboxEvent,
  SandboxOperationEvent,
  ServiceMutationEvent,
} from 'pyric/sandbox';
import type {
  AiEngineKind,
  AiLogicStatus,
  AiScriptEntry,
  AiScriptMatch,
  AiScriptResponse,
} from './ai-logic-client.js';

export const FILTER_BAR_THRESHOLD = 8;
export const VIRTUALIZE_THRESHOLD = 40;

export type AiRequestStatus = 'completed' | 'failed' | 'blocked' | 'pending' | 'cancelled';
export type AiRequestOutcomeFilter = 'all' | 'issues';
export type AiScriptStatusFilter = 'all' | 'queued' | 'consumed';

export interface AiRecordedRequest {
  readonly id: string;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly method: string;
  readonly requestedModel: string;
  readonly routedModel?: string;
  readonly reportedModel?: string;
  readonly mappingReason?: string;
  readonly engine: string;
  readonly endpoint?: string;
  readonly status: AiRequestStatus;
  readonly responseText?: string;
  readonly responseTruncated?: boolean;
  readonly finishReason?: string;
  readonly responseId?: string;
  readonly contentCount?: number;
  readonly chunkCount?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly usageSource?: string;
  readonly durationMs?: number;
  readonly firstChunkMs?: number;
  readonly authUid?: string;
  readonly errorCode?: number | string;
  readonly errorStatus?: string;
  readonly errorMessage?: string;
  readonly errorHint?: string;
  readonly blockReason?: string;
  readonly blockMessage?: string;
}

export interface KeyedAiScriptEntry {
  readonly key: string;
  readonly index: number;
  readonly entry: AiScriptEntry;
}

interface MutableRequest {
  id: string;
  seq: number;
  startedAt: number;
  endedAt?: number;
  method: string;
  requestedModel: string;
  routedModel?: string;
  reportedModel?: string;
  mappingReason?: string;
  engine: string;
  endpoint?: string;
  status: AiRequestStatus;
  responseText?: string;
  responseTruncated?: boolean;
  finishReason?: string;
  responseId?: string;
  contentCount?: number;
  chunkCount?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  usageSource?: string;
  durationMs?: number;
  firstChunkMs?: number;
  authUid?: string;
  errorCode?: number | string;
  errorStatus?: string;
  errorMessage?: string;
  errorHint?: string;
  blockReason?: string;
  blockMessage?: string;
  matchedCompletion?: boolean;
  matchedRejection?: boolean;
  matchedBlock?: boolean;
  matchedSubstitution?: boolean;
}

const CORRELATION_WINDOW_MS = 100;

function readString(obj: Record<string, unknown> | undefined, key: string): string | undefined {
  const val = obj?.[key];
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function readNumber(obj: Record<string, unknown> | undefined, key: string): number | undefined {
  const val = obj?.[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function bareModel(model: string): string {
  return model.startsWith('models/') ? model.slice('models/'.length) : model;
}

function normalizeObservationStatus(
  status: NonNullable<SandboxOperationEvent['observation']>['status'] | undefined,
  result: SandboxOperationEvent['result'],
): AiRequestStatus {
  if (status === 'failed') return 'failed';
  if (status === 'cancelled' || status === 'interrupted') return 'cancelled';
  if (status === 'pending') return 'pending';
  if (status === 'completed') return 'completed';
  return result === 'error' || result === 'deny' ? 'failed' : 'completed';
}

function methodFamilyMatches(method: string, op: string): boolean {
  if (op === 'generate_content') return method === 'generateContent';
  if (op === 'stream_generate_content') return method === 'generateContentStream';
  if (op === 'count_tokens') return method === 'countTokens';
  if (op === 'response_blocked' || op === 'model_substituted') {
    return method === 'generateContent' || method === 'generateContentStream';
  }
  return true;
}

function mutationOpToMethod(op: string): string {
  switch (op) {
    case 'generate_content':
      return 'generateContent';
    case 'stream_generate_content':
      return 'generateContentStream';
    case 'count_tokens':
      return 'countTokens';
    case 'request_rejected':
      return 'requestRejected';
    case 'response_blocked':
      return 'responseBlocked';
    case 'model_substituted':
      return 'modelSubstituted';
    default:
      return op;
  }
}

function applyMutationToRequest(target: MutableRequest, event: ServiceMutationEvent): void {
  const detail = event.detail;
  const engine = readString(detail, 'engine');
  if (engine && (target.engine === 'unknown' || !target.engine)) {
    target.engine = engine;
  }
  const baseUrl = readString(detail, 'baseUrl');
  if (baseUrl && !target.endpoint) {
    target.endpoint = baseUrl;
  }

  switch (event.op) {
    case 'generate_content': {
      target.matchedCompletion = true;
      const finishReason = readString(detail, 'finishReason');
      if (finishReason) target.finishReason = finishReason;
      const responseId = readString(detail, 'responseId');
      if (responseId) target.responseId = responseId;
      const contentCount = readNumber(detail, 'contentCount');
      if (contentCount !== undefined) target.contentCount = contentCount;
      const totalTokenCount = readNumber(detail, 'totalTokenCount');
      if (totalTokenCount !== undefined && target.totalTokens === undefined) {
        target.totalTokens = totalTokenCount;
      }
      break;
    }
    case 'stream_generate_content': {
      target.matchedCompletion = true;
      const contentCount = readNumber(detail, 'contentCount');
      if (contentCount !== undefined) target.contentCount = contentCount;
      const chunkCount = readNumber(detail, 'chunkCount');
      if (chunkCount !== undefined) target.chunkCount = chunkCount;
      break;
    }
    case 'count_tokens': {
      target.matchedCompletion = true;
      const totalTokens = readNumber(detail, 'totalTokens');
      if (totalTokens !== undefined && target.totalTokens === undefined) {
        target.totalTokens = totalTokens;
      }
      break;
    }
    case 'request_rejected': {
      target.matchedRejection = true;
      target.status = 'failed';
      const code = readNumber(detail, 'code') ?? readString(detail, 'code');
      if (code !== undefined) target.errorCode = code;
      const status = readString(detail, 'status');
      if (status) target.errorStatus = status;
      const message = readString(detail, 'message');
      if (message) target.errorMessage = message;
      const hint = readString(detail, 'hint');
      if (hint) target.errorHint = hint;
      break;
    }
    case 'response_blocked': {
      target.matchedBlock = true;
      if (target.status !== 'failed') {
        target.status = 'blocked';
      }
      const blockReason = readString(detail, 'finishReason') ?? readString(detail, 'blockReason');
      if (blockReason) target.blockReason = blockReason;
      const blockMessage = readString(detail, 'finishMessage');
      if (blockMessage) target.blockMessage = blockMessage;
      break;
    }
    case 'model_substituted': {
      target.matchedSubstitution = true;
      const effectiveModel = readString(detail, 'effectiveModel');
      if (effectiveModel && !target.routedModel) target.routedModel = effectiveModel;
      const reason = readString(detail, 'reason');
      if (reason && !target.mappingReason) target.mappingReason = reason;
      break;
    }
  }
}

function findMatchingRequest(
  requests: readonly MutableRequest[],
  event: ServiceMutationEvent,
): MutableRequest | undefined {
  const model = event.path ? bareModel(event.path) : '';
  return requests.find((req) => {
    if (model && bareModel(req.requestedModel) !== model) return false;
    if (!methodFamilyMatches(req.method, event.op)) return false;
    if (
      (event.op === 'generate_content' ||
        event.op === 'stream_generate_content' ||
        event.op === 'count_tokens') &&
      req.matchedCompletion
    ) {
      return false;
    }
    if (event.op === 'request_rejected' && (req.matchedRejection || req.status !== 'failed')) {
      return false;
    }
    if (event.op === 'response_blocked' && req.matchedBlock) return false;
    if (event.op === 'model_substituted' && req.matchedSubstitution) return false;
    const end = req.endedAt ?? req.startedAt;
    return event.at >= req.startedAt - CORRELATION_WINDOW_MS && event.at <= end + CORRELATION_WINDOW_MS;
  });
}

function buildRequestFromMutation(event: ServiceMutationEvent, seq: number): MutableRequest {
  const detail = event.detail;
  const req: MutableRequest = {
    id: event.id,
    seq,
    startedAt: event.at,
    endedAt: event.at,
    method: mutationOpToMethod(event.op),
    requestedModel: event.path ?? readString(detail, 'requestedModel') ?? 'unknown',
    engine: readString(detail, 'engine') ?? 'unknown',
    endpoint: readString(detail, 'baseUrl'),
    status: event.op === 'request_rejected' ? 'failed' : event.op === 'response_blocked' ? 'blocked' : 'completed',
    authUid: event.auth && typeof event.auth === 'object' ? event.auth.uid : undefined,
  };
  applyMutationToRequest(req, event);
  return req;
}

/**
 * Project raw `SandboxEvent`s into deduplicated AI Logic request records,
 * collapsing streaming `operation` updates by `observation.id` and merging
 * correlated broker `service_mutation` details (errors, hints, blocks,
 * model substitutions) without duplicating rows.
 */
export function selectAiRequests(events: readonly SandboxEvent[]): AiRecordedRequest[] {
  const byOpId = new Map<string, MutableRequest>();
  const opList: MutableRequest[] = [];
  const mutations: Array<{ event: ServiceMutationEvent; seq: number }> = [];

  for (let seq = 0; seq < events.length; seq++) {
    const event = events[seq];
    if (event.kind === 'operation' && event.service === 'ai') {
      const obs = event.observation;
      const key = obs?.id ?? event.id;
      const existing = byOpId.get(key);
      const ai = obs?.ai;
      const nextStatus = normalizeObservationStatus(obs?.status, event.result);
      const authUid = event.auth && typeof event.auth === 'object' ? event.auth.uid : undefined;
      if (!existing) {
        const entry: MutableRequest = {
          id: key,
          seq,
          startedAt: obs?.startedAt ?? event.at,
          endedAt: obs?.endedAt ?? (nextStatus === 'pending' ? undefined : event.at),
          method: event.method,
          requestedModel: ai?.requestedModel ?? event.path ?? 'unknown',
          routedModel: ai?.routedModel,
          reportedModel: ai?.reportedModel,
          mappingReason: ai?.mappingReason,
          engine: ai?.engine ?? 'unknown',
          endpoint: ai?.endpoint,
          status: nextStatus,
          responseText: obs?.response?.text,
          responseTruncated: obs?.response?.truncated,
          inputTokens: ai?.inputTokens,
          outputTokens: ai?.outputTokens,
          totalTokens: ai?.totalTokens,
          usageSource: ai?.usageSource,
          durationMs: ai?.durationMs ?? event.durationMs,
          firstChunkMs: ai?.firstChunkMs,
          authUid,
          errorCode: obs?.error?.code,
        };
        byOpId.set(key, entry);
        opList.push(entry);
      } else {
        existing.seq = seq;
        if (obs?.endedAt !== undefined) existing.endedAt = obs.endedAt;
        else if (nextStatus !== 'pending') existing.endedAt = event.at;
        existing.status = nextStatus;
        if (ai) {
          if (ai.requestedModel) existing.requestedModel = ai.requestedModel;
          if (ai.routedModel) existing.routedModel = ai.routedModel;
          if (ai.reportedModel) existing.reportedModel = ai.reportedModel;
          if (ai.mappingReason) existing.mappingReason = ai.mappingReason;
          if (ai.engine && ai.engine !== 'unknown') existing.engine = ai.engine;
          if (ai.endpoint) existing.endpoint = ai.endpoint;
          if (ai.inputTokens !== undefined) existing.inputTokens = ai.inputTokens;
          if (ai.outputTokens !== undefined) existing.outputTokens = ai.outputTokens;
          if (ai.totalTokens !== undefined) existing.totalTokens = ai.totalTokens;
          if (ai.usageSource && ai.usageSource !== 'unknown') existing.usageSource = ai.usageSource;
          if (ai.durationMs !== undefined) existing.durationMs = ai.durationMs;
          if (ai.firstChunkMs !== undefined) existing.firstChunkMs = ai.firstChunkMs;
        }
        if (event.durationMs !== undefined && existing.durationMs === undefined) {
          existing.durationMs = event.durationMs;
        }
        if (obs?.response) {
          existing.responseText = obs.response.text;
          existing.responseTruncated = obs.response.truncated;
        }
        if (obs?.error?.code) {
          existing.errorCode = obs.error.code;
        }
        if (authUid && !existing.authUid) {
          existing.authUid = authUid;
        }
      }
    } else if (event.kind === 'service_mutation' && event.service === 'ai') {
      mutations.push({ event, seq });
    }
  }

  const standalone: MutableRequest[] = [];
  const auxiliary: Array<{ event: ServiceMutationEvent; seq: number }> = [];

  for (const item of mutations) {
    const { event, seq } = item;
    const matchedOp = findMatchingRequest(opList, event);
    if (matchedOp) {
      applyMutationToRequest(matchedOp, event);
      continue;
    }
    if (event.op === 'response_blocked' || event.op === 'model_substituted') {
      auxiliary.push(item);
    } else {
      standalone.push(buildRequestFromMutation(event, seq));
    }
  }

  for (const { event, seq } of auxiliary) {
    const matchedStandalone = findMatchingRequest(standalone, event);
    if (matchedStandalone) {
      applyMutationToRequest(matchedStandalone, event);
    } else {
      standalone.push(buildRequestFromMutation(event, seq));
    }
  }

  const all = [...opList, ...standalone];
  all.sort((a, b) => (b.startedAt !== a.startedAt ? b.startedAt - a.startedAt : b.seq - a.seq));
  return all.map(
    ({
      seq: _seq,
      matchedCompletion: _mc,
      matchedRejection: _mr,
      matchedBlock: _mb,
      matchedSubstitution: _ms,
      ...record
    }) => record,
  );
}

export function isRequestIssue(req: AiRecordedRequest): boolean {
  return req.status === 'failed' || req.status === 'blocked' || req.status === 'cancelled';
}

export function isModelSubstituted(req: AiRecordedRequest): boolean {
  return (
    req.routedModel !== undefined &&
    bareModel(req.routedModel) !== bareModel(req.requestedModel)
  );
}

export function formatEngineLabel(engine: AiEngineKind | string): string {
  switch (engine) {
    case 'scripted':
      return 'Scripted (local)';
    case 'openai':
      return 'OpenAI-compatible loopback';
    case 'gemini':
      return 'Gemini API';
    case 'custom':
      return 'Custom engine';
    default:
      return engine;
  }
}

export function formatBackendLabel(status: AiLogicStatus): string {
  switch (status.engine) {
    case 'scripted':
      return 'Local scripted answer engine (zero network I/O)';
    case 'openai':
      return 'OpenAI-compatible proxy backend';
    case 'gemini':
      return 'Google AI Gemini API backend';
    case 'custom':
      return 'Custom AnswerEngine';
  }
}

export function formatDuration(ms: number | undefined): string | null {
  if (ms === undefined || !Number.isFinite(ms)) return null;
  if (ms < 1) return '< 1 ms';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function formatShortTime(timestampMs: number): string {
  return defaultFormatTime(timestampMs);
}

export function formatIsoTimestamp(timestampMs: number): string {
  return new Date(timestampMs).toISOString();
}

export function formatRequestPreview(req: AiRecordedRequest): string {
  if (req.status === 'failed') {
    const codePart = req.errorCode !== undefined ? `${req.errorCode} ` : '';
    const statusPart = req.errorStatus ? `${req.errorStatus}: ` : '';
    if (req.errorMessage) return `${codePart}${statusPart}${req.errorMessage}`.trim();
    if (req.errorStatus || req.errorCode !== undefined) return `${codePart}${req.errorStatus ?? 'Request failed'}`.trim();
    return 'Request failed';
  }
  if (req.status === 'blocked') {
    const reason = req.blockReason ?? 'response_blocked';
    return req.blockMessage ? `Blocked (${reason}): ${req.blockMessage}` : `Blocked (${reason})`;
  }
  if (req.status === 'cancelled') {
    return req.responseText ? `Cancelled: ${req.responseText.replace(/\s+/g, ' ').trim()}` : 'Request cancelled';
  }
  if (req.status === 'pending') {
    if (req.responseText) return req.responseText.replace(/\s+/g, ' ').trim();
    return 'In progress...';
  }
  if (req.method === 'countTokens') {
    return req.totalTokens !== undefined ? `${req.totalTokens} tokens` : 'Token count completed';
  }
  if (req.responseText) {
    return req.responseText.replace(/\s+/g, ' ').trim();
  }
  if (req.finishReason) {
    return `finishReason=${req.finishReason}`;
  }
  if (req.totalTokens !== undefined) {
    return `${req.totalTokens} tokens`;
  }
  return 'Completed';
}

export function formatMatchSummary(match: AiScriptMatch): string {
  if (match === null) return 'Unconditional (next in queue)';
  if ('pattern' in match && typeof match.pattern === 'string') {
    return `pattern /${match.pattern}/`;
  }
  const parts: string[] = [];
  if ('model' in match && typeof match.model === 'string' && match.model.length > 0) {
    parts.push(`model=${match.model}`);
  }
  if ('substring' in match && typeof match.substring === 'string' && match.substring.length > 0) {
    parts.push(`substring="${match.substring}"`);
  }
  return parts.length > 0 ? parts.join(' + ') : 'Custom predicate matcher';
}

export function formatScriptResponsePreview(response: AiScriptResponse): string {
  if (response.type === 'text') {
    return response.payload.replace(/\s+/g, ' ').trim() || '(empty string)';
  }
  if (response.type === 'error') {
    return `${response.payload.code}: ${response.payload.message}`;
  }
  try {
    return JSON.stringify(response.payload);
  } catch {
    return String(response.payload);
  }
}

export function keyScriptEntries(scripts: readonly AiScriptEntry[]): KeyedAiScriptEntry[] {
  return scripts.map((entry, index) => ({
    key: `script-${index}-${entry.response.type}-${formatMatchSummary(entry.match)}`,
    index,
    entry,
  }));
}

export function matchesRequestQuery(req: AiRecordedRequest, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const hay = [
    req.method,
    req.requestedModel,
    req.routedModel,
    req.reportedModel,
    req.engine,
    req.status,
    req.responseText,
    req.errorMessage,
    req.errorStatus,
    req.errorCode !== undefined ? String(req.errorCode) : undefined,
    req.blockReason,
    req.finishReason,
    req.responseId,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

export function matchesScriptQuery(entry: AiScriptEntry, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const hay = [
    entry.response.type,
    entry.consumed ? 'consumed' : 'queued',
    formatMatchSummary(entry.match),
    formatScriptResponsePreview(entry.response),
  ]
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

export function pluralCount(n: number, singular: string, plural: string): string {
  return `${n} ${n === 1 ? singular : plural}`;
}
