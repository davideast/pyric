/**
 * Builds the 3-file split classic-script (`IIFE`) browser distribution under
 * `dist/browser/`:
 *   1. `pyric-rules.iife.min.js`     — zod-free, stdlib-free rules runtimes
 *   2. `pyric-core.iife.min.js`      — lean sandbox core, app, firestore, firestoreSandbox
 *   3. `pyric-auth-rtdb.iife.min.js` — auth, database, databaseSandbox merged onto `window.Pyric`
 *
 * Enforces hard per-file (512 KB) and combined (1.2 MB) minified size ceilings,
 * zero duplicate runtime graphs, zero external/node imports, zero `import.meta`,
 * zero `zod` / stdlib / offline linter graphs, and verified `vm.Context` load-order
 * and composition invariants.
 */
import { writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { gzipSync } from 'node:zlib';
import {
  AUTH_RTDB_HOST_BRIDGE_SLOTS,
  CORE_HOST_BRIDGE_SLOTS,
  renderHostBridge,
} from './split-bundle-host-bridge.js';

const SPLIT_MAX_FILE_BYTES = 512 * 1024;
const SPLIT_MAX_TOTAL_BYTES = Math.floor(1.2 * 1024 * 1024);

const RULES_SUBPATHS = [
  '@pyric/rules/internal/firestore-runtime',
  '@pyric/rules/internal/rtdb-runtime',
  '@pyric/rules/internal/auth',
  '@pyric/rules/internal/wrappers',
] as const;

const RULES_SUBPATH_RE = /^@pyric\/rules\/internal\/(firestore-runtime|rtdb-runtime|auth|wrappers)$/;

/**
 * Shared `dist/` modules compiled into `pyric-core.iife.min.js` and bridged via
 * `globalThis.__pyricCoreRuntime` to `pyric-auth-rtdb.iife.min.js` so classes
 * (`SandboxContextImpl`, `SandboxError`, `FirebaseError`, `SandboxClock`) and
 * registries (`client-app`, `sandbox-impl`, `auth-accounts`, `auth-lens`, etc.)
 * keep one singleton identity across both classic scripts with zero duplication.
 */
const CORE_SHARED_MODULES = [
  'app/diagnostics.js',
  'indexes/query-analysis.js',
  'sandbox/clock.js',
  'sandbox/sandbox-context.js',
  'sandbox/operation-record.js',
  'sandbox/types/errors.js',
  'sandbox/internal/auth-accounts.js',
  'sandbox/internal/auth-lens.js',
  'sandbox/internal/base64url.js',
  'sandbox/internal/client-app.js',
  'sandbox/internal/firebase-error.js',
  'sandbox/internal/plain-object.js',
  'sandbox/internal/sandbox-impl.js',
  'sandbox/internal/sandbox-jwt.js',
  'sandbox/internal/sdk-activity.js',
  'sandbox/internal/sdk-observation.js',
  'sandbox/internal/sdk-write-activity.js',
  'sandbox/internal/usage-evidence.js',
  'sandbox/attribution/attribution-mode.js',
  'sandbox/attribution/effect-regions.js',
  'sandbox/attribution/element-selector.js',
  'sandbox/attribution/listener-owners.js',
  'sandbox/attribution/owner-frames.js',
  'sandbox/persistence/chunk-format.js',
  'sandbox/persistence/rtdb-records.js',
  'sandbox/tab-sync/bridges.js',
  'sandbox/tab-sync/seed-state.js',
] as const;

const CORE_SANDBOX_BARREL_PARTS = [
  'sandbox/sandbox-context.js',
  'sandbox/clock.js',
  'sandbox/types/errors.js',
  'sandbox/operation-record.js',
] as const;

const CORE_SHARED_SET = new Set<string>(CORE_SHARED_MODULES);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Exact-match filter for `onResolve`: matches only imports targeting one of
 * `CORE_SHARED_MODULES` (by relative suffix or the three sibling specifiers
 * used inside `sandbox/internal/` and `indexes/`) or `sandbox/index.js`, so
 * `onResolve` never intercepts unrelated `auth/` or `database/` modules.
 */
const CORE_BRIDGE_RESOLVE_RE = new RegExp(
  `(?:(?:^|\\/)(?:${[...CORE_SHARED_MODULES, 'sandbox/index.js'].map(escapeRegExp).join('|')})|^\\.\\/(?:firebase-error|query-analysis|sandbox-jwt)\\.js)$`,
);

const STATIC_NODE_IMPORT_RE = /\b(?:from|import|require)\s*\(?\s*["']node:/;
const IMPORT_META_RE = /\bimport\.meta\b/;
const CLOSING_SCRIPT_RE = /<\/script/i;
const CORE_FORBIDDEN_INPUT_RE =
  /\/(?:storage|ai|messaging|auth|database|branches|checkpoints|replay)\/|\/full-state\./;

const jsScanner = new Bun.Transpiler({ loader: 'js' });

interface BuildMetafile {
  inputs?: Record<string, unknown>;
  outputs?: Record<string, { imports?: Array<{ path: string }> }>;
}

interface BuiltSplitFile {
  readonly fileName: string;
  readonly code: string;
  readonly bytes: number;
  readonly gzipBytes: number;
  readonly inputs: readonly string[];
}

async function readRuntimeExportNames(absPath: string): Promise<string[]> {
  const mod = (await import(pathToFileURL(absPath).href)) as Record<string, unknown>;
  return Object.keys(mod).filter((key) => key !== '__esModule').sort();
}

function renderEsmBridgeModule(
  globalSlot: '__pyricRulesRuntime' | '__pyricCoreRuntime',
  key: string,
  exportNames: readonly string[],
  missingMessage: string,
): string {
  const lines = [
    `const _rt = globalThis.${globalSlot};`,
    `if (!_rt || !_rt[${JSON.stringify(key)}]) throw new Error(${JSON.stringify(missingMessage)});`,
    `const _m = _rt[${JSON.stringify(key)}];`,
  ];
  for (const name of exportNames) {
    if (name === 'default') {
      lines.push('export default _m.default;');
    } else {
      lines.push(`export const ${name} = _m[${JSON.stringify(name)}];`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function assertSplitInvariants(
  fileName: string,
  code: string,
  metafile: BuildMetafile | undefined,
): BuiltSplitFile {
  if (IMPORT_META_RE.test(code)) {
    throw new Error(`${fileName} contains an import.meta token`);
  }
  if (STATIC_NODE_IMPORT_RE.test(code)) {
    throw new Error(`${fileName} contains a static node: import`);
  }
  if (CLOSING_SCRIPT_RE.test(code)) {
    throw new Error(`${fileName} contains a literal </script sequence unsafe for inline <script>`);
  }
  const metaImports = Object.values(metafile?.outputs ?? {}).flatMap((o) => o.imports ?? []);
  if (metaImports.length > 0) {
    throw new Error(`${fileName} has external metafile imports: ${metaImports.map((i) => i.path).join(', ')}`);
  }
  const scanned = jsScanner.scanImports(code);
  if (scanned.length > 0) {
    throw new Error(`${fileName} has external imports: ${scanned.map((i) => i.path).join(', ')}`);
  }
  // Parse as a classic non-module script (matches <script> in browsers).
  new vm.Script(code, { filename: fileName });

  const inputs = Object.keys(metafile?.inputs ?? {});
  for (const input of inputs) {
    if (input.includes('/zod/')) {
      throw new Error(`${fileName}: unexpected zod dependency pulled into browser bundle (${input})`);
    }
    if (input.includes('stdlib-modules') || input.includes('stdlib-content')) {
      throw new Error(`${fileName}: unexpected rules stdlib pulled into browser bundle (${input})`);
    }
    if (input.includes('/rules/dist/linter/linter.')) {
      throw new Error(`${fileName}: unexpected rules linter pulled into browser bundle (${input})`);
    }
  }

  const bytes = Buffer.byteLength(code, 'utf8');
  if (bytes > SPLIT_MAX_FILE_BYTES) {
    throw new Error(
      `${fileName} exceeded per-file size ceiling: ${bytes} bytes > ${SPLIT_MAX_FILE_BYTES} bytes (${(bytes / 1024).toFixed(1)} KB > 512.0 KB)`,
    );
  }
  return { fileName, code, bytes, gzipBytes: gzipSync(code).byteLength, inputs };
}

function makeRulesShimPlugin(
  consumerName: string,
  rulesExports: ReadonlyMap<string, readonly string[]>,
): Bun.BunPlugin {
  const missingMsg = `${consumerName} requires pyric-rules.iife.min.js to be loaded first.`;
  return {
    name: 'pyric-split-rules-bridge',
    setup(build) {
      build.onResolve({ filter: RULES_SUBPATH_RE }, (args) => ({
        path: args.path,
        namespace: 'pyric-rules-bridge',
      }));
      build.onLoad({ filter: /.*/, namespace: 'pyric-rules-bridge' }, (args) => {
        const names = rulesExports.get(args.path);
        if (!names) {
          throw new Error(`Missing export table for rules bridge subpath '${args.path}'`);
        }
        return {
          contents: renderEsmBridgeModule('__pyricRulesRuntime', args.path, names, missingMsg),
          loader: 'js',
        };
      });
    },
  };
}

function makeCoreShimPlugin(
  distDir: string,
  coreExports: ReadonlyMap<string, readonly string[]>,
): Bun.BunPlugin {
  const missingMsg = 'pyric-auth-rtdb.iife.min.js requires pyric-core.iife.min.js to be loaded first.';
  return {
    name: 'pyric-split-core-bridge',
    setup(build) {
      build.onResolve({ filter: /^pyric\/sandbox$/ }, () => ({
        path: 'pyric/sandbox',
        namespace: 'pyric-core-sandbox-barrel',
      }));
      build.onResolve({ filter: CORE_BRIDGE_RESOLVE_RE }, (args) => {
        if (!args.importer || args.namespace !== 'file' || !args.path.startsWith('.')) {
          return undefined;
        }
        const abs = resolve(args.resolveDir, args.path);
        const rel = relative(distDir, abs).replaceAll('\\', '/');
        if (rel === 'sandbox/index.js') {
          return { path: 'pyric/sandbox', namespace: 'pyric-core-sandbox-barrel' };
        }
        if (CORE_SHARED_SET.has(rel)) {
          return { path: rel, namespace: 'pyric-core-bridge' };
        }
        return undefined;
      });
      build.onLoad({ filter: /.*/, namespace: 'pyric-core-sandbox-barrel' }, () => {
        const lines = [
          'const _c = globalThis.__pyricCoreRuntime;',
          `if (!_c) throw new Error(${JSON.stringify(missingMsg)});`,
        ];
        const emitted = new Set<string>();
        for (const part of CORE_SANDBOX_BARREL_PARTS) {
          for (const name of coreExports.get(part) ?? []) {
            if (name === 'default' || emitted.has(name)) continue;
            emitted.add(name);
            lines.push(`export const ${name} = _c[${JSON.stringify(part)}][${JSON.stringify(name)}];`);
          }
        }
        return { contents: `${lines.join('\n')}\n`, loader: 'js' };
      });
      build.onLoad({ filter: /.*/, namespace: 'pyric-core-bridge' }, (args) => {
        const names = coreExports.get(args.path);
        if (!names) {
          throw new Error(`Missing export table for core bridge module '${args.path}'`);
        }
        return {
          contents: renderEsmBridgeModule('__pyricCoreRuntime', args.path, names, missingMsg),
          loader: 'js',
        };
      });
    },
  };
}

function makeVmContext(): vm.Context {
  const ctx: Record<string, unknown> = {
    console,
    crypto: globalThis.crypto,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    URL: globalThis.URL,
    URLSearchParams: globalThis.URLSearchParams,
    Uint8Array: globalThis.Uint8Array,
    ArrayBuffer: globalThis.ArrayBuffer,
    DataView: globalThis.DataView,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    structuredClone: globalThis.structuredClone,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    queueMicrotask: globalThis.queueMicrotask,
    DOMException: globalThis.DOMException,
    EventTarget: globalThis.EventTarget,
    Event: globalThis.Event,
    AbortController: globalThis.AbortController,
    AbortSignal: globalThis.AbortSignal,
    performance: globalThis.performance,
  };
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;
  return vm.createContext(ctx);
}

function verifyLoadOrderAndComposition(
  rulesFile: BuiltSplitFile,
  coreFile: BuiltSplitFile,
  authRtdbFile: BuiltSplitFile,
): void {
  const expectLoadError = (scripts: readonly BuiltSplitFile[], expectedSubstring: string): void => {
    const ctx = makeVmContext();
    let caught: unknown;
    try {
      for (const s of scripts) {
        new vm.Script(s.code, { filename: s.fileName }).runInContext(ctx);
      }
    } catch (err) {
      caught = err;
    }
    const message =
      caught !== null && typeof caught === 'object' && 'message' in caught
        ? String((caught as { message: unknown }).message)
        : '';
    if (!message.includes(expectedSubstring)) {
      throw new Error(
        `Expected load error mentioning '${expectedSubstring}' for [${scripts.map((s) => s.fileName).join(' -> ')}], got: ${String(caught)}`,
      );
    }
  };

  expectLoadError([coreFile], 'pyric-rules.iife.min.js');
  expectLoadError([authRtdbFile], 'pyric-core.iife.min.js');
  expectLoadError([rulesFile, authRtdbFile], 'pyric-core.iife.min.js');

  const ctx = makeVmContext();
  for (const file of [rulesFile, coreFile, authRtdbFile]) {
    new vm.Script(file.code, { filename: file.fileName }).runInContext(ctx);
  }
  const requiredGlobals = [
    'initializeSandbox',
    'SandboxError',
    'getClock',
    'app',
    'firestore',
    'firestoreSandbox',
    'auth',
    'database',
    'databaseSandbox',
  ];
  const verifyScript = new vm.Script(
    `(() => {
      const P = globalThis.Pyric;
      if (!P || typeof P !== 'object') throw new Error('window.Pyric missing');
      for (const k of ${JSON.stringify(requiredGlobals)}) {
        if (P[k] === undefined) throw new Error('window.Pyric.' + k + ' is undefined');
      }
      const sb = P.initializeSandbox();
      if (typeof sb.enableTabSync !== 'function') throw new Error('sandbox.enableTabSync missing');
      const db = P.firestore.getFirestore(sb);
      const auth = P.auth.getAuth(sb);
      const rtdb = P.database.getDatabase(sb);
      const scopedRtdb = P.database.getDatabase(sb.withAuth({ uid: 'smoke' }));
      if (!db || !auth || !rtdb || !scopedRtdb) throw new Error('service handles missing');
      sb.dispose();
    })()`,
    { filename: 'split-bundle-smoke.js' },
  );
  verifyScript.runInContext(ctx);
}

async function buildSingleIife(
  fileName: string,
  entrypoint: string,
  plugins: Bun.BunPlugin[],
): Promise<BuiltSplitFile> {
  const result = await Bun.build({
    entrypoints: [entrypoint],
    target: 'browser',
    format: 'iife',
    minify: true,
    metafile: true,
    plugins,
  });
  if (!result.success) {
    throw new Error(`Failed building ${fileName}: ${JSON.stringify(result.logs)}`);
  }
  const code = await result.outputs[0]!.text();
  return assertSplitInvariants(fileName, code, result.metafile as BuildMetafile | undefined);
}

export async function buildSplitBrowserBundles(pkgRoot: string, scratchDir: string): Promise<void> {
  const distDir = join(pkgRoot, 'dist');
  const distBrowser = join(distDir, 'browser');

  // Resolve runtime export tables for pure-ESM bridge shims (no CJS interop wrappers).
  const resolvedRules = Object.fromEntries(
    RULES_SUBPATHS.map((spec) => [spec, Bun.resolveSync(spec, pkgRoot)]),
  ) as Record<(typeof RULES_SUBPATHS)[number], string>;
  const rulesExports = new Map<string, readonly string[]>();
  for (const spec of RULES_SUBPATHS) {
    rulesExports.set(spec, await readRuntimeExportNames(resolvedRules[spec]));
  }
  const coreExports = new Map<string, readonly string[]>();
  for (const rel of CORE_SHARED_MODULES) {
    coreExports.set(rel, await readRuntimeExportNames(join(distDir, rel)));
  }

  // 1. pyric-rules.iife.min.js
  const rulesEntry = join(scratchDir, 'pyric-rules.iife.entry.js');
  writeFileSync(
    rulesEntry,
    [
      ...RULES_SUBPATHS.map((spec, i) => `import * as _r${i} from ${JSON.stringify(resolvedRules[spec])};`),
      'globalThis.__pyricRulesRuntime = Object.freeze({',
      ...RULES_SUBPATHS.map((spec, i) => `  ${JSON.stringify(spec)}: _r${i},`),
      '});',
    ].join('\n'),
    'utf8',
  );
  const rulesFile = await buildSingleIife('pyric-rules.iife.min.js', rulesEntry, []);

  // 2. pyric-core.iife.min.js
  const coreGuard = join(scratchDir, 'pyric-core.guard.js');
  writeFileSync(
    coreGuard,
    `if (!globalThis.__pyricRulesRuntime) {\n  throw new Error('pyric-core.iife.min.js requires pyric-rules.iife.min.js to be loaded first.');\n}\n`,
    'utf8',
  );
  const coreHostBridge = renderHostBridge(distDir, '_ch', CORE_HOST_BRIDGE_SLOTS);
  const coreEntry = join(scratchDir, 'pyric-core.iife.entry.js');
  writeFileSync(
    coreEntry,
    [
      `import ${JSON.stringify(coreGuard)};`,
      `import { createSandboxRoot } from ${JSON.stringify(join(distDir, 'sandbox/internal/root.js'))};`,
      `import { SandboxError } from ${JSON.stringify(join(distDir, 'sandbox/types/errors.js'))};`,
      `import { getClock } from ${JSON.stringify(join(distDir, 'sandbox/clock.js'))};`,
      `import * as app from ${JSON.stringify(join(distDir, 'app/index.js'))};`,
      `import * as firestore from ${JSON.stringify(join(distDir, 'firestore/index.js'))};`,
      `import * as firestoreSandbox from ${JSON.stringify(join(distDir, 'firestore/sandbox-controls-runtime.js'))};`,
      ...CORE_SHARED_MODULES.map((m, i) => `import * as _c${i} from ${JSON.stringify(join(distDir, m))};`),
      ...coreHostBridge.imports,
      'function initializeSandbox(_config = {}) {',
      '  return createSandboxRoot();',
      '}',
      'globalThis.__pyricCoreRuntime = Object.freeze({',
      ...CORE_SHARED_MODULES.map((m, i) => `  ${JSON.stringify(m)}: _c${i},`),
      `  __host: ${coreHostBridge.expression},`,
      '});',
      'globalThis.Pyric = {',
      '  initializeSandbox,',
      '  SandboxError,',
      '  getClock,',
      '  app,',
      '  firestore,',
      '  firestoreSandbox,',
      '};',
    ].join('\n'),
    'utf8',
  );
  const coreFile = await buildSingleIife('pyric-core.iife.min.js', coreEntry, [
    makeRulesShimPlugin('pyric-core.iife.min.js', rulesExports),
  ]);
  for (const input of coreFile.inputs) {
    if (input.includes('/rules/dist/')) {
      throw new Error(`pyric-core.iife.min.js duplicated @pyric/rules module (${input})`);
    }
    if (CORE_FORBIDDEN_INPUT_RE.test(input)) {
      throw new Error(`pyric-core.iife.min.js pulled unexpected non-core module (${input})`);
    }
  }

  // 3. pyric-auth-rtdb.iife.min.js
  const authRtdbGuard = join(scratchDir, 'pyric-auth-rtdb.guard.js');
  writeFileSync(
    authRtdbGuard,
    [
      'if (!globalThis.__pyricCoreRuntime || !globalThis.Pyric) {',
      "  throw new Error('pyric-auth-rtdb.iife.min.js requires pyric-core.iife.min.js to be loaded first.');",
      '}',
      'if (!globalThis.__pyricRulesRuntime) {',
      "  throw new Error('pyric-auth-rtdb.iife.min.js requires pyric-rules.iife.min.js to be loaded first.');",
      '}',
    ].join('\n'),
    'utf8',
  );
  const authRtdbHostBridge = renderHostBridge(distDir, '_ah', AUTH_RTDB_HOST_BRIDGE_SLOTS);
  const authRtdbEntry = join(scratchDir, 'pyric-auth-rtdb.iife.entry.js');
  writeFileSync(
    authRtdbEntry,
    [
      `import ${JSON.stringify(authRtdbGuard)};`,
      `import * as auth from ${JSON.stringify(join(distDir, 'auth/index.js'))};`,
      `import * as database from ${JSON.stringify(join(distDir, 'database/index.js'))};`,
      `import * as databaseSandbox from ${JSON.stringify(join(distDir, 'database/sandbox-controls.js'))};`,
      ...authRtdbHostBridge.imports,
      `globalThis.__pyricAuthRtdbRuntime = ${authRtdbHostBridge.expression};`,
      'Object.assign(globalThis.Pyric, { auth, database, databaseSandbox });',
    ].join('\n'),
    'utf8',
  );
  const authRtdbFile = await buildSingleIife('pyric-auth-rtdb.iife.min.js', authRtdbEntry, [
    makeRulesShimPlugin('pyric-auth-rtdb.iife.min.js', rulesExports),
    makeCoreShimPlugin(distDir, coreExports),
  ]);
  const coreInputSet = new Set(coreFile.inputs.filter((input) => input.startsWith('dist/')));
  for (const input of authRtdbFile.inputs) {
    if (input.includes('/rules/dist/')) {
      throw new Error(`pyric-auth-rtdb.iife.min.js duplicated @pyric/rules module (${input})`);
    }
    if (coreInputSet.has(input)) {
      throw new Error(`pyric-auth-rtdb.iife.min.js duplicated core module (${input})`);
    }
  }

  const totalBytes = rulesFile.bytes + coreFile.bytes + authRtdbFile.bytes;
  if (totalBytes > SPLIT_MAX_TOTAL_BYTES) {
    throw new Error(
      `Combined 3-file split bundle size exceeded ceiling: ${totalBytes} bytes > ${SPLIT_MAX_TOTAL_BYTES} bytes (${(totalBytes / (1024 * 1024)).toFixed(3)} MB > 1.200 MB)`,
    );
  }

  verifyLoadOrderAndComposition(rulesFile, coreFile, authRtdbFile);

  for (const file of [rulesFile, coreFile, authRtdbFile]) {
    writeFileSync(join(distBrowser, file.fileName), file.code, 'utf8');
  }
  writeFileSync(
    join(distBrowser, 'pyric-rules-iife.d.ts'),
    '/** Classic-script IIFE bundle registering the shared Pyric security-rules runtime. */\nexport {};\n',
    'utf8',
  );
  writeFileSync(
    join(distBrowser, 'pyric-core-iife.d.ts'),
    [
      '/** Classic-script IIFE bundle attaching core sandbox, app, and Firestore exports onto `globalThis.Pyric`. */',
      "export type PyricCoreGlobal = Pick<typeof import('./pyric.js'), 'initializeSandbox' | 'SandboxError' | 'getClock' | 'app' | 'firestore' | 'firestoreSandbox'>;",
      'export {};',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(distBrowser, 'pyric-auth-rtdb-iife.d.ts'),
    [
      '/** Classic-script IIFE bundle attaching Auth and Realtime Database exports onto `globalThis.Pyric`. */',
      "export type PyricAuthRtdbGlobal = Pick<typeof import('./pyric.js'), 'auth' | 'database' | 'databaseSandbox'>;",
      'export {};',
      '',
    ].join('\n'),
    'utf8',
  );
}
