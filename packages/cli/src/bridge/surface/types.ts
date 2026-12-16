/**
 * The shape every surface renders into, and the context every handler is given.
 *
 * Rendering is a pure function from the method records to a tool list plus a
 * resolver; execution never depends on which surface is served, because every
 * rendered tool routes back to the one handler on the record. The resolver
 * reports the canonical operation a call reached, which is the join key the
 * audit log, the evaluation corpus, and the scorer share.
 */
import type { LocalSandbox } from 'pyric/sandbox';
import type { CrashlyticsBroker } from 'pyric/crashlytics/internal';
import type { SandboxDispatch } from '../client/dispatch.js';
import type { DatabaseInstanceCatalog } from './database-instance-catalog.js';
import type { SurfaceIdentity } from './identity.js';

/** What one operation returns. Mirrors the dispatcher's result shape. */
export interface OperationResult {
  ok: boolean;
  summary: string;
  data?: unknown;
}

export interface SurfaceTargetRouter {
  getCurrentTarget(): 'host' | 'in-process';
  getCurrentMode?(): 'sandbox' | 'live';
  dispatch(
    method: import('./method-types.js').Method,
    args: import('./method-types.js').Args,
    ctx: SurfaceContext,
    allowProduction: boolean,
  ): Promise<OperationResult>;
}

/**
 * What a handler is given wherever the sandbox lives: the sandbox, the
 * dispatcher over the forwarded tool families, the caller identity, and the
 * RTDB instances a `database` method may name. A record that runs in the
 * sandbox (`runsIn: 'sandbox'`) is given only this, so it cannot reach the
 * project directory or a tool family that exists only in Node.
 */
export interface SandboxSurfaceContext {
  sandbox: LocalSandbox;
  dispatch: SandboxDispatch;
  identity: SurfaceIdentity;
  /**
   * The RTDB instances a `database` method may name. A host answers from the
   * instances it serves; the bridge process reads the project's files on each
   * call.
   */
  databaseInstances(): Promise<DatabaseInstanceCatalog>;
  /**
   * The name the served app knows its default Storage bucket by (its
   * `storageBucket` option), when the host serving the sandbox knows it.
   * Storage rules simulation binds it as the bucket's name.
   */
  storageBucketName?: () => string | undefined;
  /**
   * Optional in-memory Crashlytics broker used during opt-in live-mode capture
   * so observed telemetry stays detached from persisted sandbox state.
   */
  liveCrashlyticsBroker?: CrashlyticsBroker;
}

/** One Storage object hash pinned by a persisted branch on the Node host. */
export interface BranchObjectReference {
  readonly sha256: string;
  readonly size?: number;
  readonly path?: string;
}

/** Node host GC-root tracker for SHA-256 Storage references held by branches. */
export interface BranchObjectsStore {
  readonly storage: 'reference';
  set(branchName: string, references: readonly BranchObjectReference[]): void;
  remove(branchName: string): void;
  list(branchName: string): string[];
}

/**
 * Everything a handler in the bridge process is given: the sandbox context,
 * plus the project directory, the checkpoint store, the target router, and a
 * dispatcher that also reaches the in-process tool families.
 */
export interface SurfaceContext extends SandboxSurfaceContext {
  /**
   * The directory the session's own files live under: the rules files, the
   * in-process state, and everything else below `.pyric/`. A method that reaches
   * the filesystem reads and writes it here rather than at the process working
   * directory, because the in-process server and the CLI runner both accept a
   * project directory that is not where the process was started.
   */
  projectDir: string;
  /** Where the host keeps checkpoints, when not the project's directory. */
  checkpoints?: import('pyric/sandbox/checkpoints').CheckpointBackend;
  /** Where the Node host tracks Storage blob hashes referenced by branches. */
  branchObjects?: BranchObjectsStore;
  /** Dynamic target router for hosted following (ADR 0016). */
  targetRouter?: SurfaceTargetRouter;
  /** Per-call caller identity override carried by `--surface discriminator`. */
  callIdentityOverride?: import('./identity.js').IdentityInput;
  /** Running host endpoint details for spawning isolated Functions children. */
  functionsHost?: {
    serveUrl(): string;
    instanceId: string;
    sessionToken?: string;
  };
}

/** One tool as an MCP client sees it. */
export interface RenderedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute(args: Record<string, unknown>, ctx: SurfaceContext): Promise<OperationResult>;
}

/** One resource template as an MCP client sees it. */
export interface RenderedResource {
  uriTemplate: string;
  name: string;
  description: string;
  read(uri: string, ctx: SurfaceContext): Promise<OperationResult>;
}

/** What a rendered tool call resolves to in the audit log. */
export interface ResolvedCall {
  operation: string | null;
  action: string | null;
}

/** Rendering options every renderer accepts. */
export interface RenderOptions {
  /** Mount `production` methods. Defaults to false, the safe default. */
  allowProduction?: boolean;
}

/** One variant's rendering: what the client sees, plus the audit resolver. */
export interface RenderedSurface {
  tools: RenderedTool[];
  resources?: RenderedResource[];
  resolve(toolName: string, args: Record<string, unknown>): ResolvedCall;
}
