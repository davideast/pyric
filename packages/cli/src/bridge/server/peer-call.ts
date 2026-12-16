import { randomUUID } from 'node:crypto';
import type { ToolResult } from 'pyric/sandbox/internal';
import type { BridgeMessage, MethodCallResponse, ToolCallResponse } from '../protocol.js';
import { hasValidToolReply } from './reply-envelope.js';

interface PendingPeerCall {
  id: string;
  resolve: (result: ToolResult) => void;
  timer: ReturnType<typeof setTimeout>;
  label: string;
}

export interface PeerDispatchOptions {
  send: (msg: BridgeMessage) => void;
  buildRequest: (id: string) => BridgeMessage;
  label: string;
  sendErrorLabel: string;
  signal?: AbortSignal;
}

const CANCELED_RESULT: ToolResult = {
  ok: false,
  summary: 'Tool call canceled; any dispatched mutation may already have committed.',
};

/** Manages in-flight request/result frames (`tool-call`, `method-call`) against the active peer. */
export function createPeerCallRegistry(callTimeoutMs: number) {
  const pending = new Map<string, PendingPeerCall>();

  function dispatch(opts: PeerDispatchOptions): Promise<ToolResult> {
    if (opts.signal?.aborted === true) return Promise.resolve(CANCELED_RESULT);
    const id = randomUUID();
    const cancelPendingCall = (): void => {
      const call = pending.get(id);
      if (call === undefined) return;
      clearTimeout(call.timer);
      pending.delete(id);
      call.resolve(CANCELED_RESULT);
    };
    return new Promise<ToolResult>((resolve) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) {
          resolve({ ok: false, summary: `sandbox call timed out after ${callTimeoutMs}ms (${opts.label})` });
        }
      }, callTimeoutMs);
      pending.set(id, { id, resolve, timer, label: opts.label });
      opts.signal?.addEventListener('abort', cancelPendingCall, { once: true });
      try {
        opts.send(opts.buildRequest(id));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        const detail = err instanceof Error ? err.message : String(err);
        resolve({ ok: false, summary: `${opts.sendErrorLabel}: ${detail}` });
      }
    }).finally(() => opts.signal?.removeEventListener('abort', cancelPendingCall));
  }

  function settleReply(response: ToolCallResponse | MethodCallResponse): void {
    const call = pending.get(response.id);
    if (call === undefined) return;
    clearTimeout(call.timer);
    pending.delete(response.id);
    if (!hasValidToolReply(response)) {
      call.resolve({ ok: false, summary: 'The sandbox sent a malformed tool reply.' });
      return;
    }
    if (response.ok && response.result) {
      call.resolve({ ok: response.result.ok, summary: response.result.summary, data: response.result.data });
      return;
    }
    call.resolve({ ok: false, summary: response.error?.message ?? 'unknown sandbox error' });
  }

  function failAll(reason: string): void {
    for (const call of pending.values()) {
      clearTimeout(call.timer);
      call.resolve({ ok: false, summary: reason });
    }
    pending.clear();
  }

  return {
    dispatch,
    settleReply,
    failAll,
  };
}
