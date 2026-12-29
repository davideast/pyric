/**
 * Register a rendered tool surface on an MCP server.
 *
 * `buildMcpServer` registers the default surface, whose two halves (forwarded
 * families and in-process handlers) it knows about directly. A variant surface
 * is already flattened by the time it reaches here: one list of rendered tools
 * with an `execute`, an optional list of resource templates with a `read`, and
 * a resolver from a rendered name back to the canonical operation. This module
 * is the one place that turns that shape into SDK registrations, so a variant
 * never learns anything about the MCP SDK and the server never learns anything
 * about how a variant spells its names.
 *
 * Every call, tool or resource, records exactly one `BridgeToolEvent` through
 * the bridge, carrying the canonical operation and the discriminator action the
 * surface resolved. That is the join key the evaluation log, the corpus, and
 * the scorer share, and it is stamped here because this is the only layer that
 * sees both the name the client sent and the operation it reached.
 */
import { z } from 'zod';
import { deriveBridgeFrameLimits } from '../frame-limits.js';
import { createOperationBudget } from '../operation-budget.js';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ReadResourceRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Bridge, BridgeToolEvent } from './bridge.js';
import { jsonSchemaToZodShape } from './json-schema-to-zod.js';
import { observeRejectedCalls, toMcpResult, type RejectedToolCall } from './mcp.js';
import { buildPyricEnvelope, type ProjectIdentity } from './project-identity.js';
import {
  hasDotPathSegment,
  parseResourceUri,
} from '../surface/render/discriminator-resources.js';
import {
  DENIED_BY_RULES_CODE,
  LINT_FINDINGS_CODE,
} from '../surface/rules-verdict.js';
import type {
  OperationResult,
  RenderedResource,
  RenderedSurface,
  RenderedTool,
  SurfaceContext,
} from '../surface/types.js';

export interface RegisterRenderedSurfaceOptions {
  /**
   * Called for a `tools/call` the SDK refuses before any handler runs, so a
   * schema rejection is still observable. Absent leaves the server as the SDK
   * built it.
   */
  onCallRejected?: (rejection: RejectedToolCall) => void;
  /**
   * Called after every finished call, tool or resource. The in-process runner
   * schedules its debounced snapshot flush here, the way the local bridge's
   * `onAfterDispatch` does for the default surface.
   */
  onAfterCall?: () => void;
  /** Canonical project directory and marker check stamped onto `_pyric`. */
  projectIdentity?: ProjectIdentity;
}

/** MIME type of a resource read body, which is the operation result as JSON. */
const RESOURCE_MIME_TYPE = 'application/json';

/**
 * Spell a resource template so the SDK's RFC 6570 matcher accepts a value that
 * carries slashes. A bare `{path}` matches one segment, and the paths these
 * templates carry (`rooms/r1/msgs/m1`) are many; reserved expansion, `{+path}`,
 * is the form that matches the whole tail. The rendered surface keeps its own
 * spelling, so the resolver and the read still see the template as authored.
 */
function sdkUriTemplate(uriTemplate: string): string {
  return uriTemplate.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, '{+$1}');
}

/**
 * Whether a result is a surface's own argument rejection. A variant that
 * validates arguments itself, rather than leaving it to the client's schema
 * checker, refuses the call before any handler runs and says so in the result.
 * Recording that the same way as an SDK-level rejection is what keeps the
 * argument-validity metric comparable across variants: the agent got the
 * arguments wrong either way, and where the refusal happened is an accident of
 * how thin the variant's top-level schema is.
 */
function isArgumentRejection(result: OperationResult): boolean {
  if (result.ok) return false;
  const data = result.data;
  if (data === null || typeof data !== 'object') return false;
  return (data as { code?: unknown }).code === 'invalid_arguments';
}

/**
 * Result codes that report a verdict rather than a fault. A data-plane call
 * Security Rules refused is the enforcement working, and a lint run that found
 * problems is the linter working. Both come back as a failing result because
 * the answer is negative, not because the call went wrong.
 */
