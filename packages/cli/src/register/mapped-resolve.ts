/**
 * Shared Firebase specifier mapping and fallback resolution for `module.registerHooks`
 * resolve callbacks across `@pyric/cli/register` and Vite dev SSR (#1143).
 *
 * Keeps synchronous hook invariants: imports only Node built-ins and pure
 * mapping/identity helpers with zero top-level side effects.
 */
import Module from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveEsmOnlySubpath } from './esm-exports.js';
import { liveAppDirs } from './live-package.js';
import { canonicalFirebaseSpecifier, mapFirebaseSpecifier } from './mapping.js';
import { canonicalFileUrl, resolvesIntoPackage } from './package-identity.js';
import { isImportCondition } from './swap-or-stop.js';
import { isBypassedBridgeImport, type AiMode } from '../serve/firebase-module-swap.js';

export interface SyncResolveContext {
  parentURL?: string;
  conditions?: unknown;
}

export interface SyncResolveResult {
  url: string;
  format?: string | null;
  shortCircuit?: boolean;
}

type NextSyncResolve = (specifier: string, context?: SyncResolveContext) => SyncResolveResult;

export type SyncResolve = (
  specifier: string,
  context: SyncResolveContext,
  nextResolve: NextSyncResolve,
) => SyncResolveResult;

const moduleApi = Module as unknown as {
  findPackageJSON?: (specifier: string, base: string | URL) => string | undefined;
};

const MAX_APP_IMPORTER_URLS = 64;

/** ESM-only Pyric runtime packages whose exported subpaths require(esm) and CJS loaders (such as tsx) can load once resolved under import conditions. */
const PYRIC_ESM_PACKAGES: ReadonlySet<string> = new Set([
  'pyric',
  'pyric-admin',
  '@pyric/cli',
  '@pyric/rules',
]);

function packageNameFromSpecifier(specifier: string): string | null {
  if (
    specifier.length === 0 ||
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    specifier.startsWith('#') ||
    specifier.includes(':')
  ) {
    return null;
  }
  if (specifier.startsWith('@')) {
    const firstSlash = specifier.indexOf('/');
    if (firstSlash === -1) return null;
    const secondSlash = specifier.indexOf('/', firstSlash + 1);
    return secondSlash === -1 ? specifier : specifier.slice(0, secondSlash);
  }
  const slash = specifier.indexOf('/');
  return slash === -1 ? specifier : specifier.slice(0, slash);
}

/** Whether `specifier` targets one of Pyric's ESM-only runtime packages (or a subpath of one). */
export function isPyricEsmPackageSpecifier(specifier: string): boolean {
  const pkgName = packageNameFromSpecifier(specifier);
  return pkgName !== null && PYRIC_ESM_PACKAGES.has(pkgName);
}

export function errorCodeOf(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return undefined;
}

export function isMissingResolutionCode(code: string | undefined): boolean {
  return (
    code === 'ERR_MODULE_NOT_FOUND' ||
    code === 'MODULE_NOT_FOUND' ||
    code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'
  );
}

/**
 * CJS->ESM seam: a `require()` call (either a rewritten Firebase import or a
 * CJS-transpiled import inside a Pyric package under loaders such as `tsx`)
 * fails against Pyric's `import`-condition-only exports (the CJS resolver
 * ignores hook-supplied condition overrides), even though `require(esm)` or
 * the CJS loader can load the resolved file fine.
 */
function resolveEsmOnlyForRequire(mapped: string, parentMetaUrl: string): string | null {
  if (typeof moduleApi.findPackageJSON !== 'function') return null;
  const isScoped = mapped.startsWith('@');
  const slash = mapped.indexOf('/', isScoped ? mapped.indexOf('/') + 1 : 0);
  const pkgName = slash === -1 ? mapped : mapped.slice(0, slash);
  const subpath = slash === -1 ? '.' : `.${mapped.slice(slash)}`;
  let pkgJsonPath: string | undefined;
  try {
    pkgJsonPath = moduleApi.findPackageJSON(pkgName, canonicalFileUrl(parentMetaUrl));
  } catch (err) {
    if (err instanceof Error) return null;
    throw err;
  }
  if (!pkgJsonPath) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { exports?: unknown };
    const target = resolveEsmOnlySubpath(pkg.exports, subpath);
    if (!target) return null;
    return pathToFileURL(join(dirname(pkgJsonPath), target)).href;
  } catch (err) {
    if (err instanceof Error) return null;
    throw err;
  }
}

