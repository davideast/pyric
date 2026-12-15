/**
 * Credential and sensitive-value sanitization for shareable repro files.
 *
 * Keeps sandbox behavior deterministic across capture and replay while ensuring
 * upstream API keys, credentialed proxy URLs, real non-sandbox App Check JWTs,
 * sensitive Cloud Functions task headers, and live-mode observed payloads are
 * never written into a repro file.
 */
import type { ObservedCall } from 'pyric/sandbox';
import { isCheckpointEnvelope, type Checkpoint } from 'pyric/sandbox/checkpoints';
import {
  consumedTokenDiffKey,
  normalizeAppCheckSnapshot,
  SANDBOX_JWT_KID,
} from 'pyric/sandbox/internal';
import { redactUrl } from 'pyric/ai/internal';
import { sanitizeFunctionsTaskHeaders } from 'pyric/functions/internal';
import type {
  AiAppCheckWire,
  AiEngineConfigWire,
  AiStreamSubMessage,
  InboundMessage,
  OutboundMessage,
} from '../worker/protocol.js';
import { cloneReproValue, defineOwnField, isPlainObject, jwtParts } from './format.js';

/**
 * Stand-in for a real upstream (non-sandbox) App Check JWT stripped from a
 * recorded frame. Refused identically by the sandbox App Check gate (`401`)
 * without leaking the original bearer token.
 */
export const REDACTED_NON_SANDBOX_APP_CHECK_TOKEN = 'redacted-non-sandbox-app-check-token';

/** True when `token` is a Pyric sandbox App Check JWT rather than a real upstream token. */
export function isSandboxAppCheckToken(token: string): boolean {
  const parts = jwtParts(token);
  if (parts === null) return false;
  return parts.header.kid === SANDBOX_JWT_KID && parts.claims.provider === 'pyric-sandbox';
}

/** True when `value` is a decoded JWT that was not issued by the Pyric App Check sandbox. */
export function isNonSandboxJwt(value: string): boolean {
  return jwtParts(value) !== null && !isSandboxAppCheckToken(value);
}

/** Strip Firebase/Google `apiKey` from captured app options while keeping backend routing keys. */
export function sanitizeAppOptions(
  options: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (options === null || options === undefined) return null;
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    if (key === 'apiKey') continue;
    defineOwnField(clean, key, cloneReproValue(value));
  }
  return clean;
}

/** Strip upstream API keys and URL credentials from AI engine wire configs. */
export function sanitizeAiEngineWire(
  engine: AiEngineConfigWire | undefined,
): AiEngineConfigWire | undefined {
  if (engine === undefined) return undefined;
  if (engine.kind === 'gemini') {
    const clean: Extract<AiEngineConfigWire, { kind: 'gemini' }> = { kind: 'gemini' };
    if (typeof engine.baseUrl === 'string') {
      clean.baseUrl = redactUrl(engine.baseUrl);
    }
    return clean;
  }
  if (engine.kind === 'openai') {
    const clean: Extract<AiEngineConfigWire, { kind: 'openai' }> = { kind: 'openai' };
    if (typeof engine.baseUrl === 'string') {
      clean.baseUrl = redactUrl(engine.baseUrl);
    }
    if (engine.model !== undefined) clean.model = engine.model;
    if (engine.modelMap !== undefined) {
      clean.modelMap = cloneReproValue(engine.modelMap) as Record<string, string>;
    }
    return clean;
  }
  return cloneReproValue(engine) as AiEngineConfigWire;
}

function sanitizeAiAppCheckWire(
  claim: AiAppCheckWire | undefined,
): AiAppCheckWire | undefined {
  if (claim === undefined) return undefined;
  if (typeof claim.token === 'string' && isNonSandboxJwt(claim.token)) {
    return { ...claim, token: REDACTED_NON_SANDBOX_APP_CHECK_TOKEN };
  }
  return claim;
}

/** Replace any non-sandbox raw JWT used as a consumed App Check token id with a stable digest key. */
export function sanitizeConsumedAppCheckTokenId(tokenId: string): string {
  return isNonSandboxJwt(tokenId) ? consumedTokenDiffKey(tokenId) : tokenId;
}

function recordedObservedOutcome(outcome: ObservedCall['outcome']): ObservedCall['outcome'] {
  if (outcome.status !== 'error') return outcome;
  const { message: _message, ...answer } = outcome;
  return answer;
}

function sanitizeObserveFrame(
  frame: Extract<InboundMessage, { t: 'observe' }>,
): Extract<InboundMessage, { t: 'observe' }> {
  const { sessionData: _sessionData, ...restFrame } = frame;
  const { writeData: _writeData, document: _document, account, outcome, ...rest } = restFrame.call;
  const call = { ...rest, outcome: recordedObservedOutcome(outcome) };
  if (account === undefined) return { ...restFrame, call };
  const { claims: _claims, ...named } = account;
  return { ...restFrame, call: { ...call, account: named } };
}

function isAiStreamSub(frame: InboundMessage): frame is AiStreamSubMessage & InboundMessage {
  return frame.t === 'sub' && isPlainObject(frame.target) && frame.target.service === 'ai';
}

/**
 * Return a copy of `frame` safe to persist in a repro log without mutating the
 * caller's live frame.
 */
