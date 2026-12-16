/**
 * Register module resolution hooks for Vite dev SSR (#1143).
 *
 * Under `vite dev`, Vite's `resolve.alias` routes `firebase/*` and
 * `firebase-admin/*` imports inside modules Vite transforms, while externalized
 * third-party packages are loaded directly by Node. Installing the register's
 * specifier mapper (`mapFirebaseSpecifier` with `sandbox: 'remote'`) alongside
 * ADR 0022's `stopFor` guard inside Vite's `module.registerHooks` callback
 * routes externalized `firebase/*` and `firebase-admin/*` imports to the Node
 * client and `pyric-admin` (reaching Vite's in-process activation) while still
 * stopping direct `@firebase/*`, `@google-cloud/{firestore,storage}`, npm
 * aliases, unserved subpaths, and direct real-SDK file loads with
 * `PYRIC_REAL_SDK_STOPPED`.
 */
import { canonicalFirebaseSpecifier } from '../register/mapping.js';
import {
  createFirebaseSpecifierResolver,
  errorCodeOf,
  isMissingResolutionCode,
  type SyncResolve,
} from '../register/mapped-resolve.js';
import {
  isImportCondition,
  isStoppedServerSdkSpecifier,
  isUnservedFirebaseImport,
  stopFor,
  stoppedServerSdkSpecifierStop,
  unservedFirebaseSubpathStop,
} from '../register/swap-or-stop.js';
import type { AiMode } from './firebase-module-swap.js';

const CLI_PACKAGE_ROOT_URL = new URL('../../', import.meta.url).href;

export interface ViteSsrSandboxResolverInput {
  readonly getAiMode: () => AiMode;
  readonly getProjectRoot: () => string | undefined;
  readonly allowedUrls: Set<string>;
  readonly report: (error: Error) => void;
}

/**
 * Create the sandbox resolve hook for Vite dev SSR: maps `firebase/*` and
 * `firebase-admin/*` via the register mapping for Node-loaded externalized
 * modules, then enforces ADR 0022 Swap-or-Stop on the resolved target.
 */
export function createViteSsrSandboxResolver(input: ViteSsrSandboxResolverInput): SyncResolve {
  const appImporterUrls: string[] = [];
  const resolveFirebase = createFirebaseSpecifierResolver({
    getSandbox: () => 'remote',
    getAiMode: input.getAiMode,
    getProjectRoot: input.getProjectRoot,
    appImporterUrls,
    cliPackageRootUrl: CLI_PACKAGE_ROOT_URL,
    resolveParentUrl: import.meta.url,
    defaultImportCondition: true,
  });

  return (specifier, context, nextResolve) => {
    const importer = context.parentURL;
    const isEsmImport = context.conditions === undefined || isImportCondition(context.conditions);
    const canonical = canonicalFirebaseSpecifier(specifier);
    const effectiveSpecifier = canonical ?? specifier;

    let result;
    try {
      result = resolveFirebase(specifier, context, nextResolve);
    } catch (err) {
      if (isMissingResolutionCode(errorCodeOf(err))) {
        if (isUnservedFirebaseImport(effectiveSpecifier)) {
          const unservedStop = unservedFirebaseSubpathStop(specifier, importer, effectiveSpecifier);
          input.report(unservedStop);
          throw unservedStop;
        }
        if (isStoppedServerSdkSpecifier(effectiveSpecifier)) {
          const serverStop = stoppedServerSdkSpecifierStop(specifier, importer);
          input.report(serverStop);
          throw serverStop;
        }
      }
      throw err;
    }

    const stop = stopFor(
      {
        specifier,
        canonical,
        importer,
        url: result.url,
        aiMode: input.getAiMode(),
        isEsmImport,
      },
      input.allowedUrls,
    );
    if (stop === null) return result;
    input.report(stop);
    throw stop;
  };
}
