/**
 * Durable snapshot serialization and validation for `pyric/ai`'s local
 * `ScriptedEngine` queue.
 *
 * Only deterministic scripted queue entries (`match`, `respond`, `consumed`)
 * are persisted. Upstream provider keys (`apiKey`), `fetch` handlers, and
 * external credentials are never serialized.
 */
import type {
  GenerateContentRequest,
  RawEnvelope,
  ScriptEntry,
  ScriptMatcher,
  ScriptRespond,
} from './broker/types.js';

export const MAX_AI_SCRIPT_ENTRIES = 1024;

export interface AiScriptSelectorMatch {
  substring?: string;
  model?: string;
}

export type SerializedAiScriptMatcher =
  | { kind: 'substring'; value: string }
  | { kind: 'regex'; source: string; flags: string }
  | { kind: 'selector'; substring?: string; model?: string }
  | { kind: 'opaque' };

export interface SerializedAiScriptSlot {
  match?: SerializedAiScriptMatcher;
  respond: ScriptRespond;
  consumed: boolean;
}

export interface AiSnapshot {
  version: 1;
  scripts: SerializedAiScriptSlot[];
}

type DescribedMatcher = ((req: GenerateContentRequest, model?: string) => boolean) & {
  aiLogicMatch?: AiScriptSelectorMatch;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function bareModel(model: string): string {
  return model.startsWith('models/') ? model.slice('models/'.length) : model;
}

function allRequestText(req: GenerateContentRequest): string {
  return (req.contents ?? [])
    .flatMap((content) => content.parts ?? [])
    .map((part) => part.text ?? '')
    .join('');
}

/** Reconstruct a selector predicate carrying `aiLogicMatch` so `ai_logic.scripts` reads it back cleanly. */
export function buildSelectorMatcher(match: AiScriptSelectorMatch): ScriptMatcher | undefined {
  const { substring, model } = match;
  if (substring !== undefined && model !== undefined) {
    const fn: DescribedMatcher = (req, requestedModel) => {
      const namesModel =
        requestedModel !== undefined && bareModel(requestedModel) === bareModel(model);
      return allRequestText(req).includes(substring) && namesModel;
    };
    fn.aiLogicMatch = { substring, model };
    return fn;
  }
  if (model !== undefined) {
    const fn: DescribedMatcher = (_req, requestedModel) =>
      requestedModel !== undefined && bareModel(requestedModel) === bareModel(model);
    fn.aiLogicMatch = { model };
    return fn;
  }
  return substring;
}

function isPlainJsonValue(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isPlainJsonValue);
  if (isPlainRecord(value)) {
    return Object.values(value).every((entry) => entry === undefined || isPlainJsonValue(entry));
  }
  return false;
}

function isSerializedMatcher(value: unknown): value is SerializedAiScriptMatcher {
  if (!isPlainRecord(value)) return false;
  if (value.kind === 'substring') return typeof value.value === 'string';
  if (value.kind === 'regex') {
    if (typeof value.source !== 'string' || typeof value.flags !== 'string') return false;
    try {
      new RegExp(value.source, value.flags);
      return true;
    } catch {
      return false;
    }
  }
  if (value.kind === 'selector') {
    const validSubstring = value.substring === undefined || typeof value.substring === 'string';
    const validModel = value.model === undefined || typeof value.model === 'string';
    return validSubstring && validModel;
  }
  return value.kind === 'opaque';
}

