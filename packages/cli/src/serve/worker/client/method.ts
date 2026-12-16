import type { IdentityInput } from '../../../bridge/surface/identity.js';
import type { OperationResult } from '../../../bridge/surface/types.js';
import { nextId, rpc } from './core.js';
import type { ClientDb } from './handles.js';

/**
 * Forward a `runsIn: 'sandbox'` method-record call to the SharedWorker so it
 * executes against the SAME sandbox the app + Studio use (ADR-0020 option A).
 */
export async function callWorkerMethod(
  db: ClientDb,
  key: string,
  args: Record<string, unknown>,
  allowProduction: boolean,
  identity?: IdentityInput,
  clientSessionId?: string,
): Promise<OperationResult> {
  return (await rpc(db.port, {
    t: 'method',
    id: nextId(),
    key,
    args,
    allowProduction,
    ...(identity !== undefined ? { identity } : {}),
    ...(clientSessionId !== undefined ? { clientSessionId } : {}),
  })) as OperationResult;
}