/** Resolve an unmapped specifier, falling back for CJS `require()` into Pyric's ESM-only packages. */
function resolveUnmapped(
  specifier: string,
  context: SyncResolveContext,
  nextResolve: NextSyncResolve,
  isEsmImport: boolean,
): SyncResolveResult {
  const parentUrl = context.parentURL;
  try {
    return nextResolve(specifier, context);
  } catch (err) {
    if (
      !isEsmImport &&
      errorCodeOf(err) === 'ERR_PACKAGE_PATH_NOT_EXPORTED' &&
      parentUrl !== undefined &&
      isPyricEsmPackageSpecifier(specifier)
    ) {
      const url = resolveEsmOnlyForRequire(specifier, parentUrl);
      if (url) return { url, shortCircuit: true };
    }
    throw err;
  }
}

/** Resolve a mapped pyric target from the installed `@pyric/cli` package. */
function resolveMapped(
  mapped: string,
  context: SyncResolveContext,
  nextResolve: NextSyncResolve,
  parentMetaUrl: string,
): SyncResolveResult {
  try {
    return nextResolve(mapped, { ...context, parentURL: parentMetaUrl });
  } catch (err) {
    const code = errorCodeOf(err);
    if (code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' || code === 'MODULE_NOT_FOUND') {
      const url = resolveEsmOnlyForRequire(mapped, parentMetaUrl);
      if (url) return { url, shortCircuit: true };
    }
    throw err;
  }
}

function isExternalFileImporter(
  parentUrl: string | undefined,
  cliPackageRootUrl: string,
): parentUrl is string {
  if (parentUrl === undefined || !parentUrl.startsWith('file:')) {
    return false;
  }
  return !parentUrl.startsWith(cliPackageRootUrl);
}

function recordExternalImporter(
  importers: string[],
  parentUrl: string | undefined,
  cliPackageRootUrl: string,
): void {
  if (!isExternalFileImporter(parentUrl, cliPackageRootUrl)) {
    return;
  }
  const existingIndex = importers.indexOf(parentUrl);
  if (existingIndex !== -1) {
    importers.splice(existingIndex, 1);
  }
  importers.push(parentUrl);
  if (importers.length > MAX_APP_IMPORTER_URLS) {
    importers.shift();
  }
}

function resolveBypassedFromAppTree(
  specifier: string,
  context: SyncResolveContext,
  nextResolve: NextSyncResolve,
  appImporterUrls: readonly string[],
  projectRoot?: string,
): SyncResolveResult {
  // Capture before trying candidate parentURLs: Node's customization_hooks
  // mutates `context` in place whenever `nextResolve` receives a replacement.
  const originalParentUrl = context.parentURL;
  let originalConditionsArray: unknown[] | undefined;
  let originalConditionsScalar: unknown;
  const hasOriginalConditions = context.conditions !== undefined;
  if (Array.isArray(context.conditions)) {
    originalConditionsArray = [...context.conditions];
  } else if (hasOriginalConditions) {
    originalConditionsScalar = context.conditions;
  }
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (url: string | undefined): void => {
    if (url === undefined || seen.has(url)) return;
    seen.add(url);
    candidates.push(url);
  };
  if (projectRoot !== undefined && projectRoot !== '') {
    addCandidate(pathToFileURL(join(resolve(projectRoot), 'package.json')).href);
  }
  for (let index = appImporterUrls.length - 1; index >= 0; index -= 1) {
    addCandidate(appImporterUrls[index]);
  }
  for (const appDir of liveAppDirs(process.argv[1], process.cwd())) {
    addCandidate(pathToFileURL(join(appDir, 'package.json')).href);
  }
  for (const parentUrl of candidates) {
    const candidateContext: SyncResolveContext = { parentURL: parentUrl };
    if (originalConditionsArray !== undefined) {
      candidateContext.conditions = [...originalConditionsArray];
    } else if (hasOriginalConditions) {
      candidateContext.conditions = originalConditionsScalar;
    }
    try {
      return nextResolve(specifier, candidateContext);
    } catch (err) {
      if (!isMissingResolutionCode(errorCodeOf(err))) {
        throw err;
      }
    }
  }
  const fallbackContext: SyncResolveContext = {};
  if (originalParentUrl !== undefined) {
    fallbackContext.parentURL = originalParentUrl;
  }
  if (originalConditionsArray !== undefined) {
    fallbackContext.conditions = [...originalConditionsArray];
  } else if (hasOriginalConditions) {
    fallbackContext.conditions = originalConditionsScalar;
  }
  return nextResolve(specifier, fallbackContext);
}

