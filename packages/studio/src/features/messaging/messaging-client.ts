/**
 * Typed Cloud Messaging client over the `callTool(live.db, ...)` worker
 * transport. Reuses the validated CLI/MCP read handlers (`messaging.tokens`
 * and `messaging.deliveries`) with bounded deadlines so Studio never hangs on
 * an unresponsive worker.
 */
import { callTool, type ClientDb } from '@pyric/cli/serve/worker';
import type {
  DeliveredPayload,
  DeliveryAcknowledgment,
  DeliveryLogEntry,
  DeliveryRoute,
  DeliveryStage,
  RegisteredToken,
} from 'pyric/messaging/internal';

export type {
  DeliveredPayload,
  DeliveryAcknowledgment,
  DeliveryLogEntry,
  DeliveryRoute,
  DeliveryStage,
  RegisteredToken,
};

const MESSAGING_RPC_TIMEOUT_MS = 10_000;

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

export async function listMessagingTokens(
  db: ClientDb,
  timeoutMs = MESSAGING_RPC_TIMEOUT_MS,
): Promise<RegisteredToken[]> {
  const res = await withTimeout(
    callTool(db, 'messaging.tokens', {}),
    timeoutMs,
    'messaging.tokens',
  );
  if (!res.ok) {
    throw new Error(res.summary || 'Failed to list Messaging tokens.');
  }
  const data = res.data as { tokens?: RegisteredToken[] } | undefined;
  return Array.isArray(data?.tokens) ? data.tokens : [];
}

export async function listMessagingDeliveries(
  db: ClientDb,
  args: { since?: number } = {},
  timeoutMs = MESSAGING_RPC_TIMEOUT_MS,
): Promise<DeliveryLogEntry[]> {
  const payload: Record<string, unknown> = {};
  if (args.since !== undefined) payload.since = args.since;
  const res = await withTimeout(
    callTool(db, 'messaging.deliveries', payload),
    timeoutMs,
    'messaging.deliveries',
  );
  if (!res.ok) {
    throw new Error(res.summary || 'Failed to list Messaging deliveries.');
  }
  const data = res.data as { deliveries?: DeliveryLogEntry[] } | undefined;
  return Array.isArray(data?.deliveries) ? data.deliveries : [];
}
