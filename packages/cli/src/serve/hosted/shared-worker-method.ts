import { realpathSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { createSandboxRoot } from 'pyric/sandbox/internal';
import { NO_SANDBOX_ERROR_MESSAGE, WORKER_RELAY_CAPABILITY } from '../../bridge/protocol.js';
import type { Bridge } from '../../bridge/server/bridge.js';
import { answerAndClose, collectBody, isBodyTooLarge } from '../../bridge/server/peer.js';
import { accountLookupFor } from '../../bridge/surface/app-session.js';
import { createSurfaceContext, withInProcessFamilies } from '../../bridge/surface/context.js';
import { CALLER_IDENTITY_ARG, SurfaceIdentity, type IdentityInput } from '../../bridge/surface/identity.js';
import { callMethod } from '../../bridge/surface/method-call.js';
import { methodByKey } from '../../bridge/surface/methods/registry.js';
import { resolveStoredUidIdentity } from '../../bridge/surface/stored-identity.js';
import type { OperationResult, SurfaceContext } from '../../bridge/surface/types.js';
import { SERVE_HISTORY_LIMITS } from '../observation-limits.js';
import { isPathInside } from '../path-inside.js';
import { serializeError } from '../worker/protocol.js';
import { runHostedMethod } from './live-reads.js';
import { HOSTED_METHOD_BODY_LIMIT, hostedMethodRequest, type HostedMethodRequest } from './method-protocol.js';
import { refuseOwnWrite, type PyricWriteRefusal } from './own-writes.js';

export interface HostedMethodRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  bridge: Bridge;
  hostedRuntime?: {
    runMethod(call: HostedMethodRequest, connection: object): Promise<OperationResult>;
  };
  isHostedOnly?: boolean;
  isLiveMode: boolean;
  ownedProjectDir: string;
  activeWriteRefusal?: PyricWriteRefusal;
  bodyLimitBytes?: number;
}

function resolveRealPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function checkLiveWriteRefusal(
  refusal: PyricWriteRefusal | undefined,
  key: string,
  tool: string,
  effect: string,
): OperationResult | null {
  if (refusal === undefined) return null;
  const hasMutationEffect = effect === 'write' || effect === 'destructive';
  const isLocalAssuranceArtifact = tool === 'assurance' && effect !== 'production';
  const reachesProduction = effect === 'production';
  const isPyricOwnAction = (hasMutationEffect && !isLocalAssuranceArtifact) || reachesProduction;
  if (!isPyricOwnAction) return null;
  try {
    refuseOwnWrite(refusal, { action: key, writer: 'command' });
    return null;
  } catch (error) {
    const serialized = serializeError(error);
    return { ok: false, summary: serialized.message, data: { code: serialized.code } };
  }
}

function workerRulesRejection(reply: unknown, fallback: string): OperationResult | null {
  if (reply === null || typeof reply !== 'object') return null;
  const candidate = reply as { ok?: unknown; messages?: Array<{ text?: unknown }> };
  if (candidate.ok !== false) return null;
  const texts = (candidate.messages ?? [])
    .map((message) => (typeof message?.text === 'string' ? message.text : ''))
    .filter((text) => text.length > 0);
  return { ok: false, summary: texts.length > 0 ? texts.join('; ') : fallback };
}

async function applyBridgeRulesSet(
  bridge: Bridge,
  args: Record<string, unknown>,
  validationResult: OperationResult,
): Promise<OperationResult> {
  if (!validationResult.ok) return validationResult;
  if (!bridge.isSandboxConnected()) {
    return { ok: false, summary: NO_SANDBOX_ERROR_MESSAGE };
  }
  const service = String(args.service);
  const rules = String(args.rules);
  const hasWorkerRelay = bridge.peerCapabilities().includes(WORKER_RELAY_CAPABILITY);
  try {
    if (hasWorkerRelay) {
      if (service === 'firestore') {
        const deployed = await bridge.dispatchWorkerOp({
          method: 'setFirestoreRules',
          source: rules,
          ...(args.database !== undefined ? { databaseId: String(args.database) } : {}),
        });
        return workerRulesRejection(deployed, 'Failed to deploy Firestore rules to worker host.') ?? validationResult;
      }
      if (service === 'database') {
        const deployed = await bridge.dispatchWorkerOp({
          method: 'setDatabaseRules',
          source: rules,
          ...(args.instance !== undefined ? { instance: String(args.instance) } : {}),
        });
        return workerRulesRejection(deployed, 'Failed to deploy database rules to worker host.') ?? validationResult;
      }
      return {
        ok: false,
        summary: 'Setting Storage rules at runtime on a browser worker host requires a Node host (--experimental-hosted).',
      };
    }
    if (service === 'firestore' && args.database === undefined) {
      const dispatched = await bridge.dispatch('firestore_simulator_create', { rules });
      return dispatched.ok ? validationResult : dispatched;
    }
    return {
      ok: false,
      summary: `Setting ${service} rules at runtime in in-page fallback mode is only supported for the default Firestore database.`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, summary: message };
  }
}