export interface FirebaseSpecifierResolverOptions {
  readonly getSandbox: () => string;
  readonly getAiMode: () => AiMode;
  readonly getProjectRoot?: () => string | undefined;
  readonly appImporterUrls: string[];
  readonly cliPackageRootUrl: string;
  readonly resolveParentUrl: string;
  /** Whether omitted `conditions` counts as an ESM import (unit test stubs omit `conditions`). */
  readonly defaultImportCondition?: boolean;
}

/**
 * Create the synchronous Firebase module specifier resolver shared by
 * `@pyric/cli/register` and Vite dev SSR's Node resolve hooks.
 */
export function createFirebaseSpecifierResolver(options: FirebaseSpecifierResolverOptions): SyncResolve {
  const {
    getSandbox,
    getAiMode,
    getProjectRoot,
    appImporterUrls,
    cliPackageRootUrl,
    resolveParentUrl,
    defaultImportCondition = false,
  } = options;

  return (specifier, context, nextResolve) => {
    const aiMode = getAiMode();
    const isEsmImport =
      context.conditions === undefined ? defaultImportCondition : isImportCondition(context.conditions);
    const projectRoot = getProjectRoot?.();
    const mapOptions = {
      sandbox: getSandbox(),
      aiMode,
      isEsmImport,
    };
    const isBridgeBypass = isEsmImport && isBypassedBridgeImport(specifier, context.parentURL, aiMode);
    if (isBridgeBypass) {
      return resolveBypassedFromAppTree(specifier, context, nextResolve, appImporterUrls, projectRoot);
    }
    const canonical = canonicalFirebaseSpecifier(specifier);
    if (canonical === null) {
      const mapped = mapFirebaseSpecifier(specifier, context.parentURL, mapOptions);
      if (mapped === null) {
        if (aiMode === 'production' && specifier === 'firebase/ai') {
          if (isExternalFileImporter(context.parentURL, cliPackageRootUrl)) {
            recordExternalImporter(appImporterUrls, context.parentURL, cliPackageRootUrl);
            try {
              return nextResolve(specifier, context);
            } catch (err) {
              if (isMissingResolutionCode(errorCodeOf(err)) && isEsmImport && projectRoot !== undefined) {
                return resolveBypassedFromAppTree(specifier, context, nextResolve, appImporterUrls, projectRoot);
              }
              throw err;
            }
          }
          if (isEsmImport) {
            return resolveBypassedFromAppTree(specifier, context, nextResolve, appImporterUrls, projectRoot);
          }
        }
        return resolveUnmapped(specifier, context, nextResolve, isEsmImport);
      }
      recordExternalImporter(appImporterUrls, context.parentURL, cliPackageRootUrl);
      return resolveMapped(mapped, context, nextResolve, resolveParentUrl);
    }
    const renamed = nextResolve(specifier, context);
    const isRealFirebasePackage = resolvesIntoPackage(renamed.url, canonical);
    if (!isRealFirebasePackage) return renamed;
    const mapped = mapFirebaseSpecifier(canonical, context.parentURL, mapOptions);
    if (mapped === null) return renamed;
    recordExternalImporter(appImporterUrls, context.parentURL, cliPackageRootUrl);
    return resolveMapped(mapped, context, nextResolve, resolveParentUrl);
  };
}
