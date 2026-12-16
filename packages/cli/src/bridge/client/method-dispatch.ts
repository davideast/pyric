import { heldDatabaseInstances } from 'pyric/database/internal';
import type { LocalSandbox } from 'pyric/sandbox';
import type { MethodCallRequest, MethodCallResponse, ToolCallResponse } from '../protocol.js';
import { accountLookupFor } from '../surface/app-session.js';
import {
  databaseInstanceCatalog,
  type DatabaseInstanceCatalog,
} from '../surface/database-instance-catalog.js';
import { SurfaceIdentity, type IdentityInput } from '../surface/identity.js';
import { callMethod } from '../surface/method-call.js';
import { sandboxMethodByKey } from '../surface/methods/sandbox-registry.js';
import { createSandboxSurfaceContext } from '../surface/sandbox-context.js';
import { resolveStoredUidIdentity } from '../surface/stored-identity.js';
import type { OperationResult, SurfaceContext } from '../surface/types.js';

/** Browser-side executor for `runsIn: 'sandbox'` surface method calls. */
export type SandboxMethodDispatcher = (
  sandbox: LocalSandbox,
  key: string,
  args: Record<string, unknown>,
  allowProduction: boolean,
  identity?: IdentityInput,
  callerId?: string,
) => Promise<OperationResult>;

export type DatabaseInstancesProvider = () => Promise<DatabaseInstanceCatalog>;

const fallbackIdentities = new WeakMap<LocalSandbox, SurfaceIdentity>();

function heldIdentityFor(sandbox: LocalSandbox): SurfaceIdentity {
  let held = fallbackIdentities.get(sandbox);
  if (held === undefined) {
    held = new SurfaceIdentity(accountLookupFor(sandbox));
    fallbackIdentities.set(sandbox, held);
  }
  return held;
}

/** Fallback executor when the page runs without a SharedWorker host. */
export async function dispatchSandboxMethod(
  sandbox: LocalSandbox,
  key: string,
  args: Record<string, unknown>,
  allowProduction: boolean,
  identity?: IdentityInput,
  databaseInstances?: DatabaseInstancesProvider,
): Promise<OperationResult> {
  const method = sandboxMethodByKey(key);
  if (method === undefined) {
    throw new Error(`Unknown sandbox method: ${key}`);
  }
  const catalogProvider: DatabaseInstancesProvider =
    databaseInstances ?? (async () => databaseInstanceCatalog({ named: heldDatabaseInstances(sandbox), pending: [] }));
  const surfaceCtx = createSandboxSurfaceContext(sandbox, catalogProvider);
  if (identity !== undefined && typeof identity.mode === 'string') {
    const scopedIdentity = new SurfaceIdentity(accountLookupFor(sandbox));
    scopedIdentity.switchTo(resolveStoredUidIdentity(surfaceCtx, identity));
    surfaceCtx.identity = scopedIdentity;
  } else {
    surfaceCtx.identity = heldIdentityFor(sandbox);
  }
  return callMethod(method, args, surfaceCtx as SurfaceContext, allowProduction);
}

/** Run a peer tool or method handler and format its wire result/error envelope. */
export async function executePeerCall<T extends 'tool-result' | 'method-result'>(
  type: T,
  id: string,
  run: () => Promise<OperationResult>,
): Promise<T extends 'tool-result' ? ToolCallResponse : MethodCallResponse> {
  try {
    const result = await run();
    return { type, id, ok: true, result } as T extends 'tool-result' ? ToolCallResponse : MethodCallResponse;
  } catch (err) {
    const isError = err instanceof Error;
    return {
      type,
      id,
      ok: false,
      error: {
        code: isError ? err.name : 'Error',
        message: isError ? err.message : String(err),
      },
    } as T extends 'tool-result' ? ToolCallResponse : MethodCallResponse;
  }
}

export function dispatchMethodRequest(
  sandbox: LocalSandbox,
  req: MethodCallRequest,
  dispatcher?: SandboxMethodDispatcher,
  databaseInstances?: DatabaseInstancesProvider,
): Promise<MethodCallResponse> {
  return executePeerCall('method-result', req.id, () =>
    dispatcher
      ? dispatcher(sandbox, req.key, req.args ?? {}, req.allowProduction, req.identity, req.callerId)
      : dispatchSandboxMethod(sandbox, req.key, req.args ?? {}, req.allowProduction, req.identity, databaseInstances),
  );
}