async function runBridgeProcessMethod(
  call: HostedMethodRequest,
  args: Record<string, unknown>,
  callerIdentity: IdentityInput | undefined,
  bridge: Bridge,
): Promise<OperationResult> {
  const method = methodByKey(call.key);
  const sandbox = createSandboxRoot(SERVE_HISTORY_LIMITS);
  try {
    const baseContext = createSurfaceContext(sandbox, resolveRealPath(call.projectDir));
    let callContext: SurfaceContext = {
      ...baseContext,
      dispatch: withInProcessFamilies((name, toolArgs) => bridge.dispatch(name, toolArgs)),
    };
    if (callerIdentity !== undefined && typeof callerIdentity.mode === 'string') {
      const scopedIdentity = new SurfaceIdentity(accountLookupFor(sandbox));
      scopedIdentity.switchTo(resolveStoredUidIdentity(baseContext, callerIdentity));
      callContext = { ...callContext, identity: scopedIdentity };
    }
    const result = await callMethod(method, args, callContext, call.allowProduction);
    if (call.key === 'rules.set') {
      return await applyBridgeRulesSet(bridge, args, result);
    }
    return result;
  } finally {
    sandbox.dispose();
  }
}

/** Run `/__pyric/hosted/method` against the SharedWorker or fallback peer when no Node host is active. */
export async function runSharedWorkerBridgeMethod(
  call: HostedMethodRequest,
  deps: Pick<HostedMethodRouteDeps, 'bridge' | 'ownedProjectDir' | 'activeWriteRefusal'>,
): Promise<OperationResult> {
  const inOwnedProject = isPathInside(
    resolveRealPath(deps.ownedProjectDir),
    resolveRealPath(call.projectDir),
  );
  if (!inOwnedProject) {
    return { ok: false, summary: 'The discovered host belongs to another project.' };
  }
  const hasCallerIdentity = Object.hasOwn(call.args, CALLER_IDENTITY_ARG);
  const callerIdentity = hasCallerIdentity
    ? (call.args[CALLER_IDENTITY_ARG] as IdentityInput | undefined)
    : undefined;
  let args = call.args;
  if (hasCallerIdentity) {
    const stripped = { ...call.args };
    delete stripped[CALLER_IDENTITY_ARG];
    args = stripped;
  }
  const method = methodByKey(call.key);
  const refusal = checkLiveWriteRefusal(deps.activeWriteRefusal, call.key, method.tool, method.effect);
  if (refusal !== null) return refusal;
  if (method.runsIn === 'sandbox') {
    return deps.bridge.dispatchMethod({
      key: call.key,
      args,
      allowProduction: call.allowProduction,
      ...(callerIdentity === undefined ? {} : { identity: callerIdentity }),
    });
  }
  return runBridgeProcessMethod(call, args, callerIdentity, deps.bridge);
}

/** Handle `/__pyric/hosted/method` for both Node-hosted and SharedWorker-backed bridge mounts. */
export async function handleHostedMethodRoute(deps: HostedMethodRouteDeps): Promise<void> {
  const { req, res, bridge, hostedRuntime } = deps;
  if (hostedRuntime === undefined && deps.isHostedOnly === true) {
    res.writeHead(404).end();
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST' }).end();
    return;
  }
  try {
    const call = hostedMethodRequest.parse(await collectBody(req, deps.bodyLimitBytes ?? HOSTED_METHOD_BODY_LIMIT));
    if (call.instanceId !== bridge.instanceId) {
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, summary: 'The discovered host instance has changed.' }));
      return;
    }
    const liveTabs = deps.isLiveMode ? bridge.tabTools : undefined;
    const runner = hostedRuntime !== undefined
      ? () => hostedRuntime.runMethod(call, req.socket)
      : () => runSharedWorkerBridgeMethod(call, deps);
    const result = await runHostedMethod(liveTabs, call, runner);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
  } catch (error) {
    const summary = error instanceof Error ? error.message : String(error);
    const body = JSON.stringify({ ok: false, summary });
    if (isBodyTooLarge(error)) {
      answerAndClose(req, res, 413, { 'content-type': 'application/json' }, body);
      return;
    }
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(body);
  }
}