function isScriptRespond(value: unknown): value is ScriptRespond {
  if (!isPlainRecord(value)) return false;
  if ('candidates' in value && Array.isArray(value.candidates)) {
    return isPlainJsonValue(value);
  }
  if ('promptFeedback' in value && isPlainRecord(value.promptFeedback)) {
    return isPlainJsonValue(value);
  }
  if ('text' in value) return typeof value.text === 'string';
  if ('json' in value) return isPlainJsonValue(value.json);
  if ('chunks' in value) {
    return Array.isArray(value.chunks) && value.chunks.every((chunk) => typeof chunk === 'string');
  }
  if ('functionCall' in value) {
    const fc = value.functionCall;
    return (
      isPlainRecord(fc) &&
      typeof fc.name === 'string' &&
      isPlainRecord(fc.args) &&
      isPlainJsonValue(fc.args)
    );
  }
  if ('error' in value) {
    const err = value.error;
    return (
      isPlainRecord(err) &&
      typeof err.code === 'number' &&
      Number.isFinite(err.code) &&
      typeof err.message === 'string' &&
      typeof err.status === 'string' &&
      (err.details === undefined || (Array.isArray(err.details) && isPlainJsonValue(err.details)))
    );
  }
  return false;
}

function isSerializedSlot(value: unknown): value is SerializedAiScriptSlot {
  if (!isPlainRecord(value)) return false;
  if (typeof value.consumed !== 'boolean') return false;
  if (value.match !== undefined && !isSerializedMatcher(value.match)) return false;
  return isScriptRespond(value.respond);
}

/** Validate a serialized AI Logic scripted-queue snapshot. */
export function isAiSnapshot(raw: unknown): raw is AiSnapshot {
  if (!isPlainRecord(raw)) return false;
  if (raw.version !== 1) return false;
  if (!Array.isArray(raw.scripts) || raw.scripts.length > MAX_AI_SCRIPT_ENTRIES) return false;
  return raw.scripts.every(isSerializedSlot);
}

/** True when an AI Logic snapshot holds at least one scripted entry. */
export function hasAiSnapshotData(snapshot: AiSnapshot): boolean {
  return snapshot.scripts.length > 0;
}

/** Serialize one `ScriptedEngine` slot into plain JSON without closures or credentials. */
export function serializeAiScriptSlot(slot: {
  entry: ScriptEntry;
  consumed: boolean;
}): SerializedAiScriptSlot {
  const respond = structuredClone(slot.entry.respond) as ScriptRespond | RawEnvelope;
  const serialized: SerializedAiScriptSlot = {
    respond,
    consumed: slot.consumed,
  };
  const match = slot.entry.match;
  if (typeof match === 'string') {
    serialized.match = { kind: 'substring', value: match };
  } else if (match instanceof RegExp) {
    serialized.match = { kind: 'regex', source: match.source, flags: match.flags };
  } else if (typeof match === 'function') {
    const described = (match as DescribedMatcher).aiLogicMatch;
    if (described !== undefined && isPlainRecord(described)) {
      const selector: SerializedAiScriptMatcher = { kind: 'selector' };
      if (typeof described.substring === 'string') selector.substring = described.substring;
      if (typeof described.model === 'string') selector.model = described.model;
      serialized.match = selector;
    } else {
      serialized.match = { kind: 'opaque' };
    }
  }
  return serialized;
}

/** Rehydrate a serialized script slot back into an executable `ScriptedEngine` queue slot. */
export function deserializeAiScriptSlot(slot: SerializedAiScriptSlot): {
  entry: ScriptEntry;
  consumed: boolean;
} {
  let match: ScriptMatcher | undefined;
  if (slot.match !== undefined) {
    if (slot.match.kind === 'substring') {
      match = slot.match.value;
    } else if (slot.match.kind === 'regex') {
      match = new RegExp(slot.match.source, slot.match.flags);
    } else if (slot.match.kind === 'selector') {
      match = buildSelectorMatcher({
        ...(slot.match.substring !== undefined ? { substring: slot.match.substring } : {}),
        ...(slot.match.model !== undefined ? { model: slot.match.model } : {}),
      });
    } else {
      // Opaque programmatic predicate cannot be reconstructed from JSON; never matches.
      match = () => false;
    }
  }
  const entry: ScriptEntry =
    match === undefined
      ? { respond: structuredClone(slot.respond) }
      : { match, respond: structuredClone(slot.respond) };
  return { entry, consumed: slot.consumed };
}