export function sanitizeInboundFrame(frame: InboundMessage): InboundMessage {
  let clean: InboundMessage = frame;
  if (typeof frame.appCheckToken === 'string' && isNonSandboxJwt(frame.appCheckToken)) {
    clean = { ...frame, appCheckToken: REDACTED_NON_SANDBOX_APP_CHECK_TOKEN };
  }
  if (clean.t === 'observe') {
    return sanitizeObserveFrame(clean);
  }
  if (clean.t === 'appConfig') {
    return { ...clean, options: sanitizeAppOptions(clean.options) ?? {} };
  }
  if (
    clean.t === 'op' &&
    (clean.method === 'ai.generateContent' || clean.method === 'ai.countTokens')
  ) {
    const engine = sanitizeAiEngineWire(clean.engine);
    const appCheck = sanitizeAiAppCheckWire(clean.appCheck);
    if (engine !== clean.engine || appCheck !== clean.appCheck) {
      const next = { ...clean };
      if (engine !== undefined) next.engine = engine;
      else delete next.engine;
      if (appCheck !== undefined) next.appCheck = appCheck;
      return next;
    }
    return clean;
  }
  if (isAiStreamSub(clean)) {
    const engine = sanitizeAiEngineWire(clean.engine);
    const appCheck = sanitizeAiAppCheckWire(clean.appCheck);
    if (engine !== clean.engine || appCheck !== clean.appCheck) {
      const next = { ...clean };
      if (engine !== undefined) next.engine = engine;
      else delete next.engine;
      if (appCheck !== undefined) next.appCheck = appCheck;
      return next;
    }
    return clean;
  }
  if (clean.t === 'op' && clean.method === 'appCheck.consumeToken') {
    const tokenId = sanitizeConsumedAppCheckTokenId(clean.tokenId);
    if (tokenId !== clean.tokenId) {
      return { ...clean, tokenId };
    }
  }
  if (clean.t === 'op' && clean.method === 'importState') {
    const bundle = sanitizeCheckpointBundleString(clean.bundle);
    if (bundle !== clean.bundle) {
      return { ...clean, bundle };
    }
  }
  return clean;
}

function sanitizeCheckpointBundleString(bundle: string): string {
  try {
    const parsed: unknown = JSON.parse(bundle);
    if (!isCheckpointEnvelope(parsed)) return bundle;
    const sanitized = sanitizeCheckpointForRepro(parsed);
    return sanitized === parsed ? bundle : JSON.stringify(sanitized);
  } catch {
    return bundle;
  }
}

/**
 * Return a copy of an outbound frame safe to persist in a repro log.
 * Sanitizes checkpoint bundles returned by `exportState` so live non-sandbox
 * App Check JWTs or sensitive task headers never leak into recorded replies.
 */
export function sanitizeOutboundFrame(frame: OutboundMessage): OutboundMessage {
  if (frame.t !== 'res' || !frame.ok || !isPlainObject(frame.value)) return frame;
  const rawBundle = frame.value.bundle;
  if (typeof rawBundle !== 'string') return frame;
  const sanitizedBundle = sanitizeCheckpointBundleString(rawBundle);
  if (sanitizedBundle === rawBundle) return frame;
  return {
    ...frame,
    value: { ...frame.value, bundle: sanitizedBundle },
  };
}

/** Ensure checkpoint slices carried in a repro never retain real non-sandbox JWTs or credential headers. */
export function sanitizeCheckpointForRepro(checkpoint: Checkpoint): Checkpoint {
  const rawState = checkpoint.state;
  if (!isPlainObject(rawState)) return checkpoint;
  let nextState: Checkpoint['state'] | undefined;

  const appCheck = rawState['app-check'];
  if (appCheck !== undefined && Array.isArray(appCheck.consumedTokens)) {
    let changed = false;
    const seen = new Set<string>();
    const consumedTokens: string[] = [];
    for (const tokenId of appCheck.consumedTokens) {
      const safe = sanitizeConsumedAppCheckTokenId(tokenId);
      if (safe !== tokenId) changed = true;
      if (!seen.has(safe)) {
        seen.add(safe);
        consumedTokens.push(safe);
      }
    }
    if (changed) {
      const sanitized = { ...appCheck, consumedTokens };
      // Re-normalize after redaction so `redacted-jwt:...` keys keep the
      // sorted order `captureCheckpoint` and `exportState` emit on replay.
      const normalized = normalizeAppCheckSnapshot(sanitized) ?? {
        ...sanitized,
        consumedTokens: [...consumedTokens].sort(),
      };
      nextState = {
        ...(nextState ?? rawState),
        'app-check': normalized,
      };
    }
  }

  const functionsState = rawState.functions;
  if (functionsState !== undefined && Array.isArray(functionsState.taskQueues)) {
    let changed = false;
    const taskQueues = functionsState.taskQueues.map(([queueKey, queue]) => {
      let queueChanged = false;
      const tasks = queue.tasks.map((task) => {
        if (task.headers === undefined) return task;
        const sanitizedHeaders = sanitizeFunctionsTaskHeaders(task.headers);
        if (JSON.stringify(sanitizedHeaders) === JSON.stringify(task.headers)) return task;
        queueChanged = true;
        const copy = { ...task, headers: sanitizedHeaders ?? {} };
        return copy;
      });
      if (!queueChanged) return [queueKey, queue] as typeof functionsState.taskQueues[number];
      changed = true;
      return [queueKey, { ...queue, tasks }] as typeof functionsState.taskQueues[number];
    });
    if (changed) {
      nextState = {
        ...(nextState ?? rawState),
        functions: {
          ...functionsState,
          taskQueues,
        },
      };
    }
  }

  if (nextState === undefined) return checkpoint;
  return { ...checkpoint, state: nextState };
}
