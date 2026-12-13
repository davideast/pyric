/**
 * `pyric <tool> <method> --<arg> <value>`: one method record, run from the
 * command line against the project's hosted or in-process sandbox.
 *
 * The record is the declaration the MCP tool and this command both derive from,
 * so the CLI cannot drift from the surface: it reads the same schema, runs the
 * same validator and calls the same handler. A running Node host owns execution;
 * otherwise it persists to the state file `pyric mcp --in-process` reads.
 * The input differences are the transport, and the
 * two things the transport changes are that an object argument arrives as a
 * JSON string, and that any argument may instead be read from a file with
 * `--<arg>-file <path>`.
 */
import { join } from 'node:path';
import { methodByKey } from '../bridge/surface/methods/registry.js';
import { markDenial, thrownFailure } from '../bridge/surface/rules-verdict.js';
import type { OperationResult } from '../bridge/surface/types.js';
import { discoverServe, selectProjectHost } from '../serve/discovery.js';
import { argumentsFromFlags } from './surface-method-args.js';
import { selectAllowProduction } from './mcp-proxy.js';
import { callHostedMethod } from './hosted-method.js';
import {
  extractCrashlyticsExportOut,
  writeCrashlyticsExportOutput,
  type ExportOutTarget,
} from './crashlytics-export-out.js';
import type { ParsedArgs } from './parse-args.js';
import { formatPyricCommand } from './command-hint.js';

const IN_PROCESS_STATE_RELATIVE = join('.pyric', 'state', 'in-process.json');

/** Where output goes. A test supplies its own so it can read what was printed. */
export interface SurfaceMethodDeps {
  cwd?: string;
  stdout?: { write(text: string): void };
  stderr?: { write(text: string): void };
  /** Environment `--allow-production`'s fallback is read from. Defaults to the process. */
  env?: NodeJS.ProcessEnv;
  /** How a running serve is looked for. A test supplies one that finds nothing. */
  discover?: typeof discoverServe;
}

/** Exit code for a call the surface refused, distinct from a usage error. */
const CALL_FAILED = 2;
const USAGE_ERROR = 1;

/**
 * The sentence printed when a running serve owns this project's sandbox.
 *
 * A browser-owned serve cannot run these method records on the Node host.
 * Acting on the in-process sandbox in `.pyric/state` silently
 * would answer about a different sandbox than the one the app is using, so the
 * command refuses unless the caller says which one they mean.
 */
function runningServeRefusal(url: string): string {
  const mcpCmd = formatPyricCommand('mcp');
  return (
    `a running \`pyric serve\` at ${url} owns this project's sandbox in the browser, ` +
    `and this command acts only on the in-process sandbox in ${IN_PROCESS_STATE_RELATIVE}. ` +
    'Pass --in-process to select the local sandbox when its persisted state is free, ' +
    `or reach the running sandbox through \`${mcpCmd}\`.`
  );
}

/** Print one result the way every service command prints one. */
function report(
  result: OperationResult,
  stdout: { write(text: string): void },
  stderr: { write(text: string): void },
  json: boolean,
  exportTarget: ExportOutTarget | null,
): boolean {
  if (result.ok && exportTarget !== null) {
    const writeErr = writeCrashlyticsExportOutput(result, exportTarget, json, stdout);
    if (writeErr !== null) {
      stderr.write(`pyric: ${writeErr}\n`);
      return false;
    }
    return true;
  }
  if (json) {
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return true;
  }
  stdout.write(`${result.summary}\n`);
  const hasData = result.data !== undefined;
  if (hasData) stdout.write(`${JSON.stringify(result.data, null, 2)}\n`);
  return true;
}

/**
 * Run one method record on the selected owner. Hosted execution never opens
 * local persistence. In-process execution loads and saves the project's state.
 */
