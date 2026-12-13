/**
 * Typed AI Logic client over the existing `callTool(live.db, ...)` worker
 * transport. Wraps each call in a bounded deadline so an unresponsive worker or
 * dropped bridge frame surfaces an actionable error instead of hanging Studio.
 *
 * Security boundary: `ai_logic.status` only ever returns `keyPresent: boolean`,
 * never any key value, prefix, or length.
 */
import { callTool, type ClientDb } from '@pyric/cli/serve/worker';

export type AiEngineKind = 'scripted' | 'openai' | 'gemini' | 'custom';

export interface AiLogicStatus {
  readonly engine: AiEngineKind;
  readonly model?: string;
  readonly upstream?: string;
  readonly keyPresent: boolean;
}

export type AiScriptMatch =
  | null
  | { readonly substring?: string; readonly model?: string }
  | { readonly pattern: string }
  | Readonly<Record<string, never>>;

export type AiScriptResponse =
  | { readonly type: 'text'; readonly payload: string }
  | { readonly type: 'json'; readonly payload: unknown }
  | { readonly type: 'error'; readonly payload: { readonly code: number; readonly message: string } }
  | { readonly type: 'raw'; readonly payload: unknown };

export interface AiScriptEntry {
  readonly match: AiScriptMatch;
  readonly response: AiScriptResponse;
  readonly consumed: boolean;
}

export interface AiScriptsSnapshot {
  readonly available: boolean;
  readonly unavailableReason?: string;
  readonly scripts: readonly AiScriptEntry[];
}

const AI_LOGIC_RPC_TIMEOUT_MS = 10_000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `Timed out waiting for ${label} after ${Math.round(timeoutMs / 1000)}s. Confirm the sandbox worker or hosted server is running and retry.`,
        ),
      );
    }, timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function normalizeEngineKind(raw: unknown): AiEngineKind {
  if (raw === 'scripted' || raw === 'openai' || raw === 'gemini' || raw === 'custom') {
    return raw;
  }
  return 'scripted';
}

export async function getAiLogicStatus(
  db: ClientDb,
  timeoutMs = AI_LOGIC_RPC_TIMEOUT_MS,
): Promise<AiLogicStatus> {
  const res = await withTimeout(callTool(db, 'ai_logic.status', {}), timeoutMs, 'ai_logic.status');
  if (!res.ok) {
    throw new Error(res.summary || 'Failed to read AI Logic engine status.');
  }
  const data = (res.data ?? {}) as Record<string, unknown>;
  const status: AiLogicStatus = {
    engine: normalizeEngineKind(data.engine),
    keyPresent: data.keyPresent === true,
    ...(typeof data.model === 'string' && data.model.length > 0 ? { model: data.model } : {}),
    ...(typeof data.upstream === 'string' && data.upstream.length > 0
      ? { upstream: data.upstream }
      : {}),
  };
  return status;
}

export async function listAiLogicScripts(
  db: ClientDb,
  timeoutMs = AI_LOGIC_RPC_TIMEOUT_MS,
): Promise<AiScriptsSnapshot> {
  const res = await withTimeout(
    callTool(db, 'ai_logic.scripts', {}),
    timeoutMs,
    'ai_logic.scripts',
  );
  if (!res.ok) {
    const summary = res.summary || 'Scripted queue is unavailable for the active engine.';
    if (/requires the scripted engine|unavailable/i.test(summary)) {
      return {
        available: false,
        unavailableReason: summary,
        scripts: [],
      };
    }
    throw new Error(summary);
  }
  const data = res.data as { scripts?: AiScriptEntry[] } | undefined;
  return {
    available: true,
    scripts: Array.isArray(data?.scripts) ? data.scripts : [],
  };
}

export async function clearAiLogicScripts(
  db: ClientDb,
  timeoutMs = AI_LOGIC_RPC_TIMEOUT_MS,
): Promise<{ readonly summary: string }> {
  const res = await withTimeout(
    callTool(db, 'ai_logic.clearScripts', {}),
    timeoutMs,
    'ai_logic.clearScripts',
  );
  if (!res.ok) {
    throw new Error(res.summary || 'Failed to clear scripted AI Logic responses.');
  }
  return { summary: res.summary || 'Cleared the scripted response queue.' };
}