const VERDICT_CODES: ReadonlySet<string> = new Set([
  DENIED_BY_RULES_CODE,
  LINT_FINDINGS_CODE,
]);

/**
 * Whether a result is the surface reporting a verdict. The call reached its
 * handler, the handler ran, and the answer is a refusal or a set of findings.
 * Counting either as an error call would score a surface down for telling the
 * truth it was asked for, so the event carries the distinction and the scorer
 * reads it back.
 */
function isVerdictResult(result: OperationResult): boolean {
  if (result.ok) return false;
  const data = result.data;
  if (data === null || typeof data !== 'object') return false;
  const code = (data as { code?: unknown }).code;
  if (typeof code !== 'string') return false;
  return VERDICT_CODES.has(code);
}

/** The operation result shape, from whatever a handler returned. */
function normalise(result: OperationResult): OperationResult {
  return { ok: result.ok, summary: result.summary, data: result.data };
}

function failure(err: unknown): OperationResult {
  return { ok: false, summary: err instanceof Error ? err.message : String(err) };
}

/** Record one finished call, with the operation and action the surface resolved. */
function recordCall(
  bridge: Bridge,
  fields: {
    tool: string;
    args: Record<string, unknown>;
    result: OperationResult;
    startedAtMs: number;
    operation: string | null;
    action: string | null;
    mode: 'sandbox' | 'live';
  },
): void {
  const event: BridgeToolEvent = {
    timestamp: new Date(fields.startedAtMs).toISOString(),
    mode: fields.mode,
    project: bridge.project,
    tool: fields.tool,
    args: fields.args,
    result: fields.result,
    durationMs: Date.now() - fields.startedAtMs,
    operation: fields.operation,
    action: fields.action,
    schemaRejected: isArgumentRejection(fields.result),
    isError: !fields.result.ok,
    verdict: isVerdictResult(fields.result),
  };
  bridge.recordToolEvent(event);
}

/** Tools and resource reads share one reservation until their handler settles. */
async function executeAdmitted(
  budget: ReturnType<typeof createOperationBudget>,
  name: string,
  args: Record<string, unknown>,
  execute: () => Promise<OperationResult>,
): Promise<OperationResult> {
  const reservation = budget.reserve({ name, arguments: args });
  const isRefused = !reservation.accepted;
  if (isRefused) {
    return { ok: false, summary: `${reservation.error.code}: ${reservation.error.message}` };
  }
  try {
    return normalise(await execute());
  } catch (err) {
    return failure(err);
  } finally {
    reservation.release();
  }
}

type RegisterPassthroughMcpTool = (
  name: string,
  config: { description?: string; inputSchema?: unknown },
  run: (args: Record<string, unknown>, extra: object | undefined) => Promise<ReturnType<typeof toMcpResult>>,
) => unknown;

function registerTool(
  server: McpServer,
  bridge: Bridge,
  surface: RenderedSurface,
  tool: RenderedTool,
  ctx: SurfaceContext,
  options: RegisterRenderedSurfaceOptions,
  markHandlerRan: (extra: object | undefined) => void,
  budget: ReturnType<typeof createOperationBudget>,
): void {
  const shape = jsonSchemaToZodShape(tool.inputSchema as never);
  // Preserve unknown/renamed/guard top-level keys into `tool.execute` (`callMethod`
  // / `validateArguments`) while letting the SDK validate declared property types.
  const inputSchema = z.looseObject(shape);
  const register = server.registerTool as unknown as RegisterPassthroughMcpTool;
  register.call(
    server,
    tool.name,
    { description: tool.description, inputSchema },
    async (args: Record<string, unknown>, extra: object | undefined) => {
      markHandlerRan(extra);
      const startedAtMs = Date.now();
      const callArgs = args ?? {};
      const result = await executeAdmitted(
        budget, tool.name, callArgs, () => tool.execute(callArgs, ctx),
      );
      const resolved = surface.resolve(tool.name, callArgs);
      const target = ctx.targetRouter?.getCurrentTarget() ?? 'in-process';
      const mode = ctx.targetRouter?.getCurrentMode?.() ?? 'sandbox';
      recordCall(bridge, {
        tool: tool.name,
        args: callArgs,
        result,
        startedAtMs,
        operation: resolved.operation,
        action: resolved.action,
        mode,
      });
      options.onAfterCall?.();
      return toMcpResult(result, bridge.project, target, mode, options.projectIdentity);
    },
  );
}