export async function runSurfaceMethod(
  key: string,
  parsed: ParsedArgs,
  deps: SurfaceMethodDeps = {},
): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const env = deps.env ?? process.env;
  const method = methodByKey(key);
  const allowProduction = selectAllowProduction(parsed, env);

  const exportOut = extractCrashlyticsExportOut(key, parsed, cwd);
  if ('error' in exportOut) {
    stderr.write(`pyric: ${exportOut.error}\n`);
    return USAGE_ERROR;
  }

  const read = argumentsFromFlags(method, exportOut.parsed, cwd);
  const hasArgumentError = 'error' in read;
  if (hasArgumentError) {
    stderr.write(`pyric: ${read.error}\n`);
    return USAGE_ERROR;
  }

  // Only the project's pointer authorizes attachment; a scanned server may
  // belong to another project. An unsupported host retains the explicit refusal.
  const discoversHost = parsed.flags.get('in-process') !== true;
  const printsJson = parsed.flags.get('json') === true;
  if (discoversHost) {
    const found = selectProjectHost(await (deps.discover ?? discoverServe)(cwd), (m) => stderr.write(`pyric: ${m}\n`));
    const foundProjectHost = found !== null;
    if (foundProjectHost) {
      try {
        const result = await callHostedMethod(found, key, read.args, cwd, allowProduction);
        const attachedToHost = result !== null;
        if (attachedToHost) {
          stderr.write(`pyric: hosted sandbox, ${found.url}\n`);
          const reported = report(result, stdout, stderr, printsJson, exportOut.target);
          return result.ok && reported ? 0 : CALL_FAILED;
        }
      } catch (error) {
        stderr.write(`pyric: ${thrownFailure(error).summary}\n`);
        return CALL_FAILED;
      }
      stderr.write(`pyric: ${runningServeRefusal(found.url)}\n`);
      return USAGE_ERROR;
    }
  }
  const [
    { initializeSandbox },
    {
      inProcessDefaultBucketName,
      loadProjectRules,
      loadSandboxSnapshot,
      openPersistedServices,
      saveSandboxSnapshot,
    },
    { loadStorageSidecar, saveStorageSidecar },
    { createSurfaceContext },
    { validateArguments },
    { claimProjectState },
  ] = await Promise.all([
    import('pyric/sandbox'),
    import('../bridge/server/in-process.js'),
    import('../bridge/server/storage-sidecar.js'),
    import('../bridge/surface/context.js'),
    import('../bridge/surface/method-validation.js'),
    import('../serve/hosted/project-ownership.js'),
  ]);
  stderr.write(`pyric: in-process sandbox, ${IN_PROCESS_STATE_RELATIVE}\n`);

  const owner = await claimProjectState(cwd, 'in-process');
  try {
    const sandbox = initializeSandbox();
    const storage = openPersistedServices(sandbox, cwd);
    loadSandboxSnapshot(sandbox, cwd);
    const projectRules = loadProjectRules(sandbox, cwd, (warning) => stderr.write(`pyric: ${warning}\n`));
    if (projectRules?.refused) {
      stderr.write(`pyric: rules not loaded from ${projectRules.path}: ${projectRules.refused}\n`);
    }
    await loadStorageSidecar(storage, cwd);

    const ctx = createSurfaceContext(sandbox, cwd);
    const defaultBucketName = inProcessDefaultBucketName(cwd);
    ctx.storageBucketName = () => defaultBucketName;
    const rejection = validateArguments(method, read.args, allowProduction);
    const rejected = rejection !== null;
    if (rejected) {
      stderr.write(`pyric: ${rejection.summary}\n`);
      return CALL_FAILED;
    }

    let result: OperationResult;
    try {
      result = markDenial(method.tool, await method.handler(read.args, ctx));
    } catch (error) {
      const failed = markDenial(method.tool, thrownFailure(error));
      stderr.write(`pyric: ${failed.summary}\n`);
      return CALL_FAILED;
    }

    // A read changes nothing, so it writes nothing back: running `whoami` in a
    // directory must not create a state file there.
    const changedState = result.ok && method.effect !== 'read';
    if (changedState) {
      saveSandboxSnapshot(sandbox, cwd);
      try {
        await saveStorageSidecar(storage, cwd);
      } catch (error) {
        report(result, stdout, stderr, printsJson, exportOut.target);
        const reason = error instanceof Error ? error.message : String(error);
        stderr.write(`pyric: Storage was not saved. ${reason}\n`);
        return CALL_FAILED;
      }
    }
    const reported = report(result, stdout, stderr, printsJson, exportOut.target);
    if (!reported) {
      return CALL_FAILED;
    }
    const failed = !result.ok;
    if (failed) {
      stderr.write(`pyric: state in ${IN_PROCESS_STATE_RELATIVE} is unchanged.\n`);
      return CALL_FAILED;
    }
    return 0;
  } finally {
    owner.close();
  }
}