function registerResource(
  server: McpServer,
  bridge: Bridge,
  surface: RenderedSurface,
  resource: RenderedResource,
  ctx: SurfaceContext,
  options: RegisterRenderedSurfaceOptions,
  budget: ReturnType<typeof createOperationBudget>,
): void {
  const template = new ResourceTemplate(sdkUriTemplate(resource.uriTemplate), { list: undefined });
  server.resource(
    resource.name,
    template,
    { description: resource.description, mimeType: RESOURCE_MIME_TYPE },
    async (uri: URL, variables: Record<string, unknown>) => {
      const startedAtMs = Date.now();
      const requested = uri.toString();
      // A resource read carries no arguments of its own: the uri and the
      // template variables the SDK parsed out of it are what the event records.
      const args: Record<string, unknown> = { uri: requested, ...variables };
      const result = await executeAdmitted(
        budget, resource.name, args, () => resource.read(requested, ctx),
      );
      const resolved = surface.resolve(resource.name, args);
      const target = ctx.targetRouter?.getCurrentTarget() ?? 'in-process';
      const mode = ctx.targetRouter?.getCurrentMode?.() ?? 'sandbox';
      recordCall(bridge, {
        tool: resource.name,
        args,
        result,
        startedAtMs,
        operation: resolved.operation,
        action: resolved.action,
        mode,
      });
      options.onAfterCall?.();
      const body = {
        ...result,
        _pyric: buildPyricEnvelope(mode, bridge.project, target, options.projectIdentity),
      };
      return {
        contents: [
          { uri: requested, mimeType: RESOURCE_MIME_TYPE, text: JSON.stringify(body, null, 2) },
        ],
      };
    },
  );
}

type ReadResourceInvocation = (request: unknown, extra: object) => Promise<unknown>;

function rawPathFromUri(rawUri: string): string {
  const schemeSep = rawUri.indexOf('://');
  if (schemeSep < 0) return rawUri;
  const pathSlash = rawUri.indexOf('/', schemeSep + 3);
  if (pathSlash < 0) return '';
  return rawUri.slice(pathSlash + 1).split(/[?#]/)[0] ?? '';
}

function interceptRawResourceUri(
  resources: readonly RenderedResource[],
  rawUri: string,
): { toolName: string; read: (uri: string, ctx: SurfaceContext) => Promise<OperationResult> } | null {
  for (const resource of resources) {
    const parsed = parseResourceUri(resource.uriTemplate, rawUri);
    if (parsed.status === 'malformed') {
      return { toolName: resource.name, read: (u, c) => resource.read(u, c) };
    }
  }
  const rawPath = rawPathFromUri(rawUri);
  if (rawPath.length === 0) return null;
  try {
    if (!hasDotPathSegment(rawPath)) return null;
    return {
      toolName: 'resource_read',
      read: async (u) => ({
        ok: false,
        summary: `Path traversal segments ('.' or '..') are not allowed in resource URI '${u}'.`,
        data: { code: 'invalid_arguments' },
      }),
    };
  } catch {
    return {
      toolName: 'resource_read',
      read: async (u) => ({
        ok: false,
        summary: `Invalid percent-encoded resource URI '${u}'.`,
        data: { code: 'invalid_arguments' },
      }),
    };
  }
}

/**
 * Intercept `resources/read` before `@modelcontextprotocol/sdk` constructs
 * `new URL(request.params.uri)` so raw `.` / `..` / `%2e%2e` dot-segments and
 * malformed `%` sequences are rejected with `invalid_arguments` rather than
 * silently normalized away by WHATWG URL resolution.
 */
function guardRawResourceReads(
  server: McpServer,
  bridge: Bridge,
  surface: RenderedSurface,
  resources: readonly RenderedResource[],
  ctx: SurfaceContext,
  options: RegisterRenderedSurfaceOptions,
  budget: ReturnType<typeof createOperationBudget>,
): void {
  const inner = server.server as unknown as {
    setRequestHandler: (schema: unknown, handler: ReadResourceInvocation) => void;
  };
  const registerHandler = inner.setRequestHandler.bind(inner);
  inner.setRequestHandler = (schema: unknown, handler: ReadResourceInvocation): void => {
    if (schema !== ReadResourceRequestSchema) {
      registerHandler(schema, handler);
      return;
    }
    registerHandler(schema, async (request: unknown, extra: object) => {
      const rawUri = (request as { params?: { uri?: unknown } }).params?.uri;
      if (typeof rawUri === 'string') {
        const intercepted = interceptRawResourceUri(resources, rawUri);
        if (intercepted !== null) {
          const startedAtMs = Date.now();
          const args: Record<string, unknown> = { uri: rawUri };
          const result = await executeAdmitted(
            budget,
            intercepted.toolName,
            args,
            () => intercepted.read(rawUri, ctx),
          );
          const resolved = surface.resolve(intercepted.toolName, args);
          const target = ctx.targetRouter?.getCurrentTarget() ?? 'in-process';
          const mode = ctx.targetRouter?.getCurrentMode?.() ?? 'sandbox';
          recordCall(bridge, {
            tool: intercepted.toolName,
            args,
            result,
            startedAtMs,
            operation: resolved.operation,
            action: resolved.action,
            mode,
          });
          options.onAfterCall?.();
          const body = {
            ...result,
            _pyric: buildPyricEnvelope(mode, bridge.project, target, options.projectIdentity),
          };
          return {
            contents: [
              { uri: rawUri, mimeType: RESOURCE_MIME_TYPE, text: JSON.stringify(body, null, 2) },
            ],
          };
        }
      }
      return handler(request, extra);
    });
  };
}

/**
 * Register every rendered tool and resource template of one surface. The
 * rejection observer is installed first, because the SDK installs the
 * `tools/call` handler it wraps during the first tool registration.
 */
export function registerRenderedSurface(
  server: McpServer,
  bridge: Bridge,
  surface: RenderedSurface,
  ctx: SurfaceContext,
  options: RegisterRenderedSurfaceOptions = {},
): McpServer {
  const budget = createOperationBudget(deriveBridgeFrameLimits(bridge.maxFrameBytes).maxQueuedOperationBytes);
  let handlerRan: WeakSet<object> | null = null;
  const onCallRejected = options.onCallRejected;
  const observesRejections = onCallRejected !== undefined;
  if (observesRejections) {
    handlerRan = observeRejectedCalls(server, onCallRejected);
  }
  const markHandlerRan = (extra: object | undefined): void => {
    const handlers = handlerRan;
    const recordsInvocation = handlers !== null && extra !== undefined;
    if (recordsInvocation) handlers.add(extra);
  };

  for (const tool of surface.tools) {
    registerTool(server, bridge, surface, tool, ctx, options, markHandlerRan, budget);
  }
  const resources = surface.resources ?? [];
  if (resources.length > 0) {
    guardRawResourceReads(server, bridge, surface, resources, ctx, options, budget);
  }
  for (const resource of resources) {
    registerResource(server, bridge, surface, resource, ctx, options, budget);
  }
  return server;
}
